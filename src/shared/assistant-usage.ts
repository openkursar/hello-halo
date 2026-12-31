import type { TokenUsage } from './types/transcript'

type SingleCallUsage = Omit<TokenUsage, 'totalCostUsd' | 'costScope' | 'contextWindow'>

interface RawUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

interface RawAssistantMessage {
  type?: string
  message?: { model?: string; usage?: RawUsage; content?: unknown }
}

// Claude Code emits these bookkeeping messages in place of a real model answer.
const SYNTHETIC_MESSAGE_TEXTS = new Set([
  '[Request interrupted by user]',
  '[Request interrupted by user for tool use]',
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.",
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
  'No response requested.'
])

export function isSyntheticAssistantMessage({ message }: RawAssistantMessage): boolean {
  if (message?.model === '<synthetic>') return true
  const first = Array.isArray(message?.content) ? message.content[0] : undefined
  return first?.type === 'text' && typeof first.text === 'string' && SYNTHETIC_MESSAGE_TEXTS.has(first.text)
}

export function extractRealAssistantUsage(msg: RawAssistantMessage): SingleCallUsage | null {
  return isSyntheticAssistantMessage(msg) || !msg.message ? null : extractStreamDeltaUsage(msg.message)
}

/** All-zero placeholders and absent usage carry no reading. */
export function extractStreamDeltaUsage(event: { usage?: RawUsage }): SingleCallUsage | null {
  const u = event.usage
  if (!u) return null
  const inputTokens = u.input_tokens || 0
  const outputTokens = u.output_tokens || 0
  const cacheReadTokens = u.cache_read_input_tokens || 0
  const cacheCreationTokens = u.cache_creation_input_tokens || 0
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreationTokens === 0) return null
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }
}

export function hasPromptAccounting(usage: SingleCallUsage): boolean {
  return usage.inputTokens + usage.cacheCreationTokens + usage.cacheReadTokens > 0
}
