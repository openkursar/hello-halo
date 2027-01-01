import { useCallback, useEffect, useRef, useState } from 'react'
import type { AutomationRunWithSummary } from '../../../shared/apps/app-types'
import { api } from '../../api'
import { useAppsStore } from '../../stores/apps.store'

const PAGE_SIZE = 30

export function useActivityRuns(appId: string) {
  const latest = useAppsStore(state => state.appStates[appId]?.lastRunAtMs)
  const running = useAppsStore(state => state.appStates[appId]?.runningRunId)
  const [runs, setRuns] = useState<AutomationRunWithSummary[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const request = useRef(0)

  const load = useCallback(async (offset = 0) => {
    const revision = ++request.current
    setLoading(true)
    try {
      const response = await api.appGetRuns(appId, { limit: PAGE_SIZE, offset })
      if (revision !== request.current) return
      if (!response.success || !Array.isArray(response.data)) throw new Error(response.error ?? 'Run history unavailable')
      const page = response.data as AutomationRunWithSummary[]
      setRuns(current => {
        const byId = new Map(current.map(run => [run.runId, run]))
        for (const run of page) byId.set(run.runId, run)
        return [...byId.values()].sort((a, b) => b.startedAt - a.startedAt)
      })
      setHasMore(page.length === PAGE_SIZE)
      setFailed(false)
    } catch (error) {
      if (revision !== request.current) return
      console.warn('[ActivityThread] Could not load run history', { appId, offset, error })
      setFailed(true)
    } finally {
      if (revision === request.current) setLoading(false)
    }
  }, [appId])

  useEffect(() => {
    setRuns([])
    setHasMore(false)
    return () => { request.current++ }
  }, [appId])
  useEffect(() => { void load() }, [load, latest, running])

  return { runs: runs[0]?.appId === appId ? runs : [], failed, loading, hasMore, reload: load, loadMore: () => hasMore && load(runs.length) }
}
