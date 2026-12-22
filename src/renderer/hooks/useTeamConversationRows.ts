import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import type { Team, TeamBlackboardEvent, TeamListItem, TeamRosterFace, TeamUpdatedEvent } from '../../shared/apps/team-types'
import { isFailedActivity } from '../../shared/apps/team-failures'
import { teamTaskKey, useTeamChatPinsStore } from '../stores/team-chat-pins.store'
import { useTeamChatHiddenStore, type HiddenTeamChat } from '../stores/team-chat-hidden.store'
import { forgetCategoryTeam } from '../stores/conversation-categories.store'
import type { TaskStatus } from '../types'
import { TeamConversationTasks, taskReferences, type NativeTeamTask, type TeamTaskRef } from './team-conversation-tasks'

export type { NativeTeamTask }
type TeamSummary = Pick<Team, 'id' | 'name'> & Partial<Pick<TeamListItem, 'roster' | 'memberCount' | 'hasTaskHistory'>>

/**
 * What a team's mark is drawn from: its id, which decides every face for good,
 * and how many members it has, which decides how many faces (see TeamAvatar).
 */
export interface TeamMarkSpec { teamId: string; members: number }
export type TeamListRow =
  /** `attention`: the most urgent state among its listed (unpinned, kept) tasks, shown while folded. */
  | { type: 'team-header'; key: string; teamId: string; name: string; collapsed: boolean; avatar: TeamMarkSpec; attention?: Exclude<TaskStatus, 'idle'> }
  /** `status`: the task's state for this person (seen or not); derived from the task alone when absent. */
  | { type: 'team-item'; key: string; task: NativeTeamTask; standalone: boolean; starred: boolean; avatar: TeamMarkSpec; status?: TaskStatus }
  | { type: 'team-retry'; key: string }
  /** Tasks of this team the person removed from the list, with the way back. */
  | { type: 'team-hidden'; key: string; teamId: string; count: number }
  /** An empty page is not evidence that a team has never worked. */
  | { type: 'team-empty'; key: string; teamId: string; name: string; firstTask?: boolean }

const EMPTY_PINS: string[] = []
const EMPTY_HIDDEN: Record<string, HiddenTeamChat> = {}
const PAGE_SIZE = 50

/** A team's mark from its summary: the member count it reports, else its roster's length. */
export function teamMarkSpec(team: { id: string; memberCount?: number; roster?: readonly TeamRosterFace[] }): TeamMarkSpec {
  return { teamId: team.id, members: team.memberCount ?? team.roster?.length ?? 0 }
}

export type TeamGroupAttention = 'waiting' | 'generating'

/** The state a set of tasks owes the person most: a question for them first, then work in progress. */
export function teamGroupAttention(tasks: readonly NativeTeamTask[]): TeamGroupAttention | undefined {
  if (tasks.some(task => task.waitingForMe)) return 'waiting'
  if (tasks.some(task => task.active)) return 'generating'
  return undefined
}

/**
 * Teams with a question waiting on the person among their listed tasks (not
 * pinned, not removed): these open on their own so the question is not folded away.
 */
export function teamsWaitingOnMe(tasks: readonly NativeTeamTask[], pins: readonly string[], hidden: Record<string, HiddenTeamChat> = EMPTY_HIDDEN): string[] {
  const ids = new Set<string>()
  for (const task of tasks) {
    const key = teamTaskKey(task.teamId, task.epochId)
    if (task.waitingForMe && !pins.includes(key) && !hidden[key]) ids.add(task.teamId)
  }
  return [...ids]
}

/** One team in the list: its kept tasks in the order they came, its pinned ones, and how many were removed from the list. */
export interface TeamGroup {
  teamId: string
  /** `team:<id>`, the group's key in the list and in its fold and "More" choices. */
  key: string
  name: string
  avatar: TeamMarkSpec
  hasTaskHistory?: boolean
  /** Kept (not removed from the list), not pinned. */
  tasks: NativeTeamTask[]
  pinned: NativeTeamTask[]
  hidden: number
}

/** Teams in their own order, then any a listed task names that the summaries do not have yet. */
export function buildTeamGroups(tasks: NativeTeamTask[], teams: TeamSummary[], pins: readonly string[], hidden: Record<string, HiddenTeamChat> = EMPTY_HIDDEN): TeamGroup[] {
  const groups = new Map<string, TeamGroup>(teams.map(team => [team.id, { teamId: team.id, key: `team:${team.id}`, name: team.name, avatar: teamMarkSpec(team), hasTaskHistory: team.hasTaskHistory, tasks: [], pinned: [], hidden: 0 }]))
  for (const task of tasks) {
    let group = groups.get(task.teamId)
    if (!group) {
      group = { teamId: task.teamId, key: `team:${task.teamId}`, name: task.teamName, avatar: { teamId: task.teamId, members: 0 }, tasks: [], pinned: [], hidden: 0 }
      groups.set(task.teamId, group)
    }
    const key = teamTaskKey(task.teamId, task.epochId)
    if (hidden[key]) group.hidden++
    else if (pins.includes(key)) group.pinned.push(task)
    else group.tasks.push(task)
  }
  return [...groups.values()]
}

export function buildTeamRows(tasks: NativeTeamTask[], teams: TeamSummary[], pins: string[], isOpen: (id: string) => boolean, hidden: Record<string, HiddenTeamChat> = EMPTY_HIDDEN) {
  const pinned: TeamListRow[] = []
  const rows: TeamListRow[] = []
  for (const group of buildTeamGroups(tasks, teams, pins, hidden)) {
    const { teamId } = group
    const collapsed = !isOpen(teamId)
    const attention = teamGroupAttention(group.tasks)
    rows.push({ type: 'team-header', key: group.key, teamId, name: group.name, collapsed, avatar: group.avatar, ...(attention ? { attention } : {}) })
    for (const task of group.pinned) {
      pinned.push({ type: 'team-item', key: teamTaskKey(teamId, task.epochId), task, standalone: true, starred: true, avatar: group.avatar })
    }
    if (!collapsed) {
      for (const task of group.tasks) rows.push({ type: 'team-item', key: teamTaskKey(teamId, task.epochId), task, standalone: false, starred: false, avatar: group.avatar })
      if (group.hidden > 0) rows.push({ type: 'team-hidden', key: `team-hidden:${teamId}`, teamId, count: group.hidden })
    }
  }
  return { rows, pinned }
}

const EMPTY_REQUESTS: readonly TeamTaskRef[] = []
const EMPTY_STATE = {
  spaceId: '', tasks: [] as NativeTeamTask[], pageKeys: new Set<string>() as ReadonlySet<string>,
  teams: [] as TeamSummary[], cursor: null as string | null, loading: false, error: false,
  pendingKeys: new Set<string>(), failedKeys: new Set<string>(),
}

/** Only pageKeys establish membership in the person's list. Other records serve explicit references. */
export function useTeamConversationRows(spaceId: string | null | undefined, enabled = true, requested: readonly TeamTaskRef[] = EMPTY_REQUESTS) {
  const [state, setState] = useState(EMPTY_STATE)
  const commands = useRef<{ more(): void; refresh(): void; request(refs: Map<string, TeamTaskRef>): void } | null>(null)
  const pins = useTeamChatPinsStore(s => s.pinned[spaceId ?? '']) ?? EMPTY_PINS
  const hidden = useTeamChatHiddenStore(s => s.hidden[spaceId ?? '']) ?? EMPTY_HIDDEN
  useEffect(() => {
    if (!spaceId || !enabled) { setState(EMPTY_STATE); return }
    const tasks = new TeamConversationTasks(spaceId)
    let disposed = false
    let inFlight = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let summaryTimer: ReturnType<typeof setTimeout> | undefined
    let staleTimer: ReturnType<typeof setTimeout> | undefined
    let trailing = false
    let taskError = false
    let summaryError = false
    let lookupError = false
    let teams: TeamSummary[] = []
    let cursor: string | null = null
    let depth = 0
    let generation = 0
    let summaryGeneration = 0
    const removed = new Set<string>()
    const publish = () => {
      if (disposed) return
      const snapshot = tasks.snapshot()
      lookupError = snapshot.error
      setState({ ...snapshot, spaceId, teams, cursor, loading: inFlight || snapshot.loading, error: taskError || summaryError || lookupError })
    }
    const resolveTasks = async () => {
      while (!disposed && !inFlight) {
        const batch = tasks.takeBatch()
        if (!batch) return
        try {
          const result = await api.teamListNativeTasks({ spaceId, epochIds: batch.epochIds, limit: 100 })
          if (disposed) return
          if (!result.success || !result.data) throw new Error(result.error || 'Team tasks unavailable')
          batch.finish(result.data.items)
        } catch (error) {
          if (disposed) return
          console.error('[TeamConversationList] Task lookup failed', { spaceId }, error)
          batch.finish()
        }
        publish()
      }
    }
    const refreshTasks = () => {
      if (staleTimer !== undefined || disposed) return
      staleTimer = setTimeout(() => { staleTimer = undefined; void resolveTasks() }, 250)
    }
    let fullRefresh = false
    const load = async (more = false) => {
      if (disposed) return
      if (inFlight) { if (!more) trailing = true; return }
      const current = generation
      const refreshHead = !more && !fullRefresh && depth > 1
      if (!more) fullRefresh = false
      const revision = tasks.beginPage()
      inFlight = true
      publish()
      try {
        const items: NativeTeamTask[] = []
        let next: string | null = more ? cursor : null
        let pages = 0
        do {
          const page = await api.teamListNativeTasks({ spaceId, limit: PAGE_SIZE, scope: 'mine', ...(next ? { cursor: next } : {}) })
          if (disposed || current !== generation) return
          if (!page.success || !page.data) throw new Error(page.error || 'Team task list unavailable')
          items.push(...page.data.items)
          next = page.data.nextCursor
          pages++
        } while (!more && !refreshHead && next && pages < depth)
        const retainTail = refreshHead && !!next && tasks.overlapsPage(items)
        tasks.applyPage(removed.size ? items.filter(task => !removed.has(task.teamId)) : items, more, revision, retainTail)
        if (!retainTail) {
          depth = more ? depth + pages : pages
          cursor = next
        }
        taskError = false
      } catch (error) {
        if (disposed || current !== generation) return
        console.error('[TeamConversationList] Task page failed', { spaceId, more }, error)
        taskError = true
      } finally {
        inFlight = false
        publish()
        if (trailing && !disposed) { trailing = false; schedule() }
        else void resolveTasks()
      }
    }
    const schedule = () => {
      if (timer !== undefined || disposed) return
      timer = setTimeout(() => { timer = undefined; void load() }, 250)
    }
    const loadTeams = async () => {
      const current = ++summaryGeneration
      try {
        const result = await api.teamList(spaceId)
        if (disposed || current !== summaryGeneration) return
        if (!result.success || !result.data) throw new Error(result.error || 'Team list unavailable')
        teams = (result.data as TeamListItem[]).filter(team => !team.ephemeral && !removed.has(team.id))
        summaryError = false
      } catch (error) {
        if (disposed || current !== summaryGeneration) return
        console.error('[TeamConversationList] Team summaries failed', { spaceId }, error)
        summaryError = true
      }
      publish()
    }
    const scheduleTeams = () => {
      if (summaryTimer !== undefined) return
      summaryTimer = setTimeout(() => { summaryTimer = undefined; void loadTeams() }, 250)
    }
    commands.current = {
      more: () => { if (cursor) void load(true) },
      refresh: () => {
        fullRefresh = true
        if (summaryError) void loadTeams()
        tasks.invalidateRequested(undefined, lookupError ? 'failed' : 'all')
        schedule()
      },
      request: refs => {
        for (const [key, ref] of refs) if (removed.has(ref.teamId)) refs.delete(key)
        if (!tasks.request(refs)) return
        if (depth || !inFlight) publish()
        if (!inFlight) void resolveTasks()
      },
    }
    void loadTeams()
    void load()
    const off = api.onTeamUpdated(data => {
      const event = data as TeamUpdatedEvent
      if (event.modelCheckEpochId) {
        const key = teamTaskKey(event.teamId, event.modelCheckEpochId)
        if (tasks.get(key)) { tasks.invalidate(key); refreshTasks() }
        return
      }
      if (event.removed) {
        removed.add(event.teamId)
        teams = teams.filter(team => team.id !== event.teamId)
        tasks.revoke(event.teamId, true)
        forgetCategoryTeam(spaceId, event.teamId)
        publish()
        return
      }
      if (removed.has(event.teamId)) return
      const index = teams.findIndex(team => team.id === event.teamId)
      const membership = event.changed?.includes('members')
      if (event.team && event.team.owningSpaceId !== spaceId && index < 0 && !tasks.hasTeam(event.teamId)) {
        if (event.team.hostNodeId != null) scheduleTeams()
        // A joined team can lose access before its first page or exact lookup resolves.
        if (!membership || (!inFlight && !tasks.referencesTeam(event.teamId))) return
      }
      if (!event.changed || membership) scheduleTeams()
      if (membership) {
        fullRefresh = true
        generation++
        summaryGeneration++
        tasks.revoke(event.teamId, false)
        publish()
        schedule()
        return
      }
      let changed = false
      if (event.team && !event.team.ephemeral) {
        // Preserve roster data and the group's position across work pulses.
        const merged = { ...teams[index], ...event.team }
        const same = index >= 0 && Object.keys(merged).every(key => Object.is((merged as Record<string, unknown>)[key], (teams[index] as Record<string, unknown>)[key]))
        if (!same) {
          teams = index < 0 ? [...teams, merged] : teams.map((team, i) => (i === index ? merged : team))
          changed = true
        }
      }
      const workOnly = event.changed?.includes('work') && event.changed.every(change => change === 'work' || change === 'status')
      const active = workOnly && event.activeEpochIds ? new Set(event.activeEpochIds) : undefined
      const update = tasks.updateTeam(event.teamId, event.team?.name, active)
      if (changed || update.changed || update.flipped) publish()
      if (active) {
        if (update.flipped) refreshTasks()
        return
      }
      if (!event.changed || event.changed.some(change => change === 'conversations' || change === 'epochs' || change === 'status' || change === 'work')) {
        // Structural changes can remove rows. Work pulses only refresh the head and known live rows.
        if (!event.changed || event.changed.includes('conversations') || event.changed.includes('epochs')) fullRefresh = true
        tasks.invalidateRequested(event.teamId, workOnly ? 'working' : 'all')
        schedule()
      }
    })
    const offBoard = api.onTeamBlackboard(data => {
      const { teamId, epochId, activity, task: assignment } = data as TeamBlackboardEvent
      const key = teamTaskKey(teamId, epochId)
      const task = tasks.get(key)
      if (task && ((activity && isFailedActivity(activity)) || ((activity || assignment) && (task.failure || task.recoveredFailureIds?.length)))) {
        tasks.invalidate(key)
        refreshTasks()
      }
    })
    return () => { disposed = true; clearTimeout(timer); clearTimeout(summaryTimer); clearTimeout(staleTimer); off(); offBoard(); commands.current = null }
  }, [spaceId, enabled])
  useEffect(() => {
    commands.current?.request(taskReferences(requested, pins, hidden))
  }, [spaceId, enabled, requested, pins, hidden])
  const visible = state.spaceId === spaceId && enabled ? state : EMPTY_STATE
  const reconcileHidden = useTeamChatHiddenStore(s => s.reconcile)
  useEffect(() => {
    if (spaceId && visible.tasks.length) reconcileHidden(spaceId, new Map(visible.tasks.map(task => [teamTaskKey(task.teamId, task.epochId), task.waitingForMe === true])))
  }, [spaceId, visible.tasks, reconcileHidden])
  return useMemo(() => ({ ...visible, pins, hidden, loadMore: () => commands.current?.more(), refresh: () => commands.current?.refresh() }), [visible, pins, hidden])
}
