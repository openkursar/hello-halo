import { afterEach, expect, it, vi } from 'vitest'
import { getRelayError, isRelayClientRunning, startRelayClient, stopRelayClient } from '../../../../src/main/services/remote/relay-client'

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
