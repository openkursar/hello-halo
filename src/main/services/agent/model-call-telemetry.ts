/**
 * Model-call telemetry — one `llm.invocation` per observed model call.
 *
 * The chat consumer and the headless automation-run consumer read the same
 * normalized frame stream. Attaching this to either reader would make the
 * other path invisible, so both feed raw frames here and this module applies
 * the call-boundary rules once.
 *
 * Calls are settled by message id at turn end, not when the next frame arrives:
 * a sub-agent's frames can interleave with the parent's, and a single pending
 * slot would flush the parent early or move its usage to another call. A
 * sub-agent call is an ordinary call — counted, with the model its frame names.
 *
 * `observe` only reads frames; it never consumes, buffers or rewrites them.
 */

import type { EngineId } from '../../../shared/types/engine'
import type { SingleCallUsage } from './types'
import {
  extractRealAssistantUsage,
  extractStreamDeltaUsage,
  isSyntheticAssistantMessage,
  mergeCallUsage,
} from './context-usage'
import { analytics } from '../analytics/analytics.service'
import { AnalyticsEvents } from '../analytics/types'
import { deriveErrorCode } from '../analytics/error-code'

/** Where the observed execution entered: space chat, digital-human chat, or a headless run. */
export type ModelCallSource = 'agent' | 'app-chat' | 'app-run'

export interface ModelCallTelemetryContext {
  engineId?: EngineId
  conversationId: string
  source: ModelCallSource
  appId?: string
  channel?: string
  displayModel?: string
  /** Turn start, used when a call has no `message_start` to date it. */
  startedAt?: number
}

export interface ModelCallTelemetry {
  /** Read one frame. Safe to call for every frame, including ones telemetry ignores. */
  observe(frame: unknown): void
  /** Settle every pending call and, when the turn failed before any call, one error. Idempotent. */
  finish(outcome?: { failed?: boolean; errorCode?: string; errorText?: string }): void
}

interface AssistantFrame {
  type?: string
  error?: unknown
  message?: { id?: string; model?: string; usage?: unknown }
}

interface StreamEventFrame {
  type?: string
  event?: { type?: string; message?: { id?: string; model?: string }; usage?: unknown }
}

interface ResultFrame {
  is_error?: boolean
  error_during_execution?: boolean
}

interface PendingCall {
  /** Empty when the engine's frames carry no message id. */
  messageId: string
  model?: string
  usage: SingleCallUsage | null
  startedAt: number
  lastSeenAt: number
}

const NO_MESSAGE_ID = ''

export function createModelCallTelemetry(context: ModelCallTelemetryContext): ModelCallTelemetry {
  const fallbackStartedAt = context.startedAt ?? Date.now()
  let okEmitted = false
  let failed = false
  let finished = false
  const pending = new Map<string, PendingCall>()
  const streamUsageByMessageId = new Map<string, SingleCallUsage>()
  const startedAtByMessageId = new Map<string, number>()
  const modelByMessageId = new Map<string, string>()
  let streamingMessageId: string | undefined

  const takeStreamUsage = (messageId: string | undefined): SingleCallUsage | null => {
    if (!messageId) return null
    const usage = streamUsageByMessageId.get(messageId)
    if (!usage) return null
    streamUsageByMessageId.delete(messageId)
    return usage
  }

  const emit = (
    status: 'ok' | 'error',
    modelName: string | undefined,
    durationMs: number,
    usage: SingleCallUsage | null,
    errorCode?: string,
  ): void => {
    void analytics.track(AnalyticsEvents.LLM_INVOCATION, {
      source: context.source,
      ...(context.appId && { appId: context.appId }),
      ...(context.channel && { channel: context.channel }),
      conversationId: context.conversationId,
      ...(context.engineId && { engine: context.engineId }),
      ...(modelName && { modelName }),
      durationMs: Math.max(0, durationMs),
      status,
      ...(errorCode && { errorCode }),
      ...(usage && {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
      }),
    })
  }

  const flushAll = (): void => {
    const now = Date.now()
    for (const call of pending.values()) {
      const usage = mergeCallUsage(
        call.usage,
        call.messageId ? takeStreamUsage(call.messageId) : null,
      )
      emit(
        'ok',
        call.model ?? context.displayModel,
        (call.lastSeenAt || now) - call.startedAt,
        usage,
      )
      okEmitted = true
    }
    pending.clear()
  }

  return {
    observe(frame: unknown): void {
      if (finished || !frame || typeof frame !== 'object') return
      const type = (frame as { type?: unknown }).type

      if (type === 'stream_event') {
        const event = (frame as StreamEventFrame).event
        if (!event) return
        if (event.type === 'message_start') {
          const messageId = event.message?.id
          streamingMessageId = messageId
          if (messageId) {
            startedAtByMessageId.set(messageId, Date.now())
            if (event.message?.model) modelByMessageId.set(messageId, event.message.model)
          }
          return
        }
        if (event.type === 'message_delta') {
          const delta = extractStreamDeltaUsage(event as Parameters<typeof extractStreamDeltaUsage>[0])
          // The delta carries no id of its own; it belongs to the latest
          // message_start. With interleaved sub-agent streams this is the
          // frame contract's limit, not something to guess around.
          if (delta && streamingMessageId) {
            streamUsageByMessageId.set(
              streamingMessageId,
              mergeCallUsage(streamUsageByMessageId.get(streamingMessageId) ?? null, delta)!,
            )
          }
        }
        return
      }

      if (type === 'assistant') {
        const msg = frame as AssistantFrame
        // A failed model request told as an assistant frame is the turn's error,
        // not a successful call; the failure path at finish reports it.
        if (msg.error) return
        if (isSyntheticAssistantMessage(frame as Parameters<typeof isSyntheticAssistantMessage>[0])) return

        const messageId = msg.message?.id ?? NO_MESSAGE_ID
        const now = Date.now()
        let call = pending.get(messageId)
        if (!call) {
          call = {
            messageId,
            model: msg.message?.model
              ?? (messageId ? modelByMessageId.get(messageId) : undefined),
            usage: null,
            startedAt: (messageId ? startedAtByMessageId.get(messageId) : undefined) ?? now,
            lastSeenAt: now,
          }
          pending.set(messageId, call)
        } else {
          if (!call.model) {
            call.model = msg.message?.model
              ?? (messageId ? modelByMessageId.get(messageId) : undefined)
          }
          call.lastSeenAt = now
        }

        const usage = extractRealAssistantUsage(frame as Parameters<typeof extractRealAssistantUsage>[0])
        if (usage) call.usage = mergeCallUsage(call.usage, usage)
        return
      }

      if (type === 'result') {
        const result = frame as ResultFrame
        if (result.is_error || result.error_during_execution) failed = true
      }
    },

    finish(outcome?: { failed?: boolean; errorCode?: string; errorText?: string }): void {
      if (finished) return
      finished = true
      flushAll()

      const turnFailed = outcome?.failed ?? failed
      if (!okEmitted && turnFailed) {
        const now = Date.now()
        const usage = takeStreamUsage(streamingMessageId)
        const errorCode = outcome?.errorCode
          ?? (outcome?.errorText !== undefined ? deriveErrorCode(outcome.errorText) : 'interrupted')
        const startedAt = (streamingMessageId
          ? startedAtByMessageId.get(streamingMessageId)
          : undefined) ?? fallbackStartedAt
        const modelName = (streamingMessageId
          ? modelByMessageId.get(streamingMessageId)
          : undefined) ?? context.displayModel
        emit('error', modelName, now - startedAt, usage, errorCode)
      }

      streamUsageByMessageId.clear()
      startedAtByMessageId.clear()
      modelByMessageId.clear()
      pending.clear()
    },
  }
}
