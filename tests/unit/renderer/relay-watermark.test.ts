import { createElement, useEffect } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import WebApp from '../../../src/renderer/WebApp'

const sessionApi = vi.hoisted(() => ({ getRelaySession: vi.fn(), isRelayAppShell: vi.fn() }))
vi.mock('../../../src/renderer/App', () => ({ default: () => 'app' }))
vi.mock('../../../src/renderer/api/device-directory.api', () => sessionApi)
vi.mock('../../../src/renderer/api/transport', () => sessionApi)
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useEffect: vi.fn()
}))

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  { relay: false, optIn: false, mounts: false },
  { relay: false, optIn: true, mounts: false },
  { relay: true, optIn: false, mounts: false },
  { relay: true, optIn: true, mounts: true }
])('mounts the watermark only on opted-in relay pages (relay=$relay, optIn=$optIn)', ({ relay, optIn, mounts }) => {
  sessionApi.isRelayAppShell.mockReturnValue(relay)
  sessionApi.getRelaySession.mockResolvedValue({ watermark: 'alice' })
  vi.stubGlobal('document', {
    querySelector: (selector: string) => optIn && selector === 'meta[name="halo-relay-watermark"]' ? {} : null
  })

  expect(renderToStaticMarkup(createElement(WebApp))).toBe('app')
  expect(useEffect).toHaveBeenCalledTimes(mounts ? 1 : 0)
  for (const [effect] of vi.mocked(useEffect).mock.calls) {
    const cleanup = effect()
    if (typeof cleanup === 'function') cleanup()
  }
  expect(sessionApi.getRelaySession).toHaveBeenCalledTimes(mounts ? 1 : 0)
})
