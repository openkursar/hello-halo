/**
 * Team tasks the task panel lists across every space: one entry per task that
 * needs the person — a question for them, a failure or finished work they have
 * not opened — named by its task, not just its team.
 *
 * The homepage list reads one space's tasks; the panel is the place that spans
 * spaces, so this reads only the spaces listing a changed team (the same "mine" scope:
 * started by the person, waiting on them, or worked on by their digital humans)
 * and keeps only what needs them. Reads are coalesced and happen on team and
 * decision events, while something is subscribed.
 *
 * A person with no team pays one list read at start and nothing after it until a
 * team appears. A "who is working" pulse is read only when it moves a task the
 * panel knows (a finish is what makes work "finished, not opened"), and a failure
 * is read from the activity that records it.
 */

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { api } from '../api'
import { useSpaceStore } from './space.store'
import { teamTaskKey } from './team-chat-pins.store'
import { reconcileTeamTasks } from './team-task-reconciliation'
import { rememberTeamBaseline, syncTeamReads, teamTaskStatus, useTeamChatSeenStore } from './team-chat-seen.store'
import type { NativeTeamTask, TeamBlackboardEvent, TeamListItem, TeamUpdatedEvent } from '../../shared/apps/team-types'
import { isFailureUpdate } from '../../shared/apps/team-failures'
import type { TaskStatus } from '../types'

const COALESCE_MS = 2000

let tasks: NativeTeamTask[] = []
const listeners = new Set<() => void>()
let users = 0
let timer: ReturnType<typeof setTimeout> | undefined
let reading = false
let again = false
let stop: (() => void) | null = null
type TaskTeam = { spaceIds: string[]; memberCount: number }
let taskTeams: Map<string, TaskTeam> | undefined
const teamsBySpace = new Map<string, TeamListItem[]>()
const pages = new Map<string, NativeTeamTask[]>()
// A null entry supersedes individual updates when the list itself may have changed.
const changedTeams = new Map<string, Set<string> | null>()
let refreshAll = true

function publish(next: NativeTeamTask[]) {
  tasks = next
  for (const listener of listeners) listener()
}

/** Every local space, the Halo space first. */
function localSpaceIds(): string[] {
  const spaces = useSpaceStore.getState()
  return [...new Set([spaces.haloSpace?.id, ...spaces.spaces.map(space => space.id)].filter((id): id is string => !!id))]
}

/**
 * Each space's tasks into one list, each task once: a task several spaces list
 * opens from the first space that handles it itself, and only from a space that
 * lists it through digital humans kept elsewhere when no other lists it.
 */
export function mergeSpaceTasks(pages: readonly (readonly NativeTeamTask[])[]): NativeTeamTask[] {
  const merged = new Map<string, NativeTeamTask>()
  for (const page of pages) {
    for (const task of page) {
      const key = teamTaskKey(task.teamId, task.epochId)
      const known = merged.get(key)
      if (!known || (known.elsewhere?.length && !task.elsewhere?.length)) merged.set(key, task)
    }
  }
  return [...merged.values()]
}

/** The tasks that need the person: a question, a failure or a finish not yet opened. */
export function teamTaskNeeds(tasks: readonly NativeTeamTask[], seen: Record<string, number>, since: number, teams?: ReadonlyMap<string, TaskTeam>): TeamTaskNeed[] {
  return tasks.flatMap(task => {
    const status = teamTaskStatus(task, seen[teamTaskKey(task.teamId, task.epochId)], since)
    return status === 'waiting' || status === 'error' || status === 'completed-unseen' ? [{ task, status, memberCount: teams?.get(task.teamId)?.memberCount }] : []
  })
}

async function read() {
  if (reading) { again = true; return }
  reading = true
  const all = refreshAll || !taskTeams
  const changed = [...changedTeams]
  changedTeams.clear()
  refreshAll = false
  try {
    const local = localSpaceIds()
    if (all) {
      const teams = await api.teamList()
      if (!users) return
      if (!teams.success || !Array.isArray(teams.data)) throw new Error('Team list unavailable')
      taskTeams = new Map()
      teamsBySpace.clear()
      for (const team of teams.data as TeamListItem[]) {
        const ids = team.taskSpaceIds ?? local
        taskTeams.set(team.id, { spaceIds: ids, memberCount: team.memberCount ?? team.roster?.length ?? 0 })
        for (const id of ids) {
          const listing = teamsBySpace.get(id) ?? []
          listing.push(team)
          teamsBySpace.set(id, listing)
        }
      }
    }
    if (taskTeams!.size) rememberTeamBaseline()
    const affected = new Set(all ? teamsBySpace.keys() : changed.flatMap(([id]) => taskTeams?.get(id)?.spaceIds ?? []))
    if (all) for (const id of pages.keys()) if (!affected.has(id) || !local.includes(id)) pages.delete(id)
    for (const spaceId of local) {
      if (!affected.has(spaceId)) continue
      try {
        const { since, seen } = useTeamChatSeenStore.getState()
        const updates = changed.filter(([id]) => taskTeams?.get(id)?.spaceIds.includes(spaceId))
        const targeted = !all && pages.has(spaceId) && updates.every(([, ids]) => ids !== null)
        const ids = new Set(targeted ? updates.flatMap(([, keys]) => [...keys!]) : [])
        const items = await reconcileTeamTasks(spaceId, teamsBySpace.get(spaceId) ?? [], since, seen, async query => {
          const page = await api.teamListNativeTasks(query)
          if (!users || !page.success || !page.data) throw new Error('Task list unavailable')
          return page.data
        }, targeted ? { previous: pages.get(spaceId)!, ids } : undefined)
        if (!users) return
        pages.set(spaceId, items)
      } catch {
        refreshAll = true
        console.warn('[TeamTaskItems] Could not refresh tasks; retaining previous page', { spaceId })
      }
    }
    if (users > 0) publish(mergeSpaceTasks(local.map(id => pages.get(id) ?? [])))
  } catch {
    refreshAll = true
    console.warn('[TeamTaskItems] Could not refresh team membership')
  } finally {
    reading = false
    if (again && users > 0) { again = false; schedule() }
  }
}

function schedule() {
  if (timer !== undefined) return
  timer = setTimeout(() => { timer = undefined; void read() }, COALESCE_MS)
}

/** Whether a team event can change what the panel shows. */
export function teamEventMatters(event: TeamUpdatedEvent, known: readonly NativeTeamTask[]): boolean {
  const changed = event.changed
  if (!changed || !changed.every(change => change === 'status' || change === 'work')) return true
  if (!changed.includes('work')) return false
  // A pulse with no list (a joined node, an older host) cannot be checked in place.
  if (!event.activeEpochIds) return true
  const active = new Set(event.activeEpochIds)
  const ofTeam = known.filter(task => task.teamId === event.teamId)
  return ofTeam.some(task => !!task.active !== active.has(task.epochId))
    || [...active].some(epochId => !ofTeam.some(task => task.epochId === epochId))
}

function refreshMembership() {
  refreshAll = true
  schedule()
}

function refreshTeam(teamId: string, epochIds?: string[]) {
  if (!taskTeams?.has(teamId)) return refreshMembership()
  const pending = changedTeams.get(teamId)
  if (!epochIds?.length || pending === null) changedTeams.set(teamId, null)
  else {
    const ids = pending ?? new Set<string>()
    for (const id of epochIds) ids.add(id)
    changedTeams.set(teamId, ids)
  }
  schedule()
}

function onTeamUpdated(data: unknown) {
  const event = data as TeamUpdatedEvent
  if (event.removed || !event.changed || event.changed.includes('members')) return refreshMembership()
  if (!teamEventMatters(event, tasks)) return
  if (event.activeEpochIds && event.changed.every(key => key === 'status' || key === 'work')) {
    const previous = tasks.filter(task => task.teamId === event.teamId && task.active).map(task => task.epochId)
    refreshTeam(event.teamId, [...previous, ...event.activeEpochIds])
  } else refreshTeam(event.teamId)
}

function onBoard(data: unknown) {
  const { activity, task: assignment } = data as TeamBlackboardEvent
  const row = activity ?? assignment
  if (row && ((activity && isFailureUpdate(activity)) || tasks.some(task => task.epochId === row.epochId && task.failure))) refreshTeam(row.teamId, [row.epochId])
}

function onDecision(data: unknown) {
  const { teamId } = data as { teamId?: string }
  if (teamId) refreshTeam(teamId)
  else if (taskTeams?.size || !taskTeams) refreshMembership()
}

function start() {
  refreshAll = true
  syncTeamReads()
  void read()
  const offTeam = api.onTeamUpdated(onTeamUpdated)
  const offBoard = api.onTeamBlackboard(onBoard)
  const offAsked = api.onAppEscalation(onDecision)
  const offAnswered = api.onAppEscalationResolved(onDecision)
  const offConnection = api.onWsStateChange(state => {
    if (state === 'connected') refreshMembership()
  })
  window.addEventListener('storage', syncTeamReads)
  const offSpaces = useSpaceStore.subscribe((state, previous) => {
    if (state.spaces !== previous.spaces || state.haloSpace !== previous.haloSpace) refreshMembership()
  })
  stop = () => {
    offTeam(); offBoard(); offAsked(); offAnswered(); offSpaces(); offConnection()
    window.removeEventListener('storage', syncTeamReads)
    clearTimeout(timer)
    timer = undefined
    taskTeams = undefined
    teamsBySpace.clear()
    changedTeams.clear()
    pages.clear()
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Keeps the reads going while at least one caller is mounted. */
function acquire(): () => void {
  if (users++ === 0) start()
  return () => {
    if (--users > 0) return
    stop?.()
    stop = null
    publish([])
  }
}

export interface TeamTaskNeed {
  task: NativeTeamTask
  memberCount?: number
  status: Extract<TaskStatus, 'waiting' | 'error' | 'completed-unseen'>
}

/** Team tasks, across spaces, that need the person now. */
export function useTeamTaskNeeds(): TeamTaskNeed[] {
  useEffect(acquire, [])
  const current = useSyncExternalStore(subscribe, () => tasks)
  const seen = useTeamChatSeenStore(s => s.seen)
  const since = useTeamChatSeenStore(s => s.since)
  const teams = taskTeams
  return useMemo(() => teamTaskNeeds(current, seen, since, teams), [current, seen, since, teams])
}
