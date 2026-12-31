export interface WireUsage {
  prompt_tokens?: number
  input_tokens?: number
  total_tokens?: number
  completion_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  prompt_cache_hit_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
  input_tokens_details?: { cached_tokens?: number }
  completion_tokens_details?: { reasoning_tokens?: number }
  output_tokens_details?: { reasoning_tokens?: number }
}

export function isRefusal(reason: unknown): boolean {
  return reason === 'refusal' || reason === 'content_filter' || reason === 'content_filtered'
}

export function isRefusalMessage(item: unknown): boolean {
  if (!item || typeof item !== 'object' || !('type' in item) || item.type !== 'message') return false
  return 'content' in item && Array.isArray(item.content) && item.content.some(part => part?.type === 'refusal')
}

/** Decode reported counters without inventing missing components or changing reported zeroes. */
export function readWireUsage(raw: WireUsage, openai: boolean) {
  const input = openai ? raw.prompt_tokens ?? raw.input_tokens : raw.input_tokens
  const subset = raw.prompt_tokens_details?.cached_tokens ?? raw.input_tokens_details?.cached_tokens
  const cacheRead = openai ? subset ?? raw.cache_read_input_tokens ?? raw.prompt_cache_hit_tokens : raw.cache_read_input_tokens
  // Legacy Chat gateways can return Anthropic increments without a total. Never apply that convention to a native subset.
  const increments = openai && raw.total_tokens == null && subset == null && raw.prompt_cache_hit_tokens == null &&
    raw.prompt_tokens != null && raw.cache_read_input_tokens != null && raw.cache_read_input_tokens > raw.prompt_tokens
  return {
    input, output: openai ? raw.completion_tokens ?? raw.output_tokens : raw.output_tokens, total: raw.total_tokens,
    cacheRead, cacheCreation: raw.cache_creation_input_tokens, inclusive: openai && !increments,
    reasoning: raw.completion_tokens_details?.reasoning_tokens ?? raw.output_tokens_details?.reasoning_tokens,
  }
}
