/**
 * Usage Normalization: wire-protocol usage -> Anthropic-shaped internal usage.
 *
 * Everything downstream of the router speaks the Anthropic shape, where the
 * context size is `input + cacheCreation + cacheRead` (see
 * `services/agent/context-usage.ts`). The two wire protocols disagree on what
 * the prompt total means:
 *
 *   OpenAI     `prompt_tokens` / `input_tokens` — INCLUDES cache hits
 *   Anthropic  `input_tokens`                   — EXCLUDES cache hits
 *
 * So assigning an OpenAI prompt total straight into `input_tokens` and then
 * adding the cache figure counts every cached token twice.
 *
 * Gateways can report the same cache hits under several names. A standard
 * count of zero is authoritative; never add the aliases together.
 */

import { readWireUsage, type WireUsage } from '../../usage'

/** Anthropic-shaped usage, the single internal currency of this router. */
export interface NormalizedUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
}

interface AnthropicUsageLike {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export function createEmptyUsage(): NormalizedUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Normalize an OpenAI usage object (Chat Completions or Responses — the two
 * differ only in field spelling, which this resolves).
 *
 * Returns null when the upstream reported no usage at all, so callers keep the
 * last real value instead of overwriting it with zeros.
 */
export function normalizeOpenAIUsage(usage: WireUsage | undefined | null): NormalizedUsage | null {
  if (!usage) return null

  const raw = readWireUsage(usage, true)
  const promptTotal = toCount(raw.input)
  const cacheRead = toCount(raw.cacheRead)

  return {
    // Preserve the engine's context budget for gateways sending Anthropic increments in an OpenAI envelope.
    inputTokens: cacheRead <= promptTotal ? promptTotal - cacheRead : promptTotal,
    outputTokens: toCount(raw.output),
    cacheReadTokens: cacheRead,
    // OpenAI has no cache-creation counterpart, so this only ever arrives via
    // the Anthropic-named field and is passed through untouched.
    cacheCreationTokens: toCount(usage.cache_creation_input_tokens)
  }
}

/**
 * Normalize a native Anthropic usage object. Already the internal shape — the
 * prompt total is an increment, so no cache subtraction applies.
 */
export function normalizeAnthropicUsage(usage: AnthropicUsageLike | undefined | null): NormalizedUsage | null {
  if (!usage) return null

  return {
    inputTokens: toCount(usage.input_tokens),
    outputTokens: toCount(usage.output_tokens),
    cacheReadTokens: toCount(usage.cache_read_input_tokens),
    cacheCreationTokens: toCount(usage.cache_creation_input_tokens)
  }
}
