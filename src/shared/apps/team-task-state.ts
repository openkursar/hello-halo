import type { TeamConversation } from './team-types'

/**
 * Where a team task stands, the one reading every list shares: the homepage row
 * and its hover card, the task panel, and the team's own task list. Each place
 * may say more (who asks, who failed), but never files a task differently.
 *
 *   error          — a member failed on open work, and nothing has moved since.
 *   waiting_user   — a question in it waits for this person.
 *   done           — ended (by the work or by a person), or the team went quiet
 *                    with nothing left open: no question, no failure, no step undone.
 *   waiting_member — a teammate's person owes a decision.
 *   running        — a member is serving it now.
 *   stalled        — quiet with steps left open and nobody carrying them on.
 *   idle           — nothing has happened in it yet.
 */
export type TeamTaskStateKey = 'error' | 'waiting_user' | 'stalled' | 'waiting_member' | 'running' | 'idle' | 'done'

/** A failure outranks everything, then a question for the person, then work held up. */
export const TEAM_TASK_STATE_PRIORITY: Record<TeamTaskStateKey, number> = {
  error: 0, waiting_user: 1, stalled: 2, waiting_member: 3, running: 4, idle: 5, done: 6,
}

type TaskFields = Pick<TeamConversation,
  'completed' | 'finishedAt' | 'failure' | 'recoveredFailureIds' | 'stuckMemberAppId' | 'active' | 'waitingForMe' | 'waitingMemberAppIds'
  | 'subtasks' | 'summary' | 'kind' | 'startedAt' | 'lastActivityAt'>

/** What a page with the team's live roster knows beyond the task's own fields. */
export interface TeamTaskStateHints {
  /** A decision for this person is pending in the task. */
  asksUser?: boolean
  /** A member still on the task reads as failed in the live roster. */
  memberFailed?: boolean
  /** The live roster has a member on the task, which it can know a moment before the task's own fields do. */
  working?: boolean
}

/** Ended as done or by a person; a later turn reopens it and clears both. */
export function isEndedTask(task: Pick<TeamConversation, 'completed' | 'finishedAt'>): boolean {
  return !!task.completed || task.finishedAt !== undefined
}

export function teamTaskStateKey(task: TaskFields, hints: TeamTaskStateHints = {}): TeamTaskStateKey {
  const ended = isEndedTask(task)
  // A failure on open work outranks a question for the person: the task may not get past it either way.
  if (!ended && (hints.memberFailed || task.stuckMemberAppId || (task.failure && !task.active))) return 'error'
  if (hints.asksUser || task.waitingForMe) return 'waiting_user'
  if (ended) return 'done'
  if (task.waitingMemberAppIds?.length) return 'waiting_member'
  if (task.active || hints.working) return 'running'
  // Steps left open with nobody on them: the work stopped partway, it did not finish.
  if (task.subtasks?.open || task.recoveredFailureIds?.length) return 'stalled'
  // Quiet, nothing open, nothing failed, nothing asked: the team answered, as a regular conversation is done once its reply is in.
  if (task.lastActivityAt > task.startedAt || task.subtasks || task.summary || task.kind === 'run') return 'done'
  return 'idle'
}
