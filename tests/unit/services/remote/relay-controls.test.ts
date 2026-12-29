import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerRemoteHost, regeneratePassword, setCustomPassword, disableRemoteAccess, disableTunnel, enableTunnel, getRemoteAccessStatus, onRemoteAccessStatusChange, resetTunnelAddress } from '../../../../src/main/services/remote/service'
import { stopRelayClient } from '../../../../src/main/services/remote/relay-client'

const env = vi.hoisted(() => ({
  enabled: false, lan: true,
  relay: { serverUrl: '', deviceId: '', deviceToken: '', grantEpoch: '' } as { serverUrl: string; deviceId: string; deviceToken: string; grantEpoch: string; browserUrl?: string; approvedServerUrl?: string; approvedBrowserUrl?: string },
  set: vi.fn(() => ({ ok: true })), generate: vi.fn(() => 'generated'), password: undefined as string | undefined,
  unreadable: false, safe: false, provider: undefined as string | undefined, trust: undefined as unknown,
  save: vi.fn(), stopHttp: vi.fn(), stopCloud: vi.fn(), revoke: vi.fn(),
  startNamed: vi.fn(), issue: vi.fn(),
  grant: null as null | { hostname: string; tunnelId: string; accountTag: string; tunnelSecret: string; issuerUrl: string; issuedAt: number },
  sockets: [] as EventEmitter[]
}))
vi.mock('../../../../src/main/foundation/config.service', () => ({
  getConfig: () => ({ relay: env.relay, remoteAccess: { enabled: env.lan, tunnelEnabled: env.enabled, password: env.password, namedTunnel: env.grant ?? undefined } }),
  saveConfig: env.save, isConfigUnreadable: () => env.unreadable
}))
vi.mock('../../../../src/main/foundation/product-config', () => ({ loadProductConfig: () => ({ name: 'Halo', security: { tunnelSafe: env.safe }, tunnelProvider: env.provider, relayTrust: env.trust }) }))
vi.mock('../../../../src/main/foundation/device-identity', () => ({ getDeviceIdentity: () => 'device' }))
vi.mock('../../../../src/main/foundation/host-identity', () => ({ getLocalIp: () => '192.0.2.1' }))
vi.mock('../../../../src/main/services/remote/relay-session', () => ({ attachRelaySigningKey: () => vi.fn(), issueRelaySession: () => undefined, validRelaySession: () => false }))
vi.mock('../../../../src/main/foundation/crypto-envelope', () => ({ encodeForStorage: (s: string) => `wrapped:${s}` }))
registerRemoteHost({
  setCustomAccessToken: env.set, generateAccessToken: env.generate, disconnectRemoteControlClients: vi.fn(),
  getServerInfo: () => ({ running: !env.stopHttp.mock.calls.length, port: 3456, clients: 0, token: null }), stopHttpServer: env.stopHttp,
  startHttpServer: vi.fn(), isCredentialRestoreError: () => false, logAuthEvent: vi.fn()
})
vi.mock('../../../../src/main/services/remote/issuer-client', () => ({
  revokeNamedTunnel: env.revoke, issueNamedTunnel: env.issue,
  TunnelIssueError: class TunnelIssueError extends Error { code = '' }
}))
vi.mock('../../../../src/main/services/remote/tunnel', () => ({
  TunnelDisabledByPolicyError: class extends Error { code = 'TUNNEL_DISABLED_BY_POLICY' },
  getTunnelStatus: () => ({ status: 'stopped', mode: null, url: null, error: null }),
  stopTunnel: env.stopCloud, onTunnelStatusChange: vi.fn(),
  startNamedTunnel: env.startNamed, startTunnel: vi.fn(),
  NamedTunnelAuthError: class NamedTunnelAuthError extends Error {}
}))
vi.mock('../../../../src/main/services/remote/relay-tls', () => ({
  relayCA: () => [], postRelay: (...args: unknown[]) => post(...args)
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

it.each([undefined, 'http://web.invalid', 'https://user@web.invalid', 'https://web.invalid/?token=x', 'https://web.invalid/#x', 'bad'])('keeps an incomplete manual profile offline: %s', async browserUrl => {
  env.trust = undefined
  env.relay.browserUrl = browserUrl
  expect(getRemoteAccessStatus().configuredRelay).toBe(false)
  await expect(enableTunnel()).rejects.toMatchObject({ code: 'TUNNEL_DISABLED_BY_POLICY' })
  expect(env.issue).not.toHaveBeenCalled()
  expect(env.save).not.toHaveBeenCalled()
})

it('creates a local identity from only two URLs and keeps the gateway', async () => {
  env.trust = undefined
  env.relay = { serverUrl: 'https://relay.invalid', browserUrl: 'https://web.invalid/gateway/' } as typeof env.relay
  await expect(enableTunnel()).resolves.toBe('https://web.invalid/gateway/')
  expect(env.relay.deviceId).toMatch(/^[\da-f-]{36}$/)
  expect(env.relay.browserUrl).toBe('https://web.invalid/gateway/')
  await disableTunnel()
  expect(env.enabled).toBe(false)
})

it.each(['throw', 'skip', 'unreadable'])('reports an unsaved stop and retries without reconnecting: %s', async failure => {
  env.trust = undefined
  env.relay.browserUrl = 'https://web.invalid/'
  await enableTunnel()
  expect(env.enabled).toBe(true)
  const notify = vi.fn()
  onRemoteAccessStatusChange(notify)
  env.save.mockImplementationOnce(() => {
    if (failure === 'throw') throw Error('write failed')
    if (failure === 'unreadable') env.unreadable = true
  })
  await expect(disableTunnel()).rejects.toThrow('Failed to save relay settings')
  expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ relayStopUnsaved: 'relay', tunnel: expect.objectContaining({ status: 'stopped' }) }))
  expect(env.enabled).toBe(true)
  env.unreadable = false
  await disableTunnel()
  expect(env.enabled).toBe(false)
  expect(getRemoteAccessStatus().relayStopUnsaved).toBeFalsy()
  expect(getRemoteAccessStatus().tunnel.status).toBe('stopped')
})

it.each(['throw', 'skip', 'lan-only', 'relay-only', 'unreadable'])('retries the entire remote stop after %s', async failure => {
  env.trust = undefined
  env.relay.browserUrl = 'https://web.invalid/'
  await enableTunnel()
  env.save.mockImplementationOnce(() => {
    if (failure === 'throw') throw Error('write failed')
    if (failure === 'lan-only') env.lan = false
    if (failure === 'relay-only') env.enabled = false
    if (failure === 'unreadable') env.unreadable = true
  })
  await expect(disableRemoteAccess()).rejects.toThrow('Failed to save remote access settings')
  expect(push).toHaveBeenLastCalledWith(expect.objectContaining({
    enabled: false, relayStopUnsaved: 'all', tunnel: expect.objectContaining({ status: 'stopped' })
  }))
  env.unreadable = false
  await disableRemoteAccess()
  expect([env.lan, env.enabled]).toEqual([false, false])
  expect(getRemoteAccessStatus().relayStopUnsaved).toBeUndefined()
  expect(push).toHaveBeenLastCalledWith(getRemoteAccessStatus())
})

it('stops when saving the manual consent silently fails', async () => {
  env.trust = undefined
  env.relay.browserUrl = 'https://web.invalid/'
  env.save.mockImplementationOnce(() => undefined)
  await expect(enableTunnel()).rejects.toThrow('Failed to save relay settings')
  expect(getRemoteAccessStatus().tunnel.status).toBe('stopped')
})

it.each(['http://relay.invalid', 'https://relay.invalid:0', 'https://relay.invalid/\u0000'])('rejects invalid control URLs (%#)', async serverUrl => {
  env.trust = undefined
  Object.assign(env.relay, { serverUrl, browserUrl: 'https://web.invalid/' })
  expect(getRemoteAccessStatus().configuredRelay).toBe(false)
  await expect(enableTunnel()).rejects.toMatchObject({ code: 'TUNNEL_DISABLED_BY_POLICY' })
  expect(env.save).not.toHaveBeenCalled()
})

it('requires new consent before restoring and keeps the gateway path separate', async () => {
  env.trust = undefined
  env.relay.browserUrl = 'https://web.invalid/gateway/'
  expect(getRemoteAccessStatus().configuredRelay).toBe(true)
  await expect(enableTunnel('restore')).rejects.toMatchObject({ code: 'TUNNEL_DISABLED_BY_POLICY' })
  expect(env.save).not.toHaveBeenCalled()
  await expect(enableTunnel()).resolves.toBe(env.relay.browserUrl)
  expect(env.save).toHaveBeenCalledWith(expect.objectContaining({relay: expect.objectContaining({approvedServerUrl: 'https://relay.invalid/', approvedBrowserUrl: env.relay.browserUrl})}))
  await disableTunnel()
})

it('restores only the previously approved pair of endpoints', async () => {
  env.trust = undefined
  env.relay.approvedServerUrl = 'https://relay.invalid/'
  env.relay.approvedBrowserUrl = 'https://web.invalid/old/'
  env.relay.browserUrl = 'https://web.invalid/new/'
  await expect(enableTunnel('restore')).rejects.toMatchObject({ code: 'TUNNEL_DISABLED_BY_POLICY' })
  env.relay.browserUrl = env.relay.approvedBrowserUrl
  await expect(enableTunnel('restore')).resolves.toBe(env.relay.browserUrl)
  await disableTunnel()
})

it.each(['cloudflare', 'halo', undefined])('global denial wins over %s and valid local URLs', async provider => {
  env.safe = true
  env.trust = undefined
  env.provider = provider
  env.relay.browserUrl = 'https://web.invalid/'
  await expect(enableTunnel()).rejects.toMatchObject({ code: 'TUNNEL_DISABLED_BY_POLICY' })
  expect(env.issue).not.toHaveBeenCalled()
  expect(env.startNamed).not.toHaveBeenCalled()
})

it('does not send a paired token to a replacement endpoint', async () => {
  env.trust = undefined
  Object.assign(env.relay, { browserUrl: 'https://web.invalid/', deviceToken: 'test', approvedServerUrl: 'https://old.invalid/' })
  await expect(enableTunnel()).rejects.toMatchObject({ code: 'TUNNEL_DISABLED_BY_POLICY' })
  expect(env.save).not.toHaveBeenCalled()
})
const post = vi.fn()
const push = vi.fn()
beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  post.mockReset().mockResolvedValue({ status: 503 })
  vi.stubGlobal('fetch', post)
  env.sockets.length = 0
  env.grant = null
  // The product pins the Halo relay for these lifecycle tests; selection is
  // no longer inferred from the user's relay.serverUrl (default: Cloudflare).
  env.provider = 'halo'
  env.trust = { serverUrl: 'https://relay.invalid' }
  env.enabled = false
  env.lan = true
  env.save.mockImplementation(patch => {
    if (env.provider !== 'halo' || env.trust !== undefined) return
    if (patch.remoteAccess) {
      env.enabled = patch.remoteAccess.tunnelEnabled
      env.lan = patch.remoteAccess.enabled
    }
    if (patch.relay) Object.assign(env.relay, patch.relay)
  })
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
  env.trust = undefined
  env.relay.serverUrl = ' '
  expect(getRemoteAccessStatus().tunnel.mode).toBeNull()
  await expect(resetTunnelAddress()).resolves.toBeNull()
  expect(env.revoke).toHaveBeenCalledOnce()
})

it('keeps LAN status and registration usable with an unknown tunnel provider', async () => {
  env.provider = 'unknown'
  onRemoteAccessStatusChange(push)
  expect(getRemoteAccessStatus()).toMatchObject({ enabled: true, tunnel: { status: 'error', url: null } })
  await expect(enableTunnel()).rejects.toThrow(/Unknown tunnel provider/)
  await expect(resetTunnelAddress()).rejects.toThrow(/Unknown tunnel provider/)
  expect(env.issue).not.toHaveBeenCalled()
  expect(env.revoke).not.toHaveBeenCalled()
  expect(post).not.toHaveBeenCalled()
})

it('keeps the client stoppable without a QR when the browser entry has an invalid type', async () => {
  env.trust = { serverUrl: env.relay.serverUrl, browserUrl: false }
  env.relay.deviceToken = 'b'.repeat(64)
  await expect(enableTunnel()).resolves.toBeNull()
  expect(getRemoteAccessStatus().tunnel).toMatchObject({ status: 'starting', url: null })
  await expectStopped()
})

it('never falls back to Cloudflare on missing Halo configuration or forbidden access', async () => {
  env.provider = 'halo'
  env.relay.serverUrl = ''
  env.trust = undefined
  await expect(enableTunnel()).rejects.toMatchObject({ code: 'TUNNEL_DISABLED_BY_POLICY' })
  await expect(resetTunnelAddress()).rejects.toThrow(/relay/)
  expect(env.revoke).not.toHaveBeenCalled()
  env.safe = true
  env.relay.serverUrl = 'https://relay.invalid'
  await expect(enableTunnel()).rejects.toMatchObject({ code: 'TUNNEL_DISABLED_BY_POLICY' })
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

it('reports the stopped tunnel and propagates a failed preference save', async () => {
  env.provider = undefined
  env.trust = undefined
  env.grant = { hostname: 'kept.example.com', tunnelId: 't1', accountTag: 'a', tunnelSecret: 's', issuerUrl: 'https://issuer.invalid', issuedAt: 1 }
  env.startNamed.mockResolvedValueOnce('https://kept.example.com')
  await enableTunnel()
  push.mockClear()
  const failure = new Error('Cannot save preference')
  env.save.mockImplementationOnce(() => { throw failure })
  await expect(disableTunnel()).rejects.toBe(failure)
  expect(env.stopCloud).toHaveBeenCalledOnce()
  expect(push).toHaveBeenLastCalledWith(expect.objectContaining({
    tunnel: expect.objectContaining({ status: 'stopped', url: null })
  }))
})

it('rejects an overlapping start and keeps the original start stoppable (cloudflare)', async () => {
  env.provider = undefined
  env.trust = undefined
  env.relay = { serverUrl: '', deviceId: '', deviceToken: '', grantEpoch: '' }
  env.grant = { hostname: 'kept.example.com', tunnelId: 't1', accountTag: 'a', tunnelSecret: 's', issuerUrl: 'https://issuer.invalid', issuedAt: 1 }
  let resolveStart!: (url: string) => void
  env.startNamed.mockImplementation(() => new Promise<string>(resolve => { resolveStart = resolve }))
  const first = enableTunnel()
  // A duplicate start while the first is still connecting must be rejected
  // instead of aborting the first controller and replacing the owner.
  await expect(enableTunnel()).rejects.toThrow(/starting/)
  resolveStart('https://kept.example.com')
  await expect(first).resolves.toBe('https://kept.example.com')
  // The completed start is still owned and can be disabled afterwards.
  push.mockClear()
  await disableTunnel()
  expect(env.stopCloud).toHaveBeenCalledOnce()
  expect(env.startNamed).toHaveBeenCalledOnce()
  // The settled snapshot is published after stopping, so an already-open
  // settings panel returns to the off state without a refresh of its own.
  expect(push).toHaveBeenLastCalledWith(expect.objectContaining({
    tunnel: expect.objectContaining({ mode: null, status: 'stopped' })
  }))
})

it('never holds an already-expired server deadline; a skewed clock cannot re-arm a dead code', async () => {
  // Desktop clock ten seconds ahead: the server still has five seconds of
  // TTL left, so the reported deadline is already in the past for us.
  post.mockImplementation((url: string) => Promise.resolve(Response.json({ code: '123456', claimKey: 'a'.repeat(64), expiresAt: Date.now() - 5000 })))
  await enableTunnel()
  await vi.advanceTimersByTimeAsync(2100)
  expect(getRemoteAccessStatus().relayPairing).toBeNull()
  // The dead code is re-requested instead of being polled for 300 seconds.
  expect(post.mock.calls.filter(([u]) => String(u).endsWith('/claim'))).toHaveLength(0)
  expect(post.mock.calls.filter(([u]) => String(u).endsWith('/code')).length).toBeGreaterThanOrEqual(2)
  await disableTunnel()
})

it('clamps a server deadline beyond the five-minute window', async () => {
  post.mockResolvedValueOnce(Response.json({ code: '123456', claimKey: 'a'.repeat(64), expiresAt: Date.now() + 3600_000 }))
    .mockImplementationOnce(() => new Promise(() => {}))
  await enableTunnel()
  await vi.advanceTimersByTimeAsync(2100)
  const shown = getRemoteAccessStatus().relayPairing
  expect(shown?.code).toBe('123456')
  expect(shown?.expiresAt).toBeLessThanOrEqual(Date.now() + 300_000)
  await disableTunnel()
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
