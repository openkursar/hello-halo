import { beforeEach, expect, it, vi } from 'vitest'
import { RemoteAccessSection } from '../../../src/renderer/components/settings/RemoteAccessSection'
import type { RemoteAccessStatus } from '../../../src/renderer/components/settings/types'

const api = vi.hoisted(() => ({
  enableTunnel: vi.fn().mockResolvedValue({ success: true }),
  disableTunnel: vi.fn(), disableRemoteAccess: vi.fn()
}))
vi.mock('../../../src/renderer/api', () => ({ api }))
vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../../src/renderer/hooks/useSecurityPolicy', () => ({ useSecurityPolicy: () => ({}) }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: vi.fn((value: unknown) => [value, vi.fn()]),
  useEffect: vi.fn()
}))
import { useState } from 'react'

beforeEach(() => vi.clearAllMocks())

function render(status: RemoteAccessStatus['tunnel']['status'], mode: RemoteAccessStatus['tunnel']['mode'] = 'relay', pairing = false) {
  vi.mocked(useState).mockReturnValueOnce([{
    enabled: true, server: {}, clients: 0, tunnel: { mode, status },
    relay: { connected: status === 'running' },
    relayPairing: pairing ? { code: '123456', expiresAt: Date.now() + 60000 } : null
  }, vi.fn()])
  const labels = new Set<string>()
  const buttons = new Map<string, { disabled: boolean; onClick: () => Promise<void> }>()
  function visit(node: any) {
    if (Array.isArray(node)) return node.forEach(visit)
    if (typeof node === 'string') labels.add(node)
    if (!node?.props) return
    if (node.type === 'button') buttons.set(node.props.children, node.props)
    visit(node.props.children)
  }
  visit(RemoteAccessSection({}))
  return { labels, buttons }
}

it.each(['starting', 'running'] as const)('turns off a %s relay without disabling LAN', async status => {
  const { labels, buttons } = render(status)
  if (status === 'starting') expect(labels.has('Connecting...')).toBe(true)
  expect(labels.has('Change address')).toBe(false)
  expect(buttons.get('Turn Off')?.disabled).toBe(false)
  await buttons.get('Turn Off')!.onClick()
  expect(api.disableTunnel).toHaveBeenCalledOnce()
  expect(api.disableRemoteAccess).not.toHaveBeenCalled()
})

it('can stop while the pairing code is visible', async () => {
  const { labels, buttons } = render('starting', 'relay', true)
  expect(labels.has('123456')).toBe(true)
  expect(buttons.get('Turn Off')?.disabled).toBe(false)
  await buttons.get('Turn Off')!.onClick()
  expect(api.disableTunnel).toHaveBeenCalledOnce()
})

it.each(['stopped', 'error'] as const)('allows starting a %s relay but not resetting an address', async status => {
  const { labels, buttons } = render(status)
  expect(labels.has('Change address')).toBe(false)
  expect(buttons.get('Turn On')?.disabled).toBe(false)
  await buttons.get('Turn On')!.onClick()
  expect(api.enableTunnel).toHaveBeenCalledOnce()
})

it('keeps the non-relay starting control disabled and address management visible', () => {
  const { labels, buttons } = render('starting', 'named')
  expect(labels.has('Change address')).toBe(true)
  expect(buttons.get('Connecting...')?.disabled).toBe(true)
})
