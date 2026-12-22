import { beforeEach, expect, it, vi } from 'vitest'

const sessionApi = vi.hoisted(() => ({ getRelaySession: vi.fn() }))
vi.mock('../../../src/renderer/api/device-directory.api', () => sessionApi)
vi.mock('../../../src/renderer/api/transport', () => ({ isRelayAppShell: () => true }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: unknown) => [value, vi.fn()],
  useEffect: vi.fn()
}))
import { useEffect } from 'react'
import { RelayWatermark } from '../../../src/renderer/components/common/RelayWatermark'

const metas: Record<string, string | undefined> = {}
vi.stubGlobal('document', {
  querySelector: (sel: string) => (metas[sel] ? {} : null)
})

beforeEach(() => {
  vi.clearAllMocks()
  for (const k of Object.keys(metas)) delete metas[k]
})

function runEffect() {
  RelayWatermark()
  return vi.mocked(useEffect).mock.calls[0][0]() as undefined | (() => void)
}

it('never requests session data without the explicit watermark opt-in meta', () => {
  metas['meta[name="halo-binding"]'] = '1'
  runEffect()
  expect(sessionApi.getRelaySession).not.toHaveBeenCalled()
})

it('requests session data only when the relay opted in', async () => {
  metas['meta[name="halo-binding"]'] = '1'
  metas['meta[name="halo-relay-watermark"]'] = '1'
  sessionApi.getRelaySession.mockResolvedValue({ watermark: 'alice' })
  const cleanup = runEffect()
  expect(sessionApi.getRelaySession).toHaveBeenCalledOnce()
  cleanup?.()
})
