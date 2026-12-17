import { parseSpaceCoordinatorAppId, type RosterMember, type TeamConversation, type TeamDetail, type TeamMemberFailure, type TeamPendingEscalation } from '../../../../shared/apps/team-types'
import { TEAM_TASK_STATE_PRIORITY, teamTaskStateKey, type TeamTaskStateKey } from '../../../../shared/apps/team-task-state'
import { failureCause, isSettingsCause, ownsModelSettings, type FailureCause } from '../workbench/progress'

/** One task-level state shared by every list, card and filter on the team detail page, and by the homepage rows. */
export type TaskStateKey = TeamTaskStateKey

/** The single fact a task row shows under its title, chosen in the same order as the state. */
export type TaskFact =
  | { kind: 'decision'; memberName?: string; question?: string }
  | { kind: 'error'; memberName?: string; failure?: TeamMemberFailure }
  | { kind: 'waiting'; memberName?: string; owner?: string }
  | { kind: 'working'; memberName: string; label?: string }
  | { kind: 'summary'; text: string }
  | { kind: 'ended'; by?: string; byMe?: boolean }
  | { kind: 'stalled' }
  | { kind: 'none' }

export interface TaskState {
  key: TaskStateKey
  fact: TaskFact
  priority: number
}

const PRIORITY = TEAM_TASK_STATE_PRIORITY

/** Decisions on this machine waiting for the user, oldest first. */
export function taskDecisions(detail: TeamDetail, epochId: string): TeamPendingEscalation[] {
  return (detail.pendingEscalations ?? [])
    .filter(item => item.epochId === epochId)
    .sort((a, b) => (a.entry?.ts ?? 0) - (b.entry?.ts ?? 0))
}

function state(key: TaskStateKey, fact: TaskFact): TaskState {
  return { key, fact, priority: PRIORITY[key] }
}

function busyOn(member: RosterMember, epochId: string) {
  return member.busy?.find(row => row.epochId === epochId)
}

/** A task stopped on a member's model settings that the user can change themselves, and on which member. */
export function settingsFailure(detail: TeamDetail, task: TeamConversation): { member: RosterMember; cause: FailureCause } | null {
  const { fact } = taskState(detail, task)
  const failure = fact.kind === 'error' ? fact.failure : undefined
  if (!failure || failure.senderAppId !== undefined || parseSpaceCoordinatorAppId(failure.appId)) return null
  const cause = failureCause(failure)
  const member = detail.roster.find(entry => entry.appId === failure.appId)
  return cause && isSettingsCause(cause) && member && ownsModelSettings(member) ? { member, cause } : null
}

/** A question on the task waits for the user, even when a failure is what its row shows. */
export function asksUser(detail: TeamDetail, task: TeamConversation): boolean {
  return !!task.waitingForMe || taskDecisions(detail, task.epochId).length > 0
}

/**
 * The task's state as every list files it (see teamTaskStateKey), with the fact this
 * page can tell about it from the team's live roster and pending questions.
 */
export function taskState(detail: TeamDetail, task: TeamConversation): TaskState {
  const failedMember = detail.roster.find(member => member.status === 'error' && busyOn(member, task.epochId))
  const decision = taskDecisions(detail, task.epochId)[0]
  const worker = detail.roster.find(member => busyOn(member, task.epochId))
  const key = teamTaskStateKey(task, { memberFailed: !!failedMember, asksUser: !!decision, working: !!worker })
  const nameOf = (appId: string | undefined) => detail.roster.find(member => member.appId === appId)?.memberName
  const summary: TaskFact = task.summary ? { kind: 'summary', text: task.summary } : { kind: 'none' }
  switch (key) {
    case 'error': {
      if (failedMember) return state('error', { kind: 'error', memberName: failedMember.memberName })
      const failure = task.failure
      if (failure && !task.active) return state('error', { kind: 'error', memberName: nameOf(failure.appId), failure })
      return state('error', { kind: 'error', memberName: nameOf(task.stuckMemberAppId) })
    }
    case 'waiting_user': return state('waiting_user', { kind: 'decision', memberName: decision?.memberName, question: decision?.question })
    case 'done': return state('done', task.endedManually ? { kind: 'ended', by: task.endedBy, byMe: task.endedByMe } : summary)
    case 'waiting_member': {
      const member = detail.roster.find(item => item.appId === task.waitingMemberAppIds?.[0])
      return state('waiting_member', { kind: 'waiting', memberName: member?.memberName, owner: member?.sameMachine === false ? member.owner ?? undefined : undefined })
    }
    case 'running': return state('running', worker ? { kind: 'working', memberName: worker.memberName, label: busyOn(worker, task.epochId)?.label || undefined } : summary)
    case 'stalled': return state('stalled', { kind: 'stalled' })
    default: return state('idle', summary)
  }
}

/**
 * Work the team took on, as opposed to a question the lead simply answered:
 * it was split, shared with members, produced files, or started by a trigger.
 */
export function isTeamWork(task: TeamConversation): boolean {
  return task.kind === 'run' || task.kind === 'collab' || !!task.subtasks || !!task.teamwork || !!task.artifactCount
}

/** Asks for the user wherever the conversation is filed. */
export function needsUser(key: TaskStateKey): boolean {
  return key === 'waiting_user' || key === 'error'
}

/** Open and not left idle: moving, or held up on a question or a failure. */
export function isLive(key: TaskStateKey): boolean {
  return key !== 'done' && key !== 'idle' && key !== 'stalled'
}

/** Quiet without being done: nothing has happened yet, or the work stopped partway. */
export function isQuiet(key: TaskStateKey): boolean {
  return key === 'idle' || key === 'stalled'
}

/** Moving: someone is on it, or it is held up on a member. */
export function isMoving(key: TaskStateKey): boolean {
  return key === 'running' || key === 'waiting_member'
}

export function liveTaskCount(detail: TeamDetail, tasks: readonly TeamConversation[]): number {
  return tasks.filter(task => isTeamWork(task) && isMoving(taskState(detail, task).key)).length
}

/** The 1st at 00:00 local time: where "this month" begins for finished work. */
export function startOfMonth(): number {
  const date = new Date()
  return new Date(date.getFullYear(), date.getMonth(), 1).getTime()
}

/** Team work finished since the month began; work a person ended unfinished is not counted. */
export function doneThisMonth(detail: TeamDetail, tasks: readonly TeamConversation[]): TeamConversation[] {
  const monthStart = startOfMonth()
  // A task a periodic check keeps going is not finished, whatever its last round left done.
  return tasks.filter(task => isTeamWork(task) && !task.endedManually && !task.checkCount && taskState(detail, task).key === 'done' && (task.finishedAt ?? task.lastActivityAt) >= monthStart)
}

/** The state of every task at once, for a list that reads each one several times. */
export function taskStates(detail: TeamDetail, tasks: readonly TeamConversation[]): Map<string, TaskState> {
  return new Map(tasks.map(task => [task.epochId, taskState(detail, task)]))
}

/** Tasks most in need of attention first, then most recent. */
export function sortByState(detail: TeamDetail, tasks: readonly TeamConversation[], states?: ReadonlyMap<string, TaskState>): TeamConversation[] {
  const priority = new Map(tasks.map(task => [task.epochId, (states?.get(task.epochId) ?? taskState(detail, task)).priority]))
  return [...tasks].sort((a, b) => priority.get(a.epochId)! - priority.get(b.epochId)! || b.lastActivityAt - a.lastActivityAt)
}

/** `waiting_user` is a question this user can answer; `waiting_owner` waits on a teammate's own person and asks nothing of this user. */
export type MemberStateKey = 'error' | 'waiting_user' | 'waiting_owner' | 'working' | 'idle' | 'offline'

const MEMBER_PRIORITY: Record<MemberStateKey, number> = { error: 0, waiting_user: 1, working: 2, waiting_owner: 2, idle: 3, offline: 4 }

export function memberState(detail: TeamDetail, member: RosterMember): MemberStateKey {
  // Team-wide status: a live reading that an offline machine can no longer refresh.
  if (member.presence === 'offline') return 'offline'
  if (member.status === 'error') return 'error'
  if ((detail.pendingEscalations ?? []).some(item => item.appId === member.appId)) return 'waiting_user'
  // A teammate's digital human asks its own owner, who answers on their own machine.
  if (member.status === 'waiting_user') return member.sameMachine === false ? 'waiting_owner' : 'waiting_user'
  if (member.status === 'working' || member.busy?.length) return 'working'
  return 'idle'
}

export function memberPriority(key: MemberStateKey): number {
  return MEMBER_PRIORITY[key]
}

/** Every task a member has a hand in, most in need of attention first. */
export function memberTasks(detail: TeamDetail, tasks: readonly TeamConversation[], member: RosterMember): TeamConversation[] {
  const ids = new Set<string>()
  for (const row of member.busy ?? []) if (row.epochId) ids.add(row.epochId)
  for (const item of detail.pendingEscalations ?? []) if (item.appId === member.appId && item.epochId) ids.add(item.epochId)
  for (const activity of detail.activities ?? []) if (activity.actorAppId === member.appId && activity.epochId) ids.add(activity.epochId)
  const related = tasks.filter(task => (ids.has(task.epochId) || task.memberAppId === member.appId || task.waitingMemberAppIds?.includes(member.appId))
    && (isTeamWork(task) || needsUser(taskState(detail, task).key)))
  return sortByState(detail, related)
}
