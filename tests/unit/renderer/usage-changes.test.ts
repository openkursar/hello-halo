import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UsageChange } from '../../../src/shared/types/usage'
import {
  observeVisibleUsage, retainUsageChanges, subscribeUsageDelivery, subscribeUsageReset, usageGeneration, usageRevision,
} from '../../../src/renderer/lib/usage-changes'

const api = vi.hoisted(() => ({
  onUsageChanged: vi.fn<[(change: UsageChange) => void], () => void>(),
  onWsStateChange: vi.fn(),
}))
vi.mock('../../../src/renderer/api', () => ({ api }))

const page = Object.assign(new EventTarget(), { hidden: false })
const stop = vi.fn()
const stopRecovery = vi.fn()
let emit: (change: UsageChange) => void
let connection: (state: string) => void
const releases: (() => void)[] = []

beforeEach(() => {
  page.hidden = false
  vi.stubGlobal('document', page)
  api.onUsageChanged.mockImplementation(callback => { emit = callback; return stop })
  api.onWsStateChange.mockImplementation(callback => { connection = callback; return stopRecovery })
})
afterEach(() => {
  for (const release of releases.splice(0)) release()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('visible usage subscriptions', () => {
  it('shares one subscription, isolates delivery status and invalidates settled views after a reconnect', () => {
    const dashboard = vi.fn(), delivery = vi.fn(), review = vi.fn(), activity = vi.fn()
    const revision = usageRevision(), generation = usageGeneration()
    const release = retainUsageChanges(dashboard)
    releases.push(release, subscribeUsageDelivery(delivery), subscribeUsageReset(review), subscribeUsageReset(activity))
    expect(api.onUsageChanged).toHaveBeenCalledTimes(1)
    emit({ at: 1, delivery: true })
    expect(delivery).toHaveBeenCalledTimes(1)
    expect(dashboard).not.toHaveBeenCalled()
    expect(usageRevision()).toBe(revision + 1)
    emit({ at: 2 })
    expect(dashboard).toHaveBeenCalledTimes(1)
    expect(review).not.toHaveBeenCalled()
    expect(activity).not.toHaveBeenCalled()
    release()
    release()
    expect(stop).not.toHaveBeenCalled()
    emit({ at: 3, reset: true, delivery: true })
    expect(review).toHaveBeenCalledTimes(1)
    expect(activity).toHaveBeenCalledTimes(1)
    expect(usageGeneration()).toBe(generation + 1)
    connection('disconnected')
    connection('connected')
    expect(review).toHaveBeenCalledTimes(2)
    expect(activity).toHaveBeenCalledTimes(2)
    for (const off of releases.splice(0)) off()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(stopRecovery).toHaveBeenCalledTimes(1)
  })

  it('coalesces only relevant hidden changes, while a reset always crosses the selected range', () => {
    const update = vi.fn()
    releases.push(observeVisibleUsage(update, event => event.workDays?.includes('2026-01-02') ?? true))
    emit({ at: 1, workDays: ['2025-12-31'] })
    page.hidden = true
    emit({ at: 2, workDays: ['2026-01-02'] })
    emit({ at: 3, workDays: ['2025-12-31'] })
    expect(update).not.toHaveBeenCalled()
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    page.dispatchEvent(new Event('visibilitychange'))
    expect(update).toHaveBeenCalledTimes(1)
    emit({ at: 4, workDays: [], reset: true })
    expect(update).toHaveBeenCalledTimes(2)
  })
})
