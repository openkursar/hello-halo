import type { EngineId } from '../../../shared/types/engine'
/**
 * Agent Module - Stream Processor
 *
 * Core stream processing logic extracted from send-message.ts.
 * Handles the V2 SDK session message stream including:
 * - Token-level streaming (text, thinking, tool_use blocks)
 * - Thought accumulation and tool result merging
 * - Session ID capture and MCP status broadcasting
 * - Token usage tracking
 * - Stream end handling with interrupt/error detection
 *
 * This module is caller-agnostic: both the main conversation agent
 * (send-message.ts) and the automation app runtime (execute.ts) use it,
 * providing caller-specific behavior via StreamCallbacks.
 */

import { is } from '@electron-toolkit/utils'
import { jsonrepair } from 'jsonrepair'
import { isDeveloperMode } from '../../foundation/logging'
import type {
  Thought,
  ToolCall,
  TokenUsage,
  SingleCallUsage,
  SessionState,
  StopReason
} from './types'
import type { Goal, GoalChangeSource } from '../../../shared/types/goal'
import type { RunTokenUsage } from '../../../shared/apps/app-types'
import { emitAgentEvent } from './events'
import { createDeltaCoalescer, type DeltaCoalescer } from './delta-coalescer'
import { parseSDKMessage } from './message-utils'
import { readResultUsage } from './result-usage'
import {
  extractRealAssistantUsage,
  extractStreamDeltaUsage,
  buildTokenUsage,
  hasPromptAccounting,
  mergeCallUsage,
  isSyntheticAssistantMessage
} from './context-usage'
import { broadcastMcpStatus } from './mcp-manager'
import { probeUnhealthyServers } from './mcp-probe'
import {
  handleToolMessage,
  handleTaskStarted,
  handleTaskProgress,
  handleTaskNotification,
  type ToolMessageContext
} from './tool-message-handler'
import { isStopAcknowledgement, isTransparentTool } from './constants'
import { isAppChatKey, isSpaceConversationId } from '../../../shared/apps/im-keys'
import { hasInlineToolImages } from './tool-result-images'
import { noteThoughtChanged } from './live-thought-changes'
import { getConversationImagesDir } from '../conversation.service'
import { analytics } from '../analytics/analytics.service'
import { AnalyticsEvents } from '../analytics/types'
import { deriveErrorCode } from '../analytics/error-code'
import { beginApiRetry, endApiRetry, parseApiRetryMessage } from './api-retry'
import { createTurnObserver, deriveAnalyticsSource, type TurnObserver } from './observability/observer'
import { explainEngineError } from './local-connection'

// Unified fallback error suffix - guides user to check logs
const FALLBACK_ERROR_HINT = 'Check logs in Settings > System > Logs.'

// A turn that ran out of steps, with or without a partial answer
const MAX_TURNS_NOTICE = 'Reached the maximum turn limit. Send a message to continue.'

/**
 * The step limit named in an error_max_turns result's text, which closes on
 * it: "Reached maximum number of turns (N)" (Claude Code), "… limit is N"
 * (Halo SDK, which also names it in a system message first).
 */
function stepLimitFromErrors(errors: unknown[] | undefined): number | undefined {
  const text = typeof errors?.[0] === 'string' ? errors[0] : ''
  const match = /(\d+)\D*$/.exec(text)
  return match ? Number(match[1]) : undefined
}

// ============================================
// Telemetry: tool usage aggregation
// ============================================

/**
 * Per-stream tool usage stats. Aggregated inside the stream-processor module so
 * that one `tool.usage_summary` event is emitted per `processStream` invocation
 * (one model-driven turn) regardless of which downstream caller (consumer-based
 * agent flow vs legacy automation flow) ends up firing `agent:complete`.
 */
interface ToolStats {
  toolCounts: Record<string, number>
  toolErrors: Record<string, number>
  /** Per-skill invocation counts, keyed by the `skill` argument of the Skill tool. */
  skillCounts: Record<string, number>
  startedAt: number
}

/** Keyed by conversationId. Cleared on flush; also guarded against leaks at processStream exit. */
const toolStatsMap = new Map<string, ToolStats>()

function getOrCreateToolStats(conversationId: string): ToolStats {
  let stats = toolStatsMap.get(conversationId)
  if (!stats) {
    stats = { toolCounts: {}, toolErrors: {}, skillCounts: {}, startedAt: Date.now() }
    toolStatsMap.set(conversationId, stats)
  }
  return stats
}

/** Tool name the SDK uses for skill invocation; the skill itself rides in the input. */
const SKILL_TOOL_NAME = 'Skill'

function incrementToolCall(
  conversationId: string,
  toolName: string,
  toolInput?: Record<string, unknown>
): void {
  if (!toolName) return
  const stats = getOrCreateToolStats(conversationId)
  stats.toolCounts[toolName] = (stats.toolCounts[toolName] ?? 0) + 1

  // Every skill invocation shares the tool name "Skill", so the tool-name
  // histogram alone cannot tell which skill ran — read it from the input.
  if (toolName === SKILL_TOOL_NAME) {
    const skill = toolInput?.skill
    if (typeof skill === 'string' && skill) {
      stats.skillCounts[skill] = (stats.skillCounts[skill] ?? 0) + 1
    }
  }
}

function incrementToolError(conversationId: string, toolName: string | undefined): void {
  if (!toolName) return
  const stats = toolStatsMap.get(conversationId)
  if (!stats) return
  stats.toolErrors[toolName] = (stats.toolErrors[toolName] ?? 0) + 1
}

/**
 * Drain accumulated tool stats for a conversation. Returns null when no
 * calls were recorded.
 *
 * Reports raw tool names. Whether user-attached MCP server names may leave
 * the process is a privacy policy decision owned by the telemetry provider's
 * sanitize pass (gated on `mcpId`), not by this collection point.
 */
export function flushToolStats(conversationId: string): {
  toolCalls: Array<{ name: string; count: number; errors: number }>
  skillCalls: Array<{ skillId: string; count: number }>
  totalCalls: number
  totalErrors: number
  durationMs: number
} | null {
  const stats = toolStatsMap.get(conversationId)
  if (!stats) return null
  toolStatsMap.delete(conversationId)

  const merged: Record<string, { count: number; errors: number }> = {}
  for (const [name, count] of Object.entries(stats.toolCounts)) {
    if (!merged[name]) merged[name] = { count: 0, errors: 0 }
    merged[name].count += count
  }
  for (const [name, errors] of Object.entries(stats.toolErrors)) {
    if (!merged[name]) merged[name] = { count: 0, errors: 0 }
    merged[name].errors += errors
  }

  const toolCalls = Object.entries(merged).map(([name, agg]) => ({
    name,
    count: agg.count,
    errors: agg.errors,
  }))
  const skillCalls = Object.entries(stats.skillCounts).map(([skillId, count]) => ({
    skillId,
    count,
  }))
  const totalCalls = toolCalls.reduce((sum, t) => sum + t.count, 0)
  const totalErrors = toolCalls.reduce((sum, t) => sum + t.errors, 0)
  if (totalCalls === 0 && totalErrors === 0) return null

  return {
    toolCalls,
    skillCalls,
    totalCalls,
    totalErrors,
    durationMs: Date.now() - stats.startedAt,
  }
}

/**
 * Where this stream's display copies save tool-result images: the folder its
 * entry named (a digital human's transcript folder, so the step on screen and
 * the stored line refer to one file), or the folder beside a space
 * conversation. Null otherwise; images then stay inline, as before.
 */
function toolImagesDirFor(spaceId: string, conversationId: string, given: (() => string) | undefined): string | null {
  try {
    if (given) return given()
    return isSpaceConversationId(conversationId) ? getConversationImagesDir(spaceId, conversationId) : null
  } catch (error) {
    console.warn(`[Agent][${conversationId}] Tool images stay inline: no folder for space ${spaceId}`, error)
    return null
  }
}

// ============================================
// Types
// ============================================

/**
 * Callbacks for caller-specific behavior (storage, JSONL writing, etc.)
 *
 * The stream processor handles all streaming logic and renderer events.
 * Callers provide callbacks for their specific needs:
 * - Main agent: persists to conversation.service, saves session ID
 * - Automation: writes to JSONL via session-store
 */
export interface StreamCallbacks {
  /** Called once when stream finishes — caller handles storage.
   *  Optional: consumer-based callers handle persistence externally. */
  onComplete?(result: StreamResult): void
  /** Called for each raw SDK message (for JSONL persistence in automation) */
  onRawMessage?(sdkMessage: any): void
  /** Called when CC emits `system:init` — signals the start of a new turn.
   *  Consumer uses this to create the assistant placeholder message.
   *  Fires once per stream() call (first system:init only). */
  onTurnInit?(): void
  /** Supplies a lazy authoritative snapshot for synchronous retirement or thrown streams. */
  onSnapshotReady?(readSnapshot: () => StreamResult): void
  /** Whether a turn that ended normally without writing anything may simply end
   *  instead of being reported as an empty response. Asked only for such a turn. */
  acceptsQuietEnd?(): boolean
}

/**
 * Result returned when stream processing finishes.
 * Contains all data needed by callers for post-stream handling.
 */
export interface StreamResult {
  /** Fixed by the session owner, never inferred from the current default. */
  engineId?: EngineId
  /** Final text content (last text block or streaming fallback) */
  finalContent: string
  /** Whether finalContent carries real text (non-whitespace). False when the
   *  content is only the empty-response repair placeholder injected by the
   *  openai-compat router. Consumers use this — not a raw truthiness check on
   *  finalContent — to decide error reporting, persistence, and IM replies. */
  hasMeaningfulContent: boolean
  /** Accumulated thoughts (thinking, tool_use, tool_result, text, error, etc.) */
  thoughts: Thought[]
  /** Token usage from the result message */
  tokenUsage: TokenUsage | null
  /** The turn's cumulative usage from its result frame; null when the engine reported none. */
  turnUsage?: RunTokenUsage | null
  /** Captured session ID (from system/result messages, for session persistence) */
  capturedSessionId?: string
  /** Whether the stream was interrupted (no result message or error_during_execution) */
  isInterrupted: boolean
  /** Whether the host aborted this turn via its AbortController. */
  wasAborted: boolean
  /** Explicit host cause, absent for legacy or unspecified aborts. */
  stopReason?: StopReason
  /** Whether an error thought was received (e.g., rate limit, auth failure) */
  hasErrorThought: boolean
  /** The error thought itself, if any */
  errorThought?: Thought
  /** Whether the session hit the SDK's maxTurns limit (error_max_turns subtype) */
  reachedMaxTurns: boolean
  /** The step limit the engine said it reached, when it named one */
  maxTurnsLimit?: number
  /** Whether at least one event was received in this stream() call */
  firstEventReceived: boolean
  /** Whether the post-abort drain timed out without receiving a result.
   *  When true, the REPL pipe is dirty — the session must be closed and rebuilt.
   *  Consumer uses this to break its loop and trigger session rebuild. */
  drainTimedOut: boolean
  /** The turn ended normally without writing anything, and its caller accepted that (`acceptsQuietEnd`). */
  endedQuietly?: boolean
}

/**
 * Parameters for processStream.
 * All data needed to process a V2 SDK session stream.
 */
export interface ProcessStreamParams {
  engineId?: EngineId
  /** The V2 SDK session (already created by caller) */
  v2Session: any
  /** Session state (holds thoughts array — shared with session-manager) */
  sessionState: SessionState
  /** Space ID for renderer event routing */
  spaceId: string
  /** Conversation ID for renderer event routing (can be virtual like "app-chat:{appId}") */
  conversationId: string
  /** Already-prepared message content (string or multi-modal content blocks).
   *  Optional: when using session-consumer, the consumer's caller sends directly
   *  and processStream only consumes the stream. */
  messageContent?: string | Array<{ type: string; [key: string]: unknown }>
  /** Display model name for thought parsing (user's configured model, not SDK internal) */
  displayModel: string
  /** Source-resolved context window (same value injected into the CC subprocess).
   *  When provided, token-usage display uses it instead of guessing from the
   *  model name — keeps the UI window consistent with compaction behavior. */
  contextWindow?: number
  /** Abort controller for per-turn interruption; the stream drains its result. */
  abortController: AbortController
  /** Session retirement ends consumption without publishing late output. */
  sessionSignal?: AbortSignal
  /** Timestamp of send start (for timing logs) */
  t0: number
  /** Strategy callbacks for caller-specific behavior */
  callbacks: StreamCallbacks
  /**
   * Where the display copy saves tool-result images, named by the entry that
   * stores the transcript and asked only when an image arrives. Absent: beside
   * a space conversation, else inline.
   */
  toolImagesDir?: () => string
}

// ============================================
// Stream Processor
// ============================================

/**
 * Process the message stream from a V2 SDK session.
 *
 * This is the core streaming engine shared by both the main conversation agent
 * and the automation app runtime. It handles:
 * - Sending the message to the session
 * - Processing all stream_event types (thinking, text, tool_use blocks with deltas)
 * - Processing non-stream SDK messages (assistant, user, system, result)
 * - Emitting renderer events via emitAgentEvent for real-time UI updates
 * - Token usage tracking (per-call and cumulative)
 * - Session ID capture from system/result messages
 * - MCP status broadcasting
 * - Stream end handling with the complete interrupt/error truth table
 *
 * @param params - All parameters needed for stream processing
 * @returns StreamResult with final content, thoughts, token usage, and status flags
 */
export async function processStream(params: ProcessStreamParams): Promise<StreamResult> {
  const deltas = createDeltaCoalescer(params.spaceId, params.conversationId)
  // A stop shows at once what streamed before it; a retired stream publishes nothing more.
  const settle = () => (params.sessionSignal?.aborted ? deltas.discard() : deltas.flush())
  params.abortController.signal.addEventListener('abort', settle)
  params.sessionSignal?.addEventListener('abort', settle)

  // Observability tap: creates a shared no-op observer when disabled, so the
  // per-frame call in the loop costs nothing unless a turn will actually be
  // reported. Owned here so a thrown stream still exports its partial turn.
  // Guarded: an observability failure must never break a conversation.
  let observability: TurnObserver = { onFrame: () => undefined, onTurnEnd: () => undefined }
  try {
    observability = createTurnObserver({
      spaceId: params.spaceId,
      conversationId: params.conversationId,
      engineId: params.engineId,
      displayModel: params.displayModel,
      ...(typeof params.messageContent === 'string' ? { messageContent: params.messageContent } : {}),
    })
  } catch (error) {
    console.warn(`[Agent][${params.conversationId}] Observability unavailable for this stream:`, error)
  }

  try {
    const result = await consumeStream(params, deltas, observability)
    return params.engineId ? { ...result, engineId: params.engineId } : result
  } catch (error) {
    // A turn that died mid-stream is still reported (interrupted) — the
    // observer is best-effort and must never mask the original error.
    try {
      observability.onTurnEnd({ finalContent: '', isInterrupted: true })
    } catch (observabilityError) {
      console.warn(`[Agent][${params.conversationId}] Observability turn-end failed:`, observabilityError)
    }
    throw error
  } finally {
    params.abortController.signal.removeEventListener('abort', settle)
    params.sessionSignal?.removeEventListener('abort', settle)
    settle()
  }
}

async function consumeStream(params: ProcessStreamParams, deltas: DeltaCoalescer, observability: TurnObserver): Promise<StreamResult> {
  const {
    v2Session,
    sessionState,
    spaceId,
    conversationId,
    messageContent,
    displayModel,
    contextWindow,
    abortController,
    sessionSignal,
    t0,
    callbacks
  } = params

  const assertSessionActive = () => {
    if (!sessionSignal?.aborted) return
    console.warn(`[Agent][${conversationId}] Discarded retired session stream: consumer stopped before output could be published`)
    throw Object.assign(new Error('Session consumer stopped'), { name: 'AbortError' })
  }

  // Consecutive text blocks form one reply; substantive tools break continuity.
  let lastTextContent = ''

  // A trailing frame must not rewrite the reply finalized by the result envelope.
  let lockedFinalContent = ''

  let capturedSessionId: string | undefined

  // Token usage tracking
  // lastSingleUsage: the latest per-call frame carrying prompt accounting — what
  // the context gauge shows. Fed by `message_delta` as well as by assistant
  // frames, because an upstream that reports usage only at stream end leaves
  // `message_start`, and therefore every assistant frame, at zero (DESIGN.md §2).
  // The `result` frame is never a source: it carries the turn total.
  let lastSingleUsage: SingleCallUsage | null = null
  let tokenUsage: TokenUsage | null = null
  let turnUsage: RunTokenUsage | null = null

  // Telemetry: timestamp of the previous llm.invocation emit. Used to derive
  // PER-CALL durationMs (delta from the previous call's emit, or from t0 for
  // the first call) so dashboards see per-call latency rather than a
  // monotonically-increasing "elapsed since send" number.
  let lastInvocationEmitAt = t0
  // Telemetry: did we emit at least one `llm.invocation` (status: 'ok')
  // during this stream? Used to suppress a redundant `status: 'error'`
  // tail-emit when the turn ultimately aborts/interrupts AFTER one or
  // more successful invocations.
  let invocationOkEmitted = false
  // Telemetry: invocation pending its boundary flush. Engines split one API
  // response into several assistant frames sharing one message id; their
  // initial usage may be updated by message_delta. Emission is deferred to the
  // call boundary — the next assistant frame with a different id, or stream
  // end — so providers that never return usage still produce exactly one
  // `llm.invocation` per call (count must never be lost), with token fields
  // attached only when usage was observed.
  let pendingInvocation: { messageId: string | undefined; usage: SingleCallUsage | null } | null = null
  // Stream-end counts override assistant snapshots for the same call. Keep
  // them by message_start id until flush, including across interleaved calls.
  const streamUsageByMessageId = new Map<string, SingleCallUsage>()
  // Telemetry: message id of the call currently streaming, taken from
  // `message_start` — `message_delta` carries no id of its own.
  let streamingMessageId: string | undefined

  /** Streamed usage for `messageId`, consumed so it can be attributed only once. */
  const takeStreamUsage = (messageId: string | undefined): SingleCallUsage | null => {
    if (!messageId) return null
    const usage = streamUsageByMessageId.get(messageId)
    if (!usage) return null
    streamUsageByMessageId.delete(messageId)
    return usage
  }

  const flushPendingInvocation = (): void => {
    if (!pendingInvocation) return
    const now = Date.now()
    const usage = mergeCallUsage(pendingInvocation.usage, takeStreamUsage(pendingInvocation.messageId))
    void analytics.track(AnalyticsEvents.LLM_INVOCATION, {
      ...deriveAnalyticsSource(conversationId),
      conversationId,
      modelName: displayModel,
      durationMs: now - lastInvocationEmitAt,
      status: 'ok',
      ...(usage && {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
      }),
    })
    lastInvocationEmitAt = now
    invocationOkEmitted = true
    pendingInvocation = null
  }

  // Token-level streaming state
  let currentStreamingText = ''  // Accumulates text_delta tokens
  let isStreamingTextBlock = false  // True when inside a text content block
  let streamingTextBlockIndex: number | undefined
  // The aggregate for a streamed response still adds a thought, but not its text twice.
  let streamedTextResponse: { messageId: string | undefined } | null = null

  // Track if SDK reported error_during_execution (for interrupted detection)
  let hadErrorDuringExecution = false
  // Track if SDK reported error_max_turns (session hit the configured maxTurns limit)
  let hadMaxTurnsReached = false
  let maxTurnsLimit: number | undefined
  // Track if we received a result message (for detecting stream interruption)
  let receivedResult = false

  // Silent drain mode: after abort, continue consuming events without emitting to UI,
  // until the result message arrives. This ensures the CC subprocess's REPL pipe is
  // fully drained before the consumer re-enters stream() for the next turn.
  // Without this, leftover drain events from the interrupted turn would be picked up
  // by the next turn, causing "responds to previous instruction" bugs.
  let drainStartTime: number | null = null
  const DRAIN_TIMEOUT_MS = 5_000  // Safety: force break if result never arrives

  let resultReceivedAt: number | null = null
  let postResultEventCount = 0
  let loopIterationCount = 0

  // Text block merge strategy:
  // AI sometimes splits its final reply across consecutive text blocks. We merge them.
  // A broken observer must not flood the stream log per frame.
  let observabilityFrameWarned = false

  // A "substantive" tool_use breaks continuity — text before it is transitional
  // ("let me do X…") and should not appear in the final bubble.
  // Transparent tools are bookkeeping/coordination-only and do NOT break continuity.
  // See isTransparentTool() in services/agent/constants.ts.
  //
  // When true, the next text block overwrites; when false, it appends.
  let hadSubstantiveToolSinceLastText = false

  // Streaming block state - track active blocks by index for delta/stop correlation
  // Key: block index, Value: { type, thoughtId, content/partialJson }
  const streamingBlocks = new Map<number, {
    type: 'thinking' | 'tool_use'
    thoughtId: string
    content: string  // For thinking: accumulated thinking text, for tool_use: accumulated partial JSON
    toolName?: string
    toolId?: string
  }>()

  // Tool ID to Thought ID mapping - for merging tool_result into tool_use
  const toolIdToThoughtId = new Map<string, string>()
  // Resolved when the first tool image arrives; most turns never need it.
  let toolImagesDir: string | null | undefined
  const toolImagesDirOf = (message: unknown): string | null => {
    if (toolImagesDir === undefined && hasInlineToolImages(message)) toolImagesDir = toolImagesDirFor(spaceId, conversationId, params.toolImagesDir)
    return toolImagesDir ?? null
  }
  let nextStreamThoughtId = 0
  const attemptTools = new Map<string, string>()
  let attemptTextBaseline = lastTextContent
  let attemptStreamingTextBaseline = currentStreamingText
  let attemptToolBreakBaseline = hadSubstantiveToolSinceLastText

  const beginStreamingAttempt = (): void => {
    if (isStreamingTextBlock || streamingBlocks.size > 0 ||
        [...attemptTools.keys()].some(thoughtId =>
          !sessionState.thoughts.find((t: Thought) => t.id === thoughtId)?.toolResult)) return
    attemptTools.clear()
    attemptTextBaseline = lastTextContent
    attemptStreamingTextBaseline = currentStreamingText
    attemptToolBreakBaseline = hadSubstantiveToolSinceLastText
  }

  const abandonStreamingAttempt = (): void => {
    for (const block of streamingBlocks.values()) {
      if (block.type !== 'thinking') continue
      const thought = sessionState.thoughts.find((t: Thought) => t.id === block.thoughtId)
      if (thought) {
        thought.content = block.content
        thought.isStreaming = false
      }
      emitAgentEvent('agent:thought-delta', spaceId, conversationId, {
        thoughtId: block.thoughtId,
        content: block.content,
        isComplete: true
      })
    }

    let abandonedTools = 0
    for (const [thoughtId, toolId] of attemptTools) {
      const thought = sessionState.thoughts.find((t: Thought) => t.id === thoughtId)
      if (!thought || thought.toolResult) continue
      const block = [...streamingBlocks.values()].find(b => b.thoughtId === thoughtId)
      const toolResult = {
        output: 'Not run: the model request was interrupted and sent again.',
        isError: true,
        timestamp: new Date().toISOString()
      }
      thought.isStreaming = false
      thought.isReady = true
      thought.toolResult = toolResult
      if (block) {
        emitAgentEvent('agent:thought-delta', spaceId, conversationId, {
          thoughtId,
          toolInput: {},
          isComplete: true,
          isReady: true,
          isToolInput: true
        })
      }
      emitAgentEvent('agent:thought-delta', spaceId, conversationId, {
        thoughtId,
        toolResult,
        isToolResult: true
      })
      toolIdToThoughtId.delete(toolId)
      abandonedTools++
    }
    streamingBlocks.clear()
    attemptTools.clear()

    const rolledBackText = isStreamingTextBlock ||
      lastTextContent !== attemptTextBaseline || currentStreamingText !== attemptStreamingTextBaseline
    isStreamingTextBlock = false
    streamingTextBlockIndex = undefined
    streamedTextResponse = null
    lastTextContent = attemptTextBaseline
    currentStreamingText = attemptStreamingTextBaseline
    hadSubstantiveToolSinceLastText = attemptToolBreakBaseline
    if (rolledBackText) {
      emitAgentEvent('agent:message', spaceId, conversationId, {
        type: 'message',
        content: attemptTextBaseline,
        isComplete: false,
        isStreaming: false
      })
    }
    console.log(`[Agent][${conversationId}] api_retry rolled back attempt: not_run_tools=${abandonedTools} text_reset=${rolledBackText}`)
  }

  const t1 = Date.now()

  // Send the message if provided (legacy callers pass messageContent;
  // consumer-based callers send directly and pass no messageContent).
  if (messageContent != null) {
    console.log(`[Agent][${conversationId}] Sending message to V2 session...`)
    if (typeof messageContent === 'string') {
      v2Session.send(messageContent)
    } else {
      const userMessage = {
        type: 'user' as const,
        message: {
          role: 'user' as const,
          content: messageContent
        }
      }
      v2Session.send(userMessage as any)
    }
  } else {
    console.log(`[Agent][${conversationId}] Consuming stream (no send — consumer mode)...`)
  }

  // Track whether any event was received in this stream() call
  let firstEventFired = false
  // Track whether onTurnInit has been called (once per stream() call)
  let turnInitFired = false

  const readSnapshot = (): StreamResult => {
    const openThoughts = new Map([...streamingBlocks.values()].map(block => [block.thoughtId, block]))
    const thoughts = openThoughts.size === 0 ? sessionState.thoughts : sessionState.thoughts.map(thought => {
      const block = openThoughts.get(thought.id)
      if (!block) return thought
      return {
        ...thought,
        ...(block.type === 'thinking' ? { content: block.content } : {}),
        isStreaming: false,
      }
    })
    const finalContent = lockedFinalContent ||
      (isStreamingTextBlock ? currentStreamingText : lastTextContent || currentStreamingText) || ''
    const errorThought = thoughts.find(thought => thought.type === 'error')
    const wasAborted = abortController.signal.aborted
    const reason = abortController.signal.reason
    const stopReason: StopReason | undefined = wasAborted && (reason === 'user' || reason === 'internal' || reason === 'controller')
      ? reason : undefined
    return {
      finalContent,
      hasMeaningfulContent: finalContent.trim().length > 0,
      thoughts,
      tokenUsage,
      turnUsage,
      capturedSessionId,
      isInterrupted: !receivedResult || hadErrorDuringExecution,
      wasAborted,
      ...(stopReason ? { stopReason } : {}),
      hasErrorThought: !!errorThought,
      errorThought,
      reachedMaxTurns: hadMaxTurnsReached,
      ...(maxTurnsLimit !== undefined ? { maxTurnsLimit } : {}),
      firstEventReceived: firstEventFired,
      drainTimedOut: wasAborted && drainStartTime !== null && !receivedResult,
    }
  }
  callbacks.onSnapshotReady?.(readSnapshot)
  assertSessionActive()

  // Stream messages from V2 session
  // Single-turn stream consumption: process events until stream() completes.
  // The consumer's outer loop handles turn boundaries and re-entering stream().
  for await (const sdkMessage of v2Session.stream()) {
    assertSessionActive()
    loopIterationCount++

    // Observability sees every frame, including drain frames, before any
    // handling; it never throws, and its export fires after the turn ends.
    try {
      observability.onFrame(sdkMessage)
    } catch (observabilityError) {
      if (!observabilityFrameWarned) {
        observabilityFrameWarned = true
        console.warn(`[Agent][${conversationId}] Observability frame failed:`, observabilityError)
      }
    }

    // Track first event for no-event detection
    if (!firstEventFired) {
      firstEventFired = true
    }

    // Detect CC's system:init — the official turn boundary signal.
    // Fires once per stream() call; consumer uses this to create assistant placeholder.
    if (!turnInitFired && sdkMessage.type === 'system' && (sdkMessage as any).subtype === 'init') {
      turnInitFired = true
      capturedSessionId = (sdkMessage as { session_id?: string }).session_id
      if (callbacks.onTurnInit) {
        callbacks.onTurnInit()
        assertSessionActive()
      }
    }

    // Handle abort — enter silent drain mode instead of breaking immediately.
    // CC subprocess's interrupt() produces a result (error_during_execution) that MUST
    // be consumed. Breaking here would leave it in the pipe, corrupting the next turn.
    if (abortController.signal.aborted) {
      if (!drainStartTime) {
        drainStartTime = Date.now()
        console.log(`[Agent][${conversationId}] Aborted — entering silent drain mode`)
      }

      // Safety timeout: if CC never produces a result (crash, bug), force break
      if (Date.now() - drainStartTime > DRAIN_TIMEOUT_MS) {
        console.warn(`[Agent][${conversationId}] Drain timeout (${DRAIN_TIMEOUT_MS}ms), force breaking`)
        break
      }

      // Committed tool outcomes still belong to this turn's recoverable record.
      // Late answer text stays out of both the partial reply and its sink.
      if (sdkMessage.type === 'user' && Array.isArray(sdkMessage.message?.content)
        && sdkMessage.message.content.some((block: { type?: string }) => block.type === 'tool_result')) {
        const blocks = sdkMessage.parent_tool_use_id == null ? sdkMessage.message.content : []
        for (const block of blocks) {
          if (block.type !== 'tool_result') continue
          const outcome = parseSDKMessage({ ...sdkMessage, message: { ...sdkMessage.message, content: [block] } }, displayModel, toolImagesDirOf(sdkMessage))
          if (!outcome || outcome.type !== 'tool_result') continue
          const tool = sessionState.thoughts.find(thought => thought.id === toolIdToThoughtId.get(outcome.id))
          if (tool) {
            tool.toolResult = { output: outcome.toolOutput || '', isError: outcome.isError || false, timestamp: outcome.timestamp }
            noteThoughtChanged(sessionState, tool.id)
          } else sessionState.thoughts.push(outcome)
        }
        callbacks.onRawMessage?.(sdkMessage)
        assertSessionActive()
      }

      // Consume the result and exit cleanly
      if (sdkMessage.type === 'result') {
        receivedResult = true
        hadErrorDuringExecution = sdkMessage.subtype === 'error_during_execution'
        // Extract session ID for persistence
        const msg = sdkMessage as Record<string, unknown>
        // A racing provider failure still matters; the stop's own acknowledgement does not.
        if (!isStopAcknowledgement(msg)) {
          const failure = parseSDKMessage(sdkMessage, displayModel)
          if (failure?.type === 'error') {
            failure.content = explainEngineError(failure.content, params.engineId)
            sessionState.thoughts.push(failure)
            callbacks.onRawMessage?.(sdkMessage)
            assertSessionActive()
            console.warn(`[Agent][${conversationId}] Engine failure received while draining a stopped turn: ${failure.content}`)
            emitAgentEvent('agent:thought', spaceId, conversationId, { thought: failure })
            emitAgentEvent('agent:error', spaceId, conversationId, { type: 'error', error: failure.content, errorCode: failure.errorCode })
          }
        }
        if (!capturedSessionId) {
          const sessionIdFromMsg = msg.session_id || (msg.message as Record<string, unknown>)?.session_id
          capturedSessionId = sessionIdFromMsg as string
        }
        // Extract token usage
        tokenUsage = buildTokenUsage(msg, lastSingleUsage, displayModel, contextWindow)
        turnUsage = readResultUsage(msg) ?? null
        console.log(`[Agent][${conversationId}] Drain complete — result consumed after ${Date.now() - drainStartTime}ms`)
        break
      }

      // Other drained frames cannot extend the reply or start further work.
      continue
    }

    // Whatever this frame publishes goes out after the deltas streamed before it.
    if (sdkMessage.type !== 'stream_event' || (sdkMessage as any).event?.type !== 'content_block_delta') {
      deltas.flush()
    }

    // The SDK keeps emitting after `result`; how long it does so and what it
    // sends is the only visibility into that tail.
    if (resultReceivedAt !== null) {
      postResultEventCount++
      if (isDeveloperMode()) {
        const msSinceResult = Date.now() - resultReceivedAt
        const subtype = (sdkMessage as any).subtype ?? ''
        const parentId = (sdkMessage as any).parent_tool_use_id ?? null
        console.log(
          `[Agent][${conversationId}] post-result event #${postResultEventCount}` +
          ` +${msSinceResult}ms | type=${sdkMessage.type}${subtype ? ` subtype=${subtype}` : ''}` +
          `${parentId ? ` parent=${String(parentId).slice(0, 8)}` : ''}`
        )
      }
    }

    // Notify caller of raw SDK message (for JSONL persistence in automation)
    if (callbacks.onRawMessage) {
      callbacks.onRawMessage(sdkMessage)
      assertSessionActive()
    }

    // A pending retry is over as soon as the resent request answers.
    if (
      sessionState.apiRetry &&
      (sdkMessage.type === 'stream_event' || sdkMessage.type === 'assistant') &&
      (sdkMessage as any).parent_tool_use_id == null
    ) {
      console.log(`[Agent][${conversationId}] api_retry recovered on attempt ${sessionState.apiRetry.state.attempt}`)
      endApiRetry(sessionState)
    }

    // Handle stream_event for token-level streaming (text only)
    if (sdkMessage.type === 'stream_event') {
      const event = (sdkMessage as any).event
      if (!event) continue

      // DEBUG: Log all stream events with timestamp (ms since send)
      // Uses console.debug — only written to file when Developer Mode is enabled.
      // Guard JSON.stringify with isDeveloperMode() to avoid compute on hot path when disabled.
      if (isDeveloperMode()) {
        const elapsed = Date.now() - t1
        if (event.type === 'message_start') {
          console.debug(`[Agent][${conversationId}] +${elapsed}ms message_start:`, JSON.stringify(event))
        } else {
          console.debug(`[Agent][${conversationId}] +${elapsed}ms stream_event: type=${event.type}, index=${event.index}`)
        }
      }

      // Token accounting for the call currently streaming. The id comes from
      // message_start, the counts from message_delta — see streamUsageByMessageId
      // for the telemetry side and `lastSingleUsage` for the context gauge.
      if (event.type === 'message_start') {
        beginStreamingAttempt()
        streamingMessageId = event.message?.id
        streamedTextResponse = null
      } else if (event.type === 'message_delta') {
        const deltaUsage = extractStreamDeltaUsage(event)
        if (deltaUsage) {
          const streamUsage = mergeCallUsage(
            streamingMessageId ? streamUsageByMessageId.get(streamingMessageId) ?? null : null,
            deltaUsage
          )!
          if (streamingMessageId) {
            streamUsageByMessageId.set(streamingMessageId, streamUsage)
          }
          const usage = mergeCallUsage(
            streamingMessageId && pendingInvocation?.messageId === streamingMessageId ? pendingInvocation.usage : null,
            streamUsage
          )!
          if (hasPromptAccounting(usage)) {
            lastSingleUsage = usage
          }
        }
      }

      // Text block started
      if (event.type === 'content_block_start' && event.content_block?.type === 'text') {
        isStreamingTextBlock = true
        streamingTextBlockIndex = event.index ?? 0
        streamedTextResponse = { messageId: streamingMessageId }
        const blockText = event.content_block.text || ''
        if (hadSubstantiveToolSinceLastText) {
          lastTextContent = ''
        }
        currentStreamingText = lastTextContent
          ? lastTextContent + '\n\n' + blockText
          : blockText
        hadSubstantiveToolSinceLastText = false

        // 🔑 Send precise signal for new text block (fixes truncation bug)
        // This is 100% reliable - comes directly from SDK's content_block_start event
        emitAgentEvent('agent:message', spaceId, conversationId, {
          type: 'message',
          content: '',
          isComplete: false,
          isStreaming: false,
          isNewTextBlock: true  // Signal: new text block started
        })

      }

      // ========== Thinking block streaming ==========
      // Thinking block started - send empty thought immediately
      if (event.type === 'content_block_start' && event.content_block?.type === 'thinking') {
        const blockIndex = event.index ?? 0
        const thoughtId = `thought-thinking-${Date.now()}-${nextStreamThoughtId++}`

        // Track this block for delta correlation
        streamingBlocks.set(blockIndex, {
          type: 'thinking',
          thoughtId,
          content: ''
        })

        // Create and send streaming thought immediately
        const thought: Thought = {
          id: thoughtId,
          type: 'thinking',
          content: '',
          timestamp: new Date().toISOString(),
          isStreaming: true
        }

        // Add to session state
        sessionState.thoughts.push(thought)

        // Send to renderer for immediate display
        emitAgentEvent('agent:thought', spaceId, conversationId, { thought })
      }

      // Thinking delta - append to thought content
      if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta') {
        const blockIndex = event.index ?? 0
        const blockState = streamingBlocks.get(blockIndex)

        if (blockState && blockState.type === 'thinking') {
          const delta = event.delta.thinking || ''
          blockState.content += delta

          // Delta only: the accumulated text goes out once, with isComplete at block stop.
          deltas.thought(blockState.thoughtId, delta)
        }
      }

      // Text delta - accumulate locally, send delta to frontend
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && isStreamingTextBlock) {
        const delta = event.delta.text || ''
        currentStreamingText += delta
        deltas.text(delta)
      }

      // ========== Tool use block streaming ==========
      // Tool use block started - send thought with tool name immediately
      if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
        const blockIndex = event.index ?? 0
        const toolId = event.content_block.id || `tool-${Date.now()}`
        const toolName = event.content_block.name || 'Unknown'
        const thoughtId = `thought-tool-${Date.now()}-${nextStreamThoughtId++}`
        attemptTools.set(thoughtId, toolId)

        // Mark substantive tool — breaks text continuity (transparent tools like TodoWrite do not)
        if (!isTransparentTool(toolName)) {
          hadSubstantiveToolSinceLastText = true
        }

        // Track this block for delta correlation
        streamingBlocks.set(blockIndex, {
          type: 'tool_use',
          thoughtId,
          content: '',  // Will accumulate partial JSON
          toolName,
          toolId
        })

        // Create and send streaming tool thought immediately
        const thought: Thought = {
          id: thoughtId,
          type: 'tool_use',
          content: '',
          timestamp: new Date().toISOString(),
          toolName,
          toolInput: {},  // Empty initially, will be populated on stop
          isStreaming: true,
          isReady: false  // Params not complete yet
        }

        // Add to session state
        sessionState.thoughts.push(thought)

        // Send to renderer for immediate display (shows tool name + preparing state)
        emitAgentEvent('agent:thought', spaceId, conversationId, { thought })

      }

      // Tool use input JSON delta - accumulate partial JSON. Nothing is published:
      // no client shows partial input, and the parsed input goes out at block stop.
      if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta') {
        const blockIndex = event.index ?? 0
        const blockState = streamingBlocks.get(blockIndex)

        if (blockState && blockState.type === 'tool_use') {
          blockState.content += event.delta.partial_json || ''
        }
      }

      // ========== Block stop handling ==========
      // content_block_stop - finalize streaming blocks
      if (event.type === 'content_block_stop') {
        const blockIndex = event.index ?? 0
        const blockState = streamingBlocks.get(blockIndex)

        if (blockState) {
          if (blockState.type === 'thinking') {
            // Thinking block complete - send final state
            emitAgentEvent('agent:thought-delta', spaceId, conversationId, {
              thoughtId: blockState.thoughtId,
              content: blockState.content,
              isComplete: true  // Signal: thinking is complete
            })

            // Update session state thought
            const thought = sessionState.thoughts.find((t: Thought) => t.id === blockState.thoughtId)
            if (thought) {
              thought.content = blockState.content
              thought.isStreaming = false
            }

            if (isDeveloperMode()) {
              console.log(`[Agent][${conversationId}] Thinking block complete, length: ${blockState.content.length}`)
            }
          } else if (blockState.type === 'tool_use') {
            // Tool use block complete - parse JSON and send final state
            let toolInput: Record<string, unknown> = {}
            try {
              if (blockState.content) {
                toolInput = JSON.parse(blockState.content)
              }
            } catch (e) {
              // Attempt repair for malformed JSON from LLMs (e.g. missing closing braces)
              try {
                toolInput = JSON.parse(jsonrepair(blockState.content))
                console.warn(`[Agent][${conversationId}] Repaired malformed tool input JSON for ${blockState.toolName} (${blockState.content.length} chars)`)
              } catch {
                console.error(`[Agent][${conversationId}] Failed to parse tool input JSON (${blockState.content.length} chars), raw: ${blockState.content}`, e)
              }
            }

            // Record mapping for merging tool_result later
            if (blockState.toolId) {
              toolIdToThoughtId.set(blockState.toolId, blockState.thoughtId)
            }

            // Send complete signal with parsed input
            emitAgentEvent('agent:thought-delta', spaceId, conversationId, {
              thoughtId: blockState.thoughtId,
              toolInput,
              isComplete: true,  // Signal: tool params are complete
              isReady: true,     // Tool is ready for execution
              isToolInput: true  // Flag: this is tool input completion (triggers isReady update in frontend)
            })

            // Update session state thought
            const thought = sessionState.thoughts.find((t: Thought) => t.id === blockState.thoughtId)
            if (thought) {
              thought.toolInput = toolInput
              thought.isStreaming = false
              thought.isReady = true
            }

            // Send tool-call event for tool approval/tracking
            // This replaces the event that was previously sent from parseSDKMessage
            const toolCall: ToolCall = {
              id: blockState.toolId || blockState.thoughtId,
              name: blockState.toolName || '',
              status: 'running',
              input: toolInput
            }
            emitAgentEvent('agent:tool-call', spaceId, conversationId, toolCall as unknown as Record<string, unknown>)
            incrementToolCall(conversationId, blockState.toolName || '', toolInput)

            if (is.dev) {
              console.log(`[Agent][${conversationId}] Tool block complete [${blockState.toolName}], input: ${JSON.stringify(toolInput).substring(0, 100)}`)
            }
          }

          // Clean up tracking state
          streamingBlocks.delete(blockIndex)
        }

        // Handle text block stop (existing logic)
        if (isStreamingTextBlock && streamingTextBlockIndex === blockIndex) {
          isStreamingTextBlock = false
          streamingTextBlockIndex = undefined
          // Send final content of this block (full accumulated text including merged blocks)
          emitAgentEvent('agent:message', spaceId, conversationId, {
            type: 'message',
            content: currentStreamingText,
            isComplete: false,
            isStreaming: false
          })
          // Update lastTextContent — currentStreamingText already contains merged consecutive blocks
          lastTextContent = currentStreamingText
          if (isDeveloperMode()) {
            console.log(`[Agent][${conversationId}] Text block completed, length: ${currentStreamingText.length}`)
          }
        }
      }

      continue  // stream_event handled, skip normal processing
    }

    // Tool-owned messages have no stream-event-created thoughts and must not
    // enter the main conversation's processing path.
    const parentToolUseId = (sdkMessage as any).parent_tool_use_id as string | null | undefined
    if (parentToolUseId != null && (sdkMessage.type === 'assistant' || sdkMessage.type === 'user')) {
      const subCtx: ToolMessageContext = { spaceId, conversationId, sessionState, toolIdToThoughtId, toolImagesDir: toolImagesDirOf(sdkMessage) }
      handleToolMessage(sdkMessage, parentToolUseId, subCtx)
      continue
    }

    // DEBUG: Log all SDK messages with timestamp (ms since send).
    // Same contract as the stream_event log above: debug channel, and the
    // stringify stays behind the guard so it never runs on the hot path.
    // A message carries user content and tool payloads, so it must not reach
    // the production log.
    if (isDeveloperMode()) {
      const elapsed = Date.now() - t1
      console.debug(`[Agent][${conversationId}] +${elapsed}ms ${sdkMessage.type}:`, JSON.stringify(sdkMessage))
    }

    // Capture per-call usage from real assistant messages. Synthetic messages
    // (interrupt/cancel/reject) are skipped entirely — they are bookkeeping, not
    // API calls, and must neither overwrite the last real usage nor open/flush a
    // pending invocation.
    if (sdkMessage.type === 'assistant' && !isSyntheticAssistantMessage(sdkMessage)) {
      const messageId = (sdkMessage as { message?: { id?: string } }).message?.id
      // A frame with a different message id signals the previous API call's
      // boundary — flush it (with or without observed usage).
      if (pendingInvocation && pendingInvocation.messageId !== messageId) {
        flushPendingInvocation()
      }
      if (!pendingInvocation) {
        pendingInvocation = { messageId, usage: null }
      }
      const usage = extractRealAssistantUsage(sdkMessage)
      if (usage) {
        pendingInvocation.usage = mergeCallUsage(pendingInvocation.usage, usage)
        const callUsage = mergeCallUsage(
          pendingInvocation.usage,
          messageId ? streamUsageByMessageId.get(messageId) ?? null : null
        )!
        // Telemetry counts every call; the context gauge only accepts prompt
        // accounting, so an output-only frame cannot blank it.
        if (hasPromptAccounting(callUsage)) {
          lastSingleUsage = callUsage
        }
      }
    }

    // Parse SDK message into Thought and send to renderer
    // Pass credentials.model to display the user's actual configured model
    const thought = parseSDKMessage(sdkMessage, displayModel, toolImagesDirOf(sdkMessage))
    if (thought?.type === 'error') thought.content = explainEngineError(thought.content, params.engineId)

    if (thought) {
      // Handle tool_result specially - merge into corresponding tool_use thought
      if (thought.type === 'tool_result') {
        const toolUseThoughtId = toolIdToThoughtId.get(thought.id)
        if (toolUseThoughtId) {
          // Found corresponding tool_use - merge result into it
          const toolResult = {
            output: thought.toolOutput || '',
            isError: thought.isError || false,
            timestamp: thought.timestamp
          }

          // Update backend session state
          const toolUseThought = sessionState.thoughts.find((t: Thought) => t.id === toolUseThoughtId)
          if (toolUseThought) {
            toolUseThought.toolResult = toolResult
          }

          // Send thought-delta to merge result into tool_use on frontend
          emitAgentEvent('agent:thought-delta', spaceId, conversationId, {
            thoughtId: toolUseThoughtId,
            toolResult,
            isToolResult: true  // Flag: this is a tool result merge
          })

          // Still send tool-result event for any listeners
          emitAgentEvent('agent:tool-result', spaceId, conversationId, {
            type: 'tool_result',
            toolId: thought.id,
            result: thought.toolOutput || '',
            isError: thought.isError || false
          })
          // Telemetry: count tool errors by the original tool's name (looked up
          // via the tool_use thought, since tool_result thoughts don't carry the name).
          if (thought.isError) {
            incrementToolError(conversationId, toolUseThought?.toolName)
          }

          if (isDeveloperMode()) {
            console.log(`[Agent][${conversationId}] Tool result merged into thought ${toolUseThoughtId}`)
          }
        } else {
          // No mapping found - fall back to separate thought (shouldn't happen normally)
          sessionState.thoughts.push(thought)
          emitAgentEvent('agent:thought', spaceId, conversationId, { thought })
          emitAgentEvent('agent:tool-result', spaceId, conversationId, {
            type: 'tool_result',
            toolId: thought.id,
            result: thought.toolOutput || '',
            isError: thought.isError || false
          })
          // Telemetry: fallback path — name may be on the thought itself.
          if (thought.isError) {
            incrementToolError(conversationId, thought.toolName)
          }
          if (isDeveloperMode()) {
            console.log(`[Agent][${conversationId}] Tool result fallback (no mapping): ${thought.id}`)
          }
        }
      } else {
        // Non tool_result thoughts - handle normally
        // Accumulate thought in backend session (Single Source of Truth)
        sessionState.thoughts.push(thought)

        // Send ALL thoughts to renderer for real-time display in thought process area
        // This includes text blocks - they appear in the timeline during generation
        emitAgentEvent('agent:thought', spaceId, conversationId, { thought })

        // Handle specific thought types
        if (thought.type === 'text') {
          const messageId = (sdkMessage as { message?: { id?: string } }).message?.id
          const alreadyStreamed = sdkMessage.type === 'assistant' && streamedTextResponse !== null &&
            (streamedTextResponse.messageId === undefined || messageId === streamedTextResponse.messageId)
          if (!alreadyStreamed) {
            if (sdkMessage.type === 'assistant' && isStreamingTextBlock) {
              console.warn(`[Agent][${conversationId}] Discarded unfinished streamed text block ${streamingTextBlockIndex}: superseded by a completed assistant response`)
              isStreamingTextBlock = false
              streamingTextBlockIndex = undefined
              currentStreamingText = ''
            }
            if (hadSubstantiveToolSinceLastText || !lastTextContent) {
              lastTextContent = thought.content
              hadSubstantiveToolSinceLastText = false
            } else {
              lastTextContent += '\n\n' + thought.content
            }
            emitAgentEvent('agent:message', spaceId, conversationId, {
              type: 'message',
              content: lastTextContent,
              isComplete: false
            })
          }
        } else if (thought.type === 'tool_use') {
          // Mark substantive tool — breaks text continuity
          if (!isTransparentTool(thought.toolName || '')) {
            hadSubstantiveToolSinceLastText = true
          }
          // Send tool call event
          const toolCall: ToolCall = {
            id: thought.id,
            name: thought.toolName || '',
            status: 'running',
            input: thought.toolInput || {}
          }
          emitAgentEvent('agent:tool-call', spaceId, conversationId, toolCall as unknown as Record<string, unknown>)
          // Non-stream_event path, e.g. assistant SDK messages.
          incrementToolCall(conversationId, thought.toolName || '', thought.toolInput)
        } else if (thought.type === 'error') {
          // SDK reported an error (rate_limit, authentication_failed, etc.)
          // Send error to frontend - user should see the actual error from provider
          console.log(`[Agent][${conversationId}] Error thought received: ${thought.content}`)
          emitAgentEvent('agent:error', spaceId, conversationId, {
            type: 'error',
            error: thought.content,
            errorCode: thought.errorCode  // Preserve error code for debugging
          })
        } else if (thought.type === 'result') {
          // Final result - use the last text block as the final reply
          const finalContent = lastTextContent || thought.content
          // Lock the final content now. lastTextContent is correct at this moment, but the stream
          // loop may continue after the result thought and overwrite it with trailing events.
          // lockedFinalContent captures the value here and is never written again.
          lockedFinalContent = finalContent
          emitAgentEvent('agent:message', spaceId, conversationId, {
            type: 'message',
            content: finalContent,
            isComplete: true
          })
          // Fallback: if no text block was received, use result content for persistence
          if (!lastTextContent && thought.content) {
            lastTextContent = thought.content
          }
          // Note: updateLastMessage is called after loop to include tokenUsage
          console.log(`[Agent][${conversationId}] Result thought received, ${sessionState.thoughts.length} thoughts accumulated`)
        }
      }
    }

    // Capture session ID and MCP status from system/result messages
    // Use type assertion for SDK message properties that may vary
    const msg = sdkMessage as Record<string, unknown>
    if (sdkMessage.type === 'system') {
      const subtype = msg.subtype as string | undefined
      const sessionIdFromMsg = msg.session_id || (msg.message as Record<string, unknown>)?.session_id
      if (sessionIdFromMsg) {
        capturedSessionId = sessionIdFromMsg as string
        console.log(`[Agent][${conversationId}] Captured session ID:`, capturedSessionId)
      }

      // Handle compact_boundary - context compression notification
      if (subtype === 'compact_boundary') {
        const compactMetadata = msg.compact_metadata as { trigger: 'manual' | 'auto'; pre_tokens: number } | undefined
        if (compactMetadata) {
          console.log(`[Agent][${conversationId}] Context compressed: trigger=${compactMetadata.trigger}, pre_tokens=${compactMetadata.pre_tokens}`)
          // Send compact notification to renderer
          emitAgentEvent('agent:compact', spaceId, conversationId, {
            type: 'compact',
            trigger: compactMetadata.trigger,
            preTokens: compactMetadata.pre_tokens
          })
        }
      }

      // A model request failed and the engine will send it again after a wait.
      if (subtype === 'api_retry') {
        const retry = parseApiRetryMessage(msg)
        if (retry) {
          console.warn(
            `[Agent][${conversationId}] api_retry attempt=${retry.attempt}/${retry.maxRetries}` +
            ` delay_ms=${retry.delayMs} status=${retry.errorStatus ?? 'none'} kind=${retry.errorKind}` +
            ` reason="${(retry.errorMessage ?? '').slice(0, 200).replace(/"/g, "'")}"`
          )
          abandonStreamingAttempt()
          beginApiRetry(sessionState, retry)
        } else {
          console.warn(`[Agent][${conversationId}] api_retry frame ignored: unexpected shape`)
        }
      }

      // Halo SDK names the step limit here, just before its error_max_turns result.
      if (subtype === 'max_turns_reached' && typeof msg.max_turns === 'number') {
        maxTurnsLimit = msg.max_turns
      }

      // Session goal changed (engines with features.goal). A user-side change
      // is echoed here once the engine hands it to the model.
      if (subtype === 'goal_updated') {
        const goal = (msg.goal ?? null) as Goal | null
        const source: GoalChangeSource = msg.source === 'user' ? 'user' : 'agent'
        console.log(`[Agent][${conversationId}] Goal updated by ${source}: ${goal ? goal.status : 'removed'}`)
        emitAgentEvent('agent:goal-updated', spaceId, conversationId, { goal, source, seenByModel: true })
      }

      // Extract MCP server status and tools list from system message
      // SDKSystemMessage includes mcp_servers: { name: string; status: string }[]
      // and tools: string[] (flat list of all available tool names)
      const mcpServers = msg.mcp_servers as Array<{ name: string; status: string }> | undefined
      const tools = msg.tools as string[] | undefined

      if (mcpServers && mcpServers.length > 0) {
        if (is.dev) {
          console.log(`[Agent][${conversationId}] MCP server status:`, JSON.stringify(mcpServers))
          if (tools) console.log(`[Agent][${conversationId}] Available tools: ${tools.length}`)
        }
        // Broadcast MCP status + tools to frontend (global event, not conversation-specific)
        broadcastMcpStatus(mcpServers, tools)
        // The SDK reports unhealthy servers with no reason — follow up with a
        // native probe (cooldown-guarded) to attach the detail, and to recover
        // servers CC refused over a stale auth record.
        probeUnhealthyServers(
          mcpServers
            .filter(s => s.status === 'failed' || s.status === 'needs-auth')
            .map(s => s.name)
        )
      }

      if (subtype === 'task_started' || subtype === 'task_progress' || subtype === 'task_notification') {
        const subCtx: ToolMessageContext = { spaceId, conversationId, sessionState, toolIdToThoughtId }

        if (subtype === 'task_started') {
          handleTaskStarted(msg, subCtx)
        } else if (subtype === 'task_progress') {
          handleTaskProgress(msg, subCtx)
        } else {
          handleTaskNotification(msg, subCtx)
        }
      }

      // Forward slash_commands and skills to renderer for input autocomplete.
      // These are only present on the init subtype message.
      if (subtype === 'init') {
        const sdkSlashCommands = msg.slash_commands as string[] | undefined
        const sdkSkills = msg.skills as string[] | undefined
        if (params.engineId || sdkSlashCommands || sdkSkills) {
          emitAgentEvent('agent:session-info', spaceId, conversationId, {
            ...(params.engineId ? { engineId: params.engineId } : {}),
            slashCommands: sdkSlashCommands ?? [],
            skills: sdkSkills ?? [],
          })
        }
      }
    } else if (sdkMessage.type === 'result') {
      receivedResult = true  // Mark that we received a result message
      resultReceivedAt = Date.now()

      if (!capturedSessionId) {
        const sessionIdFromMsg = msg.session_id || (msg.message as Record<string, unknown>)?.session_id
        capturedSessionId = sessionIdFromMsg as string
      }

      // Check for the step limit, error_during_execution (interrupted) and real errors.
      // Real API errors (is_error=true) are already handled by parseSDKMessage above,
      // which creates an error thought and triggers agent:error via the thought.type === 'error' branch.
      // The step limit is told by its subtype alone: the engines flag it is_error,
      // but it is a limit the turn ran into, not a failure (parseSDKMessage agrees).
      const isError = (sdkMessage as any).is_error === true
      const errors = (sdkMessage as any).errors as unknown[] | undefined
      if ((sdkMessage as any).subtype === 'error_max_turns') {
        hadMaxTurnsReached = true
        maxTurnsLimit ??= stepLimitFromErrors(errors)
        console.log(`[Agent][${conversationId}] SDK result subtype=error_max_turns, num_turns=${(sdkMessage as any).num_turns}, limit=${maxTurnsLimit ?? 'unknown'} - session reached turn limit`)
      } else if (isError) {
        console.log(`[Agent][${conversationId}] ⚠️ SDK error (is_error=${isError}, errors=${errors?.length || 0}): ${((sdkMessage as any).result || '').substring(0, 200)}`)
      } else if ((sdkMessage as any).subtype === 'error_during_execution') {
        // Mark as interrupted - will be used for empty response handling
        hadErrorDuringExecution = true
        console.log(`[Agent][${conversationId}] SDK result subtype=error_during_execution but is_error=false, errors=[] - marked as interrupted`)
      }

      // Extract token usage from result message
      tokenUsage = buildTokenUsage(msg, lastSingleUsage, displayModel, contextWindow)
      turnUsage = readResultUsage(msg) ?? null
      if (tokenUsage) {
        console.log(`[Agent][${conversationId}] Token usage (single API):`, tokenUsage)
      }
    }
  }

  assertSessionActive()
  deltas.flush()

  // A retry still pending here never got its answer: the turn ended on the
  // final failure or on a stop.
  if (sessionState.apiRetry) {
    console.log(`[Agent][${conversationId}] api_retry abandoned at turn end (attempt ${sessionState.apiRetry.state.attempt})`)
    endApiRetry(sessionState)
  }

  // ========== Stream End Handling ==========
  //
  // Error conditions (truth table):
  // | Case | hasContent | isInterrupted | hasErrorThought | wasAborted | reachedMaxTurns | Send error?      |
  // |------|------------|---------------|-----------------|------------|-----------------|------------------|
  // | 1a   | yes        | -             | -               | yes        | -               | stopped by user  |
  // | 1c   | yes        | -             | -               | no         | yes             | max turns notice |
  // | 1b   | yes        | yes           | -               | no         | no              | interrupted      |
  // | 2    | yes        | no            | -               | no         | no              | no               |
  // | 3    | no         | yes           | no              | no         | -               | interrupted      |
  // | 4    | no         | no            | no              | no         | no              | empty response¹  |
  // | 5    | no         | -             | yes             | -          | -               | no               |
  // | 6    | no         | -             | -               | yes        | -               | no               |
  // | 7    | no         | no            | no              | no         | yes             | max turns notice |
  //
  // ¹ None when the caller accepts a quiet end (`acceptsQuietEnd`).

  const result = readSnapshot()
  const { finalContent, hasMeaningfulContent, wasAborted, stopReason, hasErrorThought, isInterrupted, errorThought } = result
  const internalStop = stopReason === 'internal' && !hasErrorThought && !hadMaxTurnsReached && !result.drainTimedOut
  if (!hasMeaningfulContent && !isInterrupted && !wasAborted && !hasErrorThought && !hadMaxTurnsReached
    && callbacks.acceptsQuietEnd?.()) {
    result.endedQuietly = true
    console.log(`[Agent][${conversationId}] Turn ended without a reply; accepted as a quiet end`)
  }

  // Log content source for debugging. Gate on meaningful content so the
  // repair placeholder (whitespace-only) is logged as "no content", matching
  // the error-reporting and persistence decisions below.
  if (hasMeaningfulContent) {
    const contentSource = lockedFinalContent
      ? 'lockedFinalContent'
      : lastTextContent
        ? 'lastTextContent'
        : 'currentStreamingText (fallback)'
    console.log(`[Agent][${conversationId}] Stream content from ${contentSource}: ${finalContent.length} chars`)
  } else {
    console.log(`[Agent][${conversationId}] No content from stream`)
  }
  if (hasErrorThought) {
    console.log(`[Agent][${conversationId}] Error thought present: ${errorThought?.content}`)
  }

  const turnDurationMs = Date.now() - t0
  if (!internalStop && (isInterrupted || hasErrorThought || wasAborted)) {
    const errorSummary = String((errorThought?.content as unknown) ?? '').slice(0, 300).replace(/"/g, "'")
    console.log(`[Agent] turn_error conv=${conversationId} duration_ms=${turnDurationMs} aborted=${wasAborted} stop_reason=${stopReason ?? 'none'} interrupted=${isInterrupted} hasErrorThought=${hasErrorThought} maxTurns=${hadMaxTurnsReached} content_len=${finalContent.length} error="${errorSummary}"`)
  } else {
    console.log(`[Agent] turn_end conv=${conversationId} duration_ms=${turnDurationMs} stop_reason=${stopReason ?? 'none'} content_len=${finalContent.length} tokens_in=${tokenUsage?.inputTokens ?? 0} tokens_out=${tokenUsage?.outputTokens ?? 0} cache_read=${tokenUsage?.cacheReadTokens ?? 0} cache_creation=${tokenUsage?.cacheCreationTokens ?? 0}`)
  }

  // Notify caller for storage handling (optional — consumer-based callers
  // handle persistence externally, legacy callers like app-chat.ts use this)
  if (callbacks.onComplete) {
    callbacks.onComplete(result)
    assertSessionActive()
  }

  // Emit agent:complete for legacy callers that don't use the consumer.
  // Consumer-based callers emit agent:complete themselves after persistence.
  // Legacy callers are identified by providing messageContent (they own the full lifecycle).
  if (messageContent != null) {
    emitAgentEvent('agent:complete', spaceId, conversationId, {
      type: 'complete',
      duration: 0,
      tokenUsage,
      resultUsage: turnUsage,
    })
  }

  // Determine if interrupted error should be sent
  const getInterruptedErrorMessage = (): string | null => {
    if (hasErrorThought) return null
    if (internalStop) return null
    if (result.endedQuietly) return null
    if (result.drainTimedOut) return 'Model response interrupted unexpectedly.'
    if (stopReason === 'internal' && hadMaxTurnsReached) return MAX_TURNS_NOTICE
    if (hasMeaningfulContent) {
      // Has content: user aborted shows friendly message, other interrupts show warning
      if (wasAborted) return stopReason === 'controller' ? 'Stopped by the collaborator that assigned this work.' : 'Stopped by user.'
      // What was written so far is not the whole answer — say why it stopped
      if (hadMaxTurnsReached) return MAX_TURNS_NOTICE
      return isInterrupted ? 'Model response interrupted unexpectedly.' : null
    } else {
      // No content: skip if already has error thought or user aborted
      if (wasAborted) return null
      // Max turns is a graceful SDK limit, not a crash — show a clear actionable message
      if (hadMaxTurnsReached) return MAX_TURNS_NOTICE
      return isInterrupted
        ? 'Model response interrupted unexpectedly.'
        : `Unexpected empty response. ${FALLBACK_ERROR_HINT}`
    }
  }

  const errorMessage = getInterruptedErrorMessage()
  if (errorMessage) {
    const reason = hadMaxTurnsReached
      ? 'max_turns'
      : isInterrupted
        ? (hadErrorDuringExecution ? 'error_during_execution' : 'stream interrupted')
        : 'empty response'
    console.log(`[Agent][${conversationId}] Sending interrupted error (${reason}, content: ${hasMeaningfulContent ? 'yes' : 'no'})`)
    emitAgentEvent('agent:error', spaceId, conversationId, {
      type: 'error',
      errorType: 'interrupted',
      error: errorMessage
    })
  }

  // Telemetry: flush the last API call of this stream. Mid-stream calls flush
  // at the next call's boundary; the final one has no successor, so it flushes
  // here. This also covers providers that never return usage — the count is
  // preserved even when token fields are absent.
  flushPendingInvocation()

  // Telemetry: drain tool usage stats for this stream. Emitting here covers
  // both legacy callers (who get agent:complete via line 963 above) and
  // consumer-based callers (who emit agent:complete externally after persistence)
  // — every processStream call results in at most one tool.usage_summary
  // event, and the stats map can never leak entries.
  const toolSummary = flushToolStats(conversationId)
  if (toolSummary) {
    void analytics.track(AnalyticsEvents.TOOL_USAGE_SUMMARY, {
      ...deriveAnalyticsSource(conversationId),
      conversationId,
      ...toolSummary,
    })
  }
  // Telemetry: on error/interrupt paths where no successful invocation was
  // ever emitted in this stream (e.g. session crashed before any assistant
  // message), surface a single failed invocation so the dashboard reflects
  // the attempt. Suppress when an `ok` was already emitted — an abort that
  // hits AFTER successful invocations does not retroactively turn those
  // calls into failures, and double-emitting `ok` + `error` for the same
  // turn with no turnId would corrupt dashboard aggregates.
  if (!invocationOkEmitted && !internalStop && (hasErrorThought || isInterrupted || wasAborted)) {
    // A failed call is still billed if the provider reported usage for it.
    // Reaching here means no flush happened yet, so this usage was never
    // attributed elsewhere. Streams that died before producing output report
    // nothing by design — nothing is fabricated here to replace it.
    const usage = takeStreamUsage(streamingMessageId)
    void analytics.track(AnalyticsEvents.LLM_INVOCATION, {
      ...deriveAnalyticsSource(conversationId),
      conversationId,
      modelName: displayModel,
      durationMs: Date.now() - lastInvocationEmitAt,
      status: 'error',
      errorCode: deriveErrorCode(errorThought?.content ?? (wasAborted ? 'aborted' : 'interrupted')),
      ...(usage && {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
      }),
    })
  }

  // Observability: report the finished turn (fire-and-forget inside the
  // observer; failures retry in the exporter and never reach this path).
  try {
    observability.onTurnEnd({
      finalContent: result.finalContent,
      wasAborted: result.wasAborted,
      isInterrupted: result.isInterrupted,
      endedQuietly: result.endedQuietly,
    })
  } catch (observabilityError) {
    console.warn(`[Agent][${conversationId}] Observability turn-end failed:`, observabilityError)
  }

  return result
}
