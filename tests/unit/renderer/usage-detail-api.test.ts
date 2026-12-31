import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { usageApi } from '../../../src/renderer/api/usage.api'
import { clearServerUrl, setServerUrl } from '../../../src/renderer/api/transport'

const query = { activityId: 'example' }
const counts = { requests: 1, attempts: 1, retries: 0, dispatches: 1 }
const absent = { quality: 'absent', value: null }
const components = { input: absent, output: absent, reasoning: absent, cacheCreation: absent, cacheRead: absent, inputInclusive: false }
const attempt = { requestId: 'request', attempt: 1, coverage: 'none', components }

beforeEach(() => {
  vi.stubGlobal('window', { Capacitor: { isNativePlatform: () => true } })
  vi.stubGlobal('localStorage', { getItem: () => null })
  setServerUrl('https://server.example.org')
})

afterEach(() => {
  clearServerUrl()
  vi.unstubAllGlobals()
})

it('rejects incompatible remote details before rendering, including a missing composition on a later attempt', async () => {
  for (const data of [{ attempts: [] }, { counts, attempts: [attempt, { attempt: 2, coverage: 'partial' }] }]) {
    vi.stubGlobal('fetch', async () => Response.json({ success: true, data }))
    expect(await usageApi.usageGetActivityDetail(query)).toEqual({ success: false, code: 'USAGE_INCOMPATIBLE_ACTIVITY_DETAIL' })
  }
})

it('preserves current detail pages, deleted activities and host failures', async () => {
  for (const response of [
    { success: true, data: { counts, attempts: [attempt] } },
    { success: true, data: { counts, attempts: [] } },
    { success: true, data: null },
    { success: false, code: 'USAGE_READ_FAILED' },
  ]) {
    vi.stubGlobal('fetch', async () => Response.json(response))
    expect(await usageApi.usageGetActivityDetail(query)).toEqual(response)
  }
})
