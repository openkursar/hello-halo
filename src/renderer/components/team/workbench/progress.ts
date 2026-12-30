import { openMemberFailures, type FailureCause } from '../../../../shared/apps/team-failures'
import type { BlackboardTask, RosterMember, TaskStatus, TeamActivity } from '../../../../shared/apps/team-types'

export type MemberProgressState = 'waiting' | 'failed' | 'working' | 'idle'

export interface MemberProgress {
  appId: string
  state: MemberProgressState
  /** The board task this state is about, when there is one. */
  taskTitle?: string
  /** Waiting: the decision the user can answer here; absent when only its owner can. */
  decisionId?: string
  question?: string
  /** Failed: the record that tells it. */
  activityId?: string
  /** Failed: whose message never arrived; absent when the member's own turn failed. */
  senderAppId?: string | null
  /** Failed own turn: why, as the engine reported it. */
  reason?: string
  timedOut?: boolean
}

export interface TaskProgress {
  /** Attention first, then work in flight, then everyone else in roster order. */
  members: MemberProgress[]
  /** Board tasks by status, in the order the bar draws them. */
  counts: Record<TaskStatus, number>
  total: number
  /** The conversation itself was explicitly closed. */
  finished: boolean
  endedManually?: boolean
}

export interface TaskProgressInput {
  epochId: string
  roster: readonly RosterMember[]
  leadAppId: string | null
  activities: readonly TeamActivity[]
  tasks: readonly BlackboardTask[]
  /** Unanswered decisions this user can answer. */
  decisions: readonly { id: string; appId: string; question: string }[]
  /** Members whose owners owe a decision in this conversation, this user's or not. */
  waitingAppIds: readonly string[]
  participants: ReadonlySet<string>
  /** Closed, or ended as done. */
  completed: boolean
  endedManually?: boolean
}

export type ProgressSummary =
  | { kind: 'waiting' | 'failed' | 'decision' | 'working'; count: number }
  | { kind: 'done' | 'ended' | 'idle' }

const RANK: Record<MemberProgressState, number> = { waiting: 0, failed: 0, working: 1, idle: 2 }

/** Who on the team is doing what in one conversation, as the conversation bar tells it. */
export function taskProgress(input: TaskProgressInput): TaskProgress {
  const busy = new Set(input.roster.filter(member => member.busy?.some(row => row.epochId === input.epochId)).map(member => member.appId))
  const failures = input.completed ? undefined : openMemberFailures(input.activities, busy)
  const waiting = new Set(input.waitingAppIds)
  // The task summary can outlive the local decision card while the list refreshes.
  for (const member of input.roster) {
    if (member.sameMachine !== false && !member.owner) waiting.delete(member.appId)
  }
  const members = input.roster
    .filter(member => input.participants.has(member.appId) || member.appId === input.leadAppId)
    .map((member): MemberProgress => {
      const assigned = input.tasks.filter(row => row.assigneeAppId === member.appId).sort((a, b) => b.updatedAt - a.updatedAt)
      const decision = input.decisions.find(row => row.appId === member.appId)
      if (decision) return { appId: member.appId, state: 'waiting', decisionId: decision.id, question: decision.question }
      if (waiting.has(member.appId)) return { appId: member.appId, state: 'waiting' }
      const failure = failures?.get(member.appId)
      if (failure) return { ...failure, state: 'failed' }
      if (busy.has(member.appId)) return { appId: member.appId, state: 'working', taskTitle: assigned.find(row => row.status === 'in_progress')?.title }
      const open = assigned.find(row => row.status === 'pending' || row.status === 'in_progress' || row.status === 'blocked')
      if (open) return { appId: member.appId, state: 'idle', taskTitle: open.title }
      return { appId: member.appId, state: 'idle' }
    })
  const counts: Record<TaskStatus, number> = { done: 0, in_progress: 0, blocked: 0, pending: 0, rejected: 0 }
  for (const row of input.tasks) counts[row.status]++
  return {
    members: members.map((row, index) => ({ row, index })).sort((a, b) => RANK[a.row.state] - RANK[b.row.state] || a.index - b.index).map(({ row }) => row),
    counts,
    total: input.tasks.length,
    finished: input.completed && !input.decisions.length && !waiting.size,
    endedManually: input.endedManually,
  }
}

/**
 * The most pressing state as a count, never names or task text, so the line always
 * reads in full. The lead's own work already shows in the stream.
 */
export function progressSummary(progress: TaskProgress, leadAppId: string | null): ProgressSummary {
  const count = (test: (row: MemberProgress) => boolean) => progress.members.filter(test).length
  const answerable = count(row => row.state === 'waiting' && !!row.decisionId)
  if (answerable) return { kind: 'waiting', count: answerable }
  if (progress.finished && !progress.members.some(row => row.state === 'waiting')) {
    return { kind: progress.endedManually ? 'ended' : 'done' }
  }
  const failed = count(row => row.state === 'failed')
  if (failed) return { kind: 'failed', count: failed }
  const decision = count(row => row.state === 'waiting')
  if (decision) return { kind: 'decision', count: decision }
  const working = count(row => row.state === 'working' && row.appId !== leadAppId)
  if (working) return { kind: 'working', count: working }
  return { kind: 'idle' }
}

export { failureCause, type FailureCause } from '../../../../shared/apps/team-failures'

/** Causes only the member's model settings can fix, so they fall to whoever owns it. */
export function isSettingsCause(cause: FailureCause | null): boolean {
  return cause === 'model' || cause === 'account' || cause === 'quota'
}

/** The user's own member on this machine, whose model settings they can change themselves. */
export function ownsModelSettings(member: RosterMember): boolean {
  return member.owner == null && member.sameMachine !== false
}
