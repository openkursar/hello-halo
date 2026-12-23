import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import os from 'node:os'
import { getRelayError, isRelayClientRunning, startRelayClient, stopRelayClient } from '../../../../src/main/services/remote/relay-client'

const env = vi.hoisted(() => ({ relay: {
  serverUrl: 'https://relay.invalid', deviceId: '00000000-0000-4000-8000-000000000001',
  deviceToken: '', grantEpoch: ''
}, serve: vi.fn(), attach: vi.fn() }))
vi.mock('../../../../src/main/foundation/config.service', () => ({
  getConfig: () => env, isConfigUnreadable: () => false,
  saveConfig: (patch: typeof env) => Object.assign(env.relay, patch.relay)
}))
vi.mock('../../../../src/main/services/remote/reverse-http2', () => ({ serveReverse: env.serve }))
vi.mock('../../../../src/main/services/remote/relay-session', () => ({ attachRelaySigningKey: env.attach, issueRelaySession: () => undefined, validRelaySession: () => false }))
const post = vi.fn()
const token = 'a'.repeat(64)
beforeEach(() => {
  vi.useFakeTimers(); vi.resetAllMocks(); vi.stubGlobal('fetch', post)
  env.relay.deviceToken = token; env.relay.grantEpoch = 'b'.repeat(64)
})
afterEach(() => { stopRelayClient(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

it.each(['', token])('rejects invalid identity before enrollment or reconnect (%#)', async saved => {
  env.relay.deviceToken = saved
  const host = vi.spyOn(os, 'hostname').mockReturnValue('x'.repeat(256))
  expect(() => startRelayClient(3456, 'Halo')).toThrow(/computer name/)
  host.mockReturnValue('x'.repeat(255))
  for (const name of ['  ', 'x\ny', 'x\u0080', '😃'.repeat(81)]) {
    expect(() => startRelayClient(3456, name)).toThrow(/product display name/)
    expect(getRelayError()).toMatch(/1–80/)
    expect(isRelayClientRunning()).toBe(false)
  }
  await vi.advanceTimersByTimeAsync(60000)
  expect(post).not.toHaveBeenCalled()
  expect(env.relay.deviceToken).toBe(saved)
  post.mockResolvedValue(new Response(null, { status: 503 }))
  startRelayClient(3456, '😃'.repeat(80))
  await vi.advanceTimersByTimeAsync(0)
  expect(getRelayError()).toBeNull()
  expect(post.mock.calls[0][0]).toContain(saved ? '/desktop/ticket' : '/desktop/code')
})
it('rejects plaintext control URLs before sending a credential', () => {
  expect(() => startRelayClient(3456, 'Halo', { ...env.relay, serverUrl: 'http://relay.invalid' })).toThrow()
  expect(post).not.toHaveBeenCalled()
})
it('does not move a saved credential to a different distribution endpoint without a private CA', () => {
  expect(() => startRelayClient(3456, 'Halo', env.relay, undefined, { serverUrl: 'https://other.invalid' })).toThrow()
  expect(post).not.toHaveBeenCalled()
  expect(env.relay.serverUrl).toBe('https://relay.invalid')
  expect(env.relay.deviceToken).toBe(token)
})
it('does not import a legacy token without an epoch', async () => {
  env.relay.grantEpoch = ''
  startRelayClient(3456, 'Halo'); await vi.advanceTimersByTimeAsync(0)
  expect(getRelayError()).toMatch(/identity/); expect(post).not.toHaveBeenCalled()
})
it.each([400, 401, 503])('only clears a credential on explicit rejection (%i)', async status => {
  post.mockResolvedValueOnce(new Response(null, { status })).mockResolvedValue(new Response(null, { status: 503 }))
  startRelayClient(3456, 'Halo'); await vi.advanceTimersByTimeAsync(0)
  expect(env.relay.deviceToken).toBe(status === 401 ? '' : token)
  expect(post).toHaveBeenCalledTimes(status === 401 ? 2 : 1)
})
it.each([0, 65536, 4321])('pins the host, checks port %i and ignores late activation', async port => {
  post.mockResolvedValue(Response.json({ version: 1, ticket: 'c'.repeat(64), port, hostname: 'other.invalid' }))
  startRelayClient(3456, 'Halo'); await vi.advanceTimersByTimeAsync(0)
  stopRelayClient()
  if (port !== 4321) return expect(env.serve).not.toHaveBeenCalled()
  const [options] = env.serve.mock.calls[0]
  expect(options).toMatchObject({ hostname: 'relay.invalid', port, grantEpoch: env.relay.grantEpoch })
  options.activated(); expect(env.attach).not.toHaveBeenCalled()
})
