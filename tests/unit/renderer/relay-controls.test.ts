import { beforeEach, expect, it, vi } from 'vitest'
import { RemoteAccessSection } from '../../../src/renderer/components/settings/RemoteAccessSection'
import type { RemoteAccessStatus } from '../../../src/renderer/components/settings/types'

const api = vi.hoisted(() => ({
  tunnelSafe: false,
  enableTunnel: vi.fn().mockResolvedValue({ success: true }),
  getRemoteStatus: vi.fn(), onRemoteClientCount: vi.fn(), onRemoteStatusChange: vi.fn(),
  disableTunnel: vi.fn(), disableRemoteAccess: vi.fn()
}))
vi.mock('../../../src/renderer/api', () => ({ api }))
vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../../src/renderer/hooks/useSecurityPolicy', () => ({ useSecurityPolicy: () => ({ tunnelSafe: api.tunnelSafe }) }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: vi.fn((value: unknown) => [value, vi.fn()]),
  useRef: (current: unknown) => ({ current }),
  useEffect: vi.fn()
}))
import { useState, useEffect } from 'react'

beforeEach(() => {
  vi.clearAllMocks()
  api.tunnelSafe = false
})

it('shows a manual entry only for an approved Halo profile', () => {
  api.tunnelSafe = true
  expect(render('stopped', 'relay').buttons.has('Turn On')).toBe(false)
  expect(render('stopped', 'relay', false, true).buttons.has('Turn On')).toBe(false)
  api.tunnelSafe = false
  expect(render('stopped', 'relay', false, false).buttons.has('Turn On')).toBe(false)
  expect(render('stopped', 'named', false, true).buttons.has('Turn On')).toBe(false)
  expect(render('stopped', 'relay', false, true).buttons.has('Turn On')).toBe(true)
})

it.each([true, false])('retries saving a stop even when profile availability changes to %s', async available => {
  const { labels, buttons } = render('stopped', 'relay', false, available, 'relay')
  expect([...labels].some(label => label.includes('reconnect'))).toBe(true)
  expect(buttons.has('Turn On')).toBe(false)
  await buttons.get('Retry')!.onClick()
  expect(api.disableTunnel).toHaveBeenCalledOnce()
  expect(api.enableTunnel).not.toHaveBeenCalled()
})

it('retries the master switch even after LAN and the relay have stopped', async () => {
  const { labels, buttons } = render('stopped', 'relay', false, false, 'all')
  expect([...labels].some(label => label.includes('LAN'))).toBe(true)
  await buttons.get('Retry')!.onClick()
  expect(api.disableRemoteAccess).toHaveBeenCalledOnce()
  expect(api.disableTunnel).not.toHaveBeenCalled()
})

function render(status: RemoteAccessStatus['tunnel']['status'], mode: RemoteAccessStatus['tunnel']['mode'] = 'relay', pairing = false, configuredRelay?: boolean, relayStopUnsaved?: 'relay' | 'all') {
  vi.mocked(useState).mockReturnValueOnce([{
    configuredRelay, relayStopUnsaved, enabled: relayStopUnsaved !== 'all', server: {}, clients: 0, tunnel: { mode, status },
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

it('keeps count changes during initial load, updates to zero and unsubscribes', async () => {
  const offCount = vi.fn(), offStatus = vi.fn()
  api.onRemoteClientCount.mockReturnValueOnce(offCount)
  api.onRemoteStatusChange.mockReturnValueOnce(offStatus)
  const snapshot = { clients: 0, enabled: true, tunnel: { status: 'running' } }
  api.getRemoteStatus.mockResolvedValueOnce({ success: true, data: snapshot })
  let state: unknown = null
  vi.mocked(useState).mockReturnValueOnce([null, next => { state = typeof next === 'function' ? next(state) : next }])
  RemoteAccessSection({})
  const cleanup = vi.mocked(useEffect).mock.calls[0][0]()
  const count = api.onRemoteClientCount.mock.calls[0][0]
  count(1)
  await vi.waitFor(() => expect(state).toEqual({ ...snapshot, clients: 1 }))
  count(2)
  expect(state).toEqual({ ...snapshot, clients: 2 })
  count(0)
  expect(state).toEqual(snapshot)
  expect(api.getRemoteStatus).toHaveBeenCalledOnce()
  if (cleanup) cleanup()
  expect(offCount).toHaveBeenCalledOnce()
  expect(offStatus).toHaveBeenCalledOnce()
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
