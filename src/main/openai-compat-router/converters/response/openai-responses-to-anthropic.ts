/**
 * Response Converter: OpenAI Responses API -> Anthropic
 */

import type {
  AnthropicMessageResponse,
  AnthropicContentBlock,
  AnthropicStopReason,
  OpenAIResponsesOutputItem,
  OpenAIResponsesStatus
} from '../../types'

import { responsesFunctionCallToAnthropicToolUse } from '../content-blocks'
import { validateToolCalls } from '../tool-input'
import { providerErrorMessage, type ProviderCredentials } from '../../utils/provider-error'
import { MODEL_RESPONSE_INTEGRITY } from '../../../../shared/constants/model-response-integrity'
import { generateMessageId, generateToolUseId } from '../../utils'
import { createAnthropicErrorResponse } from './openai-chat-to-anthropic'
import { createEmptyUsage, normalizeOpenAIUsage } from './usage'

// ============================================================================
// Stop Reason Mapping
// ============================================================================

const STOP_REASON_MAP: Record<string, AnthropicStopReason> = {
  stop: 'end_turn',
  completed: 'end_turn',
  complete: 'end_turn',
  length: 'max_tokens',
  max_tokens: 'max_tokens',
  tool_calls: 'tool_use',
  tool_call: 'tool_use',
  tool_use: 'tool_use'
}

/**
 * Map OpenAI Responses status/stop_reason to Anthropic stop_reason
 */
export function mapStatusToStopReason(
  status: OpenAIResponsesStatus | string | null | undefined
): AnthropicStopReason {
  if (!status) return 'end_turn'
  const normalized = String(status).toLowerCase()
  return STOP_REASON_MAP[normalized] || 'end_turn'
}

// ============================================================================
// Output Item Processing
// ============================================================================

/**
 * Process message output item
 */
function processMessageOutput(item: OpenAIResponsesOutputItem): AnthropicContentBlock[] {
  if (item.type !== 'message') return []

  const blocks: AnthropicContentBlock[] = []

  if ('content' in item && Array.isArray(item.content)) {
    for (const part of item.content) {
      if (part.type === 'output_text' && part.text) {
        blocks.push({ type: 'text', text: part.text })
      } else if (part.type === 'refusal' && part.refusal) {
        blocks.push({ type: 'text', text: `[Refusal] ${part.refusal}` })
      }
    }
  }

  return blocks
}

interface FunctionOutput {
  id?: string
  call_id?: string
  name?: string
  arguments?: string
  status?: string
  function?: { name?: string }
  function_arguments?: string
}

function rememberItem(ids: Set<string>, id: unknown): void {
  if (id == null) return
  if (typeof id !== 'string' || !id.trim() || ids.has(id)) throw new Error(MODEL_RESPONSE_INTEGRITY.inconsistent)
  ids.add(id)
}

function processFunctionCallOutput(call: FunctionOutput, limited: boolean): AnthropicContentBlock {
  const name = call.name == null || call.name === '' ? call.function?.name : call.name
  const args = call.arguments == null || call.arguments === '' ? call.function_arguments : call.arguments
  if (call.status != null && call.status !== 'completed') throw new Error(MODEL_RESPONSE_INTEGRITY.incomplete)
  if (limited && (call.status !== 'completed' || args == null || args === '')) throw new Error(MODEL_RESPONSE_INTEGRITY.incomplete)
  if (call.call_id != null && typeof call.call_id !== 'string') throw new Error(MODEL_RESPONSE_INTEGRITY.inconsistent)
  return responsesFunctionCallToAnthropicToolUse({
    id: call.call_id || call.id || generateToolUseId(), name: name ?? '', arguments: args ?? '{}'
  })
}

/**
 * Process reasoning output item
 */
function processReasoningOutput(item: OpenAIResponsesOutputItem): AnthropicContentBlock | null {
  if (item.type !== 'reasoning') return null

  const reasoning = item as {
    summary?: Array<{ type: string; text: string }>
    encrypted_content?: string
  }

  // Extract text from summary
  if (reasoning.summary && Array.isArray(reasoning.summary)) {
    const text = reasoning.summary
      .filter((s) => s.type === 'output_text' && s.text)
      .map((s) => s.text)
      .join('\n')

    if (text) {
      return { type: 'thinking', thinking: text }
    }
  }

  return null
}

// ============================================================================
// Main Converter
// ============================================================================

/**
 * Extract text from various output formats
 */
function extractOutputText(output: unknown): string | null {
  if (typeof output === 'string') {
    return output
  }

  if (output && typeof output === 'object' && 'output_text' in output) {
    return (output as { output_text: string }).output_text
  }

  return null
}

/**
 * Process generic output item (fallback)
 */
function processGenericOutput(item: unknown, itemIds: Set<string>, limited: boolean): AnthropicContentBlock[] {
  if (!item || typeof item !== 'object') return []

  const obj = item as Record<string, unknown>
  const blocks: AnthropicContentBlock[] = []

  // Check for output_text
  if (obj.output_text) {
    const text = extractOutputText(obj.output_text)
    if (text) {
      blocks.push({ type: 'text', text })
    }
  }

  if (obj.output_tool_call != null) {
    if (typeof obj.output_tool_call !== 'object' || Array.isArray(obj.output_tool_call)) throw new Error(MODEL_RESPONSE_INTEGRITY.invalid)
    if (obj.status != null && obj.status !== 'completed') throw new Error(MODEL_RESPONSE_INTEGRITY.incomplete)
    const call = obj.output_tool_call as FunctionOutput
    if (call.id !== obj.id) rememberItem(itemIds, call.id)
    blocks.push(processFunctionCallOutput(call, limited))
  }

  // Check for nested content array
  if (Array.isArray(obj.content)) {
    const textParts = obj.content
      .map((c: unknown) => {
        if (!c) return ''
        if (typeof c === 'string') return c
        if (typeof c === 'object' && c !== null) {
          const cObj = c as Record<string, unknown>
          if (cObj.text) return String(cObj.text)
          if (cObj.content) return String(cObj.content)
        }
        return ''
      })
      .filter(Boolean)

    if (textParts.length > 0) {
      blocks.push({ type: 'text', text: textParts.join('') })
    }
  }

  return blocks
}

/**
 * Convert OpenAI Responses API response to Anthropic format
 */
export function convertOpenAIResponsesToAnthropic(
  openaiResponse: unknown,
  credentials?: ProviderCredentials
): AnthropicMessageResponse {
  if (!openaiResponse) {
    return createAnthropicErrorResponse('Empty response from provider')
  }

  // Handle wrapped response format
  const envelope = openaiResponse as Record<string, any>
  const resp = envelope.response || envelope
  if (envelope.error || envelope.type === 'error' || envelope.type === 'response.failed' || envelope.type === 'response.error' || resp.error || resp.status === 'failed') {
    throw new Error(providerErrorMessage(resp.error ? resp : envelope, credentials))
  }
  const model = resp.model || envelope.model || 'unknown'
  const content: AnthropicContentBlock[] = []
  const limited = resp.status === 'incomplete' && resp.incomplete_details?.reason === 'max_output_tokens'

  // Get output array (try multiple possible field names)
  const output = resp.output ?? resp.outputs ?? resp.output_text ?? resp.output_texts

  if (typeof output === 'string') {
    // Simple string output
    if (output) {
      content.push({ type: 'text', text: output })
    }
  } else if (Array.isArray(output)) {
    // Mapping to call_id loses the original output identity. Check it while both are available.
    const itemIds = new Set<string>()
    for (const item of output) {
      if (!item) continue
      const type = String(item.type || '').toLowerCase()
      const anonymousText = item.id === '' && (type === 'message' || type === 'output_text' || type === 'reasoning')
      if (!anonymousText) rememberItem(itemIds, item.id)

      if (type.includes('message') || type === 'message') {
        content.push(...processMessageOutput(item as OpenAIResponsesOutputItem))
      } else if (item.type === 'function_call') {
        content.push(processFunctionCallOutput(item, limited))
      } else if (type.includes('reasoning') || type === 'reasoning') {
        const block = processReasoningOutput(item as OpenAIResponsesOutputItem)
        if (block) content.push(block)
      } else if (type.includes('text')) {
        // Generic text output
        const text = item.text ?? item.content ?? ''
        if (text) {
          content.push({ type: 'text', text: String(text) })
        }
      } else if (!type.includes('tool') && !type.includes('function_call')) {
        content.push(...processGenericOutput(item, itemIds, limited))
      }
    }
  } else if (output && typeof output === 'object') {
    // Single object output
    const text = extractOutputText(output)
    if (text) {
      content.push({ type: 'text', text })
    }
  }

  // Extract reasoning content from response level
  if (resp.reasoning || resp.reasoning_content) {
    const reasoningText = typeof resp.reasoning === 'string'
      ? resp.reasoning
      : typeof resp.reasoning_content === 'string'
        ? resp.reasoning_content
        : null

    if (reasoningText) {
      content.push({ type: 'thinking', thinking: reasoningText })
    }
  }

  validateToolCalls(content)
  if (!limited && ['incomplete', 'in_progress', 'cancelled', 'canceled', 'queued'].includes(resp.status) && content.some(block => block.type === 'tool_use')) {
    throw new Error(MODEL_RESPONSE_INTEGRITY.missing)
  }

  // Map stop reason
  const stopReasonRaw = resp.stop_reason || resp.status || 'end_turn'
  const stopReason = limited && content.some(block => block.type === 'tool_use') ? 'max_tokens' : mapStatusToStopReason(stopReasonRaw)

  const usage = normalizeOpenAIUsage(resp.usage) ?? createEmptyUsage()

  return {
    id: resp.id || generateMessageId(),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cache_read_input_tokens: usage.cacheReadTokens,
      cache_creation_input_tokens: usage.cacheCreationTokens
    }
  }
}

/**
 * Alias for backward compatibility
 */
export const convertResponse = convertOpenAIResponsesToAnthropic
