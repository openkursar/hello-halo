export interface WireUsage {
  prompt_tokens?: number
  input_tokens?: number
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

/** Decode reported counters without inventing missing components or changing reported zeroes. */
export function readWireUsage(raw: WireUsage, openai: boolean) {
  const input = openai ? raw.prompt_tokens ?? raw.input_tokens : raw.input_tokens
  const cacheRead = openai ? raw.prompt_tokens_details?.cached_tokens ?? raw.input_tokens_details?.cached_tokens ??
    raw.cache_read_input_tokens ?? raw.prompt_cache_hit_tokens : raw.cache_read_input_tokens
  // Some gateways use an OpenAI envelope for Anthropic increments. An inclusive total cannot be smaller than its hits.
  const inclusive = openai && !(input !== undefined && cacheRead !== undefined && cacheRead > input)
  return { input, output: openai ? raw.completion_tokens ?? raw.output_tokens : raw.output_tokens, cacheRead,
    cacheCreation: raw.cache_creation_input_tokens, reasoning: raw.completion_tokens_details?.reasoning_tokens ?? raw.output_tokens_details?.reasoning_tokens, inclusive }
}
