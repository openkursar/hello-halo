import type { CategoryRef, CategoryWindow } from '../../../shared/types/conversation-categories'
import type { ConversationCategoryStore } from '../conversation-category-store'

export interface ChatIndex {
  unresolved: boolean
  size: number
  pins: ReadonlySet<string>
  updates: ReadonlyMap<string, string>
  activity(id: string): string | undefined
  unchanged(): Iterable<readonly [string, string]>
}

type Candidate = { id: string; activeAt: number }
type AppActivity = { appId: string; activeAt: number }
const newest = (a: Candidate, b: Candidate) => b.activeAt - a.activeAt || a.id.localeCompare(b.id)

export function readNativeWindows(
  store: ConversationCategoryStore, space: string, owner: string, limits: CategoryWindow['limits'],
  apps: ReadonlyMap<string, AppActivity>, chats: ChatIndex | undefined
) {
  const selected = new Set(chats?.pins)
  const placed = new Set<string>()
  const counts: Record<string, number> = { conversations: (chats?.size ?? 0) - selected.size }
  const windows = new Map<string, Candidate[]>()
  const depth = (key: string) => limits[key] ?? 10
  function offer(key: string, id: string, activeAt: number) {
    const limit = depth(key)
    if (!limit) return
    let rows = windows.get(key)
    if (!rows) {
      rows = []
      windows.set(key, rows)
    }
    rows.push({ id, activeAt })
    // Bound the working set without shifting a deep expanded window on every insertion.
    if (rows.length === limit * 2) rows.sort(newest).length = limit
  }

  for (const row of store.nativePlacements(space, owner)) {
    const id = row.conversation_id
    let activeAt: number
    if (row.kind === 'chat') {
      const timestamp = chats?.activity(id)
      if (timestamp === undefined || selected.has(id)) continue
      counts.conversations--
      activeAt = Date.parse(timestamp) || 0
    } else {
      const app = apps.get(id)
      if (!app || app.appId !== row.source_id) continue
      activeAt = app.activeAt
      const location = `location:dh:${app.appId}`
      counts[location] = (counts[location] ?? 0) + 1
      offer(location, id, activeAt)
      if (row.pinned) selected.add(id)
    }
    placed.add(id)
    if (row.category_id && !row.pinned) {
      const key = `category:${row.category_id}`
      counts[key] = (counts[key] ?? 0) + 1
      offer(key, id, activeAt)
    }
  }

  for (const [id, app] of apps) {
    const key = `dh:${app.appId}`
    counts[key] ??= 0
    if (placed.has(id)) continue
    counts[key]++
    offer(key, id, app.activeAt)
  }
  if (chats && counts.conversations && depth('conversations')) {
    const unfiled = (id: string) => !placed.has(id) && !chats.pins.has(id)
    for (const [id, timestamp] of chats.updates) {
      if (unfiled(id)) offer('conversations', id, Date.parse(timestamp) || 0)
    }
    // The disk index is already newest first. Only pending writes can displace its prefix.
    let remaining = depth('conversations')
    for (const [id, timestamp] of chats.unchanged()) {
      if (!unfiled(id)) continue
      offer('conversations', id, Date.parse(timestamp) || 0)
      if (--remaining === 0) break
    }
  }
  for (const [key, rows] of windows) {
    for (const row of rows.sort(newest).slice(0, depth(key))) selected.add(row.id)
  }
  const refs: CategoryRef[] = []
  for (const conversationId of selected) {
    const app = apps.get(conversationId)
    refs.push(app ? { kind: 'app', appId: app.appId, conversationId } : { kind: 'chat', conversationId })
  }
  return { refs, counts, unresolvedChats: !chats || chats.unresolved }
}
