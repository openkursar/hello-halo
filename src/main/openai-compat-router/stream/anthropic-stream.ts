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
import { BaseStreamHandler, type StreamContext, type StreamHandlerOptions } from './base-stream-handler'
import { toolInputObject } from '../converters/tool-input'
import { normalizeAnthropicUsage } from '../converters/response/usage'
import type { AnthropicStreamEvent } from '../types'
import type { UsageDispatch } from '../server/usage-dispatch'
import { NativeUsageStream } from './native-usage-stream'
import { isRefusal } from '../usage'

export class AnthropicStreamHandler extends BaseStreamHandler {
  private readonly serverTools = new Set<number>()

  constructor(res: ExpressResponse, options: StreamHandlerOptions = {}, private readonly onRefusal?: () => void) {
    super(res, options)
  }

  processStream(stream: unknown): Promise<void> {
    return this.consumeStream(stream, frame => {
      if (frame.event === 'error' || frame.data.error) frame.data.type = 'error'
      else if (!frame.data.type && frame.event) frame.data.type = frame.event
      const event = frame.data as unknown as AnthropicStreamEvent
      if (this.state.stopReason === 'refusal' && event.type !== 'message_delta') {
        if (event.type === 'error') console.warn('[StreamHandler] Ignored upstream error after refusal')
        if (event.type === 'error' || event.type === 'message_stop') {
          this.dispatch?.observeEnvelope(event, 'usage_only')
          this.markFinished()
        }
        return
      }
      this.processEvent(event)
    }, data => {
      const event = data as unknown as AnthropicStreamEvent
      if (event.type === 'message_delta' && (event.delta?.stop_reason === 'refusal' || this.state.stopReason === 'refusal')) {
        this.processEvent(event)
      } else if (event.type === 'message_start' && !this.state.started) {
        this.dispatch?.observe(event.message?.model, event.message?.usage)
      } else if (event.type === 'message_delta' || event.type === 'message_stop' || event.type === 'error') {
        this.dispatch?.observeEnvelope(event, this.state.stopReason === 'refusal' ? 'usage_only' : 'response')
      }
    })
  }

  private processEvent(event: AnthropicStreamEvent): void {
    switch (event.type) {
      case 'message_start': {
        if (this.state.started || this.state.currentBlock || this.toolCallMap.size || this.serverTools.size) {
          this.rejectTool('unexpected_message_start')
          return
        }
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

      case 'content_block_start': {
        const kind: string | undefined = event.content_block?.type
        if (!kind || this.serverTools.has(event.index) || this.toolCallMap.has(event.index)) {
          this.rejectTool('invalid_block_start')
        } else if (kind === 'server_tool_use' || kind === 'mcp_tool_use') {
          // Its argument deltas belong to the provider, never to a local tool.
          this.serverTools.add(event.index)
        } else {
          this.handleBlockStart(event)
        }
        break
      }

      case 'content_block_delta':
        this.handleDelta(event)
        break

      case 'content_block_stop':
        if (!this.serverTools.delete(event.index)) this.endToolBlock(event.index)
        break

      case 'message_delta': {
        if (event.delta?.stop_reason && this.state.stopReason !== 'refusal') {
          this.setStopReason(event.delta.stop_reason)
          if (isRefusal(event.delta.stop_reason)) this.dispatch?.skipEstimates()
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
        if ('usage' in event) this.dispatch?.observe(undefined, event.usage)
        // The upstream ends the message even when it skipped message_delta.
        this.markStreamCompleted()
        this.markFinished()
        break

      case 'ping':
        // No action needed
        break

      case 'error':
        this.providerFailure(event)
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
        if (!block.id || !block.name) {
          this.rejectTool('invalid_tool_start')
          return
        }
        // Signed thinking blocks can follow a tool on this wire.
        const reasoningClosed = this.state.reasoningClosed
        this.startToolUseBlock(event.index, block.id, block.name, true)
        this.state.reasoningClosed = reasoningClosed
        if (block.input != null) {
          const input = toolInputObject(block.input)
          if (!input || Object.keys(input).length) {
            this.writeToolInputDelta(event.index, JSON.stringify(input ?? block.input), 'fallback')
          }
        }
        break
      }

      // web_search_tool_result and other block types are passed through
      // by the upstream and don't need re-serialization via BaseStreamHandler
    }
  }

  private handleDelta(event: AnthropicStreamEvent & { type: 'content_block_delta' }): void {
    const delta = event.delta
    if (!delta?.type || (this.toolCallMap.has(event.index) && delta.type !== 'input_json_delta') ||
        (delta.type === 'text_delta' && typeof delta.text !== 'string') ||
        (delta.type === 'thinking_delta' && typeof delta.thinking !== 'string') ||
        (delta.type === 'signature_delta' && typeof delta.signature !== 'string')) {
      this.rejectTool('invalid_block_delta')
      return
    }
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
        if (!this.serverTools.has(event.index)) this.writeToolInputDelta(event.index, delta.partial_json)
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
  context?: StreamContext
): Promise<void> {
  const handler = new AnthropicStreamHandler(res, { model, debug, estimateInputTokens, ...context }, onRefusal)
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
    usage?.finish()
    // Upstream aborted mid-stream (network drop, client disconnect). Partial
    // SSE has already been written; just close the connection cleanly.
    if (!res.writableEnded) res.end()
  }
}
