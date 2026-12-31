import type { ActivityDetail, ActivityRow } from '../../../../shared/types/usage'

// The reader may exit between two clicks. Keep only the fixed-size measures and scope,
// never names, link targets, request payloads or a live SQLite transaction, across its idle exit.
export interface ActivitySnapshot {
  id: string
  generation: string
  through: number
  archiveRevision: number
  activityId: string
  request: string | null
  attempt?: number
  execution: string | null
  row: Omit<ActivityRow, 'label'>
  trigger: ActivityRow['label']['trigger']
  linkSeq: number | null
  measures: Pick<ActivityDetail, 'split' | 'counts' | 'archived' | 'tokens' | 'includingDelegates' | 'files' | 'decisions' | 'reconciliation' | 'unlinkedAttempts' | 'largestRequest'>
}

export function activityCursor(cursor: unknown) {
  if (typeof cursor !== 'string' || cursor.length > 140) return
  const match = /^([\w-]{1,64}:\d{1,16}:\d{1,10}):([a-f0-9]{32})$/.exec(cursor)
  if (match) return { page: match[1], id: match[2] }
}

export function createActivitySnapshots<T extends { id: string }>() {
  const recent = new Map<string, T>()
  function remember(item: T) {
    recent.delete(item.id)
    recent.set(item.id, item)
    if (recent.size > 8) recent.delete(recent.keys().next().value!)
  }
  function lookup(id: string) {
    const item = recent.get(id)
    if (item) remember(item)
    return item
  }
  return { lookup, remember, clear: () => recent.clear() }
}
