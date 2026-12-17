/**
 * Anthropic SSE Stream Handler
 *
 * Re-serializes an upstream Anthropic SSE stream through BaseStreamHandler,
 * enabling all repair logic (no empty text blocks, tool JSON repair, etc.)
 * that would otherwise be bypassed by byte-for-byte passthrough.
 *
 * Used for anthropic_passthrough backends (third-party Anthropic-compatible
 * providers) where the upstream response may have quirks that need correction
 * before reaching the engine.
 */

import { Readable } from 'node:stream'
import type { Response as ExpressResponse } from 'express'
import { BaseStreamHandler, type StreamHandlerOptions } from './base-stream-handler'
import { safeJsonParse } from '../utils'
import { normalizeAnthropicUsage } from '../converters/response/usage'
import type { AnthropicStreamEvent } from '../types'
import type { UsageDispatch } from '../server/usage-dispatch'
import { NativeUsageStream } from './native-usage-stream'

export class AnthropicStreamHandler extends BaseStreamHandler {
  constructor(res: ExpressResponse, options: StreamHandlerOptions = {}, private readonly onRefusal?: () => void) {
    super(res, options)
  }

  async processStream(stream: unknown): Promise<void> {
    if (!stream) {
      this.dispatch?.fail('empty_stream')
      this.writer.sendError(502, 'api_error', 'Empty stream from provider')
      return
    }

    const decoder = new TextDecoder()
    let buffer = ''

    try {
      const nodeStream = this.streamToNodeReadable(stream)

      for await (const chunk of nodeStream) {
        if (this.isFinished) break

        buffer += decoder.decode(chunk as any, { stream: true })
        const { lines, remaining } = this.parseSSELines(buffer)
        buffer = remaining

        for (const line of lines) {
          if (this.isFinished) break

          const { data, isDone } = this.parseSSEData(line)
          if (isDone && this.state.stopReason === 'refusal') return
          if (!data) continue

          const event = safeJsonParse<AnthropicStreamEvent>(data)
          if (!event) continue
          if (this.state.stopReason === 'refusal') {
            if (event.type === 'message_stop') return
            if (event.type === 'error') {
              console.warn(`[StreamHandler] Ignored upstream error after refusal (model=${this.state.model})`)
              return
            }
          }
          this.processEvent(event)
        }
      }
      this.processRefusalTail(buffer, decoder)
    } catch (error) {
      this.processRefusalTail(buffer, decoder)
      this.handleStreamError(error)
    } finally {
      await this.finishMessage()
    }
  }

  // A missing newline, even on a reset, must not hide a complete refusal or its final usage.
  private processRefusalTail(buffer: string, decoder: TextDecoder): void {
    if (!buffer || this.isFinished) return
    const { data } = this.parseSSEData(buffer + decoder.decode())
    const event = data ? safeJsonParse<AnthropicStreamEvent>(data) : null
    if (event?.type === 'message_delta' && (event.delta?.stop_reason === 'refusal' || this.state.stopReason === 'refusal')) {
      this.processEvent(event)
    }
  }

  private processEvent(event: AnthropicStreamEvent): void {
    switch (event.type) {
      case 'message_start': {
        this.dispatch?.observe(event.message?.model, event.message?.usage)
        if (event.message?.model) {
          this.updateModel(event.message.model)
        }
        const startUsage = normalizeAnthropicUsage(event.message?.usage)
        if (startUsage) {
          this.updateUsage(startUsage)
        }
        this.ensureMessageStarted()
        break
      }

      case 'content_block_start':
        this.handleBlockStart(event)
        break

      case 'content_block_delta':
        this.handleDelta(event)
        break

      case 'content_block_stop':
        this.endToolBlock(event.index)
        break

      case 'message_delta': {
        if (event.delta?.stop_reason && this.state.stopReason !== 'refusal') {
          this.setStopReason(event.delta.stop_reason)
          if (event.delta.stop_reason === 'refusal') {
            this.ensureMessageStarted()
            this.onRefusal?.()
          }
        }
        const details = event.delta?.stop_details
        if (details || (details === null && this.state.stopReason !== 'refusal')) this.setStopDetails(details)
        if (event.usage) {
          this.dispatch?.observe(undefined, event.usage)
          this.updateUsage({ outputTokens: event.usage.output_tokens })
        }
        break
      }

      case 'message_stop':
        // The upstream ends the message even when it skipped message_delta.
        this.markStreamCompleted()
        break

      case 'ping':
        // No action needed
        break

      case 'error':
        if ('error' in event && event.error?.message) {
          this.writeError(event.error.message)
        }
        break
    }
  }

  private handleBlockStart(event: AnthropicStreamEvent & { type: 'content_block_start' }): void {
    const block = event.content_block

    switch (block.type) {
      case 'thinking':
        this.startThinkingBlock()
        break

      // The first text delta opens the block: some providers open a text block
      // and never fill it, and an empty block would be kept in history.
      case 'text':
        break

      case 'tool_use': {
        const toolBlock = block as { type: 'tool_use'; id: string; name: string }
        // Thinking comes in its own blocks here, so a tool call does not end
        // it: a signed thinking block after the call keeps its text.
        const reasoningClosed = this.state.reasoningClosed
        this.startToolUseBlock(event.index, toolBlock.id, toolBlock.name)
        this.state.reasoningClosed = reasoningClosed
        break
      }

      // web_search_tool_result and other block types are passed through
      // by the upstream and don't need re-serialization via BaseStreamHandler
    }
  }

  private handleDelta(event: AnthropicStreamEvent & { type: 'content_block_delta' }): void {
    const delta = event.delta as any

    switch (delta.type) {
      case 'thinking_delta':
        if (delta.thinking) {
          this.writeThinkingDelta(delta.thinking)
        }
        break

      case 'text_delta':
        if (delta.text) {
          this.writeTextDelta(delta.text)
        }
        break

      case 'input_json_delta':
        if (delta.partial_json !== undefined) {
          this.writeToolInputDelta(event.index, delta.partial_json)
        }
        break

      case 'signature_delta':
        if (delta.signature) {
          this.writeSignatureDelta(delta.signature)
        }
        break
    }
  }
}

// ============================================================================
// Convenience Function
// ============================================================================

/**
 * Stream an upstream Anthropic SSE response through the repair pipeline
 */
export async function streamAnthropicPassthrough(
  stream: unknown,
  res: ExpressResponse,
  model?: string,
  debug = false,
  estimateInputTokens?: () => Promise<number>,
  onRefusal?: () => void,
  dispatch?: UsageDispatch
): Promise<void> {
  const handler = new AnthropicStreamHandler(res, { model, debug, estimateInputTokens, dispatch }, onRefusal)
  await handler.processStream(stream)
}

/**
 * Forward an upstream Anthropic SSE stream to the client byte-for-byte.
 *
 * Unlike streamAnthropicPassthrough (which re-parses and re-serializes through
 * BaseStreamHandler to repair non-standard third-party responses), this does
 * no conversion. It is used for genuine first-party Anthropic upstreams whose
 * SSE is already well-formed: re-serializing those through the OpenAI-oriented
 * state machine drops interleaved `thinking` text (it keeps only the
 * signature), so they must be piped raw. The caller selects this path via
 * isNativeAnthropicHost (see utils/url.ts).
 *
 * The caller forwards response headers/status before invoking this.
 */
export async function pipeAnthropicPassthrough(
  stream: unknown,
  res: ExpressResponse,
  dispatch?: UsageDispatch
): Promise<void> {
  if (!stream) {
    dispatch?.fail('empty_stream')
    res.write('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Empty stream from provider"}}\n\n')
    res.end()
    return
  }

  const usage = dispatch ? new NativeUsageStream(dispatch, 'anthropic') : undefined
  try {
    const nodeStream = Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0])
    for await (const chunk of nodeStream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      usage?.push(bytes)
      res.write(bytes)
    }
    usage?.finish()
    if (!res.writableEnded) res.end()
  } catch {
    dispatch?.fail('stream_failure')
    // Upstream aborted mid-stream (network drop, client disconnect). Partial
    // SSE has already been written; just close the connection cleanly.
    if (!res.writableEnded) res.end()
  }
}
