import { useSyncExternalStore } from 'react'
import { createStore } from 'zustand/vanilla'
import { teamTaskKey } from './team-chat-pins.store'

export type CategoryRef =
  | { kind: 'chat'; conversationId: string }
  | { kind: 'app'; appId: string; conversationId: string }
  | { kind: 'team'; teamId: string; epochId: string }
export type Category = { id: string; name: string }
export type Assignment = { categoryId: string; ref: CategoryRef }
export interface CategoryState {
  groups: Category[]
  byRow: Record<string, Assignment>
  open: Record<string, boolean>
  shown: Record<string, number>
  showAll: boolean
}
export const EMPTY_CATEGORIES: CategoryState = { groups: [], byRow: {}, open: {}, shown: {}, showAll: false }
const PREFIX = 'halo-conversation-categories:'
interface CategoryReveal { space: string; key: string; team?: { teamId: string; epochId: string } }
const data = createStore(() => ({ scope: '', revision: 0, reveal: null as null | CategoryReveal }))
const cache = new Map<string, { raw?: string | null; state: CategoryState }>()
const refresh = () => data.setState(s => ({ revision: s.revision + 1 }))

export function setCategoryScope(scope: string) {
  if (scope === data.getState().scope) return
  cache.clear()
  data.setState({ scope, reveal: null })
}
export function categoryStorageKey(space: string) {
  const { scope } = data.getState()
  return space && scope ? PREFIX + JSON.stringify([scope, space]) : ''
}
export function categoryRowKey(ref: CategoryRef) {
  return ref.kind === 'team' ? teamTaskKey(ref.teamId, ref.epochId) : ref.conversationId
}
function validRef(ref: CategoryRef) {
  const id = (s: unknown) => typeof s === 'string' && !!s
  return ref && (ref.kind === 'team' ? id(ref.teamId) && id(ref.epochId)
    : (ref.kind === 'chat' || (ref.kind === 'app' && id(ref.appId))) && id(ref.conversationId))
}

function decode(raw: string | null): CategoryState {
  if (!raw) return EMPTY_CATEGORIES
  const saved = JSON.parse(raw)
  if (saved.version !== 1 || !Array.isArray(saved.groups)) throw new Error('Unsupported category data')
  const groups: Category[] = saved.groups.filter((g: Category) => g && typeof g.name === 'string' && g.name.trim() && typeof g.id === 'string' && /^[a-z\d-]+$/i.test(g.id))
  const ids = new Set(groups.map(g => g.id))
  const byRow = Object.fromEntries(Object.entries<Assignment>(saved.byRow ?? {}).filter(([key, a]) =>
    a && ids.has(a.categoryId) && validRef(a.ref) && categoryRowKey(a.ref) === key))
  const open = Object.fromEntries(Object.entries<boolean>(saved.open ?? {}).filter(([id, value]) => ids.has(id) && typeof value === 'boolean'))
  const shown = Object.fromEntries(Object.entries<number>(saved.shown ?? {}).filter(([id, value]) => ids.has(id) && Number.isSafeInteger(value) && value > 0))
  return { groups, byRow, open, shown, showAll: saved.showAll === true }
}

function read(key: string): CategoryState {
  if (!key) return EMPTY_CATEGORIES
  const existing = cache.get(key)
  if (existing) return existing.state
  try {
    const raw = localStorage.getItem(key)
    const state = decode(raw)
    cache.set(key, { raw, state })
    return state
  } catch {
    // A missing raw snapshot blocks writes until storage changes or this profile reloads.
    cache.set(key, { state: EMPTY_CATEGORIES })
    console.warn('[ConversationCategories] Local categories unavailable or unsupported; writes disabled')
    return EMPTY_CATEGORIES
  }
}
export function getCategories(space: string) {
  return read(categoryStorageKey(space))
}
export function useCategories(space: string) {
  return useSyncExternalStore(data.subscribe, () => getCategories(space))
}
export function useCategoryScope() {
  return useSyncExternalStore(data.subscribe, () => data.getState().scope)
}
export function useCategoryReveal(space: string) {
  return useSyncExternalStore(data.subscribe, () => {
    const request = data.getState().reveal
    return request?.space === space ? request : null
  })
}
export function requestCategoryReveal(space: string, key: string, team?: CategoryReveal['team']) {
  data.setState({ reveal: { space, key, team } })
}
export function clearCategoryReveal(request: { space: string; key: string }) {
  if (data.getState().reveal === request) data.setState({ reveal: null })
}

/** Publish only after a successful write. A stale window must reload rather than replace another window's changes. */
export function saveCategories(space: string, previous: CategoryState, next: CategoryState): boolean {
  const key = categoryStorageKey(space)
  if (!key || read(key) !== previous) return false
  try {
    const snapshot = cache.get(key)
    if (snapshot?.raw === undefined) return false
    if (snapshot.raw !== localStorage.getItem(key)) {
      console.warn('[ConversationCategories] Another window changed categories; discarded stale edit')
      cache.delete(key)
      refresh()
      return false
    }
    const raw = JSON.stringify({ ...next, version: 1 })
    localStorage.setItem(key, raw)
    cache.set(key, { raw, state: next })
    refresh()
    return true
  } catch {
    console.warn('[ConversationCategories] Could not save local preferences')
    return false
  }
}

export function forgetCategorySpace(space: string) {
  const key = categoryStorageKey(space)
  if (!key) return
  try { localStorage.removeItem(key) } catch { console.warn('[ConversationCategories] Could not remove local preferences') }
  cache.delete(key)
  refresh()
}
export function forgetCategoryRow(space: string, key: string) {
  const current = read(categoryStorageKey(space))
  if (!Object.hasOwn(current.byRow, key)) return
  const { [key]: _removed, ...byRow } = current.byRow
  saveCategories(space, current, { ...current, byRow })
}
export function forgetCategoryTeam(space: string, teamId: string) {
  const current = read(categoryStorageKey(space))
  const entries = Object.entries(current.byRow)
  const kept = entries.filter(([, { ref }]) => ref.kind !== 'team' || ref.teamId !== teamId)
  if (entries.length !== kept.length) saveCategories(space, current, { ...current, byRow: Object.fromEntries(kept) })
}
export function syncCategoryStorage(event: StorageEvent) {
  if (event.key === null) cache.clear()
  else if (!cache.delete(event.key)) return
  refresh()
}
