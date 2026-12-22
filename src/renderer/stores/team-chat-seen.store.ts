/**
 * When the person last had each team task open, so a task that finished or
 * failed since can say so in the list ("done, not seen yet") the way a regular
 * conversation does. Kept on this computer only, like the list's other view
 * state: what someone has looked at is theirs, not the team's.
 */

import { create } from 'zustand'
import type { TaskStatus } from '../types'
import type { NativeTeamTask } from '../../shared/apps/team-types'
import { teamTaskStateKey } from '../../shared/apps/team-task-state'

const storageKey = 'halo-team-chat-seen'
let baselineSaved = false

interface TeamChatSeenState {
  /**
   * When this store first ran. Work that ended before it is treated as seen,
   * so the first start after an update does not light up every old task.
   */
  since: number
  /** teamTaskKey → when it was last on screen (epoch ms). */
  seen: Record<string, number>
  markSeen: (key: string, at?: number) => void
}

type Reads = Pick<TeamChatSeenState, 'since' | 'seen'>

function readSaved(): Reads | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(storageKey)
    if (!raw) return
    const { state } = JSON.parse(raw)
    if (Number.isSafeInteger(state?.since) && state.seen && typeof state.seen === 'object') return state
    console.warn('[TeamChatSeen] Invalid read history')
  } catch {
    console.warn('[TeamChatSeen] Could not load read history')
  }
}

function save({ since, seen }: Reads) {
  try {
    // Keep the existing Zustand storage format for profiles created before tab sync.
    localStorage.setItem(storageKey, JSON.stringify({ state: { since, seen }, version: 0 }))
    baselineSaved = true
  } catch {
    console.warn('[TeamChatSeen] Could not save read history')
  }
}

function mergeReads(current: Reads, saved: Reads): Reads {
  let seen = current.seen
  for (const [key, at] of Object.entries(saved.seen)) {
    if (!Number.isSafeInteger(at) || at <= (seen[key] ?? 0)) continue
    if (seen === current.seen) seen = { ...seen }
    seen[key] = at
  }
  return { since: Math.min(current.since, saved.since), seen }
}

export const useTeamChatSeenStore = create<TeamChatSeenState>((set, get) => {
  const saved = readSaved()
  baselineSaved = !!saved
  return {
    since: saved?.since ?? Date.now(),
    seen: saved?.seen ?? {},
    markSeen(key, at = Date.now()) {
      const current = get()
      if ((current.seen[key] ?? 0) >= at) return
      const latest = readSaved()
      const merged = latest ? mergeReads(current, latest) : current
      if ((merged.seen[key] ?? 0) >= at) return set(merged)
      const next = { since: merged.since, seen: { ...merged.seen, [key]: at } }
      set(next)
      save(next)
    },
  }
})

/** Persist on first use by a team, even if the person never opens its first completion. */
export function rememberTeamBaseline(): void {
  if (baselineSaved) return
  const saved = readSaved()
  if (saved) {
    useTeamChatSeenStore.setState(mergeReads(useTeamChatSeenStore.getState(), saved))
    baselineSaved = true
  } else save(useTeamChatSeenStore.getState())
}

export function syncTeamReads(event?: StorageEvent): void {
  if (event && (event.key !== storageKey || !event.newValue)) return
  const saved = readSaved()
  if (!saved) return
  const current = useTeamChatSeenStore.getState()
  const merged = mergeReads(current, saved)
  if (merged.seen !== current.seen || merged.since !== current.since) useTeamChatSeenStore.setState(merged)
  // Concurrent writes can cross before either tab receives the other's storage event.
  if (merged.since < saved.since || Object.keys(current.seen).some(key => current.seen[key] > (saved.seen[key] ?? 0))) save(merged)
}

/**
 * A team task's dot in the homepage list. The state is the one the team's own
 * task list files it under (teamTaskStateKey); this only adds what the person
 * has seen. Anything still unsettled stays lit until it settles: a question, a
 * failure, work that stopped partway, a wait on a teammate, work in progress.
 * A finished task is news only until it is opened, as a regular conversation
 * says "done" once its reply is in; one the person ended themselves is not news.
 */
export function teamTaskStatus(task: NativeTeamTask, seenAt: number | undefined, since: number): TaskStatus {
  switch (teamTaskStateKey(task)) {
    case 'error': return 'error'
    case 'waiting_user': return 'waiting'
    case 'stalled': return task.recoveredFailureIds?.length ? 'idle' : 'stalled'
    case 'waiting_member': return 'waiting-others'
    case 'running': return 'generating'
    case 'idle': return 'idle'
    case 'done': {
      if (task.endedByMe) return 'idle'
      const lastLook = Math.max(seenAt ?? 0, since)
      return Math.max(task.lastActivityAt, task.finishedAt ?? 0) > lastLook ? 'completed-unseen' : 'idle'
    }
  }
}
