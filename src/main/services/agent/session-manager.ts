import { NativeSessionResumeError, isNativeSessionResumeError } from '../../../shared/types/engine-session'
import { prepareConversationContinuation, resolveConversationEngine } from './engine-routing'
import { prependEngineHandoff } from './engine-handoff'
import { isEngineId, type EngineId } from '../../../shared/types/engine'
import { bindSinkToEngine } from './turn-sink'
/**		      	    				  	  	  	 		 		       	 	 	         	 	    					 
 * Agent Module - Session Manager
 *
 * Manages V2 Session lifecycle including creation, reuse, cleanup,
 * and invalidation on config changes.
 *
 * V2 Session enables process reuse: subsequent messages in the same conversation
 * reuse the running CC process, avoiding process restart each time (cold start ~3-5s).
 */

import path from 'path'
import os from 'os'
import { randomUUID } from 'crypto'
import { app } from 'electron'
import { createSession, getActiveEngine } from './resolved-sdk'
import { isProjectMcpEnabled, onApiConfigChange, getCredentialsGeneration, type ApiConfigChange } from '../../foundation/config.service'
import { getConversation, getTemporaryChat } from '../conversation.service'
import { getProjectWorkingDir } from '../space.service'
import type { McpAppChange } from '../app-bridge'
import type {
  V2SDKSession,
  V2SessionInfo,
  SessionState,
} from './types'
import {
  getHeadlessElectronPath,
  getWorkingDir,
  getApiCredentialsForSelection,
  getDbMcpServers,
  buildInstalledMcpServers,
} from './helpers'
import { isImSessionKey, isSpaceConversationId } from '../../../shared/apps/im-keys'
import { purgeStaleMcpOAuth } from './mcp-auth-state'
import { onMcpServerRecovered } from './mcp-manager'
import { conversationProjectMcp, getProjectMcpMount, recordProjectMcpMount, type ProjectMcpConfig } from './project-mcp'
import { addProjectMcpServers, prepareProjectMcp } from './mcp/space-assembly'
import { emitAgentEvent } from './events'
import { registerProcess, unregisterProcess, getCurrentInstanceId } from '../health'
import { applyMcpToolChoices, captureToolsetExecutionOptions, resolveCredentialsForSdk, buildUserSessionSdkOptions, computeCredentialsFingerprint, computeSessionInputsFingerprint, delegatedModelPolicyFingerprint, getSdkSourceId } from './sdk-config'
import { applySessionHostEnvironment } from './session-host-env'
import { captureDelegatedModelContext, getSessionDelegatedModelContext } from './delegated-model'
import { resolveSpaceMemorySession } from './space-memory'
import { applySessionReasoningEffort, pickReasoningEffort } from './reasoning-effort'
import { startConsumer, type ConsumerHandle, type ConsumerContext } from './session-consumer'
import { createConversationSink } from './conversation-sink'
import { setSessionInvalidator, buildCreationTimeServers, publishToolsetContextMode, automaticToolsetsKey } from './toolsets/broker'
import type { ToolsetContextMode } from './toolsets/types'
import { IMAGE_SERVER_ID, MEDIA_SERVER_ID } from '../../../shared/apps/builtin-mcp'
import { bindMediaTurn } from './toolsets/media'
import { mediaAccess } from './media-tools'
import { bindImageTurn } from './toolsets/image'
import { getMcpContextAppIds, recordSessionMcpApps, usesOnDemandToolLoading } from './tool-discovery'
import { buildToolsetSection } from './toolsets/capability-index'
import { dropConversationState } from './toolsets/state'
import { applyGoalDraft } from './goal/draft'
import { resolveConversationKnowledgeBases, resolveConversationKnowledgeBaseIds } from './knowledge-context'
import { appendToSystemPrompt, buildKnowledgeSection } from './system-prompt'
import { assertWorkingDirCurrent } from './working-dir'
import { prepareStoredSession } from './stored-session'
import { forgetFreshHistory, hasConversationHistoryRegistration, noteHistoryAttachment, registerFreshHistory, protectResumedHistory, removeConversationHistory } from './conversation-history'
import type { KBReference } from '../../../shared/types/tlon'
import { getQuestionConversationsForSpace, rejectQuestionsForConversation, rejectQuestionsForSpace } from './permission-handler'
import {
  assertSpaceOperationCurrent, beginSpaceOperationMaintenance, getSpaceOperationConversationIds, hasSpaceOperations,
  recordMaintenanceCleanup, retainSpaceCleanup, runSpaceOperation, waitForSessionCleanup, withDrainTimeout, withConversationDeletion,
} from './space-maintenance'

/**
 * Mask a secret for a diagnostic log line: report presence + length only, never
 * the value. The session_env log exists to debug credential *wiring* (is a key
 * set, which base URL), for which length is enough — the raw key must never hit
 * the log file, which is user-readable and often shared in bug reports.
 */
function maskSecretForLog(value: string | undefined): string {
  return value ? `set(len=${value.length})` : 'unset'
}

// ============================================
// Session Maps
// ============================================

/**
 * Active sessions map: conversationId -> SessionState
 * Tracks in-flight requests with abort controllers and accumulated thoughts.
 * Used by headless callers (execute.ts). Consumer-based chat
 * conversations use the `consumers` map instead.
 */
export const activeSessions = new Map<string, SessionState>()

/**
 * V2 Sessions map: conversationId -> V2SessionInfo
 * Persistent sessions that can be reused across multiple messages
 */
export const v2Sessions = new Map<string, V2SessionInfo>()

/**
 * Stable fingerprint of what the session's Knowledge context actually is:
 * the RESOLVED knowledge-base set (ids that produced an injectable reference,
 * not the declared ids) plus the working directory. Compared against the value
 * captured at session creation to rebuild when they diverge.
 *
 * Resolved set, not declared ids: a session created while a KB is still
 * indexing resolves it to nothing — with declared ids the fingerprint would
 * never change when indexing completes, and the session would stay blind to
 * the KB forever. With the resolved set, the next turn after indexing sees a
 * different fingerprint and rebuilds (self-healing).
 *
 * workDir: a KB-chat turn runs in the KB's text/ directory while normal turns
 * run in the space directory. Without workDir in the fingerprint, alternating
 * turn kinds on one conversation would silently reuse a session rooted in the
 * wrong directory.
 */
function computeKnowledgeFingerprint(resolvedKbIds?: string[], workDir?: string): string {
  const ids = resolvedKbIds && resolvedKbIds.length > 0 ? [...resolvedKbIds].sort().join('|') : ''
  if (!ids && !workDir) return ''
  return `${ids}::${workDir ?? ''}`
}

/**
 * Rebuild a conversation's session so a toolset toggle takes effect: the new MCP
 * set is seeded at the next session creation via buildCreationTimeServers. Frozen
 * at creation and not covered by the credentials fingerprint, so a live session
 * must be torn down to pick it up. (Knowledge-base changes take a different path —
 * they ARE fingerprinted, see computeKnowledgeFingerprint — so they self-heal on
 * the next turn without an explicit call here.) Deferred when the consumer is
 * mid-turn or a legacy turn is in flight (rebuilds after the turn, like a
 * credential change); a no-op when no session exists yet, since creation will
 * read the current state anyway.
 */
export function requestSessionRebuild(conversationId: string, reason = 'session rebuild'): void {
  const info = v2Sessions.get(conversationId)
  if (!info) {
    // Session mid-creation: it is being seeded with the pre-change state, so flag
    // it for a rebuild once its consumer starts. When not under creation there is
    // genuinely no session and creation will read the current state anyway.
    if (sessionsUnderCreation.has(conversationId) || inFlightSessionCreations.has(conversationId)) {
      pendingConsumerRebuilds.add(conversationId)
    }
    return
  }

  if (inFlightSessionCreations.has(conversationId)) {
    pendingConsumerRebuilds.add(conversationId)
    return
  }

  // Legacy callers (app-chat/execute) close on turn idle via unregisterActiveSession.
  if (activeSessions.has(conversationId)) {
    pendingInvalidations.add(conversationId)
    return
  }

  // Preparation and dispatch precede system:init, so the consumer still looks idle.
  if (sessionLeases.has(conversationId) || turnsAwaitingInit.has(conversationId) || hasPendingSessionInput(conversationId)) {
    pendingConsumerRebuilds.add(conversationId)
    return
  }

  // Consumer mid-turn: defer so we don't kill an in-flight response; the
  // consumer breaks after the turn and the next sendMessage rebuilds.
  const consumer = consumers.get(conversationId)
  if (consumer?.isRunning && consumer.getActiveSessionState()) {
    pendingConsumerRebuilds.add(conversationId)
    return
  }

  // Abort-first close, same as every other rebuild path: without the pre-abort
  // the old process lingers on stdin EOF for up to seconds, and a successor
  // created inside that window used to be torn down by the predecessor's exit.
  closeV2SessionForRebuild(conversationId, reason)
}

// Wire the toolset broker's rebuild trigger (DI seam, avoids module cycle)
setSessionInvalidator((conversationId) => requestSessionRebuild(conversationId, 'toolset change'))

/**
 * Consumer handles map: conversationId -> ConsumerHandle
 * Persistent REPL consumers that run for the lifetime of a V2 session.
 * Created alongside V2 sessions (for chat conversations only, not automation apps).
 */
const consumers = new Map<string, ConsumerHandle>()

/**
 * Sessions that should be invalidated after current in-flight request finishes
 * (e.g., model switch during streaming). For legacy callers (app-chat/execute).
 */
const pendingInvalidations = new Set<string>()

/**
 * Consumer sessions that should be rebuilt after current turn completes.
 * When API config changes during an active consumer turn, we mark it here
 * instead of killing the session mid-turn. The consumer checks this flag
 * after each turn and breaks its loop, triggering rebuild on next sendMessage.
 */
const pendingConsumerRebuilds = new Set<string>()

/**
 * Conversations whose V2 session is mid-creation (inside `await createSession`).
 * A toolset toggle that lands in this window would otherwise be lost: the
 * session is not in v2Sessions yet, so the invalidator has nothing to act on,
 * and once stored it carries the pre-toggle MCP set with a credentials
 * fingerprint that never triggers a rebuild. Flagging such a conversation for a
 * deferred rebuild (see requestSessionRebuild) closes the gap.
 */
const sessionsUnderCreation = new Set<string>()

/**
 * Conversations with a user turn dispatched to the CC REPL but not yet
 * acknowledged by system:init. In this window the consumer looks idle
 * (currentSessionState is set only at onTurnInit), so an immediate session
 * rebuild would destroy the in-flight message. The renderer hides the toolset
 * toggle while generating, but the main process must not rely on that: remote
 * clients (HTTP/mobile) can toggle at any time. Cleared on init and on cleanup;
 * a turn that never inits is recycled by the idle-timeout sweep.
 */
const turnsAwaitingInit = new Set<string>()

interface ManagedSessionLease extends V2SessionLease {
  readonly awaitingInit: boolean
  turnImages?: SessionState['images']
  acknowledge(turn?: SessionState): boolean
  failBeforeInit(error: Error): boolean
}

const sessionLeases = new Map<string, Set<V2SessionLease>>()
const pendingSessionTurns = new WeakMap<V2SDKSession, Set<ManagedSessionLease>>()
const sessionRetirementListeners = new WeakMap<V2SDKSession, Set<() => void>>()

/** Protects preparation, then transfers to a consumer or stays with a caller-owned stream. */
export interface V2SessionLease {
  readonly session: V2SDKSession
  /** Instance ownership, independent of whether dispatch released its reservation. */
  readonly isCurrent: boolean
  /** Current instance whose native transport can still accept input. */
  readonly isUsable: boolean
  /** Runs after this exact instance is removed; unsubscribe when the caller finishes. */
  onRetired(listener: () => void): () => void
  /** Reports rejection before cleanup. A null image list means multiple inputs share the same attachment indexes. */
  send(message: Parameters<V2SDKSession['send']>[0], onFailure?: (error: unknown) => void, images?: SessionState['images'] | null): Promise<void>
  release(): void
  close(): void
}

function leaseSession(
  conversationId: string,
  session: V2SDKSession,
  onFailureBeforeInit?: (error: Error) => void,
  preparedHandoff?: () => string | undefined,
  callerOwnsStream = false,
): V2SessionLease {
  if (v2Sessions.get(conversationId)?.session !== session) {
    console.warn(`[Agent][${conversationId}] Session acquisition discarded: the instance was closed or replaced`)
    throw new Error('The acquired session is no longer available')
  }
  const holders = sessionLeases.get(conversationId) ?? new Set<V2SessionLease>()
  // Consumer reservations end at SDK acceptance; caller-owned streams retain theirs.
  const pending = pendingSessionTurns.get(session) ?? new Set<ManagedSessionLease>()
  let dispatched = false
  let acknowledged = false
  let failed = false
  const lease: ManagedSessionLease = {
    session,
    get isCurrent() {
      return !failed && v2Sessions.get(conversationId)?.session === session
    },
    get isUsable() {
      return !failed && v2Sessions.get(conversationId)?.session === session && isSessionTransportReady(session)
    },
    onRetired(listener) {
      if (v2Sessions.get(conversationId)?.session !== session) {
        try { listener() } catch (error) {
          console.error(`[Agent][${conversationId}] Late retired-session listener failed:`, error)
        }
        return () => {}
      }
      const listeners = sessionRetirementListeners.get(session) ?? new Set<() => void>()
      listeners.add(listener)
      sessionRetirementListeners.set(session, listeners)
      return () => { listeners.delete(listener) }
    },
    get awaitingInit() { return !callerOwnsStream && dispatched && !acknowledged },
    acknowledge(turn) {
      if (!dispatched || callerOwnsStream) return false
      if (turn && lease.turnImages) turn.images = lease.turnImages
      lease.turnImages = undefined
      acknowledged = true
      pending.delete(lease)
      return true
    },
    failBeforeInit(error) {
      if (!pending.delete(lease)) return false
      failed = true
      try {
        onFailureBeforeInit?.(error)
      } catch (reportError) {
        console.error(`[Agent][${conversationId}] Pre-init failure reporting failed:`, reportError)
      }
      return Boolean(onFailureBeforeInit)
    },
    async send(message, onFailure, images) {
      if (failed || !holders.has(lease) || v2Sessions.get(conversationId)?.session !== session) {
        console.warn(`[Agent][${conversationId}] Turn dispatch refused: its session lease is no longer current`)
        throw new Error('The acquired session is no longer available')
      }
      dispatched = true
      if (!callerOwnsStream) {
        if (images === null || images?.length) {
          if (images?.length && typeof message !== 'string' && v2Sessions.get(conversationId)?.engineId === 'halo') noteHistoryAttachment(session)
          const invalidate = v2Sessions.get(conversationId)?.invalidateImageAttachments
          // Engines may merge overlapping sends without telling us which message a tool answers.
          if (invalidate && (images === null || hasDispatchedTurn(conversationId))) invalidate()
          else if (invalidate && images) lease.turnImages = images
        }
        pending.delete(lease)
        pending.add(lease)
        markTurnDispatched(conversationId)
      }
      try {
        const pendingHandoff = pendingEngineHandoffs.get(session)
        const handoff = pendingHandoff ? preparedHandoff?.() ?? pendingHandoff.text : undefined
        if (handoff) pendingEngineHandoffs.delete(session)
        // Before the send: the reply this input starts must not be stored ahead of the notice.
        if (handoff && pendingHandoff?.onSent) {
          try { pendingHandoff.onSent() } catch (error) {
            console.error(`[Agent][${conversationId}] Continuity notice could not be recorded:`, error)
          }
        }
        try {
          const payload = handoff ? prependEngineHandoff(message as any, handoff) : message
          await session.send(payload)
        } catch (error) {
          if (handoff && lease.isCurrent) pendingEngineHandoffs.set(session, { text: handoff })
          throw error
        }
      } catch (error) {
        pending.delete(lease)
        if (!failed && lease.isCurrent) {
          try {
            onFailure?.(error)
          } catch (reportError) {
            console.error(`[Agent][${conversationId}] Dispatch failure reporting failed:`, reportError)
          }
        } else {
          console.warn(`[Agent][${conversationId}] Discarded retired session's dispatch failure; original caller still receives the rejection`)
        }
        lease.close()
        throw error
      } finally {
        if (!callerOwnsStream) lease.release()
      }
    },
    release() {
      if (!dispatched || acknowledged) pending.delete(lease)
      if (sessionLeases.get(conversationId) !== holders || !holders.delete(lease)) return
      if (holders.size === 0) sessionLeases.delete(conversationId)
      if (v2Sessions.get(conversationId)?.session === session &&
        hasConsumablePendingRebuild(conversationId) && !inFlightSessionCreations.has(conversationId)) {
        requestSessionRebuild(conversationId, 'pending rebuild after session lease release')
      }
    },
    close() {
      if (sessionLeases.get(conversationId) === holders && holders.has(lease) &&
        v2Sessions.get(conversationId)?.session === session) {
        closeV2SessionForRebuild(conversationId, 'leased session cleanup',
          isSessionTransportReady(session) ? undefined : new Error('Chat session ended before the message was processed.'))
      }
    },
  }
  holders.add(lease)
  sessionLeases.set(conversationId, holders)
  if (!callerOwnsStream) {
    pending.add(lease)
    pendingSessionTurns.set(session, pending)
  }
  return lease
}

/** Settles this instance's unacknowledged callers before any successor can be published. */
export function failPendingSessionTurns(conversationId: string, error: Error): boolean {
  const session = v2Sessions.get(conversationId)?.session
  const pending = session && pendingSessionTurns.get(session)
  if (!pending) return false
  let reported = false
  for (const lease of [...pending]) reported = lease.failBeforeInit(error) || reported
  return reported
}

/** Called right before dispatching a user turn to the REPL. */
export function markTurnDispatched(conversationId: string): void {
  turnsAwaitingInit.add(conversationId)
}

export function isSpaceTurnStarting(conversationId: string): boolean {
  return turnsAwaitingInit.has(conversationId) && isSpaceConversationId(conversationId)
}

/** Called by the session consumer when CC acknowledges the turn (system:init). */
export function markTurnInitReceived(conversationId: string, turn?: SessionState): string | undefined {
  turnsAwaitingInit.delete(conversationId)
  const info = v2Sessions.get(conversationId)
  if (!info) return
  const inputTurnId = isSpaceConversationId(conversationId) ? randomUUID() : undefined
  if (inputTurnId) info.inputTurnId = inputTurnId
  const pending = pendingSessionTurns.get(info.session)
  if (!pending) return inputTurnId
  // SDK turns are correlated by dispatch order, not by a request id.
  for (const lease of pending) {
    if (lease.acknowledge(turn)) break
  }
  if ([...pending].some(lease => lease.awaitingInit)) turnsAwaitingInit.add(conversationId)
  return inputTurnId
}

/**
 * Check if a session is busy (has an in-flight request).
 * Covers caller-held leases, headless activeSessions and
 * consumer-based chat conversations. A consumer idle between turns whose team
 * agents are still working counts as busy: tearing it down would lose their
 * results.
 */
export function hasDispatchedTurn(conversationId: string): boolean {
  return turnsAwaitingInit.has(conversationId) || hasPendingSessionInput(conversationId) ||
    Boolean(consumers.get(conversationId)?.getActiveSessionState()) || activeSessions.has(conversationId)
}

export function isSessionBusy(conversationId: string): boolean {
  return turnsAwaitingInit.has(conversationId) || isSessionWorking(conversationId)
}

/**
 * Busy without counting a dispatched turn that has not inited yet. The idle
 * sweep uses this so a turn that never inits is still recycled after the idle
 * timeout (see turnsAwaitingInit) instead of pinning its process forever.
 */
function isSessionWorking(conversationId: string): boolean {
  if (sessionLeases.has(conversationId) || activeSessions.has(conversationId) || hasPendingSessionInput(conversationId)) return true
  const consumer = consumers.get(conversationId)
  if (!consumer?.isRunning) return false
  // Actively processing a turn — definitely busy.
  if (consumer.getActiveSessionState()) return true
  return false
}

// ============================================
// Session Cleanup Helper
// ============================================

/**
 * Clean up a single V2 session: close, unregister, remove from map.
 *
 * This is the single source of truth for session cleanup logic.
 * All cleanup paths should use this function to ensure consistency.
 *
 * @param conversationId - Conversation ID to clean up
 * @param reason - Reason for cleanup (for logging)
 * @param failure - Unexpected termination to settle pending messages before replacement
 */
function cleanupSession(conversationId: string, reason: string, failure?: Error): unknown {
  const info = v2Sessions.get(conversationId)
  if (!info) return

  console.log(`[Agent][${conversationId}] Cleaning up session: ${reason}`)
  const pid = info.session.pid
  let closeError: unknown

  if (info.engineId === 'halo') forgetFreshHistory(info.session)
  // Stop the persistent consumer first (if any)
  const consumer = consumers.get(conversationId)
  if (consumer) {
    consumer.stop()
    consumers.delete(conversationId)
    console.log(`[Agent][${conversationId}] Consumer stopped during cleanup`)
  }
  if (failure) failPendingSessionTurns(conversationId, failure)
  pendingSessionTurns.delete(info.session)
  pendingConsumerRebuilds.delete(conversationId)
  pendingInvalidations.delete(conversationId)
  if (!mcpRebuildRequested.delete(conversationId)) mcpRebuildsSpent.delete(conversationId)

  if (info) {
    // Detach the exit listener first: session.close() never reaches
    // transport.close(), so without this the listener outlives the session and
    // can fire against a successor (see registerProcessExitListener guard).
    try {
      info.exitUnsubscribe?.()
    } catch (e) {
      // Ignore - process may already be gone
    }
    try {
      info.session.close()  // Release FDs (stdin/stdout/stderr pipes)
    } catch (e) {
      closeError = e
      console.warn(`[Agent][${conversationId}] Session close failed:`, e)
    }
  }
  const strict = [...(pendingSessionClosures.get(conversationId) ?? [])].find(entry => entry.session.deref() === info.session)
  if (strict) {
    strict.closeFailed = Boolean(closeError)
  } else if (info.engineId === 'halo' && isSpaceConversationId(conversationId)) {
    const entry = trackSessionClosure(conversationId, info.spaceId, new WeakRef(info.session), pid)
    entry.closeFailed = Boolean(closeError)
    if (!recordMaintenanceCleanup(info.spaceId, entry.finish) && !closeError) {
      void entry.finish().catch(error => console.warn(`[Agent] Native retirement incomplete conv=${conversationId}`, error))
    }
  } else {
    recordMaintenanceCleanup(info.spaceId, async () => {
      if (closeError) {
        info.session.close()
        closeError = undefined
      }
      await waitForSessionCleanup(info.session, pid)
    }, Boolean(closeError))
  }

  unregisterProcess(conversationId, 'v2-session')
  v2Sessions.delete(conversationId)
  sessionLeases.delete(conversationId)
  turnsAwaitingInit.delete(conversationId)

  // Drop the in-memory toolset open-set. Persisted toolset selection on the
  // conversation record is preserved and rehydrated on the next session, so
  // this is safe on rebuild.
  dropConversationState(conversationId)
  const retired = sessionRetirementListeners.get(info.session)
  sessionRetirementListeners.delete(info.session)
  for (const listener of [...(retired ?? [])]) {
    try { listener() } catch (error) {
      console.error(`[Agent][${conversationId}] Retired-session listener failed:`, error)
    }
  }
  return closeError
}

// ============================================
// Session Health Check
// ============================================

/**
 * Check if a V2 session's underlying process is still alive and ready.
 *
 * This checks the SDK's internal transport state, which is the Single Source of Truth
 * for process health. The transport.ready flag is set to false when:
 * - Process exits (normal or abnormal)
 * - Process is killed (OOM, signal, etc.)
 * - Transport is closed
 *
 * Why this is needed:
 * - The CC subprocess may be killed by OS (OOM, etc.) or crash unexpectedly
 * - Our v2Sessions Map doesn't automatically detect this
 * - Without this check, we'd try to reuse a dead session and get "ProcessTransport is not ready" error
 *
 * @param session - The V2 SDK session to check
 * @returns true if the session is ready for use, false if process is dead
 */
function isSessionTransportReady(session: V2SDKSession): boolean {
  try {
    // Access SDK internal state: session.query.transport
    // This is the authoritative source for process health
    const query = (session as any).query
    const transport = query?.transport

    if (!transport) {
      // No transport means session is definitely not ready
      return false
    }

    // Check using isReady() method if available (preferred)
    if (typeof transport.isReady === 'function') {
      return transport.isReady()
    }

    // Fallback to ready property
    if (typeof transport.ready === 'boolean') {
      return transport.ready
    }

    // If we can't determine state, assume it's ready (conservative approach)
    // This prevents unnecessary session recreation if SDK structure changes
    return true
  } catch (e) {
    // If any error occurs during check, log and assume session is invalid
    // Better to recreate than to fail with cryptic error
    console.error(`[Agent] Error checking session transport state:`, e)
    return false
  }
}

// ============================================
// Process Exit Listener
// ============================================

/**
 * Register a listener for process exit events.
 *
 * This is event-driven cleanup (better than polling):
 * - When the CC subprocess dies (OOM, crash, signal), we get notified immediately
 * - We then call session.close() to release resources (FDs, memory)
 * - This prevents resource leaks without waiting for the next polling cycle
 *
 * Why this is important:
 * - Each session holds 3 FDs (stdin/stdout/stderr pipes) on the parent process side
 * - If process dies but we don't close(), these FDs leak
 * - Accumulated FD leaks can cause "spawn EBADF" errors
 *
 * @param session - The V2 SDK session
 * @param conversationId - Conversation ID for logging and cleanup
 * @returns Unsubscribe function to detach the listener, or undefined when
 *          registration was not possible. Callers MUST invoke it on cleanup:
 *          session.close() never calls transport.close(), so the process
 *          'exit' listener survives the session it belongs to otherwise.
 */
function registerProcessExitListener(
  session: V2SDKSession,
  conversationId: string
): (() => void) | undefined {
  try {
    // Access SDK internal transport to register exit listener
    const transport = (session as any).query?.transport

    if (!transport) {
      console.warn(`[Agent][${conversationId}] Cannot register exit listener: no transport`)
      return undefined
    }

    // SDK provides onExit(callback) method for process exit notification
    if (typeof transport.onExit === 'function') {
      const unsubscribe = transport.onExit((error: Error | undefined) => {
        // Identity guard: a replaced session's process dies AFTER its successor
        // is registered under the same conversationId (close() only sends stdin
        // EOF; the process lingers up to seconds). Without this check the
        // predecessor's exit tears down the brand-new session and its consumer.
        const current = v2Sessions.get(conversationId)
        if (current?.session !== session) {
          console.warn(`[Agent][${conversationId}] Ignoring exit of a closed or replaced session's process`)
          return
        }
        const errorMsg = error ? `: ${error.message}` : ''
        cleanupSession(conversationId, `process exited${errorMsg}`, error ?? new Error('Chat session ended before the message was processed.'))
        console.log(`[Agent][${conversationId}] Remaining sessions: ${v2Sessions.size}`)
      })

      console.log(`[Agent][${conversationId}] Process exit listener registered`)
      return typeof unsubscribe === 'function' ? unsubscribe : undefined
    } else {
      console.warn(`[Agent][${conversationId}] SDK transport.onExit not available, relying on polling cleanup`)
    }
  } catch (e) {
    console.error(`[Agent][${conversationId}] Failed to register exit listener:`, e)
    // Not fatal - we still have polling cleanup as fallback
  }
  return undefined
}

// ============================================
// Session Cleanup (Polling Fallback)
// ============================================

// Session cleanup interval (clean up sessions not used for 30 minutes)
const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000
let cleanupIntervalId: NodeJS.Timeout | null = null

/**
 * Start the session cleanup interval (polling fallback)
 *
 * This is a fallback mechanism for cases where onExit listener doesn't fire:
 * - SDK structure changes and onExit is not available
 * - Edge cases where exit event is missed
 *
 * Primary cleanup is event-driven via registerProcessExitListener().
 */
function startSessionCleanup(): void {
  if (cleanupIntervalId) return

  cleanupIntervalId = setInterval(() => {
    const now = Date.now()
    console.debug(`[Agent] Session cleanup sweep: ${v2Sessions.size} sessions, ${consumers.size} consumers`)
    // Avoid TS downlevelIteration requirement (main process tsconfig doesn't force target=es2015)
    for (const [convId, info] of Array.from(v2Sessions.entries())) {
      // Check 1: Clean up sessions with dead processes (killed by OS, crashed, etc.)
      if (!isSessionTransportReady(info.session)) {
        cleanupSession(convId, 'process not ready (polling fallback)', new Error('Chat session ended before the message was processed.'))
        continue
      }

      // Check 2: Clean up idle sessions (not used for 30 minutes)
      // Skip sessions with an in-flight request — they are not idle.
      // Covers both legacy activeSessions and consumer-based conversations.
      if (isSessionWorking(convId)) {
        info.lastUsedAt = now // keep the clock fresh so timeout resets after task ends
        continue
      }
      if (now - info.lastUsedAt > SESSION_IDLE_TIMEOUT_MS) {
        cleanupSession(convId, 'idle timeout (30 min)')
      }
    }
  }, 60 * 1000) // Check every minute
}

// ============================================
// Resident Session Limit
// ============================================

/**
 * Upper bound on resident sessions (one engine process each), set by the owner
 * of the budget policy (apps/runtime). null = unlimited.
 */
let residentSessionLimit: number | null = null
let overLimitWarned = false
let evictionCount = 0

export interface ResidentSessionInfo {
  conversationId: string
  spaceId: string
  lastUsedAt: number
  /** Mid-turn, awaiting init, or being created — never evicted. */
  busy: boolean
}

function isEvictionUnsafe(conversationId: string): boolean {
  return isSessionBusy(conversationId)
    || turnsAwaitingInit.has(conversationId)
    || sessionsUnderCreation.has(conversationId)
    || inFlightSessionCreations.has(conversationId)
}

export function listResidentSessions(): ResidentSessionInfo[] {
  return Array.from(v2Sessions.values()).map((info) => ({
    conversationId: info.conversationId,
    spaceId: info.spaceId,
    lastUsedAt: info.lastUsedAt,
    busy: isEvictionUnsafe(info.conversationId),
  }))
}

/**
 * Close an idle resident session to free its engine process. Refuses busy or
 * in-creation sessions. The conversation resumes from its stored session id on
 * its next turn, exactly as after the idle-timeout sweep.
 */
export function evictIdleSession(conversationId: string, reason: string): boolean {
  if (!v2Sessions.has(conversationId) || isEvictionUnsafe(conversationId)) return false
  cleanupSession(conversationId, `evicted: ${reason}`)
  evictionCount += 1
  return true
}

/** The resident limit in force (null = unlimited), for performance reporting. */
export function getResidentSessionLimit(): number | null {
  return residentSessionLimit
}

/** Idle sessions evicted since process start (for performance reporting). */
export function getSessionEvictionCount(): number {
  return evictionCount
}

export function setResidentSessionLimit(limit: number | null): void {
  residentSessionLimit = limit === null ? null : Math.max(1, Math.floor(limit))
  overLimitWarned = false
}

/**
 * Before a new session is created, evict least-recently-used idle sessions
 * until one more fits under the limit. When every resident session is busy the
 * new one is created over the limit (never refused); warned once per crossing.
 */
function enforceResidentSessionLimit(creatingConversationId: string): void {
  const limit = residentSessionLimit
  if (limit === null) return
  const candidates = Array.from(v2Sessions.values())
    .filter((info) => info.conversationId !== creatingConversationId)
    .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
  let resident = candidates.length
  for (const info of candidates) {
    if (resident < limit) break
    if (evictIdleSession(info.conversationId, `resident session limit ${limit}`)) resident -= 1
  }
  if (resident >= limit) {
    if (!overLimitWarned) {
      overLimitWarned = true
      console.warn(`[Agent] Resident sessions over limit: ${resident + 1}/${limit}, all others busy`)
    }
  } else {
    overLimitWarned = false
  }
}

/**
 * Stop the session cleanup interval
 */
export function stopSessionCleanup(): void {
  if (cleanupIntervalId) {
    clearInterval(cleanupIntervalId)
    cleanupIntervalId = null
  }
}

// ============================================
// Session Migration
// ============================================

/** Copy legacy history into the session's config directory without replacing its current history. */
async function migrateSessionIfNeeded(workDir: string, sessionId: string, configDir?: string, engineId?: EngineId, strict = false): Promise<boolean> {
  const haloConfigDir = path.join(app.getPath('userData'), 'claude-config')
  return prepareStoredSession({
    workDir, sessionId, configDir: configDir || haloConfigDir,
    legacyConfigDirs: [haloConfigDir, path.join(os.homedir(), '.claude')],
    engine: engineId === 'halo' ? 'halo' : 'anthropic',
    ...(strict ? { requireCurrentFile: true } : {}),
  })
}

/**
 * Close and remove an existing V2 session (internal helper for rebuild)
 *
 * IMPORTANT: Pre-aborts the old session's AbortController before cleanup.
 *
 * In SDK ≥2.1, streamInput() waits for waitForFirstResult() before calling
 * transport.endInput() when hasBidirectionalNeeds() is true (canUseTool or
 * SDK MCP servers present). Without aborting, the old process's stdin stays
 * open for up to 5 seconds (the fz.close() abort timer), keeping the old
 * CLI process alive. If a new session is spawned in this window, both
 * processes compete for shared resources (config dir, version locks, etc.),
 * causing the new process to exit immediately (code 0) — an intermittent
 * race condition.
 *
 * By aborting the old AbortController first:
 * 1. waitForFirstResult() resolves immediately (abort signal listener fires)
 * 2. streamInput() calls transport.endInput() — old process gets stdin EOF
 * 3. The abort signal also fires SIGTERM via the spawn signal option
 * Both ensure the old process exits promptly before the new one starts.
 */
function closeV2SessionForRebuild(conversationId: string, reason = 'rebuild required', failure?: Error): unknown {
  const info = v2Sessions.get(conversationId)
  if (info) {
    try {
      const ac = (info.session as any).abortController
      if (ac && !ac.signal.aborted) {
        ac.abort()
      }
    } catch (e) {
      // AbortController may not be accessible — proceed with cleanup
    }
  }
  return cleanupSession(conversationId, reason, failure)
}

/**
 * True when a deferred rebuild is flagged for this conversation AND the session
 * is safely idle (no dispatched-but-unacknowledged turn, no active turn, no
 * pending input) — i.e. the flag can be applied right now instead of
 * waiting for the consumer's next turn boundary.
 */
function hasConsumablePendingRebuild(conversationId: string): boolean {
  if (!pendingConsumerRebuilds.has(conversationId)) return false
  if (sessionLeases.has(conversationId) || activeSessions.has(conversationId)) return false
  if (turnsAwaitingInit.has(conversationId) || hasPendingSessionInput(conversationId)) return false
  const consumer = consumers.get(conversationId)
  if (consumer?.isRunning && consumer.getActiveSessionState()) return false
  return true
}

/**
 * Invariant: every in-process (sdk-type) MCP server instance seeded into a new
 * session must be unbound. The SDK's connect call is fire-and-forget — seeding
 * an instance still bound to a previous session's transport fails as a swallowed
 * rejection, leaving the server registered but dead ("No such tool available").
 * This turns that silent failure mode into a loud log line.
 */
function assertMcpInstancesUnbound(
  conversationId: string,
  mcpServers: Record<string, any> | undefined
): void {
  for (const [name, srv] of Object.entries(mcpServers ?? {})) {
    if (srv?.type !== 'sdk') continue
    const inst = srv.instance
    if (inst && (inst.transport ?? inst._transport)) {
      console.error(
        `[Agent][${conversationId}] INVARIANT VIOLATION: in-process MCP server "${name}" ` +
        `is already bound to a transport; its tools will be unavailable in the new session`
      )
    }
  }
}

// ============================================
// Session Creation
// ============================================

/**
 * Get or create V2 Session
 *
 * V2 Session enables process reuse: subsequent messages in the same conversation
 * reuse the running CC process, avoiding process restart each time (cold start ~3-5s).
 *
 * When sessionId is provided, the active engine restores compatible saved history.
 *
 * @param spaceId - Space ID
 * @param conversationId - Conversation ID
 * @param sdkOptions - SDK options for session creation
 * @param sessionId - Optional session ID for resumption
 * @param workDir - Working directory (required for session migration when sessionId is provided)
 * @param consumer - Display model, context window, and the {@link TurnSink} for
 *   the persistent consumer. Supplying it is what makes a newly created session
 *   consumed continuously; omit it only for surfaces that drive their own
 *   `processStream` (automation runs), which would otherwise fight over the
 *   stream with the consumer.
 * @param resolvedKbIds - Ids of the knowledge bases that resolve for this call
 *   (registry-active + index ready; NOT the conversation's declared ids — see
 *   computeKnowledgeFingerprint for why the distinction matters)
 * @param buildMcpServers - Deferred MCP server assembly, invoked only when a new
 *   session is actually created (after any cleanup of the previous one). In-process
 *   MCP server instances bind to exactly one session transport, so they must be
 *   instantiated by the creation path itself — a record built before the
 *   reuse/rebuild decision could carry instances still bound to the torn-down
 *   session, which the SDK fails to connect silently (tools vanish mid-conversation).
 * @param resolveKnowledgeBases - Deferred knowledge resolution, invoked only at
 *   actual creation: reads each KB's index.md and appends the "# Knowledge"
 *   section to the system prompt. Deferred for cost, not correctness — a reused
 *   session would throw the resolution away (its prompt is frozen at creation).
 * @param gates - Conditions the returned session must actually meet. See
 *   {@link SessionGates}.
 */
export function getOrCreateV2Session(
  spaceId: string,
  conversationId: string,
  sdkOptions: Record<string, any>,
  sessionId?: string,
  workDir?: string,
  consumer?: SessionConsumerOptions,
  resolvedKbIds?: string[],
  buildMcpServers?: (mode?: ToolsetContextMode, projectMcp?: ProjectMcpConfig) => Record<string, unknown> | null,
  resolveKnowledgeBases?: () => KBReference[],
  gates?: SessionGates
): Promise<V2SessionInfo['session']> {
  return runSpaceOperation(spaceId, conversationId, maintenanceSignal => getOrCreateSessionResult(
    spaceId, conversationId, sdkOptions, sessionId, workDir,
    consumer, resolvedKbIds, buildMcpServers, resolveKnowledgeBases, { ...gates, maintenanceSignal }
  ), gates?.maintenanceSignal)
}

/** Acquires protection before handoff. Pre-init failure settles before replacement; always release in finally. */
export async function acquireV2Session(
  spaceId: string,
  conversationId: string,
  sdkOptions: Record<string, any>,
  sessionId?: string,
  workDir?: string,
  consumer?: SessionConsumerOptions,
  resolvedKbIds?: string[],
  buildMcpServers?: (mode?: ToolsetContextMode, projectMcp?: ProjectMcpConfig) => Record<string, unknown> | null,
  resolveKnowledgeBases?: () => KBReference[],
  gates?: SessionGates,
  onFailureBeforeInit?: (error: Error) => void
): Promise<V2SessionLease> {
  return runSpaceOperation(spaceId, conversationId, async maintenanceSignal => {
    gates = { ...gates, maintenanceSignal }
    const request: SessionLeaseRequest = {
      onFailureBeforeInit,
      callerOwnsStream: gates?.streamOwner === 'caller',
      engineHandoffContent: typeof sdkOptions.engineHandoffContent === 'string' ? sdkOptions.engineHandoffContent : undefined,
    }
    await getOrCreateSessionResult(
      spaceId, conversationId, sdkOptions, sessionId, workDir,
      consumer, resolvedKbIds, buildMcpServers, resolveKnowledgeBases, gates, request
    )
    const lease = request.lease!
    try {
      if (!request.engineHandoffContent && pendingEngineHandoffs.has(lease.session) && gates?.recoverNativeSession) {
        const refreshed = await gates.recoverNativeSession()
        if (!refreshed.trim()) {
          console.warn(`[Agent][${conversationId}] Input refused: pending engine handoff has no refreshed context`)
          throw new Error('The conversation history could not be prepared for the engine change')
        }
        request.engineHandoffContent = refreshed
      }
      assertSpaceOperationCurrent(maintenanceSignal)
      return lease
    } catch (error) {
      lease.release()
      throw error
    }
  }, gates?.maintenanceSignal)
}

interface SessionLeaseRequest {
  engineHandoffContent?: string
  lease?: V2SessionLease
  onFailureBeforeInit?: (error: Error) => void
  callerOwnsStream: boolean
}

async function getOrCreateSessionResult(
  spaceId: string,
  conversationId: string,
  sdkOptions: Record<string, any>,
  sessionId?: string,
  workDir?: string,
  consumer?: SessionConsumerOptions,
  resolvedKbIds?: string[],
  buildMcpServers?: (mode?: ToolsetContextMode, projectMcp?: ProjectMcpConfig) => Record<string, unknown> | null,
  resolveKnowledgeBases?: () => KBReference[],
  gates?: SessionGates,
  leaseRequest?: SessionLeaseRequest
): Promise<V2SessionInfo['session']> {
  gates?.maintenanceSignal?.throwIfAborted()
  const engineId = isEngineId(sdkOptions.engineId) ? sdkOptions.engineId : getActiveEngine() ?? 'halo'
  sdkOptions = { ...sdkOptions, engineId }
  assertWorkingDirCurrent(spaceId, workDir ?? sdkOptions.cwd)
  sessionAcquisitions.set(spaceId, (sessionAcquisitions.get(spaceId) ?? 0) + 1)

  // Concurrent calls for the same conversation (a fire-and-forget
  // ensureSessionWarm racing the first sendMessage) must not both reach
  // createSession: the loser's v2Sessions.set/registerProcess would overwrite
  // the winner's, leaking an orphan CC process whose exit listener then tears
  // down the healthy session by conversationId. Latecomers share the in-flight
  // result while that creation remains current. An invalidated warm-up must
  // settle and be re-evaluated before a newly arriving sender acquires it.
  //
  // Account switches never share; a request must not inherit another source.
  // Halo fixes model-dependent tool loading and the organization's environment at creation.
  // Also, when the latecomer's options are a restriction (requireFreshInputs):
  // "reconciles on the next call" is exactly the deferral that gate exists to
  // refuse — the shared session would run this request with whatever the
  // creation in flight was built with. Share only on a matching inputs
  // fingerprint; otherwise wait the creation out and re-evaluate against the
  // finished session, where the existing stale check applies.
  const automaticTools = buildMcpServers
    ? JSON.stringify([automaticToolsetsKey(), [...(sdkOptions.disallowedTools ?? [])].sort()])
    : undefined
  const inFlight = inFlightSessionCreations.get(conversationId)
  if (inFlight) {
    const sameSource = inFlight.sourceId === getSdkSourceId(sdkOptions)
    const sameHaloContext = engineId !== 'halo' || (
      inFlight.selectedModel === sdkOptions.apiCredentials?.model &&
      inFlight.orgSessionEnv === sdkOptions.orgSessionEnv
    )
    const invalidated = isRebuildPending(conversationId)
    const shareable = !invalidated && sameSource && sameHaloContext && inFlight.engineId === engineId &&
      inFlight.desktopProjectTools === gates?.desktopProjectTools &&
      inFlight.pluginSkillConversationId === sdkOptions.pluginSkillConversationId &&
      inFlight.automaticTools === automaticTools &&
      inFlight.modelPolicyFingerprint === delegatedModelPolicyFingerprint() && (
      !gates?.requireFreshInputs ||
      (inFlight.inputsFingerprint !== undefined &&
        inFlight.inputsFingerprint === computeSessionInputsFingerprint(sdkOptions))
    )
    if (shareable) {
      if (leaseRequest) {
        if (inFlight.session) leaseRequest.lease = leaseSession(conversationId, inFlight.session, leaseRequest.onFailureBeforeInit, () => leaseRequest.engineHandoffContent, leaseRequest.callerOwnsStream)
        else inFlight.leaseRequests.add(leaseRequest)
      }
      console.log(`[Agent][${conversationId}] Session creation already in flight, sharing result`)
      return inFlight.promise
    }
    console.warn(
      `[Agent][${conversationId}] Session creation in flight ${invalidated ? 'was invalidated' : 'has a different source, model, organization environment or restricted inputs'}; ` +
      `waiting it out instead of sharing`
    )
    await inFlight.promise.catch(() => undefined)
    // The creator's own finally may not have run yet; clear the settled entry
    // (identity-checked) so the re-entry below does not share it after all.
    if (inFlightSessionCreations.get(conversationId) === inFlight) {
      inFlightSessionCreations.delete(conversationId)
    }
    return getOrCreateSessionResult(
      spaceId, conversationId, sdkOptions, sessionId, workDir,
      consumer, resolvedKbIds, buildMcpServers, resolveKnowledgeBases, gates, leaseRequest
    )
  }

  const leaseRequests = new Set<SessionLeaseRequest>(leaseRequest ? [leaseRequest] : [])
  const modelPolicyFingerprint = delegatedModelPolicyFingerprint()
  const promise = getOrCreateV2SessionInner(
    spaceId, conversationId, sdkOptions, sessionId, workDir,
    consumer, resolvedKbIds, buildMcpServers, resolveKnowledgeBases, gates, automaticTools
  ).then(session => {
    record.session = session
    for (const request of leaseRequests) request.lease = leaseSession(conversationId, session, request.onFailureBeforeInit, () => request.engineHandoffContent, request.callerOwnsStream)
    return session
  })
  const record: InFlightSessionCreation = {
    engineId,
    spaceId,
    onDemandToolLoading: usesOnDemandToolLoading(engineId, sdkOptions),
    mcpContextAppIds: buildMcpServers ? undefined : getMcpContextAppIds(sdkOptions.mcpServers),
    promise,
    leaseRequests,
    // Same opt-out as the fingerprint stored on the session: a lazy-MCP caller
    // (main chat) has no eager inputs to hash, and no gated caller either.
    inputsFingerprint: buildMcpServers ? undefined : computeSessionInputsFingerprint(sdkOptions),
    modelPolicyFingerprint,
    automaticTools,
    sourceId: getSdkSourceId(sdkOptions),
    selectedModel: sdkOptions.apiCredentials?.model,
    orgSessionEnv: sdkOptions.orgSessionEnv,
    desktopProjectTools: gates?.desktopProjectTools,
    pluginSkillConversationId: sdkOptions.pluginSkillConversationId,
  }
  inFlightSessionCreations.set(conversationId, record)
  try {
    return await promise
  } catch (error) {
    if (inFlightSessionCreations.get(conversationId) === record && !v2Sessions.has(conversationId)) {
      dropConversationState(conversationId)
    }
    throw error
  } finally {
    // Identity-checked: a gated latecomer may have already cleared this entry
    // and started its own creation, which must not be deleted underneath it.
    if (inFlightSessionCreations.get(conversationId) === record) {
      inFlightSessionCreations.delete(conversationId)
    }
  }
}

interface InFlightSessionCreation {
  desktopProjectTools?: boolean
  pluginSkillConversationId?: string
  engineId: EngineId
  spaceId: string
  onDemandToolLoading: boolean
  /** Undefined until a lazy builder has materialized its final server set. */
  mcpContextAppIds?: ReadonlySet<string>
  promise: Promise<V2SessionInfo['session']>
  leaseRequests: Set<SessionLeaseRequest>
  session?: V2SDKSession
  sourceId?: string
  /** The captured credential's selected wire id; it also decides Halo SDK tool loading. */
  selectedModel?: string
  orgSessionEnv?: string
  modelPolicyFingerprint?: string
  automaticTools?: string
  /** Inputs the creation was invoked with; undefined for lazy-MCP callers. */
  inputsFingerprint: string | undefined
}

/** conversationId -> in-flight getOrCreateV2Session creation. */
const inFlightSessionCreations = new Map<string, InFlightSessionCreation>()

/**
 * Released with the session; populated only for a context handoff. `onSent`
 * tells the conversation when the handoff replaces a record the engine lost.
 */
const pendingEngineHandoffs = new WeakMap<V2SDKSession, { text: string; onSent?: () => void }>()

/** spaceId -> how many times a session of the space has been asked for. */
const sessionAcquisitions = new Map<string, number>()

/**
 * How many times a session of the space has been asked for so far. Every turn,
 * run and warm-up asks first, so two equal readings mean none started in
 * between — even one that has finished again by the second.
 */
export function countSessionAcquisitions(spaceId: string): number {
  return sessionAcquisitions.get(spaceId) ?? 0
}

/**
 * Consumer wiring for a newly created session. Grouped rather than passed as
 * loose positional arguments because these three values only ever travel
 * together, and their presence — not their content — is what decides whether
 * the session gets a persistent consumer at all.
 */
export type SessionConsumerOptions = Omit<ConsumerContext, 'spaceId' | 'conversationId'>

/** Conditions a caller needs the returned session to actually meet. */
export interface SessionGates {
  desktopProjectTools?: boolean
  /** Cancellation from the caller's preparation; aborted work never waits on a maintenance fence. */
  maintenanceSignal?: AbortSignal
  /** Caller consumes the stream and retains its acquisition lease until explicit release. */
  streamOwner?: 'caller'
  /** Space chat's guides depend on the native history format resolved at creation. */
  toolsetInstructions?: (mode: ToolsetContextMode) => string
  /**
   * This conversation's own transcript, prepared as handoff context, for when
   * the engine cannot restore its record of the earlier turns as it was — the
   * stored session is gone, unreadable, or would come back with gaps. A bound
   * resume fails without it; a legacy resume starts fresh, as it always did.
   */
  recoverNativeSession?: () => string | Promise<string>
  /**
   * Refuse rather than hand back a busy session built on different inputs
   * (system prompt, MCP set, permission rules — computeSessionInputsFingerprint).
   *
   * Reuse normally defers a rebuild while the session is busy and returns the
   * existing one — right for a model or knowledge change, where one more turn
   * on the old settings costs nothing. It is wrong when the options ARE the
   * restriction a turn must run under: the deferral would run somebody else's
   * request with the permissions of whoever used the session last.
   */
  requireFreshInputs?: boolean
  /**
   * Creation-time context outside the knowledge set that decides what the
   * session was built with (for space chat: whether the space's memory was on).
   * A different value rebuilds the session like a knowledge change does, so a
   * session warmed before a setting flipped never serves a turn built after it.
   */
  creationContext?: string
}

/**
 * Thrown when a busy session cannot serve the request: its gated inputs
 * changed ({@link SessionGates.requireFreshInputs}) or it runs on another
 * account. Nothing was sent; the request can be sent again once the session
 * is free.
 */
export class SessionOptionsStaleError extends Error {
  constructor(conversationId: string, reason: 'restricted-inputs' | 'source-switch' | 'engine-switch') {
    super(reason === 'engine-switch'
      ? 'This conversation is still working with its previous engine. The engine can change after the current task finishes.'
      : reason === 'source-switch'
      ? 'This conversation is still busy on its previous account (a reply or team task is running), ' +
        'so this message was not sent. Send it again when that finishes, stop the running task, ' +
        'or start a new conversation to use the new account now.'
      : `The digital human is still busy with earlier work, so this request was not started. ` +
        `Try again once it finishes (conversation ${conversationId}).`)
    this.name = 'SessionOptionsStaleError'
  }
}

/** True while an engine owns accepted input awaiting consumption or continuation. */
export function hasPendingSessionInput(conversationId: string): boolean {
  return v2Sessions.get(conversationId)?.session.hasPendingInput?.() === true
}

/** Whether the conversation's active session was built with project MCP tools. */
export function hasProjectMcpSession(conversationId: string): boolean {
  const resident = v2Sessions.get(conversationId)
  return !!resident && !!getProjectMcpMount(resident.session)
}

/**
 * The conditions under which a needed rebuild is deferred instead of performed,
 * one per guard in getOrCreateV2SessionInner. requireFreshInputs refuses changed
 * inputs exactly when any of them holds — computed here as the single source so a new
 * or changed guard cannot leave the refusal behind, which would silently run a
 * gated request on the previous caller's options (DESIGN.md hard rule 9).
 */
function assessRebuildDeferral(
  conversationId: string,
  consumer: ConsumerHandle | undefined
): { leased: boolean; awaitingInit: boolean; activeTurn: boolean; any: boolean } {
  const leased = sessionLeases.has(conversationId)
  const awaitingInit = turnsAwaitingInit.has(conversationId)
  const activeTurn = activeSessions.has(conversationId) || hasPendingSessionInput(conversationId) || Boolean(consumer?.isRunning && consumer.getActiveSessionState() !== null)
  return {
    leased,
    awaitingInit,
    activeTurn,
    any: leased || awaitingInit || activeTurn,
  }
}

async function getOrCreateV2SessionInner(
  spaceId: string,
  conversationId: string,
  sdkOptions: Record<string, any>,
  sessionId?: string,
  workDir?: string,
  consumerOptions?: SessionConsumerOptions,
  resolvedKbIds?: string[],
  buildMcpServers?: (mode?: ToolsetContextMode, projectMcp?: ProjectMcpConfig) => Record<string, unknown> | null,
  resolveKnowledgeBases?: () => KBReference[],
  gates?: SessionGates,
  automaticTools?: string
): Promise<V2SessionInfo['session']> {
  const engineId = sdkOptions.engineId as EngineId
  const sourceId = getSdkSourceId(sdkOptions)
  // Capture before any async creation work; never stamp a newer epoch on old options.
  const creationCredentialsGeneration = sdkOptions.credentialsGeneration ?? getCredentialsGeneration(sourceId)
  const currentFingerprint = computeCredentialsFingerprint(sdkOptions)
  // Knowledge context baked into the system prompt at creation. Not part of the
  // credentials fingerprint, so tracked separately to rebuild a session whose
  // resolved KB set or working directory has diverged (attach/detach, indexing
  // completed after creation, or a KB-chat/normal turn switch).
  const currentKnowledgeFingerprint =
    computeKnowledgeFingerprint(resolvedKbIds, workDir) + (gates?.creationContext ? `::${gates.creationContext}` : '')
  // Tool set + system prompt baked in eagerly by app chat / automation runs.
  // Main chat builds MCP servers lazily (buildMcpServers) and drives toolset
  // toggles via requestSessionRebuild; what it compares is which automatic
  // toolsets are available, so one that became available arrives next turn.
  const modelPolicyFingerprint = delegatedModelPolicyFingerprint()
  const currentInputsFingerprint = buildMcpServers
    ? `${modelPolicyFingerprint}|${automaticTools}`
    : computeSessionInputsFingerprint(sdkOptions)

  // Check if we have an existing session for this conversation
  const existing = v2Sessions.get(conversationId)
  if (existing) {
    // CRITICAL: First check if the underlying process is still alive
    // The CC subprocess may have been killed by OS (OOM, etc.) or crashed,
    // but our v2Sessions Map still holds a reference to the dead session.
    // We must check SDK's transport state (Single Source of Truth) before reusing.
    if (!isSessionTransportReady(existing.session)) {
      console.warn(`[Agent][${conversationId}] Session transport not ready (process dead), recreating...`)
      closeV2SessionForRebuild(conversationId, 'process not ready on acquisition', new Error('Chat session ended before the message was processed.'))
      // Fall through to create new session
    } else if (consumers.get(conversationId)?.isRunning === false) {
      // Consumer exited (e.g., race between session recreation and invalidateAllSessions
      // during OAuth token refresh). The CC process is alive but nobody is reading its
      // output — a zombie session. Rebuild to restore a healthy session + consumer.
      console.log(`[Agent][${conversationId}] Consumer exited, session is zombie — rebuilding`)
      closeV2SessionForRebuild(conversationId)
      // Fall through to create new session
    } else if (hasConsumablePendingRebuild(conversationId)) {
      // A rebuild was flagged while the session was busy or mid-creation and the
      // consumer has not hit a turn boundary since (it only consumes the flag at
      // turn end). Without this check the reuse path would ship one more turn on
      // the stale session — the "toolset toggle takes effect one turn late" bug.
      console.log(`[Agent][${conversationId}] Pending rebuild flagged and session idle — rebuilding now`)
      closeV2SessionForRebuild(conversationId)
      // Fall through to create new session (cleanup cleared the pending flag)
    } else {
      // Check if credentials have changed since session was created
      // This catches race conditions where session was created with stale credentials
      // (e.g., warm-up started before config save completed)
      const currentGen = getCredentialsGeneration(existing.sourceId)
      const engineChanged = existing.engineId !== undefined && existing.engineId !== engineId
      const mountedProjectMcp = getProjectMcpMount(existing.session)
      const projectMcpChanged = Boolean(mountedProjectMcp && (!gates?.desktopProjectTools || existing.spaceId !== spaceId))
      const needsDesktopInitialization = Boolean(gates?.desktopProjectTools && !existing.desktopProjectTools && isProjectMcpEnabled() && getProjectWorkingDir(spaceId))
      const needsPluginInitialization = Boolean(sdkOptions.pluginSkillConversationId && !existing.pluginSkillConversationId)
      const needsCredentialRebuild =
        engineChanged || projectMcpChanged || needsDesktopInitialization || needsPluginInitialization ||
        existing.sourceId !== sourceId ||
        existing.credentialsGeneration !== currentGen ||
        existing.credentialsFingerprint !== currentFingerprint ||
        existing.knowledgeFingerprint !== currentKnowledgeFingerprint ||
        existing.inputsFingerprint !== currentInputsFingerprint

      if (needsCredentialRebuild) {
        const consumer = consumers.get(conversationId)
        const deferral = assessRebuildDeferral(conversationId, consumer)

        // The guards below trade correctness-now for not destroying work in
        // flight, and hand back the session as it stands. A caller whose options
        // ARE a restriction cannot take that trade for those options — running
        // one more turn on the old ones is exactly the thing being prevented — so
        // it is told the session is not available instead. A credential or model
        // change on the same source still defers. A source switch fails closed.
        const restrictedInputsChanged = gates?.requireFreshInputs === true &&
          existing.inputsFingerprint !== currentInputsFingerprint
        if ((projectMcpChanged || needsDesktopInitialization) && deferral.any) {
          console.warn(`[Agent][${conversationId}] Refused to share desktop project tools with a different caller while busy`)
          throw new Error('This conversation is still working with a different set of project tools. Send your message again when it finishes.')
        }
        if ((engineChanged || restrictedInputsChanged || existing.sourceId !== sourceId) && deferral.any) {
          pendingConsumerRebuilds.add(conversationId)
          console.warn(
            `[Agent][${conversationId}] Refusing to reuse a busy session: ` +
            `${engineChanged ? `engine changed ${existing.engineId}→${engineId}` : restrictedInputsChanged ? 'restricted inputs changed' : `source changed ${existing.sourceId ?? 'legacy'}→${sourceId ?? 'legacy'}`}; ` +
            `the request was not started.`
          )
          throw new SessionOptionsStaleError(conversationId, engineChanged ? 'engine-switch' : restrictedInputsChanged ? 'restricted-inputs' : 'source-switch')
        }

        if (deferral.leased) {
          if (!pendingConsumerRebuilds.has(conversationId)) {
            console.warn(`[Agent][${conversationId}] Session rebuild deferred: source=${sourceId ?? 'legacy'} preparation lease still held; retaining the acquired instance`)
          }
          pendingConsumerRebuilds.add(conversationId)
          existing.lastUsedAt = Date.now()
          return existing.session
        }

        // Guard 0: A user turn is dispatched but not yet acknowledged by
        // system:init — the consumer looks idle, but rebuilding now (e.g. a
        // warm-up racing a just-sent message after a model switch) would
        // destroy the in-flight message. Defer like Guard 1.
        if (deferral.awaitingInit) {
          pendingConsumerRebuilds.add(conversationId)
          console.log(
            `[Agent][${conversationId}] Session rebuild deferred — a dispatched turn is awaiting system:init.`
          )
          existing.lastUsedAt = Date.now()
          return existing.session
        }

        // Guard 1: Consumer is actively processing a turn (mid-API-call, mid-tool, etc.)
        // Killing it now would destroy the in-flight response — the user loses the answer.
        // Instead, mark for deferred rebuild: the consumer checks pendingConsumerRebuilds
        // after each turn completes (session-consumer.ts consumePendingRebuild) and breaks
        // its loop, triggering a clean rebuild on the next sendMessage.
        if (deferral.activeTurn) {
          pendingConsumerRebuilds.add(conversationId)
          console.log(
            `[Agent][${conversationId}] Session rebuild deferred — consumer is actively processing a turn ` +
            `(gen ${existing.credentialsGeneration}→${currentGen}). Will rebuild after turn completes.`
          )
          existing.lastUsedAt = Date.now()
          return existing.session
        }

        // No active processing — safe to rebuild now.
        console.log(`[Agent][${conversationId}] Session inputs changed (gen ${existing.credentialsGeneration}→${currentGen}, fp ${existing.credentialsFingerprint}→${currentFingerprint}, kb ${existing.knowledgeFingerprint}→${currentKnowledgeFingerprint}, tools ${existing.inputsFingerprint ?? '∅'}→${currentInputsFingerprint ?? '∅'}), recreating session`)
        closeV2SessionForRebuild(conversationId)
        // Fall through to create new session
      } else {
        // Session is alive and credentials are current, reuse it
        console.log(`[Agent][${conversationId}] Reusing existing V2 session`)
        existing.lastUsedAt = Date.now()
        return existing.session
      }
    }
  }

  // Create new session
  // If sessionId exists, pass resume to let CC restore history from disk
  // After first message, the process stays alive and maintains context in memory
  enforceResidentSessionLimit(conversationId)
  console.log(`[Agent][${conversationId}] Creating new V2 session...`)


  if (resolveKnowledgeBases && sdkOptions.systemPrompt != null) {
    sdkOptions.systemPrompt = appendToSystemPrompt(sdkOptions.systemPrompt, buildKnowledgeSection(resolveKnowledgeBases()))
  }

  console.debug(`[Agent][${conversationId}] SDK options: model=${sdkOptions.model}, maxTurns=${sdkOptions.maxTurns}, mcpServers=[${Object.keys(sdkOptions.mcpServers || {}).join(', ')}], resume=${!!sessionId}`)

  const baseSystemPrompt = sdkOptions.systemPrompt

  // Handle session resumption with migration support
  let effectiveSessionId = sessionId
  let recoveredNativeSession = false
  const recoverNativeSession = async (error: unknown): Promise<void> => {
    if (recoveredNativeSession || !gates?.recoverNativeSession) throw error
    const content = await gates.recoverNativeSession()
    if (!content.trim()) throw error
    recoveredNativeSession = true
    effectiveSessionId = undefined
    sdkOptions = { ...sdkOptions, resume: undefined, strictResume: undefined, engineHandoffContent: content, engineHandoffRecovered: true }
    console.warn(`[Agent][${conversationId}] Native ${engineId} session unavailable; continuing from Halo's recorded context`)
  }
  // Halo must not silently discard history when both recovery sources fail.
  const recoverLegacySession = async (error: unknown): Promise<boolean> => {
    try {
      await recoverNativeSession(error)
      return true
    } catch (recoveryError) {
      console.warn(`[Agent][${conversationId}] Legacy session ${sessionId} has no transcript to continue from:`, recoveryError instanceof Error ? recoveryError.message : recoveryError)
      if (engineId === 'halo') throw recoveryError
      return false
    }
  }
  if (sessionId && engineId === 'dsh') {
    // A new harness process has no native history, even if given the previous id.
    await recoverNativeSession(new NativeSessionResumeError(engineId, sessionId))
  } else if (sessionId && workDir && engineId !== 'codex') {
    protectResumedHistory(sessionId, spaceId, conversationId, engineId === 'halo' && !sdkOptions.forkSession)
    // Attempt to migrate session file from old config directory if needed
    const sessionExists = await migrateSessionIfNeeded(workDir, sessionId, sdkOptions.env?.CLAUDE_CONFIG_DIR, engineId, sdkOptions.strictNativeResume === true)
    if (sessionExists) {
      console.log(`[Agent][${conversationId}] With resume: ${sessionId}`)
    } else {
      const lost = new NativeSessionResumeError(engineId, sessionId)
      if (sdkOptions.strictNativeResume) await recoverNativeSession(lost)
      else if (!await recoverLegacySession(lost)) {
        console.warn(`[Agent][${conversationId}] Legacy session ${sessionId} unavailable in the configured or legacy directories, starting fresh conversation`)
        effectiveSessionId = undefined
      }
    }
  } else if (sessionId) {
    console.log(`[Agent][${conversationId}] With resume: ${sessionId}`)
  }
  // The halo engine reads the stored record itself; with a transcript to fall
  // back on, it refuses a record that would come back with gaps.
  if (effectiveSessionId && engineId === 'halo') {
    sdkOptions = { ...sdkOptions, strictResume: true }
  }
  const startTime = Date.now()

  if (effectiveSessionId) {
    sdkOptions.resume = effectiveSessionId
  }
  // Keyed on the recorded id, not effectiveSessionId: a resumable conversation
  // keeps its goal with the engine, even when its transcript went missing.
  if (!sessionId) {
    applyGoalDraft(sdkOptions, conversationId)
  }
  // resolved-sdk handles sdkEngine switch (Halo SDK vs CC SDK) transparently.
  // Mark the creation window so a toolset toggle arriving during this await is
  // not lost (see requestSessionRebuild / sessionsUnderCreation).
  // Control imports this manager, so subscribe only while a native session is being created.
  const { onUserStop } = await import('./control')
  gates?.maintenanceSignal?.throwIfAborted()
  sessionsUnderCreation.add(conversationId)
  const creationAbort: AbortController = sdkOptions.abortController ?? new AbortController()
  const onMaintenanceAbort = () => creationAbort.abort(gates?.maintenanceSignal?.reason)
  gates?.maintenanceSignal?.addEventListener('abort', onMaintenanceAbort, { once: true })
  const stopSubscription = onUserStop(id => { if (id === conversationId) creationAbort.abort() })
  sdkOptions = { ...sdkOptions, abortController: creationAbort }
  let creationToolsetMode: ToolsetContextMode | undefined
  let projectMcpNames: Set<string> | undefined
  const prepareCreationTools = async (): Promise<void> => {
    creationAbort.signal.throwIfAborted()
    if (gates?.toolsetInstructions) {
      creationToolsetMode = 'automatic'
    }
    projectMcpNames = undefined
    const snapshot = gates?.desktopProjectTools && workDir ? await conversationProjectMcp(spaceId, conversationId, workDir) : undefined
    const projectMcp = snapshot && prepareProjectMcp(spaceId, snapshot, (await import('./toolsets/registry')).hasRegisteredToolset)
    creationAbort.signal.throwIfAborted()
    if (buildMcpServers) {
      const record = buildMcpServers(creationToolsetMode, projectMcp)
      if (record && Object.keys(record).length > 0) {
        sdkOptions.mcpServers = record
        applyMcpToolChoices(sdkOptions, engineId, spaceId)
      } else delete sdkOptions.mcpServers
    }
    const legacyOAuthServers = projectMcp && sdkOptions.mcpServers ? { ...sdkOptions.mcpServers } : sdkOptions.mcpServers
    if (projectMcp) {
      projectMcpNames = addProjectMcpServers(sdkOptions.mcpServers ??= {}, projectMcp)
    }
    // Programs the session runs share its browser exactly when its tools do,
    // so this follows the final server set.
    await applySessionHostEnvironment(sdkOptions)
    if (gates?.toolsetInstructions && creationToolsetMode) {
      sdkOptions.systemPrompt = appendToSystemPrompt(baseSystemPrompt, gates.toolsetInstructions(creationToolsetMode))
    }
    const creation = inFlightSessionCreations.get(conversationId)
    if (creation) {
      creation.onDemandToolLoading = usesOnDemandToolLoading(engineId, sdkOptions)
      creation.mcpContextAppIds = getMcpContextAppIds(sdkOptions.mcpServers)
    }
    assertMcpInstancesUnbound(conversationId, sdkOptions.mcpServers)
    await purgeStaleMcpOAuth(legacyOAuthServers, `session:${conversationId}`)
  }
  const startSession = async (): Promise<V2SDKSession> => {
    if (gates?.toolsetInstructions) {
      return createSession(sdkOptions, async () => {
        await prepareCreationTools()
        return sdkOptions
      }) as Promise<V2SDKSession>
    }
    await prepareCreationTools()
    return createSession(sdkOptions) as Promise<V2SDKSession>
  }
  let session: V2SDKSession
  try {
    try {
      session = await startSession()
    } catch (error) {
      if (!isNativeSessionResumeError(error)) throw error
      if (sdkOptions.strictNativeResume) await recoverNativeSession(error)
      else if (!await recoverLegacySession(error)) {
        console.warn(`[Agent][${conversationId}] Resuming legacy session ${sessionId} with what the engine can read`)
        sdkOptions = { ...sdkOptions, strictResume: undefined }
      }
      session = await startSession()
    }
    if (creationAbort.signal.aborted) {
      const entry = trackSessionClosure(conversationId, spaceId, new WeakRef(session), session.pid)
      entry.closeFailed = true
      if (!recordMaintenanceCleanup(spaceId, entry.finish)) await entry.finish()
      creationAbort.signal.throwIfAborted()
    }
    if (projectMcpNames?.size) recordProjectMcpMount(session, projectMcpNames)
    recordSessionMcpApps(session, sdkOptions.mcpServers)
  } finally {
    gates?.maintenanceSignal?.removeEventListener('abort', onMaintenanceAbort)
    stopSubscription.dispose()
    sessionsUnderCreation.delete(conversationId)
  }

  // Log PID for health system verification (via SDK patch)
  const pid = (session as any).pid
  console.log(`[Agent][${conversationId}] V2 session created in ${Date.now() - startTime}ms, PID: ${pid ?? 'unavailable'}`)

  const sdkEnv = ((sdkOptions as Record<string, unknown>).env || {}) as Record<string, string | undefined>
  console.log(`[Agent] session_create conv=${conversationId} pid=${pid ?? ''} model=${sdkOptions.model || ''} base_url=${sdkEnv.ANTHROPIC_BASE_URL || ''}`)
  console.log(`[SDK Config] session_env conv=${conversationId} ANTHROPIC_BASE_URL=${sdkEnv.ANTHROPIC_BASE_URL || ''} ANTHROPIC_API_KEY=${maskSecretForLog(sdkEnv.ANTHROPIC_API_KEY)} has_http_proxy=${Boolean(sdkEnv.HTTP_PROXY)} has_https_proxy=${Boolean(sdkEnv.HTTPS_PROXY)} has_no_proxy=${Boolean(sdkEnv.NO_PROXY)}`)

  // Register with health system for orphan detection
  const instanceId = getCurrentInstanceId()
  if (instanceId) {
    registerProcess({
      id: conversationId,
      pid: pid ?? null,
      type: 'v2-session',
      instanceId,
      startedAt: Date.now()
    })
  }

  // Keep the credential snapshot's version, even if config changed during creation.
  v2Sessions.set(conversationId, {
    engineId,
    desktopProjectTools: gates?.desktopProjectTools,
    pluginSkillConversationId: sdkOptions.pluginSkillConversationId,
    onDemandToolLoading: usesOnDemandToolLoading(engineId, sdkOptions),
    mcpContextAppIds: getMcpContextAppIds(sdkOptions.mcpServers),
    session,
    spaceId,
    conversationId,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    sourceId,
    imageInput: {
      model: sdkOptions.apiCredentials?.model ?? sdkOptions.model ?? '',
      supportsVision: sdkOptions.apiCredentials?.supportsVision,
      visionOverride: sdkOptions.apiCredentials?.visionOverride,
      ocrAvailable: Boolean(sdkOptions.mcpServers?.ocr),
    },
    credentialsGeneration: creationCredentialsGeneration,
    credentialsFingerprint: currentFingerprint,
    knowledgeFingerprint: currentKnowledgeFingerprint,
    inputsFingerprint: currentInputsFingerprint,
  })
  const exitUnsubscribe = registerProcessExitListener(session, conversationId)
  const registered = v2Sessions.get(conversationId)
  if (registered?.session !== session) {
    exitUnsubscribe?.()
    throw new Error('The engine session ended during initialization')
  }
  registered.exitUnsubscribe = exitUnsubscribe
  if (!isSessionTransportReady(session)) {
    cleanupSession(conversationId, 'process ended during initialization')
    throw new Error('The engine session ended during initialization')
  }

  if (creationToolsetMode) publishToolsetContextMode(spaceId, conversationId, creationToolsetMode)

  if (typeof sdkOptions.engineHandoffContent === 'string' && sdkOptions.engineHandoffContent) {
    const sink = consumerOptions?.sink
    pendingEngineHandoffs.set(session, {
      text: sdkOptions.engineHandoffContent,
      ...(sdkOptions.engineHandoffRecovered === true && sink?.onContinuedFromRecord
        ? { onSent: () => sink.onContinuedFromRecord?.() } : {}),
    })
  }

  // Start cleanup if not already running
  startSessionCleanup()

  // Start the persistent consumer for surfaces that supplied a sink (space chat,
  // app chat). Automation runs drive their own processStream() and pass none, so
  // nothing competes for the stream.
  if (consumerOptions) {
    const sink = engineId === 'halo' && gates?.toolsetInstructions && isSpaceConversationId(conversationId)
      ? registerFreshHistory(consumerOptions.sink, spaceId, conversationId, session, sdkOptions)
      : consumerOptions.sink
    const consumer = startConsumer(session, {
      spaceId, conversationId, ...consumerOptions, engineId,
      sink: bindSinkToEngine(sink, engineId),
    })
    const mediaServer = sdkOptions.mcpServers?.[MEDIA_SERVER_ID]
    if (mediaServer) bindMediaTurn(mediaServer, () => consumer.getActiveSessionState()?.abortController.signal)
    const imageServer = sdkOptions.mcpServers?.[IMAGE_SERVER_ID]
    if (imageServer && bindImageTurn(imageServer, () => consumer.getActiveSessionState())) {
      registered.invalidateImageAttachments = () => {
        const turn = consumer.getActiveSessionState()
        if (turn) turn.images = undefined
        for (const lease of pendingSessionTurns.get(session) ?? []) lease.turnImages = undefined
      }
    }
    consumers.set(conversationId, consumer)
    console.log(`[Agent][${conversationId}] Persistent consumer started`)
  }

  return session
}

// ============================================
// Session Warm-up
// ============================================

/**
 * Warm up V2 Session (called when user switches conversations)
 *
 * Pre-initialize or reuse V2 Session to avoid delay when sending messages.
 * Frontend calls this when user clicks a conversation, no need to wait for completion.
 *
 * Flow:
 * 1. User clicks conversation A → frontend immediately calls ensureSessionWarm()
 * 2. V2 Session initializes in background (non-blocking UI)
 * 3. User finishes typing and sends → V2 Session ready, send directly (fast)
 *
 * Important: Parameters must be identical to sendMessage for session reliability
 */
export async function ensureSessionWarm(
  spaceId: string,
  conversationId: string,
  maintenanceSignal?: AbortSignal,
  purpose: 'speculative' | 'goal' = 'speculative',
): Promise<void> {
  return runSpaceOperation(spaceId, conversationId, signal => ensureSessionWarmInner(spaceId, conversationId, signal, purpose), maintenanceSignal)
}

async function ensureSessionWarmInner(spaceId: string, conversationId: string, maintenanceSignal: AbortSignal, purpose: 'speculative' | 'goal'): Promise<void> {
  const resident = v2Sessions.get(conversationId)
  if (resident && getProjectMcpMount(resident.session)) return
  const workDir = getWorkingDir(spaceId)
  const conversation = getConversation(spaceId, conversationId)
  if (!conversation) return
  const engineId = await resolveConversationEngine(conversation, getSessionEngineId(conversationId), isSessionBusy(conversationId))
  const desktopProjectTools = purpose === 'speculative' && engineId === 'halo'
  const continuation = await prepareConversationContinuation(spaceId, conversationId, conversation, engineId)
  const sessionId = continuation.resumeSessionId
  const electronPath = getHeadlessElectronPath()

  // The conversation's pinned account, or the global selection when it has no
  // pin or the pinned account was removed. Must match sendMessage's resolution
  // exactly so the warmed session isn't immediately rebuilt on the first
  // message (fingerprint mismatch).
  const credentials = await getApiCredentialsForSelection(conversation)
  assertSpaceOperationCurrent(maintenanceSignal)
  console.log(`[Agent] Session warm using: ${credentials.provider}, model: ${credentials.model}`)

  // Resolve credentials for SDK (handles OpenAI compat router for non-Anthropic providers).
  // The conversation's own level, as the first send will resolve it.
  const pickedEffort = pickReasoningEffort(conversation?.reasoningEffort)
  const resolvedCredentials = await resolveCredentialsForSdk(credentials, pickedEffort, engineId)

  // Creation-time MCP servers: assembled lazily at actual session creation
  // (must match sendMessage exactly to avoid a session rebuild on the first message).
  const buildMcpServers = (toolContextMode?: ToolsetContextMode, projectMcp?: ProjectMcpConfig): Record<string, unknown> | null => {
    const dbMcpServers = projectMcp ? buildInstalledMcpServers(projectMcp.installed) : getDbMcpServers(spaceId)
    const record: Record<string, unknown> = dbMcpServers ? { ...dbMcpServers } : {}
    Object.assign(record, buildCreationTimeServers({
      spaceId, conversationId, workDir, toolContextMode,
      mediaAccess: mediaAccess(credentials, engineId, sdkOptions.disallowedTools),
      executionOptions: () => captureToolsetExecutionOptions(sdkOptions, engineId, record),
      modelContext: credentials.sourceId ? () => getSessionDelegatedModelContext(v2Sessions.get(conversationId)?.session) ?? captureDelegatedModelContext(
        { modelSourceId: credentials.sourceId!, modelId: credentials.model }, engineId, sdkOptions, undefined, credentials.capabilities) : undefined,
      modelSelection: credentials.sourceId
        ? { modelSourceId: credentials.sourceId, modelId: credentials.model }
        : undefined,
    }, record))
    return Object.keys(record).length > 0 ? record : null
  }

  // Knowledge context. Must match sendMessage exactly: the first turn reuses
  // this warm session (fingerprint unchanged), so a warm session built without
  // knowledge would leave the KB out of the model's context for the whole
  // session. Ids are resolved cheaply here for the fingerprint; the index
  // content is read only if a session is actually created.
  const resolvedKbIds = resolveConversationKnowledgeBaseIds(conversation)
  const resolveKnowledgeBases = (): KBReference[] => resolveConversationKnowledgeBases(conversation)
  const spaceMemory = resolveSpaceMemorySession(spaceId, conversationId)

  // Build SDK options using shared configuration
  const sdkOptions = await buildUserSessionSdkOptions({
    engineId,
    // Must match send-message.ts: a warmed session is reused for the first
    // turn, so deriving this differently there would hand that turn a process
    // whose credentials disagree with its tools.
    selfApiAccess: true,
    organizationAccess: true,
    credentials: resolvedCredentials,
    workDir,
    electronPath,
    spaceId,
    conversationId,
    stderrHandler: (data: string) => {
      console.error(`[Agent][${conversationId}] CLI stderr (warm):`, data)
    },
    toolsetIndex: engineId === 'halo' ? '' : buildToolsetSection(spaceId, conversationId),
    // Must match send-message.ts, whose first turn reuses this session.
    memoryInstructions: spaceMemory?.instructions,
    memoryGuard: spaceMemory?.guard,
  })

  if (purpose === 'speculative' && engineId === 'halo') sdkOptions.pluginSkillConversationId = conversationId
  sdkOptions.strictNativeResume = continuation.strictNativeResume
  if (continuation.engineHandoffContent) sdkOptions.engineHandoffContent = continuation.engineHandoffContent

  applySessionReasoningEffort(sdkOptions, resolvedCredentials.capabilities, pickedEffort)

  try {
    const session = await getOrCreateV2Session(
      spaceId, conversationId, sdkOptions, sessionId, workDir,
      {
        displayModel: resolvedCredentials.displayModel,
        contextWindow: resolvedCredentials.capabilities?.contextWindow,
        sink: createConversationSink(spaceId, conversationId, continuation.engineState),
      },
      resolvedKbIds,
      buildMcpServers,
      resolveKnowledgeBases,
      {
        maintenanceSignal,
        desktopProjectTools: desktopProjectTools || undefined,
        creationContext: spaceMemory?.contextKey,
        toolsetInstructions: (mode: ToolsetContextMode) => engineId === 'halo' ? buildToolsetSection(spaceId, conversationId, mode) : '',
        recoverNativeSession: sessionId ? async () => (await prepareConversationContinuation(
          spaceId, conversationId, conversation, engineId, { forceHandoff: true }
        )).engineHandoffContent ?? '' : undefined,
      }
    )

    // Ensure consumer's displayModel is up-to-date (same as sendMessage)
    updateConsumerDisplayModel(
      conversationId, resolvedCredentials.displayModel, resolvedCredentials.capabilities?.contextWindow
    )

    // Fetch supported commands from SDK and send to renderer
    // This provides slash commands immediately without needing to send a message
    try {
      const commands = await (session as any).query.supportedCommands()

      // Extract command names (no need to parse skills here, frontend will handle it)
      const slashCommands = commands.map((cmd: any) => cmd.name)

      // Send session-info to renderer (same format as system:init message)
      emitAgentEvent('agent:session-info', spaceId, conversationId, {
        engineId,
        slashCommands,
        skills: [],  // Let frontend/later logic handle classification
        agents: []   // Not available from supportedCommands
      })
    } catch (error) {
      console.error(`[Agent] Failed to fetch supported commands:`, error)
      // Non-fatal: commands will be available after first message
    }
  } catch (error) {
    console.error(`[Agent] Failed to warm up session ${conversationId}:`, error)
    // Don't throw on warm-up failure, sendMessage() will reinitialize (just slower)
  }
}

// ============================================
// Session Lifecycle
// ============================================

/**
 * Close V2 session for a conversation
 */
export function closeV2Session(conversationId: string): void {
  mcpRebuildRequested.delete(conversationId)
  cleanupSession(conversationId, 'explicit close')
}

/**
 * Close all V2 sessions (for app shutdown)
 */
export function closeAllV2Sessions(): void {
  const count = v2Sessions.size
  console.log(`[Agent] Closing all ${count} V2 sessions`)

  for (const convId of Array.from(v2Sessions.keys())) {
    cleanupSession(convId, 'app shutdown')
  }

  stopSessionCleanup()
}

/**
 * Get the consumer handle for a conversation (if one exists).
 * Used by send-message.ts to notify the consumer of user-initiated turns.
 */
export function getConsumerHandle(conversationId: string): ConsumerHandle | null {
  return consumers.get(conversationId) || null
}

/**
 * Update the display model on an existing consumer.
 * Called by sendMessage/ensureSessionWarm to keep displayModel in sync after
 * model switches without requiring a full session rebuild.
 */
export function updateConsumerDisplayModel(
  conversationId: string,
  displayModel: string,
  contextWindow?: number
): void {
  const consumer = consumers.get(conversationId)
  if (consumer) {
    consumer.updateDisplayModel(displayModel, contextWindow)
  }
}

/**
 * Check and consume a pending rebuild flag for a consumer session.
 * Called by session-consumer after each turn to determine if it should
 * break its loop (triggering session rebuild on next sendMessage).
 *
 * @returns true if the session had a pending rebuild (flag is consumed)
 */
export function consumePendingRebuild(conversationId: string): boolean {
  if (sessionLeases.has(conversationId) || turnsAwaitingInit.has(conversationId) ||
    inFlightSessionCreations.has(conversationId) || hasPendingSessionInput(conversationId)) return false
  if (pendingConsumerRebuilds.has(conversationId)) {
    pendingConsumerRebuilds.delete(conversationId)
    return true
  }
  return false
}

/**
 * Get all conversation IDs that have a running consumer.
 * Used by control.ts to enumerate all active sessions (including consumer-based).
 */
export function getRunningConsumerIds(): string[] {
  const ids: string[] = []
  for (const [convId, consumer] of consumers.entries()) {
    if (consumer.isRunning) {
      ids.push(convId)
    }
  }
  return ids
}

// Note: checkPendingInvalidation was removed. Consumer-based sessions no longer
// use pendingInvalidations — they are skipped during invalidateAllSessions (like
// the old architecture) and force-rebuilt on the next sendMessage when
// getOrCreateV2Session detects stale credentials. pendingInvalidations is now
// only used for legacy callers (app-chat/execute) via unregisterActiveSession.

/**
 * Invalidate all V2 sessions due to API config change.
 * Called by config.service via callback when API config changes.
 *
 * Sessions are closed immediately, but users are not interrupted.
 * New sessions will be created with updated config on next message.
 */
export function invalidateAllSessions(): void {
  for (const conversationId of inFlightSessionCreations.keys()) {
    requestSessionRebuild(conversationId, 'API config change')
  }
  const count = v2Sessions.size
  if (count === 0) {
    console.log('[Agent] No resident sessions to invalidate; in-flight creations marked for rebuild')
    return
  }

  console.log(`[Agent] Invalidating ${count} sessions due to API config change`)

  for (const convId of Array.from(v2Sessions.keys())) {
    // Legacy path (app-chat/execute): defer closing until unregisterActiveSession
    if (activeSessions.has(convId)) {
      pendingInvalidations.add(convId)
      console.log(`[Agent] Deferring session close until legacy turn idle: ${convId}`)
      continue
    }

    if (sessionLeases.has(convId) || turnsAwaitingInit.has(convId)) {
      pendingConsumerRebuilds.add(convId)
      continue
    }

    // Consumer path (chat conversations): mark for deferred rebuild.
    // The consumer will break its loop after the current turn completes,
    // and the next sendMessage will create a fresh session with new credentials.
    const consumer = consumers.get(convId)
    if (consumer && consumer.isRunning) {
      pendingConsumerRebuilds.add(convId)
      console.log(`[Agent] Marking consumer session for rebuild after current turn: ${convId}`)
      continue
    }

    cleanupSession(convId, 'API config change')
  }

  console.log('[Agent] All sessions invalidated, will use new config on next message')
}

/**
 * Invalidate sessions belonging to a specific space: an MCP installed,
 * uninstalled, paused or resumed in it, or its working directory changed.
 *
 * Global MCP changes (spaceId=null) affect all spaces → use invalidateAllSessions() instead.
 * Space-scoped MCP changes only affect that space's sessions.
 *
 * Active (in-flight) sessions are deferred via pendingInvalidations,
 * consistent with invalidateAllSessions() behavior.
 *
 * @param reason - What changed, for the log
 */
export function invalidateSessionsForSpace(spaceId: string, reason = 'MCP change'): void {
  let count = 0
  for (const [convId, info] of Array.from(v2Sessions.entries())) {
    if (info.spaceId !== spaceId) continue

    // Legacy path (app-chat/execute): defer closing until unregisterActiveSession
    if (activeSessions.has(convId)) {
      pendingInvalidations.add(convId)
      console.log(`[Agent][${convId}] ${reason}: deferring session close until legacy turn idle`)
      count++
      continue
    }

    if (sessionLeases.has(convId) || turnsAwaitingInit.has(convId)) {
      pendingConsumerRebuilds.add(convId)
      count++
      continue
    }

    // Consumer path: mark for deferred rebuild after current turn completes
    const consumer = consumers.get(convId)
    if (consumer && consumer.isRunning) {
      pendingConsumerRebuilds.add(convId)
      console.log(`[Agent][${convId}] ${reason}: marking consumer session for rebuild`)
      count++
      continue
    }

    cleanupSession(convId, reason)
    count++
  }

  if (count > 0) {
    console.log(`[Agent] Invalidated ${count} session(s) in space ${spaceId} due to ${reason}`)
  }
}

/**
 * Whether anything in the space is running or about to: a turn being created,
 * prepared, dispatched or answered. Synchronous, so a caller can act on a "no"
 * before anything else starts.
 */
export function isSpaceBusy(spaceId: string): boolean {
  if (hasSpaceOperations(spaceId)) return true
  for (const state of activeSessions.values()) {
    if (state.spaceId === spaceId) return true
  }
  for (const creation of inFlightSessionCreations.values()) {
    if (creation.spaceId === spaceId) return true
  }
  for (const [conversationId, info] of v2Sessions) {
    if (info.spaceId !== spaceId) continue
    if (isSessionBusy(conversationId) || turnsAwaitingInit.has(conversationId)) return true
  }
  return false
}

function spaceWorkspaceWork(spaceId: string, activeIds = getSpaceOperationConversationIds(spaceId)): Set<string> {
  for (const id of getQuestionConversationsForSpace(spaceId)) activeIds.add(id)
  for (const [id, state] of activeSessions) if (state.spaceId === spaceId) activeIds.add(id)
  for (const [id, creation] of inFlightSessionCreations) if (creation.spaceId === spaceId) activeIds.add(id)
  for (const [id, info] of v2Sessions) if (info.spaceId === spaceId && isSessionBusy(id)) activeIds.add(id)
  return activeIds
}

/** On-demand maintenance preview; each busy conversation is counted only once. */
export function countSpaceWorkspaceWork(spaceId: string, options?: { ordinaryOnly?: boolean }): number {
  const work = spaceWorkspaceWork(spaceId)
  return options?.ordinaryOnly ? [...work].filter(isSpaceConversationId).length : work.size
}

/** Synchronously fences one space. Release in finally, after commit or rollback. */
export function beginSpaceMaintenance(spaceId: string): {
  readonly activeWorkCount: number
  stopAndDrain(): Promise<void>
  release(): void
} {
  const fence = beginSpaceOperationMaintenance(spaceId)
  const activeWorkCount = spaceWorkspaceWork(spaceId, fence.conversationIds).size
  let draining: Promise<void> | undefined
  return {
    activeWorkCount,
    stopAndDrain() {
      return draining ??= withDrainTimeout((async () => {
        rejectQuestionsForSpace(spaceId)
        for (const state of activeSessions.values()) {
          if (state.spaceId === spaceId) state.abortController.abort('Workspace maintenance')
        }
        for (const [id, info] of [...v2Sessions]) {
          if (info.spaceId !== spaceId) continue
          getConsumerHandle(id)?.getActiveSessionState()?.abortController.abort('Workspace maintenance')
          if (info.session.withdrawUnreadInput) {
            recordMaintenanceCleanup(spaceId, async () => { await info.session.withdrawUnreadInput!() })
          }
          closeV2SessionForRebuild(id, 'workspace maintenance')
        }
        await Promise.all(fence.state.operations.map(operation => operation.done))
        // A cancelled native creation may have returned a session just before its abort was observed.
        await Promise.all(fence.state.cleanups)
        console.log(`[Agent] Workspace maintenance drained: space=${spaceId}, activeWork=${activeWorkCount}`)
      })()).catch(error => {
        console.error(`[Agent] Workspace maintenance failed; files must be preserved: space=${spaceId}`, error)
        throw error
      })
    },
    release: fence.release,
  }
}

/** Keep acquisition fenced through the last native write and the visible record's removal. */
export async function deleteSpaceConversation(spaceId: string, conversationId: string, remove: () => boolean): Promise<boolean> {
  if (!isSpaceConversationId(conversationId) || !/^[a-zA-Z0-9_-]+$/.test(conversationId)) return false
  const resident = v2Sessions.get(conversationId)
  if (resident && resident.spaceId !== spaceId) return false
  const temporary = spaceId === 'halo-temp' ? getTemporaryChat(conversationId) : undefined
  if (!temporary && hasDispatchedTurn(conversationId)) throw new Error('CONVERSATION_RUNNING')
  return withConversationDeletion(spaceId, conversationId, async drained => {
    if (!temporary && isEvictionUnsafe(conversationId)) throw new Error('CONVERSATION_BUSY')
    if (!temporary && resident && resident.engineId !== 'halo' && !pendingSessionClosures.has(conversationId) &&
        !hasConversationHistoryRegistration(spaceId, conversationId)) {
      closeV2Session(conversationId)
      return remove()
    }
    if (temporary) {
      const { stopGeneration } = await import('./control')
      try { await withDrainTimeout(stopGeneration(conversationId, { reason: 'user' })) }
      catch (error) { console.warn(`[Agent] Temporary chat interrupt failed; closing conv=${conversationId}`, error) }
    }
    await Promise.all([withDrainTimeout(drained), closeSessionAndWait(conversationId, 'conversation deleted')])
    // Cancelled creation can retire a writer after the first close captured its pending set.
    if (temporary && pendingSessionClosures.has(conversationId)) await closeSessionAndWait(conversationId, 'temporary chat drained')
    if (!remove()) return false
    await removeConversationHistory(spaceId, conversationId, () => temporary?.workDir ?? getWorkingDir(spaceId))
    return true
  }, Boolean(temporary))
}

interface PendingSessionClosure {
  session: WeakRef<V2SDKSession>
  closeFailed: boolean
  finish(timeoutMs?: number): Promise<void>
}
const pendingSessionClosures = new Map<string, Set<PendingSessionClosure>>()

// Losing the writer to GC is not proof of shutdown. Keep the veto, not the session graph.
function trackSessionClosure(conversationId: string, spaceId: string, session: WeakRef<V2SDKSession>, pid: number | null | undefined): PendingSessionClosure {
  const pending = pendingSessionClosures.get(conversationId) ?? new Set<PendingSessionClosure>()
  let attempt: Promise<void> | undefined
  const finish = async (timeoutMs?: number) => {
    const writer = session.deref()
    if (!writer) throw new Error('The previous session could not be verified. Restart Halo before deleting its files.')
    if (entry.closeFailed) {
      writer.close()
      entry.closeFailed = false
    }
    await waitForSessionCleanup(writer, pid, timeoutMs)
    forget()
    pending.delete(entry)
    if (!pending.size && pendingSessionClosures.get(conversationId) === pending) pendingSessionClosures.delete(conversationId)
  }
  const entry: PendingSessionClosure = {
    session, closeFailed: false,
    finish: timeoutMs => attempt ??= finish(timeoutMs).catch(error => { attempt = undefined; throw error }),
  }
  const forget = retainSpaceCleanup(spaceId, entry.finish)
  pending.add(entry)
  pendingSessionClosures.set(conversationId, pending)
  return entry
}

/** Closes the current manager-owned instance and requires persistence and process exit. */
export async function closeSessionAndWait(conversationId: string, reason: string, timeoutMs = 10_000): Promise<void> {
  rejectQuestionsForConversation(conversationId)
  const info = v2Sessions.get(conversationId)
  if (info) {
    trackSessionClosure(conversationId, info.spaceId, new WeakRef(info.session), info.session.pid)
    const closeError = closeV2SessionForRebuild(conversationId, reason)
    if (closeError) throw closeError
  }
  await Promise.all([...(pendingSessionClosures.get(conversationId) ?? [])].map(entry => entry.finish(timeoutMs)))
}

/**
 * Close every session of a space that is safe to close, and resolve once
 * their engine processes have exited or `timeoutMs` passed. Windows will not
 * remove a folder that a live process works in, so a space's folder can only
 * be deleted after this. Busy sessions are left running: check isSpaceBusy first.
 */
export async function closeSpaceSessions(spaceId: string, reason: string, timeoutMs = 3000): Promise<void> {
  const pids: number[] = []
  const flushes: Promise<void>[] = []
  for (const [conversationId, info] of Array.from(v2Sessions.entries())) {
    if (info.spaceId !== spaceId || isEvictionUnsafe(conversationId)) continue
    // Read before closing: adapters drop their process handle on close().
    const pid = info.session.pid
    if (typeof pid === 'number') pids.push(pid)
    closeV2SessionForRebuild(conversationId, reason)
    if (info.session.flush) flushes.push(info.session.flush())
  }
  if (flushes.length) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(flushes),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Engine session cleanup has not finished')), timeoutMs)
        }),
      ])
    } catch (error) {
      console.warn(`[Agent] Space ${spaceId}: session cleanup incomplete; folder removal must wait`, error)
      throw error
    } finally { clearTimeout(timer) }
  }
  if (pids.length === 0) return

  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const deadline = Date.now() + timeoutMs
  while (pids.some(isAlive) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  const lingering = pids.filter(isAlive)
  if (lingering.length > 0) {
    console.warn(`[Agent] Space ${spaceId}: engine process(es) ${lingering.join(', ')} still running ${timeoutMs}ms after close`)
  }
}

/**
 * Invalidate all IM channel sessions (but not native Halo chat sessions).
 * Called when IM channel config is reloaded, so permission changes take effect
 * on the next inbound message without requiring a manual /halo-clear.
 *
 * Uses {@link isImSessionKey} from im-keys.ts (single source of truth for
 * key format) to distinguish IM sessions from native chat and automation runs.
 */
export function invalidateImSessions(): void {
  let count = 0
  for (const convId of Array.from(v2Sessions.keys())) {
    if (!isImSessionKey(convId)) continue

    if (activeSessions.has(convId)) {
      pendingInvalidations.add(convId)
      console.log(`[Agent][${convId}] IM config changed, deferring session close until idle`)
      count++
      continue
    }

    if (sessionLeases.has(convId) || turnsAwaitingInit.has(convId)) {
      pendingConsumerRebuilds.add(convId)
      count++
      continue
    }

    const consumer = consumers.get(convId)
    if (consumer && consumer.isRunning) {
      pendingConsumerRebuilds.add(convId)
      console.log(`[Agent][${convId}] IM config changed, marking consumer for rebuild`)
      count++
      continue
    }

    cleanupSession(convId, 'IM config change')
    count++
  }

  if (count > 0) {
    console.log(`[Agent] Invalidated ${count} IM session(s) due to channel config reload`)
  }
}

// ============================================
// Active Session State
// ============================================

/**
 * Create a new active session state
 */
export function createSessionState(
  spaceId: string,
  conversationId: string,
  abortController: AbortController
): SessionState {
  return {
    abortController,
    spaceId,
    conversationId,
    thoughts: []
  }
}

/**
 * Register an active session
 */
export function registerActiveSession(conversationId: string, state: SessionState): void {
  activeSessions.set(conversationId, state)
}

/**
 * Unregister an active session
 */
export function unregisterActiveSession(conversationId: string): void {
  activeSessions.delete(conversationId)

  if (pendingInvalidations.has(conversationId)) {
    pendingInvalidations.delete(conversationId)
    closeV2Session(conversationId)
  }
}

/**
 * Get an active session by conversation ID
 */
export function getActiveSession(conversationId: string): SessionState | undefined {
  return activeSessions.get(conversationId)
}

// ============================================
// MCP Connection Retries
// ============================================

interface McpRebuildSpent {
  stage: 'retried' | 'recovered'
  /** The session built for this stage reported the server failed again (logged once). */
  capped: boolean
  /** Set when a tool call found the server gone: the engine had reported it connected. */
  callFailedAt?: number
}

/**
 * Rebuilds already spent on a failing MCP server, per conversation: 'retried'
 * once its session reported the server failed, 'recovered' once the server was
 * seen connecting again after that. Kept across the rebuild it asked for and
 * dropped by any other teardown of the conversation's session, when the
 * session connects the server (for a failure a tool call found, only once
 * MCP_CALL_FAILURE_WINDOW_MS has passed), and on any MCP configuration change.
 * The cap matters for a server that passes Halo's probe but never connects in
 * the engine (a proxy or PATH only the engine sees): it would otherwise rebuild
 * the session at every recovery report.
 */
const mcpRebuildsSpent = new Map<string, Map<string, McpRebuildSpent>>()

/**
 * The result of a tool call whose MCP server dropped mid-session and was not
 * reconnected. Claude Code CLI 2.1.89 then fails every later call to that server
 * while its status reports still say connected; the halo engine returns the
 * same text, with a final period, while it reconnects in the background.
 */
const MCP_NOT_CONNECTED_RESULT = /^MCP server "(.+)" is not connected\.?$/

/**
 * A call that finds the server gone this soon after an earlier call failure
 * counts as the same failure, so a server that connects but cannot serve calls
 * rebuilds a conversation's session at most once in this time.
 */
const MCP_CALL_FAILURE_WINDOW_MS = 5 * 60_000

/** Conversations whose next session teardown is a rebuild asked for by an MCP failure. */
const mcpRebuildRequested = new Set<string>()

function requestMcpRebuild(conversationId: string, reason: string): void {
  mcpRebuildRequested.add(conversationId)
  requestSessionRebuild(conversationId, reason)
}

/**
 * Engines connect MCP servers when a session starts and do not retry one that
 * failed; the session goes on without its tools. A server that drops
 * mid-session can stay unusable the same way. Called with every SDK message a
 * chat consumer reads, it acts only on the per-turn status report
 * (`mcp_servers`) and on tool results saying a server is not connected: it
 * records the failed servers and rebuilds the session the way an MCP toggle
 * does — deferred past a running turn — so the next message starts with a
 * fresh connection attempt.
 */
export function noteSessionMcpStatus(conversationId: string, session: V2SDKSession, sdkMessage: unknown): void {
  const msg = sdkMessage as { type?: unknown; mcp_servers?: unknown; message?: { content?: unknown } } | null
  if (msg?.type === 'user') {
    const gone = serversFoundGoneByCalls(msg.message?.content)
    if (gone && v2Sessions.get(conversationId)?.session === session) {
      spendMcpRebuilds(conversationId, gone, true)
    }
    return
  }
  if (msg?.type !== 'system' || !Array.isArray(msg.mcp_servers)) return
  const info = v2Sessions.get(conversationId)
  if (info?.session !== session) return

  const now = Date.now()
  const spent = mcpRebuildsSpent.get(conversationId)
  const failed: string[] = []
  for (const server of msg.mcp_servers as Array<{ name?: unknown; status?: unknown }>) {
    if (typeof server?.name !== 'string') continue
    if (server.status === 'failed') failed.push(server.name)
    else if (server.status === 'connected') {
      const entry = spent?.get(server.name)
      if (entry && !isRecentCallFailure(entry, now)) spent?.delete(server.name)
    }
  }
  if (spent?.size === 0) mcpRebuildsSpent.delete(conversationId)
  info.failedMcpServers = failed.length > 0 ? failed : undefined
  spendMcpRebuilds(conversationId, failed, false, now)
}

function isRecentCallFailure(entry: McpRebuildSpent, now: number): boolean {
  return entry.callFailedAt !== undefined && now - entry.callFailedAt < MCP_CALL_FAILURE_WINDOW_MS
}

/** Servers that a tool result frame says are not connected. */
function serversFoundGoneByCalls(content: unknown): string[] | undefined {
  if (!Array.isArray(content)) return undefined
  let names: string[] | undefined
  for (const block of content as Array<{ type?: unknown; is_error?: unknown; content?: unknown }>) {
    if (block?.type !== 'tool_result' || block.is_error !== true) continue
    const parts = block.content
    const text = typeof parts === 'string'
      ? parts
      : Array.isArray(parts) && parts.length === 1 ? (parts[0] as { text?: unknown } | null)?.text : undefined
    const name = typeof text === 'string' ? MCP_NOT_CONNECTED_RESULT.exec(text)?.[1] : undefined
    if (name && !names?.includes(name)) (names ??= []).push(name)
  }
  return names
}

/**
 * Spends the rebuild budget on servers the current session found failed —
 * at its start, or in a tool call — and asks for one rebuild if any had budget left.
 */
function spendMcpRebuilds(conversationId: string, failed: string[], byCall: boolean, now = Date.now()): void {
  if (failed.length === 0) return
  // A mounted server that failed at init or during a call is unavailable until the session is rebuilt.
  const imageInput = v2Sessions.get(conversationId)?.imageInput
  if (imageInput && failed.includes('ocr')) imageInput.ocrAvailable = false
  const spent = mcpRebuildsSpent.get(conversationId) ?? new Map<string, McpRebuildSpent>()
  const retry: string[] = []
  const capped: string[] = []
  for (const name of failed) {
    const entry = spent.get(name)
    if (!entry || (entry.callFailedAt !== undefined && !isRecentCallFailure(entry, now))) {
      spent.set(name, byCall ? { stage: 'retried', capped: false, callFailedAt: now } : { stage: 'retried', capped: false })
      retry.push(name)
      continue
    }
    // Failing at the start again makes a later 'connected' report proof that it works.
    if (!byCall) delete entry.callFailedAt
    if (!entry.capped && !isRebuildPending(conversationId)) {
      entry.capped = true
      const next = entry.callFailedAt !== undefined
        ? `rebuilds on a call failure after ${MCP_CALL_FAILURE_WINDOW_MS / 60_000} min`
        : entry.stage === 'retried' ? 'rebuilds once more when seen connecting' : 'no further automatic rebuilds'
      capped.push(`${name} (${next})`)
    }
  }
  mcpRebuildsSpent.set(conversationId, spent)

  if (capped.length > 0) {
    console.log(`[Agent][${conversationId}] MCP server(s) still failing after a rebuild: ${capped.join(', ')}`)
  }
  if (retry.length === 0) return

  const failure = byCall ? 'not connected in a tool call' : 'failed to connect'
  console.log(`[Agent][${conversationId}] MCP server(s) ${failure}: ${retry.join(', ')} — rebuilding the session for the next message`)
  requestMcpRebuild(conversationId, `MCP server ${failure}: ${retry.join(', ')}`)
}

/** A rebuild is already flagged for this session, or its consumer stopped for one. */
function isRebuildPending(conversationId: string): boolean {
  return pendingConsumerRebuilds.has(conversationId) ||
    pendingInvalidations.has(conversationId) ||
    consumers.get(conversationId)?.isRunning === false
}

// A server that some sessions could not use connects again (probe, connection
// test, another session): rebuild each of them once more.
onMcpServerRecovered((name) => {
  for (const [conversationId, info] of Array.from(v2Sessions)) {
    if (!info.failedMcpServers?.includes(name) || isRebuildPending(conversationId)) continue
    const spent = mcpRebuildsSpent.get(conversationId) ?? new Map<string, McpRebuildSpent>()
    if (spent.get(name)?.stage === 'recovered') continue
    spent.set(name, { stage: 'recovered', capped: false })
    mcpRebuildsSpent.set(conversationId, spent)
    console.log(`[Agent][${conversationId}] MCP server ${name} is reachable again — rebuilding the session that could not use it`)
    requestMcpRebuild(conversationId, `MCP server reachable again: ${name}`)
  }
})

// ============================================
// Config Change Handler Registration
// ============================================

// Register for API config change notifications
// This is called once when the module loads
onApiConfigChange((change?: ApiConfigChange) => {
  if (!change) {
    invalidateAllSessions()
    return
  }

  const sourceIds = new Set(change.sourceIds ?? [])
  let affected = 0
  for (const [conversationId, creation] of inFlightSessionCreations) {
    if (creation.sourceId ? sourceIds.has(creation.sourceId) : change.selectionChanged) {
      requestSessionRebuild(conversationId, 'AI source config change during creation')
      affected++
    }
  }
  for (const [conversationId, info] of v2Sessions) {
    if (inFlightSessionCreations.has(conversationId)) continue
    if (info.sourceId ? sourceIds.has(info.sourceId) : change.selectionChanged) {
      requestSessionRebuild(conversationId, 'AI source config change')
      affected++
    }
  }
  if (affected > 0) {
    console.log(`[Agent] Source config change: ${affected} session(s) closed or queued for safe rebuild`)
  }
})

/**
 * Invalidate sessions in response to an MCP-apps change.
 * Global changes (`spaceId === null`) invalidate all sessions; space-scoped
 * changes invalidate only that space's sessions. Context-only changes instead
 * select on-demand Halo sessions by the exact installed service they mounted.
 *
 * The Apps layer owns the `onMcpAppsChange` event and wires this handler to
 * it at startup (see `apps/runtime`), keeping the services→apps dependency
 * direction inverted.
 */
export function handleMcpAppsChange(spaceId: string | null, change?: McpAppChange): void {
  if (change?.action === 'context') {
    const affected = new Set<string>()
    for (const [conversationId, creation] of inFlightSessionCreations) {
      if (creation.onDemandToolLoading && (spaceId === null || creation.spaceId === spaceId)
          && (creation.mcpContextAppIds === undefined || creation.mcpContextAppIds.has(change.appId))) {
        affected.add(conversationId)
      }
    }
    for (const [conversationId, info] of v2Sessions) {
      if (info.onDemandToolLoading === true && (spaceId === null || info.spaceId === spaceId)
          && info.mcpContextAppIds?.has(change.appId)) {
        affected.add(conversationId)
      }
    }
    for (const conversationId of affected) requestSessionRebuild(conversationId, 'MCP context preference change')
    return
  }
  mcpRebuildsSpent.clear()
  mcpRebuildRequested.clear()
  if (spaceId === null) {
    invalidateAllSessions()
  } else {
    invalidateSessionsForSpace(spaceId)
  }
}

/** The resident session's engine, including while a later preference waits for a safe boundary. */
export function getSessionEngineId(conversationId: string): EngineId | undefined {
  return v2Sessions.get(conversationId)?.engineId
}
