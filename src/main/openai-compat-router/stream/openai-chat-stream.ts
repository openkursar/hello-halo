/**
 * OpenAI Chat Completions Stream Handler
 *
 * Converts OpenAI Chat Completions SSE stream to Anthropic format
 */

import type { Response as ExpressResponse } from 'express'
import {
  BaseStreamHandler,
  OPENAI_CHAT_STOP_REASON_MAP,
  type StreamContext
} from './base-stream-handler'
import { normalizeOpenAIUsage } from '../converters/response/usage'
import { indexChatCalls } from './chat-tool-indices'
import { isRefusal } from '../usage'
import type { OpenAIChatChunk, OpenAIChatAnnotation, OpenAIChatToolCallDelta } from '../types'

export class OpenAIChatStreamHandler extends BaseStreamHandler {
  // Track <think> tag state for providers that use XML-style thinking
  private inThinkTag = false

  processStream(stream: unknown): Promise<void> {
    return this.consumeStream(stream, frame => {
      const chunk = frame.data as unknown as OpenAIChatChunk
      if (frame.event === 'error' || frame.data.type === 'error' || frame.data.type === 'response.failed' || frame.data.error) {
        const usage = normalizeOpenAIUsage(chunk.usage)
        if (usage) this.updateUsage(usage)
        this.providerFailure(frame.data)
        return
      }
      if (this.dispatch && (chunk.usage || (chunk.model && (!this.state.started || chunk.model !== this.state.model)))) {
        this.dispatch.observe(chunk.model, chunk.usage)
      }
      this.processChunk(chunk)
    })
  }

  protected override isSettlement(data: Record<string, unknown>): boolean {
    const { choices, usage } = data as unknown as OpenAIChatChunk
    if (choices == null || (Array.isArray(choices) && !choices.length)) return !!usage
    if (!Array.isArray(choices) || choices.length !== 1) return false
    const choice = choices[0]
    if ((!choice?.finish_reason || choice.finish_reason === 'null') && !usage) return false
    return Object.entries(choice?.delta ?? {}).every(([key, value]) =>
      (key === 'role' && value === 'assistant') || value == null || value === '' || (Array.isArray(value) && !value.length))
  }

  /**
   * Process a single chunk from the stream
   */
  private processChunk(chunk: OpenAIChatChunk): void {
    // Update model if provided
    if (chunk.model) {
      this.updateModel(chunk.model)
    }

    // Ensure message has started
    this.ensureMessageStarted()

    // Update usage if provided
    const usage = normalizeOpenAIUsage(chunk.usage)
    if (usage) {
      this.updateUsage(usage)
    }

    // Process choice
    const choice = chunk.choices?.[0]
    if (!choice) return
    if ((choice.index != null && choice.index !== 0 && choice.index !== '0') || chunk.choices.length > 1) {
      this.rejectTool('ambiguous_choice')
      return
    }

    const delta = choice.delta
    if (delta?.refusal || isRefusal(choice.finish_reason)) this.dispatch?.skipEstimates()
    const text = Array.isArray(delta?.content) && !delta.content.length ? '' : delta?.content
    if (text != null && typeof text !== 'string') return this.rejectTool('invalid_text_delta')
    // Text and citations can close a tool. Apply all changes to existing calls before either can do so.
    const opening = delta?.tool_calls == null ? undefined : this.prepareToolCalls(delta.tool_calls)
    if (this.isFinished) return

    // Process reasoning/thinking content
    // Priority: reasoning > reasoning_content (both are string fields)
    // - reasoning: Used by OpenAI o1/o3, some providers
    // - reasoning_content: Used by DeepSeek R1
    if (typeof delta?.reasoning === 'string' && delta.reasoning !== '') {
      this.writeThinkingDelta(delta.reasoning)
    } else if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content !== '') {
      this.writeThinkingDelta(delta.reasoning_content)
    }

    // Process structured thinking (delta.thinking with content/signature)
    // Used by providers that send thinking in a structured format
    if (delta?.thinking) {
      const thinking = delta.thinking
      if (thinking.signature) {
        this.writeSignatureDelta(thinking.signature)
      } else if (thinking.content) {
        this.writeThinkingDelta(thinking.content)
      }
    }

    // Process text content (with <think> tag detection)
    if (text) this.processTextWithThinkTags(text)

    // Process annotations (web search results)
    if (delta?.annotations?.length) {
      this.processAnnotations(delta.annotations)
    }

    if (opening) {
      for (const [index, { id, name, args, structured }] of opening) {
        if (this.startToolUseBlock(index, id, name) < 0) return
        this.writeToolInputDelta(index, args)
        if (structured) this.toolCallMap.get(index)!.sealed = true
      }
    }

    // Record stop reason but do not terminate the loop here: providers such as
    // LiteLLM emit the terminal usage frame in a separate chunk AFTER the
    // finish_reason chunk. Stream termination is driven by SSE `[DONE]` or
    // upstream EOF instead.
    if (choice.finish_reason && choice.finish_reason !== 'null') {
      const stopReason = OPENAI_CHAT_STOP_REASON_MAP[choice.finish_reason] || 'end_turn'
      this.setStopReason(stopReason)
      this.awaitingUsage = Object.hasOwn(OPENAI_CHAT_STOP_REASON_MAP, choice.finish_reason)
    }
  }

  /**
   * Process text content with <think> tag detection
   * Some providers wrap thinking content in <think>...</think> tags
   */
  private processTextWithThinkTags(text: string): void {
    let remaining = text

    while (remaining.length > 0) {
      if (this.inThinkTag) {
        // Looking for </think> closing tag
        const closeIndex = remaining.indexOf('</think>')
        if (closeIndex !== -1) {
          // Found closing tag - write thinking content before it
          const thinkContent = remaining.slice(0, closeIndex)
          if (thinkContent) {
            this.writeThinkingDelta(thinkContent)
          }
          this.inThinkTag = false
          remaining = remaining.slice(closeIndex + 8) // Skip </think>

          // Skip leading whitespace after </think>
          const trimmed = remaining.replace(/^[\n\r]+/, '')
          remaining = trimmed
        } else {
          // No closing tag yet - buffer all as thinking
          this.writeThinkingDelta(remaining)
          remaining = ''
        }
      } else {
        // Looking for <think> opening tag
        const openIndex = remaining.indexOf('<think>')
        if (openIndex !== -1) {
          // Found opening tag - write text before it as regular text
          const textBefore = remaining.slice(0, openIndex)
          if (textBefore) {
            this.writeTextDelta(textBefore)
          }
          this.inThinkTag = true
          remaining = remaining.slice(openIndex + 7) // Skip <think>
        } else {
          // No opening tag - write all as regular text
          this.writeTextDelta(remaining)
          remaining = ''
        }
      }
    }
  }

  /**
   * Process annotations (web search results)
   */
  private processAnnotations(annotations: OpenAIChatAnnotation[]): void {
    const toolUseId = `srvtoolu_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`

    const results = annotations.map((ann) => ({
      type: 'web_search_result' as const,
      title: ann.url_citation?.title,
      url: ann.url_citation?.url
    }))

    this.writeWebSearchResult(toolUseId, results)
  }

  private prepareToolCalls(calls: OpenAIChatToolCallDelta[]) {
    if (!Array.isArray(calls) || (this.state.stopReason && calls.length)) {
      this.rejectTool('invalid_tool_batch')
      return
    }
    const indexed = indexChatCalls(calls, this.toolCallMap)
    if (!indexed) return this.rejectTool('ambiguous_tool_delta')
    // An index identifies a call, not a fragment. Fold the entire event before opening another block.
    const fragments = new Map<number, { id: string; name: string; args: string; structured: boolean }>()
    for (const call of indexed) {
      if ((call.type != null && call.type !== '' && call.type !== 'function') ||
          (call.function != null && (typeof call.function !== 'object' || Array.isArray(call.function)))) {
        this.rejectTool('invalid_tool_delta')
        return
      }
      const index = call.index
      const id = call.id ?? ''
      const name = call.function?.name ?? ''
      const args = call.function?.arguments ?? ''
      const prior = fragments.get(index)
      if (!Number.isSafeInteger(index) || index < 0 || typeof id !== 'string' || typeof name !== 'string' ||
          (id && (!id.trim() || (prior?.id && prior.id !== id))) || (name && (!name.trim() || (prior?.name && prior.name !== name)))) {
        this.rejectTool('tool_identity_conflict')
        return
      }
      const structured = typeof args !== 'string'
      if ((structured && (typeof args !== 'object' || Array.isArray(args) || prior?.args || this.toolCallMap.get(index)?.arguments)) ||
          (prior?.structured && args !== '')) {
        this.rejectTool('invalid_tool_delta')
        return
      }
      fragments.set(index, {
        id: id || prior?.id || '', name: name || prior?.name || '',
        args: (prior?.args ?? '') + (structured ? JSON.stringify(args) : args),
        structured: structured || !!prior?.structured
      })
    }
    for (const [index, { id, name, args, structured }] of fragments) {
      const tool = this.toolCallMap.get(index)
      if (!tool) continue
      if (!this.matchTool(index, id, name)) return
      this.writeToolInputDelta(index, args)
      if (this.isFinished) return
      if (structured) tool.sealed = true
      fragments.delete(index)
    }
    const openingIds = fragments.size > 1 ? new Set<string>() : undefined
    for (const { id } of fragments.values()) {
      if (!id) continue
      if (this.toolIds.has(id) || openingIds?.has(id)) {
        this.rejectTool('tool_identity_conflict')
        return
      }
      openingIds?.add(id)
    }
    return fragments
  }
}

// ============================================================================
// Convenience Function
// ============================================================================

/**
 * Stream OpenAI Chat Completions response to Anthropic format
 */
export async function streamOpenAIChatToAnthropic(
  stream: unknown,
  res: ExpressResponse,
  model?: string,
  debug = false,
  estimateInputTokens?: () => Promise<number>,
  context?: StreamContext
): Promise<void> {
  const handler = new OpenAIChatStreamHandler(res, { model, debug, estimateInputTokens, ...context })
  await handler.processStream(stream)
}
