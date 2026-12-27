/**
 * Round 27 — updateAppOverrides reflects confirmed fields in existing store app
 * records even when refreshApp fails to fetch fresh detail.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const apiMocks = vi.hoisted(() => ({
  appUpdateOverrides: vi.fn(),
  appGet: vi.fn(),
}))

vi.mock('../../../src/renderer/api', () => ({ api: apiMocks }))
vi.mock('../../../src/renderer/i18n', () => ({ default: { t: (s: string) => s }, i18n: { t: (s: string) => s } }))
vi.mock('../../../src/renderer/stores/notification.store', () => ({
  useNotificationStore: { getState: () => ({ addNotification: vi.fn(), show: vi.fn() }) },
}))

import { useAppsStore } from '../../../src/renderer/stores/apps.store'

describe('round-27 store updateAppOverrides with failing detail refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAppsStore.setState({
      apps: [{ id: 'app-27', spec: { type: 'automation' }, status: 'installed', userOverrides: { observabilityEnabled: false } } as any],
    })
  })

  it('confirmed On write + failing refresh keeps observabilityEnabled: true in existing app record (not old Off)', async () => {
    apiMocks.appUpdateOverrides.mockResolvedValue({ success: true, data: {} })
    apiMocks.appGet.mockResolvedValue({ success: false, error: 'detail unavailable' }) // refreshApp fails -> keeps record in store
    const ok = await useAppsStore.getState().updateAppOverrides('app-27', { observabilityEnabled: true })
    expect(ok).toBe(true)
    const rec = useAppsStore.getState().apps.find(a => a.id === 'app-27')
    expect(rec?.userOverrides.observabilityEnabled).toBe(true) // confirmed field reflected immediately
  })

  it('confirmed Follow global (undefined) write clears stale override in existing record even if refresh fails', async () => {
    useAppsStore.setState({ apps: [{ id: 'app-27', spec: { type: 'automation' }, status: 'installed', userOverrides: { observabilityEnabled: true } } as any] })
    apiMocks.appUpdateOverrides.mockResolvedValue({ success: true })
    apiMocks.appGet.mockRejectedValue(new Error('network down')) // refreshApp catch branch
    await useAppsStore.getState().updateAppOverrides('app-27', { observabilityEnabled: undefined })
    const rec = useAppsStore.getState().apps.find(a => a.id === 'app-27')
    expect('observabilityEnabled' in (rec?.userOverrides ?? {})).toBe(true)
    expect(rec?.userOverrides.observabilityEnabled).toBeUndefined()
  })
})

describe('round-28 immediate update scoped to observabilityEnabled only (no mcpContext clobber)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAppsStore.setState({
      apps: [{ id: 'mcp-1', spec: { type: 'mcp' }, status: 'installed', userOverrides: {
        observabilityEnabled: false,
        mcpContext: { loading: 'deferred', summary: 'original description' },
      } } as any],
    })
  })

  it('description-only mcpContext patch + failing detail refresh does NOT blank loading mode or corrupt mcpContext in store', async () => {
    apiMocks.appUpdateOverrides.mockResolvedValue({ success: true })
    apiMocks.appGet.mockResolvedValue({ success: false, error: 'refresh failed' })
    const ok = await useAppsStore.getState().updateAppOverrides('mcp-1', { mcpContext: { summary: 'new desc' } as any })
    expect(ok).toBe(true)
    const mc = useAppsStore.getState().apps.find(a => a.id === 'mcp-1')?.userOverrides.mcpContext
    expect(mc?.loading).toBe('deferred') // NOT reverted to Always load
    expect(mc?.summary).toBe('original description') // local partial patch not blindly substituted for merged record
  })

  it('mode-only mcpContext patch + failing refresh does NOT blank summary; successful refresh path still updates full mcpContext', async () => {
    apiMocks.appUpdateOverrides.mockResolvedValue({ success: true })
    apiMocks.appGet.mockResolvedValue({ success: false, error: 'refresh failed' })
    await useAppsStore.getState().updateAppOverrides('mcp-1', { mcpContext: { loading: 'always' } as any })
    let mc = useAppsStore.getState().apps.find(a => a.id === 'mcp-1')?.userOverrides.mcpContext
    expect(mc?.summary).toBe('original description') // summary not blanked on failed refresh

    // Now successful refresh with server-merged mcpContext still updates as before:
    apiMocks.appGet.mockResolvedValue({ success: true, data: {
      id: 'mcp-1', spec: { type: 'mcp' }, status: 'installed',
      userOverrides: { observabilityEnabled: false, mcpContext: { loading: 'always', summary: 'original description' } },
    } })
    await useAppsStore.getState().updateAppOverrides('mcp-1', { mcpContext: { loading: 'always' } as any })
    mc = useAppsStore.getState().apps.find(a => a.id === 'mcp-1')?.userOverrides.mcpContext
    expect(mc).toEqual({ loading: 'always', summary: 'original description' })
  })

  it('observabilityEnabled immediate update still works (including reset to Follow global) without touching mcpContext', async () => {
    apiMocks.appUpdateOverrides.mockResolvedValue({ success: true })
    apiMocks.appGet.mockResolvedValue({ success: false, error: 'refresh failed' })
    await useAppsStore.getState().updateAppOverrides('mcp-1', { observabilityEnabled: true })
    let u = useAppsStore.getState().apps.find(a => a.id === 'mcp-1')!.userOverrides
    expect(u.observabilityEnabled).toBe(true)
    expect(u.mcpContext).toEqual({ loading: 'deferred', summary: 'original description' }) // untouched

    await useAppsStore.getState().updateAppOverrides('mcp-1', { observabilityEnabled: undefined })
    u = useAppsStore.getState().apps.find(a => a.id === 'mcp-1')!.userOverrides
    expect(u.observabilityEnabled).toBeUndefined() // reset to Follow global
    expect(u.mcpContext).toEqual({ loading: 'deferred', summary: 'original description' })
  })
})
