import { afterEach, expect, it, vi } from 'vitest'
import { app } from 'electron'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { getRelayError, getRelayPairingState, isRelayClientRunning, startRelayClient, stopRelayClient } from '../../../../src/main/services/remote/relay-client'

import { getConfig, isConfigUnreadable, saveConfig } from '../../../../src/main/foundation/config.service'

it('never retries a failed snapshot as a new installation', () => {
  vi.mocked(getConfig).mockReturnValueOnce({ relay: {} } as ReturnType<typeof getConfig>)
  vi.mocked(isConfigUnreadable).mockReturnValueOnce(true)
  expect(() => startRelayClient(3456, 'Halo')).toThrow(/device identity/)
  expect(getConfig).toHaveBeenCalledTimes(1)
  expect(saveConfig).not.toHaveBeenCalled()
  expect(isRelayClientRunning()).toBe(false)
})

const config = vi.hoisted(() => ({ relay: { serverUrl: 'https://relay.invalid', deviceId: 'invalid', deviceToken: '' } }))
vi.mock('../../../../src/main/foundation/config.service', () => ({
  getConfig: vi.fn(() => config),
  isConfigUnreadable: vi.fn(() => false),
  saveConfig: vi.fn()
}))

afterEach(() => {
  stopRelayClient()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  config.relay.deviceToken = ''
})

it('resumes only on the same relay and device, then claims a pairing completed during restart', async () => {
  vi.useFakeTimers()
  const deviceId = '00000000-0000-4000-8000-000000000001'
  const endpoint = 'https://relay.invalid'
  const proof = join(app.getPath('userData'), 'relay-pairing.v1')
  const claimKey = randomBytes(32).toString('hex')
  const token = randomBytes(32).toString('hex')
  const code = { claimKey, code: '123456', expiresAt: Date.now() + 60000 }
  const post = vi.fn().mockResolvedValueOnce(Response.json(code))
    .mockResolvedValueOnce(Response.json({ error: 'pending' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ error: 'pending' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json(code))
    .mockResolvedValueOnce(Response.json({ error: 'bound' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ deviceId, token }))
    .mockResolvedValue({ status: 503 })
  vi.stubGlobal('fetch', post)
  async function restart(serverUrl = endpoint, id = deviceId) {
    stopRelayClient()
    config.relay = { serverUrl, deviceId: id, deviceToken: '' }
    startRelayClient(3456, 'Halo')
    await vi.advanceTimersByTimeAsync(0)
  }
  await restart()
  expect(getRelayPairingState()).toMatchObject({ code: code.code, expiresAt: code.expiresAt })
  expect(getRelayPairingState()).not.toHaveProperty('claimKey')
  if (process.platform !== 'win32') expect(statSync(proof).mode & 0o777).toBe(0o600)
  await restart('https://other.invalid')
  await restart(endpoint, '00000000-0000-4000-8000-000000000002')
  for (const [, request] of post.mock.calls) expect(request.body.has('claimKey')).toBe(false)
  await restart()
  expect(post.mock.calls[3][1].body.get('claimKey')).toBe(claimKey)
  expect(getRelayPairingState()?.expiresAt).toBe(code.expiresAt)
  vi.mocked(saveConfig).mockImplementationOnce(update => {
    Object.assign(config.relay, update.relay)
    return getConfig()
  })
  await restart()
  expect(post.mock.calls[5][0]).toMatch(/\/claim$/)
  expect(post.mock.calls[5][1].body.get('claimKey')).toBe(claimKey)
  expect(config.relay.deviceToken).toBe(token)
  expect(existsSync(proof)).toBe(false)
})

it('does not extend or rewrite a reservation after restart when the desktop clock is slow', async () => {
  vi.useFakeTimers()
  config.relay.deviceId = '00000000-0000-4000-8000-000000000001'
  const proof = join(app.getPath('userData'), 'relay-pairing.v1')
  const deadline = Date.now() + 300000
  const code = { code: '123456', claimKey: randomBytes(32).toString('hex'), expiresAt: deadline + 60000 }
  const post = vi.fn().mockImplementation(async () => Response.json(code))
  vi.stubGlobal('fetch', post)
  startRelayClient(3456, 'Halo')
  await vi.advanceTimersByTimeAsync(0)
  const original = statSync(proof)
  stopRelayClient()
  await vi.advanceTimersByTimeAsync(240000)
  startRelayClient(3456, 'Halo')
  await vi.advanceTimersByTimeAsync(0)
  expect(getRelayPairingState()?.expiresAt).toBe(deadline)
  expect(statSync(proof).ino).toBe(original.ino)
  stopRelayClient()
  await vi.advanceTimersByTimeAsync(60000)
  post.mockResolvedValueOnce(Response.json({ ...code, claimKey: randomBytes(32).toString('hex'), expiresAt: deadline + 300000 }))
  startRelayClient(3456, 'Halo')
  await vi.advanceTimersByTimeAsync(0)
  expect(getRelayPairingState()?.expiresAt).toBe(deadline + 300000)
})

it('never sends an expired proof or redisplays a late code after cancellation', async () => {
  vi.useFakeTimers()
  config.relay.deviceId = '00000000-0000-4000-8000-000000000001'
  const code = { code: '123456', claimKey: randomBytes(32).toString('hex'), expiresAt: Date.now() + 1000 }
  let finish!: (response: Response) => void
  const post = vi.fn().mockResolvedValueOnce(Response.json(code)).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  vi.stubGlobal('fetch', post)
  startRelayClient(3456, 'Halo')
  await vi.advanceTimersByTimeAsync(0)
  stopRelayClient()
  await vi.advanceTimersByTimeAsync(1000)
  startRelayClient(3456, 'Halo')
  await vi.advanceTimersByTimeAsync(0)
  expect(post.mock.calls[1][1].body.has('claimKey')).toBe(false)
  stopRelayClient()
  finish(Response.json({ ...code, expiresAt: Date.now() + 300000 }))
  await vi.advanceTimersByTimeAsync(3000)
  expect(getRelayPairingState()).toBeNull()
  expect(existsSync(join(app.getPath('userData'), 'relay-pairing.v1'))).toBe(false)
  expect(post).toHaveBeenCalledTimes(2)
})

it('reports invalid local identity before any pairing request', () => {
  const post = vi.fn()
  vi.stubGlobal('fetch', post)
  config.relay.deviceId = 'invalid'
  expect(() => startRelayClient(3456, 'Halo')).toThrow(/device identity/)
  expect(getRelayError()).toMatch(/folder permissions/)
  expect(isRelayClientRunning()).toBe(false)
  expect(post).not.toHaveBeenCalled()
})

it('explains a lost credential without changing the bound device ID', async () => {
  const id = '00000000-0000-4000-8000-000000000001'
  config.relay.deviceId = id
  const post = vi.fn().mockResolvedValue(Response.json({ error: 'bound' }, { status: 409 }))
  vi.stubGlobal('fetch', post)
  startRelayClient(3456, 'Halo')
  await vi.waitFor(() => expect(isRelayClientRunning()).toBe(false))
  expect(getRelayError()).toMatch(/Remove the incomplete pairing/)
  expect(config.relay.deviceId).toBe(id)
  expect(post).toHaveBeenCalledTimes(1)
  stopRelayClient()
  expect(getRelayError()).toBeNull()
})
