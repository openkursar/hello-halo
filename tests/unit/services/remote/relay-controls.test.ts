import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { regeneratePassword, setCustomPassword, disableTunnel, enableTunnel, getRemoteAccessStatus, onRemoteAccessStatusChange, resetTunnelAddress } from '../../../../src/main/services/remote/service'
import { stopRelayClient } from '../../../../src/main/services/remote/relay-client'

const env = vi.hoisted(() => ({
  relay: { serverUrl: '', deviceId: '', deviceToken: '', grantEpoch: '' },
  set: vi.fn(() => ({ ok: true })), generate: vi.fn(() => 'generated'), password: undefined as string | undefined,
  unreadable: false, safe: false, provider: undefined as 'halo' | undefined,
  save: vi.fn(), stopHttp: vi.fn(), stopCloud: vi.fn(), revoke: vi.fn(),
  sockets: [] as EventEmitter[]
}))
vi.mock('../../../../src/main/foundation/config.service', () => ({
  getConfig: () => ({ relay: env.relay, remoteAccess: { enabled: true, password: env.password } }),
  saveConfig: env.save, isConfigUnreadable: () => env.unreadable
}))
vi.mock('../../../../src/main/foundation/product-config', () => ({ loadProductConfig: () => ({ name: 'Halo', tunnelProvider: env.provider }) }))
vi.mock('../../../../src/main/foundation/device-identity', () => ({ getDeviceIdentity: () => 'device' }))
vi.mock('../../../../src/main/foundation/host-identity', () => ({ getLocalIp: () => '192.0.2.1' }))
vi.mock('../../../../src/main/services/remote/relay-session', () => ({ attachRelaySigningKey: () => vi.fn(), issueRelaySession: () => undefined, validRelaySession: () => false }))
vi.mock('../../../../src/main/http/websocket', () => ({ disconnectRemoteControlClients: vi.fn() }))
vi.mock('../../../../src/main/http/auth/index', () => ({
  setCustomAccessToken: env.set, generateAccessToken: env.generate, encodeForStorage: (s: string) => `wrapped:${s}`
}))
vi.mock('../../../../src/main/http/server', () => ({
  isServerRunning: () => true,
  getServerInfo: () => ({ running: true, port: 3456, clients: 0 }), stopHttpServer: env.stopHttp
}))
vi.mock('../../../../src/main/services/security-policy', () => ({ isTunnelSafe: () => env.safe }))
vi.mock('../../../../src/main/services/remote/issuer-client', () => ({ revokeNamedTunnel: env.revoke }))
vi.mock('../../../../src/main/services/remote/tunnel', () => ({
  getTunnelStatus: () => ({ status: 'stopped', mode: null, url: null, error: null }),
  stopTunnel: env.stopCloud, onTunnelStatusChange: vi.fn()
}))
vi.mock('../../../../src/main/services/remote/reverse-http2', () => ({
  serveReverse: ({ activated, signal }: { activated: () => void; signal: AbortSignal }) => new Promise<void>(resolve => {
    const peer = new EventEmitter()
    env.sockets.push(peer)
    peer.once('open', activated)
    peer.once('close', resolve)
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}))

const validId = '00000000-0000-4000-8000-000000000001'
const post = vi.fn()
const push = vi.fn()
beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  vi.stubGlobal('fetch', post)
  env.sockets.length = 0
  // The product pins the Halo relay for these lifecycle tests; selection is
  // no longer inferred from the user's relay.serverUrl (default: Cloudflare).
  env.provider = 'halo'
  env.safe = false
  env.password = undefined
  env.unreadable = false
  env.relay = { serverUrl: 'https://relay.invalid', deviceId: validId, deviceToken: '', grantEpoch: 'a'.repeat(64) }
  onRemoteAccessStatusChange(push)
})
afterEach(() => {
  stopRelayClient()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each([() => setCustomPassword('custom'), regeneratePassword])('rejects unreadable config before changing credentials (%#)', change => {
  env.unreadable = true
  expect(change).toThrow(/configuration/)
  expect(env.set).not.toHaveBeenCalled()
  expect(env.generate).not.toHaveBeenCalled()
  expect(env.save).not.toHaveBeenCalled()
})

it.each([() => setCustomPassword('custom'), regeneratePassword])('detects a skipped password write even without a pairing (%#)', change => {
  expect(change).toThrow(/Failed to set password/)
})

it('checks the stored password envelope and paired epoch together', () => {
  env.relay.deviceToken = 'b'.repeat(64)
  env.save.mockImplementationOnce(c => { env.password = c.remoteAccess.password })
  expect(regeneratePassword).toThrow(/Failed to set password/)
  env.save.mockImplementationOnce(c => { env.password = c.remoteAccess.password; env.relay = c.relay })
  expect(setCustomPassword('custom')).toEqual({ success: true })
  expect(env.password).toBe('wrapped:custom')
  expect(env.relay.grantEpoch).not.toBe('a'.repeat(64))
})

async function expectStopped() {
  await disableTunnel()
  await vi.advanceTimersByTimeAsync(65_000)
  expect(push).toHaveBeenLastCalledWith(expect.objectContaining({
    enabled: true, relayPairing: null, relay: { connected: false, name: null },
    tunnel: expect.objectContaining({ mode: 'relay', status: 'stopped' })
  }))
  expect(env.save).toHaveBeenLastCalledWith(expect.objectContaining({ remoteAccess: { enabled: true, tunnelEnabled: false } }))
  expect(env.stopHttp).not.toHaveBeenCalled()
}

it('blocks reset before any side effect even before start or on an unreadable snapshot', async () => {
  expect(getRemoteAccessStatus().tunnel).toMatchObject({ mode: 'relay', status: 'stopped' })
  await expect(resetTunnelAddress()).rejects.toThrow(/relay/)
  env.relay.serverUrl = ''
  env.unreadable = true
  await expect(resetTunnelAddress()).rejects.toThrow()
  expect(env.stopCloud).not.toHaveBeenCalled()
  expect(env.revoke).not.toHaveBeenCalled()
  expect(env.save).not.toHaveBeenCalled()
})

it('retains hostname reset without a configured relay', async () => {
  env.provider = undefined
  env.relay.serverUrl = ' '
  expect(getRemoteAccessStatus().tunnel.mode).toBeNull()
  await expect(resetTunnelAddress()).resolves.toBeNull()
  expect(env.revoke).toHaveBeenCalledOnce()
})

it('never falls back to Cloudflare on missing Halo configuration or forbidden access', async () => {
  env.provider = 'halo'
  env.relay.serverUrl = ''
  await expect(enableTunnel()).rejects.toThrow(/Missing Halo/)
  env.safe = true
  env.relay.serverUrl = 'https://relay.invalid'
  await expect(enableTunnel()).rejects.toThrow()
  expect(post).not.toHaveBeenCalled()
  expect(env.save).not.toHaveBeenCalled()
})

it('keeps first pairing stoppable across repeated 503 responses', async () => {
  post.mockResolvedValue({ status: 503 })
  await enableTunnel()
  await vi.advanceTimersByTimeAsync(31_000)
  expect(post).toHaveBeenCalledTimes(2)
  expect(getRemoteAccessStatus().tunnel).toMatchObject({ mode: 'relay', status: 'starting' })
  await expectStopped()
  expect(post).toHaveBeenCalledTimes(2)
})

it('clears a displayed pairing code and ignores late claims', async () => {
  let finish!: (res: Response) => void
  post.mockResolvedValueOnce(Response.json({ code: '123456', claimKey: 'a'.repeat(64) }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await enableTunnel()
  await vi.advanceTimersByTimeAsync(2100)
  expect(getRemoteAccessStatus().relayPairing?.code).toBe('123456')
  await disableTunnel()
  finish(Response.json({ token: 'b'.repeat(64) }))
  await vi.advanceTimersByTimeAsync(31_000)
  expect(getRemoteAccessStatus().relayPairing).toBeNull()
  expect(env.sockets).toHaveLength(0)
  expect(env.save).toHaveBeenLastCalledWith(expect.objectContaining({ remoteAccess: { enabled: true, tunnelEnabled: false } }))
})

it('stops reconnect backoff and ignores late socket events', async () => {
  env.relay.deviceToken = 'a'.repeat(64)
  post.mockImplementation(() => Promise.resolve(Response.json({ version: 1, ticket: 'b'.repeat(64), port: 443 })))
  await enableTunnel()
  await vi.advanceTimersByTimeAsync(0)
  env.sockets[0].emit('open')
  expect(getRemoteAccessStatus().tunnel.status).toBe('running')
  env.sockets[0].emit('close')
  await vi.advanceTimersByTimeAsync(50)
  expect(getRemoteAccessStatus().tunnel).toMatchObject({ mode: 'relay', status: 'starting' })
  await expect(resetTunnelAddress()).rejects.toThrow(/relay/)
  await vi.advanceTimersByTimeAsync(1000)
  expect(env.sockets).toHaveLength(2)
  await expectStopped()
  env.sockets[1].emit('open')
  expect(getRemoteAccessStatus().relay.connected).toBe(false)
  expect(env.sockets).toHaveLength(2)
})

it('rejects a malformed relay address instead of retrying it indefinitely', async () => {
  env.relay.serverUrl = 'not a URL'
  await expect(enableTunnel()).rejects.toThrow(/Invalid URL/)
  expect(getRemoteAccessStatus().tunnel).toMatchObject({ mode: 'relay', status: 'error' })
  expect(post).not.toHaveBeenCalled()
})

it('does not leave a live client after a failed settings write', async () => {
  env.save.mockImplementationOnce(() => { throw Error('cannot save') })
  await expect(enableTunnel()).rejects.toThrow(/cannot save/)
  await vi.advanceTimersByTimeAsync(65_000)
  expect(getRemoteAccessStatus().tunnel.status).toBe('stopped')
  expect(post).not.toHaveBeenCalled()
})

it('allows retry after configuration failure without exposing address management', async () => {
  env.relay.deviceId = 'invalid'
  await expect(enableTunnel()).rejects.toThrow(/identity/)
  expect(getRemoteAccessStatus().tunnel).toMatchObject({ mode: 'relay', status: 'error' })
  await expect(resetTunnelAddress()).rejects.toThrow(/relay/)
  env.relay.deviceId = validId
  env.relay.deviceToken = 'a'.repeat(64)
  await enableTunnel()
  expect(getRemoteAccessStatus().tunnel).toMatchObject({ status: 'starting', error: null })
})
