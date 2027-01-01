import { createHash, randomUUID } from 'node:crypto'
import { categoryRowKey, type CategoryDelta, type CategoryEvent, type CategoryPatch, type CategoryRead, type CategoryRef } from '../../shared/types/conversation-categories'
import type { CategoryQuery, CategoryWindow, ConversationCategories } from '../../shared/types/conversation-categories'
import type { ConversationCategoryStore } from './conversation-category-store'
import { readNativeWindows, type ChatIndex } from './conversation-organization/native-windows'
import { effects, prepare, refuse, type Inspect } from './conversation-organization/commands'
import { conflict, Revisions } from './conversation-organization/revisions'

interface Dependencies {
  store: ConversationCategoryStore
  spaceExists: (spaceId: string) => boolean
  owner: () => string | undefined
  notify: (event: CategoryEvent) => void
  inspect: Inspect
  chatIndex?: (space: string) => ChatIndex | undefined
  appChats?: (space: string) => ReadonlyMap<string, { appId: string; activeAt: number }>
  taskWindows?: (space: string, owner: string, limits: Record<string, number>, since?: number) => { refs: CategoryRef[]; counts: Record<string, number> }
  star: (space: string, id: string, pinned: boolean) => { updatedAt: string } | null
}
let active: Dependencies | undefined
let principal: string | undefined
let context: string = randomUUID()
const versions = new Map<string, Revisions>()
const views = new Set<string>()
export function setCategoryService(deps: Dependencies | undefined) {
  active = deps
  principal = deps?.owner()
  context = randomUUID()
  versions.clear()
  views.clear()
}
function publish(event: CategoryEvent) {
  try { active?.notify(event) } catch { console.warn('[Categories] Could not publish committed change') }
}
export function syncCategoryIdentity() {
  const owner = active?.owner()
  if (principal === owner) return false
  principal = owner
  versions.clear()
  views.clear()
  context = randomUUID()
  publish({ spaceId: '', revision: '', reset: true })
  return true
}
export function categoryContext() {
  syncCategoryIdentity()
  return principal ? context : undefined
}
export function categoryViewActive(space: string) { return views.has(space) }
export function setCategoryViews(spaces: string[]) {
  views.clear()
  if (Array.isArray(spaces) && spaces.length <= 100 && categoryContext()) {
    for (const id of spaces) if (typeof id === 'string' && id.length <= 1024) views.add(id)
  }
}
function version(space: string) {
  const current = versions.get(space) ?? new Revisions()
  versions.delete(space)
  versions.set(space, current)
  if (versions.size > 100) versions.delete(versions.keys().next().value!)
  return current
}
function invalidate(spaceId: string) {
  if (versions.delete(spaceId)) publish({ spaceId, context, revision: randomUUID() })
}

type Result<T> = { success: true; data: T } | { success: false; error: string }
function access<T>(space: string, expected: string | undefined, operation: string,
  run: (deps: Dependencies, owner: string, current: Revisions) => T): Result<T> {
  try {
    syncCategoryIdentity()
    if (!active || !principal || (expected !== undefined && expected !== context)) refuse('CATEGORY_IDENTITY')
    if (typeof space !== 'string' || !active.spaceExists(space)) refuse('CATEGORY_UNAVAILABLE')
    return { success: true, data: run(active, principal, version(space)) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    console.warn('[Categories] %s failed: %s', operation, code ?? 'invalid operation')
    return { success: false, error: code?.startsWith('CATEGORY_') ? code : 'CATEGORY_FAILED' }
  }
}

function readWindow(deps: Dependencies, space: string, owner: string, current: Revisions, query: CategoryWindow): ConversationCategories {
  const { store, chatIndex, appChats, taskWindows } = deps
  const head = store.read(space, owner)
  if (!head.nextCursor) return head
  if (!chatIndex || !appChats || !taskWindows) refuse('CATEGORY_UNAVAILABLE')
  if (!query.limits || typeof query.limits !== 'object' || Array.isArray(query.limits) ||
    Object.values(query.limits).some(n => !Number.isSafeInteger(n) || n < 0) ||
    (query.since !== undefined && (!Number.isSafeInteger(query.since) || query.since < 0))) refuse('CATEGORY_INVALID')
  const limits = { ...query.limits }
  for (const group of head.groups.slice(5)) limits[`category:${group.id}`] ??= 0
  const native = readNativeWindows(store, space, owner, limits, appChats(space), chatIndex(space))
  if (native.unresolvedChats) unresolvedChats.add(current)
  const tasks = taskWindows(space, owner, limits, query.since)
  if ('unavailable' in tasks && tasks.unavailable) unresolved.add(current)
  const counts = { ...native.counts }
  for (const [key, count] of Object.entries(tasks.counts)) counts[key] = (counts[key] ?? 0) + count
  const unique = new Map([...native.refs, ...tasks.refs, ...query.refs].map(ref => [categoryRowKey(ref), ref]))
  const refs = [...unique.values()]
  const page: ConversationCategories = { groups: head.groups, byRow: Object.create(null), window: { counts, keys: [...unique.keys()] } }
  for (let i = 0; i < refs.length; i += 500) {
    const rows = store.readRefs(space, owner, refs.slice(i, i + 500))
    Object.assign(page.byRow, rows.byRow)
    if (rows.states) Object.assign(page.states ??= Object.create(null), rows.states)
  }
  return page
}

export async function readCategories(space: string, expected?: string, known?: string, cursor?: CategoryQuery): Promise<Result<CategoryRead>> {
  return access(space, expected, 'read', (deps, owner, current) => {
    const { store, inspect } = deps
    const { revision } = current
    const preferenceKey = createHash('sha256').update(`fold:${owner}`).digest('hex')
    if (cursor === 'stars') return { groups: [], byRow: {}, context, revision, preferenceKey }
    const query = typeof cursor === 'object' && cursor ? cursor : undefined
    if (query && (!Array.isArray(query.refs) || query.refs.length > 500 || Buffer.byteLength(JSON.stringify(query)) > 98304)) refuse('CATEGORY_LIMIT')
    if ((typeof cursor === 'string' || (query && 'exact' in query)) && (known !== revision || expected !== context)) conflict()
    if (typeof cursor !== 'string' && !(query && 'exact' in query) && revision === known && expected === context) return { revision }
    const page = query ? 'exact' in query ? store.readRefs(space, owner, query.refs) : readWindow(deps, space, owner, current, query)
      : store.read(space, owner, typeof cursor === 'string' ? current.resolve(cursor) : undefined)
    if (page.nextCursor) page.nextCursor = current.cursor(page.nextCursor)
    const records = { ...page.byRow, ...page.states }
    const checked = new Map(Object.values(records).map(item => [categoryRowKey(item.ref), item.ref]))
    for (const ref of query?.refs ?? []) checked.set(categoryRowKey(ref), ref)
    const allowed = inspect(space, [...checked.values()])
    const excluded = new Set<string>()
    for (const [key, ref] of checked) {
      const status = allowed.get(key)
      if (status === 'visible' || status === 'waiting') continue
      if (status === 'unavailable') {
        if (ref.kind === 'chat') unresolvedChats.add(current)
        else unresolved.add(current)
      }
      excluded.add(key)
      delete page.byRow[key]
      if (page.states) delete page.states[key]
    }
    if (query && 'exact' in query) page.window = { counts: {}, keys: [...checked.keys()] }
    if (page.window && excluded.size) page.window.keys = page.window.keys.filter(key => !excluded.has(key))
    return { ...page, revision, context, preferenceKey }
  })
}

function committed(spaceId: string, current: Revisions, delta: CategoryDelta, before = new Map<string, string | null>(), cascade: CategoryRef[] = []): CategoryEvent {
  const previousRevision = current.revision
  try {
    const { keys, undo } = effects(delta, before, cascade)
    if (!keys.size) return { spaceId, context, previousRevision, revision: previousRevision, delta }
    const revision = cascade.length > 500 ? new Revisions() : current
    if (revision !== current) versions.set(spaceId, revision)
    const event = { spaceId, context, previousRevision, revision: revision.commit(keys), delta }
    publish(Buffer.byteLength(JSON.stringify(event)) > 32768 ? { spaceId, context, revision: event.revision } : event)
    return undo ? { ...event, undo } : event
  } catch {
    invalidate(spaceId)
    refuse('CATEGORY_UNKNOWN')
  }
}

export function conversationStarChanged(space: string, conversationId: string, pinned: boolean, updatedAt: string) {
  const current = versions.get(space)
  if (current) committed(space, current, { state: { type: 'pin', ref: { kind: 'chat', conversationId }, pinned }, updatedAt })
}

export async function writeCategories(space: string, expected: string, revision: string, input: CategoryPatch): Promise<Result<CategoryEvent>> {
  return access(space, expected, 'write', ({ store, inspect, star }, owner, current) => {
    if (expected !== context) refuse('CATEGORY_IDENTITY')
    const { patch, skipped, before, cascade } = prepare(store, inspect, space, owner, current, revision, input)
    const { state } = patch
    if (current !== versions.get(space) || categoryContext() !== expected) conflict()
    if (state?.type === 'pin' && state.ref.kind === 'chat') {
      const previousRevision = current.revision
      const meta = star(space, state.ref.conversationId, state.pinned)
      if (!meta) refuse('CATEGORY_FAILED')
      return { spaceId: space, context, previousRevision, revision: current.revision, delta: { state, updatedAt: meta.updatedAt } }
    }
    const delta: CategoryDelta = input.moves?.length && !patch.edit && !patch.moves?.length ? {} : store.apply(space, owner, patch)
    if (skipped) delta.skipped = (delta.skipped ?? 0) + skipped
    return committed(space, current, delta, before, cascade)
  })
}

export function clearSpaceCategories(space: string) {
  invalidate(space)
  try { active?.store.deleteSpace(space) } catch { console.error('[Categories] Could not clear deleted workspace') }
}
export function clearConversationCategory(space: string, id: string) {
  try { active?.store.deleteConversation(space, id) } catch { console.error('[Categories] Could not detach deleted chat') }
  invalidate(space)
}
function cleanup(run: (store: ConversationCategoryStore) => string[]) {
  if (!active) return
  try { run(active.store).forEach(invalidate) } catch {
    console.error('[Categories] Source cleanup failed; invalidating active views')
    for (const space of versions.keys()) invalidate(space)
  }
}
const unresolved = new WeakSet<Revisions>()
const unresolvedChats = new WeakSet<Revisions>()
export const organizationSources = {
  chatIndexRebuilt(space: string) {
    const current = versions.get(space)
    if (current && unresolvedChats.has(current)) invalidate(space)
  },
  ready() {
    for (const [space, current] of versions) if (unresolved.has(current)) invalidate(space)
  },
  removed(kind: 'app' | 'team', id: string) {
    cleanup(store => kind === 'team' ? store.deleteTeam(id) : store.deleteApp(id))
  },
  changed(kind: 'app' | 'team', id: string) {
    cleanup(store => store.sourceSpaces(kind, id))
  },
  deleted(ref: CategoryRef) {
    if (ref.kind === 'app') cleanup(store => store.deleteAppConversation(ref.appId, ref.conversationId))
    if (ref.kind === 'team') cleanup(store => store.deleteTask(ref.teamId, ref.epochId))
  },
  waiting(ref: Extract<CategoryRef, { kind: 'team' }>) {
    const deps = active
    const owner = deps?.owner()
    if (!deps || !owner) return
    try {
      for (const space of deps.store.hiddenSpaces(owner, ref.teamId, ref.epochId)) {
        if (deps.inspect(space, [ref]).get(categoryRowKey(ref)) !== 'waiting') continue
        const delta = deps.store.apply(space, owner, { state: { type: 'restore', ref } })
        const current = versions.get(space)
        if (current) committed(space, current, delta)
      }
    } catch { console.warn('[Categories] Could not restore a task awaiting a decision') }
  },
}
