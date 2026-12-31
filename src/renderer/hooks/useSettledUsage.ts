import { useEffect, useSyncExternalStore } from 'react'
import type { ApiResponse } from '../api/_shared'
import { retainUsageChanges, subscribeUsageReset, usageGeneration } from '../lib/usage-changes'
import { useUsageQuery } from './useUsageQuery'

// A result can arrive before the writer's batch. After it settles, only resets invalidate it.
const SETTLE_WINDOW_MS = 5_000
const noSubscription = () => () => {}

export function useSettledUsage<T>(operation: string, key: string | null, read: () => Promise<ApiResponse<T>>) {
  const enabled = key !== null
  const generation = useSyncExternalStore(enabled ? subscribeUsageReset : noSubscription, usageGeneration, usageGeneration)
  const { data, stale, failed, reload } = useUsageQuery(operation, `${generation}:${key}`, read, { enabled })
  useEffect(() => {
    if (!enabled) return
    const release = retainUsageChanges(change => { if (!change.reset) reload() })
    const timer = setTimeout(release, SETTLE_WINDOW_MS)
    return () => {
      clearTimeout(timer)
      release()
    }
  }, [enabled, key, reload])
  return { data: stale || !enabled ? undefined : data, failed, reload }
}
