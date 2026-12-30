import { useEffect, useSyncExternalStore } from 'react'
import { createStore } from 'zustand/vanilla'
import { applyCategoryDelta } from './category-changes'
import type { CategoryWindow } from '../../shared/types/conversation-categories'
import { MAX_ORGANIZATION_BYTES, MAX_ORGANIZATION_MOVES, type CategoryEvent, type CategoryPatch, type ConversationCategories, type OrganizationAction } from '../../shared/types/conversation-categories'
import { api } from '../api'
import { useNotificationStore } from './notification.store'
import i18n from '../i18n'
export { categoryRowKey } from '../../shared/types/conversation-categories'
export type { Category, CategoryRef, Assignment } from '../../shared/types/conversation-categories'

interface Preferences {
  open: Record<string, boolean>
  shown: Record<string, number>
  showAll: boolean
}
export type CategoryState = ConversationCategories & Preferences & { revision?: string }
const defaults: Preferences = { open: {}, shown: {}, showAll: false }
export const EMPTY_CATEGORIES: CategoryState = { groups: [], byRow: {}, ...defaults }
interface CategoryReveal { space: string; key: string; team?: { teamId: string; epochId: string } }
const data = createStore(() => ({ scope: '', host: '', revision: 0, reveal: null as null | CategoryReveal }))
interface Entry {
  space: string
  state: CategoryState
  context?: string
  preferenceKey?: string
  readers: number
  loading?: Promise<void>
  // Broadcasts may arrive before the write response, even followed by another edit.
  saving?: Set<string>
  pending?: string
  // A partial window can lag behind the events already delivered to the star index.
  windowRevision?: string
  lastWrite?: string
  demand?: CategoryWindow
  signature?: string
}
const cache = new Map<string, Entry>()
const refresh = () => data.setState(s => ({ revision: s.revision + 1 }))
let subscribeViews: ((spaces: string[]) => void) | undefined
const starViews = new Set<readonly string[]>()
export function retainStarViews(spaces: readonly string[]) {
  starViews.add(spaces)
  publishViews()
  return () => { starViews.delete(spaces); publishViews() }
}
type StarListener = (space: string, id: string, pinned: boolean, updatedAt?: string) => void
let onStar: StarListener | undefined
let onGap: ((space: string) => void) | undefined
export function subscribeCategoryStars(listener: StarListener, gap: typeof onGap) {
  onStar = listener
  onGap = gap
  return () => { onStar = undefined; onGap = undefined }
}
export function watchCategoryViews(send?: typeof subscribeViews) {
  subscribeViews = send
  publishViews()
}
function publishViews() {
  const spaces = new Set([...cache.values()].filter(entry => entry.readers > 0).map(entry => entry.space))
  for (const list of starViews) for (const id of list) spaces.add(id)
  subscribeViews?.(data.getState().scope ? [...spaces].slice(0, 100) : [])
}
let generation = 0
export function setCategoryScope(host: string, reset = false) {
  if (!reset && host === data.getState().host) return
  cache.clear()
  const scope = host ? `${host}:${++generation}` : ''
  data.setState({ scope, host, reveal: null })
  publishViews()
}
export function categoryStorageKey(space: string) {
  const { host } = data.getState()
  return space && host ? 'halo-category-view:' + JSON.stringify([host, space]) : ''
}
function preferences(key: string, groups: CategoryState['groups']): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!saved) return defaults
    const ids = new Set(groups.map(g => g.id))
    const open = Object.fromEntries(Object.entries<boolean>(saved.open ?? {}).filter(([id, v]) => ids.has(id) && typeof v === 'boolean'))
    const shown = Object.fromEntries(Object.entries<number>(saved.shown ?? {}).filter(([id, v]) => ids.has(id) && Number.isSafeInteger(v) && v > 0))
    return { open, shown, showAll: saved.showAll === true }
  } catch {
    console.warn('[Categories] Could not read sidebar preferences')
    return defaults
  }
}
function persistView(key: string, { open, shown, showAll }: Preferences) {
  try { localStorage.setItem(key, JSON.stringify({ open, shown, showAll })) }
  catch { console.warn('[Categories] Could not persist sidebar preferences') }
}
export function getCategories(space: string) {
  return cache.get(categoryStorageKey(space))?.state ?? EMPTY_CATEGORIES
}
export function loadCategories(space: string, revision?: string): Promise<void> {
  const key = categoryStorageKey(space)
  if (!key) return Promise.resolve()
  const entry: Entry = cache.get(key) ?? { space, state: EMPTY_CATEGORIES, readers: 0 }
  cache.set(key, entry)
  if (revision && revision === entry.state.revision) return Promise.resolve()
  if (entry.saving || entry.loading) {
    if (entry.pending !== '*') entry.pending = revision ?? '*'
    return entry.loading ?? Promise.resolve()
  }
  const demand = entry.demand
  const windowRevision = entry.windowRevision
  const request = demand ? api.getConversationCategories(space, entry.context, undefined, demand)
    : api.getConversationCategories(space, entry.context, entry.state.revision)
  entry.loading = request.then(result => {
    if (cache.get(key) !== entry) return
    if (!result.success || !result.data) {
      if (result.error === 'CATEGORY_IDENTITY' && entry.context) setCategoryScope(data.getState().host, true)
      throw new Error('Category read refused')
    }
    if (!('groups' in result.data)) {
      if (!demand && result.data.revision === entry.state.revision) return
      throw new Error('Missing category snapshot')
    }
    if (result.data.nextCursor) throw new Error('Incomplete category window')
    const { groups, byRow, states, revision, context, preferenceKey, window } = result.data
    if (entry.windowRevision === windowRevision || entry.windowRevision === revision) entry.windowRevision = undefined
    if (!window) {
      entry.demand = undefined
      entry.signature = undefined
    }
    entry.context = context
    entry.preferenceKey = `${key}:${preferenceKey}`
    entry.state = { groups, byRow, states, revision, window, ...preferences(entry.preferenceKey, groups) }
    refresh()
  }).catch(() => {
    console.warn('[Categories] Could not refresh workspace')
  }).finally(() => {
    entry.loading = undefined
    reconcile(key, entry)
  })
  return entry.loading
}
function reconcile(key: string, entry: Entry) {
  const pending = entry.pending
  entry.pending = undefined
  if (cache.get(key) === entry && pending && pending !== entry.state.revision) void loadCategories(entry.space)
}
function applyEvent(entry: Entry, event: CategoryEvent) {
  const revision = entry.windowRevision ?? entry.state.revision
  if (event.revision === revision || entry.saving?.has(event.revision)) return
  if (entry.saving && entry.saving.size < 64) entry.saving.add(event.revision)
  const windowed = entry.state.window || entry.windowRevision
  const delta = revision && event.previousRevision === revision ? event.delta : undefined
  const next = delta && !windowed && !entry.loading ? applyCategoryDelta(entry.state, delta) : undefined
  if (!delta || (!windowed && !next)) {
    console.warn('[Categories] Recovering unconfirmed changes', { space: entry.space, revision: event.revision })
    entry.windowRevision = undefined
    onGap?.(entry.space)
    void loadCategories(entry.space, event.revision)
    return
  }
  if (next) {
    if (next.open !== entry.state.open && entry.preferenceKey) persistView(entry.preferenceKey, next)
    entry.state = { ...next, revision: event.revision }
  } else {
    entry.windowRevision = event.revision
    void loadCategories(entry.space, event.revision)
  }
  const action = delta.state
  if (action?.type === 'pin' && action.ref.kind === 'chat') onStar?.(entry.space, action.ref.conversationId, action.pinned, delta.updatedAt)
  if (next) refresh()
}
export function refreshCategories(event?: CategoryEvent) {
  if (event?.reset) return setCategoryScope(data.getState().host, true)
  if (!event?.spaceId) {
    for (const entry of cache.values()) {
      if (event && entry.context && entry.context !== event.context) return setCategoryScope(data.getState().host, true)
      if (entry.readers) void loadCategories(entry.space)
    }
    return
  }
  const entry = cache.get(categoryStorageKey(event.spaceId))
  if (!entry || event.revision === entry.lastWrite || event.revision === entry.state.revision) return
  if (entry.context && entry.context !== event.context) return
  applyEvent(entry, event)
}
export function setCategoryWindow(space: string, demand: CategoryWindow, signature: string) {
  const entry = cache.get(categoryStorageKey(space))
  if (!entry?.state.window || signature === entry.signature) return
  entry.signature = signature
  entry.demand = demand
  void loadCategories(space)
}

export async function readCategoryRefs(space: string, revision: string, refs: CategoryWindow['refs']) {
  const key = categoryStorageKey(space)
  const entry = cache.get(key)
  if (!entry || entry.state.revision !== revision || !entry.context) return
  const result = await api.getConversationCategories(space, entry.context, revision, { exact: true, refs })
  if (cache.get(key) !== entry || entry.state.revision !== revision) return
  if (!result.success || !result.data || !('groups' in result.data) || result.data.revision !== revision || result.data.context !== entry.context) {
    if (result.error === 'CATEGORY_CONFLICT' || result.error === 'CATEGORY_IDENTITY') void loadCategories(space)
    throw new Error('Category lookup unavailable')
  }
  return result.data
}

export function useCategories(space: string) {
  const scope = useCategoryScope()
  useEffect(() => {
    const key = categoryStorageKey(space)
    if (!key) return
    const entry: Entry = cache.get(key) ?? { space, state: EMPTY_CATEGORIES, readers: 0 }
    cache.set(key, entry)
    if (++entry.readers === 1) {
      publishViews()
      if (!entry.state.revision) void loadCategories(space)
    }
    return () => {
      if (!--entry.readers && cache.get(key) === entry) {
        cache.delete(key)
        publishViews()
      }
    }
  }, [space, scope])
  return useSyncExternalStore(data.subscribe, () => getCategories(space))
}
export const categoryScope = () => data.getState().scope
export function useCategoryScope() {
  return useSyncExternalStore(data.subscribe, categoryScope)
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
export function saveCategoryView(space: string, next: CategoryState) {
  const entry = cache.get(categoryStorageKey(space))
  if (!entry?.preferenceKey || entry.state.revision !== next.revision) return false
  persistView(entry.preferenceKey, next)
  entry.state = { ...entry.state, open: next.open, shown: next.shown, showAll: next.showAll }
  refresh()
  return true
}
function failure(code?: string) {
  const t = i18n.t.bind(i18n)
  const title = code === 'CATEGORY_LIMIT' ? t('Select fewer conversations and try again.')
    : code === 'CATEGORY_UNAVAILABLE' ? t('Conversation organization is unavailable. Your change was not saved.')
    : code === 'CATEGORY_WAITING' ? t('Answer the pending question before hiding this task.')
    : code === 'CATEGORY_DUPLICATE' ? t('A category with this name already exists.')
    : code === 'CATEGORY_CONFLICT' ? t('This changed elsewhere. Review the latest version and try again.')
    : t('Could not confirm the change. Check the list and try again.')
  useNotificationStore.getState().show({ title, variant: 'error', duration: 5000 })
  return false as const
}
export async function saveCategories(space: string, scope: string, patch: CategoryPatch, revision?: string) {
  const key = categoryStorageKey(space)
  const entry = cache.get(key)
  if (!entry || data.getState().scope !== scope || !revision || !entry.context) {
    console.warn('[Categories] Write blocked: no active workspace snapshot')
    return failure('CATEGORY_UNAVAILABLE')
  }
  if ((patch.moves?.length ?? 0) > MAX_ORGANIZATION_MOVES || new TextEncoder().encode(JSON.stringify(patch)).length > MAX_ORGANIZATION_BYTES) return failure('CATEGORY_LIMIT')
  if (entry.loading) await entry.loading
  if (cache.get(key) !== entry) return false
  if (entry.saving || entry.loading) return failure()
  entry.saving = new Set()
  let error: string | undefined
  try {
    const result = await api.saveConversationCategories(space, entry.context, revision, patch)
    if (cache.get(key) !== entry) return false
    if (!result.success || !result.data) error = result.error
    else {
      entry.lastWrite = result.data.revision
      applyEvent(entry, result.data)
      return { ...result.data.delta, revision: result.data.revision, undo: result.data.undo }
    }
  } catch {
    console.warn('[Categories] Write not confirmed; refreshing workspace')
  } finally {
    entry.saving = undefined
    reconcile(key, entry)
  }
  if (cache.get(key) !== entry) return false
  await (entry.loading ?? loadCategories(space))
  return cache.get(key) === entry ? failure(error) : false
}
export async function saveOrganizationAction(space: string, state: CategoryState, action: OrganizationAction) {
  return !!await saveCategories(space, data.getState().scope, { state: action }, state.revision)
}
export function forgetCategorySpace(space: string) {
  const key = categoryStorageKey(space)
  const preferenceKey = cache.get(key)?.preferenceKey
  try { if (preferenceKey) localStorage.removeItem(preferenceKey) } catch { console.warn('[Categories] Could not remove sidebar preferences') }
  cache.delete(key)
  refresh()
}
export function forgetCategoryTeam(space: string, teamId: string) {
  const entry = cache.get(categoryStorageKey(space))
  if (entry && Object.values(entry.state.byRow).some(({ ref }) => ref.kind === 'team' && ref.teamId === teamId)) void loadCategories(space)
}
export function syncCategoryStorage(event: StorageEvent) {
  for (const entry of cache.values()) {
    if (!entry.preferenceKey || (event.key !== null && event.key !== entry.preferenceKey)) continue
    entry.state = { ...entry.state, ...preferences(entry.preferenceKey, entry.state.groups) }
    refresh()
  }
}
