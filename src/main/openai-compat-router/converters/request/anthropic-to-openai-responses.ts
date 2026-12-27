/**
 * Request Converter: Anthropic -> OpenAI Responses API
 */

import type { AnthropicRequest, OpenAIResponsesRequest } from '../../types'
import { convertAnthropicMessagesToResponsesInput } from '../messages'
import {
  convertAnthropicToolsToResponses,
  convertAnthropicToolChoiceToResponses
} from '../tools'
import { resolveReasoningEffortValue } from '../reasoning-effort'
import { supportsVisionById } from '../../../../shared/constants/model-capabilities'
import { buildStreamOptionsIncludeUsage } from './stream-options'
import { resolveOutputTokenLimit } from './max-tokens'
import type { ConvertRequestOptions } from './types'

export type { ConvertRequestOptions } from './types'

export interface ConversionResult {
  request: OpenAIResponsesRequest
  hasImages: boolean
  hasTools: boolean
}

/**
 * Convert Anthropic request to OpenAI Responses API request
 */
export function convertAnthropicToOpenAIResponses(
  anthropicRequest: AnthropicRequest,
  options?: ConvertRequestOptions
): ConversionResult {
  // Mirror the Chat-Completions path: drop image content when the target
  // model has no vision capability so the Responses API does not reject
  // `input_image` parts. Symmetric handling keeps both paths consistent.
  // An explicit user vision override wins over the name heuristic.
  const stripImages = !(options?.visionOverride ?? supportsVisionById(anthropicRequest.model))

  // Detect images on the original input so we can log/report accurately
  // even after stripping.
  const originalHadImages = (anthropicRequest.messages ?? []).some((m) => {
    if (!m || !Array.isArray(m.content)) return false
    return m.content.some((b) => {
      if (b.type === 'image') return true
      if (b.type === 'tool_result' && Array.isArray(b.content)) {
        return b.content.some((inner) => inner.type === 'image')
      }
      return false
    })
  })

  // Convert messages to input items
  const inputItems = convertAnthropicMessagesToResponsesInput(
    anthropicRequest.messages,
    anthropicRequest.system,
    { stripImages, audioInput: options?.audioInput, nativeToolOutput: options?.nativeToolOutput }
  )

  // Report on the original input shape — independent of post-strip state.
  const hasImages = originalHadImages

  // Convert tools
  const tools = convertAnthropicToolsToResponses(anthropicRequest.tools)
  const hasTools = !!tools && tools.length > 0

  // Build request - only include essential parameters
  const request: OpenAIResponsesRequest = {
    model: anthropicRequest.model,
    input: inputItems,
    stream: anthropicRequest.stream
  }

  // Responses stores replies by default. A Chat compatibility rewrite must not opt the caller in.
  if (options?.autoResponses) request.store = false

  // Issue #181 (Responses-specific nuance): the native OpenAI Responses API
  // rejects `stream_options` (`Unknown parameter: 'stream_options.include_usage'`)
  // and returns usage in `response.completed` anyway, so the caller tells us
  // to omit it for that host. Translation-style gateways (e.g. litellm) map
  // the Responses API to Chat Completions internally, where usage is gated by
  // `stream_options.include_usage`, so they keep the injection.
  if (request.stream && !options?.omitStreamOptions) {
    request.stream_options = buildStreamOptionsIncludeUsage()
  }

  // Mirror the Chat Completions path. `max_output_tokens` is part of the
  // Responses API public spec — without forwarding, Halo's "max output tokens"
  // setting is silently dropped for Responses-routed backends.
  const outputTokens = resolveOutputTokenLimit(anthropicRequest.max_tokens)
  if (outputTokens !== undefined) {
    request.max_output_tokens = outputTokens
  }

  // Add tools if present
  if (tools && tools.length > 0) {
    request.tools = tools
    request.tool_choice = convertAnthropicToolChoiceToResponses(anthropicRequest.tool_choice)
  }

  // Convert thinking -> reasoning (only when enabled; omit entirely when disabled)
  const effort = resolveReasoningEffortValue(
    anthropicRequest.thinking,
    options?.reasoningEffort,
    anthropicRequest.model,
    options?.pickedReasoningEffort
  )
  if (effort) {
    request.reasoning = { effort }
  }

  if (stripImages && hasImages) {
    console.log(
      `[openai-compat] Stripped image content for non-vision model: ${anthropicRequest.model}`
    )
  }

  return {
    request,
    hasImages,
    hasTools
  }
}

/**
 * Simplified conversion that returns just the request
 * (for backward compatibility)
 */
export function convertRequest(anthropicRequest: AnthropicRequest): OpenAIResponsesRequest {
  return convertAnthropicToOpenAIResponses(anthropicRequest).request
}
