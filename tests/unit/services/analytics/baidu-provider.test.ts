import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { send, once } = vi.hoisted(() => ({ send: vi.fn(), once: vi.fn() }))

vi.mock('electron', () => ({
  app: {
    isPackaged: false, getPath: () => '/tmp', getName: () => 'halo',
    getAppPath: () => process.cwd(), getVersion: () => '0.0.0',
  },
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: { isLoading: () => false, send, once },
    }],
  },
}))

import { BaiduProvider } from '../../../../src/main/services/analytics/providers/baidu'
import type { UserContext } from '../../../../src/main/services/analytics/types'

const context: UserContext = {
  userId: 'user-001',
  appVersion: '1.0.0',
  platform: 'darwin',
  arch: 'arm64',
  electronVersion: '29.0.0',
}

describe('Baidu provider payload', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    send.mockClear()
    once.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends the event-level contract only; properties are not claimed as dimensions', async () => {
    const provider = new BaiduProvider({ siteId: 'site-1' })
    await provider.init('user-001')
    await provider.track({
      name: 'team.member.run.started',
      properties: { triggerType: 'human_message', teamId: 'team-1' },
      timestamp: 123,
    }, context)
    await vi.advanceTimersByTimeAsync(100)

    expect(send).toHaveBeenCalledWith('analytics:track', {
      type: 'trackEvent',
      category: 'app',
      action: 'team.member.run.started',
      label: '1.0.0',
      value: 123,
    })
  })
})
