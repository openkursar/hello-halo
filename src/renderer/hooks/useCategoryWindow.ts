import { useEffect, useMemo, useState } from 'react'
import { categoryRowKey, type CategoryRef, type ConversationCategories } from '../../shared/types/conversation-categories'
import { readCategoryRefs, setCategoryWindow, type CategoryState } from '../stores/conversation-categories.store'
import { CATEGORY_PEEK } from '../stores/category-changes'

export function useCategoryWindow(space: string, state: CategoryState, shown: Record<string, number>, pages: ReadonlyMap<string, number>,
  since: number, auto: string | undefined, activity: string) {
  useEffect(() => {
    if (!state.window) return
    const limits: Record<string, number> = Object.fromEntries(pages)
    for (const [key, count] of Object.entries(shown)) if (key === 'conversations' || key.startsWith('dh:')) limits[key] = count
    state.groups.forEach(({ id }, index) => {
      const visible = state.showAll || index < CATEGORY_PEEK
      if (auto === id || (visible && state.open[id] !== false)) {
        if (index >= CATEGORY_PEEK || state.shown[id]) limits[`category:${id}`] = state.shown[id] ?? 10
      } else if (index < CATEGORY_PEEK) limits[`category:${id}`] = 0
    })
    const demand = { limits, refs: [], since }
    setCategoryWindow(space, demand, JSON.stringify([demand, activity]))
  }, [space, state, shown, pages, since, auto, activity])
}

interface Lookups extends ConversationCategories {
  revision: string
  space: string
  known: Set<string>
  checked: Set<string>
}

// Source pages can contain a filed or hidden row beyond the open category's window.
export function useCategoryLookups(space: string, state: CategoryState, refs: CategoryRef[]) {
  const [extra, setExtra] = useState<Lookups>()
  const [failed, setFailed] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  const current = extra?.space === space && extra.revision === state.revision ? extra : undefined
  const known = useMemo(() => state.window && new Set([...state.window.keys, ...(current?.known ?? [])]), [state.window, current])
  const pending = useMemo(() => {
    if (!known) return ''
    const batch: CategoryRef[] = []
    let bytes = 0
    for (const ref of refs) {
      const key = categoryRowKey(ref)
      if (known.has(key) || current?.checked.has(key)) continue
      bytes += JSON.stringify(ref).length * 3 + 1
      if (bytes > 90000) break
      batch.push(ref)
      if (batch.length === 100) break
    }
    return batch.length ? JSON.stringify(batch) : ''
  }, [known, refs, current])
  useEffect(() => {
    const revision = state.revision
    setFailed(undefined)
    if (!revision || !pending) return
    let disposed = false
    const batch: CategoryRef[] = JSON.parse(pending)
    void readCategoryRefs(space, revision, batch).then(result => {
      if (disposed || !result) return
      const known = new Set(current?.known)
      for (const key of result.window?.keys ?? []) known.add(key)
      const checked = new Set(current?.checked)
      for (const ref of batch) checked.add(categoryRowKey(ref))
      setExtra({ space, revision, known, checked, groups: [], byRow: { ...current?.byRow, ...result.byRow }, states: { ...current?.states, ...result.states } })
    }).catch(() => {
      if (disposed) return
      setFailed(pending)
      console.warn('[Categories] Source membership lookup failed', { space })
    })
    return () => { disposed = true }
  }, [space, state.revision, current, pending, attempt])
  const categories = useMemo(() => current && state.window ? { ...state, byRow: { ...current.byRow, ...state.byRow }, states: { ...current.states, ...state.states } } : state, [current, state])
  const retry = pending && pending === failed ? () => setAttempt(value => value + 1) : undefined
  return { known, categories, loading: !!pending && !retry, retry }
}
