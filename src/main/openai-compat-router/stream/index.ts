/**
 * Stream Handlers
 *
 * Converts OpenAI streaming responses to Anthropic SSE format
 */

// SSE framing for native relays and converted responses
export { NativeSSEDecoder } from './native-sse'
export { SSEWriter, type SSEWriterOptions } from './sse-writer'

// Base handler
export {
  BaseStreamHandler,
  createInitialState,
  OPENAI_CHAT_STOP_REASON_MAP,
  OPENAI_RESPONSES_STOP_REASON_MAP,
  type StreamState,
  type StreamHandlerOptions
} from './base-stream-handler'

// OpenAI Chat Completions stream handler
export {
  OpenAIChatStreamHandler,
  streamOpenAIChatToAnthropic
} from './openai-chat-stream'

// OpenAI Responses API stream handler
export {
  OpenAIResponsesStreamHandler,
  streamOpenAIResponsesToAnthropic
} from './openai-responses-stream'

// Anthropic passthrough stream handlers:
// - streamAnthropicPassthrough: re-serializes through the repair pipeline (third-party providers)
// - pipeAnthropicPassthrough: raw byte-for-byte forwarding (genuine first-party Anthropic)
export {
  AnthropicStreamHandler,
  streamAnthropicPassthrough,
  pipeAnthropicPassthrough
} from './anthropic-stream'

// A stream handler's output folded into one message, for non-streaming clients
export { collectAnthropicMessage, type CollectedMessage } from './message-collector'

// ============================================================================
// Backward Compatibility Aliases
// ============================================================================

import { streamOpenAIChatToAnthropic } from './openai-chat-stream'
import { streamOpenAIResponsesToAnthropic } from './openai-responses-stream'

/**
 * @deprecated Use streamOpenAIChatToAnthropic instead
 */
export const streamOpenAIToAnthropic = streamOpenAIChatToAnthropic
