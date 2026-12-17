/**
 * When the person last had each team task open, so a task that finished or
 * failed since can say so in the list ("done, not seen yet") the way a regular
 * conversation does. Kept on this computer only, like the list's other view
 * state: what someone has looked at is theirs, not the team's.
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { TaskStatus } from '../types'
import type { NativeTeamTask } from '../../shared/apps/team-types'
import { teamTaskStateKey } from '../../shared/apps/team-task-state'

let baselineSaved = false

/** Persist on first use by a team, even if the person never opens its first completion. */
export function rememberTeamBaseline(): void {
  if (baselineSaved) return
  useTeamChatSeenStore.setState({ since: useTeamChatSeenStore.getState().since })
  baselineSaved = true
}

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

export const useTeamChatSeenStore = create<TeamChatSeenState>()(persist((set) => ({
  since: Date.now(),
  seen: {},
  markSeen: (key, at = Date.now()) => set(state => {
    if ((state.seen[key] ?? 0) >= at) return state
    return { seen: { ...state.seen, [key]: at } }
  }),
}), {
  name: 'halo-team-chat-seen',
  merge: (saved, current) => {
    baselineSaved = !!saved
    return { ...current, ...(saved as Partial<TeamChatSeenState>) }
  },
}))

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
    case 'stalled': return 'stalled'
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
