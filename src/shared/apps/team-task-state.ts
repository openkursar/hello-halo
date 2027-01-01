import type { TeamConversation } from './team-types'

/** A quiet conversation may have open board tasks. Neither activity nor subtask counts close it. */
export type TeamTaskStateKey = 'error' | 'waiting_user' | 'waiting_member' | 'running' | 'idle' | 'done'

export const TEAM_TASK_STATE_PRIORITY: Record<TeamTaskStateKey, number> = {
  error: 0, waiting_user: 1, waiting_member: 2, running: 3, idle: 4, done: 5,
}

type TaskFields = Pick<TeamConversation,
  'completed' | 'finishedAt' | 'failure' | 'stuckMemberAppId' | 'active' | 'waitingForMe' | 'waitingMemberAppIds'>

/** What a page with the team's live roster knows beyond the task's own fields. */
export interface TeamTaskStateHints {
  asksUser?: boolean
  memberFailed?: boolean
  working?: boolean
}

export function isEndedTask(task: Pick<TeamConversation, 'completed' | 'finishedAt'>): boolean {
  return !!task.completed || task.finishedAt !== undefined
}

export function teamTaskStateKey(task: TaskFields, hints: TeamTaskStateHints = {}): TeamTaskStateKey {
  const ended = isEndedTask(task)
  if (!ended && (hints.memberFailed || task.stuckMemberAppId || (task.failure && !task.active))) return 'error'
  if (hints.asksUser || task.waitingForMe) return 'waiting_user'
  if (task.waitingMemberAppIds?.length) return 'waiting_member'
  if (ended) return 'done'
  return task.active || hints.working ? 'running' : 'idle'
}
