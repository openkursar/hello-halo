/**
 * apps/team -- Team Service
 *
 * Lifecycle + membership orchestration for Digital Teams. Depends on TeamStore,
 * App Manager, and runtime via injected accessors (never runtime/team directly,
 * to avoid import cycles). Every mutation emits `team:updated`.
 */

import { randomUUID } from 'crypto'
import { basename, isAbsolute, join } from 'path'
import { broadcastToAll } from '../../http/websocket'
import { sendToRenderer } from '../../foundation/window.service'
import {
  buildTeamSessionKey,
  TEAM_EVENTS,
  AI_MEMBER_HARD_LIMIT,
  parseMemberChatKey,
  nativeConversationChatKey,
  spaceCollabChatKey,
  spaceCoordinatorAppId,
  parseSpaceCoordinatorAppId,
  isLegacyCoordinatorTeam,
  isImTeamConversation,
  isReadonlyCollaboration,
  SPACE_COORDINATOR_MEMBER_NAME,
  TEAM_FOLDER_REF_PREFIX,
  isTeamFolderRef,
} from '../../../shared/apps/team-types'
import { provisionLeadSpec } from './lead'
import { ownerNaming, verifiedAppName, type OwnerNaming } from '../../services/analytics/reporting-names'
import { conversationKindOf, deriveConversationLabel, deriveConversationTitle } from './epoch-label'
import { createParticipantService, type ParticipantService } from './participant-service'
import { releaseParticipantWorkspaces } from './participant-resources'
import { isWorkEdgeAllowed, listWorkMembers, workMemberPrincipalId } from './work-members'
import { createScopeGate } from './scope-gate'
import { TopologyError, UnknownMemberError } from '@hello-halo/agent-sdk/collaboration'
import type { TeamRuntime } from '../runtime/team'
import type { AppManagerService } from '../manager'
import type { AppSpec } from '../spec'
import type { AutomationSpec } from '../../../shared/apps/spec-types'
import type { Artifact } from '../../services/artifact.service'
import { Emitter } from '../../platform/event'
import type { ImageAttachment } from '../../../shared/types/image-attachment'
import type { AgentModelSelection } from '../../../shared/types/ai-sources'
import type { TeamStore, NativeTaskScope } from './types'
import type {
  CollabSummary,
  TeamConversationQuery,
  Team,
  TeamMember,
  TeamEdge,
  CreateTeamInput,
  UpdateTeamInput,
  TeamMemberInput,
  ProposedMember,
  TeamDetail,
  TeamListItem,
  TeamUpdatedEvent,
  TeamEpochSummary,
  TeamEpoch,
  TeamTrigger,
  TeamTriggerInput,
  TeamRunTrigger,
  TeamRunResult,
  EpochBoard,
  EpochRoster,
  TeamArtifactGroup,
  TeamOutputPage,
  TeamOutputFilter,
  TeamArtifactOpenResult,
  TeamArtifact,
  TeamConversation,
  TeamMemberFailure,
  TeamListNativeTasksInput,
  TeamNativeTaskPage,
  NativeTaskElsewhere,
  TeamPendingEscalation,
  RosterMember,
  UpdateTeamMemberInput,
  TeamCheckView,
  TeamStatus,
  TeamToolAudit,
  TeamDelegatedPolicy,
  TeamParticipant,
} from '../../../shared/apps/team-types'
import { isRemoteMember, toLocalMembers } from '../../../shared/apps/team-types'
import { EXECUTION_RECOVERY_PREFIX, failureIgnoreKey, openMemberFailures } from '../../../shared/apps/team-failures'
import { createModelChecks } from './model-check'
import { directoryExcludedIds } from '../../../shared/apps/people-directory'
import { capabilityPolicyFromPreset } from '../../../shared/apps/capability-policy'
import { parseSpaceCollabChatKey, parseTeamSessionKey } from '../../../shared/apps/im-keys'

const LOG_TAG = '[TeamService]'

/** How recently a task someone else started must have moved to still concern the viewer. */
const NATIVE_TASK_INVOLVED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

class LegacyTeamBusyError extends Error {}
class DeferredTeamRemoval extends Error {}

function onlyRemovalDeferred(error: unknown): boolean {
  return error instanceof DeferredTeamRemoval ||
    (error instanceof AggregateError && error.errors.length > 0 && error.errors.every(onlyRemovalDeferred))
}

type DissolutionOptions = { silent?: boolean; preserveInstalledMembers?: boolean; creationRollback?: boolean }

// ── Dependency injection seam ──

const teamDissolved = new Emitter<string>()
export const onTeamDissolved = teamDissolved.event

export interface TeamServiceDeps {
  store: TeamStore
  getViewerIdentity?: () => string
  getOrganizationOwner?: () => string | undefined
  checkLocalModel?: (appId: string) => Promise<boolean>
  getConversationMember?: (teamId: string, chatKey: string) => string | undefined
  /** Live occupancy of the original space conversation, including its reserved turn. */
  isConversationBusy?: (conversationId: string) => boolean
  appManager: AppManagerService
  getRuntime: () => TeamRuntime | null
  spaces: TeamSpaceDeps
  listArtifacts: (spaceId: string) => Promise<Artifact[]>
  /**
   * Resolve a published ref to a path this machine can open, fetching from the
   * producing member's owner when it is not here (apps/runtime/team's opener,
   * injected so this layer holds no transport). Absent in test runtimes, where
   * opening reports the capability as unavailable rather than pretending.
   */
  openArtifact?: (params: { teamId: string; epochId: string; ref: string }) => Promise<TeamArtifactOpenResult>
  proposeMembersFromGoal: (goal: string, owningSpaceId: string) => Promise<ProposedMember[]>
  /**
   * Late-bound to avoid a runtime<->service import cycle: the scheduler is
   * constructed with this service's runTeam.
   */
  getTriggerSync?: () => TeamTriggerSync | null
  /**
   * Usage reporting for roster changes, injected so this layer carries no
   * analytics dependency. Absent in a build without usage telemetry.
   */
  reportRoster?: (teamId: string, reason: 'created' | 'updated') => void
  /** Capture a roster before dissolution; the returned emitter runs after the rows are deleted. */
  captureDissolvedRoster?: (teamId: string) => (() => void) | null
  /** Must settle before the permanent removal of the local team. */
  onTeamDeleted?: (teamId: string) => Promise<void> | void

  // ── Federation egress hooks (injected; the service never imports federation) ──
  //
  // Membership/lifecycle mutations are projected to a hosted office's joiners so a
  // remote roster converges on EVERY change, not only on join. Bootstrap wires
  // each to the FederationManager egress API. Absent (single-machine / not hosted)
  // → a no-op. The dependency direction stays downward: the service emits a local
  // event and fires these callbacks; it knows nothing of frames or transport.

  /** A membership/edge change occurred → re-project the office roster. */
  onRosterMutated?: (teamId: string) => void
  onParticipantCreated?: (participant: TeamParticipant) => void | Promise<void>
  /**
   * An owner rewrote one of its own members' duty (or flipped whether it accepts
   * periodic checks). Those are office-shared facts, so on a joined office they
   * must reach the authority — a roster re-projection alone would only travel the
   * other way. Absent (not federated / hosted here) → the roster hook suffices.
   */
  onMemberProfileChanged?: (teamId: string, appId: string) => void
  /** An owner renamed one of its members → carry the new name to the office like a profile edit. */
  onMemberRenamed?: (teamId: string, appId: string) => void
  /**
   * A run started or stopped → push the live run-state (team status + the active
   * epoch) to joiners so a remote status board goes live the instant the host
   * presses Run (and rests when it stops). Bootstrap wires this to a throttled
   * roster refresh.
   */
  onRunStateChanged?: (teamId: string) => void
  /** A member was removed → project a `member-removed` frame + re-project roster. */
  onMemberRemoved?: (teamId: string, appId: string) => void
  /** The office was dissolved → project an `office-dissolved` frame. */
  onOfficeDissolved?: (teamId: string) => void
  /**
   * Whether an invite to this office was ever created, revoked or expired ones
   * included: a link already handed out may have been used. Absent → no invite
   * can exist (not federated).
   */
  hasIssuedInvite?: (teamId: string) => boolean
  /**
   * Someone read a joined office's detail (its page, or a status question).
   * Federation may use it to ask an office that refused this machine again.
   */
  onOfficeViewed?: (teamId: string) => void

  /**
   * Unanswered escalations across all apps (activity-store truth that survives a
   * run seal, P0-5). Bootstrap wires it to the runtime activity store; the
   * service maps the team's members onto it. Absent → no pending decisions.
   */
  getPendingEscalations?: () => PendingEscalationRecord[]
  /**
   * Human name for an IM chatKey (IM session registry) or a collaboration room
   * (the space conversation's title), used when labeling a conversation.
   * Absent → the raw chat id / the room's stored title is shown.
   */
  describeChatKey?: (teamId: string, chatKey: string) => string | null
}

/** One unanswered escalation as read from the activity store (bootstrap-injected). */
export interface PendingEscalationRecord {
  entry?: import('../../../shared/apps/app-types').ActivityEntry
  appId: string
  entryId: string
  question: string
  teamId?: string
  epochId?: string
  taskId?: string
}

export interface TeamTriggerSync {
  syncTeam(teamId: string): void
  removeTeam(teamId: string): void
}

export interface TeamSpaceDeps {
  spaceExists: (spaceId: string) => boolean
  createMemberSpace: (params: { teamName: string; memberName: string; owningSpaceId: string }) => string
  /**
   * The directory a space's agent works in — where its published artifacts
   * actually live. Not the space's internal bookkeeping path; the two differ for
   * a space pointed at a project folder.
   */
  resolveWorkDir?: (spaceId: string) => string | null
}

/** Build an openable artifact entry from a declared blackboard ref (no FS scan). */
function buildRefArtifact(path: string, ref: string, spaceId: string | null, createdAt: string): TeamArtifact {
  const name = basename(path)
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  return {
    id: path,
    spaceId: spaceId ?? '',
    conversationId: '',
    name,
    type: 'file',
    path,
    relativePath: ref,
    extension,
    icon: '',
    createdAt,
  }
}

/**
 * Whose teammate this is, for the roster projections built here (the board's own
 * projection lives in runtime/team/blackboard). Without it a reader cannot tell
 * a teammate's digital human from its own, and everything the roster says —
 * "waiting for a decision" above all — reads as if it were addressed to them.
 * `owner` stays null when the name has not been advertised yet; `sameMachine` is
 * the unambiguous test.
 */
/**
 * Whether a member name was derived from the app name — as is, or made unique
 * with a "-N" suffix or a "·owner" tag — rather than chosen for the team.
 */
export function memberNameFollowsApp(memberName: string, appName: string): boolean {
  const base = appName.trim()
  if (!base) return false
  if (memberName === base) return true
  if (!memberName.startsWith(base)) return false
  const rest = memberName.slice(base.length)
  return /^-\d+$/.test(rest) || rest.startsWith('·')
}

// A local member may be waiting in a different task. Only its pending requests identify which one.
function remoteAwaitingDecision(member: TeamMember, joinedStatus?: string): boolean {
  return isRemoteMember(member) && (member.awaitingDecision === true || joinedStatus === 'waiting_user')
}

function projectOwnership(member: TeamMember): Pick<RosterMember, 'owner' | 'sameMachine'> {
  const remote = isRemoteMember(member)
  return {
    owner: remote ? member.ownerDisplayName ?? null : null,
    sameMachine: !remote,
  }
}

export interface TeamService {
  readonly participants: ParticipantService
  ensureCollaboration(input: { owningSpaceId: string; conversationId: string; title: string }): Promise<{ team: Team; epochId: string }>
  createTeam(input: CreateTeamInput, confirmedProposal?: ProposedMember[], naming?: OwnerNaming): Promise<Team>
  /** Host execution scope without the task, roster or live-status projection. */
  getCollaborationScope(conversationId: string): { team: Team; epochId: string } | null
  /** The collaboration bound to a space conversation, compactly. Null when none. */
  getCollabForConversation(conversationId: string): CollabSummary | null
  /** Remove member-private scopes when their parent work closes, retaining failed cleanup for retry. */
  disposePrivateCollaborations(teamId: string, epochId?: string): Promise<void>
  /** Save a separate ordinary team from configuration, leaving the current work here. */
  saveCollab(teamId: string, name?: string, naming?: OwnerNaming): Promise<Team>
  /** Repair a previously saved conversation-led team on explicit use. */
  prepareTeam(teamId: string): Promise<void>
  getTeam(teamId: string): Team | null
  listTeams(spaceId?: string): Team[]
  listTeamItems(spaceId?: string): TeamListItem[]
  getTeamDetail(teamId: string): TeamDetail | null
  /** Open an owned team, normalizing legacy saved collaborations on demand. */
  openTeamDetail(teamId: string): Promise<TeamDetail | null>
  updateTeam(teamId: string, input: UpdateTeamInput, naming?: OwnerNaming): Promise<Team>
  addMember(teamId: string, member: TeamMemberInput, naming?: OwnerNaming): Promise<TeamMember>
  /**
   * Change what a member of YOUR OWN is responsible for here, and what teammates
   * may make it do. Refuses on a member someone else brought — you can read
   * their duty, not rewrite it.
   */
  updateMember(teamId: string, appId: string, input: UpdateTeamMemberInput): TeamMember
  /**
   * A digital human of this computer was renamed: every team where its member
   * name still follows the app name takes the new one. A name chosen for the
   * team stays.
   */
  followAppRename(appId: string, previousName: string, name: string, naming?: OwnerNaming): void
  /** Apply a rename the member's owner sent from another computer. */
  applyMemberRename(teamId: string, appId: string, preferredName: string): void
  removeMember(teamId: string, appId: string): Promise<void>
  /** Stop one periodic check outright, without going through an agent. */
  cancelCheck(teamId: string, checkId: string): void
  setEdges(teamId: string, edges: TeamEdge[]): void
  proposeMembers(goal: string, owningSpaceId: string): Promise<ProposedMember[]>
  /**
   * Start a saved team on its goal. `instruction` (optional) is this run's
   * concrete brief, appended to the lead's start wake — the delegation path the
   * space agent uses. Legacy saved collaborations prepare their lead first.
   */
  runTeam(teamId: string, trigger?: TeamRunTrigger, instruction?: string): Promise<TeamRunResult>
  pauseTeam(teamId: string): Promise<void>
  dissolveTeam(teamId: string, options?: { preserveInstalledMembers?: boolean }): Promise<void>
  listTriggers(teamId: string): TeamTrigger[]
  setTrigger(teamId: string, input: TeamTriggerInput, triggerId?: string): TeamTrigger
  removeTrigger(teamId: string, triggerId: string): void
  listArtifacts(teamId: string, epochId?: string): Promise<TeamArtifactGroup[]>
  /** Every file the team declared across its work, newest first, a page at a time. */
  listOutputs(teamId: string, page?: { offset?: number; limit?: number; producers?: string[] } & TeamOutputFilter): TeamOutputPage
  /**
   * Resolve a shared file to a path this machine can open. Location-transparent:
   * a teammate's file is fetched from their machine and written here read-only,
   * so editing the copy cannot be mistaken for editing their original.
   */
  openArtifact(teamId: string, epochId: string, ref: string): Promise<TeamArtifactOpenResult>
  /**
   * What this office's members did on THIS machine while somebody else was
   * driving them, newest first. Local-only, like the policy it records against:
   * it describes the owner's computer, so it never leaves it and is never
   * offered to a teammate's credential.
   */
  listToolAudit(teamId: string, options?: { appId?: string; limit?: number }): TeamToolAudit[]
  listEpochs(teamId: string): TeamEpochSummary[]
  ignoreFailure(teamId: string, epochId: string, activityId: string): Promise<void>
  checkTaskModels(teamId: string, epochId: string, activityIds: string[]): Promise<boolean>
  getEpochBoard(teamId: string, epochId: string): EpochBoard | null
  getEpochRoster(teamId: string, epochId: string): EpochRoster | null
  /**
   * Drive ONE member turn and return its reply. Position-transparent: a
   * remote-owned target is woken on its owner node over the office link and the
   * reply refluxes back — the caller never learns position. The caller names
   * the conversation (epochId); none is chosen for it.
   */
  sendToMember(params: SendToMemberParams): Promise<SendToMemberResult>
  /**
   * Stop the turn ONE member is running. Position-transparent in the same way as
   * {@link sendToMember}: a remote-owned member's turn runs on its owner node, so
   * the request travels there. `stopped` is false when nothing was running —
   * an answer, not a failure.
   */
  stopMember(params: StopMemberParams): Promise<StopMemberResult>

  // ── Conversations (office-shared session objects) ──
  /** Every open conversation of this office, newest first (P0-1: office-wide consistent). */
  listConversations(teamId: string, query?: TeamConversationQuery): TeamConversation[]
  /** Bounded space homepage summaries; never loads transcripts or artifact counts. */
  listNativeTasks(input: TeamListNativeTasksInput): TeamNativeTaskPage
  /**
   * Open a brand-new native team conversation ("New session") — a fresh,
   * independent context whose input target is the team lead (front-desk mode).
   * Returns the epoch id the renderer chats against. Refused on a temporary
   * collaboration, which has exactly one conversation for its whole life.
   */
  openConversation(teamId: string, title?: string, memberAppId?: string): Promise<{ epochId: string }>
  /** Rename a conversation (office-shared: replicated to every node). */
  renameConversation(teamId: string, epochId: string, title: string | null): void
  /** Archive (seal) a single conversation — it moves to the History archived list. */
  archiveConversation(teamId: string, epochId: string, expectedEnd?: number): Promise<void>
  /** Decisions currently waiting on the user in this office (survives run seal, P0-5). */
  listPendingEscalations(teamId: string): TeamPendingEscalation[]
}

export interface SendToMemberParams {
  teamId: string
  appId: string
  epochId: string
  message: string
  /** Accepted but not yet delivered: the team message bus carries text only. */
  images?: ImageAttachment[]
  thinkingEnabled?: boolean
  /**
   * A person on ANOTHER machine typed this — the office-credential endpoint,
   * not the owner at their own keyboard. Set only there; the local operator
   * surfaces leave it unset, which is what tells the two apart at the far end.
   */
  external?: boolean
}

export interface SendToMemberResult {
  ok: boolean
  finalMessage: string | null
  reason?: string
  /**
   * Present when the member was mid-turn, and which of the two that meant:
   * `'queued'` — the message waits in its mailbox until that turn ends;
   * `'mid_turn'` — it went into the running turn and is being read now.
   * Both are a success and NEITHER is a reply: no turn starts from this call,
   * so the caller must be able to tell them from an answer, or a message that
   * has not been acted on yet looks exactly like one that arrived and was
   * ignored.
   */
  delivery?: 'queued' | 'mid_turn'
}

export interface StopMemberParams {
  teamId: string
  appId: string
  /** The conversation whose turn to stop; never chosen on the caller's behalf. */
  epochId: string
}

export interface StopMemberResult {
  ok: boolean
  /** Whether a turn was actually interrupted (false = it had already ended). */
  stopped: boolean
  /** Technical code (MEMBER_NOT_FOUND / NO_SESSION / UNREACHABLE); never shown raw. */
  reason?: string
}

// ── Factory ──

export function createTeamService(deps: TeamServiceDeps): TeamService {
  const { store, appManager, getRuntime, spaces } = deps

  const modelChecks = createModelChecks({
    store, checkLocal: deps.checkLocalModel,
    busy: (teamId, epochId) => busyByEpochOf(requireTeam(teamId), store.listMembersByTeam(teamId)).get(epochId) ?? new Set(),
    onVerified: ({ teamId, epochId, activityId }) => dismissFailure(teamId, epochId, activityId, 'verified'),
  })
  const dissolvingTeams = new Set<string>()
  const dissolutionTasks = new Map<string, Promise<void>>()

  function requireTeam(teamId: string): Team {
    if (dissolvingTeams.has(teamId)) throw new Error('This team is being deleted.')
    const team = store.getTeamById(teamId)
    if (!team) throw new Error(`Team not found: ${teamId}`)
    return team
  }

  function requireRuntime(): TeamRuntime {
    const rt = getRuntime()
    if (!rt) throw new Error('Team runtime is not yet initialized. Please try again shortly.')
    return rt
  }

  function dismissFailure(teamId: string, epochId: string, activityId: string, reason: 'ignored' | 'verified'): void {
    requireTeam(teamId)
    const actorAppId = store.getFailureMember(teamId, epochId, activityId)
    const member = actorAppId && store.getMember(teamId, actorAppId, epochId)
    if (!actorAppId || !member || isRemoteMember(member)) {
      console.warn(`${LOG_TAG} failure dismissal refused: team=${teamId} epoch=${epochId} activity=${activityId} reason=invalid-target-or-not-owned`)
      if (reason === 'verified') return
      throw new Error('This failure cannot be ignored in this task.')
    }
    if (reason === 'ignored' && !store.listActivityOfFailedEpochs(teamId, [epochId]).some(row => row.id === activityId)) return
    requireRuntime().blackboard.postActivity({
      teamId, epochId, actorAppId, kind: 'decision', status: null,
      subject: reason === 'verified' ? 'Model connection verified' : 'Ignored a failure alert',
      refId: activityId,
      correlationId: reason === 'verified' ? EXECUTION_RECOVERY_PREFIX + activityId : failureIgnoreKey(activityId),
    })
  }

  function emitUpdated(teamId: string, payload: Omit<TeamUpdatedEvent, 'teamId'>): void {
    // Any update carrying the office row must also carry its observable status,
    // or a rename while a member is working would reset the card to idle.
    const event: TeamUpdatedEvent = {
      teamId,
      ...payload,
      ...(payload.team && payload.liveStatus === undefined
        ? { liveStatus: liveStatus(payload.team) }
        : {}),
    }
    broadcastToAll(TEAM_EVENTS.updated, event as unknown as Record<string, unknown>)
    sendToRenderer(TEAM_EVENTS.updated, event)
  }

  function collaborationOnlyIds(appIds: readonly string[]): Set<string> {
    return directoryExcludedIds(store.listDirectoryMembershipsByAppIds(appIds))
  }

  function emitAppListChangeIfNeeded(teamId: string, appIds: readonly string[], before: ReadonlySet<string>): void {
    try {
      const after = collaborationOnlyIds(appIds)
      const appId = appIds.find(id => {
        if (before.has(id) === after.has(id)) return false
        const app = appManager.getApp(id)
        return app?.spec.type === 'automation' && app.status !== 'uninstalled'
      })
      if (!appId) return
      const event = { appId, change: 'updated' }
      broadcastToAll('app:list_changed', event)
      sendToRenderer('app:list_changed', event)
    } catch (error) {
      console.warn(`${LOG_TAG} App list invalidation failed after membership change: team=${teamId}`, error)
    }
  }

  // ── Member-name uniqueness ──

  function uniqueMemberName(teamId: string, preferred: string, selfAppId?: string): string {
    const base = (preferred || 'member').trim() || 'member'
    const taken = (name: string) => {
      const holder = store.getMemberByName(teamId, name)
      return !!holder && holder.appId !== selfAppId
    }
    if (!taken(base)) return base
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base}-${i}`
      if (!taken(candidate)) return candidate
    }
    return `${base}-${randomUUID().slice(0, 8)}`
  }

  // ── Reach beyond this computer ──

  /**
   * Whether anyone on another computer can reach this team's members: it was
   * joined from one, has a member from one, or an invite to it was ever created.
   */
  function crossesMachines(team: Team, members: TeamMember[]): boolean {
    return team.hostNodeId != null || members.some(isRemoteMember) || deps.hasIssuedInvite?.(team.id) === true
  }

  /**
   * What a member of yours holds when it joins without a choice being made. In
   * a team that already reaches another computer that is read-only, the answer
   * the invite and join screens start from; before then nothing, because the
   * first invite asks once for every member and an unset policy grants a
   * stranger nothing.
   */
  function startingDelegatedPolicy(team: Team): TeamDelegatedPolicy | null {
    return crossesMachines(team, store.listMembersByTeam(team.id)) ? capabilityPolicyFromPreset('read_only') : null
  }

  // ── Member-app provisioning ──

  /**
   * The persona only — who this digital human is and how it works. Everything
   * that is true of it only INSIDE a team (the team, its role there, what it is
   * responsible for) is deliberately absent: those live on the member row and
   * are rendered into every team turn by the Team Entry. Duplicating them here
   * would freeze a second copy that the owner's later edits can never reach.
   *
   * No subscriptions: members are driven solely by team runs.
   */
  function buildMemberSpec(member: ProposedMember, teamName: string): AutomationSpec {
    return {
      spec_version: '1',
      name: `${teamName} · ${member.memberName}`,
      version: '1.0',
      author: 'Halo',
      description: member.responsibility,
      type: 'automation',
      icon: '🤝',
      system_prompt:
        `You are "${member.memberName}", ${member.role}.\n\n` +
        `Do the hands-on work in your own space, write large outputs to files and ` +
        `share their paths, and say clearly when a piece of work is done or when ` +
        `you are blocked.`,
      store: { install_source: 'manual' as const },
    }
  }

  async function createAiMember(
    team: Team,
    proposed: ProposedMember
  ): Promise<TeamMember> {
    const memberName = uniqueMemberName(team.id, proposed.memberName)
    const spaceId = spaces.createMemberSpace({
      teamName: team.name,
      memberName,
      owningSpaceId: team.owningSpaceId,
    })
    const spec = buildMemberSpec({ ...proposed, memberName }, team.name)
    // The shared AutomationSpec is structurally a validated AppSpec; the cast
    // bridges the renderer-safe contract type to the manager's Zod-inferred one.
    const appId = await appManager.install(spaceId, spec as AppSpec, {})

    const member: TeamMember = {
      teamId: team.id,
      appId,
      memberName,
      role: proposed.role,
      // The AI's own description of what this member is for becomes its starting
      // duty, so a team built this way is not born mute — the user edits from
      // something real instead of an empty box.
      duty: proposed.responsibility?.trim() || null,
      isLead: false,
      aiProvisioned: true,
      addedAt: Date.now(),
    }
    store.addMember(member)
    return member
  }

  function addManualMember(team: Team, input: TeamMemberInput, aiProvisioned = false, naming?: OwnerNaming): TeamMember {
    const app = appManager.getApp(input.appId)
    if (!app) throw new Error(`App not found for member: ${input.appId}`)
    const memberName = uniqueMemberName(team.id, input.memberName || app.spec.name || 'member')
    const delegatedPolicy = input.delegatedPolicy ?? startingDelegatedPolicy(team)
    const member: TeamMember = {
      teamId: team.id,
      appId: input.appId,
      memberName,
      role: input.role ?? '',
      duty: input.duty?.trim() || null,
      delegatedPolicy,
      acceptsChecks: delegatedPolicy?.allowChecks !== false,
      isLead: false,
      aiProvisioned,
      addedAt: Date.now(),
    }
    const explicitName = input.memberName ? naming === ownerNaming && input.memberName : verifiedAppName(app, true)
    store.addMember(member, !aiProvisioned && explicitName === memberName ? ownerNaming : undefined)
    return member
  }

  // ── Lead provisioning ──

  function leadMember(team: Team, appId: string): TeamMember {
    const delegatedPolicy = startingDelegatedPolicy(team)
    return {
      teamId: team.id,
      appId,
      memberName: uniqueMemberName(team.id, 'Lead'),
      role: 'Team Lead',
      isLead: true,
      aiProvisioned: true,
      isSystemCoordinator: true,
      addedAt: Date.now(),
      delegatedPolicy,
      acceptsChecks: delegatedPolicy?.allowChecks !== false,
    }
  }

  async function provisionLead(team: Team): Promise<string> {
    const req = provisionLeadSpec({
      teamName: team.name,
      goal: team.goal,
      owningSpaceId: team.owningSpaceId,
    })
    const leadAppId = await appManager.install(req.spaceId, req.spec as AppSpec, req.userConfig)
    store.updateTeamLeadAppId(team.id, leadAppId)

    // Membership supplies the lead's tools and owns cleanup when the team dissolves.
    store.addMember(leadMember(team, leadAppId))
    return leadAppId
  }

  /** If not already a member, attach as one so the runtime can resolve it. */
  function promoteExistingLead(team: Team, leadAppId: string): void {
    const members = store.listMembersByTeam(team.id)
    if (members.some((m) => m.appId === leadAppId)) {
      store.setMemberLead(team.id, leadAppId, true)
      return
    }
    const app = appManager.getApp(leadAppId)
    store.addMember({
      teamId: team.id,
      appId: leadAppId,
      memberName: uniqueMemberName(team.id, app?.spec.name || 'Lead'),
      role: 'Team Lead',
      isLead: true,
      aiProvisioned: false,
      addedAt: Date.now(),
    })
  }

  // ── Default topology (structured mode) ──

  function defaultEdges(teamId: string, leadAppId: string | null, members: TeamMember[]): TeamEdge[] {
    if (!leadAppId) return []
    return members
      .filter((m) => m.appId !== leadAppId && !parseSpaceCoordinatorAppId(m.appId))
      .map((m) => ({ teamId, fromAppId: leadAppId, toAppId: m.appId, sync: true }))
  }

  function regenerateStructuredEdges(team: Team): void {
    const members = store.listMembersByTeam(team.id)
    store.replaceEdgesForTeam(team.id, defaultEdges(team.id, team.leadAppId, members))
  }

  // ── createTeam ──

  async function createTeam(
    input: CreateTeamInput,
    confirmedProposal?: ProposedMember[],
    naming?: OwnerNaming,
  ): Promise<Team> {
    return createTeamInternal(input, confirmedProposal, naming)
  }

  async function createTeamInternal(
    input: CreateTeamInput,
    confirmedProposal?: ProposedMember[],
    naming?: OwnerNaming,
    snapshot?: {
      sourceTeamId: string
      ownedApps: Set<string>
      model: (AgentModelSelection & { engineId?: import('../../../shared/types/engine').EngineId }) | null
      edges: TeamEdge[]
      coordinatorAppId: string | null
    },
  ): Promise<Team> {
    if (!spaces.spaceExists(input.owningSpaceId)) {
      throw new Error(`Owning space not found: ${input.owningSpaceId}`)
    }
    if (!snapshot && store.listTeamsBySpace(input.owningSpaceId).some(team => team.name === input.name)) {
      throw new Error('A team with this name already exists in this space.')
    }

    const now = Date.now()
    const team: Team = {
      id: randomUUID(),
      name: input.name,
      owningSpaceId: input.owningSpaceId,
      goal: input.goal?.trim() ?? '',
      leadAppId: input.leadAppId ?? null,
      memberSourcing: input.memberSourcing,
      collabMode: input.collabMode,
      escalationRouting: input.escalationRouting,
      status: 'idle',
      currentEpochId: null,
      createdAt: now,
      updatedAt: now,
    }
    const existingAppIds = new Set(input.memberSourcing === 'manual' ? (input.members ?? []).map(member => member.appId) : [])
    if (team.leadAppId) existingAppIds.add(team.leadAppId)
    const before = collaborationOnlyIds([...existingAppIds])
    store.insertTeam(team, naming)
    console.log(`${LOG_TAG} createTeam: id=${team.id} sourcing=${team.memberSourcing}`)

    try {
      if (input.memberSourcing === 'ai') {
        const proposal = (confirmedProposal ?? []).slice(0, AI_MEMBER_HARD_LIMIT)
        if (proposal.length > AI_MEMBER_HARD_LIMIT) {
          throw new Error(`AI member proposal exceeds hard cap of ${AI_MEMBER_HARD_LIMIT}`)
        }
        for (const proposed of proposal) {
          await createAiMember(team, proposed)
        }
      } else {
        for (const m of input.members ?? []) {
          addManualMember(team, m, snapshot?.ownedApps.has(m.appId), snapshot ? undefined : naming)
        }
      }

      if (!team.leadAppId) {
        team.leadAppId = await provisionLead(team)
      } else {
        promoteExistingLead(team, team.leadAppId)
      }
      if (snapshot?.model) appManager.updateOverrides(team.leadAppId, snapshot.model)

      if (team.collabMode === 'structured') {
        if (snapshot) {
          store.replaceEdgesForTeam(team.id, snapshot.edges.map(edge => ({
            ...edge, teamId: team.id,
            fromAppId: edge.fromAppId === snapshot.coordinatorAppId ? team.leadAppId! : edge.fromAppId,
            toAppId: edge.toAppId === snapshot.coordinatorAppId ? team.leadAppId! : edge.toAppId,
          })))
        } else regenerateStructuredEdges(team)
      }
      if (snapshot) store.attachSavedTeam(snapshot.sourceTeamId, team.id)
    } catch (err) {
      if (!snapshot) console.error(`${LOG_TAG} createTeam failed, rolling back team=${team.id}:`, err)
      await dissolveTeamInternal(team.id, { silent: true, creationRollback: true }).catch((cleanupErr) => {
        console.warn(`${LOG_TAG} rollback cleanup error for team=${team.id}:`, cleanupErr)
      })
      throw err
    }

    const finalTeam = requireTeam(team.id)
    if (!snapshot) emitUpdated(finalTeam.id, { team: finalTeam })
    if (before.size) emitAppListChangeIfNeeded(finalTeam.id, [...before], before)
    deps.reportRoster?.(finalTeam.id, 'created')
    return finalTeam
  }

  // ── Temporary space collaborations ──

  function uniqueTeamName(spaceId: string, preferred: string, ephemeral = true): string {
    const base = (preferred || 'Collaboration').trim() || 'Collaboration'
    const taken = (name: string) => !!store.getTeamByName(spaceId, name, ephemeral ? undefined : false)
    if (!taken(base)) return base
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base} ${i}`
      if (!taken(candidate)) return candidate
    }
    return `${base} ${randomUUID().slice(0, 8)}`
  }

  /** The source and model the collaboration pinned on the members it built. */
  function collabModelSelection(teamId: string): AgentModelSelection | null {
    for (const member of store.listMembersByTeam(teamId)) {
      if (!member.aiProvisioned) continue
      const overrides = appManager.getApp(member.appId)?.userOverrides
      if (overrides?.modelSourceId && overrides.modelId) {
        return { modelSourceId: overrides.modelSourceId, modelId: overrides.modelId }
      }
    }
    return null
  }

  /** The collaboration's one long-lived conversation epoch, open first. */
  function collabEpoch(team: Team): ReturnType<TeamStore['getLatestConversationEpoch']> {
    if (!team.coordinatorConversationId) return null
    const chatKey = spaceCollabChatKey(team.coordinatorConversationId)
    return store.getOpenConversationEpoch(team.id, chatKey) ?? store.getLatestConversationEpoch(team.id, chatKey)
  }

  // Serialize group binding for one source conversation.
  const collabCreationChain = new Map<string, Promise<unknown>>()

  function ensureCollaboration(input: { owningSpaceId: string; conversationId: string; title: string }): Promise<{ team: Team; epochId: string }> {
    const prior = collabCreationChain.get(input.conversationId) ?? Promise.resolve()
    const run = prior.then(() => {
      const parent = parseTeamSessionKey(input.conversationId)
      if (parent) {
        const epoch = store.getEpochById(parent.epochId)
        if (dissolvingTeams.has(parent.teamId) || epoch?.teamId !== parent.teamId || epoch.endedAt !== null || epoch.workItem?.status === 'completed') {
          console.warn(`${LOG_TAG} Private collaboration refused: team=${parent.teamId} epoch=${parent.epochId} reason=parent-work-closed`)
          throw new Error('The parent work is closed. No private assistant scope was created.')
        }
      }
      if (!spaces.spaceExists(input.owningSpaceId)) throw new Error('The source workspace is unavailable.')
      let team = store.getCollabTeamByConversation(input.conversationId)
      if (team && dissolvingTeams.has(team.id)) throw new Error('This collaboration is being deleted.')
      if (team && team.owningSpaceId !== input.owningSpaceId) throw new Error('The collaboration belongs to another source workspace.')
      if (team && !team.ephemeral) {
        store.setCoordinatorConversation(team.id, null)
        team = null
      }
      if (!team) {
        const now = Date.now()
        const title = deriveConversationTitle(input.title)
        if (!title) throw new Error('A collaborator assignment is required.')
        const coordinator = spaceCoordinatorAppId(input.conversationId)
        team = {
          id: randomUUID(), name: uniqueTeamName(input.owningSpaceId, title), owningSpaceId: input.owningSpaceId,
          goal: '', leadAppId: coordinator, memberSourcing: 'ai', collabMode: 'free', escalationRouting: 'user',
          status: 'idle', currentEpochId: null, createdAt: now, updatedAt: now,
          ephemeral: true, coordinatorConversationId: input.conversationId,
        }
        store.insertTeam(team)
        store.addMember({ teamId: team.id, appId: coordinator, memberName: SPACE_COORDINATOR_MEMBER_NAME,
          role: '', isLead: true, aiProvisioned: false, isSystemCoordinator: true, addedAt: now })
      }
      const epoch = requireRuntime().ensureConversationEpoch(team.id, spaceCollabChatKey(input.conversationId), team.name, deps.getViewerIdentity?.())
      if (epoch.endReason === 'stopped' && !requireRuntime().noteEpochTurn(team.id, epoch.id, true)) {
        throw new Error('The collaboration could not resume in its source conversation.')
      }
      emitUpdated(team.id, { team })
      return { team, epochId: epoch.id }
    })
    const settled = run.catch(() => {})
    collabCreationChain.set(input.conversationId, settled)
    void settled.finally(() => { if (collabCreationChain.get(input.conversationId) === settled) collabCreationChain.delete(input.conversationId) })
    return run
  }

  const participants = createParticipantService({ store, getRuntime, identityExists: id => !!appManager.getApp(id),
    onCreated: async participant => {
      emitUpdated(participant.teamId, { team: requireTeam(participant.teamId), changed: ['members', 'conversations'] })
      await deps.onParticipantCreated?.(participant)
    },
  })

  function readCollaborationContext(conversationId: string): { team: Team; epoch: TeamEpoch } | null {
    const team = store.getCollabTeamByConversation(conversationId)
    const epoch = team ? collabEpoch(team) : null
    return team && epoch ? { team, epoch } : null
  }

  function getCollaborationScope(conversationId: string): { team: Team; epochId: string } | null {
    const context = readCollaborationContext(conversationId)
    return context ? { team: context.team, epochId: context.epoch.id } : null
  }

  function getCollabForConversation(conversationId: string): CollabSummary | null {
    const parent = parseTeamSessionKey(conversationId)
    if (parent) {
      const epoch = store.getEpochById(parent.epochId)
      const member = epoch?.teamId === parent.teamId
        ? store.getMember(parent.teamId, parent.appId, parent.epochId) : null
      if (!member || isRemoteMember(member)) return null
    }
    const context = readCollaborationContext(conversationId)
    if (!context) return null
    const { team, epoch } = context
    const runtime = getRuntime()
    // What each member is on right now, for the in-chat panel: the newest task
    // of theirs that is still open in this collaboration.
    const openTasks = store
      .listTasksByEpoch(team.id, epoch.id)
      .filter((task) => task.status === 'in_progress' || task.status === 'pending')
    const members = store.listMembersByTeam(team.id, epoch.id)
      .filter((m) => !parseSpaceCoordinatorAppId(m.appId))
      .map((m) => {
        const task = openTasks.filter((tk) => tk.assigneeAppId === m.appId).at(-1)
        const lastTurnTimeout = runtime?.getLastTurnTimeout?.(team.id, epoch.id, m.appId)
        return {
          ...(lastTurnTimeout ? { lastTurnTimeout: { timeoutMs: lastTurnTimeout.timeoutMs } } : {}),
          appId: m.appId,
          memberName: m.memberName,
          role: m.role,
          status: runtime?.getMemberStatus(m.appId) ?? ('idle' as const),
          ...(task ? { currentTaskTitle: task.title } : {}),
        }
      })
    return {
      teamId: team.id,
      name: team.name,
      goal: team.goal,
      epochId: epoch.id,
      active: epoch.endedAt === null && epoch.workItem?.status !== 'completed',
      stopped: participants.sourceState(conversationId).stopped,
      saved: !!team.savedTeamId || team.ephemeral !== true,
      ...(team.savedTeamId ? { savedTeamId: team.savedTeamId } : {}),
      members,
    }
  }

  // In-flight work is shared per source and released on either outcome.
  const collabSaves = new Map<string, Promise<Team>>()
  const legacyRepairs = new Map<string, Promise<void>>()

  function saveCollab(teamId: string, name?: string, naming?: OwnerNaming): Promise<Team> {
    const existing = collabSaves.get(teamId)
    if (existing) return existing
    const saving = saveConfiguration(teamId, name, naming)
    collabSaves.set(teamId, saving)
    void saving.then(() => collabSaves.delete(teamId), () => collabSaves.delete(teamId))
    return saving
  }

  async function saveConfiguration(teamId: string, name?: string, naming?: OwnerNaming): Promise<Team> {
    const source = requireTeam(teamId)
    if (source.coordinatorConversationId && parseTeamSessionKey(source.coordinatorConversationId)) {
      throw new Error('A member’s internal assistants cannot be saved as an explicit team.')
    }
    if (source.hostNodeId != null) throw new Error('Only the team creator can keep this configuration.')
    if (!source.ephemeral) {
      await prepareTeam(teamId)
      return requireTeam(teamId)
    }
    const existing = source.savedTeamId ? store.getTeamById(source.savedTeamId) : null
    if (existing) return existing
    const epoch = collabEpoch(source)
    if (!epoch) throw new Error('The original collaboration work is unavailable.')
    const members = store.listMembersByTeam(teamId, epoch.id).filter(member => !parseSpaceCoordinatorAppId(member.appId))
    if (members.some(isRemoteMember)) {
      console.warn(`${LOG_TAG} configuration save refused: team=${teamId} reason=remote-members-require-new-invitation`)
      throw new Error('Create a new team and invite the teammates again to keep this configuration.')
    }
    const temporary = members.filter((member): member is TeamParticipant => 'isTemporary' in member && member.isTemporary === true)
    const profiles = temporary.map(member => {
      const execution = store.participants.getExecution(teamId, epoch.id, member.appId)
      if (!execution) {
        console.warn(`${LOG_TAG} configuration save refused: team=${teamId} member=${member.appId} reason=local-profile-unavailable`)
        throw new Error(`The local configuration for ${member.memberName} is unavailable.`)
      }
      const sourceApp = execution.sourceAppId ? appManager.getApp(execution.sourceAppId) : null
      if (execution.sourceAppId && (!sourceApp || sourceApp.status === 'uninstalled')) {
        console.warn(`${LOG_TAG} configuration save refused: team=${teamId} member=${member.appId} reason=source-identity-unavailable`)
        throw new Error(`The source identity for ${member.memberName} is unavailable.`)
      }
      return { member, execution, permissions: sourceApp ? {
        granted: execution.permissions.granted.filter(value => sourceApp.permissions.granted.includes(value)),
        denied: [...new Set([...execution.permissions.denied, ...sourceApp.permissions.denied])],
      } : execution.permissions }
    })
    const takenSpecNames = new Set(profiles.length ? appManager.listApps({ spaceId: source.owningSpaceId }).map(app => app.specId) : [])
    const preferred = name?.trim() || source.name
    let savedName = uniqueTeamName(source.owningSpaceId, preferred, false)
    for (let suffix = 2; takenSpecNames.has(`${savedName} Lead`); suffix++) {
      savedName = uniqueTeamName(source.owningSpaceId, `${preferred} ${suffix}`, false)
    }
    const freshSpecName = (base: string) => {
      let candidate = base
      for (let suffix = 2; takenSpecNames.has(candidate); suffix++) candidate = `${base} ${suffix}`
      takenSpecNames.add(candidate)
      return candidate
    }
    const newApps = new Set<string>()
    const identities = new Map(members.map(member => [member.appId, member.appId]))
    const ownedApps = new Set(members.filter(member => member.aiProvisioned).map(member => member.appId))
    const model = profiles[0] ? { ...profiles[0].execution.modelSelection, engineId: profiles[0].execution.engineId } : collabModelSelection(teamId)
    const sourceEdges = source.collabMode === 'structured' && temporary.length
      ? [source.leadAppId!, ...members.map(member => member.appId)].flatMap(from => members
        .filter(member => member.appId !== from && isWorkEdgeAllowed(store, teamId, epoch.id, from, member.appId))
        .map(member => ({ teamId, fromAppId: from, toAppId: member.appId, sync: true })))
      : store.listEdgesByTeam(teamId)
    let saved: Team
    try {
      for (const { member, execution, permissions } of profiles) {
        const spec = buildMemberSpec({ memberName: member.memberName, role: member.role,
          responsibility: member.duty?.trim() || member.role }, savedName)
        spec.name = freshSpecName(spec.name)
        const appId = await appManager.install(source.owningSpaceId, spec as AppSpec, {})
        newApps.add(appId)
        ownedApps.add(appId)
        identities.set(member.appId, appId)
        appManager.updateOverrides(appId, { ...execution.modelSelection, engineId: execution.engineId,
          memory: { enabled: false }, spaceMemoryAccess: false })
        for (const permission of permissions.granted) if (!permissions.denied.includes(permission)) appManager.grantPermission(appId, permission)
        for (const permission of permissions.denied) appManager.revokePermission(appId, permission)
      }
      const input: CreateTeamInput = {
        owningSpaceId: source.owningSpaceId, name: savedName, goal: source.goal,
        memberSourcing: 'manual', collabMode: source.collabMode, escalationRouting: source.escalationRouting,
        members: members.map(member => ({ appId: identities.get(member.appId)!, memberName: member.memberName,
          role: member.role, duty: member.duty ?? undefined,
          delegatedPolicy: member.delegatedPolicy ?? profiles.find(profile => profile.member.appId === member.appId)?.execution.delegatedPolicy ?? undefined })),
      }
      const explicitName = name?.trim() === savedName && savedName !== source.name
      saved = await createTeamInternal(input, undefined, explicitName ? naming : undefined, {
        sourceTeamId: teamId, ownedApps, model,
        edges: sourceEdges.map(edge => ({ ...edge, fromAppId: identities.get(edge.fromAppId) ?? edge.fromAppId,
          toAppId: identities.get(edge.toAppId) ?? edge.toAppId })),
        coordinatorAppId: source.leadAppId,
      })
    } catch (error) {
      console.error(`${LOG_TAG} configuration save failed: team=${teamId}`, error)
      for (const appId of newApps) if (appManager.getApp(appId)) await cleanupOrphanApp(appId, source.owningSpaceId)
      const linked = store.getTeamById(teamId)?.savedTeamId
      const winner = linked ? store.getTeamById(linked) : null
      if (winner) return winner
      throw error
    }
    emitUpdated(saved.id, { team: saved })
    emitUpdated(teamId, { team: requireTeam(teamId) })
    console.log(`${LOG_TAG} configuration saved: source=${teamId} saved=${saved.id}`)
    return saved
  }

  function legacyCoordinator(team: Team): TeamDetail['legacyCoordinator'] {
    if (!isLegacyCoordinatorTeam(team)) return undefined
    const coordinator = store.getMember(team.id, team.leadAppId!)
    return {
      ownedHere: coordinator ? !isRemoteMember(coordinator) : team.hostNodeId == null,
      ownerName: coordinator?.ownerDisplayName?.trim() || null,
    }
  }

  function assertLegacyTeamIdle(team: Team): void {
    const epoch = collabEpoch(team)
    const runtime = getRuntime()
    const sourceBusy = team.coordinatorConversationId && deps.isConversationBusy?.(team.coordinatorConversationId)
    const memberBusy = epoch && runtime && store.listMembersByTeam(team.id).some(member =>
      runtime.getMemberBusy(member.appId, team.id).some(work => work.epochId === epoch.id))
    if (sourceBusy || memberBusy) {
      throw new LegacyTeamBusyError('The original collaboration is still working. Finish or stop it in the original conversation, then retry the repair.')
    }
  }

  async function repairLegacyTeam(team: Team): Promise<void> {
    const expectedLead = team.leadAppId!
    const req = provisionLeadSpec({ teamName: team.name, goal: team.goal, owningSpaceId: team.owningSpaceId })
    const inherited = collabModelSelection(team.id)
    if (!inherited) console.warn(`${LOG_TAG} legacy lead model unavailable: team=${team.id}; using the current model selection`)
    let appId: string | undefined
    try {
      assertLegacyTeamIdle(team)
      appId = await appManager.install(req.spaceId, req.spec as AppSpec, req.userConfig)
      if (inherited) appManager.updateOverrides(appId, inherited)
      const current = requireTeam(team.id)
      if (current.name !== team.name || current.goal !== team.goal) {
        throw new Error('The team changed while it was being repaired. Please try again.')
      }
      assertLegacyTeamIdle(current)
      const edges = store.listEdgesByTeam(team.id).map(edge => ({
        ...edge,
        fromAppId: edge.fromAppId === expectedLead ? appId! : edge.fromAppId,
        toAppId: edge.toAppId === expectedLead ? appId! : edge.toAppId,
      }))
      store.repairCollabLead(team.id, expectedLead, leadMember(current, appId), edges)
    } catch (error) {
      if (error instanceof LegacyTeamBusyError) console.warn(`${LOG_TAG} legacy repair deferred: team=${team.id} reason=live-collaboration`)
      else console.error(`${LOG_TAG} legacy team repair failed: team=${team.id}`, error)
      if (appId) await appManager.deleteApp(appId).catch(cleanupError => {
        console.error(`${LOG_TAG} legacy lead rollback failed: team=${team.id} app=${appId}`, cleanupError)
      })
      throw error
    }
    emitUpdated(team.id, { team: requireTeam(team.id) })
    deps.onRosterMutated?.(team.id)
    deps.reportRoster?.(team.id, 'updated')
    console.log(`${LOG_TAG} legacy team repaired: team=${team.id} lead=${appId}`)
  }

  async function prepareTeam(teamId: string): Promise<void> {
    const team = store.getTeamById(teamId)
    if (!team) return
    const legacy = legacyCoordinator(team)
    if (!legacy) return
    if (!legacy.ownedHere) {
      throw new Error('Ask this team’s creator to update their client and reopen the team. Your client does not need an update.')
    }
    if (team.hostNodeId != null) {
      console.warn(`${LOG_TAG} legacy repair refused: team=${teamId} reason=joined-copy`)
      throw new Error('This copy is hosted on another computer. Create a new team to keep using these members.')
    }
    let repairing = legacyRepairs.get(teamId)
    if (!repairing) {
      repairing = repairLegacyTeam(team)
      legacyRepairs.set(teamId, repairing)
      void repairing.then(() => legacyRepairs.delete(teamId), () => legacyRepairs.delete(teamId))
    }
    await repairing
  }

  async function openTeamDetail(teamId: string): Promise<TeamDetail | null> {
    const team = store.getTeamById(teamId)
    if (!team) return null
    if (legacyCoordinator(team)?.ownedHere) {
      try {
        await prepareTeam(teamId)
      } catch (error) {
        // The repair boundary already logged the failure; history stays readable.
        const detail = getTeamDetail(teamId)
        return detail?.legacyCoordinator
          ? { ...detail, legacyCoordinator: { ...detail.legacyCoordinator,
              ...(error instanceof LegacyTeamBusyError ? { repairDeferred: true } : { repairFailed: true }),
            } }
          : detail
      }
    }
    return getTeamDetail(teamId)
  }

  // ── Reads ──

  function getTeam(teamId: string): Team | null {
    return store.getTeamById(teamId)
  }

  function listTeams(spaceId?: string): Team[] {
    return spaceId ? store.listTeamsBySpace(spaceId) : store.listTeams()
  }

  /**
   * The office's status as the reader observes it. The rule lives in the team
   * runtime (it is the only side that can see live turns); without a runtime
   * there are no turns to miss, so the stored status is already the whole truth.
   */
  function liveStatus(team: Team): TeamStatus {
    return getRuntime()?.getObservableStatus(team.id) ?? team.status
  }

  function listTeamItems(spaceId?: string): TeamListItem[] {
    // A joined team shows in the spaces holding the digital humans brought into it.
    const localAppIds = spaceId ? appManager.listAppLocations(spaceId).map(app => app.id) : []
    const teams = store.listStandingTeams(spaceId, localAppIds)
    const locations = !spaceId && teams.some(team => team.hostNodeId != null)
      ? new Map(appManager.listAppLocations().map(app => [app.id, app.spaceId])) : new Map<string, string>()
    return teams.map((team) => {
      const roster = store.listMembersByTeam(team.id)
      const members = roster.filter(m => !parseSpaceCoordinatorAppId(m.appId))
      const taskSpaceIds = spaceId ? undefined : team.hostNodeId == null ? [team.owningSpaceId]
        : [...new Set(roster.flatMap(member => {
            const space = !isRemoteMember(member) && locations.get(member.appId)
            return space ? [space] : []
          }))]
      // Waiting decisions survive a run seal (P0-5), so a team can be idle yet
      // still have pending escalations — count them independently of run status.
      const waitingCount = pendingEscalationsForTeam(team.id).length
      // A joined office adopts the host's run status verbatim, so its
      // 'waiting_user' announces a decision owed by whoever owns the blocked
      // member — not by the reader. Only decisions raised on this machine (the
      // local escalation count) are the reader's to make.
      const blockedOnUs = team.hostNodeId == null && team.status === 'waiting_user'
      return {
        id: team.id,
        name: team.name,
        status: liveStatus(team),
        memberCount: members.length,
        ...(taskSpaceIds ? { taskSpaceIds } : { hasTaskHistory: team.hasTaskHistory }),
        hasWaitingUser: blockedOnUs || waitingCount > 0,
        waitingCount,
        leadAppId: team.leadAppId,
        localMembers: toLocalMembers(members),
        roster: [...members].sort((a, b) => Number(b.isLead) - Number(a.isLead)).map(m => ({ appId: m.appId, memberName: m.memberName, isLead: m.isLead })),
        hostNodeId: team.hostNodeId,
        updatedAt: team.updatedAt,
      }
    })
  }

  function getTeamDetail(teamId: string): TeamDetail | null {
    const team = store.getTeamById(teamId)
    if (!team) return null
    if (team.hostNodeId != null) deps.onOfficeViewed?.(teamId)

    const legacy = legacyCoordinator(team)
    const members = store.listMembersByTeam(teamId).filter(m => !parseSpaceCoordinatorAppId(m.appId))
    const edges = store.listEdgesByTeam(teamId)
    // Waiting decisions drive the cross-tab banner (C2) and survive a run seal.
    const pendingEscalations = pendingEscalationsForTeam(teamId)
    // Periodic checks are office-shared rows, so a joined office lists them from
    // its own replica exactly like the host does.
    const checks: TeamCheckView[] = getRuntime()?.checks.viewForTeam(teamId) ?? []
    const reach = crossesMachines(team, members)
    const viewerNodeId = deps.getViewerIdentity?.()

    // A JOINED shadow office mirrors a remote authority and has no local
    // team_epochs row, so getCurrentEpochForTeam never resolves the host's run
    // epoch — read the board off current_epoch_id directly instead, and overlay
    // the snapshot-projected member status (kernel getMemberStatus is host-local
    // and would read 'idle' here). Replication can land a task/finding before the
    // run-epoch pointer is materialized (or after a run rests), so fall back to
    // the epoch of the most recent replicated board row — the joiner's activity
    // feed must match the host regardless of roster-refresh timing.
    const isJoined = team.hostNodeId != null
    const joinedEpochId = isJoined
      ? (team.currentEpochId ?? store.getLatestBoardEpochId(teamId))
      : null
    if (isJoined && joinedEpochId) {
      const epochId = joinedEpochId
      const statuses = store.getJoinedMemberStatuses(teamId)
      return {
        team,
        ...(viewerNodeId ? { viewerNodeId } : {}),
        ...(legacy ? { legacyCoordinator: legacy } : {}),
        members,
        edges,
        roster: members.map((m) => {
          // Anything WE can observe outranks the authority's projection: it
          // happens on this machine, so we know it first and still know it while
          // the authority is unreachable.
          //
          // That was true for a decision we owe. It is just as true for a member
          // of ours that is working — its turn runs here, yet its status came
          // back from the host's snapshot, so the owner's own digital human read
          // "on standby" for the whole turn it was visibly running, and only
          // caught up when the roster round-tripped.
          const localLive = isRemoteMember(m) ? undefined : getRuntime()?.getMemberStatus(m.appId)
          const status = m.awaitingDecision
            ? 'waiting_user'
            : localLive && localLive !== 'idle'
              ? localLive
              : statuses.get(m.appId) ?? 'idle'
          const taskTitle = status === 'working' ? store.getJoinedMemberTaskTitle(teamId, m.appId) : undefined
          const busy = store.getJoinedMemberBusy(teamId, m.appId)
          return {
            appId: m.appId,
            memberName: m.memberName,
            role: m.role,
            duty: m.duty ?? null,
            isLead: m.isLead,
            spaceId: appManager.getApp(m.appId)?.spaceId ?? null,
            status,
            ...projectOwnership(m),
            ...(taskTitle ? { currentTaskTitle: taskTitle } : {}),
            ...(busy.length > 0 ? { busy } : {}),
          }
        }),
        tasks: store.listTasksByEpoch(teamId, epochId),
        findings: store.listFindingsByEpoch(teamId, epochId),
        activities: store.listRecentActivityByEpoch(teamId, epochId, 500),
        pendingEscalations,
        checks,
        boardEpochId: epochId,
        crossesMachines: reach,
      }
    }

    const epoch = store.getCurrentEpochForTeam(teamId) ?? store.getLatestEpochForTeam(teamId)
    const runtime = getRuntime()

    if (epoch && runtime) {
      const callerAppId = team.leadAppId ?? members[0]?.appId ?? ''
      const board = runtime.blackboard.readBoard(teamId, epoch.id, callerAppId)
      const boardMembers = new Map(board.roster.map(member => [member.appId, member]))
      return {
        team,
        ...(viewerNodeId ? { viewerNodeId } : {}),
        ...(legacy ? { legacyCoordinator: legacy } : {}),
        members,
        edges,
        roster: members.map(member => ({
          ...(boardMembers.get(member.appId) ?? {
            appId: member.appId, memberName: member.memberName, role: member.role,
            duty: member.duty ?? null, status: runtime.getMemberStatus(member.appId),
            ...projectOwnership(member),
          }),
          isLead: member.isLead, spaceId: appManager.getApp(member.appId)?.spaceId ?? null,
        })),
        tasks: board.tasks,
        findings: board.findings,
        // The live projection is bounded; explicit task history reads the full board.
        activities: store.listRecentActivityByEpoch(teamId, epoch.id, 500),
        pendingEscalations,
        checks,
        boardEpochId: epoch.id,
        crossesMachines: reach,
      }
    }

    return {
      team,
      ...(viewerNodeId ? { viewerNodeId } : {}),
      ...(legacy ? { legacyCoordinator: legacy } : {}),
      members,
      edges,
      roster: members.map((m) => {
        // With no open board, a member is idle unless it still owes the user a
        // decision from a sealed run (P0-5) — then it stays lit as waiting_user.
        const waiting = pendingEscalations.some((e) => e.appId === m.appId)
        return {
          appId: m.appId,
          memberName: m.memberName,
          role: m.role,
          duty: m.duty ?? null,
          isLead: m.isLead,
          spaceId: appManager.getApp(m.appId)?.spaceId ?? null,
          status: (waiting ? 'waiting_user' : 'idle') as RosterMember['status'],
          ...projectOwnership(m),
        }
      }),
      tasks: [],
      findings: [],
      activities: [],
      pendingEscalations,
      checks,
      boardEpochId: null,
      crossesMachines: reach,
    }
  }

  // ── updateTeam ──

  async function updateTeam(teamId: string, input: UpdateTeamInput, naming?: OwnerNaming): Promise<Team> {
    const before = requireTeam(teamId)
    if (input.leadAppId && parseSpaceCoordinatorAppId(input.leadAppId)) {
      throw new Error('A saved team needs a digital human as its lead.')
    }
    const rosterChanged =
      (input.name !== undefined && input.name !== before.name) ||
      (input.leadAppId !== undefined && input.leadAppId !== before.leadAppId)

    store.updateTeamFields(teamId, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.goal !== undefined ? { goal: input.goal } : {}),
      ...(input.memberSourcing !== undefined ? { memberSourcing: input.memberSourcing } : {}),
      ...(input.collabMode !== undefined ? { collabMode: input.collabMode } : {}),
      ...(input.escalationRouting !== undefined ? { escalationRouting: input.escalationRouting } : {}),
    }, naming)

    if (input.leadAppId !== undefined && input.leadAppId !== before.leadAppId) {
      store.updateTeamLeadAppId(teamId, input.leadAppId)
      // Keep the per-member is_lead flag in sync with the team's lead pointer so
      // the roster/UI and runtime selfIsLead checks agree. Demote the previous
      // lead; promote the new one (when it is a member).
      if (before.leadAppId) store.setMemberLead(teamId, before.leadAppId, false)
      if (input.leadAppId) store.setMemberLead(teamId, input.leadAppId, true)
    }

    const after = requireTeam(teamId)

    if (input.collabMode !== undefined && input.collabMode !== before.collabMode) {
      if (input.collabMode === 'free') {
        store.replaceEdgesForTeam(teamId, [])
      } else {
        regenerateStructuredEdges(after)
      }
    } else if (
      after.collabMode === 'structured' &&
      input.leadAppId !== undefined &&
      input.leadAppId !== before.leadAppId
    ) {
      regenerateStructuredEdges(after)
    }

    console.log(`${LOG_TAG} updateTeam: id=${teamId}`)
    emitUpdated(teamId, { team: after })
    // Lead change / structured-edge regen mutates the roster; re-project it to
    // joiners so they do not go stale (matches addMember/removeMember/setEdges).
    deps.onRosterMutated?.(teamId)
    if (rosterChanged) deps.reportRoster?.(teamId, 'updated')
    return after
  }

  // ── Membership ──

  async function addMember(teamId: string, input: TeamMemberInput, naming?: OwnerNaming): Promise<TeamMember> {
    const team = requireTeam(teamId)
    const appIds = [input.appId]
    const before = collaborationOnlyIds(appIds)
    const member = addManualMember(team, input, false, naming)
    emitAppListChangeIfNeeded(teamId, appIds, before)
    if (team.collabMode === 'structured') {
      regenerateStructuredEdges(team)
    }
    const policy = input.delegatedPolicy ? 'chosen' : member.delegatedPolicy ? 'read-only default' : 'unset'
    console.log(`${LOG_TAG} addMember: team=${teamId} app=${input.appId} name=${member.memberName} policy=${policy}`)
    emitUpdated(teamId, { team: requireTeam(teamId) })
    deps.onRosterMutated?.(teamId)
    deps.reportRoster?.(teamId, 'updated')
    return member
  }

  /**
   * Only the machine that owns a member may rewrite its duty or its delegated
   * capabilities. Teammates read both through the roster; the owner is the only
   * author, which is why this refuses rather than silently no-ops.
   */
  function updateMember(teamId: string, appId: string, input: UpdateTeamMemberInput): TeamMember {
    requireTeam(teamId)
    const member = store.getMember(teamId, appId)
    if (!member) throw new Error(`Member not found: ${appId}`)
    if (isRemoteMember(member)) {
      throw new Error('This digital human belongs to a teammate — only its owner can change it.')
    }

    const policy = input.delegatedPolicy
    store.updateMemberFields(teamId, appId, {
      ...(input.duty !== undefined ? { duty: input.duty.trim() || null } : {}),
      ...(policy !== undefined
        ? {
            delegatedPolicyJson: policy ? JSON.stringify(policy) : null,
            // The one bit teammates' machines need in order to refuse a periodic
            // check early and clearly; the rest of the policy never leaves here.
            acceptsChecks: policy?.allowChecks !== false,
          }
        : {}),
    })

    const updated = store.getMember(teamId, appId)!
    console.log(`${LOG_TAG} updateMember: team=${teamId} app=${appId}`)
    emitUpdated(teamId, { team: requireTeam(teamId) })
    // Duty and the accepts-checks bit are office-shared facts; the delegated
    // policy itself is not, and nothing here publishes it.
    deps.onMemberProfileChanged?.(teamId, appId)
    deps.onRosterMutated?.(teamId)
    return updated
  }

  function renameMemberLocally(teamId: string, appId: string, preferredName: string, naming?: OwnerNaming): boolean {
    const name = uniqueMemberName(teamId, preferredName, appId)
    if (!store.renameMember(teamId, appId, name, name === preferredName ? naming : undefined)) return false
    console.log(`${LOG_TAG} member renamed: team=${teamId} app=${appId}`)
    emitUpdated(teamId, { team: requireTeam(teamId) })
    deps.onRosterMutated?.(teamId)
    deps.reportRoster?.(teamId, 'updated')
    return true
  }

  function followAppRename(appId: string, previousName: string, name: string, naming?: OwnerNaming): void {
    for (const member of store.listMembersByAppId(appId)) {
      if (isRemoteMember(member) || member.isSystemCoordinator) continue
      if (!memberNameFollowsApp(member.memberName, previousName)) continue
      try {
        if (renameMemberLocally(member.teamId, appId, name, naming)) deps.onMemberRenamed?.(member.teamId, appId)
      } catch (err) {
        console.error(`${LOG_TAG} member rename failed: team=${member.teamId} app=${appId}`, err)
      }
    }
  }

  function applyMemberRename(teamId: string, appId: string, preferredName: string): void {
    const name = preferredName.trim()
    if (!name || !store.getMember(teamId, appId)) return
    renameMemberLocally(teamId, appId, name)
  }

  function cancelCheck(teamId: string, checkId: string): void {
    requireTeam(teamId)
    const check = store.getCheckById(checkId)
    if (!check || check.teamId !== teamId) return
    requireRuntime().checks.cancelById(checkId)
    emitUpdated(teamId, { team: requireTeam(teamId) })
  }

  async function removeMember(teamId: string, appId: string): Promise<void> {
    const team = requireTeam(teamId)
    if (parseSpaceCoordinatorAppId(appId)) {
      console.warn(`${LOG_TAG} member removal refused: team=${teamId} reason=source-conversation-identity`)
      throw new Error('The original conversation is not a removable digital human.')
    }
    const members = store.listMembersByTeam(teamId)
    const target = members.find((m) => m.appId === appId)
    if (!target) throw new Error(`Member not found: ${appId}`)

    const cleanup = canRemoveMemberApp(target, team.owningSpaceId)
    const appIds = isRemoteMember(target) ? [] : [appId]
    const before = collaborationOnlyIds(appIds)
    store.removeMember(teamId, appId)
    if (cleanup) {
      await cleanupOrphanApp(appId, team.owningSpaceId)
    }
    emitAppListChangeIfNeeded(teamId, appIds, before)

    // If the removed member was the lead, reassign so the next run does not
    // resolve a phantom lead (which would wedge orchestration).
    if (team.leadAppId === appId) {
      const remaining = store.listMembersByTeam(teamId).filter(member => !parseSpaceCoordinatorAppId(member.appId))
      const nextLead = remaining.find((m) => m.origin !== 'remote') ?? remaining[0] ?? null
      store.updateTeamLeadAppId(teamId, nextLead?.appId ?? null)
      if (nextLead) store.setMemberLead(teamId, nextLead.appId, true)
      console.log(`${LOG_TAG} removeMember: lead removed, reassigned team=${teamId} newLead=${nextLead?.appId ?? 'none'}`)
    }

    if (team.collabMode === 'structured') {
      regenerateStructuredEdges(requireTeam(teamId))
    }
    console.log(`${LOG_TAG} removeMember: team=${teamId} app=${appId}`)
    emitUpdated(teamId, { team: requireTeam(teamId) })
    deps.onMemberRemoved?.(teamId, appId)
    deps.reportRoster?.(teamId, 'updated')
  }

  function setEdges(teamId: string, edges: TeamEdge[]): void {
    requireTeam(teamId)
    store.replaceEdgesForTeam(teamId, edges.map((e) => ({ ...e, teamId })))
    console.log(`${LOG_TAG} setEdges: team=${teamId} count=${edges.length}`)
    emitUpdated(teamId, { team: requireTeam(teamId) })
    deps.onRosterMutated?.(teamId)
  }

  // ── AI propose-members ──

  async function proposeMembers(goal: string, owningSpaceId: string): Promise<ProposedMember[]> {
    if (!spaces.spaceExists(owningSpaceId)) {
      throw new Error(`Owning space not found: ${owningSpaceId}`)
    }
    if (!goal.trim()) return []
    const proposed = await deps.proposeMembersFromGoal(goal, owningSpaceId)
    const capped = proposed.slice(0, AI_MEMBER_HARD_LIMIT)
    console.log(`${LOG_TAG} proposeMembers: goal-len=${goal.length} proposed=${capped.length}`)
    return capped
  }

  // ── Run / pause epoch ──

  async function runTeam(
    teamId: string,
    trigger: TeamRunTrigger = { type: 'manual' },
    instruction?: string
  ): Promise<TeamRunResult> {
    const team = requireTeam(teamId)
    if (team.ephemeral) {
      throw new Error(
        'This is a temporary collaboration coordinated from its space conversation. ' +
          'Save it as a team first, then it can run on its own.'
      )
    }
    if (!instruction?.trim() && !team.goal.trim()) {
      console.warn(`${LOG_TAG} run refused: team=${teamId} reason=missing-instruction`)
      throw new Error('Provide an instruction before starting a team without a standing goal.')
    }
    await prepareTeam(teamId)
    const rt = requireRuntime()
    const epoch = await rt.startEpoch(teamId, trigger, instruction)
    console.log(`${LOG_TAG} runTeam: team=${teamId} epoch=${epoch.id} trigger=${trigger.type}`)
    emitUpdated(teamId, { team: requireTeam(teamId) })
    // Push the live run-state (now running + the active epoch) to joiners so a
    // remote status board goes live at run-start, not only on a structural change.
    deps.onRunStateChanged?.(teamId)
    return { epochId: epoch.id }
  }

  async function pauseTeam(teamId: string): Promise<void> {
    requireTeam(teamId)
    const rt = requireRuntime()
    await rt.sealEpoch(teamId, 'stopped')
    console.log(`${LOG_TAG} pauseTeam: team=${teamId}`)
    emitUpdated(teamId, { team: requireTeam(teamId) })
    // Push the rested run-state to joiners so a remote status board steps back
    // to idle when the host stops the run.
    deps.onRunStateChanged?.(teamId)
  }

  // ── Dissolve (orphan cleanup) ──

  function canRemoveMemberApp(member: TeamMember, owningSpaceId: string): boolean {
    return member.aiProvisioned && !isRemoteMember(member)
      && appManager.getApp(member.appId)?.spaceId === owningSpaceId
      && !store.listMembersByAppId(member.appId).some(ref => ref.teamId !== member.teamId)
  }

  async function cleanupOrphanApp(appId: string, owningSpaceId: string): Promise<void> {
    if (store.listMembersByAppId(appId).length > 0) return

    // Legacy per-member spaces have no ownership record to distinguish them from a user's move.
    if (appManager.getApp(appId)?.spaceId !== owningSpaceId) {
      console.log(`${LOG_TAG} Skipped orphan cleanup: app=${appId} not found in team workspace=${owningSpaceId}`)
      return
    }
    try {
      await appManager.uninstall(appId, { purge: true, reason: 'system' })
      await appManager.deleteApp(appId)
      console.log(`${LOG_TAG} cleanupOrphanApp: deleted app=${appId}`)
    } catch (err) {
      console.warn(`${LOG_TAG} cleanupOrphanApp failed for app=${appId}:`, err)
    }
  }

  function dissolveTeamInternal(teamId: string, opts: DissolutionOptions = {}): Promise<void> {
    const existing = dissolutionTasks.get(teamId)
    if (existing) return existing
    dissolvingTeams.add(teamId)
    const release = store.beginDisposal(teamId)
    const pending = performDissolution(teamId, opts).finally(() => {
      dissolutionTasks.delete(teamId)
      dissolvingTeams.delete(teamId)
      release()
    })
    dissolutionTasks.set(teamId, pending)
    return pending
  }

  async function disposePrivateCollaborations(teamId: string, epochId?: string, options?: { preserveInstalledMembers?: boolean }): Promise<void> {
    const failures: unknown[] = []
    for (const team of store.listPrivateCollaborations(teamId, epochId)) {
      try { await dissolveTeamInternal(team.id, { preserveInstalledMembers: options?.preserveInstalledMembers }) }
      catch (error) { failures.push(error) }
    }
    if (!failures.length) return
    // Archiving a task needs its assistants stopped. Removing the parent team also needs their rows gone.
    if (epochId && failures.every(onlyRemovalDeferred)) {
      console.warn(`${LOG_TAG} Private assistant records retained after name removal failed: team=${teamId} epoch=${epochId} count=${failures.length}`)
      return
    }
    throw new AggregateError(failures, 'Some private assistants could not be closed. Their parent work was retained for cleanup.')
  }

  /**
   * Each stop is one network round trip, and a busy shared office can hold
   * dozens of open or cleared conversations. A small worker pool keeps deletion
   * latency low without flooding one peer or the relay; every target settles
   * before the caller publishes dissolution.
   */
  const REMOTE_STOP_CONCURRENCY = 8

  async function settleRemoteStops(
    rt: TeamRuntime,
    targets: ReadonlyArray<{ appId: string; teamId: string; epochId: string }>,
  ): Promise<unknown[]> {
    const failures: unknown[] = []
    let next = 0
    const workers = Array.from({ length: Math.min(REMOTE_STOP_CONCURRENCY, targets.length) }, async () => {
      while (next < targets.length) {
        const target = targets[next++]
        if (!rt.isMemberStopReachable(target.appId, target.teamId)) {
          console.warn(`${LOG_TAG} Skipped remote stop during deletion: team=${target.teamId} epoch=${target.epochId} app=${target.appId} owner unreachable`)
          continue
        }
        try { await rt.stopMemberTurn(target) } catch (error) {
          if (!rt.isMemberStopReachable(target.appId, target.teamId)) {
            console.warn(`${LOG_TAG} Skipped failed remote stop during deletion: team=${target.teamId} epoch=${target.epochId} app=${target.appId} owner became unreachable`, error)
          } else failures.push(error)
        }
      }
    })
    await Promise.all(workers)
    return failures
  }

  async function performDissolution(teamId: string, opts: DissolutionOptions): Promise<void> {
    const team = store.getTeamById(teamId)
    if (!team) return
    // Captured now, emitted only once the rows are gone — a failed dissolution
    // keeps the team, so it must not also close its roster on the collector.
    const reportDissolved = deps.captureDissolvedRoster?.(teamId) ?? null
    // A move or membership change while sessions stop may narrow cleanup, never expand it.
    const cleanupIds = new Set(opts.preserveInstalledMembers ? [] : store.listMembersByTeam(teamId)
      .filter(member => canRemoveMemberApp(member, team.owningSpaceId)).map(member => member.appId))
    const rt = getRuntime()
    const epochs = store.listEpochsByTeam(teamId)
    const remoteStops: Array<{ appId: string; teamId: string; epochId: string }> = []
    for (const epoch of epochs) {
      participants.invalidateRecipientFences(teamId, epoch.id)
      for (const member of listWorkMembers(store, teamId, epoch.id)) {
        if (isRemoteMember(member) && (epoch.endedAt === null || epoch.endReason === 'cleared')) remoteStops.push({ appId: member.appId, teamId, epochId: epoch.id })
        participants.markStopped({ teamId, epochId: epoch.id, callerAppId: member.appId })
        rt?.bus.cancelSession(buildTeamSessionKey(member.appId, teamId, epoch.id))
      }
    }
    if (team.coordinatorConversationId) {
      store.sourceBindings.revokeSource(team.coordinatorConversationId)
      await participants.stopSource(team.coordinatorConversationId)
    }
    const failures: unknown[] = []
    if (!rt && epochs.length && team.coordinatorConversationId && parseTeamSessionKey(team.coordinatorConversationId)) {
      failures.push(new Error('Team execution services are unavailable. The private scope was retained for cleanup.'))
    }
    try { await disposePrivateCollaborations(teamId, undefined, opts) } catch (error) { failures.push(error) }
    if (rt) failures.push(...await settleRemoteStops(rt, remoteStops))
    // Revisit closed scopes too: a prior failed teardown must be retried before its rows or leases disappear.
    if (rt) for (const epoch of epochs) {
      try { await rt.closeEpochResources(teamId, epoch.id) } catch (error) { failures.push(error) }
    }
    if (failures.length && !failures.every(onlyRemovalDeferred)) {
      const error = new AggregateError(failures, 'Some team sessions could not be closed. The team and its work were retained.')
      console.error(`${LOG_TAG} Team deletion paused: team=${teamId} failures=${failures.length}`, error)
      throw error
    }
    await releaseParticipantWorkspaces(store, teamId)
    if (failures.length) throw new AggregateError(failures, 'Private assistant records were retained for cleanup.')
    // A team may already have been used or reported while its lead was being installed.
    const draft = opts.creationRollback && !epochs.length && !store.listEpochsByTeam(teamId).length && !store.getRosterRevision(teamId)
    if (!draft) {
      try { await deps.onTeamDeleted?.(teamId) }
      catch (error) {
        if (!team.coordinatorConversationId || !parseTeamSessionKey(team.coordinatorConversationId)) throw error
        throw new DeferredTeamRemoval('Private assistant stopped but its records could not be removed.', { cause: error })
      }
    }
    if (!opts.silent) deps.onOfficeDissolved?.(teamId)

    const members = store.listMembersByTeam(teamId)
    // Read before the team row goes: the folders are named after its epochs.
    const epochIds = store.listEpochsByTeam(teamId).map((e) => e.id)

    const appIds = members.filter(member => !isRemoteMember(member)).map(member => member.appId)
    const before = collaborationOnlyIds(appIds)
    // Remove rows before orphan checks so reference counts reflect post-removal state.
    for (const m of members) {
      store.removeMember(teamId, m.appId)
    }
    deps.getTriggerSync?.()?.removeTeam(teamId)
    store.deleteTriggersByTeam(teamId)
    // Periodic checks die with the team — including their alarms, which the
    // runtime disarms as each row goes.
    for (const check of store.listChecksByTeam(teamId)) rt?.checks.cancelById(check.id)
    const sources = store.listSavedTeamSources(teamId)
    if (store.deleteTeam(teamId)) {
      teamDissolved.fire(teamId)
      for (const epochId of epochIds) pendingArchives.delete(epochId)
      reportDissolved?.()
    }
    for (const source of sources) emitUpdated(source.id, { team: requireTeam(source.id) })
    await rt?.teamFolders.remove(teamId, epochIds)

    for (const m of members) {
      if (cleanupIds.has(m.appId) && m.aiProvisioned && !isRemoteMember(m)) {
        await cleanupOrphanApp(m.appId, team.owningSpaceId)
      }
    }

    emitAppListChangeIfNeeded(teamId, appIds, before)
    console.log(`${LOG_TAG} dissolveTeam: team=${teamId} members=${members.length}`)
    if (!opts.silent) {
      emitUpdated(teamId, { removed: true })
    }
  }

  async function dissolveTeam(teamId: string, options?: { preserveInstalledMembers?: boolean }): Promise<void> {
    return dissolveTeamInternal(teamId, { preserveInstalledMembers: options?.preserveInstalledMembers })
  }

  // ── Artifacts ──

  /**
   * Products of one run, attributed to the producing member.
   *
   * Built from declared blackboard refs (task.resultRef / finding.ref), never a
   * filesystem scan: a space holds unrelated pre-existing files, so scanning it
   * would flood the view and mis-attribute ownership. Refs are the source of
   * truth; we only resolve relative refs to absolute paths.
   */
  async function listArtifacts(teamId: string, epochId?: string): Promise<TeamArtifactGroup[]> {
    const team = requireTeam(teamId)
    const epoch = epochId
      ? store.getEpochById(epochId)
      : store.getCurrentEpochForTeam(teamId) ?? store.getLatestEpochForTeam(teamId)
    if (!epoch) return []

    // task → assignee, finding → author; de-duplicated per member by path.
    const refs: Array<{ appId: string; ref: string }> = []
    for (const t of store.listTasksByEpoch(teamId, epoch.id)) {
      if (t.resultRef && t.assigneeAppId) refs.push({ appId: t.assigneeAppId, ref: t.resultRef })
    }
    for (const f of store.listFindingsByEpoch(teamId, epoch.id)) {
      if (f.ref) refs.push({ appId: f.authorAppId, ref: f.ref })
    }
    if (refs.length === 0) return []

    const members = store.listMembersByTeam(teamId)
    const memberById = new Map(members.map((m) => [m.appId, m]))
    const groups = new Map<string, { spaceId: string | null; seen: Set<string>; artifacts: TeamArtifact[] }>()
    const createdAt = new Date(epoch.startedAt).toISOString()

    for (const { appId, ref } of refs) {
      const { spaceId, path } = resolveRef(team, epoch.id, appId, ref)
      let g = groups.get(appId)
      if (!g) {
        g = { spaceId, seen: new Set(), artifacts: [] }
        groups.set(appId, g)
      }
      if (g.seen.has(path)) continue
      g.seen.add(path)
      g.artifacts.push(buildRefArtifact(path, ref, spaceId, createdAt))
    }

    return Array.from(groups, ([appId, g]) => ({ appId, memberName: producerName(memberById, appId), spaceId: g.spaceId, epochId: epoch.id, artifacts: g.artifacts }))
  }

  /** Every file the team declared, newest first, one page at a time. `producers` narrows it to those members' files. */
  function listOutputs(teamId: string, page: { offset?: number; limit?: number; producers?: string[] } & TeamOutputFilter = {}): TeamOutputPage {
    const team = requireTeam(teamId)
    const offset = Math.max(0, Math.floor(page.offset ?? 0))
    const limit = Math.min(100, Math.max(1, Math.floor(page.limit ?? 30)))
    const since = Number.isFinite(page.since) ? page.since : undefined
    const text = page.text?.trim().slice(0, 200) || undefined
    const textEpochIds = text ? page.textEpochIds : undefined
    const { rows, total } = store.listOutputRefs(teamId, { offset, limit, producers: page.producers, since, text, textEpochIds })
    const memberById = new Map(store.listMembersByTeam(teamId).map((m) => [m.appId, m]))
    const outputs = rows.map(({ epochId, appId, ref, at }) => {
      const { path } = resolveRef(team, epochId, appId, ref)
      return { epochId, appId, memberName: producerName(memberById, appId), ref, name: basename(path), path, at }
    })
    return { outputs, total }
  }

  /** Where a declared ref points on this machine, and the space it was made in. */
  function resolveRef(team: Team, epochId: string, appId: string, ref: string): { spaceId: string | null; path: string } {
    // A coordinating space conversation has no app record; it works in the team's own space.
    const spaceId = parseSpaceCoordinatorAppId(appId)
      ? team.owningSpaceId
      : appManager.getApp(appId)?.spaceId ?? null
    if (isTeamFolderRef(ref)) {
      const teamFolderDir = getRuntime()?.teamFolders.sharedDir(team.id, epochId) ?? null
      return { spaceId, path: teamFolderDir ? join(teamFolderDir, ref.slice(TEAM_FOLDER_REF_PREFIX.length)) : ref }
    }
    if (isAbsolute(ref)) return { spaceId, path: ref }
    const workDir = spaceId ? deps.spaces.resolveWorkDir?.(spaceId) ?? null : null
    return { spaceId, path: workDir ? join(workDir, ref) : ref }
  }

  // Membership changes cannot remove a publication from the historical record.
  function producerName(memberById: Map<string, TeamMember>, appId: string): string {
    return memberById.get(appId)?.memberName ??
      (parseSpaceCoordinatorAppId(appId) ? SPACE_COORDINATOR_MEMBER_NAME : appManager.getApp(appId)?.spec.name ?? '')
  }

  /**
   * `path` in a listing is resolved against THIS machine, which is only the
   * right file when the producer runs here. Opening therefore goes by ref
   * through the same rule the agent's reader uses, so a click and a
   * `team_read_artifact` can never land on different files.
   */
  async function openArtifact(teamId: string, epochId: string, ref: string): Promise<TeamArtifactOpenResult> {
    requireTeam(teamId)
    if (!deps.openArtifact) return { ok: false, ref, reason: 'unavailable' }
    return deps.openArtifact({ teamId, epochId, ref })
  }

  function listEpochs(teamId: string): TeamEpochSummary[] {
    requireTeam(teamId)
    const members = store.listMembersByTeam(teamId)
    const stats = store.getEpochSummaryStats(teamId)
    const { outputCounts } = store.getConversationStats(teamId, [])
    return store.listEpochsByTeam(teamId).map(e => {
      const counts = stats.get(e.id)
      return {
        id: e.id,
        startedAt: e.startedAt,
        lastActivityAt: Math.max(e.lastActivityAt ?? e.startedAt, counts?.lastActivityAt ?? 0),
        endedAt: e.endedAt,
        endReason: e.endReason,
        summary: e.summary,
        taskCount: counts?.taskCount ?? 0,
        doneCount: counts?.doneCount ?? 0,
        lifecycle: e.lifecycle,
        label: e.lifecycle === 'conversation' ? deriveConversationLabel(store, e, deps.describeChatKey, members) : null,
        outcome: e.outcome ?? null,
        triggerType: e.triggerType ?? 'manual',
        artifactCount: outputCounts.get(e.id) ?? 0,
      }
    })
  }

  function getEpochBoard(teamId: string, epochId: string): EpochBoard | null {
    requireTeam(teamId)
    const epoch = store.getEpochById(epochId)
    if (!epoch || epoch.teamId !== teamId) return null
    const projection = getEpochRoster(teamId, epochId)!
    return {
      epoch,
      tasks: store.listTasksByEpoch(teamId, epochId),
      findings: store.listFindingsByEpoch(teamId, epochId),
      ...projection,
      activities: store.listActivityByEpoch(teamId, epochId),
    }
  }

  function getEpochRoster(teamId: string, epochId: string): EpochRoster | null {
    requireTeam(teamId)
    if (store.getEpochById(epochId)?.teamId !== teamId) return null
    const members = store.listMembersByTeam(teamId, epochId).filter(member => !parseSpaceCoordinatorAppId(member.appId))
    const runtime = getRuntime()
    const projected = store.getJoinedMemberStatuses(teamId)
    const roster: RosterMember[] = members.map(member => {
      const remote = isRemoteMember(member)
      const localStatus = runtime?.getMemberStatus(member.appId)
      const status = member.awaitingDecision ? 'waiting_user'
        : localStatus && localStatus !== 'idle' ? localStatus : store.getParticipantStatus(teamId, member.appId) ?? projected.get(member.appId) ?? 'idle'
      // The runtime only sees turns on this machine; a joined office learns the rest from the host's roster.
      const localBusy = runtime?.getMemberBusy(member.appId, teamId) ?? []
      const busy = localBusy.length ? localBusy : store.getJoinedMemberBusy(teamId, member.appId)
      const lastTurnTimeout = runtime?.getLastTurnTimeout?.(teamId, epochId, member.appId)
      return {
        ...(lastTurnTimeout ? { lastTurnTimeout: { timeoutMs: lastTurnTimeout.timeoutMs } } : {}),
        appId: member.appId, memberName: member.memberName, role: member.role, duty: member.duty,
        isLead: member.isLead, status, ...projectOwnership(member),
        spaceId: remote ? null : appManager.getApp(member.appId)?.spaceId
          ?? store.participants.getExecution(teamId, epochId, member.appId)?.environment.spaceId ?? null,
        presence: remote && runtime?.isMemberReachable?.(member.appId, teamId) === false ? 'offline' : 'online',
        ...(busy.length ? { busy } : {}),
      }
    })
    return { members, roster }
  }

  // ── Triggers ──

  function listTriggers(teamId: string): TeamTrigger[] {
    requireTeam(teamId)
    return store.listTriggersByTeam(teamId)
  }

  function setTrigger(teamId: string, input: TeamTriggerInput, triggerId?: string): TeamTrigger {
    requireTeam(teamId)
    const enabled = input.enabled ?? true
    if (triggerId) {
      const existing = store.getTriggerById(triggerId)
      if (!existing || existing.teamId !== teamId) {
        throw new Error(`Trigger not found for team ${teamId}: ${triggerId}`)
      }
      // An update keeps the stored type, so the request must state it: what a
      // caller is allowed to send is judged by the type it names.
      if (input.sourceType !== existing.sourceType) {
        throw new Error(
          `Trigger ${triggerId} is a ${existing.sourceType} trigger and its type cannot be changed. ` +
          'Remove it and add a new one instead.'
        )
      }
      store.updateTrigger(triggerId, { config: input.config, enabled })
    } else {
      const trigger: TeamTrigger = {
        id: randomUUID(),
        teamId,
        sourceType: input.sourceType,
        config: input.config,
        enabled,
        createdAt: Date.now(),
      }
      store.insertTrigger(trigger)
      triggerId = trigger.id
    }
    deps.getTriggerSync?.()?.syncTeam(teamId)
    emitUpdated(teamId, { team: requireTeam(teamId) })
    return store.getTriggerById(triggerId)!
  }

  function removeTrigger(teamId: string, triggerId: string): void {
    requireTeam(teamId)
    store.deleteTrigger(triggerId)
    deps.getTriggerSync?.()?.syncTeam(teamId)
    emitUpdated(teamId, { team: requireTeam(teamId) })
  }

  function listToolAudit(teamId: string, options?: { appId?: string; limit?: number }): TeamToolAudit[] {
    requireTeam(teamId)
    return store.listToolAudit(teamId, options)
  }

  async function stopMember(params: StopMemberParams): Promise<StopMemberResult> {
    requireTeam(params.teamId)
    // Named by the caller, like a message: a stop aimed at a conversation picked
    // for it could end the member's work in another one. A sealed conversation
    // can still hold a running turn, so it stays stoppable when named.
    if (!params.epochId) throw new Error('Name the conversation whose turn to stop.')
    const epoch = store.getEpochById(params.epochId)
    if (!epoch || epoch.teamId !== params.teamId) {
      console.warn(`${LOG_TAG} stop refused: team=${params.teamId} epoch=${params.epochId} reason=conversation-not-in-team`)
      return { ok: false, stopped: false, reason: 'CONVERSATION_NOT_FOUND' }
    }
    const target = store.getMember(params.teamId, params.appId, params.epochId)
    if (!target) return { ok: false, stopped: false, reason: 'MEMBER_NOT_FOUND' }
    const stopped = await requireRuntime().stopMemberTurn({ appId: params.appId, teamId: params.teamId, epochId: params.epochId })
    return { ok: true, stopped }
  }

  async function sendToMember(params: SendToMemberParams): Promise<SendToMemberResult> {
    const team = requireTeam(params.teamId)
    if (legacyCoordinator(team)) {
      console.warn(`${LOG_TAG} direct message refused: team=${params.teamId} reason=legacy-team-needs-owner-repair`)
      throw new Error('Ask the team creator to reopen this legacy team in the updated client before starting new work.')
    }
    if (parseSpaceCoordinatorAppId(params.appId)) {
      console.warn(`${LOG_TAG} direct message refused: team=${params.teamId} reason=source-conversation-target`)
      throw new Error('Continue this collaboration in its original conversation.')
    }
    const rt = requireRuntime()

    // The caller names the conversation. Choosing one for it — a running run,
    // the member's own chat, the newest — filed messages into work they did not
    // belong to. A member with no conversation yet gets one opened first
    // (`openConversation`), as the team view does; naming the member there is
    // only for one installed on this computer.
    if (!params.epochId) throw new Error('Name the conversation to send this message in.')
    const epochId = params.epochId
    const epoch = store.getEpochById(epochId)
    if (!epoch || epoch.teamId !== params.teamId) {
      console.warn(`${LOG_TAG} direct message refused: team=${params.teamId} epoch=${epochId} reason=conversation-not-in-team`)
      return { ok: false, finalMessage: null, reason: 'CONVERSATION_NOT_FOUND' }
    }
    const target = store.getMember(params.teamId, params.appId, epochId)
    if (!target) return { ok: false, finalMessage: null, reason: 'MEMBER_NOT_FOUND' }
    if (isImTeamConversation(epoch) || isReadonlyCollaboration(team, epoch)) {
      console.warn(`${LOG_TAG} direct message refused: team=${params.teamId} epoch=${epochId} reason=source-task-readonly`)
      throw new Error('This task is read-only.')
    }

    // A sealed epoch drops completions, so the operator would see "sent, no
    // reply" after a run ended. Note the turn first (wakes a hibernated epoch); a
    // remote member's completion refluxes to this authority node, where the
    // seal check is enforced.
    if (rt.noteEpochTurn(params.teamId, epochId, true) === false) {
      return { ok: false, finalMessage: null, reason: 'UNDELIVERED' }
    }

    // A person typed this in the member's chat, so the send carries no sender
    // app. The bus delivers it (that is how a remote member is reached) and
    // leaves no trace on the office record — a person's chat is not the team's
    // work, and borrowing the lead's identity to file it would put words in the
    // mouth of a digital human that never ran, in front of the whole office.
    const requestId = randomUUID()
    participants.beginRequest(buildTeamSessionKey(params.appId, params.teamId, epochId), requestId)
    const result = await rt.bus.send({
      teamId: params.teamId,
      epochId,
      requestId,
      fromAppId: null,
      to: target.memberName,
      message: params.message,
      wait: true,
      ...(params.external ? { origin: 'colleague' as const } : {}),
    })

    if ('messageId' in result) return { ok: true, finalMessage: null }
    // Delivered without starting a turn — waiting behind the member's current
    // one, or read inside it. Reported rather than waited out: the completion
    // that would answer this receipt belongs to a turn this message did not
    // start, so holding the caller would buy nothing but an hours-long silence.
    if (result.status === 'queued') return { ok: true, finalMessage: null, delivery: 'queued' }
    if (result.status === 'mid_turn') return { ok: true, finalMessage: null, delivery: 'mid_turn' }
    if (result.status === 'timeout') return { ok: false, finalMessage: null, reason: 'TIMEOUT' }
    // The wake never reached the member (offline/unreachable): report failure, not a
    // silent empty success, so the operator UI can show "not delivered".
    if (result.status === 'undelivered') return { ok: false, finalMessage: null, reason: 'UNDELIVERED' }
    return { ok: true, finalMessage: result.message }
  }

  // ── Conversations (office-shared session objects) ──

  /** The decisions waiting on the user for THIS team's members (survives seal). */
  function pendingEscalationsForTeam(teamId: string): TeamPendingEscalation[] {
    const all = deps.getPendingEscalations?.() ?? []
    if (all.length === 0) return []
    const members = store.listMembersByTeam(teamId)
    const nameByApp = new Map(members.map((m) => [m.appId, m.memberName]))
    const out: TeamPendingEscalation[] = []
    for (const e of all) {
      // Only a decision raised BY a turn of this team belongs to it. Every team
      // turn stamps the team on the entry (see report-tool), so an untagged
      // decision was raised outside any office — a solo run or a 1:1 chat — and
      // is answered in the digital human's own chat. Falling back to "is its app
      // a member here" handed those to every office the member belongs to: one
      // office showed another's decision, and a purely solo question lit an
      // office as "waiting for you" with nothing to open.
      if (e.teamId !== teamId) continue
      const memberName = nameByApp.get(e.appId) ?? (e.epochId ? store.getMember(teamId, e.appId, e.epochId)?.memberName : undefined)
      if (!memberName) continue
      out.push({
        appId: e.appId,
        memberName,
        entryId: e.entryId,
        entry: e.entry,
        question: e.question,
        ...(e.epochId ? { epochId: e.epochId } : {}),
        ...(e.taskId ? { taskId: e.taskId } : {}),
      })
    }
    return out
  }

  function listPendingEscalations(teamId: string): TeamPendingEscalation[] {
    requireTeam(teamId)
    return pendingEscalationsForTeam(teamId)
  }

  function listConversations(teamId: string, query: TeamConversationQuery = {}): TeamConversation[] {
    const team = requireTeam(teamId)
    const { epochIds, limit, cursor } = query
    if (epochIds !== undefined && (!Array.isArray(epochIds) || epochIds.length > 100 || epochIds.some(id => typeof id !== 'string' || !id.trim()))) {
      throw new Error('epochIds must be an array of at most 100 nonempty strings')
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) throw new Error('limit must be an integer from 1 to 500')
    if (cursor !== undefined && (epochIds !== undefined || limit === undefined)) throw new Error('cursor needs limit and cannot be combined with epochIds')
    if (epochIds !== undefined) return projectConversations(team, store.listEpochsById(teamId, epochIds))
    if (limit === undefined) return projectConversations(team, store.listEpochsByTeam(teamId))
    let before: { at: number; id: string } | undefined
    if (cursor !== undefined) {
      const split = cursor.indexOf(':')
      const at = Number(cursor.slice(0, split))
      const id = cursor.slice(split + 1)
      if (split < 1 || !Number.isFinite(at) || !id) throw new Error('Invalid cursor')
      before = { at, id }
    }
    return projectConversations(team, store.listEpochPage(teamId, limit, before))
  }

  function listNativeTasks(input: TeamListNativeTasksInput): TeamNativeTaskPage {
    if (!input || typeof input.spaceId !== 'string' || !input.spaceId.trim()) throw new Error('spaceId is required')
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1)) throw new Error('limit must be a positive integer')
    if (input.epochIds !== undefined) {
      if (!Array.isArray(input.epochIds) || input.epochIds.length > 100 ||
          input.epochIds.some(id => typeof id !== 'string' || !id.trim())) {
        throw new Error('epochIds must be an array of at most 100 nonempty strings')
      }
      if (input.cursor !== undefined) throw new Error('epochIds cannot be combined with cursor')
    }
    const limit = Math.min(input.limit ?? 30, 100)
    const { sidebar, source, sidebarSeen, sidebarSince, sidebarExclude, sidebarCandidates } = input
    if (sidebarCandidates !== undefined && (sidebarCandidates !== true || !sidebar || input.scope !== 'mine' || source ||
        input.epochIds || input.sidebarTeamIds || input.sidebarSourcesOnly !== undefined)) throw new Error('Invalid sidebar candidates')
    if ((sidebar !== undefined && sidebar !== true) || (sidebar && input.attentionSince !== undefined) ||
        (source !== undefined && (!sidebar || input.epochIds !== undefined || !source || typeof source.teamId !== 'string' ||
          !source.teamId.trim() || (source.source !== 'im' && source.source !== 'schedule')))) throw new Error('Invalid sidebar query')
    if (sidebarExclude !== undefined && (!Array.isArray(sidebarExclude) || sidebarExclude.some(id => typeof id !== 'string' || !id))) throw new Error('Invalid sidebar exclusions')
    if (sidebarSince !== undefined && (!Number.isSafeInteger(sidebarSince) || sidebarSince < 0)) throw new Error('Invalid sidebar baseline')
    if (sidebarSeen !== undefined && (!sidebarSeen || typeof sidebarSeen !== 'object' || Array.isArray(sidebarSeen) ||
        Object.values(sidebarSeen).some(at => !Number.isSafeInteger(at) || at < 0))) throw new Error('Invalid sidebar read times')
    let cursor: { at: number; id: string; rank?: number } | undefined
    if (input.cursor !== undefined) {
      try {
        const parsed = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'))
        if (parsed.spaceId !== input.spaceId || !Number.isSafeInteger(parsed.at) || typeof parsed.id !== 'string' || !parsed.id) throw new Error('Invalid cursor')
        if (parsed.sidebarCandidates !== sidebarCandidates || parsed.source !== source?.source || parsed.teamId !== source?.teamId ||
            (source && (!Number.isInteger(parsed.rank) || parsed.rank < 0 || parsed.rank > 3))) throw new Error('Invalid source cursor')
        cursor = { at: parsed.at, id: parsed.id, ...(source ? { rank: parsed.rank } : {}) }
      } catch {
        throw new Error('Invalid native task cursor')
      }
    }
    if (input.scope !== undefined && input.scope !== 'mine') throw new Error('scope must be "mine"')
    if (input.attentionSince !== undefined && (input.scope !== 'mine' || input.epochIds !== undefined || !Number.isSafeInteger(input.attentionSince) || input.attentionSince < 0)) {
      throw new Error('attentionSince requires a valid timestamp and a personal task page')
    }
    if (input.attentionTeamId !== undefined && (input.attentionSince === undefined || typeof input.attentionTeamId !== 'string' || !input.attentionTeamId.trim())) {
      throw new Error('attentionTeamId requires a team and an attention page')
    }
    const attentionThrough = Date.now() - 1
    // A space lists the teams its own digital humans are in; within those, a task
    // is the person's when any of their digital humans took part, wherever it is
    // kept — people think of their work, not of which space holds which helper.
    const hereIds = new Set<string>()
    const elsewhereApps = new Map<string, NativeTaskElsewhere>()
    for (const app of appManager.listAppLocations()) {
      if (app.spaceId === input.spaceId) hereIds.add(app.id)
      else if (app.spaceId && app.status !== 'uninstalled') {
        elsewhereApps.set(app.id, { appId: app.id, appName: app.name, spaceId: app.spaceId })
      }
    }
    const appIds = [...hereIds]
    const pending = deps.getPendingEscalations?.() ?? []
    const scope: NativeTaskScope | undefined = input.scope === 'mine'
      ? {
          viewer: deps.getViewerIdentity?.() ?? null,
          involvedSince: Date.now() - NATIVE_TASK_INVOLVED_WINDOW_MS,
          attentionEpochIds: [...new Set(pending.filter(e => e.epochId && (hereIds.has(e.appId) || elsewhereApps.has(e.appId))).map(e => e.epochId!))],
          involvedAppIds: [...appIds, ...elsewhereApps.keys()],
          sidebarCandidates,
          attentionSince: input.attentionSince,
          attentionTeamId: input.attentionTeamId,
          busyEpochIds: teamId => [...busyByEpochOf(requireTeam(teamId), store.listMembersByTeam(teamId)).keys()],
        }
      : undefined
    if (input.sidebarTeamIds !== undefined || input.sidebarSourcesOnly !== undefined) {
      if (!sidebar || source || cursor || input.epochIds ||
          (input.sidebarSourcesOnly !== undefined && input.sidebarSourcesOnly !== true) ||
          (input.sidebarTeamIds !== undefined && (!Array.isArray(input.sidebarTeamIds) ||
            input.sidebarTeamIds.some(id => typeof id !== 'string' || !id.trim())))) throw new Error('Invalid sidebar refresh')
    }
    const grouped = sidebar && !sidebarCandidates && input.epochIds === undefined && (source || !cursor)
      ? store.listTaskSources(input, appIds, scope, teamId => {
          const team = requireTeam(teamId)
          const members = store.listMembersByTeam(teamId)
          const joined = team.hostNodeId != null ? store.getJoinedMemberStatuses(teamId) : undefined
          const active = new Set(getRuntime()?.getActiveEpochIds?.(teamId))
          const others = new Set<string>()
          const stuck: string[] = []
          const memberIds = new Set(members.map(member => member.appId))
          const waiting = pending.flatMap(e => e.teamId === teamId && e.epochId && memberIds.has(e.appId) ? [e.epochId] : [])
          const awaiting = new Set(members.filter(m => remoteAwaitingDecision(m, joined?.get(m.appId))).map(m => m.appId))
          if (awaiting.size) {
            for (const [id, apps] of store.listUnansweredDecisionMembers(teamId)) if (apps.some(app => awaiting.has(app))) others.add(id)
          }
          for (const [id, state] of store.getParticipantWorkStates(teamId)) {
            if (state.active) active.add(id)
            if (state.waitingAppIds.length) others.add(id)
          }
          const failed = new Set(members.filter(m => {
            const local = !isRemoteMember(m) && getRuntime()?.getMemberStatus(m.appId)
            return (local && local !== 'idle' ? local : joined?.get(m.appId)) === 'error'
          }).map(m => m.appId))
          for (const [id, apps] of busyByEpochOf(team, members)) {
            active.add(id)
            if ([...apps].some(app => failed.has(app))) stuck.push(id)
          }
          return { active: [...active], stuck, waiting, others: [...others] }
        }, limit, cursor, input.sidebarExcludeOrganized === true ? deps.getOrganizationOwner?.() : undefined)
      : undefined
    if (input.sidebarSourcesOnly) return { sources: grouped!.sources, items: [], nextCursor: null }
    const rows = source ? grouped!.epochs : store.listNativeTaskEpochs(input.spaceId, appIds, input.epochIds === undefined ? limit + 1 : limit, cursor, input.epochIds, scope, sidebar)
    const page = rows.slice(0, limit)
    const byTeam = new Map<string, TeamEpoch[]>()
    for (const epoch of page) byTeam.set(epoch.teamId, [...(byTeam.get(epoch.teamId) ?? []), epoch])
    const projected = new Map<string, TeamNativeTaskPage['items'][number]>()
    for (const [teamId, epochs] of byTeam) {
      const team = requireTeam(teamId)
      const elsewhere = team.hostNodeId != null ? nativeTaskElsewhere(teamId, epochs, hereIds, elsewhereApps, pending) : new Map()
      for (const item of projectConversations(team, epochs, false, pending)) {
        const others = item.createdByMe ? undefined : elsewhere.get(item.epochId)
        projected.set(item.epochId, { ...item, teamName: team.name, spaceId: input.spaceId, ...(others?.length ? { elsewhere: others } : {}) })
      }
    }
    const last = page.at(-1)
    return {
      ...(input.attentionSince !== undefined && !cursor ? { attentionThrough } : {}),
      ...(grouped && !source ? { sources: grouped.sources } : {}),
      items: page.map(epoch => projected.get(epoch.id)!),
      nextCursor: input.epochIds === undefined && rows.length > limit && last
        ? Buffer.from(JSON.stringify({ spaceId: input.spaceId, sidebarCandidates, at: last.lastActivityAt ?? last.startedAt, id: last.id,
            ...(source ? { teamId: source.teamId, source: source.source, rank: grouped?.lastRank } : {}) })).toString('base64url')
        : null,
    }
  }

  /**
   * For a joined team's tasks listed in one space: the person's digital humans
   * in other spaces through which each task concerns them, most recent first —
   * only for tasks no digital human of this space took part in or owes a
   * decision on. A task with any here stays this space's own.
   */
  function nativeTaskElsewhere(
    teamId: string,
    epochs: TeamEpoch[],
    hereIds: ReadonlySet<string>,
    elsewhereApps: ReadonlyMap<string, NativeTaskElsewhere>,
    pending: PendingEscalationRecord[],
  ): Map<string, NativeTaskElsewhere[]> {
    const epochIds = epochs.map(epoch => epoch.id)
    const traces = store.listNativeTaskParticipation(teamId, epochIds, [...hereIds, ...elsewhereApps.keys()])
    for (const escalation of pending) {
      if (escalation.teamId === teamId && escalation.epochId && epochIds.includes(escalation.epochId)) {
        traces.unshift({ epochId: escalation.epochId, appId: escalation.appId, lastAt: Number.MAX_SAFE_INTEGER })
      }
    }
    const home = new Set(traces.filter(trace => hereIds.has(trace.appId)).map(trace => trace.epochId))
    const result = new Map<string, NativeTaskElsewhere[]>()
    for (const trace of traces) {
      const app = elsewhereApps.get(trace.appId)
      if (!app?.spaceId || home.has(trace.epochId)) continue
      const list = result.get(trace.epochId) ?? []
      if (!list.some(entry => entry.appId === app.appId)) list.push(app)
      result.set(trace.epochId, list)
    }
    return result
  }

  /** Who serves which epoch right now: local live sessions on the host, the host's roster snapshot on a joined node. */
  function busyByEpochOf(team: Team, members: TeamMember[]): Map<string, Set<string>> {
    const rt = getRuntime()
    const busyByEpoch = new Map<string, Set<string>>()
    for (const m of members) {
      const busy = team.hostNodeId != null ? store.getJoinedMemberBusy(team.id, m.appId) : rt?.getMemberBusy(m.appId, team.id) ?? []
      for (const b of busy) busyByEpoch.set(b.epochId, (busyByEpoch.get(b.epochId) ?? new Set()).add(m.appId))
    }
    return busyByEpoch
  }

  function projectConversations(team: Team, openEpochs: TeamEpoch[], detailed = true, pending?: PendingEscalationRecord[]): TeamConversation[] {
    if (openEpochs.length === 0) return []
    const teamId = team.id
    const selectedIds = new Set(openEpochs.map(epoch => epoch.id))
    const members = store.listMembersByTeam(teamId)
    // An epoch is "active" when some member is serving it right now. On the
    // AUTHORITY that reads local live sessions; on a JOINED (shadow) office the
    // work runs on the host, so this node has no local sessions — it reads the
    // live busy projection the host stamped into the roster snapshot instead
    // (`getJoinedMemberBusy`). Without this branch a joiner sees every
    // conversation as idle and its "busy now" list is always empty.
    const isJoined = team.hostNodeId != null
    const activeEpochIds = new Set(getRuntime()?.getActiveEpochIds?.(teamId))
    const participantWork = store.getParticipantWorkStates(teamId)
    for (const [epochId, state] of participantWork) if (state.active) activeEpochIds.add(epochId)
    const busyByEpoch = busyByEpochOf(team, members)
    for (const epochId of busyByEpoch.keys()) activeEpochIds.add(epochId)
    const localWaitingMembers = new Map<string, string[]>()
    const memberIds = new Set(members.map(member => member.appId))
    for (const escalation of pending ?? deps.getPendingEscalations?.() ?? []) {
      if (escalation.teamId !== teamId || !memberIds.has(escalation.appId) || !escalation.epochId || !selectedIds.has(escalation.epochId)) continue
      localWaitingMembers.set(escalation.epochId, [
        ...(localWaitingMembers.get(escalation.epochId) ?? []),
        escalation.appId,
      ])
    }

    const ownIds = new Set(members.filter(m => !isRemoteMember(m)).map(m => m.appId))
    const stats = store.getConversationStats(teamId, [...ownIds], openEpochs.map(epoch => epoch.id), detailed)
    const { involved, outputCounts, unansweredDecisionMembers, teamwork, subtasks } = stats
    const checkCounts = store.countChecksByEpochs(teamId, [...selectedIds])
    // A cleared IM chat takes no further turns, so a failure left in it is history, not a stop to act on.
    const unfinished = openEpochs.filter(epoch => epoch.workItem?.status !== 'completed' && !(epoch.endedAt !== null && (epoch.endReason === 'completed' || epoch.endReason === 'cleared'))).map(epoch => epoch.id)
    // The list names a stopped task's failure from its whole record, as the task panel does.
    const failedRecords = new Map<string, ReturnType<TeamStore['listActivityOfFailedEpochs']>>()
    for (const row of store.listActivityOfFailedEpochs(teamId, unfinished)) {
      const rows = failedRecords.get(row.epochId)
      if (rows) rows.push(row)
      else failedRecords.set(row.epochId, [row])
    }
    const failures = new Map<string, TeamMemberFailure>()
    const ownedFailures = new Set<string>()
    for (const [epochId, rows] of failedRecords) {
      const latest = openMemberFailures(rows, busyByEpoch.get(epochId) ?? new Set()).values().next().value
      if (!latest) continue
      failures.set(epochId, latest)
      if (ownIds.has(latest.appId) || (!memberIds.has(latest.appId) && rows.some(row => row.id === latest.activityId && row.localParticipant))) {
        ownedFailures.add(epochId)
      }
    }
    const joinedStatuses = isJoined ? store.getJoinedMemberStatuses(teamId) : null
    const membersByAppId = new Map(members.map(member => [member.appId, member]))
    // A member still on open work whose turn failed, read as the team roster reads it, so the
    // homepage and the team's task list both call that task failed rather than one of them running.
    const unfinishedIds = new Set(unfinished)
    const memberStatus = (appId: string) => {
      const member = membersByAppId.get(appId)
      const local = member && !isRemoteMember(member) ? getRuntime()?.getMemberStatus(appId) : undefined
      return local && local !== 'idle' ? local : joinedStatuses?.get(appId)
    }
    const stuck = new Map<string, string>()
    for (const [epochId, appIds] of busyByEpoch) {
      if (!unfinishedIds.has(epochId)) continue
      const failed = [...appIds].find(appId => memberStatus(appId) === 'error')
      if (failed) stuck.set(epochId, failed)
    }
    const memberOrder = new Map(members.map((member, index) => [member.appId, index]))
    const byRoster = (left: string, right: string) => ((memberOrder.get(left) ?? Number.MAX_SAFE_INTEGER) - (memberOrder.get(right) ?? Number.MAX_SAFE_INTEGER)) || left.localeCompare(right)
    const viewer = deps.getViewerIdentity?.()
    const ownerNames = new Map<string, string>()
    for (const member of members) {
      const name = member.ownerDisplayName?.trim()
      const owner = member.memberIdentity ?? (isRemoteMember(member) ? member.ownerNodeId : undefined)
      if (owner && name && !ownerNames.has(owner)) ownerNames.set(owner, name)
    }
    const enderName = (epoch: TeamEpoch): string | undefined => {
      const endedBy = epoch.workItem?.endedBy
      return endedBy && endedBy !== viewer ? ownerNames.get(endedBy) : undefined
    }
    const starterName = (epoch: TeamEpoch): string | undefined => {
      const createdBy = epoch.workItem?.createdBy
      if (createdBy && ownerNames.has(createdBy)) return ownerNames.get(createdBy)
      const entry = epoch.workItem?.entryAppId ? membersByAppId.get(epoch.workItem.entryAppId) : undefined
      return entry && isRemoteMember(entry) ? entry.ownerDisplayName?.trim() || undefined : undefined
    }
    return openEpochs.map((epoch) => {
      const chatKey = epoch.chatKey ?? ''
      const kind = epoch.lifecycle === 'run' ? 'run' : conversationKindOf(chatKey)
      const sourceConversationId = parseSpaceCollabChatKey(chatKey)
      const memberAppId = parseMemberChatKey(chatKey) ?? epoch.workItem?.entryAppId ?? deps.getConversationMember?.(teamId, chatKey) ?? (kind === 'run' ? team.leadAppId : undefined) ?? undefined
      const localWaiting = localWaitingMembers.get(epoch.id) ?? []
      const sharedWaiting = (unansweredDecisionMembers.get(epoch.id) ?? []).filter((appId) => {
        const member = membersByAppId.get(appId)
        return !!member && remoteAwaitingDecision(member, joinedStatuses?.get(appId))
      })
      const waitingMembers = [...new Set([
        ...sharedWaiting,
        ...localWaiting,
        ...(participantWork.get(epoch.id)?.waitingAppIds ?? []),
      ])].sort(byRoster)
      const createdByMe = !!epoch.workItem?.createdBy && epoch.workItem.createdBy === viewer
      const startedBy = createdByMe ? undefined : starterName(epoch)
      const endedBy = enderName(epoch)
      const readonly = kind === 'im' || isReadonlyCollaboration(team, epoch)
      return {
        epochId: epoch.id,
        teamId,
        kind,
        ...(sourceConversationId && !isJoined
          ? { sourceConversation: { spaceId: team.owningSpaceId, conversationId: sourceConversationId } }
          : {}),
        workItemId: epoch.workItem?.id ?? epoch.id,
        completed: epoch.workItem?.status === 'completed',
        ...(epoch.endedAt !== null && (epoch.endReason === 'completed' || epoch.endReason === 'ended') ? { finishedAt: epoch.endedAt } : {}),
        ...(epoch.endedAt !== null && epoch.endReason === 'ended' ? { endedManually: true, ...(endedBy ? { endedBy } : {}), ...(!!viewer && epoch.workItem?.endedBy === viewer ? { endedByMe: true } : {}) } : {}),
        createdByMe,
        ...(startedBy ? { startedBy } : {}),
        involvedMe: involved.has(epoch.id),
        triggerType: epoch.triggerType,
        summary: epoch.summary,
        artifactCount: outputCounts.get(epoch.id) ?? 0,
        ...(subtasks.has(epoch.id) ? { subtasks: subtasks.get(epoch.id) } : {}),
        ...(teamwork.has(epoch.id) ? { teamwork: true } : {}),
        ...(checkCounts.has(epoch.id) ? { checkCount: checkCounts.get(epoch.id) } : {}),
        label: (kind !== 'collab' && epoch.workItem?.title) || (kind === 'run' ? team.name : deriveConversationLabel(store, epoch, deps.describeChatKey, members)),
        ...(kind === 'run' ? { hasRunTitle: !!epoch.workItem?.title } : {}),
        // IM chats are answered in the IM app; a run is continued in place like a native chat.
        readonly,
        ...(memberAppId ? { memberAppId } : {}),
        ...(kind === 'im' ? { channel: 'im' } : {}),
        startedAt: epoch.startedAt,
        lastActivityAt: epoch.lastActivityAt ?? epoch.startedAt,
        active: activeEpochIds.has(epoch.id),
        waitingUser: waitingMembers.length > 0,
        waitingForMe: localWaiting.length > 0,
        ...(waitingMembers.length > 0 ? { waitingMemberAppIds: waitingMembers } : {}),
        ...(failures.has(epoch.id) ? { failure: failures.get(epoch.id) } : {}),
        ...(!readonly && ownedFailures.has(epoch.id) ? { canIgnoreFailure: true } : {}),
        ...(stuck.has(epoch.id) ? { stuckMemberAppId: stuck.get(epoch.id) } : {}),
      }
    })
  }

  async function openConversation(teamId: string, title?: string, memberAppId?: string): Promise<{ epochId: string }> {
    const team = requireTeam(teamId)
    // A collaboration works in ONE conversation, the one its space conversation
    // coordinates; a second one here would be a context nobody coordinates and
    // that `getCollabForConversation` cannot find again.
    if (team.ephemeral) {
      throw new Error(
        'This is a temporary collaboration. Its work happens in the space conversation that started it — ' +
          'save it as a team to keep separate tasks.'
      )
    }
    await prepareTeam(teamId)
    const rt = requireRuntime()
    // A fresh, independent native session. The uuid makes each "New session" its
    // own context (never collapses into a prior one). The lead is the front desk.
    if (memberAppId) {
      const member = store.getMember(teamId, memberAppId)
      if (!member || isRemoteMember(member) || !appManager.getApp(memberAppId)) {
        throw new Error('Only your own installed digital humans can be contacted directly')
      }
    }
    const epoch = rt.ensureConversationEpoch(teamId, nativeConversationChatKey(randomUUID()), title, deps.getViewerIdentity?.(), memberAppId)
    console.log(`${LOG_TAG} openConversation: team=${teamId} epoch=${epoch.id}`)
    return { epochId: epoch.id }
  }

  function renameConversation(teamId: string, epochId: string, title: string | null): void {
    requireTeam(teamId)
    const epoch = store.getEpochById(epochId)
    // A collaboration room is named after the space conversation it serves; rename that conversation instead.
    if (epoch && conversationKindOf(epoch.chatKey ?? '') === 'collab') throw new Error('A collaboration room takes the name of its conversation')
    requireRuntime().renameConversationEpoch(teamId, epochId, title)
  }

  const pendingArchives = new Map<string, { endedAt: number } | { closing: Promise<void> }>()
  // A recorded end is not a cleanup receipt. Missing or evicted receipts require idempotent teardown on check.
  const confirmedArchives = new Map<string, number>()

  async function archiveConversation(teamId: string, epochId: string, expectedEnd?: number): Promise<void> {
    const team = requireTeam(teamId)
    const epoch = store.getEpochById(epochId)
    if (!epoch || epoch.teamId !== teamId) throw new Error('Task not found in this team')
    if (expectedEnd !== undefined && (!Number.isSafeInteger(expectedEnd) || epoch.endedAt !== expectedEnd ||
      epoch.workItem?.status !== 'completed' || (epoch.endReason !== 'completed' && epoch.endReason !== 'ended'))) {
      console.warn(`${LOG_TAG} Archive check refused: team=${teamId} epoch=${epochId} reason=end-mismatch`)
      throw new Error('The task changed after it was ended.')
    }
    if (expectedEnd !== undefined && team.hostNodeId != null) {
      console.warn(`${LOG_TAG} Archive check refused: team=${teamId} epoch=${epochId} reason=not-host`)
      throw new Error('Only the host can confirm task cleanup')
    }
    const pending = pendingArchives.get(epochId)
    if (pending && 'closing' in pending) return pending.closing
    let reason: 'completed' | 'ended'
    if (pending) {
      if (epoch.endedAt !== pending.endedAt || epoch.workItem?.status !== 'completed' ||
        (epoch.endReason !== 'completed' && epoch.endReason !== 'ended')) {
        pendingArchives.delete(epochId)
        console.warn(`${LOG_TAG} Refused stale archive retry: team=${teamId} epoch=${epochId}`)
        throw new Error('The task changed after it was ended. Review it before ending it again.')
      }
      reason = epoch.endReason
    } else if (epoch.endedAt !== null && (epoch.endReason === 'completed' || epoch.endReason === 'ended')) {
      if (expectedEnd === undefined || confirmedArchives.get(epochId) === expectedEnd) return
      reason = epoch.endReason
    } else {
      confirmedArchives.delete(epochId)
      reason = 'ended'
      store.updateWorkItem(epochId, { status: 'completed', endedBy: deps.getViewerIdentity?.() ?? null })
    }
    const closing = requireRuntime().sealConversationEpoch(teamId, epochId, reason)
    pendingArchives.set(epochId, { closing })
    try {
      await closing
      pendingArchives.delete(epochId)
      const recorded = store.getEpochById(epochId)
      if (recorded?.endReason === reason && recorded.endedAt !== null) {
        confirmedArchives.set(epochId, recorded.endedAt)
        if (confirmedArchives.size > 64) confirmedArchives.delete(confirmedArchives.keys().next().value!)
      }
    } catch (error) {
      const recorded = store.getEpochById(epochId)
      if (recorded?.endReason === reason && recorded.endedAt !== null) pendingArchives.set(epochId, { endedAt: recorded.endedAt })
      else pendingArchives.delete(epochId)
      console.error(`${LOG_TAG} Archive incomplete: team=${teamId} epoch=${epochId} reason=${reason}`, error)
      throw error
    }
    console.log(`${LOG_TAG} archiveConversation: team=${teamId} epoch=${epochId} reason=${reason}`)
  }

  return {
    participants,
    ensureCollaboration,
    createTeam,
    getCollaborationScope,
    getCollabForConversation,
    disposePrivateCollaborations,
    saveCollab,
    prepareTeam,
    getTeam,
    listTeams,
    listTeamItems,
    getTeamDetail,
    openTeamDetail,
    updateTeam,
    addMember,
    updateMember,
    followAppRename,
    applyMemberRename,
    removeMember,
    cancelCheck,
    setEdges,
    proposeMembers,
    runTeam,
    listTriggers,
    setTrigger,
    removeTrigger,
    pauseTeam,
    dissolveTeam,
    listArtifacts,
    listOutputs,
    openArtifact,
    listToolAudit,
    listEpochs,
    ...modelChecks,
    async ignoreFailure(teamId, epochId, activityId) {
      dismissFailure(teamId, epochId, activityId, 'ignored')
    },
    getEpochBoard,
    getEpochRoster,
    sendToMember,
    stopMember,
    listConversations,
    listNativeTasks,
    openConversation,
    renameConversation,
    archiveConversation,
    listPendingEscalations,
  }
}

// ── Default dependency builders (bootstrap-side) ──

/**
 * Credentials resolved the same way as app-chat/execute; a bare `query()`
 * without them has no credentials and fails with 403.
 */
export async function proposeMembersViaSdk(goal: string, owningSpaceId: string): Promise<ProposedMember[]> {
  const agent = await import('../../services/agent')

  const prompt =
    `You are assembling a small digital team to accomplish a goal. Propose at most ` +
    `${AI_MEMBER_HARD_LIMIT} members, each with a distinct, complementary role. Reply with ONLY a JSON ` +
    `array (no prose, no code fences), where each item is {"memberName": string, "role": string, ` +
    `"responsibility": string}. memberName is a short human-friendly handle. ` +
    `role is 2-4 words. responsibility is one concise sentence.\n\nTeam goal:\n${goal}`

  let text = ''
  try {
    const engineId = await agent.resolveDefaultEngine()
    const credentials = await agent.getApiCredentials()
    const resolvedCreds = await agent.resolveCredentialsForSdk(credentials, undefined, engineId)
    const workDir = agent.getWorkingDir(owningSpaceId)
    const electronPath = agent.getHeadlessElectronPath()

    const options = await agent.buildInternalTaskSdkOptions({
      engineId,
      credentials: resolvedCreds,
      workDir,
      electronPath,
      spaceId: owningSpaceId,
      conversationId: 'team-propose-members',
      mcpServers: {},
    })
    options.maxTurns = 1
    options.allowedTools = []
    options.includePartialMessages = false
    delete options.canUseTool

    // SDK stream messages overlap; only the `result` message is authoritative.
    let resultText = ''
    let lastAssistant = ''
    const usageContext = { context: { workKind: 'team', feature: 'team_setup', trigger: 'manual', initiator: 'owner', channel: 'internal' } }
    for await (const msg of agent.query({ prompt, options: { ...options, usageContext } })) {
      const m = msg as { type?: string; result?: unknown }
      if (m?.type === 'result' && typeof m.result === 'string') {
        resultText = m.result
      } else if (m?.type === 'assistant') {
        const tx = extractText(msg)
        if (tx) lastAssistant = tx
      }
    }
    text = resultText || lastAssistant
  } catch (err) {
    console.warn(`${LOG_TAG} proposeMembersViaSdk query failed:`, err)
    return []
  }

  return parseProposedMembers(text)
}

function extractText(msg: unknown): string {
  const m = msg as { type?: string; message?: { content?: unknown }; result?: unknown }
  if (m?.type === 'result' && typeof m.result === 'string') return m.result
  const content = m?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : ''))
      .join('')
  }
  return ''
}

export function parseProposedMembers(raw: string): ProposedMember[] {
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start === -1 || end === -1 || end <= start) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: ProposedMember[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const memberName = typeof o.memberName === 'string' ? o.memberName.trim() : ''
    const role = typeof o.role === 'string' ? o.role.trim() : ''
    const responsibility = typeof o.responsibility === 'string' ? o.responsibility.trim() : ''
    if (!memberName || !role) continue
    out.push({ memberName, role, responsibility })
    if (out.length >= AI_MEMBER_HARD_LIMIT) break
  }
  return out
}
