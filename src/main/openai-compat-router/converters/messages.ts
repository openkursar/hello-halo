/**
 * Message Array Converters
 *
 * Handles conversion of message arrays between different API formats
 */

import type {
  // Anthropic types
  AnthropicMessage,
  AnthropicSystemBlock,
  AnthropicContentBlock,
  // OpenAI Chat types
  OpenAIChatMessage,
  OpenAIChatSystemMessage,
  OpenAIChatAssistantMessage,
  OpenAIChatToolMessage,
  OpenAIChatContentPart,
  // OpenAI Responses types
  OpenAIResponsesInputItem,
  OpenAIResponsesInputMessage,
  OpenAIResponsesInputContentPart
} from '../types'

import { convertChatAudio, convertResponsesAudio, isMediaTimestamp } from './audio'
import {
  anthropicBlockToOpenAIChatPart,
  anthropicImageToOpenAIChatImage,
  anthropicToolUseToOpenAIChatToolCall,
  anthropicBlockToResponsesInputPart,
  anthropicToolUseToResponsesFunctionCall,
  anthropicToolResultToResponsesFunctionCallOutput,
  extractTextFromAnthropicBlocks,
  extractToolUseBlocks,
  extractToolResultBlocks
} from './content-blocks'

// ============================================================================
// Anthropic -> OpenAI Chat Completions
// ============================================================================

export interface ConvertedOpenAIChatMessages {
  messages: OpenAIChatMessage[]
  hasImages: boolean
}

/**
 * Options for {@link convertAnthropicMessagesToOpenAIChat} and
 * {@link convertAnthropicMessagesToResponsesInput}.
 */
export interface MessagesConvertOptions {
  /**
   * When true, image content blocks are dropped from user messages and from
   * `tool_result.content` arrays before serialization. Used when the target
   * model has no vision capability, where a strict non-vision provider would
   * otherwise reject the `image_url` variant.
   *
   * `hasImages` in the result still reflects whether the *original* input
   * contained images, so callers can log/notify accurately.
   *
   * Default: false (preserve images, current behavior).
   */
  stripImages?: boolean
  audioInput?: boolean
  nativeToolOutput?: boolean
}

// Text-only tool channels may move media to a user message, never arbitrary tool instructions.
function separateToolMedia(
  blocks: AnthropicContentBlock[],
  media: OpenAIChatContentPart[],
  options?: MessagesConvertOptions
): string | AnthropicContentBlock[] {
  const remaining: AnthropicContentBlock[] = []
  let images = 0
  let hasAudio = false
  for (const [index, block] of blocks.entries()) {
    if (block.type !== 'image' && block.type !== 'audio') {
      remaining.push(block)
      continue
    }
    let part: OpenAIChatContentPart
    if (block.type === 'image') {
      if (options?.stripImages || !block.source) continue
      part = anthropicImageToOpenAIChatImage(block)
      images++
    } else {
      part = convertChatAudio(block, options?.audioInput)
      if (part.type === 'text') {
        remaining.push(part)
        continue
      }
      hasAudio = true
    }
    const label = blocks[index - 1]
    if (label?.type === 'text' && isMediaTimestamp(label.text, block.type)) {
      media.push({ type: 'text', text: label.text })
      remaining.pop()
    }
    media.push(part)
  }
  if (remaining.length) return remaining
  if (hasAudio) return 'Media attached in the following user message.'
  return images ? movedImagesNote(images) : remaining
}

/**
 * Output of a tool result whose only content was images, now in the user
 * message that follows. Left empty it would read as the tool having returned
 * nothing.
 */
function movedImagesNote(count: number): string {
  return count === 1
    ? 'Image attached in the following user message.'
    : `${count} images attached in the following user message.`
}

// Claude Code also uses inline system rows for user supplements and runtime data.
// Keep only their text at user authority; a contiguous run shares one tool-result group.
function normalizeInlineContext(messages: AnthropicMessage[]): AnthropicMessage[] {
  let normalized: AnthropicMessage[] | undefined
  for (let index = 0; index < messages.length;) {
    const message = messages[index]
    if (message?.role !== 'user' && message?.role !== 'system') {
      normalized?.push(message)
      index++
      continue
    }

    const start = index
    let hasInlineContext = false
    do {
      hasInlineContext ||= messages[index].role === 'system'
      index++
    } while (messages[index]?.role === 'user' || messages[index]?.role === 'system')

    if (!hasInlineContext) {
      if (normalized) for (let next = start; next < index; next++) normalized.push(messages[next])
      continue
    }

    normalized ??= messages.slice(0, start)
    const content: AnthropicContentBlock[] = []
    for (let next = start; next < index; next++) {
      const { role, content: blocks } = messages[next]
      if (typeof blocks === 'string' && blocks) {
        content.push({ type: 'text', text: blocks })
      } else if (Array.isArray(blocks)) {
        for (const block of blocks) {
          if (role === 'user') content.push(block)
          else if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
            content.push({ type: 'text', text: block.text })
          }
        }
      }
    }
    if (content.length > 0) normalized.push({ role: 'user', content })
  }
  return normalized ?? messages
}

/**
 * Convert Anthropic system prompt to OpenAI Chat system message
 */
export function convertAnthropicSystemToOpenAIChat(
  system: string | AnthropicSystemBlock[] | undefined
): OpenAIChatSystemMessage | null {
  if (!system) return null

  if (typeof system === 'string') {
    return { role: 'system', content: system }
  }

  if (Array.isArray(system) && system.length > 0) {
    const textBlocks = system.filter((block) => block?.type === 'text' && block.text
      && !block.text.startsWith('x-anthropic-'))
    if (textBlocks.length === 0) return null

    // If all blocks are plain text, return as content parts
    // Note: cache_control is Anthropic-specific, strip it for OpenAI format
    const contentParts = textBlocks.map((block) => ({
      type: 'text' as const,
      text: block.text
    }))

    return { role: 'system', content: contentParts }
  }

  return null
}

/**
 * Convert Anthropic messages array to OpenAI Chat messages
 */
export function convertAnthropicMessagesToOpenAIChat(
  messages: AnthropicMessage[] | undefined,
  system: string | AnthropicSystemBlock[] | undefined,
  options?: MessagesConvertOptions
): ConvertedOpenAIChatMessages {
  const result: OpenAIChatMessage[] = []
  let hasImages = false
  const stripImages = options?.stripImages === true

  // Add system message if present
  const systemMessage = convertAnthropicSystemToOpenAIChat(system)
  if (systemMessage) {
    result.push(systemMessage)
  }

  if (!messages || !Array.isArray(messages)) {
    return { messages: result, hasImages }
  }

  // Codex may put each parallel result in its own message. Defer attachments
  // until all contiguous tool responses have been emitted.
  let pendingMedia: OpenAIChatContentPart[] = []
  for (const msg of normalizeInlineContext(messages)) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) {
      continue
    }

    if (pendingMedia.length && (msg.role === 'assistant' || typeof msg.content === 'string')) {
      if (msg.role === 'user' && typeof msg.content === 'string') {
        pendingMedia.push({ type: 'text', text: msg.content })
      }
      result.push({ role: 'user', content: pendingMedia })
      pendingMedia = []
      if (msg.role === 'user') continue
    }
    // Handle string content
    if (typeof msg.content === 'string') {
      result.push({ role: msg.role, content: msg.content })
      continue
    }

    if (!Array.isArray(msg.content)) {
      continue
    }

    const blocks = msg.content as AnthropicContentBlock[]

    if (msg.role === 'user') {
      // Tool messages come first: every tool call must be answered before user
      // content. Images from tool results open the user message that follows,
      // together with the turn's own content — one user message, because some
      // strict providers reject two consecutive user messages.
      const openaiContent = pendingMedia

      const toolResults = extractToolResultBlocks(blocks)
      for (const toolResult of toolResults) {
        // Detect images in tool_result.content array before any stripping
        // so `hasImages` reflects the original input regardless of stripImages.
        let toolResultContent = toolResult.content
        if (Array.isArray(toolResultContent)) {
          hasImages ||= toolResultContent.some(b => b.type === 'image')
          if (toolResultContent.some(b => b.type === 'image' || b.type === 'audio')) {
            toolResultContent = separateToolMedia(toolResultContent, openaiContent, options)
          }
        }
        const content = typeof toolResultContent === 'string' ? toolResultContent : JSON.stringify(toolResultContent)

        const toolMessage: OpenAIChatToolMessage = {
          role: 'tool',
          content,
          tool_call_id: toolResult.tool_use_id
        }

        result.push(toolMessage)
      }

      const contentBlocks = blocks.filter(
        (b) => (b.type === 'text' && b.text) || (b.type === 'image' && b.source) || b.type === 'audio'
      )

      for (const block of contentBlocks) {
        if (block.type === 'audio') {
          openaiContent.push(convertChatAudio(block, options?.audioInput))
          continue
        }
        if (block.type === 'image') {
          hasImages = true
          // Skip image conversion for non-vision targets; the provider's
          // schema does not recognize `image_url` and would reject the request.
          if (stripImages) continue
        }
        const converted = anthropicBlockToOpenAIChatPart(block)
        if (converted) {
          openaiContent.push(converted)
        }
      }

      if (openaiContent.length > 0 && contentBlocks.length > 0) {
        result.push({ role: 'user', content: openaiContent })
        pendingMedia = []
      }
    } else if (msg.role === 'assistant') {
      // Extract text and tool_use blocks
      const text = extractTextFromAnthropicBlocks(blocks)
      const toolUseBlocks = extractToolUseBlocks(blocks)

      // Extract thinking blocks as reasoning_content.
      // Any provider that returns thinking content requires it to be echoed back
      // in subsequent requests (DeepSeek, Moonshot, GLM). Injecting it here at
      // the converter level eliminates the need for per-provider adapter logic.
      const thinkingText = blocks
        .filter((b) => b.type === 'thinking' && (b as any).thinking)
        .map((b) => (b as any).thinking as string)
        .join('\n')

      // null only beside tool_calls: providers such as GLM answer every later
      // turn with nothing after an assistant message that has neither.
      const assistantMessage: OpenAIChatAssistantMessage = {
        role: 'assistant',
        content: text || (toolUseBlocks.length > 0 ? null : '')
      }

      if (thinkingText) {
        assistantMessage.reasoning_content = thinkingText
      }

      if (toolUseBlocks.length > 0) {
        assistantMessage.tool_calls = toolUseBlocks.map(anthropicToolUseToOpenAIChatToolCall)
      }

      result.push(assistantMessage)
    }
  }

  if (pendingMedia.length) result.push({ role: 'user', content: pendingMedia })
  return { messages: result, hasImages }
}

// ============================================================================
// Anthropic -> OpenAI Responses
// ============================================================================

/**
 * Convert Anthropic system prompt to OpenAI Responses input item
 * Note: Responses API uses 'developer' role instead of 'system' for system-level instructions
 */
export function convertAnthropicSystemToResponsesInput(
  system: string | AnthropicSystemBlock[] | undefined
): OpenAIResponsesInputMessage | null {
  if (!system) return null

  let sysText: string

  if (typeof system === 'string') {
    sysText = system
  } else if (Array.isArray(system) && system.length > 0) {
    const textParts = system
      .filter((b) => b?.type === 'text' && b.text && !b.text.startsWith('x-anthropic-'))
      .map((b) => b.text)
    sysText = textParts.join('\n')
  } else {
    return null
  }

  if (!sysText) return null

  // Use 'system' role for compatibility (some providers don't support 'developer')
  return {
    type: 'message',
    role: 'system',
    content: [{ type: 'input_text', text: sysText }]
  }
}

/**
 * Convert Anthropic messages array to OpenAI Responses input items
 */
export function convertAnthropicMessagesToResponsesInput(
  messages: AnthropicMessage[] | undefined,
  system: string | AnthropicSystemBlock[] | undefined,
  options?: MessagesConvertOptions
): OpenAIResponsesInputItem[] {
  const result: OpenAIResponsesInputItem[] = []
  const stripImages = options?.stripImages === true

  // Add system message if present
  const systemMessage = convertAnthropicSystemToResponsesInput(system)
  if (systemMessage) {
    result.push(systemMessage)
  }

  if (!messages || !Array.isArray(messages)) {
    return result
  }

  for (const msg of normalizeInlineContext(messages)) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) {
      continue
    }

    // Handle string content
    if (typeof msg.content === 'string') {
      const contentType = msg.role === 'user' ? 'input_text' : 'output_text'
      result.push({
        type: 'message',
        role: msg.role,
        content: [{ type: contentType, text: msg.content }]
      } as OpenAIResponsesInputMessage)
      continue
    }

    if (!Array.isArray(msg.content)) {
      continue
    }

    const blocks = msg.content as AnthropicContentBlock[]

    if (msg.role === 'user') {
      // Text-only gateways still receive tool images in the next user message.
      const contentParts: OpenAIResponsesInputContentPart[] = []

      const toolResults = extractToolResultBlocks(blocks)
      for (const toolResult of toolResults) {
        let output = toolResult
        if (!options?.nativeToolOutput && options?.audioInput !== true && Array.isArray(toolResult.content)
          && toolResult.content.some(part => part.type === 'image' || part.type === 'audio')) {
          const media: OpenAIChatContentPart[] = []
          output = { ...toolResult, content: separateToolMedia(toolResult.content, media, options) }
          for (const part of media) {
            if (part.type === 'image_url') contentParts.push({ type: 'input_image', image_url: part.image_url.url })
            if (part.type === 'text') contentParts.push({ type: 'input_text', text: part.text })
          }
        }
        result.push(anthropicToolResultToResponsesFunctionCallOutput(output, options))
      }

      // Convert other content blocks
      for (const block of blocks) {
        if (block.type === 'tool_result') continue
        // Skip image blocks for non-vision targets, and any without a source to convert.
        if (block.type === 'image' && (stripImages || !block.source)) continue
        if (block.type === 'audio') {
          const audio = convertResponsesAudio(block, options?.audioInput)
          contentParts.push(audio.type === 'text' ? { type: 'input_text', text: audio.text } : audio)
          continue
        }
        const converted = anthropicBlockToResponsesInputPart(block, 'user')
        if (converted) {
          contentParts.push(converted)
        }
      }

      if (contentParts.length > 0) {
        result.push({
          type: 'message',
          role: 'user',
          content: contentParts
        })
      }
    } else if (msg.role === 'assistant') {
      // Convert text and thinking content
      const contentParts: OpenAIResponsesInputContentPart[] = []
      for (const block of blocks) {
        if (block.type !== 'tool_use') {
          const converted = anthropicBlockToResponsesInputPart(block, 'assistant')
          if (converted) {
            contentParts.push(converted)
          }
        }
      }

      if (contentParts.length > 0) {
        result.push({
          type: 'message',
          role: 'assistant',
          content: contentParts
        })
      }

      // Convert tool_use blocks -> function_call items
      const toolUseBlocks = extractToolUseBlocks(blocks)
      for (const toolUse of toolUseBlocks) {
        result.push(anthropicToolUseToResponsesFunctionCall(toolUse))
      }
    }
  }

  return result
}
