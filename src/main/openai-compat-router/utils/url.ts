/**
 * URL Utilities
 *
 * URL helpers for API endpoint handling and normalization.
 */

import { trimPastedValue } from '../../../shared/pasted-value'
import { isResponsesApiModelById } from '../../../shared/constants/model-capabilities'

/**
 * Extract base URL (protocol + host) from endpoint URL
 */
export function extractBaseUrl(endpointUrl: string): string {
  const url = new URL(endpointUrl)
  return `${url.protocol}//${url.host}`
}

/**
 * Hosts that serve genuine first-party Anthropic responses (well-formed native
 * SSE). This is the Claude API endpoint used by both API-key and OAuth
 * ("Claude auth") sources.
 */
const NATIVE_ANTHROPIC_HOSTS = new Set<string>([
  'api.anthropic.com'
])

/**
 * Whether an upstream URL points at a genuine first-party Anthropic endpoint.
 *
 * Drives the streaming choice in handleAnthropicPassthrough: native hosts are
 * piped verbatim, while third-party Anthropic-compatible providers (GLM, etc.)
 * go through the re-serialization repair pipeline. The repair pipeline's
 * one-shot reasoning state machine drops interleaved `thinking` text, so it
 * must be bypassed for native streams.
 *
 * Unparseable URLs are treated as non-native (safe default: keep repair).
 */
export function isNativeAnthropicHost(url: string): boolean {
  try {
    return NATIVE_ANTHROPIC_HOSTS.has(new URL(url).host)
  } catch {
    return false
  }
}

/** OpenAI's first-party API host. */
const NATIVE_OPENAI_HOSTS = new Set<string>([
  'api.openai.com'
])

/**
 * Whether an upstream URL points at OpenAI's own API rather than a
 * proxy/gateway that happens to speak the OpenAI wire format.
 *
 * The distinction matters in two places:
 * - endpoint selection: only the native host is guaranteed to expose
 *   `/v1/responses` for the GPT-5/GPT-6 families; a gateway may implement
 *   Chat Completions only, so its configured endpoint is left alone.
 * - request shaping: the native `/responses` endpoint rejects the
 *   `stream_options` parameter that Chat Completions (and usage-reporting
 *   gateways) accept.
 *
 * Unparseable URLs are treated as non-native (safe default).
 */
export function isNativeOpenAIHost(url: string): boolean {
  try {
    return NATIVE_OPENAI_HOSTS.has(new URL(url).host)
  } catch {
    return false
  }
}

/**
 * Pick the wire endpoint for an already-normalized OpenAI-compatible URL.
 *
 * GPT-5.x / GPT-6.x (and `chat-latest`) are Responses-first on OpenAI's own
 * API. Users commonly configure only the base URL (`https://api.openai.com/v1`)
 * or the very common `.../v1/chat/completions`, so for those models on the
 * native host this rewrites the endpoint to `/v1/responses`. GPT-4.x and
 * older are intentionally not touched.
 *
 * Third-party gateways keep their configured endpoint: they may expose only
 * Chat Completions, and a same-named model there is not necessarily OpenAI's.
 * Anthropic passthrough and Kiro sources are never rewritten.
 *
 * When the endpoint is switched, `apiType` is returned as `'responses'` so an
 * explicitly stored `chat_completions` cannot override the URL suffix at
 * dispatch time.
 */
export function resolveOpenAIWireEndpoint(
  url: string,
  model: string | undefined | null,
  apiType?: string
): { url: string; apiType?: 'responses'; autoResponses?: true } {
  if (apiType === 'anthropic_passthrough' || apiType === 'kiro') return { url }
  if (!isNativeOpenAIHost(url) || !isResponsesApiModelById(model)) return { url }

  const rewritten = url
    .replace(/\/chat\/completions$/, '/responses')
    .replace(/\/chat_completions$/, '/responses')
  if (rewritten === url && /\/responses$/.test(url)) return { url, apiType: 'responses' }
  if (rewritten === url) {
    // Not an endpoint we recognise (e.g. only `/v1`): point at the Responses API.
    return { url: `${url.replace(/\/+$/, '')}/responses`, apiType: 'responses' }
  }
  return apiType === 'responses'
    ? { url: rewritten, apiType: 'responses' }
    : { url: rewritten, apiType: 'responses', autoResponses: true }
}

/**
 * Normalize API URL based on wire format
 *
 * Ensures URLs are in the correct format expected by the router:
 * - 'anthropic'              — base URL only (Claude Agent SDK appends /v1/messages natively)
 * - 'anthropic_passthrough'  — full URL with /v1/messages suffix (router POSTs as-is)
 * - 'openai'                 — full URL with /chat/completions suffix
 * - 'responses'              — full URL with /responses suffix
 *
 * For `anthropic_passthrough` the router's handleAnthropicPassthrough sends
 * the body to backendUrl verbatim, so callers must supply the complete
 * endpoint. claude.provider.ts builds it inline; this function gives the
 * generic API-key path the same composition.
 *
 * @param apiUrl - User-provided URL (may be incomplete)
 * @param provider - Wire format
 * @returns Normalized URL ready for use
 */
export function normalizeApiUrl(
  apiUrl: string,
  provider: 'anthropic' | 'anthropic_passthrough' | 'openai' | 'responses'
): string {
  const cleaned = trimPastedValue(apiUrl).replace(/\s/g, '')
  let normalized = cleaned.replace(/\/+$/, '')
  if (provider === 'responses') {
    const url = new URL(cleaned)
    // Keep complete query-routed URLs just as the inferred OpenAI path does.
    if (url.search && !url.hash && normalized.endsWith('/responses')) return normalized
    const path = url.pathname.replace(/\/+$/, '')
    const base = path.replace(/\/chat(?:\/completions)?$/, '')
    url.pathname = path.endsWith('/responses') ? path : `${base || '/v1'}/responses`
    return url.href
  }

  if (provider === 'anthropic') {
    // Anthropic: just trim trailing slashes
    return normalized
  }

  if (provider === 'anthropic_passthrough') {
    if (/\/v1\/messages$/.test(normalized)) {
      return normalized
    }
    return `${normalized}/v1/messages`
  }

  // OpenAI compatible: ensure URL ends with valid endpoint
  // Already has full endpoint? Return as-is
  if (normalized.endsWith('/chat/completions') || normalized.endsWith('/responses')) {
    return normalized
  }

  // Strip incomplete path suffix
  if (normalized.endsWith('/chat')) {
    normalized = normalized.slice(0, -5)
  }

  // Host-only URL defaults to OpenAI's /v1 API base.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+$/.test(normalized)) {
    normalized = `${normalized}/v1`
  }

  return `${normalized}/chat/completions`
}
