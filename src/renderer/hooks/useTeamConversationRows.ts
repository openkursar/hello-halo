import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import type { Team, TeamBlackboardEvent, TeamListItem, TeamNativeTaskPage, TeamRosterFace, TeamUpdatedEvent } from '../../shared/apps/team-types'
import { isFailedActivity } from '../../shared/apps/team-failures'
import { teamTaskKey, useTeamChatPinsStore } from '../stores/team-chat-pins.store'
import { useTeamChatHiddenStore, type HiddenTeamChat } from '../stores/team-chat-hidden.store'
import type { TaskStatus } from '../types'

export type NativeTeamTask = TeamNativeTaskPage['items'][number]
type TeamSummary = Pick<Team, 'id' | 'name'> & Partial<Pick<TeamListItem, 'roster' | 'memberCount'>>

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
  /** An open team with nothing listed yet: the way to its first conversation. */
  | { type: 'team-empty'; key: string; teamId: string; name: string }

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
  /** Kept (not removed from the list), not pinned. */
  tasks: NativeTeamTask[]
  pinned: NativeTeamTask[]
  hidden: number
}

/** Teams in their own order, then any a listed task names that the summaries do not have yet. */
export function buildTeamGroups(tasks: NativeTeamTask[], teams: TeamSummary[], pins: readonly string[], hidden: Record<string, HiddenTeamChat> = EMPTY_HIDDEN): TeamGroup[] {
  const groups = new Map<string, TeamGroup>(teams.map(team => [team.id, { teamId: team.id, key: `team:${team.id}`, name: team.name, avatar: teamMarkSpec(team), tasks: [], pinned: [], hidden: 0 }]))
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

/** Metadata only; one mounted space, bounded pages, no per-team history reads. */
export function useTeamConversationRows(spaceId: string | null | undefined, enabled = true) {
  const [state, setState] = useState<{ spaceId: string; tasks: NativeTeamTask[]; teams: TeamSummary[]; cursor: string | null; loading: boolean; error: boolean }>({ spaceId: '', tasks: [], teams: [], cursor: null, loading: false, error: false })
  const commands = useRef({ more: () => {}, refresh: () => {} })
  const pins = useTeamChatPinsStore(s => s.pinned[spaceId ?? '']) ?? EMPTY_PINS
  const hidden = useTeamChatHiddenStore(s => s.hidden[spaceId ?? '']) ?? EMPTY_HIDDEN
  useEffect(() => {
    if (!spaceId || !enabled) return
    let disposed = false
    let inFlight = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let summaryTimer: ReturnType<typeof setTimeout> | undefined
    let trailing = false
    let taskError = false
    let summaryError = false
    let pinnedTasks: NativeTeamTask[] = []
    let tasks: NativeTeamTask[] = []
    let teams: TeamSummary[] = []
    let cursor: string | null = null
    let staleTimer: ReturnType<typeof setTimeout> | undefined
    const stale = new Set<string>()
    const publish = (loading: boolean) => {
      if (disposed) return
      const combined = new Map([...pinnedTasks, ...tasks].map(task => [teamTaskKey(task.teamId, task.epochId), task]))
      setState({ spaceId, tasks: [...combined.values()], teams, cursor, loading, error: taskError || summaryError })
    }
    const load = async (more = false) => {
      if (disposed) return
      if (inFlight) { if (!more) trailing = true; return }
      inFlight = true
      publish(true)
      try {
        const keys = useTeamChatPinsStore.getState().pinned[spaceId] ?? []
        const epochIds = keys.map(key => key.slice(key.lastIndexOf(':') + 1))
        // A refresh re-reads as far as the person has scrolled, so the list
        // neither shrinks back to the first page nor loses its place.
        const loaded = more ? 0 : tasks.length
        const items: NativeTeamTask[] = []
        let next: string | null = more ? cursor : null
        do {
          const page = await api.teamListNativeTasks({ spaceId, limit: PAGE_SIZE, scope: 'mine', ...(next ? { cursor: next } : {}) })
          if (!page.success || !page.data) throw new Error(page.error || 'Team task list unavailable')
          if (disposed) return
          items.push(...page.data.items)
          next = page.data.nextCursor
        } while (!more && next && items.length < loaded)
        if (!more) {
          const resolved: NativeTeamTask[] = []
          for (let offset = 0; offset < epochIds.length; offset += 100) {
            const pinned = await api.teamListNativeTasks({ spaceId, epochIds: epochIds.slice(offset, offset + 100), limit: 100 })
            if (!pinned.success || !pinned.data) throw new Error(pinned.error || 'Pinned team tasks unavailable')
            if (disposed) return
            resolved.push(...pinned.data.items)
          }
          pinnedTasks = resolved
        }
        const merged = new Map((more ? tasks : []).map(task => [teamTaskKey(task.teamId, task.epochId), task]))
        for (const task of items) merged.set(teamTaskKey(task.teamId, task.epochId), task)
        tasks = [...merged.values()]
        cursor = next
        taskError = false
        publish(false)
      } catch (error) {
        console.error('[TeamConversationList] Task page failed', { spaceId, more }, error)
        taskError = true
        publish(false)
      } finally {
        inFlight = false
        if (trailing && !disposed) { trailing = false; schedule() }
      }
    }
    const schedule = () => {
      if (timer !== undefined || disposed) return
      timer = setTimeout(() => { timer = undefined; void load() }, 250)
    }
    /**
     * Read again just the listed tasks an event touched (a failure recorded or
     * cleared, a task starting or stopping), and swap them in where they stand.
     */
    const refreshTasks = (epochIds: Iterable<string>) => {
      for (const id of epochIds) stale.add(id)
      if (!stale.size || staleTimer !== undefined || disposed) return
      staleTimer = setTimeout(() => {
        staleTimer = undefined
        const asked = [...stale].slice(0, 100)
        for (const id of asked) stale.delete(id)
        void api.teamListNativeTasks({ spaceId, epochIds: asked, limit: 100 }).then(result => {
          if (disposed || !result.success || !result.data) return
          const fresh = new Map(result.data.items.map(task => [teamTaskKey(task.teamId, task.epochId), task]))
          const swap = (task: NativeTeamTask) => fresh.get(teamTaskKey(task.teamId, task.epochId)) ?? task
          tasks = tasks.map(swap)
          pinnedTasks = pinnedTasks.map(swap)
          publish(inFlight)
          if (stale.size) refreshTasks([])
        }).catch(error => console.warn('[TeamConversationList] Task refresh failed', { spaceId }, error))
      }, 250)
    }
    const listed = (epochId: string) => tasks.find(task => task.epochId === epochId) ?? pinnedTasks.find(task => task.epochId === epochId)
    const loadTeams = async () => {
      try {
        const result = await api.teamList(spaceId)
        if (!result.success || !result.data) throw new Error(result.error || 'Team list unavailable')
        if (disposed) return
        teams = (result.data as TeamListItem[]).filter(team => !team.ephemeral)
        summaryError = false
      } catch (error) {
        console.error('[TeamConversationList] Team summaries failed', { spaceId }, error)
        summaryError = true
      }
      publish(inFlight)
    }
    commands.current = { more: () => { if (cursor) void load(true) }, refresh: () => { if (summaryError) void loadTeams(); schedule() } }
    publish(true)
    void loadTeams()
    void load()
    const off = api.onTeamUpdated(data => {
      const event = data as TeamUpdatedEvent
      if (event.team && event.team.owningSpaceId !== spaceId && !teams.some(team => team.id === event.teamId) && !tasks.some(task => task.teamId === event.teamId)) {
        // A joined team belongs to whichever spaces hold its local members, which
        // only the summaries can tell: read them again rather than adding it here.
        if (event.team.hostNodeId != null && !event.removed && summaryTimer === undefined) {
          summaryTimer = setTimeout(() => { summaryTimer = undefined; void loadTeams() }, 250)
        }
        return
      }
      if (event.removed) {
        teams = teams.filter(team => team.id !== event.teamId)
        tasks = tasks.filter(task => task.teamId !== event.teamId)
        pinnedTasks = pinnedTasks.filter(task => task.teamId !== event.teamId)
        publish(inFlight)
      } else if (event.team && !event.team.ephemeral) {
        // In place: every work pulse carries the team, and moving it to the end
        // each time made the groups trade places under the pointer.
        const index = teams.findIndex(team => team.id === event.teamId)
        const merged = { ...teams[index], ...event.team }
        // A pulse that changes nothing the list shows leaves it alone.
        const same = index >= 0 && Object.keys(merged).every(key => Object.is((merged as Record<string, unknown>)[key], (teams[index] as Record<string, unknown>)[key]))
        if (!same) {
          teams = index < 0 ? [...teams, merged] : teams.map((team, i) => (i === index ? merged : team))
          publish(inFlight)
        }
      }
      if (!event.removed && (!event.changed || event.changed.includes('members')) && summaryTimer === undefined) {
        summaryTimer = setTimeout(() => { summaryTimer = undefined; void loadTeams() }, 250)
      }
      // A work pulse carries who is being served; the rows take it in place.
      // A pulse without that list, or any other change, re-reads the page.
      if (event.changed?.includes('work') && event.changed.every(change => change === 'work' || change === 'status') && event.activeEpochIds && !event.removed) {
        const active = new Set(event.activeEpochIds)
        const flipped = new Set<string>()
        const mark = (task: NativeTeamTask) => {
          if (task.teamId !== event.teamId || !!task.active === active.has(task.epochId)) return task
          flipped.add(task.epochId)
          return { ...task, active: active.has(task.epochId) }
        }
        const nextTasks = tasks.map(mark)
        const nextPinned = pinnedTasks.map(mark)
        if (flipped.size) {
          tasks = nextTasks
          pinnedTasks = nextPinned
          publish(inFlight)
          // A task that stopped may have finished or failed; one that started may have cleared a failure.
          refreshTasks(flipped)
        }
        return
      }
      if (!event.changed || event.changed.some(change => change === 'conversations' || change === 'epochs' || change === 'status' || change === 'work')) schedule()
    })
    // A failure is recorded as an activity, and the member's next act clears it.
    const offBoard = api.onTeamBlackboard(data => {
      const { epochId, activity } = data as TeamBlackboardEvent
      const task = listed(epochId)
      if (task && activity && (isFailedActivity(activity) || task.failure)) refreshTasks([epochId])
    })
    return () => { disposed = true; clearTimeout(timer); clearTimeout(summaryTimer); clearTimeout(staleTimer); off(); offBoard(); commands.current = { more: () => {}, refresh: () => {} } }
  }, [spaceId, enabled])
  const visible = state.spaceId === spaceId && enabled ? state : { tasks: [], teams: [], cursor: null, loading: false, error: false }
  const reconcileHidden = useTeamChatHiddenStore(s => s.reconcile)
  useEffect(() => {
    if (spaceId && visible.tasks.length) reconcileHidden(spaceId, new Map(visible.tasks.map(task => [teamTaskKey(task.teamId, task.epochId), task.waitingForMe === true])))
  }, [spaceId, visible.tasks, reconcileHidden])
  return useMemo(() => ({ ...visible, pins, hidden, loadMore: () => commands.current.more(), refresh: () => commands.current.refresh() }), [visible, pins, hidden])
}
