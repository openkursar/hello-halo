import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import type { Team, TeamBlackboardEvent, TeamListItem, TeamRosterFace, TeamTaskSourceSummary, TeamUpdatedEvent } from '../../shared/apps/team-types'
import { isFailureUpdate } from '../../shared/apps/team-failures'
import { teamTaskKey } from '../stores/team-chat-pins.store'
import { useCategoryLookups } from './useCategoryWindow'
import { teamOrganization, type HiddenTeamChat } from '../stores/team-chat-hidden.store'
import { forgetCategoryTeam, useCategories } from '../stores/conversation-categories.store'
import type { TaskStatus } from '../types'
import { TeamConversationTasks, taskReferences, type NativeTeamTask, type TeamTaskRef } from './team-conversation-tasks'

import { changedSourceTeams, sourceQuery, useSourceFilter, useTeamTaskSources, type SidebarSources } from './useTeamTaskSources'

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
  const pinned = new Set(pins)
  const groups = new Map<string, TeamGroup>(teams.map(team => [team.id, { teamId: team.id, key: `team:${team.id}`, name: team.name, avatar: teamMarkSpec(team), hasTaskHistory: team.hasTaskHistory, tasks: [], pinned: [], hidden: 0 }]))
  for (const task of tasks) {
    let group = groups.get(task.teamId)
    if (!group) {
      group = { teamId: task.teamId, key: `team:${task.teamId}`, name: task.teamName, avatar: { teamId: task.teamId, members: 0 }, tasks: [], pinned: [], hidden: 0 }
      groups.set(task.teamId, group)
    }
    const key = teamTaskKey(task.teamId, task.epochId)
    if (hidden[key]) group.hidden++
    else if (pinned.has(key)) group.pinned.push(task)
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
  pendingKeys: new Set<string>(), failedKeys: new Set<string>(), sources: [] as TeamTaskSourceSummary[],
}

/** Only pageKeys establish membership in the person's list. Other records serve explicit references. */
export function useTeamConversationRows(spaceId: string | null | undefined, enabled = true, requested: readonly TeamTaskRef[] = EMPTY_REQUESTS, sidebar?: SidebarSources) {
  const [state, setState] = useState(EMPTY_STATE)
  const commands = useRef<{ more(): void; refresh(): void; updateSources(ids?: Set<string>): void; request(refs: Map<string, TeamTaskRef>): void } | null>(null)
  const organization = useCategories(enabled && spaceId ? spaceId : '')
  const { states } = organization
  const { pins, hidden, refs } = useMemo(() => teamOrganization(states), [states])
  const filter = useSourceFilter(sidebar, refs)
  const latest = useRef(filter)
  useEffect(() => {
    if (latest.current === filter) return
    const changed = changedSourceTeams(latest.current, filter)
    latest.current = filter
    if (!changed || changed.size) commands.current?.updateSources(changed)
  }, [filter])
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
    let directoryReady = false
    let cursor: string | null = null
    let depth = 0
    let generation = 0
    let summaryGeneration = 0
    const removed = new Set<string>()
    let sources: TeamTaskSourceSummary[] = []
    const publish = () => {
      if (disposed) return
      const snapshot = tasks.snapshot()
      lookupError = snapshot.error
      setState({ ...snapshot, spaceId, teams, cursor, sources, loading: inFlight || snapshot.loading, error: taskError || summaryError || lookupError })
    }
    const resolveTasks = async () => {
      while (!disposed && !inFlight) {
        const batch = tasks.takeBatch()
        if (!batch) return
        try {
          const result = await api.teamListNativeTasks({ spaceId, epochIds: batch.epochIds, limit: 100, sidebar: true })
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
    let ordinary = true
    // Undefined requests all headings. Swap the set at dispatch so events arriving during a read survive it.
    let dirty: Set<string> | undefined
    const load = async (more = false) => {
      if (disposed) return
      if (inFlight) { if (!more) trailing = true; return }
      const current = generation
      const refreshHead = !more && !fullRefresh && depth > 1
      const affected = dirty
      const sourcesOnly = !more && !ordinary && !!latest.current
      if (!more) {
        dirty = new Set()
        ordinary = false
        fullRefresh = false
      }
      const revision = tasks.beginPage()
      inFlight = true
      publish()
      try {
        const filter = latest.current
        // Keep small initial pages parallel with the directory. Large histories need its space boundary first.
        if (!more && !affected && filter && filter.size > 1000 && !directoryReady) {
          await initialTeams
          if (disposed || current !== generation) return
        }
        let filterTeams = affected
        if (!affected && directoryReady && !more && filter) {
          filterTeams = new Set(teams.map(team => team.id))
          for (const { teamId } of sources) filterTeams.add(teamId)
        }
        const items: NativeTeamTask[] = []
        let next: string | null = more ? cursor : null
        let pages = 0
        do {
          const page = await api.teamListNativeTasks({
            spaceId, limit: PAGE_SIZE, scope: 'mine',
            ...(next ? { cursor: next, ...(latest.current && { sidebar: true as const }) } : latest.current && {
              ...sourceQuery(filter, filterTeams),
              ...(affected && { sidebarTeamIds: [...affected] }),
              ...(sourcesOnly && { sidebarSourcesOnly: true as const }),
            }),
          })
          if (disposed || current !== generation) return
          if (!page.success || !page.data) throw new Error(page.error || 'Team task list unavailable')
          if (!next && latest.current) {
            const updated = (page.data.sources ?? []).filter(item => item.count > 0 && !removed.has(item.teamId) && (!affected || affected.has(item.teamId)))
            sources = affected ? sources.filter(item => !affected.has(item.teamId)).concat(updated) : updated
          }
          if (sourcesOnly) return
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
        directoryReady = true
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
      updateSources: ids => {
        if (!ids) dirty = undefined
        else for (const id of ids) dirty?.add(id)
        schedule()
      },
      more: () => { if (cursor) void load(true) },
      refresh: () => {
        ordinary = true
        dirty = undefined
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
    const initialTeams = loadTeams()
    void load()
    const off = api.onTeamUpdated(data => {
      const event = data as TeamUpdatedEvent
      if (event.removed || event.changed?.includes('members')) sources = sources.filter(item => item.teamId !== event.teamId)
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
        ordinary = true
        if (inFlight) dirty = undefined
        else dirty?.add(event.teamId)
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
        if (latest.current && (!depth || sources.some(item => item.teamId === event.teamId))) {
          dirty?.add(event.teamId)
          schedule()
        }
        if (update.flipped) refreshTasks()
        return
      }
      if (!event.changed || event.changed.some(change => change === 'conversations' || change === 'epochs' || change === 'status' || change === 'work')) {
        // Structural changes can remove rows. Work pulses only refresh the head and known live rows.
        if (!event.changed || event.changed.includes('conversations') || event.changed.includes('epochs')) fullRefresh = true
        ordinary = true
        dirty?.add(event.teamId)
        tasks.invalidateRequested(event.teamId, workOnly ? 'working' : 'all')
        schedule()
      }
    })
    const offBoard = api.onTeamBlackboard(data => {
      const { teamId, epochId, activity, task: assignment } = data as TeamBlackboardEvent
      const key = teamTaskKey(teamId, epochId)
      const task = tasks.get(key)
      if (activity && sources.some(item => item.teamId === teamId && (item.state === 'error' || isFailureUpdate(activity)))) {
        dirty?.add(teamId)
        schedule()
      }
      if (task && ((activity && isFailureUpdate(activity)) || ((activity || assignment) && task.failure))) {
        tasks.invalidate(key)
        refreshTasks()
      }
    })
    return () => { disposed = true; clearTimeout(timer); clearTimeout(summaryTimer); clearTimeout(staleTimer); off(); offBoard(); commands.current = null }
  }, [spaceId, enabled])
  useEffect(() => {
    commands.current?.request(taskReferences(requested, refs))
  }, [spaceId, enabled, requested, refs])
  const visible = state.spaceId === spaceId && enabled ? state : EMPTY_STATE
  const groups = useTeamTaskSources(visible.spaceId, visible.sources, sidebar?.pages, filter)
  const page = useMemo(() => {
    const keys = new Set(visible.pageKeys)
    const tasks = visible.tasks.filter(task => !groups.items.has(teamTaskKey(task.teamId, task.epochId)))
    for (const [key, task] of groups.items) {
      keys.add(key)
      tasks.push(task)
    }
    return { ...visible, tasks, pageKeys: keys, byTeam: groups.byTeam, failedSources: groups.failed,
      loadMore: () => commands.current?.more(), refresh: () => commands.current?.refresh() }
  }, [visible, groups])
  const targets = useMemo(() => organization.window ? page.tasks.map(({ teamId, epochId }) => ({ kind: 'team' as const, teamId, epochId })) : [], [page.tasks, organization.window])
  const { categories, known } = useCategoryLookups(spaceId ?? '', organization, targets)
  return useMemo(() => {
    const personal = known ? teamOrganization(categories.states) : { pins, hidden }
    const tasks = known ? page.tasks.filter(task => known.has(teamTaskKey(task.teamId, task.epochId))) : page.tasks
    return { ...page, ...personal, tasks, categories }
  }, [page, known, categories, pins, hidden])
}
