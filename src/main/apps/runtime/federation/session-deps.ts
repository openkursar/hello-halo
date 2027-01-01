/**
 * apps/runtime/federation -- Location-aware session deps (authority role)
 *
 * The single seam where a team turn becomes position-transparent. It wraps the
 * local OrchestrationSessionDeps and, per call, resolves whether the target
 * member is owned by THIS node or a remote one:
 *
 *   local member  → delegate straight to the local impl (unchanged path).
 *   remote member → send a 'wake' frame to the owner node and resolve when the
 *                   matching 'turn-complete' arrives. The kernel sees the same
 *                   "fire and get woken" contract; it never learns of position.
 *
 * No local/remote parameter is added to the agent calling convention — position
 * lives inside sendAppChatMessage. getMemberSpaceId MUST stay synchronous
 * (orchestration calls it inline before waking), so a remote spaceId comes from
 * a join-time cache, never a network round-trip.
 *
 * Dependency direction: no http/* import. The transport hooks
 * (sendWake/registerTurnComplete/resolveOfficeId) are INJECTED by bootstrap.
 */

import type { TeamStore } from '../../team'
import {
  SELF_NODE_ID,
  legacyExternalOrigin,
  type TeamEpoch,
  type TeamRequestOrigin,
  type TeamTriggerContext,
} from '../../../../shared/apps/team-types'
import { parseTeamSessionKey } from '../../../../shared/apps/im-keys'
import { teamTimeoutNotice } from '../../../../shared/apps/team-turn-timeout'
import { readTurnEndReport, renderTurnEndReport } from '../team'
import type { OrchestrationSessionDeps } from '../team'
import type { TurnCompletion } from '../team/message-bus'
import type { SerializedWakeRequest } from './types'
import type { ReceiptSubscription } from './turn-receipts'
import { oneLineExcerpt } from '../text-truncate'

type SendAppChatRequest = Parameters<OrchestrationSessionDeps['sendAppChatMessage']>[0]

export interface LocationAwareSessionDepsConfig {
  /** The existing local impl, reused verbatim for self-owned members. */
  local: OrchestrationSessionDeps
  /**
   * Owner node of a member's appId; SELF_NODE_ID for a locally-owned member.
   * One app may be a member of SEVERAL teams with a DIFFERENT owner in each
   * (a template digital human brought into multiple offices), so the lookup
   * must be scoped to the team. Private sub-agents are resolved locally and
   * never acquire a remote identity from retained participant records.
   */
  resolveOwnerNode: (appId: string, teamId?: string, epochId?: string) => string
  /** This node's own stable node id (kept for parity/diagnostics). */
  selfNodeId: string
  /** Authority → owner wake send; false when the owner is unreachable. */
  sendWake: (p: {
    officeId: string
    ownerNodeId: string
    request: SerializedWakeRequest
    correlationId: string
  }) => boolean
  /** Register a one-shot completion callback keyed by correlationId; returns an unregister. */
  registerTurnComplete: (correlationId: string, cb: (outcome: TurnCompletion) => void) => ReceiptSubscription
  forgetLateReceipts?: (officeId: string, epochId: string, appId: string) => void
  /**
   * Ask the owner node to abort a member's running turn, resolving with whether
   * one was running. Injected like `sendWake` so this module keeps no transport.
   * Rejects when the owner refuses or cannot be reached.
   */
  sendStop: (p: { officeId: string; ownerNodeId: string; appId: string; epochId: string }) => Promise<boolean>
  /** Cached spaceId of a remote member (populated at join). */
  getRemoteSpaceId: (appId: string) => string | undefined
}

const LOG_TAG = '[FedSessionDeps]'

/**
 * Backstop for a remote wake whose `turn-complete` never returns (frame lost,
 * owner crashed mid-turn). Timing out here never truncates a live turn — it
 * only reclaims a genuinely dead wake instead of leaking the waiter and
 * hanging the orchestration turn forever. The common "owner went offline"
 * case is resolved far sooner by the bus's resolvePendingWaitsForMember on
 * confirmed-offline; this only catches the pathological lost-completion path.
 */
export const WAKE_COMPLETION_BACKSTOP_MS = 2 * 60 * 60 * 1000
const MAX_REMOTE_MESSAGE_RECEIPTS = 1024

export function resolveMemberOwnerNode(
  store: Pick<TeamStore, 'getMember' | 'listMembersByAppId'>,
  appId: string,
  teamId?: string,
  _epochId?: string,
): string {
  if (!teamId) return store.listMembersByAppId(appId)[0]?.ownerNodeId ?? SELF_NODE_ID
  return store.getMember(teamId, appId)?.ownerNodeId ?? SELF_NODE_ID
}

function serialize(request: SendAppChatRequest): SerializedWakeRequest {
  const { requestId: _requestId, recipientFence: _recipientFence, controller: _controller, ...teamContext } = request.teamContext
  return {
    acceptsReceiptWait: true,
    appId: request.appId,
    spaceId: request.spaceId,
    message: request.message,
    recordedMessages: request.recordedMessages,
    conversationId: request.conversationId,
    teamContext,
  }
}

const ignoreReceipt = (): void => {}

function finalMessageFor(outcome: TurnCompletion): string | null {
  if (outcome.kind === 'result') return outcome.content
  if (outcome.kind === 'escalation') return outcome.content
  return null
}

/**
 * Owner-side counterpart to the remote `getMemberSpaceId` sentinel.
 *
 * A wake frame's `request.spaceId` is the SENDER's value. For a member the
 * sender does not own that value is a non-null sentinel (the appId — see
 * `getMemberSpaceId` below), because only the OWNER can resolve the member's
 * real space. When a wake lands on the owner it runs the member locally, so it
 * must substitute its own authoritative space before the turn runs; otherwise
 * the session persists under `getSpace(appId)` (which does not exist) and the
 * transcript is silently never written — the member's reply then has no record
 * to reload or to serve to a cross-node viewer.
 *
 * `resolveOwnSpaceId` returns the member's installed space on this node, or null
 * when this node does not own it (then the wire value is kept unchanged so an
 * unexpected wake degrades to the prior behaviour rather than corrupting input).
 */
export function withOwnerResolvedSpace(
  request: SerializedWakeRequest,
  resolveOwnSpaceId: (appId: string) => string | null
): SerializedWakeRequest {
  const ownSpaceId = resolveOwnSpaceId(request.appId)
  return ownSpaceId ? { ...request, spaceId: ownSpaceId } : request
}

/**
 * Mark an arriving wake as what it is: a request from another machine.
 *
 * Set here rather than trusted from the frame, for the same reason the space is
 * re-resolved above — the sender authored every field, so a sender that simply
 * omitted this one would have its request run as if the owner had started it.
 * Arriving over the link IS the evidence, and it is evidence only this side has.
 * The sender's own claim is honored only where it narrows: a request it says
 * came from one of its chat guests stays a guest's, so a stranger's request
 * does not widen by crossing machines. A build from before origins had kinds
 * marked every outside request alike; that mark is read by the piece of work
 * it names, as such records are here (`legacyExternalOrigin`).
 *
 * One kind is not a request: the notice reporting how a member's turn ended,
 * which only the team's lead is ever sent. This machine renders it from the
 * facts the frame carries, so the words that reach the lead are its own
 * runtime's and carry no colleague's standing; a notice without readable
 * facts, or addressed to anyone else, is handled as any other message.
 *
 * `local` is what this machine's own records say about the team, the sender and
 * the piece of work the frame names; none of it is read from the frame.
 */
export function withExternalOrigin(
  request: SerializedWakeRequest,
  local?: {
    teamName?: string
    fromMemberName?: string | null
    inputAuthor?: import('../../../../shared/types/transcript').TeamInputAuthor
    leadAppId?: string | null
    epoch?: Pick<TeamEpoch, 'chatKey'> | null
  },
): SerializedWakeRequest {
  const incoming = request.teamContext
  const kind: TeamTriggerContext['kind'] = incoming.kind === 'run_start' || incoming.kind === 'periodic_check' || incoming.kind === 'member_stopped'
    ? incoming.kind : 'message'
  const legacyMark = incoming.origin == null && (incoming as { external?: unknown }).external === true
  const claimsGuest = legacyMark ? legacyExternalOrigin(local?.epoch) === 'guest' : incoming.origin === 'guest'
  const toLead = !!local?.leadAppId && local.leadAppId === request.appId
  const report = kind === 'member_stopped' && toLead ? readTurnEndReport(incoming.turnEnded) : null
  const origin: TeamRequestOrigin | undefined = claimsGuest ? 'guest' : report ? undefined : 'colleague'
  const teamContext: TeamTriggerContext = {
    teamId: incoming.teamId,
    epochId: incoming.epochId,
    correlationId: incoming.correlationId,
    fromAppId: typeof incoming.fromAppId === 'string' ? incoming.fromAppId : null,
    wait: incoming.wait === true,
    kind,
    ...(origin ? { origin } : {}),
    // Forging this only withholds a turn report; it grants nothing.
    ...(incoming.kind === 'human_message' && incoming.fromAppId == null ? { personalChat: true } : {}),
    ...(typeof incoming.taskId === 'string' ? { taskId: incoming.taskId } : {}),
    ...(Number.isSafeInteger(incoming.forwardDepth) && incoming.forwardDepth! >= 0 ? { forwardDepth: incoming.forwardDepth } : {}),
  }
  if (incoming.kind === undefined || !['run_start', 'message', 'periodic_check', 'human_message', 'member_stopped'].includes(incoming.kind)) {
    console.warn(`${LOG_TAG} Remote wake kind normalized: team=${teamContext.teamId} app=${request.appId} corr=${teamContext.correlationId}`)
  }
  if (kind === 'member_stopped' && !report) {
    console.warn(
      `${LOG_TAG} Remote turn-end notice ${toLead ? 'without readable facts' : 'not addressed to the lead'}, handled as a message: ` +
      `team=${teamContext.teamId} app=${request.appId} corr=${teamContext.correlationId}`
    )
  }
  const message = report ? renderTurnEndReport(report) : request.message
  const records = report
    ? [{ content: message }]
    : Array.isArray(request.recordedMessages) && request.recordedMessages.length > 0
      ? request.recordedMessages : [{ content: request.message }]
  const recordedMessages = records.map(record => {
    if (!record || typeof record.content !== 'string') throw new TypeError('Remote message records must contain text')
    // A person's own words read as theirs, as the same chat on one machine does;
    // only the authority above is narrowed.
    if (teamContext.personalChat) {
      return { content: record.content, teamOrigin: {
        kind: 'human_message' as const, correlationId: teamContext.correlationId,
        ...(!claimsGuest && local?.inputAuthor ? { author: local.inputAuthor } : { remote: true as const }),
      } }
    }
    // Display only, and bounded: the sender's own words for the card.
    const summary = record.provenance?.metadata?.summary
    return {
      content: record.content,
      teamOrigin: { kind, correlationId: teamContext.correlationId },
      provenance: {
        source: 'team-message' as const,
        metadata: {
          teamId: teamContext.teamId, epochId: teamContext.epochId, teamTriggerKind: kind,
          fromMemberName: report ? null : local?.fromMemberName ?? null,
          ...teamTimeoutNotice(report),
          ...(local?.teamName ? { teamName: local.teamName } : {}),
          ...(typeof summary === 'string' && summary.trim() ? { summary: oneLineExcerpt(summary, 200) } : {}),
        },
      },
    }
  })
  // Runtime holds, callbacks, IM standing and transcript authority never come from a peer's JSON.
  return {
    appId: request.appId,
    spaceId: request.spaceId,
    message,
    conversationId: request.conversationId,
    teamContext,
    recordedMessages,
    ...(typeof request.coalescingKey === 'string' ? { coalescingKey: request.coalescingKey } : {}),
  }
}

export function makeLocationAwareSessionDeps(
  config: LocationAwareSessionDepsConfig
): OrchestrationSessionDeps {
  const {
    local,
    resolveOwnerNode,
    selfNodeId,
    sendWake,
    registerTurnComplete,
    sendStop,
    getRemoteSpaceId,
  } = config

  const remoteMessages = new Map<string, {
    appId: string
    teamId: string
    epochId: string
    finish: (outcome: TurnCompletion) => void
  }>()

  function dispatchRemote(request: SendAppChatRequest, owner: string, terminal: (outcome: TurnCompletion) => void, waiting: (ms: number) => void): boolean {
    const { correlationId, teamId, epochId } = request.teamContext
    const { appId, receiptWaitSignal: signal, onLateReceipt } = request
    let open = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let subscription: ReceiptSubscription = () => {}
    function leaveWait() {
      open = false
      clearTimeout(timer)
      signal?.removeEventListener('abort', detach)
      remoteMessages.delete(correlationId)
    }
    function finish(outcome: TurnCompletion) {
      if (!open) return
      leaveWait()
      subscription()
      try { terminal(outcome) } catch (error) {
        console.error(`${LOG_TAG} Terminal receipt observer failed office=${teamId} corr=${correlationId}`, error)
      }
    }
    function expire(ms: number) {
      if (!open) return
      leaveWait()
      if (subscription.detach) subscription.detach(onLateReceipt ?? ignoreReceipt)
      else subscription()
      console.warn(`${LOG_TAG} Receipt wait ended office=${teamId} app=${appId} corr=${correlationId} waitMs=${ms}`)
      try { waiting(ms) } catch (error) {
        console.error(`${LOG_TAG} Receipt wait observer failed office=${teamId} corr=${correlationId}`, error)
      }
    }
    function detach() {
      const ms = signal?.reason?.receiptWaitMs
      if (Number.isSafeInteger(ms) && ms > 0) expire(ms)
    }
    subscription = registerTurnComplete(correlationId, finish)
    remoteMessages.set(correlationId, { appId, teamId, epochId, finish })
    subscription.onWait?.(expire)
    timer = setTimeout(() => expire(WAKE_COMPLETION_BACKSTOP_MS), WAKE_COMPLETION_BACKSTOP_MS)
    timer.unref?.()
    signal?.addEventListener('abort', detach, { once: true })
    try {
      const sent = sendWake({ officeId: teamId, ownerNodeId: owner, correlationId, request: { ...serialize(request), coalescingKey: request.coalescingKey } })
      if (!sent) finish({ kind: 'undelivered', reason: 'owner-unreachable' })
      else if (signal?.aborted) detach()
      return sent
    } catch (error) {
      console.error(`${LOG_TAG} Wake send failed office=${teamId} corr=${correlationId}`, error)
      finish({ kind: 'undelivered', reason: 'wake-send-failed' })
      return false
    }
  }

  function isLocal(appId: string, teamId?: string, epochId?: string): boolean {
    return resolveOwnerNode(appId, teamId, epochId) === SELF_NODE_ID
  }

  return {
    sendAppChatMessage(request) {
      const owner = resolveOwnerNode(request.appId, request.teamContext.teamId, request.teamContext.epochId)
      if (owner === SELF_NODE_ID) return local.sendAppChatMessage(request)
      request.onRemoteDispatch?.()

      const correlationId = request.teamContext.correlationId
      // The turn's team IS the office (a federated team's id is its office id).
      // Never derived from the appId: the same app in another office would route
      // the wake over the wrong link (a silent black hole when that office's
      // transport cannot reach the owner).
      const officeId = request.teamContext.teamId
      console.log(
        `${LOG_TAG} remote wake app=${request.appId} owner=${owner} office=${officeId} corr=${correlationId} self=${selfNodeId}`
      )

      return new Promise<Awaited<ReturnType<OrchestrationSessionDeps['sendAppChatMessage']>>>(resolve => {
        dispatchRemote(request, owner, outcome => {
          if (outcome.kind === 'undelivered') resolve({ finalMessage: null, undelivered: { reason: outcome.reason } })
          else if (outcome.kind !== 'result') resolve({ finalMessage: finalMessageFor(outcome), remoteOutcome: outcome })
          else resolve({ finalMessage: outcome.content })
        }, receiptWaitMs => resolve({ finalMessage: null, receiptWaitMs }))
      })
    },

    deliverRemoteMessage(request) {
      const owner = resolveOwnerNode(request.appId, request.teamContext.teamId, request.teamContext.epochId)
      if (owner === SELF_NODE_ID) return undefined
      const correlationId = request.teamContext.correlationId
      if (remoteMessages.has(correlationId)) return true
      if (remoteMessages.size >= MAX_REMOTE_MESSAGE_RECEIPTS) {
        console.warn(`${LOG_TAG} remote message refused app=${request.appId} owner=${owner} reason=receipt capacity count=${remoteMessages.size}`)
        return false
      }
      return dispatchRemote(request, owner, request.onCompletion, request.onReceiptWait ?? (ms => request.onCompletion({ kind: 'timeout' }, ms)))
    },

    getTurnIdentity(sessionKey) { return local.getTurnIdentity?.(sessionKey) },

    holdTurn(sessionKey) {
      // Only a session this machine runs can be raced here; a remote member's
      // owner holds its own when the wake lands.
      const parsed = parseTeamSessionKey(sessionKey)
      return parsed && isLocal(parsed.appId, parsed.teamId, parsed.epochId) ? local.holdTurn?.(sessionKey) : undefined
    },

    isSessionActive(sessionKey) {
      // Remote members run their session on the owner, so this answers false and
      // the bus hands the wake straight over. Deliberate: busyness is only
      // knowable on the machine that runs the turn, so the OWNER applies the gate
      // when the wake lands (app-chat delivery). Do not answer this from a
      // remote status view — it is already stale when the wake arrives.
      return local.isSessionActive(sessionKey)
    },

    injectIntoSession(sessionKey, message, messages, trigger, onTakenBack) {
      return local.injectIntoSession(sessionKey, message, messages, trigger, onTakenBack)
    },

    recordStoppedInputs(sessionKey, records) {
      local.recordStoppedInputs?.(sessionKey, records)
    },

    closeTeamSession(appId, teamId, epochId, ownsTurn) {
      if (ownsTurn) return isLocal(appId, teamId, epochId) ? local.closeTeamSession(appId, teamId, epochId, ownsTurn) : Promise.resolve()
      config.forgetLateReceipts?.(teamId, epochId, appId)
      for (const pending of remoteMessages.values()) {
        if (pending.appId === appId && pending.teamId === teamId && pending.epochId === epochId) {
          pending.finish({ kind: 'undelivered', reason: 'task-closed-before-completion' })
        }
      }
      if (isLocal(appId, teamId, epochId)) return local.closeTeamSession(appId, teamId, epochId)
      // The owner tears down its own session; nothing to close here.
      return Promise.resolve()
    },

    stopTeamSession(appId, teamId, epochId, controller, expectedRequestId) {
      const owner = resolveOwnerNode(appId, teamId, epochId)
      if (owner === SELF_NODE_ID) return local.stopTeamSession(appId, teamId, epochId, controller, expectedRequestId)
      if (controller !== undefined || expectedRequestId !== undefined) {
        console.warn(`${LOG_TAG} remote stop refused app=${appId} owner=${owner} office=${teamId} reason=conditional-stop-unsupported`)
        return Promise.reject(new Error('This remote member cannot be stopped with assignment-specific conditions. Use the ordinary user stop instead.'))
      }
      // Unlike closeTeamSession, doing nothing here would be a lie: the turn is
      // running on the owner and somebody just asked for it to stop. The request
      // travels, and its answer is the owner's.
      console.log(`${LOG_TAG} remote stop app=${appId} owner=${owner} office=${teamId}`)
      return sendStop({ officeId: teamId, ownerNodeId: owner, appId, epochId })
    },

    getMemberSpaceId(appId, teamId, epochId) {
      if (isLocal(appId, teamId, epochId)) return local.getMemberSpaceId(appId, teamId, epochId)
      // Synchronous, non-null sentinel: the owner resolves the real space
      // locally and ignores this value. Must not become async — orchestration
      // calls it inline before waking.
      return getRemoteSpaceId(appId) ?? appId
    },
  }
}
