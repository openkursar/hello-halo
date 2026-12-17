import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ApiResponse } from '../../api/_shared'
import type { UsagePage } from '../../../shared/types/usage'
import type { UsageBookmark } from '../../stores/usage.store'
import { observeVisibleUsage, usageGeneration } from '../../lib/usage-changes'

function recordFailure(operation: string, code?: string) {
  // Usage responses can contain private local data. Log the operation, never the request or response.
  console.warn('[Usage]', operation, code ?? 'Request failed')
}

type QueryOptions<C> = { enabled?: boolean; revision?: number; context?: C }
type QueryState<T, C> = { key: string; data?: T; dataKey?: string; dataRevision?: number; context?: C; loading: boolean; failed: boolean }

export function useUsageQuery<T, C = undefined>(operation: string, key: string, read: () => Promise<ApiResponse<T>>, { enabled = true, revision = 0, context }: QueryOptions<C> = {}) {
  const request = useRef({ read, context, revision })
  const refresh = useRef<() => void>()
  const reload = useCallback(() => { refresh.current?.() }, [])
  const [state, setState] = useState<QueryState<T, C>>({ key, loading: enabled, failed: false })
  useLayoutEffect(() => { request.current = { read, context, revision } })
  useLayoutEffect(() => {
    if (!enabled) return
    let current = true
    let pending = false
    let dirty = false
    const load = async () => {
      if (!current) return
      if (pending) { dirty = true; return }
      if (document.hidden) {
        document.addEventListener('visibilitychange', load, { once: true })
        return
      }
      const { read, context, revision } = request.current
      pending = true
      dirty = false
      setState(previous => ({ ...previous, key, loading: true, failed: false }))
      try {
        const result = await read()
        if (!current) return
        if (result.success && result.data !== undefined) {
          setState({ key, context, dataKey: key, dataRevision: revision, data: result.data, loading: false, failed: false })
        } else {
          recordFailure(operation, result.code)
          setState(previous => ({ ...previous, loading: false, failed: true }))
        }
      } catch {
        if (!current) return
        recordFailure(operation)
        setState(previous => ({ ...previous, loading: false, failed: true }))
      } finally {
        pending = false
        if (current && dirty) void load()
      }
    }
    refresh.current = load
    return () => {
      current = false
      refresh.current = undefined
      document.removeEventListener('visibilitychange', load)
    }
  }, [enabled, key, operation])
  useEffect(reload, [reload, enabled, key, operation, revision])
  const stale = state.dataKey !== key
  return { ...state, stale, failed: state.key === key && state.failed, loading: enabled && (state.key !== key || state.loading && stale), reload }
}

type PageSnapshot<P, C> = { key: string; revision: number; page: P; pages: number; loading: boolean; failed: boolean; context?: C }

export function useUsagePage<P extends UsagePage<unknown>, C = undefined>(operation: string, key: string, read: (cursor?: string) => Promise<ApiResponse<P>>, { enabled = true, revision = 0, context, bookmark }: QueryOptions<C> & { bookmark?: UsageBookmark<P> } = {}) {
  const [snapshot, setSnapshot] = useState<PageSnapshot<P, C> | undefined>(() => bookmark?.current?.key === key
    ? { ...bookmark.current, context, revision: -1, loading: false, failed: false } : undefined)
  const expanded = snapshot?.key === key ? snapshot : undefined
  const first = useUsageQuery(operation, key, () => read(), { enabled: enabled && !expanded, revision, context })
  const retained = expanded ?? (first.stale ? snapshot : undefined)
  const page = retained?.page ?? first.data
  const stale = !expanded && first.stale
  const requestId = useRef(0)
  const pending = useRef(false)
  const latestRevision = useRef(revision)
  useLayoutEffect(() => { latestRevision.current = revision }, [revision])
  useLayoutEffect(() => {
    if (bookmark) bookmark.current = expanded && { key, page: expanded.page, pages: expanded.pages }
  }, [bookmark, key, expanded])
  useLayoutEffect(() => {
    if (snapshot && !expanded && !first.stale) setSnapshot(undefined)
  }, [snapshot, expanded, first.stale])
  useLayoutEffect(() => {
    return () => { requestId.current++; pending.current = false }
  }, [key, enabled])
  const morePage = async () => {
    if (!enabled || (!expanded && (first.stale || first.loading || first.failed)) || !page?.nextCursor || pending.current) return
    const id = ++requestId.current
    pending.current = true
    const previous = expanded ?? { key, revision: first.dataRevision ?? revision, page, pages: 1, context, loading: false, failed: false }
    setSnapshot({ ...previous, loading: true, failed: false })
    try {
      // Offset cursors no longer refer to the same rows after a write. Keep an expanded list
      // still until the reader asks for more, then rebuild only the requested prefix.
      const rebuild = previous.revision !== revision
      let cursor: string | undefined = rebuild ? undefined : page.nextCursor
      const rows = rebuild ? [] : [...page.rows]
      const target = previous.pages + 1
      for (let n = rebuild ? 1 : target; n <= target; n++) {
        const result = await read(cursor)
        if (id !== requestId.current) return
        if (!result.success || !result.data || latestRevision.current !== revision) {
          recordFailure(operation, result.code ?? (latestRevision.current !== revision ? 'Records changed during pagination' : undefined))
          setSnapshot({ ...previous, loading: false, failed: true })
          return
        }
        rows.push(...result.data.rows)
        if (n === target || !result.data.nextCursor) {
          setSnapshot({ key, revision, context, page: { ...result.data, rows }, pages: n, loading: false, failed: false })
          return
        }
        cursor = result.data.nextCursor
      }
    } catch {
      if (id === requestId.current) {
        recordFailure(operation)
        setSnapshot({ ...previous, loading: false, failed: true })
      }
    } finally {
      if (id === requestId.current) pending.current = false
    }
  }
  return { ...first, page, context: retained?.context ?? first.context, stale, failed: !expanded && first.failed, morePage, moreLoading: !!expanded?.loading && pending.current, moreFailed: expanded?.failed ?? false }
}

export function useUsageRevision() {
  const [revision, setRevision] = useState(0)
  useLayoutEffect(() => observeVisibleUsage(() => setRevision(value => value + 1)), [])
  return { revision, generation: usageGeneration() }
}
