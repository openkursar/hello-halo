// Per team: a task-list response older than the latest request for that team is dropped.
const conversationGenerations = new Map<string, number>()

/** Renderer state for the Digital Team feature. */

import { createContext, useContext, useMemo } from 'react'
import { create } from 'zustand'
import { api } from '../api'
import { usePeopleViewStore } from './people-view.store'
import { useTeamViewPrefsStore } from './team-view-prefs.store'
import { useNotificationStore } from './notification.store'
import { requestUpdateCheck } from '../services/request-update-check'
import i18n from '../i18n'
import type {
  TeamListItem,
  TeamDetail,
  Team,
  TeamMember,
  TeamEdge,
  TeamMemberInput,
  UpdateTeamMemberInput,
  CreateTeamInput,
  UpdateTeamInput,
  ProposedMember,
  TeamUpdatedEvent,
  TeamBlackboardEvent,
  TeamMessageEvent,
  TeamPresenceEvent,
  TeamOfficeStatusEvent,
  TeamEpochSummary,
  EpochBoard,
  TeamConversation,
  TeamRunResult,
} from '../../shared/apps/team-types'
import { isRemoteMember } from '../../shared/apps/team-types'
import { isFailedActivity } from '../../shared/apps/team-failures'

// ── Renderer-only aggregate types ────────────────────────────────────────────

/** Animates the status-board connector line; auto-expires after FLOW_TTL_MS. */
export interface ActiveFlow {
  id: string
  teamId: string
  fromAppId: string
  toAppId: string
  ts: number
}

/** How long a flow line stays visible after a team:message arrives (~2s). */
const FLOW_TTL_MS = 2200

/** Neutral reachability of a member, derived from its owner node's presence. */
export type MemberReachability = 'online' | 'away' | 'offline'

/** A node's live presence within one office (owner name + reachability). */
export interface NodePresence {
  displayName: string | null
  status: MemberReachability
}

/**
 * Per-member presence projection consumed by the topology / cards. Owner name is
 * an identity-only label (the person's real name) — never a node id or location.
 */
export interface MemberPresence {
  reachability: MemberReachability
  /** Owner's real name for a remote member; null for a local member. */
  ownerName: string | null
  isRemote: boolean
}

/** Map the federation FSM status onto a neutral, user-facing reachability. */
function toReachability(status: 'online' | 'suspect' | 'offline'): MemberReachability {
  return status === 'suspect' ? 'away' : status
}

/**
 * Whether an office is currently resting. A transient overlay on top of the
 * persisted run status — the office is reachable ('live') until something pauses
 * it (the person who runs it stepped away), and returns to 'live' on reconnect.
 */
export type OfficeLiveness = 'live' | 'paused'

/** One team as a surface shows it: board, run history, task list, selection. */
export interface TeamViewData {
  detail: TeamDetail | null
  epochs: TeamEpochSummary[]
  conversations: TeamConversation[]
  conversationsError: string | null
  isLoadingDetail: boolean
  isLoadingConversations: boolean
  selectedConversationId: string | null
  error: string | null
}

const EMPTY_VIEW: TeamViewData = {
  detail: null,
  epochs: [],
  conversations: [],
  conversationsError: null,
  isLoadingDetail: false,
  isLoadingConversations: false,
  selectedConversationId: null,
  error: null,
}

// ── State ────────────────────────────────────────────────────────────────────

export interface TeamState {
  // ── Data ─────────────────────────────────
  teams: TeamListItem[]
  currentTeamId: string | null
  detail: TeamDetail | null
  /** Transient send signals for the flow-line animation (auto-expire), of every shown team. */
  activeFlows: ActiveFlow[]
  /** Live presence per office: teamId → (nodeId → {displayName, reachability}). */
  presence: Map<string, Map<string, NodePresence>>
  /** Office liveness overlay: teamId → 'paused' while the office is resting. Absent = live. */
  officeLiveness: Map<string, OfficeLiveness>
  /**
   * An invite link delivered by a halo:// deep link (one-click join). Set by
   * the App-level listener; the Teams tab opens the join dialog pre-filled and
   * clears it. Distinct from any dialog state so the link survives navigation.
   */
  pendingInviteLink: string | null

  /**
   * Teams shown by a surface other than the Teams page's selection (a canvas team
   * tab), keyed by team id and kept while one is mounted (`retainTeamView`).
   * The flat fields above belong to `currentTeamId`; a surface inside a
   * `TeamViewContext` reads its own entry instead, so two surfaces on two teams
   * never fight over one selection.
   */
  views: Record<string, TeamViewData>

  // ── Loading flags ────────────────────────
  isLoadingList: boolean
  isLoadingDetail: boolean
  isCreating: boolean
  isProposing: boolean
  error: string | null

  // ── Run history (epochs) ─────────────────
  epochs: TeamEpochSummary[]
  isLoadingEpochs: boolean

  // ── Conversations (office-shared sessions) ─
  conversations: TeamConversation[]
  conversationsError: string | null
  isLoadingConversations: boolean
  /** Selected conversation in the Conversation tab (null = none open yet). */
  selectedConversationId: string | null

  // ── List / selection ─────────────────────
  loadTeams: (spaceId?: string) => Promise<void>
  /** The uncoalesced request behind `loadTeams`. */
  fetchTeams: (spaceId?: string) => Promise<void>
  selectTeam: (teamId: string | null) => void
  loadDetail: (teamId: string) => Promise<void>
  loadEpochs: (teamId: string) => Promise<void>
  loadEpochBoard: (teamId: string, epochId: string) => Promise<EpochBoard | null>

  // ── Conversations ────────────────────────
  loadConversations: (teamId: string) => Promise<void>
  /** `memberAppId` records which of my members the conversation is held with, so every viewer opens it there. */
  openConversation: (teamId: string, title?: string, memberAppId?: string) => Promise<string | null>
  renameConversation: (teamId: string, epochId: string, title: string | null) => Promise<boolean>
  archiveFailures: ReadonlyMap<string, number | null>
  archiveConversation: (teamId: string, epochId: string, expectedEnd?: number) => Promise<boolean>
  selectConversation: (epochId: string | null) => void

  // ── Create ───────────────────────────────
  proposeMembers: (goal: string, owningSpaceId: string) => Promise<ProposedMember[] | null>
  createTeam: (input: CreateTeamInput, confirmedProposal?: ProposedMember[]) => Promise<Team | null>

  // ── Management ────────────────────────────
  updateTeam: (teamId: string, input: UpdateTeamInput) => Promise<boolean>
  dissolveTeam: (teamId: string) => Promise<boolean>
  /** Leave a joined office (joiner): removes this node's local shadow of it. */
  leaveOffice: (teamId: string) => Promise<boolean>
  /** Take one of this computer's digital humans out of a joined office; the others stay. */
  withdrawMember: (teamId: string, appId: string) => Promise<boolean>
  addMember: (teamId: string, member: TeamMemberInput) => Promise<boolean>
  /** Rewrite what one of your own members does here, and what teammates may ask of it. */
  updateMember: (teamId: string, appId: string, input: UpdateTeamMemberInput) => Promise<boolean>
  /** Stop one periodic check directly, without asking an agent to do it. */
  cancelCheck: (teamId: string, checkId: string) => Promise<boolean>
  removeMember: (teamId: string, appId: string) => Promise<boolean>
  setEdges: (teamId: string, edges: TeamEdge[]) => Promise<boolean>

  // ── Run control ──────────────────────────
  runTeam: (teamId: string) => Promise<TeamRunResult | null>
  pauseTeam: (teamId: string) => Promise<boolean>

  /** Keep a temporary collaboration as a persistent team. */
  saveCollab: (teamId: string, name?: string) => Promise<boolean>

  // ── Real-time Event Handlers (called from App.tsx) ──
  applyTeamUpdated: (event: TeamUpdatedEvent) => void
  applyTeamBlackboard: (event: TeamBlackboardEvent) => void
  applyTeamMessage: (event: TeamMessageEvent) => void
  applyTeamPresence: (event: TeamPresenceEvent) => void
  applyTeamOfficeStatus: (event: TeamOfficeStatusEvent) => void
  /** Stage an invite link from a halo:// deep link (null clears it). */
  setPendingInviteLink: (link: string | null) => void
  /** Remove flows older than FLOW_TTL_MS (called on a timer after each message). */
  expireFlows: () => void

  /** Keep `teamId`'s view loaded and live until the returned release is called (ref-counted). */
  retainTeamView: (teamId: string, scope?: 'task') => () => void
  retainTask: (teamId: string, epochId: string) => () => void
  /**
   * A mounted team page lists every member's work from the team-wide roster, so
   * a "who is working" pulse re-reads the team while one holds it (ref-counted).
   * Surfaces showing one task read that task's roster through `useTaskBoard`.
   */
  holdTeamRoster: (teamId: string) => () => void
  /** Re-read just these tasks of a shown team and merge them into its list (coalesced). */
  refreshConversations: (teamId: string, epochIds: readonly string[]) => void
  /** Select a task inside a team view (the Teams page selection is `selectConversation`). */
  selectViewConversation: (teamId: string, epochId: string | null) => void

  /**
   * Project a member's owner identity + reachability for the office UI. Local
   * members are always reachable (this node); a remote member maps to its owner
   * node's presence, treated as online until a frame arrives (optimistic).
   */
  getMemberPresence: (
    teamId: string,
    member: { ownerNodeId?: string; origin?: 'local' | 'remote'; ownerDisplayName?: string | null }
  ) => MemberPresence
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function notifyError(title: string, detail?: string): void {
  useNotificationStore.getState().show({
    title,
    body: detail,
    variant: 'error',
    duration: 6000,
  })
}

/**
 * Toast when someone else's machine joined this office (new remote members that
 * were not present on the previous load). Deduped by the person who brought them
 * so one teammate bringing several members is a single toast. Local members you
 * added yourself never reach here (the caller filters to remote joiners).
 */
function notifyMembersJoined(officeName: string, joined: Array<{ ownerDisplayName?: string | null }>): void {
  if (joined.length === 0) return
  const people = Array.from(
    new Set(joined.map(m => m.ownerDisplayName?.trim()).filter((n): n is string => !!n))
  )
  const who = people.length > 0 ? people.join(', ') : i18n.t('A new teammate')
  useNotificationStore.getState().show({
    title: i18n.t('New teammate joined'),
    body: i18n.t('{{who}} joined "{{office}}".', { who, office: officeName }),
    variant: 'default',
    duration: 6000,
  })
}

/** Sort: waiting-for-decision first, then running, then most-recent activity. */
// A burst of first-sighting `team:updated` events (bulk create, federation
// catch-up) would each fire a full list refetch, racing N wholesale overwrites
// of `teams` where the last response wins regardless of order. Coalesce to one
// fetch at a time plus one trailing rerun — the rerun starts after the last
// request, so a team created mid-fetch is never dropped by a stale snapshot.
let teamsRefreshRunning = false
let teamsRefreshQueued = false
async function refreshTeamsCoalesced(load: () => Promise<void>): Promise<void> {
  if (teamsRefreshRunning) {
    teamsRefreshQueued = true
    return
  }
  teamsRefreshRunning = true
  try {
    do {
      teamsRefreshQueued = false
      await load()
    } while (teamsRefreshQueued)
  } finally {
    teamsRefreshRunning = false
  }
}

/** A board with one replicated/local row merged in; the same object when it changes nothing. */
function mergeBoardRow(detail: TeamDetail, event: TeamBlackboardEvent): TeamDetail {
  const { task, finding, activity } = event
  if (activity) {
    // Append-only, so a repeat (a replica echo of a row this node authored)
    // is dropped rather than duplicating the feed.
    const activities = detail.activities ?? []
    if (activities.some(a => a.id === activity.id)) return detail
    return { ...detail, activities: [activity, ...activities].slice(0, 500) }
  }
  if (task) {
    const exists = detail.tasks.some(tk => tk.id === task.id)
    const tasks = exists ? detail.tasks.map(tk => tk.id === task.id ? task : tk) : [task, ...detail.tasks]
    return { ...detail, tasks }
  }
  if (finding) {
    if (detail.findings.some(f => f.id === finding.id)) return detail
    return { ...detail, findings: [finding, ...detail.findings] }
  }
  return detail
}

/**
 * Board reloads are requested by events that arrive in bursts (a replicated
 * catch-up page, several writes in one turn). One request runs per key; callers
 * that arrive meanwhile share one trailing rerun, and every caller resolves only
 * after a fetch that started after its call — so an await after a mutation still
 * sees the mutation.
 */
const boardLoads = new Map<string, { again: boolean; done: Promise<void> }>()
function coalesceLoad(key: string, run: () => Promise<void>): Promise<void> {
  const running = boardLoads.get(key)
  if (running) {
    running.again = true
    return running.done
  }
  const slot = { again: false, done: Promise.resolve() }
  boardLoads.set(key, slot)
  slot.done = (async () => {
    try {
      do {
        slot.again = false
        await run()
      } while (slot.again)
    } finally {
      boardLoads.delete(key)
    }
  })()
  return slot.done
}

// ── Store ────────────────────────────────────────────────────────────────────

/** Merge into a retained team view; a team with no view is left alone. */
function patchView(teamId: string, patch: Partial<TeamViewData>): void {
  useTeamStore.setState(s => {
    const view = s.views[teamId]
    if (!view) return {}
    return { views: { ...s.views, [teamId]: { ...view, ...patch } } }
  })
}

const viewHolders = new Map<string, { count: number; lists: number; tasks: Map<string, number> }>()

/** Undefined means a whole-team surface is open. A draft needs no task rows. */
function scopedTaskIds(teamId: string, currentTeamId: string | null): string[] | undefined {
  const holders = viewHolders.get(teamId)
  const mountedPage = currentTeamId === teamId && teamRosterHolders.has(teamId)
  return holders && !holders.lists && !mountedPage ? [...holders.tasks.keys()] : undefined
}

function releaseTask(tasks: Map<string, number>, epochId: string) {
  const remaining = (tasks.get(epochId) ?? 1) - 1
  if (remaining) tasks.set(epochId, remaining)
  else tasks.delete(epochId)
}

/** Mounted team pages, which list every member's work from the team-wide roster, by team. */
const teamRosterHolders = new Map<string, number>()
/** Tasks waiting to be re-read, by team, and the timer that reads them. */
const staleTasks = new Map<string, Set<string>>()
const staleTimers = new Map<string, ReturnType<typeof setTimeout>>()
const TASK_REFRESH_MS = 250

/** The tasks a pulse turns active or idle: a finish or a new start changes more than its dot. */
function flippedTasks(conversations: readonly TeamConversation[], active: ReadonlySet<string>): string[] {
  return conversations.filter(item => !!item.active !== active.has(item.epochId)).map(item => item.epochId)
}

/** Replace the rows `fresh` names; a row the read no longer returns is gone. */
function mergeTasks(conversations: TeamConversation[], asked: ReadonlySet<string>, fresh: readonly TeamConversation[]): TeamConversation[] {
  const byId = new Map(fresh.map(item => [item.epochId, item]))
  return conversations.flatMap(item => !asked.has(item.epochId) ? [item] : byId.has(item.epochId) ? [byId.get(item.epochId)!] : [])
}

/** Mark which tasks someone is serving right now, from a work pulse, without reading the list again. */
function markActive(conversations: TeamConversation[], active: ReadonlySet<string>): TeamConversation[] {
  let changed = false
  const next = conversations.map(item => {
    const now = active.has(item.epochId)
    if (!!item.active === now) return item
    changed = true
    return { ...item, active: now }
  })
  return changed ? next : conversations
}

/** In-flight list requests, by space ('' = every space). */
const teamListRequests = new Map<string, Promise<void>>()

export const useTeamStore = create<TeamState>((set, get) => ({
  teams: [],
  currentTeamId: null,
  detail: null,
  activeFlows: [],
  presence: new Map(),
  officeLiveness: new Map(),
  pendingInviteLink: null,
  epochs: [],
  isLoadingEpochs: false,
  conversations: [],
  conversationsError: null,
  isLoadingConversations: false,
  selectedConversationId: null,
  views: {},

  isLoadingList: false,
  isLoadingDetail: false,
  isCreating: false,
  isProposing: false,
  error: null,

  // ── List / selection ─────────────────────

  loadTeams: (spaceId) => {
    const key = spaceId ?? ''
    const running = teamListRequests.get(key)
    if (running) return running
    const request = get().fetchTeams(spaceId).finally(() => teamListRequests.delete(key))
    teamListRequests.set(key, request)
    return request
  },

  fetchTeams: async (spaceId) => {
    set({ isLoadingList: true, error: null })
    const selectedTeam = usePeopleViewStore.getState().team
    try {
      const res = await api.teamList(spaceId)
      if (res.success && Array.isArray(res.data)) {
        const teams = res.data as TeamListItem[]
        set({ teams })
        const prefs = usePeopleViewStore.getState()
        if (!spaceId && selectedTeam && prefs.team === selectedTeam && !teams.some(team => team.id === selectedTeam)) {
          prefs.setFilters({ team: '' })
        }
      } else {
        set({ error: (res.error as string) || i18n.t('Couldn\u2019t load your teams. Please try again.') })
      }
    } catch (err) {
      console.error('[TeamStore] loadTeams error:', err)
      set({ error: i18n.t('Couldn\u2019t load your teams. Please try again.') })
    } finally {
      set({ isLoadingList: false })
    }
  },

  selectTeam: (teamId) => {
    if (teamId === get().currentTeamId) return
    set({
      currentTeamId: teamId,
      detail: null,
      epochs: [],
      conversations: [],
      selectedConversationId: teamId ? useTeamViewPrefsStore.getState().taskByTeam[teamId] ?? null : null,
    })
    if (teamId) {
      void get().loadDetail(teamId)
      void get().loadEpochs(teamId)
      void get().loadConversations(teamId)
    }
  },

  loadDetail: (teamId) => coalesceLoad(`detail:${teamId}`, async () => {
    const shown = () => get().currentTeamId === teamId
    if (!shown() && !get().views[teamId]) return
    // Snapshot the current roster so we can tell if someone new joined once the
    // refetch lands (null when this is the first load of this team = no toast).
    const prev = shown() ? get().detail : get().views[teamId]?.detail ?? null
    const prevMembers = prev && prev.team.id === teamId ? prev.members : null
    if (shown()) set({ isLoadingDetail: true, error: null })
    patchView(teamId, { isLoadingDetail: true, error: null })
    const failed = i18n.t('Couldn\u2019t open this team. Please try again.')
    try {
      const res = await api.teamGetDetail(teamId)
      if (res.success && res.data) {
        const raw = res.data as TeamDetail
        // A remote member present now but not before = someone else's machine joined.
        if (prevMembers) {
          const known = new Set(prevMembers.map(m => m.appId))
          notifyMembersJoined(raw.team.name, raw.members.filter(m => isRemoteMember(m) && !known.has(m.appId)))
        }
        const detail = { ...raw, activities: [...(raw.activities ?? [])].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).slice(0, 500) }
        // Guard against races: a response for a no-longer-selected team only feeds its view.
        if (shown()) set({ detail })
        patchView(teamId, { detail })
      } else if (!res.success) {
        const error = (res.error as string) || failed
        if (shown()) set({ error })
        patchView(teamId, { error })
      }
    } catch (err) {
      console.error('[TeamStore] loadDetail error:', err)
      if (shown()) set({ error: failed })
      patchView(teamId, { error: failed })
    } finally {
      if (shown()) set({ isLoadingDetail: false })
      patchView(teamId, { isLoadingDetail: false })
    }
  }),

  loadEpochs: (teamId) => coalesceLoad(`epochs:${teamId}`, async () => {
    if (scopedTaskIds(teamId, get().currentTeamId) || (get().currentTeamId !== teamId && !viewHolders.get(teamId)?.lists)) return
    if (get().currentTeamId === teamId) set({ isLoadingEpochs: true })
    try {
      const res = await api.teamListEpochs(teamId)
      if (res.success && Array.isArray(res.data)) {
        const epochs = res.data as TeamEpochSummary[]
        if (get().currentTeamId === teamId) set({ epochs })
        patchView(teamId, { epochs })
      }
    } catch (err) {
      console.error('[TeamStore] loadEpochs error:', err)
    } finally {
      if (get().currentTeamId === teamId) set({ isLoadingEpochs: false })
    }
  }),

  loadEpochBoard: async (teamId, epochId) => {
    try {
      const res = await api.teamEpochBoard(teamId, epochId)
      if (res.success && res.data) return res.data as EpochBoard
      console.warn('[TeamStore] Task history rejected', { teamId, epochId, error: res.error })
      return null
    } catch (err) {
      console.error('[TeamStore] loadEpochBoard error:', err)
      return null
    }
  },

  // ── Conversations ────────────────────────

  loadConversations: (teamId) => coalesceLoad(`${scopedTaskIds(teamId, get().currentTeamId) ? 'tasks' : 'conversations'}:${teamId}`, async () => {
    const shown = () => get().currentTeamId === teamId
    if (!shown() && !get().views[teamId]) return
    const epochIds = scopedTaskIds(teamId, get().currentTeamId)
    if (epochIds?.length === 0) return
    const generation = (conversationGenerations.get(teamId) ?? 0) + 1
    conversationGenerations.set(teamId, generation)
    const current = () => generation === conversationGenerations.get(teamId)
    const relevant = () => !epochIds || scopedTaskIds(teamId, get().currentTeamId)?.some(id => epochIds.includes(id))
    const failed = i18n.t('Could not load tasks. Please try again.')
    if (shown()) set({ isLoadingConversations: true, conversationsError: null })
    patchView(teamId, { isLoadingConversations: true, conversationsError: null })
    try {
      const res = epochIds ? await api.teamListConversations(teamId, { epochIds }) : await api.teamListConversations(teamId)
      if (!current()) return
      if (res.success && Array.isArray(res.data)) {
        const conversations = res.data as TeamConversation[]
        if (epochIds) {
          const retained = scopedTaskIds(teamId, get().currentTeamId)
          if (retained) {
            const cached = get().views[teamId]?.conversations ?? []
            const rows = retained.flatMap(id => {
              const source = epochIds.includes(id) ? conversations : cached
              const row = source.find(item => item.epochId === id)
              return row ? [row] : []
            })
            patchView(teamId, { conversations: rows })
          }
          return
        }
        const keep = (selected: string | null) => !selected || conversations.some(item => item.epochId === selected)
        if (shown()) {
          const selected = get().selectedConversationId
          set({ conversations, ...(keep(selected) ? {} : { selectedConversationId: null }) })
        }
        const view = get().views[teamId]
        if (view) patchView(teamId, { conversations, ...(keep(view.selectedConversationId) ? {} : { selectedConversationId: null }) })
      } else {
        console.warn('[TeamStore] Task list rejected', { teamId, error: res.error })
        if (!relevant()) return
        if (shown()) set({ conversationsError: failed })
        patchView(teamId, { conversationsError: failed })
      }
    } catch (err) {
      console.error('[TeamStore] loadConversations error:', err)
      if (current() && relevant()) {
        if (shown()) set({ conversationsError: failed })
        patchView(teamId, { conversationsError: failed })
      }
    } finally {
      if (current()) {
        if (shown()) set({ isLoadingConversations: false })
        patchView(teamId, { isLoadingConversations: false })
      }
    }
  }),

  openConversation: async (teamId, title, memberAppId) => {
    try {
      const res = await api.teamOpenConversation(teamId, title, memberAppId)
      if (res.success && res.data) {
        const epochId = (res.data as { epochId: string }).epochId
        // Promote the existing draft in place: its first send still owns the mounted composer.
        const holders = viewHolders.get(teamId)
        if (holders && scopedTaskIds(teamId, get().currentTeamId)) {
          const count = holders.tasks.get(epochId) ?? 0
          holders.tasks.set(epochId, count + 1)
          try { await get().loadConversations(teamId) } finally { releaseTask(holders.tasks, epochId) }
        } else await get().loadConversations(teamId)
        // Selection is per surface: the Teams page's only when it shows this
        // team. A canvas tab selects in its own view (the caller's onCreated).
        if (get().currentTeamId === teamId) get().selectConversation(epochId)
        return epochId
      }
      notifyError(i18n.t('Couldn\u2019t start a new session'), (res.error as string) || undefined)
      return null
    } catch (err) {
      console.error('[TeamStore] openConversation error:', err)
      return null
    }
  },

  renameConversation: async (teamId, epochId, title) => {
    try {
      const res = await api.teamRenameConversation(teamId, epochId, title)
      if (res.success) {
        void get().loadConversations(teamId)
        return true
      }
      return false
    } catch (err) {
      console.error('[TeamStore] renameConversation error:', err)
      return false
    }
  },

  archiveFailures: new Map(),
  archiveConversation: async (teamId, epochId, expectedEnd) => {
    let ok = false
    try {
      const res = await api.teamArchiveConversation(teamId, epochId, expectedEnd)
      ok = res.success
    } catch (err) {
      console.error('[TeamStore] archiveConversation error:', err)
    }
    if (!ok || get().archiveFailures.has(epochId)) {
      const failures = new Map(get().archiveFailures)
      failures.delete(epochId)
      if (!ok) {
        // A failed receipt can precede the replicated end. The task view binds its timestamp when visible.
        failures.set(epochId, expectedEnd ?? null)
        if (failures.size > 32) failures.delete(failures.keys().next().value!)
      }
      set({ archiveFailures: failures })
    }
    if (!ok || expectedEnd !== undefined) get().refreshConversations(teamId, [epochId])
    else {
      await get().loadConversations(teamId)
      void get().loadEpochs(teamId)
    }
    return ok
  },

  selectConversation: (epochId) => {
    const teamId = get().currentTeamId
    if (teamId) useTeamViewPrefsStore.getState().setLastTask(teamId, epochId)
    set({ selectedConversationId: epochId })
  },

  // ── Create ───────────────────────────────

  proposeMembers: async (goal, owningSpaceId) => {
    set({ isProposing: true, error: null })
    try {
      const res = await api.teamProposeMembers(goal, owningSpaceId)
      if (res.success && Array.isArray(res.data)) {
        return res.data as ProposedMember[]
      }
      const msg = (res.error as string) || i18n.t('Failed to propose members')
      set({ error: msg })
      notifyError(i18n.t('Could not build the team'), msg)
      return null
    } catch (err) {
      console.error('[TeamStore] proposeMembers error:', err)
      // What SF-021 removed was naming a cause we had not established — it used
      // to say the model was unavailable. It did not mean the thrown text has
      // to reach the screen. The main-process handler turns anything the
      // service throws into res.error above, so what lands here is what nobody
      // planned for, and its text is written for whoever debugs it.
      const msg = i18n.t('Failed to propose members')
      set({ error: msg })
      notifyError(i18n.t('Could not build the team'), msg)
      return null
    } finally {
      set({ isProposing: false })
    }
  },

  createTeam: async (input, confirmedProposal) => {
    set({ isCreating: true, error: null })
    try {
      const res = await api.teamCreate(input, confirmedProposal)
      if (res.success && res.data) {
        const team = res.data as Team
        await get().loadTeams()
        set({ currentTeamId: team.id, detail: null })
        void get().loadDetail(team.id)
        return team
      }
      const msg = (res.error as string) || i18n.t('Failed to create team')
      set({ error: msg })
      notifyError(i18n.t('Could not create the team'), msg)
      return null
    } catch (err) {
      console.error('[TeamStore] createTeam error:', err)
      set({ error: i18n.t('Failed to create team') })
      notifyError(i18n.t('Could not create the team'), String((err as Error)?.message ?? err))
      return null
    } finally {
      set({ isCreating: false })
    }
  },

  // ── Management ────────────────────────────

  updateTeam: async (teamId, input) => {
    try {
      const res = await api.teamUpdate(teamId, input)
      if (res.success) {
        if (res.data) {
          const team = res.data as Team
          set(s => ({ detail: s.detail && s.detail.team.id === teamId ? { ...s.detail, team } : s.detail }))
        }
        await get().loadDetail(teamId)
        await get().loadTeams()
        return true
      }
      return false
    } catch (err) {
      console.error('[TeamStore] updateTeam error:', err)
      return false
    }
  },

  dissolveTeam: async (teamId) => {
    try {
      const res = await api.teamDissolve(teamId)
      if (res.success) {
        get().applyTeamUpdated({ teamId, removed: true })
        return true
      }
      return false
    } catch (err) {
      console.error('[TeamStore] dissolveTeam error:', err)
      return false
    }
  },

  leaveOffice: async (teamId) => {
    try {
      const res = await api.teamLeaveOffice(teamId)
      if (res.success) {
        get().applyTeamUpdated({ teamId, removed: true })
        return true
      }
      return false
    } catch (err) {
      console.error('[TeamStore] leaveOffice error:', err)
      return false
    }
  },

  withdrawMember: async (teamId, appId) => {
    try {
      const name = detailOf(get(), teamId)?.members.find(m => m.appId === appId)?.memberName ?? ''
      const res = await api.teamLeaveOffice(teamId, [appId])
      if (res.success) {
        // The row goes when the team's roster says so; the event it raises reloads again.
        await get().loadDetail(teamId)
        return true
      }
      // It left already, or the team did: nothing to say, show what is there now.
      if (res.error === 'MEMBER_NOT_FOUND' || res.error === 'NOT_JOINED') {
        await get().loadDetail(teamId)
        return false
      }
      notifyError(
        i18n.t('Could not remove {{name}} from the team', { name }),
        res.error === 'OFFICE_UNREACHABLE'
          ? i18n.t('This team can’t be reached right now — its owner may be offline. Try again later.')
          : res.error === 'DESKTOP_ONLY'
            ? i18n.t('Taking a digital human out of a team is only available in the desktop app.')
            : undefined,
      )
      return false
    } catch (err) {
      console.error('[TeamStore] withdrawMember error:', err)
      return false
    }
  },

  addMember: async (teamId, member) => {
    try {
      const res = await api.teamAddMember(teamId, member)
      if (res.success) {
        await get().loadDetail(teamId)
        await get().loadTeams()
        return true
      }
      return false
    } catch (err) {
      console.error('[TeamStore] addMember error:', err)
      return false
    }
  },

  updateMember: async (teamId, appId, input) => {
    try {
      const res = await api.teamUpdateMember(teamId, appId, input)
      if (res.success) {
        await get().loadDetail(teamId)
        return true
      }
      notifyError(res.error || i18n.t('Could not save the change.'))
      return false
    } catch (err) {
      console.error('[TeamStore] updateMember error:', err)
      return false
    }
  },

  cancelCheck: async (teamId, checkId) => {
    try {
      const res = await api.teamCancelCheck(teamId, checkId)
      if (res.success) {
        await get().loadDetail(teamId)
        return true
      }
      notifyError(res.error || i18n.t('Could not stop that check.'))
      return false
    } catch (err) {
      console.error('[TeamStore] cancelCheck error:', err)
      return false
    }
  },

  removeMember: async (teamId, appId) => {
    try {
      const res = await api.teamRemoveMember(teamId, appId)
      if (res.success) {
        await get().loadDetail(teamId)
        await get().loadTeams()
        return true
      }
      return false
    } catch (err) {
      console.error('[TeamStore] removeMember error:', err)
      return false
    }
  },

  setEdges: async (teamId, edges) => {
    try {
      const res = await api.teamSetEdges(teamId, edges)
      if (res.success) {
        set(s => (s.detail && s.detail.team.id === teamId ? { detail: { ...s.detail, edges } } : {}))
        await get().loadDetail(teamId)
        return true
      }
      return false
    } catch (err) {
      console.error('[TeamStore] setEdges error:', err)
      return false
    }
  },

  saveCollab: async (teamId, name) => {
    try {
      const res = await api.teamSaveCollab(teamId, name)
      if (res.success) {
        await get().loadTeams()
        // The source tab keeps its room; the Teams page opens ready for new work.
        if (get().currentTeamId === teamId || get().views[teamId]) {
          await get().loadDetail(teamId)
          await get().loadConversations(teamId)
        }
        return true
      }
      notifyError(i18n.t('Could not save the change.'), String(res.error || i18n.t('Please try again.')))
      return false
    } catch (err) {
      console.error('[TeamStore] saveCollab error:', err)
      notifyError(i18n.t('Could not save the change.'), String((err as Error)?.message ?? err))
      return false
    }
  },

  // ── Run control ──────────────────────────

  runTeam: async (teamId) => {
    try {
      const res = await api.teamRun(teamId)
      if (res.success && res.data?.epochId) {
        set(s => ({
          teams: s.teams.map(t => t.id === teamId ? { ...t, status: 'running' } : t),
          detail: s.detail && s.detail.team.id === teamId
            ? { ...s.detail, team: { ...s.detail.team, status: 'running' } }
            : s.detail,
        }))
        await Promise.all([get().loadDetail(teamId), get().loadConversations(teamId)])
        return res.data
      }
      notifyError(i18n.t('Could not start the team'), (res.error as string) || undefined)
      return null
    } catch (err) {
      console.error('[TeamStore] runTeam error:', err)
      notifyError(i18n.t('Could not start the team'), String((err as Error)?.message ?? err))
      return null
    }
  },

  pauseTeam: async (teamId) => {
    try {
      const res = await api.teamPause(teamId)
      if (res.success) {
        set(s => ({
          teams: s.teams.map(t => t.id === teamId ? { ...t, status: 'idle' } : t),
          detail: s.detail && s.detail.team.id === teamId
            ? { ...s.detail, team: { ...s.detail.team, status: 'idle' } }
            : s.detail,
        }))
        return true
      }
      notifyError(i18n.t('Could not pause the team'), (res.error as string) || undefined)
      return false
    } catch (err) {
      console.error('[TeamStore] pauseTeam error:', err)
      notifyError(i18n.t('Could not pause the team'), String((err as Error)?.message ?? err))
      return false
    }
  },

  // ── Real-time Event Handlers ──────────────

  applyTeamUpdated: (event) => {
    const { teamId, team, liveStatus, removed, removedReason } = event

    // A kick of one of this user's members (host-initiated) must not be a silent
    // row disappearance — tell them who was removed and from which office.
    if (event.memberKicked) {
      const officeName = get().teams.find(t => t.id === teamId)?.name
      const memberName = event.memberKicked.memberName
      useNotificationStore.getState().show({
        title: i18n.t('Member removed by host'),
        body: memberName && officeName
          ? i18n.t('"{{member}}" was removed from "{{office}}" by its host.', { member: memberName, office: officeName })
          : officeName
            ? i18n.t('One of your members was removed from "{{office}}" by its host.', { office: officeName })
            : i18n.t('One of your members was removed from a team by its host.'),
        variant: 'warning',
        duration: 6000,
      })
    }

    // An optimistic board write was rolled back (never confirmed by the office
    // authority) — the row the user saw is gone; say so instead of staying silent.
    // The detail refetch below reflects the removal on an open board.
    if (event.boardWriteDiscarded) {
      useNotificationStore.getState().show({
        title: i18n.t('Board update not saved'),
        body: i18n.t('A recent board update could not reach the team and was undone.'),
        variant: 'warning',
        duration: 6000,
      })
    }

    if (removed) {
      // A removal the user did NOT initiate (the host closed an office they joined)
      // must not just make the office vanish — tell them why. Self leave / self
      // dissolve carry no reason and stay silent.
      if (removedReason === 'dissolved-remote') {
        const existing = get().teams.find(t => t.id === teamId)
        useNotificationStore.getState().show({
          title: i18n.t('Team closed'),
          body: existing
            ? i18n.t('"{{office}}" was closed by its host.', { office: existing.name })
            : i18n.t('A team you joined was closed by its host.'),
          variant: 'warning',
          duration: 6000,
        })
      }
      const prefs = usePeopleViewStore.getState()
      if (prefs.team === teamId) prefs.setFilters({ team: '' })
      set(s => ({
        teams: s.teams.filter(t => t.id !== teamId),
        currentTeamId: s.currentTeamId === teamId ? null : s.currentTeamId,
        detail: s.currentTeamId === teamId ? null : s.detail,
      }))
      return
    }

    if (team) {
      set(s => {
        const existing = s.teams.find(t => t.id === teamId)
        const item: TeamListItem = {
          id: team.id,
          name: team.name,
          // The row carries the persisted RUN status, which reads idle while a
          // member works outside a run — `liveStatus` is what the card shows.
          status: liveStatus ?? team.status,
          memberCount: existing?.memberCount ?? s.detail?.members.length ?? 0,
          // A joined office adopts the host's status, so its 'waiting_user' is a
          // decision owed by the blocked member's owner — never by this reader.
          hasWaitingUser:
            (team.hostNodeId == null && team.status === 'waiting_user') ||
            (existing?.hasWaitingUser ?? false),
          leadAppId: team.leadAppId,
          // A Team event carries no roster, and the roster drives who can be
          // picked as a channel's backend — so carry the known one forward
          // rather than guess. A team we have never listed has none to carry;
          // that case refetches below instead of publishing an empty roster,
          // which would read as "this team has no one on this machine".
          localMembers: existing?.localMembers ?? [],
          roster: existing?.roster ?? [],
          updatedAt: team.updatedAt,
        }
        const teams = existing
          ? s.teams.map(t => t.id === teamId ? item : t)
          : [...s.teams, item]
        // Every field of a first-sighting row is a guess (the event carries a
        // Team, not a list item), so pull the real one.
        if (!existing) void refreshTeamsCoalesced(() => get().loadTeams())
        const view = s.views[teamId]
        return {
          teams,
          detail: s.detail && s.detail.team.id === teamId
            ? { ...s.detail, team }
            : s.detail,
          ...(view?.detail ? { views: { ...s.views, [teamId]: { ...view, detail: { ...view.detail, team } } } } : {}),
        }
      })
    }

    // Detail-affecting changes (members, roster, edges) may not be expressible
    // in the lightweight team payload — refetch what the event says changed when
    // this team is shown (everything when it does not say). The session list
    // is office-shared: an epoch opened/renamed/sealed on any node arrives here.
    if (get().currentTeamId === teamId || get().views[teamId]) {
      const changed = event.changed
      // A work pulse only moves who is working. Its task rows take the active
      // epochs it carries; a surface showing one task re-reads that task's roster
      // through useTaskBoard. Only the team page, which lists every member's work
      // from the team-wide roster, still reads the team again for it.
      if (changed?.includes('work') && changed.every(change => change === 'work' || change === 'status') && event.activeEpochIds) {
        const active = new Set(event.activeEpochIds)
        const shownTasks = [...(get().currentTeamId === teamId ? get().conversations : []), ...(get().views[teamId]?.conversations ?? [])]
        const flipped = [...new Set(flippedTasks(shownTasks, active))]
        set(s => {
          const flat = s.currentTeamId === teamId ? markActive(s.conversations, active) : s.conversations
          const view = s.views[teamId]
          const viewed = view ? markActive(view.conversations, active) : undefined
          if (flat === s.conversations && (!view || viewed === view.conversations)) return {}
          return { conversations: flat, ...(view && viewed !== view.conversations ? { views: { ...s.views, [teamId]: { ...view, conversations: viewed! } } } : {}) }
        })
        // A task that started or stopped may have finished or failed: read just that one.
        if (flipped.length) get().refreshConversations(teamId, flipped)
        if (teamRosterHolders.has(teamId)) void get().loadDetail(teamId)
        return
      }
      // A work pulse without its list (a joined node, an older host) reads the roster and the tasks again.
      if (!changed || changed.includes('members') || changed.includes('board') || changed.includes('work')) void get().loadDetail(teamId)
      if (!changed || changed.includes('epochs')) void get().loadEpochs(teamId)
      if (!changed || changed.includes('conversations') || changed.includes('work')) void get().loadConversations(teamId)
    }
  },

  applyTeamBlackboard: (event) => {
    const { teamId, task, finding, activity } = event
    const flat = get().currentTeamId === teamId && get().detail?.team.id === teamId ? get().detail : null
    const viewed = get().views[teamId]?.detail ?? null
    if (!flat && !viewed) return

    // The detail's rows are a buffer across epochs (task rooms read their own
    // epoch's rows from it), so every row is merged. A board that shows no epoch
    // yet may now have one to show — the main process decides which.
    if (flat?.boardEpochId === null || viewed?.boardEpochId === null) void get().loadDetail(teamId)
    // Task and finding rows feed the task list's counts and completion; a failure is
    // an activity, and its delivery receipt can arrive later. Only that task is read.
    const shownTask = [...(get().currentTeamId === teamId ? get().conversations : []), ...(get().views[teamId]?.conversations ?? [])]
      .find(item => item.epochId === event.epochId)
    if (task || finding || (activity && (isFailedActivity(activity) || shownTask?.failure))) get().refreshConversations(teamId, [event.epochId])

    set(s => {
      const next: Partial<TeamState> = {}
      if (s.currentTeamId === teamId && s.detail?.team.id === teamId) {
        const merged = mergeBoardRow(s.detail, event)
        if (merged !== s.detail) next.detail = merged
      }
      const view = s.views[teamId]
      if (view?.detail) {
        const merged = mergeBoardRow(view.detail, event)
        if (merged !== view.detail) next.views = { ...s.views, [teamId]: { ...view, detail: merged } }
      }
      return next
    })
  },

  holdTeamRoster: (teamId) => {
    const wasScoped = get().currentTeamId === teamId && scopedTaskIds(teamId, teamId)
    teamRosterHolders.set(teamId, (teamRosterHolders.get(teamId) ?? 0) + 1)
    if (wasScoped) {
      void get().loadEpochs(teamId)
      void get().loadConversations(teamId)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (teamRosterHolders.get(teamId) ?? 1) - 1
      if (remaining > 0) teamRosterHolders.set(teamId, remaining)
      else teamRosterHolders.delete(teamId)
    }
  },

  refreshConversations: (teamId, epochIds) => {
    if (!epochIds.length) return
    const stale = staleTasks.get(teamId) ?? new Set<string>()
    for (const id of epochIds) stale.add(id)
    staleTasks.set(teamId, stale)
    if (staleTimers.has(teamId)) return
    staleTimers.set(teamId, setTimeout(() => {
      staleTimers.delete(teamId)
      staleTasks.delete(teamId)
      const shown = () => get().currentTeamId === teamId
      const retained = scopedTaskIds(teamId, get().currentTeamId)
      const asked = retained ? new Set(retained.filter(id => stale.has(id))) : stale
      if (asked.size < stale.size) {
        // A closed task can still be cached beside an open one. Re-read it only on return.
        const cached = get().views[teamId]?.conversations ?? []
        const conversations = cached.filter(item => !stale.has(item.epochId) || asked.has(item.epochId))
        if (conversations.length !== cached.length) patchView(teamId, { conversations })
      }
      if (!asked.size || (!shown() && !get().views[teamId])) return
      const known = new Set([...(shown() ? get().conversations : []), ...(get().views[teamId]?.conversations ?? [])].map(item => item.epochId))
      // A task the list has not seen yet takes its place by a whole read.
      if (asked.size > 100 || [...asked].some(id => !known.has(id))) { void get().loadConversations(teamId); return }
      const generation = conversationGenerations.get(teamId) ?? 0
      void api.teamListConversations(teamId, { epochIds: [...asked] }).then(res => {
        // A whole read started meanwhile carries these tasks too.
        if (generation !== (conversationGenerations.get(teamId) ?? 0) || !res.success || !Array.isArray(res.data)) return
        const fresh = res.data as TeamConversation[]
        if (shown()) set(s => ({ conversations: mergeTasks(s.conversations, asked, fresh) }))
        const view = get().views[teamId]
        if (view) patchView(teamId, { conversations: mergeTasks(view.conversations, asked, fresh) })
      }).catch(err => console.warn('[TeamStore] Task refresh failed', { teamId, err }))
    }, TASK_REFRESH_MS))
  },

  retainTask: (teamId, epochId) => {
    const holders = viewHolders.get(teamId)!
    const count = holders.tasks.get(epochId) ?? 0
    holders.tasks.set(epochId, count + 1)
    if (!count && !get().views[teamId]?.conversations.some(item => item.epochId === epochId)) void get().loadConversations(teamId)
    return () => releaseTask(holders.tasks, epochId)
  },

  retainTeamView: (teamId, scope) => {
    const holders = viewHolders.get(teamId) ?? { count: 0, lists: 0, tasks: new Map<string, number>() }
    viewHolders.set(teamId, holders)
    if (holders.count++ === 0) {
      const selectedConversationId = useTeamViewPrefsStore.getState().taskByTeam[teamId] ?? null
      set(s => ({ views: { ...s.views, [teamId]: s.views[teamId] ?? { ...EMPTY_VIEW, isLoadingDetail: true, selectedConversationId } } }))
      void get().loadDetail(teamId)
    }
    if (!scope && holders.lists++ === 0) {
      void get().loadEpochs(teamId)
      void get().loadConversations(teamId)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      if (!scope) holders.lists--
      if (--holders.count > 0) return
      viewHolders.delete(teamId)
      set(s => {
        if (!s.views[teamId]) return {}
        const views = { ...s.views }
        delete views[teamId]
        return { views }
      })
    }
  },

  selectViewConversation: (teamId, epochId) => {
    useTeamViewPrefsStore.getState().setLastTask(teamId, epochId)
    patchView(teamId, { selectedConversationId: epochId })
  },

  applyTeamMessage: (event) => {
    const { teamId, fromAppId, toAppId, messageId, ts } = event
    if (get().currentTeamId !== teamId && !get().views[teamId]) return

    set(s => ({
      activeFlows: [
        ...s.activeFlows.filter(f => f.id !== messageId),
        { id: messageId, teamId, fromAppId, toAppId, ts },
      ],
    }))

    // Schedule expiry so the connector line fades after a short window.
    setTimeout(() => get().expireFlows(), FLOW_TTL_MS + 100)
  },

  expireFlows: () => {
    const cutoff = Date.now() - FLOW_TTL_MS
    set(s => {
      const next = s.activeFlows.filter(f => f.ts >= cutoff)
      return next.length === s.activeFlows.length ? {} : { activeFlows: next }
    })
  },

  applyTeamPresence: (event) => {
    const { teamId, nodes } = event
    if (!teamId || !Array.isArray(nodes)) return

    const nodeMap = new Map<string, NodePresence>()
    for (const n of nodes) {
      nodeMap.set(n.nodeId, { displayName: n.displayName, status: toReachability(n.status) })
    }

    set(s => {
      const presence = new Map(s.presence)
      presence.set(teamId, nodeMap)
      return { presence }
    })
  },

  applyTeamOfficeStatus: (event) => {
    const { teamId, kind } = event
    if (!teamId || !kind) return

    // Membership refused on re-entry: unlike paused/resumed, waiting cannot fix
    // it — the user must rejoin with a fresh invite, so this is never silent.
    // Liveness is left untouched (presence already shows the office as away).
    if (kind === 'access-lost') {
      const name = get().teams.find(tm => tm.id === teamId)?.name
      useNotificationStore.getState().show({
        title: name
          ? i18n.t('Lost access to {{office}}', { office: name })
          : i18n.t('Lost access to the team'),
        body: i18n.t('This machine could not rejoin automatically. Ask for a new invite to reconnect.'),
        variant: 'warning',
        duration: 8000,
      })
      return
    }

    if (kind === 'update-required') {
      const name = get().teams.find(tm => tm.id === teamId)?.name
      const mismatch = event.versionMismatch
      // A teammate's machine is the one behind — "check for updates" would find
      // nothing (the fix is on THEIR end), so naming them replaces the action
      // instead of offering a button that silently cannot help.
      if (mismatch?.direction === 'peer') {
        useNotificationStore.getState().show({
          id: `team-update-required-${teamId}`,
          title: mismatch.peerName
            ? i18n.t('Waiting on {{person}} to update', { person: mismatch.peerName })
            : i18n.t('Waiting on a teammate to update'),
          body: name
            ? i18n.t('Someone in {{office}} is running a different Halo version. This clears automatically once everyone matches.', { office: name })
            : i18n.t('Someone in this team is running a different Halo version. This clears automatically once everyone matches.'),
          variant: 'warning',
          duration: 0,
        })
        return
      }
      useNotificationStore.getState().show({
        id: `team-update-required-${teamId}`,
        title: name
          ? i18n.t('{{office}} needs an update', { office: name })
          : i18n.t('The team needs an update'),
        body: i18n.t('This team requires everyone to update Halo to the latest version'),
        variant: 'warning',
        duration: 0,
        action: { label: i18n.t('Check for updates'), onClick: () => void requestUpdateCheck() },
      })
      return
    }

    const wasPaused = get().officeLiveness.get(teamId) === 'paused'

    set(s => {
      const officeLiveness = new Map(s.officeLiveness)
      if (kind === 'paused') officeLiveness.set(teamId, 'paused')
      else officeLiveness.set(teamId, 'live')
      return { officeLiveness }
    })

    // Live again means the versions match now: the sticky update notice was
    // promised to clear by itself once they do.
    if (kind === 'resumed') useNotificationStore.getState().dismiss(`team-update-required-${teamId}`)

    // Only notify when we were actually resting, so a routine authority handover
    // on an already-live office stays silent.
    if (kind !== 'paused' && wasPaused) {
      const name = get().teams.find(tm => tm.id === teamId)?.name
      useNotificationStore.getState().show({
        title: name
          ? i18n.t('{{office}} is back', { office: name })
          : i18n.t('The team is back'),
        body: i18n.t('Reconnected automatically — work picks up where it left off.'),
        variant: 'success',
        duration: 4000,
      })
    }
  },

  setPendingInviteLink: (link) => set({ pendingInviteLink: link }),

  getMemberPresence: (teamId, member) => {
    const isRemote = isRemoteMember(member)

    if (!isRemote) {
      return { reachability: 'online', ownerName: null, isRemote: false }
    }

    const node = member.ownerNodeId ? get().presence.get(teamId)?.get(member.ownerNodeId) : undefined
    return {
      reachability: node?.status ?? 'online',
      // Live node ledger first; the name persisted on the member row covers
      // nodes (joiners) whose presence view has no rows for their peers.
      ownerName: node?.displayName ?? member.ownerDisplayName ?? null,
      isRemote: true,
    }
  },
}))

// Every member card runs several selectors per store update; indexing the
// member list once per detail keeps that O(members) instead of O(members²).
const membersIndex = new WeakMap<TeamMember[], Map<string, TeamMember>>()
export function memberById(detail: TeamDetail | null, appId: string): TeamMember | undefined {
  if (!detail) return undefined
  let index = membersIndex.get(detail.members)
  if (!index) {
    index = new Map(detail.members.map(m => [m.appId, m]))
    membersIndex.set(detail.members, index)
  }
  return index.get(appId)
}

/**
 * Whether a member (by appId) of `teamId` runs on someone else's machine. Used
 * outside React (e.g. the chat store) to decide whether a team-overlay session's
 * transcript is locally reloadable or only exists as relayed live frames. Reads
 * whichever surface has the team loaded (Teams page or a canvas tab); returns
 * false when the member isn't resolved yet.
 */
export function isRemoteMemberAppId(teamId: string, appId: string): boolean {
  const member = memberById(detailOf(useTeamStore.getState(), teamId), appId)
  if (!member) return false
  return isRemoteMember(member)
}

/**
 * Resolve a roster member's owner + reachability by appId. Roster projections
 * carry only the appId, so this joins back to the persisted member (which holds
 * the owner node + origin) and reuses the store selector.
 *
 * Selects primitive slices (never a fresh object) so the default strict-equality
 * comparator does not loop; the projection is assembled in a memo.
 */
export function useMemberPresence(teamId: string, appId: string): MemberPresence {
  const ownerNodeId = useTeamStore(s => memberById(detailOf(s, teamId), appId)?.ownerNodeId)
  const origin = useTeamStore(s => memberById(detailOf(s, teamId), appId)?.origin)
  const ownerDisplayName = useTeamStore(s => memberById(detailOf(s, teamId), appId)?.ownerDisplayName)
  const node = useTeamStore(s =>
    ownerNodeId ? s.presence.get(teamId)?.get(ownerNodeId) : undefined,
  )

  return useMemo<MemberPresence>(() => {
    const isRemote = isRemoteMember({ origin, ownerNodeId })
    if (!isRemote) return { reachability: 'online', ownerName: null, isRemote: false }
    return {
      reachability: node?.status ?? 'online',
      // Live node ledger first; the name persisted on the member row covers
      // nodes (joiners) whose presence view has no rows for their peers.
      ownerName: node?.displayName ?? ownerDisplayName ?? null,
      isRemote: true,
    }
  }, [origin, ownerNodeId, ownerDisplayName, node])
}

/**
 * The team a surface shows when it is not the Teams page's selection (a canvas
 * team tab provides it around its TeamView). Components under it read that
 * team's view; outside it they read the Teams page's selection.
 */
export const TeamViewContext = createContext<string | null>(null)

function selectedView(s: TeamState): TeamViewData {
  return {
    detail: s.detail,
    epochs: s.epochs,
    conversations: s.conversations,
    conversationsError: s.conversationsError,
    isLoadingDetail: s.isLoadingDetail,
    isLoadingConversations: s.isLoadingConversations,
    selectedConversationId: s.selectedConversationId,
    error: s.error,
  }
}

/** The board of `teamId` as whichever surface holds it has it loaded. */
export function detailOf(s: TeamState, teamId: string): TeamDetail | null {
  if (s.currentTeamId === teamId && s.detail?.team.id === teamId) return s.detail
  return s.views[teamId]?.detail ?? null
}

/** The team a surface shows: its own view inside a TeamViewContext, else the Teams page selection. */
export function teamViewOf(s: TeamState, viewTeamId: string | null): TeamViewData {
  return viewTeamId ? s.views[viewTeamId] ?? EMPTY_VIEW : selectedView(s)
}

/** Select from the team this component's surface shows (see TeamViewContext). */
export function useTeamView<T>(select: (view: TeamViewData) => T): T {
  const teamId = useContext(TeamViewContext)
  return useTeamStore(s => select(teamViewOf(s, teamId)))
}

/** Select a task in the team this component's surface shows. */
export function useSelectTeamTask(): (epochId: string | null) => void {
  const teamId = useContext(TeamViewContext)
  const selectConversation = useTeamStore(s => s.selectConversation)
  const selectViewConversation = useTeamStore(s => s.selectViewConversation)
  return useMemo(
    () => (teamId ? (epochId: string | null) => selectViewConversation(teamId, epochId) : selectConversation),
    [teamId, selectConversation, selectViewConversation]
  )
}
