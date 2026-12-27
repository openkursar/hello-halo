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
