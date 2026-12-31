/**
 * Team runtime public API + module-level accessor.
 * Session deps use dynamic import by default to keep the static graph acyclic
 * (app-chat imports the accessor from here).
 */

import { randomUUID } from 'crypto'
import { createMessageBus, isPersonsOwnDelivery } from './message-bus'
import { createBlackboard } from './blackboard'
import { createOrchestration } from './orchestration'
import { createCoordinatorDelivery } from './space-coordinator'
import type { DeliverToSpaceConversation } from './space-coordinator'
import { createTeamChecks } from './checks'
import { createBoardDigest } from './board-digest'
import { createBoardArchive } from './board-archive'
import { createTurnReport } from './turn-report'
import { createTaskEndNotice, type TaskEndNotice, type TaskEndNoticeSink } from './task-end-notice'
import { createTeamFolders } from './team-folder'
import { createWorkMembership, createWorkReachability } from './membership'
import type { TeamFolders } from './team-folder'
import type { NoteTurnEndedInput } from './turn-report'
import type { TeamChecks, TeamChecksDeps } from './checks'
import type { BoardDigest } from './board-digest'
import type { BoardArchive } from './board-archive'
import type { Orchestration, OrchestrationDeps, OrchestrationSessionDeps } from './orchestration'
import type { MessageBus, TurnCompletion, CircuitLimits, TeamDeliveryHooks } from './message-bus'
import type { Blackboard, BlackboardDeps, BlackboardWriteRecord } from './blackboard'
import type { TeamPromptContext } from './team-prompt'
import type { ReadTeamArtifact } from './artifact-read'
import type { ReadTeamMemberRecord } from './member-record'
import { getTeamService, reportingTeamName, listWorkMembers, type TeamStore } from '../../team'
import { trackDigitalHumanCommunication } from '../../../services/analytics/team-events'
import { teamNameFields } from '../../../services/analytics/reporting-names'
import type { TranscriptProvenance } from '../../../../shared/types/transcript'
import { Emitter, type Event } from '../../../platform/event'
import type {
  TeamEpoch,
  EpochEndReason,
  TeamRunTrigger,
  TeamMemberRuntimeStatus,
  TeamStatus,
  RosterBusyEntry,
  TeamCheck,
  TeamDelegatedPolicy,
  TeamRequestOrigin,
  TeamStopController,
  TeamToolAudit,
  TeamTriggerContext,
} from '../../../../shared/apps/team-types'
import { buildTeamSessionKey, isRemoteMember, memberDisplayName, TEAM_DEFAULT_TURN_TIMEOUT_MS } from '../../../../shared/apps/team-types'
import { EXECUTION_RECOVERY_PREFIX, isFailureIgnoredRecord } from '../../../../shared/apps/team-failures'
import type { SchedulerService } from '../../../platform/scheduler'
import { parseTeamSessionKey, parseTeamChatKey } from '../../../../shared/apps/im-keys'
import type { ImSessionContext } from '../im-channels/im-prompt'
import { resolveImFileSend } from '../im-channels/file-send-resolve'
import type { FileSendFn } from '../im-channels/file-send-mcp'
import type { ImChannelInstance } from '../../../../shared/types/im-channel'
import { beginAppChatTurnStart, isAppChatConversationGenerating, getAppChatTurnIdentity, injectIntoAppChatBatch, keepStoppedInputs } from '../app-chat-live-turn'
import { withTurnEndingNote, type AppChatTurnEnding } from '../turn-ending'
import { messageSegments } from '../app-input-profile'
import { getAppManager } from '../../manager'
import { getSpaceDir } from '../../../services/space.service'
import { onAgentEvent, evictIdleSession } from '../../../services/agent'

const LOG_TAG = '[TeamRuntime]'

/**
 * Everything that makes a turn an IM-fronted turn: how to frame it, what it may
 * do in that chat, and where its reply goes.
 */
interface ImRoute {
  instance: Pick<ImChannelInstance, 'pushToChat'>
  chatId: string
  chatType: 'direct' | 'group'
  imSession: ImSessionContext
  /** Undefined for a text-only channel — the same answer dispatch-inbound gets. */
  imFileSend: FileSendFn | undefined
}

/**
 * Push to the chat a front desk answers. Nobody waits on a woken turn, so a
 * push the chat does not take is only logged.
 */
function pushToFrontDesk(route: ImRoute, text: string, what: string): boolean {
  try {
    if (!route.instance.pushToChat(route.chatId, text, route.chatType)) {
      console.warn(`${LOG_TAG} The ${what} was not taken by the IM chat: ${route.chatId}`)
      return false
    }
    return true
  } catch (err) {
    console.error(`${LOG_TAG} failed to push the ${what} to the IM chat:`, err)
    return false
  }
}

/**
 * If `conversationId` is the session of the member that FRONTS a team-backed IM
 * chat, resolve how to frame + push that turn's reply to that chat. Returns null
 * for every other member's turns, non-conversation epochs, or when the IM
 * instance is gone — those turns stay internal (no IM side effects).
 *
 * The front desk is whoever the IM instance binds, so the instance config is the
 * authority here — not the team's lead. Reading it also keeps a woken reply from
 * escaping to a chat whose binding has since been re-pointed elsewhere.
 *
 * The route resolves the chat's file-send capability for the same reason it
 * resolves the framing: this turn shares a session with the inbound turns of
 * that chat, and a session is rebuilt whenever its tool set changes. Resolving
 * one and not the other made every woken turn rebuild its session mid-start,
 * which killed the turn instead of merely disabling a tool.
 *
 * @param spaceDir - The member's working directory, bounding what may be sent.
 */
async function resolveImRoute(
  store: TeamStore,
  appId: string,
  conversationId: string,
  spaceDir: string
): Promise<ImRoute | null> {
  const parsed = parseTeamSessionKey(conversationId)
  if (!parsed) return null
  const epoch = store.getEpochById(parsed.epochId)
  if (!epoch || epoch.lifecycle !== 'conversation' || !epoch.chatKey) return null
  const target = parseTeamChatKey(epoch.chatKey)
  if (!target) return null

  const { getActiveImChannelManager } = await import('../im-channels')
  const channels = getActiveImChannelManager()
  const cfg = channels?.getInstanceConfig(target.instanceId)
  if (!cfg || cfg.teamId !== parsed.teamId || cfg.appId !== appId) return null
  const instance = channels?.getInstance(target.instanceId)
  if (!instance) return null

  // Display name for the bridge framing: prefer the registered IM session name.
  let displayName = target.chatId
  let senderIdentity: ImSessionContext['senderIdentity']
  try {
    const { getImSessionRegistry } = await import('../im-session-registry')
    const sess = getImSessionRegistry()?.findSession(appId, instance.providerType, target.chatId)
    displayName = sess?.customName || sess?.resolvedName || sess?.displayName || target.chatId
    if (target.chatType === 'direct' && sess?.contactId) {
      senderIdentity = { id: sess.contactId, name: sess.resolvedName ?? sess.lastSender ?? sess.contactId }
    }
  } catch {
    console.warn(`[TeamRuntime] IM route identity unavailable: conversation=${conversationId}, stage=registry-context, fallback=chat-id`)
  }

  return {
    instance,
    chatId: target.chatId,
    chatType: target.chatType,
    imSession: {
      channel: instance.providerType,
      chatType: target.chatType,
      displayName,
      sessionId: `${target.instanceId}:${target.chatId}`,
      senderIdentity,
    },
    imFileSend: resolveImFileSend({
      instanceId: target.instanceId,
      chatId: target.chatId,
      chatType: target.chatType,
      spaceDir,
    }),
  }
}

export interface TeamRuntime {
  /** Release work observers and pending notices before the team store closes. */
  dispose?(): void
  /** Includes queued deliveries, pending reports and member-private descendants. */
  hasPendingWork(teamId: string, epochId: string): boolean
  onWorkChanged: Event<{ teamId: string; epochId: string }>
  getPendingRecordedInputIds(conversationId: string): readonly string[]
  bus: MessageBus
  blackboard: Blackboard
  /** Periodic checks: set/stop/inspect the standing instructions in this office. */
  checks: TeamChecks
  /** What a member missed, rendered into its turn input and its board reads. */
  digest: BoardDigest
  /** The full record behind a bounded board read, exported when one is truncated. */
  archive: BoardArchive
  discardReports(epochId: string): void
  isMemberReachable(appId: string, teamId: string): boolean
  /** Whether a stop request can be sent to the member's owner right now. */
  isMemberStopReachable(appId: string, teamId: string): boolean
  /**
   * What a TEAMMATE may make this member do, as its owner set it. Null =
   * unrestricted. Read by the chat entry point when a turn was started by
   * someone other than the owner; never shown to teammates.
   */
  getDelegatedPolicy(teamId: string, appId: string, epochId?: string): TeamDelegatedPolicy | null
  /**
   * File one tool call a member made while somebody else was driving it. Stays
   * on this machine — it describes this computer, not the office.
   */
  recordToolAudit(entry: TeamToolAudit): void
  /** Where each piece of work keeps its in-between files on this machine (see `team-folder.ts`). */
  teamFolders: TeamFolders
  /** Location-transparent read of a published team artifact (see {@link ReadTeamArtifact}). */
  readArtifact?: ReadTeamArtifact
  /** Location-transparent read of a member's record for the lead (see {@link ReadTeamMemberRecord}). */
  readMemberRecord?: ReadTeamMemberRecord
  /**
   * A member's live runtime status (idle/working/waiting_user/error) on this node,
   * derived from its active team sessions. Read-only projection consumed by the
   * federation roster egress so a joiner animates the working pulse in step with
   * the host; never mutates orchestration state.
   */
  getMemberStatus(appId: string): TeamMemberRuntimeStatus
  /** In-memory: a member of this machine is serving a team turn (person-level status). */
  isMemberWorking(appId: string): boolean
  /**
   * The office's status as a viewer observes it, which is NOT the same as the
   * stored run status: the stored one only tracks the office's own orchestrated
   * run, so a member working outside one (its own schedule, a 1:1 chat, an IM
   * turn) leaves the office reading idle. Every surface that shows an office's
   * status reads it from here, so none of them can disagree.
   */
  getObservableStatus(teamId: string): TeamStatus
  /** Live busy assignments (open run/conversations being served) with human labels. */
  getMemberBusy(appId: string, teamId: string): RosterBusyEntry[]
  getLastTurnTimeout(teamId: string, epochId: string, appId: string): { correlationId: string; timeoutMs: number } | undefined
  getActiveEpochIds(teamId: string): ReadonlySet<string>
  /**
   * Announce that a member's live status may have moved, for a turn the team
   * orchestration did not run itself (a 1:1 chat, an IM-backed turn). Status is
   * derived from the session ledger, so a missed announcement latches 'working'
   * until the next re-baseline — which only a HOSTED office gets. Read-through:
   * announce AFTER the ledger write, never before.
   */
  noteMemberStatusChanged(teamId: string, appId?: string): void
  /**
   * A member's team-channel turn began on this machine. Opens the window its
   * acts are counted in, so the turn-end report can tell "filed nothing" apart
   * from "was not watched" (see `turn-report.ts`). Only a clean engine result
   * may call the returned function to retire a failure seen before dispatch.
   */
  noteMemberTurnStarted(params: { appId: string; teamId: string; epochId: string; correlationId?: string }): (() => void) | undefined
  /**
   * Stop the turn a member is running, wherever that member runs. Resolves with
   * whether one was actually running; rejects only when the member's machine
   * could not be reached at all.
   */
  stopMemberTurn(params: { appId: string; teamId: string; epochId: string; controller?: TeamStopController; expectedRequestId?: string }): Promise<boolean>
  /**
   * A person stopped this member session: what teammates sent waits for its next
   * turn instead of starting one. Returns the person's own messages that were
   * still waiting, now void, for the caller to keep in the record.
   */
  holdSessionAfterStop(sessionKey: string): Array<{ text: string; teamOrigin: Pick<TeamTriggerContext, 'kind' | 'correlationId'> }>
  /**
   * …and ended, however it ended — normally, on an error, or killed by hand.
   * This is what tells the lead a teammate stopped when the teammate itself did
   * not say so; without it the run goes quiet and nothing looks. Called from the
   * one point every team turn converges on, so it covers the paths the team
   * orchestration never sees (a person's chat, a relayed turn, an IM-backed one).
   */
  noteMemberTurnEnded(params: NoteTurnEndedInput, options?: { report?: boolean }): void
  /**
   * Re-derive whether a member owned by this machine still owes its own person
   * an answer, and share the result with the office. Only the owner can see the
   * question, and only some turn paths route an escalation — so the fact is
   * recomputed from the persisted record wherever a turn ends (and at startup)
   * rather than written where the escalation happened to be raised. Idempotent:
   * an unchanged answer writes, publishes and announces nothing.
   */
  reconcileAwaitingDecision(appId: string): void
  /**
   * The run epoch this machine is executing for the team right now, or null.
   * The question every trigger guard is really asking — asked of live state,
   * never of the persisted `currentEpochId`, which outlives the process that
   * set it and would otherwise refuse every future run.
   */
  activeRunEpochId(teamId: string): string | null
  /**
   * Seal the runs a previous session left open. Called once at bootstrap,
   * before triggers are rehydrated. Returns how many were sealed.
   */
  recoverInterruptedRuns(): Promise<number>
  /** `instruction` is this run's concrete brief, appended to the lead's start wake. */
  startEpoch(teamId: string, trigger?: TeamRunTrigger, instruction?: string): Promise<TeamEpoch>
  /** Get/create a per-chat long-lived 'conversation' epoch (message-driven entries, e.g. IM). */
  ensureConversationEpoch(teamId: string, chatKey: string, title?: string, createdBy?: string, entryAppId?: string): TeamEpoch
  /** Rename a conversation epoch (captured + replicated office-wide). */
  renameConversationEpoch(teamId: string, epochId: string, title: string | null): void
  /** Return the newly saved title, if the person's message named this native conversation. */
  maybeAutoNameConversation(teamId: string, epochId: string, fromHuman: boolean, message: string): string | undefined
  /** A turn is entering this epoch: stamp its activity, and wake it if hibernated. */
  noteEpochTurn(teamId: string, epochId: string, fromHuman?: boolean, options?: { ambient?: boolean }): boolean
  /** Record an accepted addition without waking or reopening the task. */
  noteLiveHumanInput(teamId: string, epochId: string): void
  /** Release a deleting scope's local resources without changing its business history; caller closes descendants first. */
  closeEpochResources(teamId: string, epochId: string): Promise<void>
  /** Tear down a replicated closed task locally without publishing another epoch. */
  applyClosedTask(teamId: string, epochId: string): Promise<void>
  sealEpoch(teamId: string, endReason: EpochEndReason, summary?: string | null): Promise<void>
  /** Seal a single conversation epoch (e.g. an IM chat cleared by the user). */
  sealConversationEpoch(teamId: string, epochId: string, endReason?: EpochEndReason, summary?: string | null): Promise<void>
  captureReport(correlationId: string, outcome: TurnCompletion): void
  /** The team layers of a member's system prompt — stable per (team, member, epoch). */
  buildPromptContext(teamId: string, selfAppId: string, epochId: string): TeamPromptContext | null
  /**
   * What this team is called. Separate from `buildPromptContext` because a name
   * is not membership: that one answers null for an app that is not on the
   * roster, which would leave a member removed mid-turn unable to say which
   * team it is working in.
   */
  getTeamName(teamId: string): string | null
  /** `appId` adds that member's name in the team, for a notification to say who is asking. */
  describeTaskSource(teamId: string, epochId: string, appId?: string): { teamName: string; label?: string; memberName?: string } | null
  /**
   * Resume a team turn after the user answered a member's escalation. Returns
   * false when the team/epoch is gone (caller must NOT fall back to a solo run).
   */
  resumeFromEscalation(params: {
    continuationId?: string
    onDeferred?: () => void
    onStarted?: () => void
    onSettled?: (error?: string) => void
    teamId: string
    epochId: string
    appId: string
    taskId?: string
    response: string
    /** Several may be open at once; without it an answer binds to the wrong one. */
    question?: string
    /** The request the asking turn served, persisted with the question. */
    origin?: TeamRequestOrigin
    /** A question persisted before origins had kinds (see `legacyExternalOrigin`). */
    external?: boolean
  }): Promise<boolean>
}

export interface CreateTeamRuntimeDeps {
  localInputAuthor?: OrchestrationDeps['localInputAuthor']
  store: TeamStore
  session?: OrchestrationSessionDeps
  circuitOverrides?: Partial<CircuitLimits>
  syncWaitTimeoutMs?: number
  turnTimeoutMs?: number
  /** Cap on team member turns running at once on this machine. Passed through to orchestration. */
  maxConcurrentTurns?: number
  /**
   * Replication capture: fired after each authoritative local blackboard write
   * so the federation layer can sequence and replicate it to hot-standbys.
   * Notification-only; absent → no replication.
   */
  onBlackboardWrite?: (record: BlackboardWriteRecord) => void
  onTaskChanged?: BlackboardDeps['onTaskChanged']
  /**
   * Location-aware blackboard decorator: wraps the kernel blackboard so writes
   * for a JOINED (shadow) office are routed to the authority as `blackboard-write`
   * frames instead of being authored locally (single-writer). Absent → the kernel
   * blackboard is used directly (the authority's own writes).
   */
  wrapBlackboard?: (base: Blackboard) => Blackboard
  /**
   * Observer fired after a run epoch is sealed (manual / quiescence auto-seal /
   * breach). Bootstrap wires it to the federation roster egress so a joiner's
   * run-state rests promptly even when the seal does not go through the
   * service-level pauseTeam. Additive only — does not change seal semantics.
   */
  onRunStateChanged?: (teamId: string) => void
  /**
   * Status overlay consulted when the local session ledger reports a member
   * idle. Bootstrap wires it to the federation manager's remote-busy view, so a
   * member whose turn is in flight on a REMOTE owner still pulses 'working' on
   * boards and roster projections. Absent → local sessions are the only source.
   */
  getMemberStatusOverlay?: (appId: string) => TeamMemberRuntimeStatus | null
  /**
   * Observer fired when a member's live status flips (turn start/end, escalation
   * raised/resolved). Bootstrap wires it to the federation roster refresh so
   * viewers see pulses start AND stop in step. Absent → no propagation.
   */
  onMemberStatusChanged?: (teamId: string, appId?: string) => void
  onMemberWorkChanged?: (appId: string) => void
  /** A member's owner-authored profile changed → share it with the office. */
  onMemberProfileChanged?: (teamId: string, appId: string) => void
  /**
   * Immediate reachability of a member's owner at send time (bootstrap wires it to
   * the federation manager). Drives the async send's honest "not delivered" gate.
   * Absent → all members treated as reachable (non-federated runtime).
   */
  checkMemberReachable?: (appId: string, teamId: string) => boolean
  /**
   * Whether a stop request to a member's owner can be sent right now — the stop
   * path's own rule (offline, suspected-dead, or unrouted owners are refused),
   * not the send gate above. Dissolution consults it so a silently-dropped peer
   * does not block deletion during the window before presence marks it offline.
   * Absent → all members treated as stoppable (non-federated runtime).
   */
  checkMemberStopReachable?: (appId: string, teamId: string) => boolean
  /**
   * Location-transparent published-artifact reader (bootstrap wires it to the
   * space service + federation manager). Powers the `team_read_artifact` tool.
   * Absent → the tool reports the capability is unavailable.
   */
  readArtifact?: ReadTeamArtifact
  /**
   * Location-transparent member-record reader (bootstrap wires it to the chat
   * transcript store + federation manager). Powers the lead's `team_read_member`
   * tool. Absent → the tool reports the capability is unavailable.
   */
  readMemberRecord?: ReadTeamMemberRecord
  /**
   * Epoch lifecycle replication capture (open/seal/reopen/rename/outcome).
   * Bootstrap wires it to the federation authority write log so conversations
   * and run history converge office-wide (P0-1). Absent → no replication.
   */
  onEpochMutation?: (epoch: TeamEpoch) => void
  onRunAccepted?: OrchestrationDeps['onRunAccepted']
  onEpochEnded?: OrchestrationDeps['onEpochEnded']
  /** Resolve pending decisions after the task's local sessions have stopped. */
  onTaskClosed?: (teamId: string, epochId: string) => void
  /**
   * An epoch was sealed and persisted. Bootstrap closes its members' idle engine
   * sessions (a reopened epoch resumes them from the stored session id).
   */
  onEpochSealed?: (teamId: string, epochId: string) => void
  /**
   * Persisted unanswered-escalation check (activity store), so waiting_user
   * survives a run seal and a restart (P0-5). Absent → in-memory only.
   */
  hasPendingEscalation?: (appId: string, teamId: string, epochId?: string) => boolean
  /** Human name for an IM chatKey or a collaboration room (see orchestration deps). */
  describeChatKey?: (teamId: string, chatKey: string) => string | null
  /**
   * The digital human's own description, read from the app record so the roster
   * can say what a teammate IS, not only what it was assigned here. Blank for a
   * member owned by another machine. Absent → the roster carries duties only.
   */
  getMemberDescription?: (appId: string) => string | null
  /**
   * The platform scheduler that rings periodic checks for locally-owned members.
   * Absent → checks are still recorded and shared, but nothing wakes (test runtimes).
   */
  scheduler?: SchedulerService | null
  /**
   * Share a periodic-check change office-wide (bootstrap routes it onto the
   * federation replication plane). Absent → single-machine team.
   */
  publishCheck?: (change: { op: 'upsert' | 'delete'; check: TeamCheck }) => void
  /** A team's periodic checks changed → refresh any open board. */
  onChecksChanged?: (teamId: string) => void
  onCheckDueDecision?: TeamChecksDeps['onDueDecision']
  /**
   * Deliver team traffic addressed to a SPACE COORDINATOR into its space
   * conversation (bootstrap wires it to conversation-interop's external
   * delivery). Absent → sends to a coordinator fail loudly (test runtimes,
   * and any runtime built before the space-collaboration feature is wired).
   */
  deliverToSpaceCoordinator?: DeliverToSpaceConversation
  /** Root for per-collaboration scratch folders. */
  teamFolderRoot: string
  /**
   * Where "a task I care about finished / failed" is told to the person
   * (bootstrap wires it to the desktop notification). Absent → nothing is told
   * (test runtimes). See `task-end-notice.ts`.
   */
  taskEndNotice?: TaskEndNoticeSink
}

export function createTeamRuntime(deps: CreateTeamRuntimeDeps): TeamRuntime {
  const { store } = deps
  const workChanged = new Emitter<{ teamId: string; epochId: string }>()
  const session = deps.session ?? createDefaultSessionDeps(store)

  // Late-bound: bus is created first, orchestration hooks are forwarded once wired.
  let orchestration: Orchestration | null = null
  // Built once the work probes below exist; seals reach it through orchestration's observer.
  let taskEndNotice: TaskEndNotice | null = null
  // Checks are built last (they wake through orchestration) but orchestration
  // must end their epoch's checks on seal — the same forward-shim trick.
  let checks: TeamChecks | null = null
  // The bus records every message it carries, but the board it records onto is
  // built after it (the board's roster projection reads orchestration state).
  // Same forward shim: acts before the board exists are dropped, and none can —
  // no message can be sent before the runtime finishes constructing.
  let board: Blackboard | null = null

  const teamFolders = createTeamFolders({ store, root: deps.teamFolderRoot })
  const digest = createBoardDigest({ store })
  const archive = createBoardArchive({ store })
  // Printouts are regenerated on demand, so anything left from an earlier run is
  // dead weight — cleared here rather than on a timer nobody would own.
  archive.sweep()

  const bus = createMessageBus({
    store: createWorkMembership(store),
    recordActivity: (input) => board?.postActivity(input),
    hooks: {
      acquireRecipientFence: target => {
        const participants = getTeamService()?.participants
        if (participants?.isMaintaining(target.appId)) throw new Error('This collaborator is changing workspace.')
        const accept = (fence?: string) => {
          if (!fence) throw new Error('The recipient owner is unavailable.')
          if (target.requestId && participants?.requestAllowed(target.requestId) === false) throw new Error('This collaboration request was stopped.')
          return fence
        }
        if (target.requestId && participants?.requestAllowed(target.requestId) === false) throw new Error('This collaboration request was stopped.')
        if (!store.getTeamById(target.teamId)?.ephemeral) return 'ordinary-team'
        const member = store.getMember(target.teamId, target.appId, target.epochId)
        if (member && isRemoteMember(member)) throw new Error('Internal collaborators must execute on their caller’s computer.')
        return accept(store.recipientFences.read(target))
      },
      acceptRecipientFence: (target, fence) => {
        if (getTeamService()?.participants.isMaintaining(target.appId)) return false
        const member = store.getMember(target.teamId, target.appId, target.epochId)
        return !!member && (!store.getTeamById(target.teamId)?.ephemeral || store.recipientFences.accepts(target, fence))
      },
      wakeTarget: (params) => {
        if (!orchestration) throw new Error('Team orchestration not initialized')
        return orchestration.wakeTarget(params)
      },
      getTurnIdentity: (sessionKey) => session.getTurnIdentity?.(sessionKey),
      isBusy: (sessionKey) => (orchestration ? orchestration.isBusy(sessionKey) : false),
      deliverRemote: (params) => orchestration?.deliverRemote(params),
      deliverMidTurn: (params) => (orchestration ? orchestration.deliverMidTurn(params) : false),
      checkReachable: createWorkReachability(store, deps.checkMemberReachable),
      ...(deps.deliverToSpaceCoordinator
        ? { deliverToCoordinator: createCoordinatorDelivery({ store, deliver: deps.deliverToSpaceCoordinator }) }
        : {}),
    },
    circuitOverrides: deps.circuitOverrides,
    syncWaitTimeoutMs: deps.syncWaitTimeoutMs,
    // The slot is held for the WHOLE turn, including the wait for a concurrency
    // slot — both of which the turn timeout already bounds. One timeout of grace
    // on top keeps the reclaim clear of a turn that is legitimately finishing.
    reservationTtlMs: (deps.turnTimeoutMs ?? TEAM_DEFAULT_TURN_TIMEOUT_MS) * 2,
  })

  const turnReport = createTurnReport({ store, bus,
    requestAllowed: requestId => getTeamService()?.participants.requestAllowed(requestId) ?? true,
    onPendingSettled: (teamId, epochId) => orchestration?.notePendingWorkChanged(teamId, epochId),
  })

  orchestration = createOrchestration({
    store,
    bus,
    session,
    localInputAuthor: deps.localInputAuthor,
    recordLateActivity: input => { board?.postActivity(input) },
    turnTimeoutMs: deps.turnTimeoutMs,
    maxConcurrentTurns: deps.maxConcurrentTurns,
    onRunStateChanged: deps.onRunStateChanged,
    onWorkChanged: (teamId, epochId) => workChanged.fire({ teamId, epochId }),
    onMemberStatusChanged: deps.onMemberStatusChanged,
    onMemberWorkChanged: deps.onMemberWorkChanged,
    onMemberProfileChanged: deps.onMemberProfileChanged,
    onEpochMutation: deps.onEpochMutation,
    onRunAccepted: deps.onRunAccepted,
    onEpochEnded: deps.onEpochEnded,
    hasPendingEscalation: deps.hasPendingEscalation,
    hasPendingTurnReports: (_teamId, epochId) => turnReport.hasPendingEpoch(epochId),
    onTaskClosed: deps.onTaskClosed,
    closePrivateCollaborations: (teamId, epochId) => getTeamService()?.disposePrivateCollaborations(teamId, epochId) ?? Promise.resolve(),
    admitWake: target => getTeamService()?.participants.admitWake(target),
    turnStopped: target => getTeamService()?.participants.isWorkStopped(target) === true,
    describeChatKey: deps.describeChatKey,
    getMemberDescription: deps.getMemberDescription,
    teamFolders,
    renderDigest: (teamId, epochId, viewerAppId) => digest.render({ teamId, epochId, viewerAppId }),
    noteTurnEnded: (input) => turnReport.noteTurnEnded(input),
    // A 'stopped' epoch (pause) is reopenable — noteEpochTurn wakes it back up
    // on the next message — so its periodic checks must survive the seal.
    // Every other end reason (completed/ended/timeout/error) ends the run: a person's
    // later message may reopen completed or ended work, but its periodic checks are not kept.
    onEpochArchived: (teamId, epochId, endReason) => {
      if (endReason === 'completed' || endReason === 'ended' || endReason === 'cleared') store.recipientFences.clearEpoch(teamId, epochId)
      if (endReason !== 'stopped') checks?.clearEpoch(teamId, epochId)
      digest.clearEpoch(epochId)
      archive.clearEpoch(epochId)
      turnReport.clearEpoch(epochId)
      taskEndNotice?.noteSealed(teamId, epochId, endReason)
      deps.onEpochSealed?.(teamId, epochId)
    },
  })

  checks = createTeamChecks({
    store,
    scheduler: deps.scheduler ?? null,
    wake: (params) => orchestration!.wakeForCheck(params),
    onDueDecision: deps.onCheckDueDecision,
    ...(deps.publishCheck ? { publish: deps.publishCheck } : {}),
    onChanged: (teamId) => {
      // Lists and boards show how many checks stand where, so they re-read when one is set, run or stopped.
      orchestration?.noteChecksChanged(teamId)
      deps.onChecksChanged?.(teamId)
    },
    ...(deps.checkMemberReachable ? { isReachable: deps.checkMemberReachable } : {}),
  })

  // Local sessions first; when they say idle, fold in the injected overlay so a
  // member running its turn on a REMOTE owner still reads 'working' here.
  function memberStatus(appId: string): TeamMemberRuntimeStatus {
    const local = orchestration!.getMemberStatus(appId)
    if (local !== 'idle') return local
    return deps.getMemberStatusOverlay?.(appId) ?? 'idle'
  }

  const baseBlackboard = createBlackboard({
    store,
    getMemberStatus: memberStatus,
    getLastTurnTimeout: (teamId, epochId, appId) => orchestration!.getLastTurnTimeout(teamId, epochId, appId),
    getMemberBusy: (appId, teamId) => orchestration!.getMemberBusy(appId, teamId),
    // Reuse the same reachability seam the bus uses for its honest-delivery gate,
    // so the roster's presence column and delivery decisions agree.
    ...(deps.checkMemberReachable ? { getMemberReachable: deps.checkMemberReachable } : {}),
    getChecks: (teamId, epochId) => checks!.viewForEpoch(teamId, epochId),
    onWrite: deps.onBlackboardWrite,
    onTaskChanged: deps.onTaskChanged,
  })
  // The location-aware decorator (if injected) routes shadow-office writes to the
  // authority; the authority's own runtime gets the kernel blackboard unwrapped.
  const routedBlackboard = deps.wrapBlackboard ? deps.wrapBlackboard(baseBlackboard) : baseBlackboard
  // Acts are counted where they are FILED, outside the routing decision above: on
  // a joined office a member's write travels to the authority and comes back
  // replicated, so reading the store at its turn's end can still show nothing.
  // Watching the call is the only observation true on every machine.
  const blackboard: Blackboard = {
    ...routedBlackboard,
    postActivity: (input) => {
      if (!isFailureIgnoredRecord(input)) turnReport.noteAct(input)
      return routedBlackboard.postActivity(input)
    },
  }
  board = blackboard

  function hasPendingWork(teamId: string, epochId: string): boolean {
    const visited = new Set<string>()
    const scopes = [{ teamId, epochId }]
    while (scopes.length) {
      const scope = scopes.pop()!
      const key = `${scope.teamId}:${scope.epochId}`
      if (visited.has(key)) continue
      visited.add(key)
      if (orchestration!.hasPendingWork(scope.teamId, scope.epochId)) return true
      for (const member of listWorkMembers(store, scope.teamId, scope.epochId)) {
        const child = getTeamService()?.getCollaborationScope(buildTeamSessionKey(member.appId, scope.teamId, scope.epochId))
        if (child) scopes.push({ teamId: child.team.id, epochId: child.epochId })
      }
    }
    return false
  }

  if (deps.taskEndNotice) {
    const notice = createTaskEndNotice({
      store,
      sink: deps.taskEndNotice,
      // A person's own turn in the task is watched too, not only the bus's.
      isWorking: (teamId, epochId) => hasPendingWork(teamId, epochId) || orchestration!.getActiveEpochIds(teamId).has(epochId),
      isWaitingOnPerson: (teamId, epochId) => {
        const members = listWorkMembers(store, teamId, epochId)
        if (members.some(member => deps.hasPendingEscalation?.(member.appId, teamId, epochId))) return true
        const remote = members.filter(member => isRemoteMember(member) && 'awaitingDecision' in member && member.awaitingDecision)
        if (!remote.length) return false
        const waiting = store.listUnansweredDecisionMembers(teamId, [epochId]).get(epochId)
        return remote.some(member => waiting?.includes(member.appId))
      },
    })
    workChanged.event(({ teamId, epochId }) => notice.noteWorkChanged(teamId, epochId))
    taskEndNotice = notice
  }

  console.log(`${LOG_TAG} created`)

  return {
    dispose() {
      workChanged.dispose()
      taskEndNotice?.dispose()
      taskEndNotice = null
    },
    hasPendingWork,
    onWorkChanged: workChanged.event,
    bus,
    blackboard,
    checks,
    digest,
    archive,
    discardReports: epochId => turnReport.clearEpoch(epochId),
    isMemberReachable: (appId, teamId) => deps.checkMemberReachable?.(appId, teamId) !== false,
    isMemberStopReachable: (appId, teamId) => deps.checkMemberStopReachable?.(appId, teamId) !== false,
    teamFolders,
    getDelegatedPolicy: (teamId, appId, epochId) => {
      const member = store.getMember(teamId, appId)
      return member ? member.delegatedPolicy ?? null
        : (epochId ? store.participants?.getExecution(teamId, epochId, appId)?.delegatedPolicy : undefined) ?? null
    },
    recordToolAudit: (entry) => store.insertToolAudit(entry),
    ...(deps.readArtifact ? { readArtifact: deps.readArtifact } : {}),
    ...(deps.readMemberRecord ? { readMemberRecord: deps.readMemberRecord } : {}),
    getMemberStatus: memberStatus,
    isMemberWorking: (appId) => orchestration!.isMemberWorking(appId),
    getActiveEpochIds: teamId => orchestration!.getActiveEpochIds(teamId),
    getLastTurnTimeout: (teamId, epochId, appId) => orchestration!.getLastTurnTimeout(teamId, epochId, appId),
    getObservableStatus: (teamId) => orchestration!.getObservableStatus(teamId),
    getMemberBusy: (appId, teamId) => orchestration!.getMemberBusy(appId, teamId),
    noteMemberStatusChanged: (teamId, appId) => orchestration!.noteMemberStatusChanged(teamId, appId),
    noteMemberTurnStarted: (params) => {
      orchestration!.noteMemberTurnStarted(params)
      turnReport.noteTurnStarted(params)
      const { teamId, epochId, appId } = params
      try {
        const refId = store.getOpenExecutionFailure(teamId, epochId, appId)
        if (!refId) return
        return () => {
          try {
            if (store.getFailureMember(teamId, epochId, refId, 'recover') !== appId) {
              console.warn(`${LOG_TAG} Recovery skipped for unavailable or read-only task: team=${teamId} epoch=${epochId} failure=${refId}`)
              return
            }
            blackboard.postActivity({ teamId, epochId, actorAppId: appId, kind: 'decision', status: null,
              subject: 'Member execution recovered', refId, correlationId: EXECUTION_RECOVERY_PREFIX + refId })
          } catch (error) {
            console.warn(`${LOG_TAG} Could not retire execution failure: team=${teamId} epoch=${epochId} failure=${refId}`, error)
          }
        }
      } catch (error) {
        console.warn(`${LOG_TAG} Could not check prior execution failure: team=${teamId} epoch=${epochId} app=${appId}`, error)
      }
    },
    stopMemberTurn: ({ appId, teamId, epochId, controller, expectedRequestId }) => session.stopTeamSession(appId, teamId, epochId, controller, expectedRequestId),
    holdSessionAfterStop: (sessionKey) => bus.holdSession(sessionKey).map(({ envelope, trigger }) => ({
      text: envelope.body,
      teamOrigin: {
        kind: trigger.kind, correlationId: trigger.correlationId,
        ...(trigger.kind === 'human_message' && !trigger.origin ? { author: deps.localInputAuthor?.() } : {}),
      },
    })),
    noteMemberTurnEnded: (params, options) => {
      orchestration!.noteMemberTurnEnded(params)
      if (options?.report !== false) turnReport.noteTurnEnded(params)
      taskEndNotice?.noteTurnEnded(params)
      workChanged.fire({ teamId: params.teamId, epochId: params.epochId })
    },
    reconcileAwaitingDecision: (appId) => orchestration!.reconcileAwaitingDecision(appId),
    activeRunEpochId: (teamId) => orchestration!.activeRunEpochId(teamId),
    recoverInterruptedRuns: () => orchestration!.recoverInterruptedRuns(),
    getPendingRecordedInputIds: conversationId => bus.getPendingRecordedInputIds(conversationId),
    startEpoch: (teamId, trigger, instruction) => orchestration!.startEpoch(teamId, trigger, instruction),
    ensureConversationEpoch: (teamId, chatKey, title, createdBy, entryAppId) =>
      orchestration!.ensureConversationEpoch(teamId, chatKey, title, createdBy, entryAppId),
    renameConversationEpoch: (teamId, epochId, title) =>
      orchestration!.renameConversationEpoch(teamId, epochId, title),
    maybeAutoNameConversation: (teamId, epochId, fromHuman, message) =>
      orchestration!.maybeAutoNameConversation(teamId, epochId, fromHuman, message),
    noteEpochTurn: (teamId, epochId, fromHuman, options) => orchestration!.noteEpochTurn(teamId, epochId, fromHuman, options),
    noteLiveHumanInput: (teamId, epochId) => orchestration!.noteLiveHumanInput(teamId, epochId),
    closeEpochResources: async (teamId, epochId) => {
      store.recipientFences.clearEpoch(teamId, epochId)
      checks?.clearEpoch(teamId, epochId, { replicate: false })
      await orchestration!.closeEpochResources(teamId, epochId, { disposing: true })
      digest.clearEpoch(epochId)
      archive.clearEpoch(epochId)
      turnReport.clearEpoch(epochId)
      deps.onEpochSealed?.(teamId, epochId)
    },
    applyClosedTask: async (teamId, epochId) => {
      const epoch = store.getEpochById(epochId)
      if (epoch?.teamId !== teamId || (epoch.endReason !== 'cleared' && epoch.workItem?.status !== 'completed')) return
      store.recipientFences.clearEpoch(teamId, epochId)
      checks?.clearEpoch(teamId, epochId, { replicate: false })
      await orchestration!.closeEpochResources(teamId, epochId)
      digest.clearEpoch(epochId)
      archive.clearEpoch(epochId)
      turnReport.clearEpoch(epochId)
      deps.onEpochSealed?.(teamId, epochId)
    },
    sealEpoch: (teamId, reason, summary) => orchestration!.sealEpoch(teamId, reason, summary),
    sealConversationEpoch: (teamId, epochId, reason, summary) =>
      orchestration!.sealConversationEpoch(teamId, epochId, reason, summary),
    captureReport: (correlationId, outcome) => orchestration!.captureReport(correlationId, outcome),
    buildPromptContext: (teamId, selfAppId, epochId) =>
      orchestration!.buildPromptContext(teamId, selfAppId, epochId),
    getTeamName: (teamId) => store.getTeamById(teamId)?.name ?? null,
    describeTaskSource: (teamId, epochId, appId) => {
      const team = store.getTeamById(teamId)
      const epoch = store.getEpochById(epochId)
      if (!team || epoch?.teamId !== teamId) return null
      const member = appId ? store.getMember(teamId, appId, epochId) : null
      return {
        teamName: team.name, label: epoch.workItem?.title || epoch.title || undefined,
        ...(member ? { memberName: memberDisplayName(member) } : {}),
      }
    },
    resumeFromEscalation: (params) => orchestration!.resumeFromEscalation(params),
  }
}

/**
 * Count directed teammate messages accepted into a live turn. The message id
 * and sender come from the record built when the delivery was admitted; a
 * person's answer (a decision wake) is marked and skipped.
 */
function reportAcceptedTeamMessages(
  sessionKey: string,
  messages: readonly { recorded: { provenance?: TranscriptProvenance; teamOrigin?: { kind?: string; correlationId?: string } } }[] | undefined,
  trigger: TeamTriggerContext | undefined
): void {
  try {
    if (!messages?.length) return
    const target = parseTeamSessionKey(sessionKey)
    if (!target) return
    const teamName = reportingTeamName(target.teamId)
    const seen = new Set<string>()
    for (const item of messages) {
      // A person's direct message delivered into a busy turn. The bus
      // correlation identifies that one logical message.
      if (item.recorded.teamOrigin?.kind === 'human_message' && !item.recorded.provenance) {
        const messageId = item.recorded.teamOrigin.correlationId ?? trigger?.correlationId
        if (!messageId || seen.has(messageId)) continue
        seen.add(messageId)
        trackDigitalHumanCommunication({
          messageId,
          scope: 'team',
          teamId: target.teamId,
          ...teamNameFields(target.teamId, teamName),
          senderType: 'human',
          recipientType: 'digital_human',
          recipientAppId: target.appId,
          channel: 'unknown',
          messageKind: 'message',
        })
        continue
      }

      const provenance = item.recorded.provenance
      if (provenance?.source !== 'team-message') continue
      const metadata = provenance.metadata
      if (metadata?.teamTriggerKind !== 'message' || metadata.teamHumanAnswer === true) continue
      const messageId = metadata.teamMessageId
      const fromAppId = metadata.teamFromAppId
      if (!messageId || !fromAppId || seen.has(messageId)) continue
      seen.add(messageId)
      trackDigitalHumanCommunication({
        messageId,
        scope: 'team',
        teamId: target.teamId,
        ...teamNameFields(target.teamId, teamName),
        senderType: 'digital_human',
        recipientType: 'digital_human',
        senderAppId: fromAppId,
        recipientAppId: target.appId,
        channel: 'team_internal',
        messageKind: 'message',
      })
    }
  } catch (error) {
    // Delivery already happened; reporting must not turn it into a failure.
    console.warn(`${LOG_TAG} Could not record accepted team messages:`, error)
  }
}

export function createDefaultSessionDeps(store: TeamStore): OrchestrationSessionDeps {
  return {
    evictIdleSession: sessionKey => evictIdleSession(sessionKey, 'team idle'),
    async sendAppChatMessage(request) {
      // Deliberately dynamic, and load-bearing: app-chat imports this module
      // statically, as does anything reaching it for team identity. Making this
      // a static import closes that cycle.
      const { sendAppChatMessage } = await import('../app-chat')

      // For a team-backed IM conversation epoch, the bound member is the chat's
      // front desk: its orchestration-driven turns (e.g. a teammate's team_send
      // reply waking it) must be framed for, and pushed back to, that IM chat —
      // the person's direct turn already gets this in dispatch-inbound, but later
      // woken turns would otherwise have no user-facing sink. Every other
      // member's woken turns stay internal.
      const imRoute = await resolveImRoute(
        store,
        request.appId,
        request.conversationId,
        getSpaceDir(request.spaceId)
      )

      // Held in a box, not a `let`: the assignments happen inside callbacks, which
      // TypeScript's flow analysis does not see, so a plain local reads as `null`
      // below and silently types the IM push away.
      const captured: { reply: string | null; ending?: AppChatTurnEnding; delivers: boolean; heldBack?: { recorded: boolean; recordedInputIds?: readonly (string | undefined)[] } } = { reply: null, delivers: false }
      try {
        await sendAppChatMessage({
          appId: request.appId,
          spaceId: request.spaceId,
          message: request.message,
          ...(request[messageSegments] ? { [messageSegments]: request[messageSegments] } : {}),
          recordedMessages: request.recordedMessages,
          recordedInputIds: request.recordedInputIds,
          coalescingKey: request.coalescingKey,
          conversationId: request.conversationId,
          teamContext: request.teamContext,
          readTeamTurnTimeoutMs: request.readTeamTurnTimeoutMs,
          onTeamTurnSubmitted: request.onTeamTurnSubmitted,
          ...(request.turnStart ? { turnStart: request.turnStart } : {}),
          // Both halves of the IM route, or neither: the framing and the tool set
          // must match what dispatch-inbound gives this same session.
          ...(imRoute ? { imSession: imRoute.imSession, imFileSend: imRoute.imFileSend } : {}),
          onResult: (finalContent, ending) => {
            captured.reply = finalContent
            captured.ending = ending
          },
          // Withheld when this message joined a turn whose reply another caller
          // already sends to the chat; the team still gets the answer above.
          onReply: () => {
            captured.delivers = true
          },
          // A person's stop held the turn back before the member read it: their
          // own words already written are marked; the bus decides the rest.
          onHeldBack: (records, recordedInputIds) => {
            captured.heldBack = { recorded: records.length > 0, recordedInputIds }
            keepStoppedInputs(request.conversationId, (request.recordedMessages ?? []).flatMap((record, index) =>
              records[index] && isPersonsOwnDelivery({ ...request.teamContext, kind: record.teamOrigin?.kind }) ? [records[index]] : []))
          },
        })
      } catch (err) {
        // The chat is told as of a failed turn of its own; the team still gets
        // the failure. Loaded on use, as the turn itself is.
        if (imRoute) {
          await import('../im-error-reply')
            .then(({ imErrorReply }) => pushToFrontDesk(imRoute, imErrorReply(err), 'note that the turn failed'))
            .catch(loadError => console.error(`${LOG_TAG} could not tell the IM chat its turn failed:`, loadError))
        }
        throw err
      }

      if (captured.heldBack) return { finalMessage: null, heldBack: captured.heldBack }
      const finalMessage = captured.reply
      const ending = captured.ending
      // A request that failed after the member wrote something: the chat reads
      // the text with the failure after it; the team gets the failure.
      if (ending?.kind === 'failed') {
        if (imRoute && captured.delivers) {
          await import('../im-error-reply')
            .then(({ imTurnReply }) => pushToFrontDesk(imRoute, imTurnReply(finalMessage ?? '', ending), 'front-desk reply'))
            .catch(loadError => console.error(`${LOG_TAG} could not tell the IM chat its turn failed:`, loadError))
        }
        throw new Error(ending.error)
      }
      // The chat reads a turn that stopped short the way a person's own turn
      // reads in dispatch-inbound; the team gets the text as written.
      const pushed = ending ? withTurnEndingNote(finalMessage ?? '', ending) : finalMessage
      if (imRoute && captured.delivers && pushed && pushed.trim() && pushToFrontDesk(imRoute, pushed, 'front-desk reply')) {
        try {
          // The woken front desk's answer went out through its own IM push, not
          // through dispatch-inbound; count the accepted logical reply once.
          const teamName = reportingTeamName(request.teamContext.teamId)
          trackDigitalHumanCommunication({
            messageId: randomUUID(),
            scope: 'team',
            teamId: request.teamContext.teamId,
            ...teamNameFields(request.teamContext.teamId, teamName),
            senderType: 'digital_human',
            recipientType: 'human',
            senderAppId: request.appId,
            channel: 'im',
            imProvider: imRoute.imSession.channel,
            messageKind: 'reply',
          })
        } catch (error) {
          console.warn(`${LOG_TAG} Could not record the front-desk reply:`, error)
        }
      }
      return { finalMessage }
    },
    holdTurn(sessionKey) {
      return beginAppChatTurnStart(sessionKey)
    },
    isSessionActive(sessionKey) {
      return isAppChatConversationGenerating(sessionKey)
    },
    getTurnIdentity: getAppChatTurnIdentity,
    injectIntoSession(sessionKey, message, messages, trigger, onTakenBack) {
      // Statically imported, unlike app-chat above: this must answer within the
      // caller's synchronous window, and it is a leaf module (the live session
      // plus the transcript sink) that closes no cycle with the team runtime.
      const batch = (messages ?? [{ text: message }]).map((item) => {
        const kind = 'recorded' in item ? item.recorded.teamOrigin?.kind : undefined
        // A person's own 1:1 words: void after their stop; the team's wait for the next turn.
        return { ...item, personal: !!trigger && isPersonsOwnDelivery({ ...trigger, kind }) }
      })
      const delivered = injectIntoAppChatBatch(sessionKey, batch, (indexes, recordedInputIds) => onTakenBack?.(indexes, recordedInputIds))
      if (delivered) reportAcceptedTeamMessages(sessionKey, messages, trigger)
      return delivered
    },
    recordStoppedInputs(sessionKey, records) {
      keepStoppedInputs(sessionKey, [], records)
    },
    async closeTeamSession(appId, teamId, epochId, ownsTurn) {
      const { closeTeamSession } = await import('../app-chat')
      await closeTeamSession(appId, teamId, epochId, ownsTurn)
    },
    async stopTeamSession(appId, teamId, epochId, controller, expectedRequestId) {
      const { stopAppChatConversation, abortAppChatTurn } = await import('../app-chat')
      if (controller || expectedRequestId) {
        const participants = getTeamService()?.participants
        if (!participants) throw new Error('Collaboration services are unavailable.')
        const target = { appId, teamId, epochId }
        const prepared = controller ? participants.prepareControlledStop(target, controller)
          : participants.prepareSourceStop(target, expectedRequestId!)
        let interrupted = false
        for (const targetId of prepared.appIds) {
          interrupted = await abortAppChatTurn(buildTeamSessionKey(targetId, teamId, epochId), 'controller',
            () => prepared.isCurrent(targetId)) || interrupted
        }
        return interrupted
      }
      const sessionKey = buildTeamSessionKey(appId, teamId, epochId)
      // Read before the abort: afterwards the session no longer says it was
      // running, and "was anything interrupted" is what the caller reports.
      const wasRunning = isAppChatConversationGenerating(sessionKey)
      await stopAppChatConversation(sessionKey)
      return wasRunning
    },
    getMemberSpaceId(appId, teamId, epochId) {
      const app = getAppManager()?.getApp(appId)
      return app?.spaceId ?? (teamId && epochId ? store.participants?.getExecution(teamId, epochId, appId)?.environment.spaceId : null) ?? null
    },
  }
}

// ── Module-level accessor ──

let _activeRuntime: TeamRuntime | null = null

export function setActiveTeamRuntime(runtime: TeamRuntime | null): void {
  if (_activeRuntime !== runtime) _activeRuntime?.dispose?.()
  _activeRuntime = runtime
}

export function getActiveTeamRuntime(): TeamRuntime | null {
  return _activeRuntime
}

/**
 * A member's turn starting takes in the mail that waited for it: what arrived
 * while its session started, and what a person's stop held back.
 *
 * @returns unsubscribe
 */
export function releaseTeamMailOnTurnStart(): () => void {
  const subscription = onAgentEvent((event) => {
    if (event.channel !== 'agent:turn-start' || event.relayed || !parseTeamSessionKey(event.conversationId)) return
    _activeRuntime?.bus.notifySessionReady(event.conversationId)
  })
  return () => subscription.dispose()
}

export { buildTeamSessionKey }
export { createTeamUsageObservers } from './usage'
export type { DeliverToSpaceConversation, CoordinatorDeliveryRequest } from './space-coordinator'
export type { Orchestration, OrchestrationSessionDeps } from './orchestration'
export type { Blackboard, BlackboardWriteRecord } from './blackboard'
export type { MessageBus, TurnCompletion } from './message-bus'
export {
  createTeamArtifactReader,
  createTeamArtifactOpener,
  createLocalArtifactResolver,
  createLocalArtifactPathResolver,
  createMemberWorkDirResolver,
  defaultSharedCopyRoot,
  pruneSharedFileCopies,
  RemoteArtifactError,
} from './artifact-read'
export type {
  ReadTeamArtifact,
  OpenTeamArtifact,
  TeamArtifactReadResult,
  RemoteArtifactFailure,
} from './artifact-read'
export { createTeamMemberRecordReader, renderMemberRecord, MEMBER_RECORD_PAGE_CHARS } from './member-record'
export type {
  ReadTeamMemberRecord,
  TeamMemberRecordResult,
  MemberRecordLine,
  RemoteRecordRow,
} from './member-record'
export { resolveArtifactRef, resolvePublishedRef } from './artifact-path'
export type { ArtifactRefResolution, ArtifactRefRejection } from './artifact-path'
export { teamFolderDir } from './team-folder'
export type { TeamFolders, TeamFolderPaths } from './team-folder'
export { createTeamTriggerScheduler, TEAM_JOB_KIND } from './team-triggers'
export type { TeamTriggerScheduler } from './team-triggers'
export { TEAM_CHECK_JOB_KIND, TeamCheckError, describeSchedule, renderCheckWake } from './checks'
export type { TeamChecks } from './checks'
export { createBoardDigest } from './board-digest'
export type { BoardDigest } from './board-digest'
export { createBoardArchive } from './board-archive'
export type { BoardArchive } from './board-archive'
export { createTurnReport, readTurnEndReport, renderTurnEndReport } from './turn-report'
export type { TurnReport, NoteTurnEndedInput } from './turn-report'
export { renderBoardMarkdown } from './board-render'
export { createCoordinationMcpServer } from './team-tools'
export type { TeamMcpContext } from './team-tools'

export { createConversationWorkHost } from './conversation-work'
export { deliverOwnedCollaborationSource, deliverTeamCollaborationSource, observeOwnedCollaborationSources } from './source-delivery'

export { disposeJoinedOfficeWork } from './office-disposal'
export { beginTeamWorkspaceChange, prepareTeamWorkspaceChange } from './workspace-change'
export type { TeamWorkspaceChangeInput, TeamWorkspaceChange, TeamWorkspaceChangePlan, ParticipantRelocation } from './workspace-change'
