/**
 * Epoch lifecycle, delivery hooks, and turn completion routing.
 *
 * Completion is authoritative from the turn's agent-loop ending, not from
 * the member calling report. A captured report only enriches the outcome.
 */

import { randomUUID } from 'crypto'
import { broadcastToAll } from '../../../http/websocket'
import { sendToRenderer } from '../../../foundation/window.service'
import { Semaphore } from '../concurrency'
import { messageSegments, pendingInputProfile } from '../app-input-profile'
import { teamInputSource, type InputSegment } from '../../../services/agent/input-profile'
import { oneLineExcerpt } from '../text-truncate'
import { inertCommandText } from '../turn-skills'
import { teamTimeoutNotice } from '../../../../shared/apps/team-turn-timeout'
import {
  buildTeamSessionKey,
  isRemoteMember,
  REMOTE_WAIT_ABANDONED_REASON,
  TEAM_EVENTS,
  TEAM_DEFAULT_TURN_TIMEOUT_MS,
  TEAM_DEFAULT_MAX_CONCURRENT_TURNS,
  legacyExternalOrigin,
  teamMemberAddress,
} from '../../../../shared/apps/team-types'
import type {
  MemberTurnFate,
  TeamEpoch,
  TeamRequestOrigin,
  TeamStopController,
  TeamTriggerContext,
  TeamRunTrigger,
  TeamEnvelope,
  EpochEndReason,
  EpochOutcome,
  TeamMemberRuntimeStatus,
  TeamStatus,
  TeamUpdatedChange,
  TeamUpdatedEvent,
  RosterBusyEntry,
} from '../../../../shared/apps/team-types'
import type { TeamStore } from '../../team'
import { getWorkMember, listWorkMembers, isWorkEdgeAllowed } from '../../team'
import { deriveConversationLabel, deriveConversationTitle } from '../../team/epoch-label'
import { isNativeConversationChatKey, parseTeamSessionKey } from '../../../../shared/apps/im-keys'
import type {
  MessageBus,
  TeamDelivery,
  TurnCompletion,
  CircuitBreachEvent,
  BusyDisposition,
  WakeDisposition,
} from './message-bus'
import { createLateReceiptObserver } from './late-receipt'
import type { PostActivityInput } from './blackboard'
import type { TeamPromptContext } from './team-prompt'
import type { TeamFolders } from './team-folder'
import type { NoteTurnEndedInput } from './turn-report'
import type { AppChatTurnStart } from '../app-chat-live-turn'
import type { TranscriptProvenance } from '../../../../shared/types/transcript'

const LOG_TAG = '[TeamOrch]'
const RECORD_SUMMARY_LIMIT = 200

// ── Injected session-layer dependencies ─────────────────────────────────────

interface TeamInputRecord {
  content: string
  teamOrigin?: import('../../../../shared/types/transcript').TeamInputOrigin
  provenance?: TranscriptProvenance
}

/** A woken turn a person's stop held back before the member read it. */
interface HeldBackWake {
  kind: 'held_back'
  recorded: boolean
  recordedInputIds?: readonly (string | undefined)[]
}

/** Injected so the module is testable without Electron / app-chat. */
export interface OrchestrationSessionDeps {
  /** Resolves when the turn's agent-loop ends; rejects on session error. */
  sendAppChatMessage(request: {
    appId: string
    spaceId: string
    message: string
    [messageSegments]?: InputSegment[]
    coalescingKey?: string
    recordedMessages?: TeamInputRecord[]
    recordedInputIds?: readonly string[]
    conversationId: string
    teamContext: TeamTriggerContext
    /** Ends this machine's wait, never the owner's work. */
    receiptWaitSignal?: AbortSignal
    onRemoteDispatch?: () => void
    onLateReceipt?: (outcome: TurnCompletion) => void
    /** Owner-local evidence for this exact wake; never serialized to another machine. */
    readTeamTurnTimeoutMs?: () => number | undefined
    onTeamTurnSubmitted?: (isCurrent: () => boolean) => void
    /** The hold `holdTurn` gave this turn; the turn takes it over as its own. */
    turnStart?: AppChatTurnStart
  }): Promise<{
    finalMessage: string | null
    /**
     * Set by the location-aware (federation) impl when the wake never reached the
     * owner (offline/unreachable) or no completion signal came back. The local
     * impl never sets it (a local turn always runs). Kept OUT of the turn-outcome
     * type so "not delivered" is never confused with an empty reply.
     */
    undelivered?: { reason: string }
    receiptWaitMs?: number
    remoteOutcome?: TurnCompletion
    /**
     * A person's stop held the turn back before the member read it, so no turn
     * ran; `recorded` says its input records were written meanwhile. The local
     * impl has already marked the person's own records as stopped.
     */
    heldBack?: { recorded: boolean; recordedInputIds?: readonly (string | undefined)[] }
  }>
  deliverRemoteMessage?(request: { appId: string; spaceId: string; message: string; conversationId: string; teamContext: TeamTriggerContext; coalescingKey?: string; recordedMessages?: TeamInputRecord[]; onReceiptWait?: (ms: number) => void; onLateReceipt?: (outcome: TurnCompletion) => void; onCompletion: (outcome: TurnCompletion, receiptWaitMs?: number) => void }): boolean | undefined
  getTurnIdentity?(sessionKey: string): string | undefined
  isSessionActive(sessionKey: string): boolean
  /**
   * Hold this session for a turn decided now but started later: a wake first
   * waits for a concurrency slot, and while it does, a message reaching the same
   * session another way (an IM chat the member fronts) must read it as busy
   * rather than start a turn beside it. Optional: without it the wait is unheld.
   */
  holdTurn?(sessionKey: string): AppChatTurnStart | undefined
  /**
   * Add `message` to the turn already running on this session, rather than
   * starting one. False — never a throw — when there is no live session to add
   * it to, which is also how a member owned by ANOTHER machine answers: its
   * turn runs there, so nothing here can reach into it and the caller falls
   * back to queueing. Must stay synchronous: the caller decides on the strength
   * of "a turn is streaming right now", and an await between reading that and
   * acting on it lets the turn end underneath.
   */
  injectIntoSession(
    sessionKey: string,
    message: string,
    messages?: readonly { text: string; recorded: TeamInputRecord; inputRecorded?: boolean; recordedInputIds?: readonly string[] }[],
    trigger?: TeamTriggerContext,
    /** A person stopped the turn before it read these (indexes); the person's own words are marked, not returned. */
    onTakenBack?: (indexes: readonly number[], recordedInputIds?: readonly (readonly string[])[]) => void
  ): boolean
  /** A person's own words their stop voided before anything was written stay in the member's record, marked. */
  recordStoppedInputs?(sessionKey: string, records: readonly TeamInputRecord[]): void
  /**
   * Tear down the live V2 process but preserve the JSONL transcript + saved
   * sessionId so the run stays a retrievable, resumable history record.
   */
  closeTeamSession(appId: string, teamId: string, epochId: string, ownsTurn?: () => boolean): Promise<void>
  /**
   * Abort the turn this member is running right now, as a person pressing stop
   * means it. Distinct from `closeTeamSession`, which reclaims a session the
   * machinery is done with; this one interrupts work in progress. Resolves with
   * whether a turn was actually running — false is an answer ("already
   * finished"), not a failure. Rejects only when the request could not be put to
   * the member at all, which for a member owned by another machine means its
   * machine could not be reached.
   */
  stopTeamSession(appId: string, teamId: string, epochId: string, controller?: TeamStopController, expectedRequestId?: string): Promise<boolean>
  getMemberSpaceId(appId: string, teamId?: string, epochId?: string): string | null
  /** Reclaim only an idle execution object; preserve history, mailbox and task identity. */
  evictIdleSession?(sessionKey: string): boolean
}

// ── Public API ──────────────────────────────────────────────────────────────

export interface Orchestration {
  wakeTarget(params: {
    sessionKey: string
    appId: string
    teamId: string
    epochId: string
    envelope: TeamEnvelope
    trigger: TeamTriggerContext
    deliveries?: readonly TeamDelivery[]
  }): Promise<void>
  /**
   * Put the envelope into the turn the member is already running — the other
   * half of `wakeTarget`, for when there is nothing to wake. Starts no turn,
   * reports no completion, and returns false when it could not land so the bus
   * can fall back to the mailbox. The bus decides when to call it.
   */
  deliverMidTurn(params: {
    sessionKey: string
    appId: string
    teamId: string
    epochId: string
    envelope: TeamEnvelope
    trigger: TeamTriggerContext
    deliveries?: readonly TeamDelivery[]
  }): boolean
  /**
   * The bus's own busy probe: is a turn streaming on this session right now.
   * Deliberately narrow — it is the gate's input, so it must not consult the
   * gate. Anything reporting availability wants `isSessionOccupied`.
   */
  isBusy(sessionKey: string): boolean
  deliverRemote(params: { sessionKey: string; envelope: TeamEnvelope; trigger: TeamTriggerContext; coalescingKey?: string; onCompletion: (outcome: TurnCompletion) => void }): boolean | undefined
  /** Can this session take a turn — a streaming turn OR a held reservation. */
  isSessionOccupied(sessionKey: string): boolean
  hasPendingWork(teamId: string, epochId: string): boolean

  /** Any executing, queued or decision-blocked run; used only to guard automatic triggers. */
  activeRunEpochId(teamId: string): string | null

  /** Recover the persisted execution projection at bootstrap without completing quiet open work. */
  recoverInterruptedRuns(): Promise<number>

  /** `instruction` is this run's concrete brief, appended to the lead's start wake. */
  startEpoch(teamId: string, trigger?: TeamRunTrigger, instruction?: string): Promise<TeamEpoch>
  /**
   * Return the open 'conversation' epoch for a (team, chat), or create one. Used
   * by message-driven entries (IM): each chat gets its own long-lived epoch so
   * contexts stay independent (1:1 → per person; group → per group). Each inbound
   * message resumes the lead's session within that epoch instead of starting a
   * fresh run. Does NOT wake the lead — the caller supplies the turn input, and
   * conversation epochs do not occupy team.currentEpochId.
   */
  ensureConversationEpoch(teamId: string, chatKey: string, title?: string, createdBy?: string, entryAppId?: string): TeamEpoch
  /** Rename a conversation epoch (office-shared: the change is captured + replicated). */
  renameConversationEpoch(teamId: string, epochId: string, title: string | null): void
  /** Return the newly saved title, if the person's message named this native conversation. */
  maybeAutoNameConversation(teamId: string, epochId: string, fromHuman: boolean, message: string): string | undefined
  /**
   * An `ambient` check runs without moving the conversation up the list.
   */
  noteEpochTurn(teamId: string, epochId: string, fromHuman?: boolean, options?: { ambient?: boolean }): boolean
  noteLiveHumanInput(teamId: string, epochId: string): void
  closeEpochResources(teamId: string, epochId: string, options?: { disposing?: boolean }): Promise<void>
  sealEpoch(teamId: string, endReason: EpochEndReason, summary?: string | null): Promise<void>
  /** Seal a single conversation epoch (e.g. an IM chat cleared by the user). */
  sealConversationEpoch(teamId: string, epochId: string, endReason?: EpochEndReason, summary?: string | null): Promise<void>
  notePendingWorkChanged(teamId: string, epochId: string): void
  noteMemberTurnStarted(params: { appId: string; teamId: string; epochId: string; correlationId?: string }): void
  noteMemberTurnEnded(params: { appId: string; teamId: string; epochId: string; correlationId?: string; fate?: MemberTurnFate }): void

  wakeForCheck(params: {
    teamId: string
    epochId: string
    appId: string
    body: string
    onBusy: BusyDisposition
    coalescingKey?: string
    /** The request the check's instruction serves, when it came from outside. */
    origin?: TeamRequestOrigin
  }): Promise<WakeDisposition>

  captureReport(correlationId: string, outcome: TurnCompletion): void
  /**
   * The team layers of a member's system prompt. Keyed by (team, member) plus
   * the epoch its session serves: nothing about the current turn may enter it
   * (see TeamPromptContext).
   */
  buildPromptContext(teamId: string, selfAppId: string, epochId: string): TeamPromptContext | null
  getMemberStatus(appId: string): TeamMemberRuntimeStatus
  /**
   * Whether a member of this machine holds a team turn slot, as of the last
   * settled status edge. In memory, for person-level reads on every app.
   */
  isMemberWorking(appId: string): boolean
  /** The office's status as a viewer observes it (see {@link observableStatus}). */
  getObservableStatus(teamId: string): TeamStatus
  /**
   * Everything a member is serving right now for one team (open run and/or
   * conversations), each with a human label resolved on this side (P0-2).
   */
  getMemberBusy(appId: string, teamId: string): RosterBusyEntry[]
  getActiveEpochIds(teamId: string): ReadonlySet<string>
  getLastTurnTimeout(teamId: string, epochId: string, appId: string): { correlationId: string; timeoutMs: number } | undefined
  /**
   * Announce that a member's live status may have moved, for a turn this
   * orchestration did not run. Status is DERIVED from the session ledger, so a
   * turn started outside the bus (a 1:1 chat, an IM-backed turn) flips it with
   * nothing to tell viewers. Re-derived when the pulse lands, so announce AFTER
   * the ledger write being reported, never before.
   */
  noteMemberStatusChanged(teamId: string, appId?: string): void
  /** A periodic check was set, run or stopped: boards and lists show how many stand where. */
  noteChecksChanged(teamId: string): void
  /**
   * Re-derive whether a member owned by THIS machine still owes its own person
   * an answer, and share the result with the office. Idempotent and safe to call
   * on any turn end: the truth is the persisted escalation, not the code path
   * the turn happened to take.
   */
  reconcileAwaitingDecision(appId: string): void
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
    /**
     * The question this answers. A member may have several open at once and the
     * person answers them in any order, so without it an answer binds to the
     * wrong one.
     */
    question?: string
    /** The request the asking turn served, persisted with the question. */
    origin?: TeamRequestOrigin
    /** A question persisted before origins had kinds (see `legacyExternalOrigin`). */
    external?: boolean
  }): Promise<boolean>
}

export interface OrchestrationDeps {
  localInputAuthor?: () => import('../../../../shared/types/transcript').TeamInputAuthor
  recordLateActivity?: (input: PostActivityInput) => void
  onWorkChanged?: (teamId: string, epochId: string) => void
  hasPendingTurnReports?: (teamId: string, epochId: string) => boolean
  store: TeamStore
  bus: MessageBus
  session: OrchestrationSessionDeps
  turnTimeoutMs?: number
  /**
   * Cap on team member turns running at once on this machine (across every
   * team/epoch) — the same resource-contention concern the automation
   * runtime bounds via its own semaphore (`apps/runtime/service.ts`), but
   * team turns bypass that gate entirely, so without this a burst of
   * deliveries can start unbounded concurrent agent turns. Defaults to
   * `TEAM_DEFAULT_MAX_CONCURRENT_TURNS`.
   */
  maxConcurrentTurns?: number
  /**
   * Observer fired AFTER a run epoch is sealed (manual pause or circuit breach). Additive only — it does not alter seal semantics;
   * it lets the federation egress propagate the rested run-state to joiners so a
   * remote roster steps back to idle (and member pulses clear) promptly, even on
   * a runtime stop that does not go through service-level pauseTeam. Absent →
   * no propagation. Never thrown into the seal path.
   */
  onRunStateChanged?: (teamId: string) => void
  /**
   * Observer fired when a member's live status flips (turn start/end, escalation
   * raised/resolved). Bootstrap wires it to the federation roster refresh so
   * VIEWERS see the pulse start AND stop in step — without it a joiner's board
   * froze on the last projected status (e.g. a lead spinning forever after its
   * final turn) until some unrelated write refreshed the roster. Coalescing is
   * the subscriber's job. Never thrown into the turn path.
   */
  onMemberStatusChanged?: (teamId: string, appId?: string) => void
  /**
   * A member of this machine started or stopped serving a team turn, coalesced
   * and fired after the turn's slot settled, so a person-level status (outside
   * any team view) can re-read it. Never thrown into the turn path.
   */
  onMemberWorkChanged?: (appId: string) => void
  /**
   * A member's owner-authored profile changed and has to reach the rest of the
   * office — the same channel a duty edit rides. Used here for "waiting on its
   * owner": the question can only be answered on this machine, so unless the
   * fact travels, every other machine reads the member as idle and the office
   * looks stopped instead of blocked on a person. Absent → single-machine team,
   * nothing to publish.
   */
  onMemberProfileChanged?: (teamId: string, appId: string) => void
  /**
   * Replication capture for epoch lifecycle writes (open / seal / reopen /
   * rename / outcome). Fired AFTER the authoritative local store write with the
   * fresh full row, so the federation layer can sequence + replicate it exactly
   * like a blackboard write — this is what makes conversations office-shared
   * (P0-1). Absent → no replication (single-machine team). Never thrown into
   * the lifecycle path.
   */
  onEpochMutation?: (epoch: TeamEpoch) => void
  onRunAccepted?: (team: NonNullable<ReturnType<TeamStore['getTeamById']>>, epoch: TeamEpoch, trigger: TeamRunTrigger) => void
  onEpochEnded?: (event: { teamId: string; epochId: string; endedAt: number; endReason: EpochEndReason; outcome: EpochOutcome | null }) => void
  /**
   * Whether a member has a PERSISTED unanswered escalation in this team (the
   * activity-store truth that survives a seal and a restart, P0-5). In-memory
   * waiters cover the live window; this covers everything else. Absent → only
   * the in-memory waiters are consulted.
   */
  hasPendingEscalation?: (appId: string, teamId: string, epochId?: string) => boolean
  /**
   * Human name of an IM chatKey (IM session registry lookup) or a collaboration
   * room (its space conversation's title), used when labeling a conversation a
   * member is busy with. Absent → raw chat id / the room's stored title.
   */
  describeChatKey?: (teamId: string, chatKey: string) => string | null
  /**
   * What a digital human is in its own right, as its owner wrote it on the app
   * itself. A duty says what a member does HERE and is routinely left blank, so
   * without this the roster cannot answer "what can this one even do" — which is
   * the question that decides who to hand work to.
   *
   * Blank for a member on a teammate's machine (the app record lives there) and
   * for one whose owner wrote nothing. Both mean the roster says less about that
   * member, never that it carries an empty line.
   */
  getMemberDescription?: (appId: string) => string | null
  /** Team folders on this machine. Absent → members are pointed at their working directory only. */
  teamFolders?: TeamFolders
  /**
   * What the member being woken has missed since it last looked at the board,
   * or null when there is nothing to say. Rendered into the turn's INPUT (see
   * `withDigest`) — never into the Entry, which must stay byte-stable. Late-bound
   * by the runtime factory. Absent → turns carry no digest.
   */
  renderDigest?: (teamId: string, epochId: string, viewerAppId: string) => string | null
  /** Withdraw durable decisions for a closed task, including those raised during teardown. */
  onTaskClosed?: (teamId: string, epochId: string) => void
  closePrivateCollaborations?: (teamId: string, epochId: string) => Promise<void>
  /**
   * Called before a runtime wake (a check, an answered question) is delivered,
   * so a member whose last work was stopped is reached instead of refused; its
   * turn then starts as new work. Absent → wakes are delivered as is.
   */
  admitWake?: (target: { teamId: string; epochId: string; appId: string }) => void
  /**
   * True while a member's turn is being stopped and nothing new has started. Input
   * then waits for the next turn instead of joining the one that is ending, which
   * would drop it after the sender was told it arrived. Absent → never stopped.
   */
  turnStopped?: (target: { teamId: string; epochId: string; appId: string }) => boolean
  onEpochArchived?: (teamId: string, epochId: string, endReason: EpochEndReason) => void
  /**
   * Report an ending the woken member itself cannot: a wake that never became a
   * turn, and a turn cut off for running too long. Every other ending is reported
   * by the session layer, which is the one place ALL of them converge (a person's
   * turn and a relayed turn never come through here). Absent → nothing is told.
   */
  noteTurnEnded?: (input: NoteTurnEndedInput) => void
}

// Long tasks (coding, multi-step research) routinely exceed 30 minutes; the
// default is raised to bound a single turn generously while still catching a
// genuinely stuck session. Configurable per-deployment via `deps.turnTimeoutMs`
// (wired from `agent.teamTurnTimeoutMs`) for workloads that need more.
const DEFAULT_TURN_TIMEOUT_MS = TEAM_DEFAULT_TURN_TIMEOUT_MS

/**
 * A busy team flips member status many times a second, and each viewer-side
 * refresh refetches the open team's detail — so the UI push is coalesced to one
 * per window per team (mirrors the federation roster plane's own floor).
 */
const STATUS_PUSH_COALESCE_MS = 750

/**
 * How much of the original question rides back with its answer: enough to tell
 * two open questions apart, not enough to crowd out the turn input. The member
 * still holds the full text in its own session.
 */
const QUOTED_QUESTION_LIMIT = 300

export function createOrchestration(deps: OrchestrationDeps): Orchestration {
  const { store, bus, session } = deps
  const turnTimeoutMs = deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS
  const onRunStateChanged = deps.onRunStateChanged
  // Gates the actual agent-loop dispatch (not wakeTarget's own return, which
  // must keep resolving as soon as the turn is accepted — see wakeTarget doc).
  // A turn queued behind this fills its slot the instant one frees up. Mirrors
  // the automation runtime's own semaphore (apps/runtime/service.ts): same
  // class of resource contention, same proven bound, applied to team turns.
  const turnSemaphore = new Semaphore(deps.maxConcurrentTurns ?? TEAM_DEFAULT_MAX_CONCURRENT_TURNS)

  // Per-team coalescing timers for the viewer-side status push.
  const statusPushTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function scheduleStatusPush(teamId: string): void {
    if (statusPushTimers.has(teamId)) return
    const timer = setTimeout(() => {
      statusPushTimers.delete(teamId)
      // Fires after the turn that scheduled it — by then the store may be gone
      // (shutdown, team dissolved). A missed pulse is not worth an unhandled throw.
      try {
        emitTeamUpdated(teamId, ['status', 'work'])
      } catch (err) {
        console.error(`${LOG_TAG} coalesced status push failed:`, err)
      }
    }, STATUS_PUSH_COALESCE_MS)
    if (typeof timer.unref === 'function') timer.unref()
    statusPushTimers.set(teamId, timer)
  }

  function reportTurnEnded(input: NoteTurnEndedInput): void {
    try {
      deps.noteTurnEnded?.(input)
    } catch (err) {
      console.error(`${LOG_TAG} noteTurnEnded observer failed:`, err)
    }
  }

  /**
   * A wake that became no turn, on this machine or the owner's: the side that
   * was waiting on it is the only witness there will ever be. A wait this node
   * dropped while shutting down is not one: the owner may still be running it,
   * and a notice then would start a lead turn while the app quits.
   */
  function reportNeverRan(params: {
    sessionKey: string
    appId: string
    teamId: string
    epochId: string
    envelope: TeamEnvelope
    trigger: TeamTriggerContext
    reason: string
  }): void {
    if (params.reason === REMOTE_WAIT_ABANDONED_REASON) return
    const { sessionKey, envelope, trigger } = params
    reportTurnEnded({
      appId: params.appId,
      teamId: params.teamId,
      epochId: params.epochId,
      fate: { kind: 'never_ran', reason: params.reason },
      requestId: trigger.requestId,
      correlationId: trigger.correlationId,
      triggerKind: trigger.kind ?? 'human_message',
      requestSummary: envelope.body,
      requestFromAppId: envelope.fromAppId,
      ...(trigger.origin ? { origin: trigger.origin } : {}),
    })
  }

  function reportReceiptWait(envelope: TeamEnvelope, trigger: TeamTriggerContext, receiptWaitMs: number): void {
    reportTurnEnded({ appId: envelope.toAppId, teamId: envelope.teamId, epochId: envelope.epochId,
      fate: { kind: 'error', message: 'No reply arrived from the member’s machine. They may still be working.', receiptWaitMs },
      requestId: trigger.requestId, correlationId: trigger.correlationId, triggerKind: trigger.kind,
      requestSummary: envelope.body, requestFromAppId: envelope.fromAppId, origin: trigger.origin })
  }

  function lateReceipt(teamId: string, epochId: string, actorAppId: string, trigger: TeamTriggerContext) {
    if (trigger.personalChat || (trigger.kind ?? 'human_message') === 'human_message' || !deps.recordLateActivity) return
    const { fromAppId: targetAppId, correlationId, requestId } = trigger
    return createLateReceiptObserver(store, deps.recordLateActivity, closingEpochs,
      { teamId, epochId, actorAppId, targetAppId, correlationId, requestId })
  }

  const memberWorkTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const workingMembers = new Set<string>()

  function holdsTurnSlot(appId: string): boolean {
    for (const m of store.listMembersByAppId(appId)) {
      for (const epochId of knownEpochs.get(m.teamId) ?? []) {
        if (isSessionOccupied(buildTeamSessionKey(appId, m.teamId, epochId))) return true
      }
    }
    return false
  }

  function scheduleMemberWorkPush(appId: string): void {
    if (memberWorkTimers.has(appId)) return
    const timer = setTimeout(() => {
      memberWorkTimers.delete(appId)
      try {
        const working = holdsTurnSlot(appId)
        if (working === workingMembers.has(appId)) return
        if (working) workingMembers.add(appId)
        else workingMembers.delete(appId)
        deps.onMemberWorkChanged?.(appId)
      } catch (err) {
        console.error(`${LOG_TAG} onMemberWorkChanged observer failed:`, err)
      }
    }, STATUS_PUSH_COALESCE_MS)
    if (typeof timer.unref === 'function') timer.unref()
    memberWorkTimers.set(appId, timer)
  }

  function notifyMemberStatusChanged(teamId: string, appId?: string): void {
    if (appId) scheduleMemberWorkPush(appId)
    // The viewer's own machine needs this too: the federation observer below
    // projects the roster to OTHER nodes and is a no-op for a team that is not
    // hosted, so without this push a local team's board never learns that a
    // member went working — the reason conversation turns looked frozen while a
    // run looked alive (a run additionally flips team.status, which the UI polls).
    scheduleStatusPush(teamId)
    try {
      deps.onMemberStatusChanged?.(teamId, appId)
    } catch (err) {
      console.error(`${LOG_TAG} onMemberStatusChanged observer failed:`, err)
    }
  }

  /**
   * Capture an epoch lifecycle write for replication: re-read the fresh row and
   * hand it to the observer (P0-1). Observer-only — a replication fault never
   * corrupts the authoritative local write.
   */
  function publishEpoch(epochId: string): void {
    if (!deps.onEpochMutation) return
    const epoch = store.getEpochById(epochId)
    if (!epoch) return
    try {
      deps.onEpochMutation(epoch)
    } catch (err) {
      console.error(`${LOG_TAG} onEpochMutation observer failed:`, err)
    }
  }

  // Only escalations are captured out-of-band; normal results come from onReply.
  const decisionStarts = new Map<string, () => void>()
  const liveDecisions = new Map<string, Set<string>>()
  const decisionSessions = new Map<string, string>()
  const decisionCompletions = new Map<string, (error?: string) => void>()
  function settleDecision(correlationId: string, outcome: TurnCompletion): void {
    const callback = decisionCompletions.get(correlationId)
    decisionCompletions.delete(correlationId)
    decisionStarts.delete(correlationId)
    decisionSessions.delete(correlationId)
    if (!callback) return
    const error = outcome.kind === 'error' ? outcome.message : outcome.kind === 'undelivered' ? outcome.reason
      : outcome.kind === 'timeout' ? 'The continuation timed out' : undefined
    try { callback(error) } catch (failure) {
      console.error(`${LOG_TAG} decision completion observer failed: corr=${correlationId}`, failure)
    }
  }

  const capturedEscalations = new Map<string, TurnCompletion>()

  const lastTimeouts = new Map<string, { correlationId: string; timeoutMs: number }>()
  function rememberTimeout(sessionKey: string, correlationId: string): void {
    if (lastTimeouts.size >= 512) lastTimeouts.delete(lastTimeouts.keys().next().value!)
    lastTimeouts.set(sessionKey, { correlationId, timeoutMs: turnTimeoutMs })
  }
  const busTurns = new Set<string>()
  const observedTurns = new Map<string, string | undefined>()
  const closingEpochs = new Map<string, Promise<void>>()

  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const IDLE_RELEASE_MS = 120_000
  const knownEpochs = new Map<string, Set<string>>()
  const remoteTurns = new Map<string, Set<symbol>>()

  // epochId → appIds awaiting a user decision. Cleared on response or seal.
  const escalationWaiters = new Map<string, Set<string>>()

  // Only executing, queued or decision-blocked runs occupy the automatic-trigger guard.
  const activeRunEpochs = new Map<string, Set<string>>()

  function observeEpoch(teamId: string, epochId: string): void {
    let epochs = knownEpochs.get(teamId)
    if (!epochs) knownEpochs.set(teamId, epochs = new Set())
    epochs.add(epochId)
    clearTimeout(idleTimers.get(epochId))
    idleTimers.delete(epochId)
  }

  function claimRun(teamId: string, epochId: string): void {
    let epochs = activeRunEpochs.get(teamId)
    if (!epochs) activeRunEpochs.set(teamId, epochs = new Set())
    epochs.add(epochId)
  }

  function forgetRun(teamId: string, epochId: string): void {
    const epochs = activeRunEpochs.get(teamId)
    epochs?.delete(epochId)
    if (!epochs?.size) activeRunEpochs.delete(teamId)
  }

  function waitingInEpoch(teamId: string, epochId: string): boolean {
    return (escalationWaiters.get(epochId)?.size ?? 0) > 0 ||
      listWorkMembers(store, teamId, epochId).some(member => deps.hasPendingEscalation?.(member.appId, teamId, epochId))
  }

  function occupiedEpoch(teamId: string, epochId: string): boolean {
    return deps.hasPendingTurnReports?.(teamId, epochId) === true || bus.hasBufferedMessages(epochId) || listWorkMembers(store, teamId, epochId)
      .some(member => isSessionOccupied(buildTeamSessionKey(member.appId, teamId, epochId)))
  }

  function refreshRunProjection(teamId: string, notify = true): void {
    const team = store.getTeamById(teamId)
    if (!team || team.hostNodeId != null) return
    const runs = [...(activeRunEpochs.get(teamId) ?? [])]
    const waiting = runs.find(epochId => waitingInEpoch(teamId, epochId))
    const status: TeamStatus = waiting ? 'waiting_user' : runs.length ? 'running' : 'idle'
    const current = waiting ?? runs.at(-1) ?? null
    if (team.status === status && (team.currentEpochId ?? null) === current) return
    store.updateTeamStatus(teamId, status)
    store.updateTeamCurrentEpoch(teamId, current)
    if (notify) { emitTeamUpdated(teamId); notifyRunStateChanged(teamId) }
  }

  function notifyWorkChanged(teamId: string, epochId: string): void {
    try { deps.onWorkChanged?.(teamId, epochId) }
    catch (error) { console.error(`${LOG_TAG} Work observer failed: team=${teamId} epoch=${epochId}`, error) }
  }

  function settleEpochActivity(teamId: string, epochId: string): void {
    const epoch = store.getEpochById(epochId)
    if (!epoch || epoch.teamId !== teamId) return
    const occupied = epoch.endedAt === null && occupiedEpoch(teamId, epochId)
    notifyWorkChanged(teamId, epochId)
    if (occupied) {
      observeEpoch(teamId, epochId)
      if (epoch.lifecycle === 'run') claimRun(teamId, epochId)
    } else {
      knownEpochs.get(teamId)?.delete(epochId)
      if (!knownEpochs.get(teamId)?.size) knownEpochs.delete(teamId)
      if (!waitingInEpoch(teamId, epochId)) forgetRun(teamId, epochId)
    }
    if (epoch.lifecycle === 'run' || activeRunEpochs.has(teamId)) refreshRunProjection(teamId)
    if (occupied || epoch.endedAt !== null || !session.evictIdleSession || idleTimers.has(epochId)) return
    const timer = setTimeout(() => {
      idleTimers.delete(epochId)
      try {
        if (!store.getEpochById(epochId) || occupiedEpoch(teamId, epochId)) return
        for (const member of listWorkMembers(store, teamId, epochId)) {
          session.evictIdleSession?.(buildTeamSessionKey(member.appId, teamId, epochId))
        }
      } catch (error) { console.warn(`${LOG_TAG} Idle execution release failed: team=${teamId} epoch=${epochId}`, error) }
    }, IDLE_RELEASE_MS)
    timer.unref?.()
    idleTimers.set(epochId, timer)
  }

  /**
   * What a run interrupted by the app going away is recorded as. Only written
   * when the epoch has no summary of its own.
   */
  const INTERRUPTED_SUMMARY = 'Interrupted: the app closed while this run was open.'

  bus.onBreach((event: CircuitBreachEvent) => {
    void handleBreach(event)
  })

  async function handleBreach(event: CircuitBreachEvent): Promise<void> {
    console.warn(`${LOG_TAG} Circuit breach: team=${event.teamId} reason=${event.reason}; sealing`)
    escalateToUserSystem(
      event.teamId,
      `The team run was stopped automatically: ${describeBreach(event.reason)}.`,
      event.epochId
    )
    try {
      await sealEpochById(event.teamId, event.epochId, 'error', `Circuit breaker: ${event.reason}`)
    } catch (err) {
      console.error(`${LOG_TAG} sealEpoch after breach failed:`, err)
    }
  }

  // ── Delivery hooks ──────────────────────────────────────────────────────────

  function canDeliverEndNotice(teamId: string, epochId: string): boolean {
    const epoch = store.getEpochById(epochId)
    if (epoch?.teamId === teamId && epoch.endedAt === null && epoch.workItem?.status !== 'completed') return true
    console.log(`${LOG_TAG} turn-end notice discarded: team=${teamId} epoch=${epochId} reason=task ended or missing`)
    return false
  }

  function canDeliverTurn(teamId: string, epochId: string, kind: TeamTriggerContext['kind']): boolean {
    const epoch = store.getEpochById(epochId)
    const fromHuman = !kind || kind === 'human_message'
    if (closingEpochs.has(epochId) || !epoch || epoch.teamId !== teamId || epoch.endReason === 'cleared' ||
      (!fromHuman && epoch.workItem?.status === 'completed')) {
      console.log(`${LOG_TAG} wake discarded: team=${teamId} epoch=${epochId} kind=${kind ?? 'human_message'} reason=task closed or missing`)
      return false
    }
    return kind !== 'member_stopped' || canDeliverEndNotice(teamId, epochId)
  }

  function isBusy(sessionKey: string): boolean {
    return session.isSessionActive(sessionKey)
  }

  async function runGatedTurn(
    request: Parameters<OrchestrationSessionDeps['sendAppChatMessage']>[0],
    waiting: AbortSignal,
    onDispatch: (releasePermit: () => void) => void
  ): ReturnType<OrchestrationSessionDeps['sendAppChatMessage']> {
    // A wake waiting for a slot already owns its conversation, but no engine turn.
    const turnStart = request.turnStart
    try {
      await turnSemaphore.acquire(waiting)
      let held = true
      const release = () => {
        if (!held) return
        held = false
        turnSemaphore.release()
      }
      try {
        if (!canDeliverTurn(request.teamContext.teamId, request.teamContext.epochId, request.teamContext.kind)) {
          return { finalMessage: null, undelivered: { reason: 'Task ended before its notice could run' } }
        }
        // Stopped while it waited: no session to set up, and the chat is free now.
        // A person's stop holds the wake for the member's next turn instead.
        if (turnStart?.cancelled) {
          return turnStart.stoppedBy === 'user'
            ? { finalMessage: null, heldBack: { recorded: false } }
            : { finalMessage: null, undelivered: { reason: 'Stopped before it could run' } }
        }
        for (const record of request.recordedMessages ?? [{ teamOrigin: request.teamContext }]) {
          const correlationId = record.teamOrigin?.correlationId
          if (correlationId) { decisionStarts.get(correlationId)?.(); decisionStarts.delete(correlationId) }
        }
        onDispatch(release)
        return await session.sendAppChatMessage(request)
      } finally {
        release()
      }
    } finally {
      // A turn that never started gives the hold back; one that did took it
      // over, and ending it twice is harmless.
      turnStart?.end()
    }
  }

  /**
   * Resolves when the turn is accepted/started (non-blocking for the lead).
   * Turn outcome is detected separately and fed back via bus.completeTurn.
   */
  async function wakeTarget(params: {
    sessionKey: string
    appId: string
    teamId: string
    epochId: string
    envelope: TeamEnvelope
    trigger: TeamTriggerContext
    deliveries?: readonly TeamDelivery[]
  }): Promise<void> {
    const { sessionKey, appId, teamId, epochId, envelope, trigger } = params
    const deliveries = params.deliveries ?? [{ envelope, trigger }]
    if (!canDeliverTurn(teamId, epochId, trigger.kind)) {
      bus.resetEpoch(epochId)
      deliveries.forEach((delivery) => settleDecision(delivery.trigger.correlationId, { kind: 'undelivered', reason: 'Task closed before this wake could run' }))
      bus.completeTurn({ sessionKey, trigger, outcome: { kind: 'undelivered', reason: 'Task closed before this wake could run' } })
      return
    }
    observeEpoch(teamId, epochId)
    if (store.getEpochById(epochId)?.lifecycle === 'run') claimRun(teamId, epochId)
    const spaceId = session.getMemberSpaceId(appId, teamId, epochId)
    if (!spaceId) {
      console.error(`${LOG_TAG} wakeTarget: no space for app=${appId}; reporting error completion`)
      reportTurnEnded({
        appId,
        teamId,
        epochId,
        fate: { kind: 'never_ran', reason: 'the member has no workspace on its machine' },
        requestId: trigger.requestId,
        correlationId: trigger.correlationId,
        triggerKind: trigger.kind ?? 'human_message',
        requestSummary: envelope.body,
        requestFromAppId: envelope.fromAppId,
        ...(trigger.origin ? { origin: trigger.origin } : {}),
      })
      deliveries.forEach((delivery) => settleDecision(delivery.trigger.correlationId, { kind: 'error', message: 'Member has no space' }))
      bus.completeTurn({ sessionKey, trigger, outcome: { kind: 'error', message: 'Member has no space' } })
      settleEpochActivity(teamId, epochId)
      return
    }

    console.log(
      `${LOG_TAG} wakeTarget: team=${teamId} epoch=${epochId} app=${appId} ` +
        `corr=${trigger.correlationId} kind=${trigger.kind ?? 'n/a'}`
    )

    capturedEscalations.delete(trigger.correlationId)
    lastTimeouts.delete(sessionKey)
    busTurns.add(sessionKey)
    notifyWorkChanged(teamId, epochId)

    const profile = pendingInputProfile()
    const inputs = deliveries.map((delivery, index) => {
      const text = renderEnvelope(delivery.envelope, delivery.trigger)
      if (profile) {
        const input: TeamTriggerContext & { humanAnswer?: boolean } = delivery.trigger
        if (index) profile.add('context', '\n\n')
        profile.add(teamInputSource(input.kind, input.humanAnswer), text)
      }
      return text
    })
    const message = inputs.join('\n\n')
    const turnStart = session.holdTurn?.(sessionKey)
    const waiting = new AbortController()
    let dispatchedRemotely = false
    let releasePermit: (() => void) | undefined
    let ownsSubmittedTurn: (() => boolean) | undefined
    let timedOut = false
    const turnPromise = withTimeout(
      runGatedTurn(
        {
          appId,
          spaceId,
          message,
          ...(profile ? { [messageSegments]: profile.result(message) } : {}),
          recordedMessages: deliveries.flatMap((delivery, index) => delivery.inputRecorded ? [] : [recordDelivery(delivery, inputs[index])]),
          recordedInputIds: deliveries.flatMap(delivery => delivery.recordedInputIds ?? []),
          conversationId: sessionKey,
          teamContext: trigger,
          turnStart,
          receiptWaitSignal: waiting.signal,
          onRemoteDispatch: () => { dispatchedRemotely = true },
          onLateReceipt: lateReceipt(teamId, epochId, appId, trigger),
          readTeamTurnTimeoutMs: () => timedOut ? turnTimeoutMs : undefined,
          onTeamTurnSubmitted: isCurrent => { ownsSubmittedTurn = isCurrent },
        },
        waiting.signal,
        release => { releasePermit = release }
      ),
      turnTimeoutMs,
      () => !ownsSubmittedTurn || ownsSubmittedTurn()
    )
    // The member just went working → push the pulse to viewers.
    notifyMemberStatusChanged(teamId, appId)

    // Detached: not awaited so the bus stays non-blocking.
    void turnPromise
      .then(
        (res): TurnCompletion | HeldBackWake => {
          if (res.receiptWaitMs) {
            reportReceiptWait(envelope, trigger, res.receiptWaitMs)
            return { kind: 'timeout' }
          }
          if (res.remoteOutcome) return res.remoteOutcome
          return res.heldBack ? { kind: 'held_back', recorded: res.heldBack.recorded, recordedInputIds: res.heldBack.recordedInputIds } :
          capturedEscalations.get(trigger.correlationId) ??
          // A wake that never reached the owner (or whose completion never returned)
          // is NOT a result — surface it as 'undelivered' so the sender learns the
          // truth instead of reading an empty finalMessage as a real reply.
          (res.undelivered
            ? { kind: 'undelivered', reason: res.undelivered.reason }
            : {
                kind: 'result',
                content: res.finalMessage ?? '',
                ...(trigger.taskId ? { taskId: trigger.taskId } : {}),
              })
        },
        async (err): Promise<TurnCompletion | HeldBackWake> => {
          if (err instanceof TurnTimeoutError) {
            if (!releasePermit) {
              waiting.abort()
              if (turnStart?.stoppedBy === 'user') return { kind: 'held_back', recorded: false }
              console.warn(`${LOG_TAG} Member did not start before its deadline: team=${teamId} epoch=${epochId} app=${appId} corr=${trigger.correlationId}`)
              return { kind: 'undelivered', reason: 'The member could not start in time while other team members were working.' }
            }
            const member = getWorkMember(store, teamId, epochId, appId)
            if (dispatchedRemotely || member && isRemoteMember(member) && !turnStart) {
              console.warn(`${LOG_TAG} Completion wait expired; start unknown: team=${teamId} epoch=${epochId} app=${appId} corr=${trigger.correlationId} waitMs=${turnTimeoutMs}`)
              releasePermit()
              waiting.abort({ receiptWaitMs: turnTimeoutMs })
              if (member && isRemoteMember(member)) reportReceiptWait(envelope, trigger, turnTimeoutMs)
              return { kind: 'timeout' }
            }
            if (!member || turnStart?.cancelled || (observedTurns.has(sessionKey) && observedTurns.get(sessionKey) !== trigger.correlationId)) {
              console.warn(`${LOG_TAG} Deadline ignored for removed, stopped or replaced turn: team=${teamId} epoch=${epochId} app=${appId} corr=${trigger.correlationId}`)
              return { kind: 'error', message: 'The original turn is no longer active.' }
            }
            if (!ownsSubmittedTurn) {
              turnStart?.cancelPreparation?.()
              console.warn(`${LOG_TAG} Preparation expired before engine submission: team=${teamId} epoch=${epochId} app=${appId} corr=${trigger.correlationId}`)
              return { kind: 'undelivered', reason: 'The member could not finish getting ready before the time limit.' }
            }
            if (!ownsSubmittedTurn()) {
              console.warn(`${LOG_TAG} Deadline ignored for retired or interrupted engine: team=${teamId} epoch=${epochId} app=${appId} corr=${trigger.correlationId}`)
              return { kind: 'error', message: 'The original turn is no longer active.' }
            }
            timedOut = true
            console.warn(`${LOG_TAG} Member turn deadline expired: team=${teamId} epoch=${epochId} app=${appId} corr=${trigger.correlationId} limitMs=${turnTimeoutMs}`)
            rememberTimeout(sessionKey, trigger.correlationId)
            // Reported BEFORE the teardown below, which is what makes the
            // session layer's own turn-end fire: whoever reports first wins, and
            // "cut off at the time limit" is the truer of the two descriptions.
            reportTurnEnded({
              appId,
              teamId,
              epochId,
              fate: { kind: 'timeout', timeoutMs: turnTimeoutMs },
              requestId: trigger.requestId,
              correlationId: trigger.correlationId,
              triggerKind: trigger.kind ?? 'human_message',
              requestSummary: envelope.body,
              requestFromAppId: envelope.fromAppId,
              ...(trigger.origin ? { origin: trigger.origin } : {}),
            })
            // Actually tear down the still-running turn instead of merely
            // abandoning the promise — otherwise the member's session stays
            // occupied by the timed-out generation while the sender may
            // re-dispatch, risking two turns executing on the same session.
            try {
              await session.closeTeamSession(appId, teamId, epochId, ownsSubmittedTurn)
            } catch (closeErr) {
              console.error(`${LOG_TAG} closeTeamSession after timeout failed:`, closeErr)
            }
            return capturedEscalations.get(trigger.correlationId) ?? { kind: 'timeout' }
          }
          return (
            capturedEscalations.get(trigger.correlationId) ?? {
              kind: 'error',
              message: err instanceof Error ? err.message : String(err),
            }
          )
        }
      )
      .then((outcome) => {
        if (outcome.kind === 'held_back') {
          finishHeldBack(outcome.recorded, outcome.recordedInputIds)
          return
        }
        // `bus.completeTurn` is what hands the session's slot back, and this
        // handler is detached — so anything throwing before it would strand that
        // slot AND swallow the reason, leaving a session that only queues mail
        // while every status surface reads idle. Hence: the steps around the
        // completion are guarded, and the completion itself is unconditional.
        try {
          capturedEscalations.delete(trigger.correlationId)
          if (outcome.kind === 'escalation') {
            markEscalationToUser(teamId, epochId, appId)
          }
          if (outcome.kind === 'undelivered') {
            reportNeverRan({ sessionKey, appId, teamId, epochId, envelope, trigger, reason: outcome.reason })
          }
        } catch (err) {
          console.error(`${LOG_TAG} turn-end bookkeeping failed (completing anyway):`, err)
        }

        busTurns.delete(sessionKey)
        deliveries.forEach((delivery) => settleDecision(delivery.trigger.correlationId, outcome))
        bus.completeTurn({ sessionKey, trigger, outcome })
        notifyMemberStatusChanged(teamId, appId)

        try { settleEpochActivity(teamId, epochId) }
        catch (error) { console.error(`${LOG_TAG} Work activity settlement failed: team=${teamId} epoch=${epochId}`, error) }
      })
      .catch((err) => {
        // A `void`-ed chain that rejected would otherwise vanish, and the slot it
        // left behind would only be explained by the gate's watchdog, hours later.
        busTurns.delete(sessionKey)
        deliveries.forEach((delivery) => settleDecision(delivery.trigger.correlationId, { kind: 'error', message: String(err) }))
        console.error(`${LOG_TAG} turn-completion chain rejected: session=${sessionKey}`, err)
      })

    /**
     * No turn ran and nothing was lost: the slot goes back, the person's own
     * words are void, and the rest waits for the member's next turn. Nothing is
     * reported or settled for it until it has actually run.
     */
    function finishHeldBack(recorded: boolean, recordedInputIds: readonly (string | undefined)[] = []): void {
      busTurns.delete(sessionKey)
      capturedEscalations.delete(trigger.correlationId)
      let recordIndex = 0
      const voided = bus.returnHeldBack(sessionKey, deliveries.map(delivery => {
        if (delivery.inputRecorded || !recorded) return delivery
        const inputId = recordedInputIds[recordIndex++]
        return { ...delivery, inputRecorded: true, recordedInputIds: [...new Set([...delivery.recordedInputIds ?? [], ...(inputId ? [inputId] : [])])] }
      }))
      const unwritten = voided.filter((delivery) => !recorded && !delivery.inputRecorded)
      if (unwritten.length) {
        session.recordStoppedInputs?.(sessionKey, unwritten.map((delivery) => recordDelivery(delivery, renderEnvelope(delivery.envelope, delivery.trigger))))
      }
      notifyMemberStatusChanged(teamId, appId)
      settleEpochActivity(teamId, epochId)
    }
  }

  /** `content` is the text the member read for this delivery; the record keeps it as the original input. */
  function recordDelivery({ envelope, trigger }: TeamDelivery, content: string): TeamInputRecord {
    const record: TeamInputRecord = {
      content,
      teamOrigin: {
        kind: trigger.kind, correlationId: trigger.correlationId,
        ...(trigger.kind === 'human_message' && !trigger.origin ? { author: deps.localInputAuthor?.() } : {}),
      },
    }
    if (!trigger.kind || trigger.kind === 'human_message') return record
    const summary = envelope.body.split('\n').find((line) => line.trim())
    return {
      ...record,
      provenance: {
        source: 'team-message',
        metadata: {
          teamId: envelope.teamId,
          epochId: envelope.epochId,
          teamName: store.getTeamById(envelope.teamId)?.name ?? envelope.teamId,
          fromMemberName: trigger.fromAppId ? memberName(envelope.teamId, trigger.fromAppId, envelope.epochId) : null,
          teamTriggerKind: trigger.kind,
          // Accounting identity: the bus envelope is the logical message, and
          // the sender is what makes a directed teammate message countable.
          teamMessageId: envelope.id,
          teamFromAppId: trigger.fromAppId,
          ...((trigger as TeamTriggerContext & { humanAnswer?: boolean }).humanAnswer ? { teamHumanAnswer: true } : {}),
          ...(trigger.kind === 'member_stopped' && trigger.fromAppId === null ? teamTimeoutNotice(trigger.turnEnded) : undefined),
          // The content carries the framing the member read; the card shows the sender's own words.
          ...(summary ? { summary: oneLineExcerpt(summary, RECORD_SUMMARY_LIMIT) } : {}),
        },
      },
    }
  }

  /** Delivery preserves every original record; decision callbacks follow the receiving turn. */
  function deliverMidTurn(params: {
    sessionKey: string
    appId: string
    teamId: string
    epochId: string
    envelope: TeamEnvelope
    trigger: TeamTriggerContext
    deliveries?: readonly TeamDelivery[]
  }): boolean {
    const { sessionKey, teamId, envelope, trigger } = params
    if (!canDeliverTurn(teamId, envelope.epochId, trigger.kind)) return false
    if (deps.turnStopped?.({ teamId, epochId: envelope.epochId, appId: params.appId })) return false
    const deliveries = params.deliveries ?? [{ envelope, trigger }]
    const messages = deliveries.map((delivery) => renderMidTurnEnvelope(delivery.envelope, delivery.trigger))
    const delivered = session.injectIntoSession(
      sessionKey,
      messages.join('\n\n'),
      messages.map((text, index) => ({ text, recorded: recordDelivery(deliveries[index], text), inputRecorded: deliveries[index].inputRecorded, recordedInputIds: deliveries[index].recordedInputIds })),
      trigger,
      (indexes, recordedInputIds) => {
        // Unread: a decision answer among them settles with the turn that reads it, not this one.
        const joined = liveDecisions.get(sessionKey)
        for (const index of indexes) joined?.delete(deliveries[index].trigger.correlationId)
        if (joined?.size === 0) liveDecisions.delete(sessionKey)
        bus.returnDeliveries(sessionKey, indexes.map(index => ({
          ...deliveries[index], inputRecorded: true,
          recordedInputIds: [...new Set([...deliveries[index].recordedInputIds ?? [], ...recordedInputIds?.[index] ?? []])],
        })))
      },
    )
    if (delivered) {
      for (const delivery of deliveries) {
        const correlationId = delivery.trigger.correlationId
        decisionStarts.get(correlationId)?.()
        decisionStarts.delete(correlationId)
        if (decisionSessions.has(correlationId)) {
          const joined = liveDecisions.get(sessionKey) ?? new Set<string>()
          joined.add(correlationId)
          liveDecisions.set(sessionKey, joined)
        }
      }
    }
    return delivered
  }

  /** Repeated checks use a coalescing key; the gate decides when they can be read. */
  async function wakeForCheck(params: {
    teamId: string
    epochId: string
    appId: string
    body: string
    onBusy: BusyDisposition
    coalescingKey?: string
    origin?: TeamRequestOrigin
  }): Promise<WakeDisposition> {
    return wakeSelf({ ...params, kind: 'periodic_check' })
  }

  /**
   * Start a turn the runtime itself asked for, addressed to the member from
   * itself: there is no sender to reply to, and the body is already whatever the
   * member needs to read. Routed through the bus so it shares the busy gate with
   * teammate messages — two turns on one session key destroy each other.
   */
  async function wakeSelf(params: {
    teamId: string
    epochId: string
    appId: string
    body: string
    kind: TeamTriggerContext['kind']
    onBusy: BusyDisposition
    coalescingKey?: string
    /**
     * The request the standing instruction behind this wake serves, when it came
     * from outside. A runtime wake has no sender to read it from, so whoever set
     * the instruction says so when arming it; every other runtime wake is the
     * owner's own.
     */
    origin?: TeamRequestOrigin
  }): Promise<WakeDisposition> {
    const { teamId, epochId, appId, body, kind, onBusy } = params
    const correlationId = randomUUID()
    deps.admitWake?.({ teamId, epochId, appId })
    return bus.deliverRuntimeWake({
      envelope: {
        id: randomUUID(),
        teamId,
        epochId,
        fromAppId: appId,
        toAppId: appId,
        body,
        correlationId,
        createdAt: Date.now(),
      },
      trigger: {
        teamId,
        epochId,
        correlationId,
        fromAppId: null,
        wait: false,
        kind,
        ...(params.origin ? { origin: params.origin } : {}),
      },
      onBusy,
      coalescingKey: params.coalescingKey,
    })
  }

  /**
   * Append what this member missed while it was not running.
   *
   * This is the only point at which a member is told anything without having to
   * ask for it: the board does not push, and `team_read_board` costs a whole
   * model round-trip that the member has to remember to spend. The turn input is
   * read by construction, so riding it is both cheaper and reliable.
   *
   * It belongs in the message and NOT in the Entry — the Entry is frozen into the
   * session's reuse fingerprint, so per-turn text there would rebuild the
   * subprocess every turn (see team-prompt.ts).
   */
  function withDigest(body: string, envelope: TeamEnvelope): string {
    const digest = deps.renderDigest?.(envelope.teamId, envelope.epochId, envelope.toAppId)
    return digest ? `${body}\n\n${digest}` : body
  }

  /**
   * The turn's INPUT — not the system prompt. Everything that varies per turn
   * (who sent this) is rendered here, because the team Entry is frozen into the
   * session's reuse fingerprint and must stay byte-identical across a member's
   * consecutive turns.
   *
   * No header may promise that the turn's last words go anywhere: answering a
   * teammate is an explicit `team_send`, never an implicit hand-back.
   */
  function renderEnvelope(envelope: TeamEnvelope, trigger: TeamTriggerContext): string {
    // A periodic check arrives with its own header (who set it, the original
    // words, which round this is) already rendered by the checks module; a
    // turn-end report carries its own for the same reason, and must additionally
    // never be framed as if a teammate had written it.
    if (trigger.kind === 'periodic_check' || trigger.kind === 'member_stopped') {
      return withDigest(envelope.body, envelope)
    }
    // A person's 1:1 message arrives verbatim — no teammate header, and no team
    // bookkeeping either: talking to your own digital human is not coordinating a
    // team, and the appended lines would both derail the reply and read as noise
    // in a transcript that person opens. Local app-chat sends the raw text; match it.
    if (trigger.kind === 'human_message') return envelope.body
    const fromName = trigger.fromAppId ? memberName(envelope.teamId, trigger.fromAppId, envelope.epochId) : null
    if (!fromName) return withDigest(`[Team run signal]\n\n${envelope.body}`, envelope)
    return withDigest(`[Team message from ${fromName}${renderAge(envelope)}]\n\n${envelope.body}`, envelope)
  }

  /**
   * How long this message has been waiting, stated only once it has waited long
   * enough for the answer to matter.
   *
   * A message drained from the mailbox was written against the situation as its
   * sender understood it — twenty minutes and one finished task ago. Without
   * this the member reads the oldest instruction exactly like a fresh one, which
   * is the failure this whole path exists to shorten: the reader is the only one
   * who can judge whether an instruction has been overtaken, and it cannot judge
   * what it is not told. Silent under a minute, because "sent 4 seconds ago" is
   * noise, and relative rather than absolute because the question is never what
   * time it was sent.
   */
  function renderAge(envelope: TeamEnvelope): string {
    const minutes = Math.floor((Date.now() - envelope.createdAt) / 60_000)
    if (minutes < 1) return ''
    if (minutes < 60) return ` — sent ${minutes} minute${minutes === 1 ? '' : 's'} ago`
    const hours = Math.floor(minutes / 60)
    return ` — sent ${hours} hour${hours === 1 ? '' : 's'} ago`
  }

  /**
   * The turn's SUPPLEMENT — an envelope handed to a turn that is already
   * running, so it is read beside work in progress rather than as the reason for
   * a turn.
   *
   * It differs from `renderEnvelope` in exactly two ways, and each is load-bearing:
   *
   * - It says the message arrived mid-work. The sender did not know what the
   *   member was doing, so the member must not read this as the task it was
   *   woken for, and must be able to weigh it against what is already under way.
   *   How to weigh it is the member's judgment — the Entry says what the shape
   *   of this thing is, and nothing here tells it what to conclude.
   * - It carries no board digest. The digest answers "what changed since you
   *   last looked", which belongs at the START of a turn; mid-turn it is a page
   *   of unrelated context dropped into live reasoning, and reading it here
   *   would advance the member's watermark past facts it may never see.
   *
   * A person's words stay verbatim, exactly as they do when they type into this
   * same chat locally — a 1:1 message is not team traffic and must never wear
   * teammate framing. Words from outside this machine are never run as a command
   * (turn-skills): the bus keeps them out of a running turn, and this holds
   * whatever path brings them here.
   */
  function renderMidTurnEnvelope(envelope: TeamEnvelope, trigger: TeamTriggerContext): string {
    if (trigger.kind === 'human_message') return trigger.origin ? inertCommandText(envelope.body) : envelope.body
    const fromName = trigger.fromAppId ? memberName(envelope.teamId, trigger.fromAppId, envelope.epochId) : null
    if (!fromName) return `[Arrived while you were working]\n\n${envelope.body}`
    const role = isLead(envelope.teamId, trigger.fromAppId!) ? 'lead' : 'teammate'
    return `[Arrived while you were working — from ${fromName} (${role})]\n\n${envelope.body}`
  }

  function isLead(teamId: string, appId: string): boolean {
    return store.getTeamById(teamId)?.leadAppId === appId
  }

  /**
   * Record — and share with the office — that this member is (or is no longer)
   * waiting on its owner. Only the owning machine writes it: everywhere else the
   * row is a replica, and a second writer would fight the owner over a fact only
   * the owner can observe. Idempotent, so a repeated wake publishes nothing;
   * returns whether anything actually moved.
   */
  function publishAwaitingDecision(teamId: string, appId: string, awaiting: boolean): boolean {
    const member = store.getMember(teamId, appId)
    if (!member || isRemoteMember(member)) return false
    if (!!member.awaitingDecision === awaiting) return false
    store.updateMemberFields(teamId, appId, { awaitingDecision: awaiting })
    try {
      deps.onMemberProfileChanged?.(teamId, appId)
    } catch (err) {
      console.error(`${LOG_TAG} publishing awaiting-decision failed:`, err)
    }
    return true
  }

  /**
   * Recompute from the record whether this member still owes its own person an
   * answer, on the machine that owns it, and tell the office either way.
   *
   * The mark cannot be written only where an escalation is raised — that happens
   * inside `wakeTarget`'s completion, and most turns never pass through it: a
   * member woken by a teammate on another machine, an IM-backed team turn, a
   * person chatting a member 1:1. Each of those left a member that was blocked
   * on a human reading as idle everywhere, including on the one screen that
   * could have answered it. So the fact is DERIVED here from the persisted
   * escalation (which already outlives a seal and a restart) and a caller only
   * has to say "this member may have moved".
   *
   * Idempotent: nothing is written, published or announced when the answer is
   * unchanged, so it is safe on every turn end.
   */
  function reconcileAwaitingDecision(appId: string): void {
    // With no persisted record there is nothing to reconcile AGAINST, and
    // clearing a mark out of ignorance is worse than leaving it alone.
    if (!deps.hasPendingEscalation) return
    for (const member of store.listMembersByAppId(appId)) {
      if (isRemoteMember(member)) continue
      const awaiting = deps.hasPendingEscalation(appId, member.teamId)
      if (!publishAwaitingDecision(member.teamId, appId, awaiting)) continue
      console.log(
        `${LOG_TAG} awaiting-decision reconciled: team=${member.teamId} app=${appId} awaiting=${awaiting}`
      )
      emitTeamUpdated(member.teamId)
      notifyMemberStatusChanged(member.teamId, appId)
    }
  }

  /**
   * Mark a member as awaiting a user decision. Only run epochs flip team status;
   * conversation epochs (IM) never own team.currentEpochId/status.
   */
  function markEscalationToUser(teamId: string, epochId: string, appId: string): void {
    let set = escalationWaiters.get(epochId)
    if (!set) {
      set = new Set<string>()
      escalationWaiters.set(epochId, set)
    }
    set.add(appId)

    const team = store.getTeamById(teamId)
    const epoch = store.getEpochById(epochId)
    if (team && epoch?.lifecycle === 'run' && team.status === 'running') {
      store.updateTeamStatus(teamId, 'waiting_user')
    }
    console.log(`${LOG_TAG} escalation awaiting user: team=${teamId} epoch=${epochId} app=${appId}`)
    publishAwaitingDecision(teamId, appId, true)
    emitTeamUpdated(teamId)
    // waiting_user is a member-status flip too → push it to viewers.
    notifyMemberStatusChanged(teamId, appId)
  }

  // Wakes the escalating member via the team channel, which reactivates a sealed
  // epoch automatically. Where the outcome goes from there is the member's call:
  // the member must explicitly `team_send` whoever is waiting for its answer.
  async function resumeFromEscalation(params: {
    continuationId?: string
    onDeferred?: () => void
    onStarted?: () => void
    onSettled?: (error?: string) => void
    teamId: string
    epochId: string
    appId: string
    taskId?: string
    response: string
    question?: string
    origin?: TeamRequestOrigin
    external?: boolean
  }): Promise<boolean> {
    const { teamId, epochId, appId, taskId, response, question } = params
    const team = store.getTeamById(teamId)
    const epoch = store.getEpochById(epochId)
    if (!team || !epoch || epoch.endReason === 'cleared' || epoch.workItem?.status === 'completed' || epoch.teamId !== teamId || !getWorkMember(store, teamId, epochId, appId) || !session.getMemberSpaceId(appId, teamId, epochId)) {
      console.warn(`${LOG_TAG} Decision resume rejected: team=${teamId} epoch=${epochId} app=${appId}`)
      return false
    }

    const origin = params.origin ?? (params.external ? legacyExternalOrigin(epoch) : undefined)
    const isLeadSelf = team.leadAppId === appId
    // Attributed to the lead so the member reads it as coming from its team,
    // not from nowhere.
    const fromAppId = isLeadSelf ? null : team.leadAppId ?? null
    const correlationId = params.continuationId ? `decision:${params.continuationId}` : randomUUID()
    if (decisionSessions.has(correlationId)) return true
    decisionSessions.set(correlationId, buildTeamSessionKey(appId, teamId, epochId))
    if (params.onSettled) decisionCompletions.set(correlationId, params.onSettled)
    if (params.onStarted) decisionStarts.set(correlationId, params.onStarted)
    // Written for two readers: the member, which needs the question to bind the
    // answer, and the person, for whom this is the member's visible transcript.
    const asked = question?.trim()
      ? `You asked: "${oneLineExcerpt(question, QUOTED_QUESTION_LIMIT)}"\n\n`
      : ''
    const body =
      '[The user answered your question]\n\n' +
      asked +
      `Their answer: ${response}\n\n` +
      'Continue from here. If a teammate is waiting on the outcome, send it to ' +
      'them with `team_send`. The lead receives a separate execution-ending notice, not a delivery receipt to the requester.'
    const envelope: TeamEnvelope = {
      id: randomUUID(),
      teamId,
      epochId,
      fromAppId: fromAppId ?? appId,
      toAppId: appId,
      body,
      correlationId,
      taskRef: taskId,
      createdAt: Date.now(),
    }
    const trigger: TeamTriggerContext & { humanAnswer?: boolean } = {
      teamId,
      epochId,
      correlationId,
      fromAppId,
      wait: false,
      taskId,
      kind: 'message',
      // This wake carries a person's answer, not a teammate's message; the
      // communication report must not count it as digital-human traffic.
      humanAnswer: true,
      // The question's record is the only thing that still knows whose request
      // the asking turn served: an unstamped wake would resume an outside
      // request with the owner's own reach.
      ...(origin ? { origin } : {}),
    }
    ;(trigger as TeamTriggerContext & { forwardDepth?: number }).forwardDepth = 1

    console.log(`${LOG_TAG} resumeFromEscalation: team=${teamId} epoch=${epochId} app=${appId} lead=${isLeadSelf}`)
    // The persisted answer stays recoverable while the mailbox owns delivery.
    let disposition
    try {
      deps.admitWake?.({ teamId, epochId, appId })
      disposition = await bus.deliverRuntimeWake({ envelope, trigger, onBusy: 'buffer' })
    } catch (error) {
      decisionCompletions.delete(correlationId)
      decisionStarts.delete(correlationId)
      decisionSessions.delete(correlationId)
      throw error
    }
    if (disposition === 'skipped') {
      decisionCompletions.delete(correlationId)
      decisionStarts.delete(correlationId)
      decisionSessions.delete(correlationId)
      if (params.continuationId) { params.onDeferred?.(); return true }
      console.warn(`${LOG_TAG} Decision wake was not admitted: team=${teamId} epoch=${epochId} app=${appId}`)
      return false
    }
    // noteEpochTurn restores run status only when the epoch was sealed.
    const waiters = escalationWaiters.get(epochId)
    if (waiters) {
      waiters.delete(appId)
      if (waiters.size === 0) escalationWaiters.delete(epochId)
    }
    if (epoch.lifecycle === 'run') refreshRunProjection(teamId)
    reconcileAwaitingDecision(appId)
    emitTeamUpdated(teamId)
    notifyMemberStatusChanged(teamId, appId)

    return true
  }

  // ── Epoch lifecycle ─────────────────────────────────────────────────────────

  const RECENT_RUNS_WINDOW = 3

  /** Compact digest of prior runs for cross-epoch continuity. */
  function buildRecentRunsDigest(teamId: string, excludeEpochId: string): string | null {
    const prior = store
      .listEpochsByTeam(teamId)
      .filter((e) => e.id !== excludeEpochId)
      .slice(0, RECENT_RUNS_WINDOW)
    if (prior.length === 0) return null

    const lines = prior.map((e) => {
      const tasks = store.listTasksByEpoch(teamId, e.id)
      const done = tasks.filter((tk) => tk.status === 'done').length
      const when = new Date(e.startedAt).toISOString().slice(0, 16).replace('T', ' ')
      const status = e.workItem?.status === 'completed' ? 'archived' : e.endedAt ? (e.endReason ?? 'stopped') : 'open'
      const summary = e.summary ? ` — ${e.summary}` : ''
      return `- ${when} (${status}, ${done}/${tasks.length} tasks)${summary}`
    })
    return [
      'Recent work history, for reference only. Follow the current instruction; do not resume earlier tasks unless asked:',
      ...lines,
    ].join('\n')
  }

  async function startEpoch(
    teamId: string,
    runTrigger: TeamRunTrigger = { type: 'manual' },
    instruction?: string
  ): Promise<TeamEpoch> {
    const team = store.getTeamById(teamId)
    if (!team) throw new Error(`Team not found: ${teamId}`)
    if (!team.leadAppId) throw new Error(`Team has no lead provisioned: ${teamId}`)
    const activeEpochId = activeRunEpochId(teamId)
    if (runTrigger.type !== 'manual' && activeEpochId) {
      throw new Error(`Team ${teamId} already has active work (${activeEpochId}); automatic runs do not overlap.`)
    }
    const brief = instruction?.trim() || team.goal.trim()
    if (!brief) throw new Error('Provide an instruction before starting a team without a standing goal.')

    const epoch: TeamEpoch = {
      id: randomUUID(),
      teamId,
      startedAt: Date.now(),
      endedAt: null,
      endReason: null,
      summary: null,
      lifecycle: 'run',
    }
    store.insertEpoch(epoch, runTrigger.type)
    claimRun(teamId, epoch.id)
    try { deps.onRunAccepted?.(team, epoch, runTrigger) } catch (err) {
      console.error(`${LOG_TAG} onRunAccepted observer failed: team=${teamId} epoch=${epoch.id}`, err)
    }
    observeEpoch(teamId, epoch.id)
    refreshRunProjection(teamId, false)
    publishEpoch(epoch.id)
    emitTeamUpdated(teamId)

    console.log(`${LOG_TAG} startEpoch: team=${teamId} epoch=${epoch.id} lead=${team.leadAppId}`)

    const trigger: TeamTriggerContext = {
      teamId,
      epochId: epoch.id,
      correlationId: randomUUID(),
      fromAppId: null,
      wait: false,
      kind: 'run_start',
    }
    const digest = buildRecentRunsDigest(teamId, epoch.id)
    const startBody = `This work has started. Follow the current instruction and use collaborators when useful.\n\nCurrent instruction:\n${brief}`
    const startEnvelope: TeamEnvelope = {
      id: randomUUID(),
      teamId,
      epochId: epoch.id,
      fromAppId: team.leadAppId,
      toAppId: team.leadAppId,
      body: digest ? `${digest}\n\n${startBody}` : startBody,
      correlationId: trigger.correlationId,
      createdAt: Date.now(),
    }
    const sessionKey = buildTeamSessionKey(team.leadAppId, teamId, epoch.id)
    void wakeTarget({
      sessionKey,
      appId: team.leadAppId,
      teamId,
      epochId: epoch.id,
      envelope: startEnvelope,
      trigger,
    }).catch((err) => {
      console.error(`${LOG_TAG} startEpoch lead wake failed:`, err)
    })

    return epoch
  }

  function ensureConversationEpoch(teamId: string, chatKey: string, title?: string, createdBy?: string, entryAppId?: string): TeamEpoch {
    const team = store.getTeamById(teamId)
    if (!team) throw new Error(`Team not found: ${teamId}`)

    // Deliberately does not require a lead: a conversation epoch is a per-chat
    // context, and WHICH member serves it is the caller's decision (an IM
    // channel binds one member, which may be any of them).
    //
    // One long-lived epoch PER CHAT, so each IM chat keeps its own context
    // (1:1 → per person; group → per group). Resource sealing does not create a new task.
    const latest = store.getLatestConversationEpoch(teamId, chatKey)
    const existing = store.getOpenConversationEpoch(teamId, chatKey) ?? (latest?.endReason === 'stopped' ? latest : null)
    if (existing) {
      if (entryAppId && existing.workItem?.entryAppId !== entryAppId) {
        store.updateWorkItem(existing.id, { entryAppId })
        publishEpoch(existing.id)
      }
      return store.getEpochById(existing.id)!
    }

    const epoch: TeamEpoch = {
      id: randomUUID(),
      teamId,
      startedAt: Date.now(),
      endedAt: null,
      endReason: null,
      summary: null,
      lifecycle: 'conversation',
      chatKey,
      title: title?.trim() || null,
    }
    store.insertEpoch(epoch, 'event')
    if (createdBy || entryAppId) store.updateWorkItem(epoch.id, { ...(createdBy ? { createdBy } : {}), ...(entryAppId ? { entryAppId } : {}) })
    // Creating a conversation does not start execution or occupy the automatic-run guard.
    publishEpoch(epoch.id)
    emitTeamUpdated(teamId)
    console.log(`${LOG_TAG} ensureConversationEpoch: team=${teamId} chat=${chatKey} epoch=${epoch.id} (new)`)
    return epoch
  }

  function renameConversationEpoch(teamId: string, epochId: string, title: string | null): void {
    const epoch = store.getEpochById(epochId)
    if (!epoch || epoch.teamId !== teamId) return
    store.renameEpoch(epochId, title?.trim() || null)
    publishEpoch(epochId)
    emitTeamUpdated(teamId)
    console.log(`${LOG_TAG} renameConversationEpoch: team=${teamId} epoch=${epochId}`)
  }

  function maybeAutoNameConversation(teamId: string, epochId: string, fromHuman: boolean, message: string): string | undefined {
    const epoch = store.getEpochById(epochId)
    // Only a still-untitled NATIVE conversation gets auto-named. Member/IM chats
    // already derive their label (member name / chat name); runs use a summary.
    if (
      !epoch ||
      epoch.teamId !== teamId ||
      epoch.lifecycle !== 'conversation' ||
      epoch.title ||
      !epoch.chatKey ||
      !isNativeConversationChatKey(epoch.chatKey)
    ) {
      return
    }
    // A conversation is named after what the PERSON said. Which member received
    // it is irrelevant — the user picks who to talk to, so keying on the lead
    // named threads started with anyone else after the first teammate envelope
    // reached the lead, i.e. "[Team message from …]".
    if (!fromHuman) return
    const title = deriveConversationTitle(message)
    if (!title) return
    store.renameEpoch(epochId, title)
    publishEpoch(epochId)
    emitTeamUpdated(teamId)
    console.log(`${LOG_TAG} auto-named conversation: team=${teamId} epoch=${epochId} title="${title}"`)
    return title
  }

  /**
   * Business outcome of a sealed run (P0-4): failure beats everything, a still-
   * waiting decision beats deliverables, deliverables beat "nothing to do".
   */
  function classifyRunOutcome(teamId: string, epochId: string, endReason: EpochEndReason): EpochOutcome {
    if (endReason === 'error' || endReason === 'timeout') return 'failed'
    const waiting =
      (escalationWaiters.get(epochId)?.size ?? 0) > 0 ||
      listWorkMembers(store, teamId, epochId).some((m) => deps.hasPendingEscalation?.(m.appId, teamId, epochId))
    if (waiting) return 'escalation'
    const produced =
      store.listTasksByEpoch(teamId, epochId).some((t) => t.resultRef) ||
      store.listFindingsByEpoch(teamId, epochId).some((f) => f.ref)
    return produced ? 'output' : 'no_action'
  }

  /** The outcome an end reason classifies to; null for a conversation epoch. */
  function classifyEpochOutcome(
    teamId: string,
    epoch: TeamEpoch,
    endReason: EpochEndReason
  ): EpochOutcome | null {
    return epoch.lifecycle === 'run' ? classifyRunOutcome(teamId, epoch.id, endReason) : null
  }

  /** Seal execution and release sessions while retaining task identity and history. */
  async function archiveEpoch(
    teamId: string,
    epochId: string,
    endReason: EpochEndReason,
    summary: string | null,
    outcome: EpochOutcome | null
  ): Promise<void> {
    const endedAt = Date.now()
    store.endEpoch(epochId, endedAt, endReason, summary, outcome)
    publishEpoch(epochId)
    try { deps.onEpochEnded?.({ teamId, epochId, endedAt, endReason, outcome }) } catch {
      console.warn(`${LOG_TAG} Epoch end observation failed: team=${teamId} epoch=${epochId}`)
    }
    await finishArchive(teamId, epochId, endReason)
  }

  async function finishArchive(teamId: string, epochId: string, endReason: EpochEndReason): Promise<void> {
    await closeEpochResources(teamId, epochId)

    try {
      deps.onEpochArchived?.(teamId, epochId, endReason)
    } catch (err) {
      console.error(`${LOG_TAG} onEpochArchived observer failed:`, err)
    }
  }

  function closeEpochResources(teamId: string, epochId: string, options?: { disposing?: boolean }): Promise<void> {
    clearTimeout(idleTimers.get(epochId))
    idleTimers.delete(epochId)
    knownEpochs.get(teamId)?.delete(epochId)
    for (const key of remoteTurns.keys()) if (key.endsWith(`:${epochId}`)) remoteTurns.delete(key)
    for (const key of observedTurns.keys()) if (key.endsWith(`:${epochId}`)) observedTurns.delete(key)
    if (options?.disposing) for (const key of lastTimeouts.keys()) if (key.endsWith(`:${epochId}`)) lastTimeouts.delete(key)
    forgetRun(teamId, epochId)
    const pending = closingEpochs.get(epochId)
    if (pending) return pending
    // Disarm mailbox timers before any asynchronous teardown can yield.
    for (const [sessionKey, decisions] of liveDecisions) {
      if (!sessionKey.endsWith(`:${epochId}`)) continue
      liveDecisions.delete(sessionKey)
      for (const correlationId of decisions) settleDecision(correlationId, { kind: 'undelivered', reason: 'Task closed' })
    }
    for (const [correlationId, sessionKey] of decisionSessions) {
      if (sessionKey.endsWith(`:${epochId}`)) settleDecision(correlationId, { kind: 'undelivered', reason: 'Task closed' })
    }
    bus.resetEpoch(epochId)
    // Replication can reopen the same session keys while local admission is fenced.
    const sealed = options?.disposing ? null : store.getEpochById(epochId)
    function checkSeal(epoch: TeamEpoch | null): void {
      if (sealed?.teamId === teamId && (sealed.endedAt !== null || sealed.workItem?.status === 'completed') &&
          (epoch?.teamId !== teamId || epoch.endedAt !== sealed.endedAt || epoch.endReason !== sealed.endReason ||
            (sealed.workItem?.status === 'completed' && epoch.workItem?.status !== 'completed'))) {
        throw new Error(`Task changed during cleanup: team=${teamId} epoch=${epochId}`)
      }
    }
    const closing = Promise.resolve().then(async () => {
      const epoch = store.getEpochById(epochId)
      checkSeal(epoch)
      // Disposal callers have already awaited descendants; normal task closure owns them here.
      if (!options?.disposing && epoch?.teamId === teamId && (epoch.endReason === 'cleared' || epoch.workItem?.status === 'completed')) {
        try { await deps.closePrivateCollaborations?.(teamId, epochId) }
        catch (error) {
          console.error(`${LOG_TAG} Private assistant teardown failed: team=${teamId} epoch=${epochId}`, error)
          throw error
        }
      }
      const failures: unknown[] = []
      for (const member of listWorkMembers(store, teamId, epochId)) {
        if (sealed) checkSeal(store.getEpochById(epochId))
        try {
          await session.closeTeamSession(member.appId, teamId, epochId)
        } catch (error) {
          failures.push(error)
          console.error(`${LOG_TAG} closeTeamSession failed: team=${teamId} epoch=${epochId} app=${member.appId}`, error)
        }
      }
      if (failures.length) throw new AggregateError(failures, 'Some team sessions could not be closed. Their work was retained.')
    }).then(() => withdrawDecisions(true), error => {
      try { withdrawDecisions(false) }
      catch (withdrawalError) {
        console.error(`${LOG_TAG} Decision withdrawal failed: team=${teamId} epoch=${epochId}`, withdrawalError)
        throw new AggregateError([error, withdrawalError], 'Task cleanup and decision withdrawal failed.')
      }
      throw error
    }).finally(() => { closingEpochs.delete(epochId) })

    function withdrawDecisions(resourcesClosed: boolean): void {
      const epoch = store.getEpochById(epochId)
      if (resourcesClosed) checkSeal(epoch)
      if (epoch?.teamId !== teamId) return
      // A failed disposal can leave work open. A persisted business end still withdraws its decisions.
      const terminal = epoch.endReason === 'cleared' || epoch.workItem?.status === 'completed'
      if (!terminal && !options?.disposing) return
      if (!resourcesClosed && (!terminal || epoch.endedAt === null)) return
      escalationWaiters.delete(epochId)
      deps.onTaskClosed?.(teamId, epochId)
    }

    closingEpochs.set(epochId, closing)
    return closing
  }

  function recordParticipation(epoch: TeamEpoch): void {
    if (epoch.lifecycle !== 'run' || epoch.firstHumanTurnAt != null || !store.markRunHumanTurn(epoch.id, Date.now())) return
    // A reopening turn publishes the stamp together with the open state, never the old seal.
    if (epoch.endedAt === null && epoch.workItem?.status !== 'completed') {
      publishEpoch(epoch.id)
      emitTeamUpdated(epoch.teamId)
    }
  }

  function noteLiveHumanInput(teamId: string, epochId: string): void {
    const epoch = store.getEpochById(epochId)
    if (!epoch || epoch.teamId !== teamId || closingEpochs.has(epochId) || epoch.endedAt !== null || epoch.workItem?.status === 'completed') {
      console.warn(`${LOG_TAG} Ignored live participation for missing or closed task: team=${teamId} epoch=${epochId}`)
      return
    }
    recordParticipation(epoch)
  }

  function noteEpochTurn(teamId: string, epochId: string, fromHuman = false, options?: { ambient?: boolean }): boolean {
    const epoch = store.getEpochById(epochId)
    if (!epoch || epoch.teamId !== teamId) return false
    if (closingEpochs.has(epochId) || epoch.endReason === 'cleared' || (epoch.workItem?.status === 'completed' && !fromHuman)) {
      console.warn(`${LOG_TAG} Rejected turn for closed task: team=${teamId} epoch=${epochId}`)
      return false
    }
    // An hourly check would otherwise pull its conversation to the top of every list, every hour.
    if (!options?.ambient) store.touchEpoch(epochId, Date.now())
    // A run a person has written into joins their conversations from then on,
    // on every node: the stamp travels with the epoch row.
    if (fromHuman) recordParticipation(epoch)
    const reopeningTask = epoch.workItem?.status === 'completed'
    if (reopeningTask) store.updateWorkItem(epochId, { status: 'open' })
    // Resume activity without changing the identity of this work.
    observeEpoch(teamId, epochId)
    if (epoch.lifecycle === 'run') claimRun(teamId, epochId)
    if (epoch.endedAt === null && !reopeningTask) {
      if (epoch.lifecycle === 'run') refreshRunProjection(teamId)
      return true
    }
    store.reopenEpoch(epochId)
    if (epoch.lifecycle === 'run') refreshRunProjection(teamId, false)
    publishEpoch(epochId)
    emitTeamUpdated(teamId)
    console.log(`${LOG_TAG} noteEpochTurn resumed: team=${teamId} epoch=${epochId}`)
    return true
  }

  /** Stop exactly the named work context; another run or conversation is never substituted. */
  async function sealEpochById(
    teamId: string,
    epochId: string,
    endReason: EpochEndReason,
    summary: string | null
  ): Promise<void> {
    const epoch = store.getEpochById(epochId)
    if (!epoch || epoch.teamId !== teamId) return
    if (epoch.endedAt !== null && endReason === 'stopped') return

    console.log(`${LOG_TAG} sealEpochById: team=${teamId} epoch=${epochId} reason=${endReason}`)
    if (epoch.endedAt !== null && epoch.endReason === endReason && (endReason === 'completed' || endReason === 'ended')) {
      await finishArchive(teamId, epochId, endReason)
    } else {
      await archiveEpoch(teamId, epochId, endReason, summary, classifyEpochOutcome(teamId, epoch, endReason))
    }
    releaseRunActivity(teamId, epochId)
  }

  /** Release one run from the activity projection; other concurrent runs remain represented. */
  function releaseRunActivity(teamId: string, epochId: string): void {
    forgetRun(teamId, epochId)
    refreshRunProjection(teamId)
  }

  async function sealEpoch(
    teamId: string,
    endReason: EpochEndReason,
    summary?: string | null
  ): Promise<void> {
    const team = store.getTeamById(teamId)
    if (!team) {
      console.warn(`${LOG_TAG} sealEpoch: team not found ${teamId}`)
      return
    }
    const epochs = store.listOpenEpochs(teamId).filter(epoch => epoch.lifecycle === 'run')
    for (const epoch of epochs) await sealEpochById(teamId, epoch.id, endReason, summary ?? null)
    refreshRunProjection(teamId)
  }

  function notifyRunStateChanged(teamId: string): void {
    if (!onRunStateChanged) return
    try {
      onRunStateChanged(teamId)
    } catch (err) {
      console.error(`${LOG_TAG} onRunStateChanged observer failed:`, err)
    }
  }

  /**
   * Seal a single conversation epoch (e.g. an IM chat cleared by the user). Does
   * not affect team.currentEpochId/status — conversation epochs never owned it.
   */
  async function sealConversationEpoch(
    teamId: string,
    epochId: string,
    endReason: EpochEndReason = 'stopped',
    summary?: string | null
  ): Promise<void> {
    if (endReason === 'completed' || endReason === 'ended' || endReason === 'cleared') escalationWaiters.delete(epochId)
    await sealEpochById(teamId, epochId, endReason, summary ?? null)
  }

  function activeRunEpochId(teamId: string): string | null {
    const team = store.getTeamById(teamId)
    if (!team) return null
    // A joined office does not run the office's runs — its members' turns execute
    // on their owners — so for it the replicated pointer is not a cache but the
    // only live signal this node can have.
    if (team.hostNodeId != null) return team.status === 'running' || team.status === 'waiting_user' ? team.currentEpochId ?? null : null
    const tracked = activeRunEpochs.has(teamId)
    for (const epochId of activeRunEpochs.get(teamId) ?? []) {
      const epoch = store.getEpochById(epochId)
      if (!epoch || epoch.endedAt !== null || (!occupiedEpoch(teamId, epochId) && !waitingInEpoch(teamId, epochId))) forgetRun(teamId, epochId)
    }
    if (tracked) refreshRunProjection(teamId)
    return activeRunEpochs.get(teamId)?.values().next().value ?? null
  }

  /** Only a persisted active pointer identifies interrupted execution. Quiet open history is preserved. */
  async function recoverInterruptedRuns(): Promise<number> {
    let sealed = 0
    for (const team of store.listTeams()) {
      // A joined office mirrors a run performed on another node: its epoch is
      // open because its owner is still running it. Only the node that hosts the
      // office may decide that one of its own runs is over.
      if (team.hostNodeId != null) continue

      const epoch = team.currentEpochId ? store.getEpochById(team.currentEpochId) : null
      if (epoch && activeRunEpochs.get(team.id)?.has(epoch.id)) continue
      if (epoch?.teamId === team.id && epoch.endedAt === null && epoch.lifecycle === 'run' && waitingInEpoch(team.id, epoch.id)) {
        claimRun(team.id, epoch.id)
        refreshRunProjection(team.id)
        continue
      }
      if (epoch?.teamId === team.id && epoch.endedAt === null && epoch.lifecycle === 'run') {
        console.log(
          `${LOG_TAG} recoverInterruptedRuns: sealing team=${team.id} epoch=${epoch.id} ` +
          `(open since ${new Date(epoch.startedAt).toISOString()})`
        )
        await archiveEpoch(
          team.id,
          epoch.id,
          'error',
          epoch.summary ?? INTERRUPTED_SUMMARY,
          epoch.outcome ?? classifyEpochOutcome(team.id, epoch, 'error')
        )
        sealed++
      }
      // A pointer with no open epoch behind it is stale in the same way, and just
      // as capable of reading "running" at a team that is doing nothing.
      if (team.currentEpochId) releaseRunActivity(team.id, team.currentEpochId)
    }
    if (sealed > 0) {
      console.log(`${LOG_TAG} recoverInterruptedRuns: sealed ${sealed} interrupted run(s)`)
    }
    return sealed
  }

  // ── Report sink ───────────────────────────────────────────────────────────

  function captureReport(correlationId: string, outcome: TurnCompletion): void {
    capturedEscalations.set(correlationId, outcome)
  }

  function noteMemberTurnStarted({ appId, teamId, epochId, correlationId }: { appId: string; teamId: string; epochId: string; correlationId?: string }): void {
    observeEpoch(teamId, epochId)
    const key = buildTeamSessionKey(appId, teamId, epochId)
    if (lastTimeouts.get(key)?.correlationId !== correlationId) lastTimeouts.delete(key)
    observedTurns.set(key, correlationId)
    notifyWorkChanged(teamId, epochId)
  }

  function getActiveEpochIds(teamId: string): ReadonlySet<string> {
    const result = new Set<string>()
    for (const key of new Set([...busTurns, ...remoteTurns.keys(), ...observedTurns.keys()])) {
      const parsed = parseTeamSessionKey(key)
      if (parsed?.teamId === teamId) result.add(parsed.epochId)
    }
    return result
  }

  function noteMemberTurnEnded({ appId, teamId, epochId, correlationId, fate }: { appId: string; teamId: string; epochId: string; correlationId?: string; fate?: MemberTurnFate }): void {
    const sessionKey = buildTeamSessionKey(appId, teamId, epochId)
    if (observedTurns.has(sessionKey) && observedTurns.get(sessionKey) !== correlationId) return
    observedTurns.delete(sessionKey)
    const decisions = liveDecisions.get(sessionKey)
    liveDecisions.delete(sessionKey)
    const outcome: TurnCompletion = fate?.kind === 'error' ? { kind: 'error', message: fate.message }
      : fate?.kind === 'stopped' ? { kind: 'error', message: 'Stopped by the owner' }
      : fate?.kind === 'timeout' ? { kind: 'timeout' }
      : fate?.kind === 'never_ran' ? { kind: 'undelivered', reason: fate.reason }
      : { kind: 'result', content: '' }
    for (const correlationId of decisions ?? []) settleDecision(correlationId, outcome)
    if (busTurns.has(sessionKey)) return
    setImmediate(() => {
      try { settleEpochActivity(teamId, epochId) }
      catch (error) { console.warn(`${LOG_TAG} Direct work settlement failed: team=${teamId} epoch=${epochId}`, error) }
    })
  }

  // ── Prompt context ──────────────────────────────────────────────────────────

  function buildPromptContext(teamId: string, selfAppId: string, epochId: string): TeamPromptContext | null {
    const team = store.getTeamById(teamId)
    if (!team) return null
    const self = getWorkMember(store, teamId, epochId, selfAppId)
    if (!self) return null

    const roster = store.listMembersByTeam(teamId)
      .filter((m) => m.appId !== selfAppId && !('isTemporary' in m) && (!team.ephemeral || !m.aiProvisioned || m.isSystemCoordinator))
      .map((m) => {
        const remote = isRemoteMember(m)
        const description = deps.getMemberDescription?.(m.appId)?.trim()
        return {
          appId: m.appId,
          memberName: m.memberName,
          role: m.role,
          // Omitted rather than nulled when there is nothing to say, so the
          // renderer never has to decide whether a blank line means anything.
          ...(description ? { description } : {}),
          duty: m.duty ?? null,
          isLead: m.isLead,
          contactable:
            team.collabMode === 'free' || isWorkEdgeAllowed(store, teamId, epochId, selfAppId, m.appId)
              || isWorkEdgeAllowed(store, teamId, epochId, m.appId, selfAppId),
          owner: remote ? m.ownerDisplayName ?? 'a teammate' : null,
          sameMachine: !remote,
        }
      })

    const epoch = store.getEpochById(epochId)
    return {
      teamName: team.name,
      goal: team.goal,
      taskTitle: !team.ephemeral && epoch ? (epoch.workItem?.title || epoch.title || '').trim() : undefined,
      temporaryCollaboration: team.ephemeral === true,
      collabMode: team.collabMode,
      escalationRouting: team.escalationRouting,
      selfMemberName: self.memberName,
      selfRole: self.role,
      selfDuty: self.duty ?? null,
      selfIsLead: self.isLead,
      // Both halves are needed: a team that is merely temporary does not make a
      // member disposable — one the person installed themselves survives its
      // end (only AI-provisioned apps are cleaned up on dissolve).
      selfIsDisposable: ('isTemporary' in self && self.isTemporary) || (team.ephemeral === true && self.aiProvisioned),
      roster,
      teamFolder: deps.teamFolders?.forMember(teamId, epochId, selfAppId) ?? null,
      chatKey: epoch?.chatKey ?? null,
    }
  }

  // ── Live member status ─────────────────────────────────────────────────────

  /**
   * What every status surface asks, and deliberately NOT `isBusy`.
   *
   * `isBusy` answers "is a turn streaming" — that is the gate's own input, and
   * it must stay that narrow or the gate would consult itself. A member whose
   * slot is reserved but whose turn has not registered yet is equally
   * unavailable: messages to it queue, periodic checks skip it. Reporting it as
   * idle is what let a stuck session look like a free one, which is how one lead
   * ended up running in two places at once.
   */
  function isSessionOccupied(sessionKey: string): boolean {
    return busTurns.has(sessionKey) || remoteTurns.has(sessionKey) || bus.isSessionOccupied(sessionKey)
  }

  function getMemberStatus(appId: string): TeamMemberRuntimeStatus {
    const memberships = store.listMembersByAppId(appId)
    const participant = store.participants?.getById(appId)
    if (participant) memberships.push(participant)
    for (const m of memberships) {
      // Awaiting a user decision takes precedence over working/idle — and it
      // SURVIVES a run seal (P0-5): the persisted activity entry is the truth,
      // the in-memory waiter set the live-window mirror (covers sealed epochs).
      // The owner's own record first: it is the only machine that can see the
      // question, and this is what the authority projects to everyone else.
      if (m.awaitingDecision) return 'waiting_user'
      if (deps.hasPendingEscalation?.(appId, m.teamId)) return 'waiting_user'
      for (const [epochId, waiters] of escalationWaiters) {
        if (waiters.has(appId) && store.getEpochById(epochId)?.teamId === m.teamId) {
          return 'waiting_user'
        }
      }
      // A member working ANY open epoch — a run OR a conversation — is lit
      // (P0-2). Previously only the run epoch counted, so a member serving an
      // IM chat looked idle on the board.
      for (const epochId of knownEpochs.get(m.teamId) ?? []) {
        if (isSessionOccupied(buildTeamSessionKey(appId, m.teamId, epochId))) {
          return 'working'
        }
      }
    }
    return 'idle'
  }

  /**
   * Is anyone in this office actively serving a turn right now?
   *
   * The team list needs this one boolean per office, and asking
   * `getMemberStatus` member by member re-reads the roster and the open epochs
   * once per member. This walks the office's epochs once, so the list stays
   * flat in the number of members — a 22-member office costs the same as a
   * 3-member one.
   *
   * Deliberately the same occupancy question `getMemberStatus` asks, so the
   * card and the member avatars can never disagree about who is working.
   */
  function hasWorkingMember(teamId: string): boolean {
    for (const epochId of knownEpochs.get(teamId) ?? []) {
      for (const member of listWorkMembers(store, teamId, epochId)) {
        if (isSessionOccupied(buildTeamSessionKey(member.appId, teamId, epochId))) return true
      }
    }
    return false
  }

  /**
   * The epochs a task list marks as active, read the way the team service's
   * conversation list reads them on the hosting node: turns in flight, working
   * temporary collaborators, and members holding a session on the epoch.
   */
  function activeEpochIds(teamId: string): string[] {
    const active = new Set(getActiveEpochIds(teamId))
    for (const [epochId, state] of store.getParticipantWorkStates?.(teamId) ?? []) if (state.active) active.add(epochId)
    for (const epochId of knownEpochs.get(teamId) ?? []) {
      if (listWorkMembers(store, teamId, epochId).some(member => isSessionOccupied(buildTeamSessionKey(member.appId, teamId, epochId)))) active.add(epochId)
    }
    return [...active]
  }

  /**
   * The office's status as a viewer can observe it, and the ONLY place that
   * rule lives — the list read and every pushed update both come through here,
   * so a card can never disagree with the update that refreshed it.
   *
   * The stored status tracks the office's own orchestrated run. A member
   * working outside one (its own schedule, a 1:1 chat, an IM turn) left the
   * office reading idle while that member's avatar was visibly running. Live
   * occupancy only ever answers "is anyone working"; the stored status still
   * owns what a live read cannot see (a decision owed, a failed run), so
   * anything other than idle wins over it.
   */
  function observableStatus(teamId: string): TeamStatus {
    const stored = store.getTeamById(teamId)?.status ?? 'idle'
    if (stored !== 'idle') return stored
    return hasWorkingMember(teamId) ? 'running' : 'idle'
  }

  /** Every open epoch this member is actively serving, with a human label (P0-2). */
  function getMemberBusy(appId: string, teamId: string): RosterBusyEntry[] {
    const out: RosterBusyEntry[] = []
    for (const epochId of knownEpochs.get(teamId) ?? []) {
      const epoch = store.getEpochById(epochId)
      if (!epoch || !isSessionOccupied(buildTeamSessionKey(appId, teamId, epoch.id))) continue
      out.push({
        epochId: epoch.id,
        kind: epoch.lifecycle,
        // Proper-noun labels only; category fallbacks (e.g. "Run") stay in the
        // renderer where translation lives.
        label:
          epoch.lifecycle === 'conversation'
            ? deriveConversationLabel(store, epoch, deps.describeChatKey)
            : '',
      })
    }
    return out
  }

  // ── Internal helpers ──────────────────────────────────────────────────────────

  function memberName(teamId: string, appId: string, epochId: string): string {
    const member = getWorkMember(store, teamId, epochId, appId)
    return member ? teamMemberAddress(member) : appId
  }

  /**
   * Absent `changed` tells listeners to reload everything. A member-status pulse
   * says 'status' + 'work' and carries the epochs being served, so a task list
   * marks its rows in place instead of reading the team again every few hundred
   * milliseconds; membership, board and run history are untouched by it.
   */
  function emitTeamUpdated(teamId: string, changed?: TeamUpdatedChange[]): void {
    const team = store.getTeamById(teamId)
    // `team.status` is the persisted run status; `liveStatus` is what the card
    // shows. Without it a push would reset a working office back to idle, since
    // the row it carries knows nothing about turns run outside its own run.
    const payload: TeamUpdatedEvent = team
      ? {
        teamId, team, liveStatus: observableStatus(teamId), ...(changed ? { changed } : {}),
        // Only the hosting node runs the work it lists; a joined node reads the host's
        // projection, so its pulse carries no list and listeners reload instead.
        ...(changed?.includes('work') && team.hostNodeId == null ? { activeEpochIds: activeEpochIds(teamId) } : {}),
      }
      : { teamId, removed: true }
    broadcastToAll(TEAM_EVENTS.updated, payload as unknown as Record<string, unknown>)
    sendToRenderer(TEAM_EVENTS.updated, payload)
  }

  function escalateToUserSystem(teamId: string, message: string, epochId?: string): void {
    const epoch = epochId ? store.getEpochById(epochId) : null
    const payload = {
      teamId,
      epochId: epoch?.id ?? null,
      system: true,
      message,
    }
    broadcastToAll('app:escalation:new', { teamId, epochId: epoch?.id ?? null, system: true, question: message })
    sendToRenderer('app:escalation:new', { teamId, epochId: epoch?.id ?? null, system: true, question: message })
    broadcastToAll(TEAM_EVENTS.updated, { teamId, ...(store.getTeamById(teamId) ? { team: store.getTeamById(teamId)! } : {}) })
    console.warn(`${LOG_TAG} escalateToUser: team=${teamId} ${message}`, payload)
  }

  return {
    wakeTarget,
    deliverMidTurn,
    deliverRemote: ({ sessionKey, envelope, trigger, coalescingKey, onCompletion }) => {
      const message = renderEnvelope(envelope, trigger)
      let completed = false
      const ticket = Symbol()
      const settle = (outcome: TurnCompletion, receiptWaitMs?: number) => {
        if (completed) {
          console.warn(`${LOG_TAG} Duplicate remote completion ignored: session=${sessionKey}`)
          return
        }
        completed = true
        const pending = remoteTurns.get(sessionKey)
        pending?.delete(ticket)
        if (!pending?.size) remoteTurns.delete(sessionKey)
        if (receiptWaitMs) reportReceiptWait(envelope, trigger, receiptWaitMs)
        else if (outcome.kind === 'undelivered') {
          reportNeverRan({ sessionKey, appId: envelope.toAppId, teamId: envelope.teamId, epochId: envelope.epochId, envelope, trigger, reason: outcome.reason })
        }
        onCompletion(receiptWaitMs ? { kind: 'timeout' } : outcome)
        settleEpochActivity(envelope.teamId, envelope.epochId)
      }
      const accepted = session.deliverRemoteMessage?.({
        appId: envelope.toAppId,
        spaceId: session.getMemberSpaceId(envelope.toAppId, envelope.teamId, envelope.epochId) ?? envelope.toAppId,
        message,
        recordedMessages: [recordDelivery({ envelope, trigger }, message)],
        conversationId: sessionKey,
        teamContext: trigger,
        coalescingKey,
        onCompletion: settle,
        onReceiptWait: ms => settle({ kind: 'timeout' }, ms),
        onLateReceipt: lateReceipt(envelope.teamId, envelope.epochId, envelope.toAppId, trigger),
      })
      if (accepted && !completed) {
        let pending = remoteTurns.get(sessionKey)
        if (!pending) remoteTurns.set(sessionKey, pending = new Set())
        pending.add(ticket)
        notifyWorkChanged(envelope.teamId, envelope.epochId)
        observeEpoch(envelope.teamId, envelope.epochId)
        if (store.getEpochById(envelope.epochId)?.lifecycle === 'run') claimRun(envelope.teamId, envelope.epochId)
        refreshRunProjection(envelope.teamId)
      }
      return accepted
    },
    wakeForCheck,
    isBusy,
    isSessionOccupied,
    hasPendingWork: occupiedEpoch,
    startEpoch,
    ensureConversationEpoch,
    renameConversationEpoch,
    maybeAutoNameConversation,
    noteEpochTurn,
    noteLiveHumanInput,
    closeEpochResources,
    activeRunEpochId,
    recoverInterruptedRuns,
    sealEpoch,
    sealConversationEpoch,
    noteMemberTurnStarted,
    noteMemberTurnEnded,
    notePendingWorkChanged: settleEpochActivity,
    captureReport,
    buildPromptContext,
    getMemberStatus,
    isMemberWorking: (appId: string) => workingMembers.has(appId),
    getObservableStatus: observableStatus,
    getMemberBusy,
    getLastTurnTimeout: (teamId, epochId, appId) => lastTimeouts.get(buildTeamSessionKey(appId, teamId, epochId)),
    getActiveEpochIds,
    noteMemberStatusChanged: notifyMemberStatusChanged,
    noteChecksChanged: (teamId: string) => emitTeamUpdated(teamId, ['board', 'conversations']),
    reconcileAwaitingDecision,
    resumeFromEscalation,
  }
}

// ── Timeout wrapper ─────────────────────────────────────────────────────────

class TurnTimeoutError extends Error {
  constructor() {
    super('Team turn timed out')
    this.name = 'TurnTimeoutError'
  }
}

/**
 * Rejects with TurnTimeoutError after `ms` if `promise` has not settled.
 * The caller (wakeTarget) is responsible for tearing down the underlying
 * turn on timeout — this wrapper only stops waiting for it.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, mayExpire: () => boolean): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // A drain after a person's stop or an already-settled round owes its original outcome.
    const timer = setTimeout(() => { if (mayExpire()) reject(new TurnTimeoutError()) }, ms)
    if (typeof timer.unref === 'function') timer.unref()
    promise.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      }
    )
  })
}

function describeBreach(reason: CircuitBreachEvent['reason']): string {
  switch (reason) {
    case 'maxMessages':
      return 'it reached the message limit for one run'
    case 'maxForwardDepth':
      return 'it reached the limit for consecutive replies between teammates'
    case 'turnReportFlood':
      return 'it woke the lead with turn-end reports far more than normal'
    default:
      return 'a safety limit was reached'
  }
}
