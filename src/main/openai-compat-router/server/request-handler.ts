/**
 * Request Handler
 *
 * Core logic for handling API requests through the router.
 *
 * Supports two modes:
 *   1. OpenAI conversion: Anthropic -> OpenAI -> Backend -> OpenAI -> Anthropic
 *   2. Anthropic passthrough: Anthropic -> Backend -> Anthropic (zero conversion)
 *
 * Interceptors run BEFORE any format conversion, on the native Anthropic request.
 * URL is the single source of truth for OpenAI mode - no inference, no override.
 */

import type { Response as ExpressResponse } from 'express'
import type { AnthropicMessageResponse, AnthropicRequest, BackendConfig } from '../types'
import {
  convertAnthropicToOpenAIChat,
  convertAnthropicToOpenAIResponses,
  convertOpenAIChatToAnthropic,
  convertOpenAIResponsesToAnthropic
} from '../converters'
import {
  streamOpenAIChatToAnthropic,
  streamOpenAIResponsesToAnthropic,
  streamAnthropicPassthrough,
  pipeAnthropicPassthrough,
  collectAnthropicMessage
} from '../stream'
import { isNativeAnthropicHost, isNativeOpenAIHost, normalizeAnthropicReasoning, normalizeClaudeCodeAttribution, normalizeSystemPrompt, resolveClaudeCodeUserAgent, safeJsonParse, pickSessionAffinityHeaders, pickSessionId, inlineToolSchemaRefs } from '../utils'
import { proxyFetch, type ProxyFetchOptions, type StreamDiagnostics } from '../../services/proxy-fetch'
import { hasMediaInput } from '../converters/audio'
import { ToolInputError } from '../converters/tool-input'
import { geminiTools, interruptedToolMessage } from '../adapters/gemini-tools'
import { getApiTypeFromUrl, isValidEndpointUrl, getEndpointUrlError, shouldForceStream } from './api-type'
import { runInterceptors } from '../interceptors'
import { applyProviderAdapter, type AdapterContext } from './provider-adapters'
import { handleKiroRequest } from '../adapters/kiro.adapter'
import { countTokens } from '../utils/token-counter'
import { deferInputTokensEstimate, fillResponseUsageFallback } from '../utils/usage-estimator'
import { applyRetryPolicy, getUpstreamError, isFailedResponse, privateTransportError, sendError, sendUpstreamError, statusForErrorType } from './error-response'
import { logChallenge, logHost } from '../../../shared/log-fields'

export interface RequestHandlerOptions {
  debug?: boolean
  timeoutMs?: number
  /** A group's connect/header deadline, separate from a provider's full-response timeout. */
  headersTimeoutMs?: number
  /** A repaired stream can still be collecting usage after the account has answered with a refusal. */
  onRefusal?: () => void
  awaitingContent?: () => boolean
  /** Anthropic SDK headers from the incoming request (anthropic-version, anthropic-beta, etc.) */
  sdkHeaders?: Record<string, string>
  /** Raw query string from the incoming request URL (e.g., "beta=true") */
  queryString?: string
  /** Raw request body buffer captured before JSON parsing */
  rawBody?: Buffer
  /** Whether interceptors modified the request (set internally) */
  requestModified?: boolean
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000 // 10 minutes

function logUpstreamFailure(context: string, response: Response, started: number, url: string, reason: string): void {
  console.error(`[RequestHandler] upstream_error_detail ${context} status=${response.status} duration_ms=${Date.now() - started} auth_challenge=${logChallenge(response.headers.get('www-authenticate'))} host=${logHost(url)} reason=${reason}`)
}

// ============================================================================
// Upstream Fetch
// ============================================================================

/**
 * Link a caller-provided abort signal into a fetch controller.
 *
 * fetch ties its signal to the response body as well, so an abort fired after
 * headers arrive still cancels body streaming — that is exactly what lets a
 * client disconnect release the upstream SSE. The listener intentionally stays
 * registered after fetch resolves; both objects are per-request, so nothing
 * leaks across requests.
 */
function linkAbortSignal(controller: AbortController, signal?: AbortSignal): void {
  if (!signal) return
  if (signal.aborted) {
    controller.abort()
    return
  }
  signal.addEventListener('abort', () => controller.abort(), { once: true })
}

function getHeaderValue(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  return Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name)?.[1]
}

/**
 * Make upstream request with OpenAI-style Authorization header
 */
async function fetchUpstream(
  targetUrl: string,
  apiKey: string,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
  customHeaders?: Record<string, string>,
  options?: ProxyFetchOptions
): Promise<globalThis.Response> {
  const controller = new AbortController()
  // The timeout guards connect + response headers only (cleared when fetch
  // resolves). Body streaming has no time limit — long reasoning turns are
  // legitimate — and is bounded by the caller's signal instead.
  const timeout = setTimeout(() => {
    console.log('[RequestHandler] Request timeout, aborting...')
    controller.abort()
  }, timeoutMs)
  linkAbortSignal(controller, signal)

  try {
    // Build headers: start with custom headers, then add defaults
    // Custom headers can override Authorization if needed (e.g., OAuth providers)
    const headers: Record<string, string> = {
      ...(customHeaders || {}),
    }
    // Remove any case variant of content-type to avoid duplicate values
    // (e.g., user may have set 'content-type' lowercase; fetch merges same headers
    // case-insensitively into "application/json, application/json")
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-type') {
        delete headers[key]
      }
    }
    headers['Content-Type'] = 'application/json'
    // Only add Authorization if not provided in custom headers, under any case:
    // fetch would send both spellings as one comma-joined value.
    if (!Object.keys(headers).some(key => key.toLowerCase() === 'authorization')) {
      headers['Authorization'] = `Bearer ${apiKey}`
    }

    return await proxyFetch(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    }, options)
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Make upstream request with Anthropic-style x-api-key header.
 *
 * Header merge order (later wins):
 *   1. SDK headers (content-type, anthropic-version, anthropic-beta, etc. from the SDK's request)
 *   2. User custom headers (from provider config)
 *   3. x-api-key (replaced with real key — sdkHeaders carries the encoded config key)
 *
 * @param bodyOrBuffer - Pre-serialized Buffer (raw body) or object to JSON.stringify
 */
async function fetchAnthropicUpstream(
  targetUrl: string,
  apiKey: string,
  bodyOrBuffer: Buffer | unknown,
  timeoutMs: number,
  sdkHeaders?: Record<string, string>,
  customHeaders?: Record<string, string>,
  signal?: AbortSignal,
  options?: ProxyFetchOptions
): Promise<globalThis.Response> {
  const controller = new AbortController()
  const timeout = setTimeout(() => {
    console.log('[RequestHandler] Anthropic passthrough timeout, aborting...')
    controller.abort()
  }, timeoutMs)
  linkAbortSignal(controller, signal)

  try {
    const hasAuthHeader = Object.keys(customHeaders || {}).some(
      k => k.toLowerCase() === 'authorization'
    )

    // Merge anthropic-beta from the SDK layer and the provider instead of
    // overwriting. The SDK sets betas for the features it uses (context-
    // management, etc.) and the provider adds its own (oauth, interleaved-
    // thinking). Both must be present — overwriting drops one side's betas,
    // causing API rejections.
    const sdkBeta = getHeaderValue(sdkHeaders, 'anthropic-beta')
    const customBeta = getHeaderValue(customHeaders, 'anthropic-beta')
    let mergedBeta: string | undefined
    if (sdkBeta && customBeta) {
      const seen = new Set<string>()
      const all = [...sdkBeta.split(','), ...customBeta.split(',')]
        .map(s => s.trim()).filter(Boolean)
        .filter(s => seen.has(s) ? false : (seen.add(s), true))
      // Web Headers API serializes array-valued headers as ', '-joined.
      mergedBeta = all.join(', ')
    } else {
      mergedBeta = customBeta || sdkBeta
    }

    const headers: Record<string, string> = {
      ...(sdkHeaders || {}),
      ...(customHeaders || {}),
      // Override with merged beta (covers both SDK and provider betas)
      ...(mergedBeta && { 'anthropic-beta': mergedBeta }),
      // Skip x-api-key when the provider already injected an Authorization header
      // (e.g. GitHub Copilot uses Bearer token instead of x-api-key), and when
      // there is no key at all — a delegated caller's own Authorization header
      // is already in sdkHeaders, and an empty x-api-key alongside it is a
      // malformed request upstream may reject.
      ...(!hasAuthHeader && apiKey && { 'x-api-key': apiKey }),
    }

    // Provider headers explicitly override SDK headers. Remove every casing variant
    // before restoring one canonical key, otherwise undici joins duplicate values.
    const contentTypeValue = getHeaderValue(customHeaders, 'content-type')
      ?? getHeaderValue(sdkHeaders, 'content-type')
    const userAgentValue = getHeaderValue(customHeaders, 'user-agent')
      ?? getHeaderValue(sdkHeaders, 'user-agent')
    for (const key of Object.keys(headers)) {
      const normalizedKey = key.toLowerCase()
      if (normalizedKey === 'content-type' || normalizedKey === 'user-agent') {
        delete headers[key]
      }
    }
    headers['content-type'] = contentTypeValue || 'application/json'
    // Some Anthropic models gate access on the reported Claude Code version; its
    // in-prompt counterpart is handled by normalizeClaudeCodeAttribution.
    headers['user-agent'] = resolveClaudeCodeUserAgent(userAgentValue)

    return await proxyFetch(targetUrl, {
      method: 'POST',
      headers,
      body: (Buffer.isBuffer(bodyOrBuffer) ? bodyOrBuffer : JSON.stringify(bodyOrBuffer)) as BodyInit,
      signal: controller.signal
    }, options)
  } finally {
    clearTimeout(timeout)
  }
}

// ============================================================================
// Anthropic Passthrough Handler
// ============================================================================

/**
 * Headers that must NOT be forwarded from upstream response to client.
 * These are hop-by-hop or transport-level headers managed by Node/Express.
 */
const RESPONSE_HOP_BY_HOP = new Set([
  'connection',
  'transfer-encoding',
  'content-length',
  'content-encoding',
  'keep-alive',
])

/**
 * Forward all upstream response headers to the client, skipping hop-by-hop headers.
 * This ensures the proxy is fully transparent at the HTTP header level.
 */
function forwardResponseHeaders(upstreamResp: globalThis.Response, res: ExpressResponse): void {
  upstreamResp.headers.forEach((value, key) => {
    if (!RESPONSE_HOP_BY_HOP.has(key.toLowerCase())) {
      res.setHeader(key, value)
    }
  })
}

/**
 * Fill absent/zero usage on a non-streaming passthrough body.
 *
 * Passthrough bodies are the upstream's own JSON, so nothing guarantees the
 * `usage` object our converters always build. Consumers read
 * `usage.input_tokens` unconditionally — the Claude Code SDK aborts the turn
 * when it is missing, observed on third-party Anthropic-compatible gateways.
 * The streaming branch already applies this fallback via BaseStreamHandler.
 *
 * Bodies that are not a parseable message response, and well-formed ones, are
 * returned untouched so the passthrough stays byte-exact.
 */
function repairPassthroughUsage(body: string, request: AnthropicRequest, parsed: AnthropicMessageResponse | null): string {
  if (!parsed || parsed.type !== 'message' || !Array.isArray(parsed.content)) return body

  const usage = parsed.usage
  if (usage && usage.input_tokens && usage.output_tokens) return body

  fillResponseUsageFallback(parsed, request)
  return JSON.stringify(parsed)
}

// An HTTP 200 envelope or SSE error has no failure status. Use 422 for
// unknown types during quota detection, then report unclassified failures as 502.
function classifyPrivateAnthropicFailure(text: string) {
  const parsed = safeJsonParse<{ error?: { type?: string } }>(text)
  const status = statusForErrorType(parsed?.error?.type)
  const failure = getUpstreamError(typeof status === 'number' ? status : 422, text, '', { privateInput: true })
  const fallback = failure.type === 'context_length_exceeded' ? 400 : 502
  return { ...failure, status: failure.quotaExhausted ? 429 : typeof status === 'number' ? status : fallback }
}

/**
 * Handle Anthropic passthrough request — zero format conversion.
 *
 * Proxies the Anthropic request directly to the upstream Anthropic API.
 *
 * Streaming responses take one of two paths, decided by the upstream host:
 *  - Genuine first-party Anthropic (api.anthropic.com — covers both API key and
 *    OAuth "Claude auth"): the upstream SSE is piped to the client byte-for-byte.
 *    Its events are already well-formed, and re-serializing would drop interleaved
 *    `thinking` text (see isNativeAnthropicHost).
 *  - Third-party Anthropic-compatible providers (e.g. GLM): the stream is
 *    re-serialized through BaseStreamHandler to apply repairs (empty text block,
 *    malformed tool JSON, etc.).
 *
 * Response headers and status codes are forwarded transparently from upstream,
 * except an error's retry headers, which are the router's (see error-response).
 */
async function handleAnthropicPassthrough(
  anthropicRequest: AnthropicRequest,
  config: BackendConfig,
  res: ExpressResponse,
  options: RequestHandlerOptions
): Promise<void> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, sdkHeaders, queryString, rawBody, requestModified } = options
  const privateInput = anthropicRequest.messages.some(({ content }) => Array.isArray(content) && content.some(block =>
    block.type === 'image' || (block.type === 'tool_result' && Array.isArray(block.content) && block.content.some(part => part.type === 'image'))
  ))
  const debug = !privateInput && options.debug === true
  const privateFailure = privateInput ? classifyPrivateAnthropicFailure : undefined
  const { url: backendUrl, key: apiKey, model, headers: customHeaders } = config

  // Append SDK query string to upstream URL (e.g., ?beta=true)
  // Deduplicate: skip SDK params already present in backendUrl
  let targetUrl = backendUrl
  if (queryString) {
    try {
      const backendUrlObj = new URL(backendUrl)
      const sdkParams = new URLSearchParams(queryString)
      // Remove params that already exist in the backend URL
      for (const [key] of backendUrlObj.searchParams) {
        sdkParams.delete(key)
      }
      const remaining = sdkParams.toString()
      if (remaining) {
        const separator = backendUrl.includes('?') ? '&' : '?'
        targetUrl = `${backendUrl}${separator}${remaining}`
      }
    } catch {
      // Fallback: append as-is if URL parsing fails
      const separator = backendUrl.includes('?') ? '&' : '?'
      targetUrl = `${backendUrl}${separator}${queryString}`
    }
  }

  // Override model if specified in config.
  //
  // [1m] is a Claude-specific client-side marker (used by the embedded SDK
  // for 1M-context window detection, see has1mContext / getContextWindowForModel)
  // that must be stripped before reaching /v1/messages — the Anthropic API
  // only accepts canonical model ids. The strip is a no-op for any backend
  // whose model ids never carry this suffix.
  //
  // This mutates the parsed object, so rawBody can't be used when the
  // override (or strip) actually changes the body.
  const wireModel = model ? model.replace(/\[1m\]$/i, '') : undefined
  const modelOverridden = !!(wireModel && wireModel !== anthropicRequest.model)
  if (wireModel) {
    anthropicRequest.model = wireModel
  }

  // Runs on the wire model: thinking controls depend on the model that answers.
  const { request: upstreamRequest, modified: reasoningNormalized } =
    normalizeAnthropicReasoning(anthropicRequest, config)

  const toolCount = anthropicRequest.tools?.length ?? 0
  const pipeMode = isNativeAnthropicHost(backendUrl) ? 'raw' : 'repair'

  // Use raw body buffer when nothing above modified the request.
  // This avoids a JSON.stringify round-trip — the upstream receives byte-identical body from SDK.
  const canUseRawBody = rawBody && !requestModified && !modelOverridden && !reasoningNormalized
  const fetchBody: Buffer | unknown = canUseRawBody ? rawBody : upstreamRequest

  if (debug) {
    console.log(`[RequestHandler] Raw body forwarding: ${canUseRawBody ? 'yes' : 'no (modified)'}`)
  }

  // Abort upstream work (including body streaming) when the client goes away.
  // `close` also fires after normal completion; aborting a fully-consumed
  // response is a no-op, so no distinction is needed.
  const clientAbort = new AbortController()
  res.on('close', () => clientAbort.abort())

  const anthUpstreamStartTs = Date.now()
  try {
    let diagnostics: StreamDiagnostics | undefined
    const upstreamResp = await fetchAnthropicUpstream(
      targetUrl, apiKey, fetchBody, Math.min(timeoutMs, options.headersTimeoutMs ?? timeoutMs), sdkHeaders, customHeaders, clientAbort.signal,
      {
        guarded: config.proxyGuard === true,
        privateDiagnostics: privateInput || undefined,
        onStreamDiagnostics: anthropicRequest.stream && pipeMode === 'repair' ? info => { diagnostics = info } : undefined,
      }
    )
    console.log(`[RequestHandler] upstream_ok wire=anthropic status=${upstreamResp.status} duration_ms=${Date.now() - anthUpstreamStartTs} stream=${anthropicRequest.stream ?? false} tools=${toolCount} host=${logHost(targetUrl)}`)

    if (!upstreamResp.ok) {
      const errorText = await upstreamResp.text().catch(() => '')
      const failure = getUpstreamError(upstreamResp.status, errorText, apiKey, { passthrough: true, privateInput })
      logUpstreamFailure('wire=anthropic', upstreamResp, anthUpstreamStartTs, targetUrl, failure.message)
      if (failure.body === undefined) return sendUpstreamError(res, failure, upstreamResp, upstreamResp.status)

      res.status(upstreamResp.status)
      forwardResponseHeaders(upstreamResp, res)
      applyRetryPolicy(res, upstreamResp.status, failure.quotaExhausted)
      res.end(failure.body)
      return
    }

    // Streaming response.
    const jsonReply = privateInput && upstreamResp.headers.get('content-type')?.includes('application/json')
    if (anthropicRequest.stream && upstreamResp.body && !jsonReply) {
      forwardResponseHeaders(upstreamResp, res)
      res.setHeader('Content-Type', 'text/event-stream')
      res.setHeader('Cache-Control', 'no-cache')
      res.setHeader('Connection', 'keep-alive')

      if (pipeMode === 'raw') {
        // Genuine first-party Anthropic: forward SSE verbatim. The repair
        // pipeline (below) would drop interleaved thinking text, so it must be
        // bypassed for well-formed native streams.
        await pipeAnthropicPassthrough(upstreamResp.body, res, privateFailure)
      } else {
        // Third-party Anthropic-compatible providers: re-serialize through the
        // BaseStreamHandler repair pipeline (empty text block, tool JSON, etc.).
        // The deferred estimate backs the usage fallback for providers that
        // omit usage; it computes in the background while the model generates.
        await streamAnthropicPassthrough(
          upstreamResp.body,
          res,
          anthropicRequest.model,
          debug,
          deferInputTokensEstimate(anthropicRequest),
          options.onRefusal,
          privateFailure,
          diagnostics,
          { credentials: { apiKey, headers: customHeaders, sdkHeaders }, awaitingContent: options.awaitingContent }
        )
      }
      console.log(`[RequestHandler] stream_end wire=anthropic pipe=${pipeMode} status=${upstreamResp.status} duration_ms=${Date.now() - anthUpstreamStartTs} client_aborted=${clientAbort.signal.aborted} host=${logHost(targetUrl)}`)
      return
    }

    // Non-streaming: forward the JSON response, repairing absent usage only
    // (see repairPassthroughUsage)
    const body = await upstreamResp.text()
    if (debug) {
      console.log(`[RequestHandler] Anthropic response:\n${body.slice(0, 2000)}`)
    }
    const parsed = safeJsonParse<AnthropicMessageResponse>(body)
    if (privateFailure && (isFailedResponse(parsed) || parsed?.type !== 'message' || !Array.isArray(parsed.content))) {
      const failure = privateFailure(body)
      logUpstreamFailure('wire=anthropic', upstreamResp, anthUpstreamStartTs, targetUrl, failure.message)
      return sendUpstreamError(res, failure, upstreamResp, failure.status)
    }
    forwardResponseHeaders(upstreamResp, res)
    res.end(repairPassthroughUsage(body, anthropicRequest, parsed))
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      if (clientAbort.signal.aborted) {
        console.log(`[RequestHandler] client_disconnected wire=anthropic duration_ms=${Date.now() - anthUpstreamStartTs} host=${logHost(targetUrl)} — upstream aborted`)
        return
      }
      console.error('[RequestHandler] Anthropic passthrough AbortError (timeout)')
      return sendError(res, 'timeout_error', 'Request timed out')
    }
    const detail = error?.message || 'Internal error'
    return sendError(res, 'api_error', privateInput ? privateTransportError(detail) : detail, undefined, { apiKey })
  }
}
// ============================================================================
// OpenAI Conversion Handler
// ============================================================================

/**
 * Handle OpenAI-compatible request — full format conversion pipeline.
 *
 * Converts Anthropic -> OpenAI, proxies to backend, converts OpenAI -> Anthropic.
 */
async function handleOpenAIConversion(
  anthropicRequest: AnthropicRequest,
  config: BackendConfig,
  res: ExpressResponse,
  options: RequestHandlerOptions
): Promise<void> {
  const { sdkHeaders } = options
  let privateInput = false
  const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, options.headersTimeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const { url: backendUrl, key: apiKey, model, headers: customHeaders, apiType: configApiType, adapterId } = config

  // Validate URL has valid endpoint suffix
  if (!isValidEndpointUrl(backendUrl)) {
    return sendError(res, 'invalid_request_error', getEndpointUrlError(backendUrl), undefined, { apiKey })
  }

  // Get API type from URL suffix, or use config override (guaranteed non-null after validation)
  const apiType = configApiType === 'anthropic_passthrough' ? 'chat_completions' : (configApiType || getApiTypeFromUrl(backendUrl)!)

  // Override model if specified in config
  if (model) {
    anthropicRequest.model = model
  }

  // Requests are deliberately NOT serialized per backend: a single slow stream
  // (e.g. a multi-minute reasoning turn) must never block other sessions.
  // Upstream rate limiting is the SDK's concern — it already retries 429 with
  // backoff.
  //
  // Abort upstream work (including body streaming) when the client goes away.
  // `close` also fires after normal completion; aborting a fully-consumed
  // response is a no-op, so no distinction is needed.
  const clientAbort = new AbortController()
  res.on('close', () => clientAbort.abort())

  const oaiUpstreamStartTs = Date.now()
  try {
    // Determine stream mode
    const forceEnvStream = shouldForceStream()
    const preferStreamByWire = apiType === 'responses' && anthropicRequest.stream === undefined
    let wantStream = forceEnvStream || config.forceStream || preferStreamByWire || anthropicRequest.stream

    // Convert request
    const requestToSend = { ...anthropicRequest, stream: wantStream }
    const convertOptions = {
      visionOverride: config.visionOverride,
      audioInput: config.audioInput,
      reasoningEffort: config.reasoningEffort,
      pickedReasoningEffort: config.pickedReasoningEffort,
      autoResponses: config.autoResponses,
      omitStreamOptions: isNativeOpenAIHost(backendUrl)
    }
    const openaiRequest = apiType === 'responses'
      ? convertAnthropicToOpenAIResponses(requestToSend, convertOptions).request
      : convertAnthropicToOpenAIChat(requestToSend, convertOptions).request

    const toolCount = (openaiRequest as any).tools?.length ?? 0
    if (options.debug && toolCount > 0) {
      // Tool schemas are resent every turn and usually dominate input tokens;
      // the stringify is the reason this stays behind the debug flag.
      console.log(`[RequestHandler] tools_payload_chars=${JSON.stringify((openaiRequest as any).tools).length}`)
    }
    const requestHeaders: Record<string, string> = {
      ...(customHeaders || {}),
      ...pickSessionAffinityHeaders(sdkHeaders),
    }

    // Apply provider-specific transformations (e.g., Groq temperature fix, OpenRouter headers)
    const adapterContext: AdapterContext = {
      originalRequest: requestToSend, sessionId: pickSessionId(sdkHeaders),
      codexModelCapabilities: config.codexModelCapabilities
    }
    const adapter = applyProviderAdapter(
      backendUrl,
      openaiRequest as unknown as Record<string, unknown>,
      requestHeaders,
      adapterId,
      adapterContext
    )
    if (apiType === 'chat_completions' && openaiRequest.stream === true) wantStream = true
    const tools = apiType === 'chat_completions' ? geminiTools(config, requestToSend, adapterContext.sessionId) : undefined
    if (tools && !tools.restore(openaiRequest)) return sendError(res, 'invalid_request_error', interruptedToolMessage)
    let diagnostics: StreamDiagnostics | undefined
    const send = (body: typeof openaiRequest) => {
      diagnostics = undefined
      privateInput = tools?.sensitive === true || hasMediaInput(body)
      return fetchUpstream(backendUrl, apiKey, body, timeoutMs, clientAbort.signal, requestHeaders, {
        guarded: config.proxyGuard === true,
        privateDiagnostics: privateInput || undefined,
        onStreamDiagnostics: wantStream ? info => { diagnostics = info } : undefined,
      })
    }
    const upstreamFailure = (status: number, text: string) => getUpstreamError(status, text, apiKey, { privateInput })
    let upstreamResp = await send(openaiRequest)
    console.log(`[RequestHandler] upstream_ok wire=openai api_type=${apiType} status=${upstreamResp.status} duration_ms=${Date.now() - oaiUpstreamStartTs} model=${anthropicRequest.model} stream=${wantStream ?? false} tools=${toolCount} adapter=${adapter?.name ?? adapterId ?? 'none'} host=${logHost(backendUrl)}`)

    // Handle errors - use upstream error type if available, else map from status
    if (!upstreamResp.ok) {
      const errorText = await upstreamResp.text().catch(() => '')
      const failure = upstreamFailure(upstreamResp.status, errorText)
      logUpstreamFailure(`wire=openai api_type=${apiType}`, upstreamResp, oaiUpstreamStartTs, backendUrl, failure.message)

      // Echoed inputs can contain schema or stream hints unrelated to the rejection.
      if (privateInput && (failure.quotaExhausted || failure.type === 'context_length_exceeded'
        || (upstreamResp.status !== 400 && upstreamResp.status !== 422))) {
        return sendUpstreamError(res, failure, upstreamResp)
      }

      // Check if upstream requires stream=true, retry if needed
      const errorLower = errorText?.toLowerCase() || ''
      const requiresStream = errorLower.includes('stream must be set to true') ||
                             (errorLower.includes('non-stream') && errorLower.includes('not supported'))
      // Tool schemas go out with `$ref` intact. Upstreams known to reject it
      // are handled by their provider adapter; this catches a strict backend
      // reached through a gateway URL no adapter matches.
      const rejectsSchemaRefs = errorLower.includes('$ref') || errorLower.includes('$defs')

      if (rejectsSchemaRefs) {
        const rewritten = inlineToolSchemaRefs(openaiRequest as unknown as Record<string, unknown>)
        if (rewritten > 0) {
          console.warn(`[RequestHandler] Upstream rejected $ref, retrying with ${rewritten} tool schema(s) inlined — consider a provider adapter for ${logHost(backendUrl)}`)

          const oaiRetryStartTs = Date.now()
          upstreamResp = await send(openaiRequest)
          console.log(`[RequestHandler] upstream_ok wire=openai api_type=${apiType} retry=inline_schema_refs status=${upstreamResp.status} duration_ms=${Date.now() - oaiRetryStartTs} host=${logHost(backendUrl)}`)

          if (!upstreamResp.ok) {
            const retryErrorText = await upstreamResp.text().catch(() => '')
            const retryFailure = upstreamFailure(upstreamResp.status, retryErrorText)
            logUpstreamFailure(`wire=openai api_type=${apiType} retry=inline_schema_refs`, upstreamResp, oaiRetryStartTs, backendUrl, retryFailure.message)
            return sendUpstreamError(res, retryFailure, upstreamResp)
          }
        } else {
          return sendUpstreamError(res, failure, upstreamResp)
        }
      } else if (requiresStream && !wantStream) {
        console.warn('[RequestHandler] Upstream requires stream=true, retrying...')

        // Retry with stream enabled
        wantStream = true
        const retryRequest = apiType === 'responses'
          ? convertAnthropicToOpenAIResponses({ ...anthropicRequest, stream: true }, convertOptions).request
          : convertAnthropicToOpenAIChat({ ...anthropicRequest, stream: true }, convertOptions).request

        // Re-apply provider adapter to retry request (reuse same headers and context)
        applyProviderAdapter(backendUrl, retryRequest as unknown as Record<string, unknown>, requestHeaders, adapterId, adapterContext)

        const oaiRetryStartTs = Date.now()
        if (tools && !tools.restore(retryRequest)) return sendError(res, 'invalid_request_error', interruptedToolMessage)
        upstreamResp = await send(retryRequest)
        console.log(`[RequestHandler] upstream_ok wire=openai api_type=${apiType} retry=true status=${upstreamResp.status} duration_ms=${Date.now() - oaiRetryStartTs} host=${logHost(backendUrl)}`)

        if (!upstreamResp.ok) {
          const retryErrorText = await upstreamResp.text().catch(() => '')
          const retryFailure = upstreamFailure(upstreamResp.status, retryErrorText)
          logUpstreamFailure(`wire=openai api_type=${apiType} retry=true`, upstreamResp, oaiRetryStartTs, backendUrl, retryFailure.message)
          return sendUpstreamError(res, retryFailure, upstreamResp)
        }
      } else {
        return sendUpstreamError(res, failure, upstreamResp)
      }
    }

    const credentials = { apiKey, headers: requestHeaders }
    if (wantStream) {
      const debug = !privateInput && options.debug === true
      const context = { credentials, awaitingContent: options.awaitingContent, collecting: anthropicRequest.stream !== true }
      // Background input-token estimate backing the usage fallback for
      // providers that omit usage from the stream; computes while the
      // model generates, so stream finish never waits on it.
      const estimateInputTokens = deferInputTokensEstimate(anthropicRequest)
      const upstreamBody = upstreamResp.body
      const streamToAnthropic = (sink: ExpressResponse) => apiType === 'responses'
        ? streamOpenAIResponsesToAnthropic(upstreamBody, sink, anthropicRequest.model, debug, estimateInputTokens, privateInput, diagnostics, context)
        : streamOpenAIChatToAnthropic(upstreamBody, sink, anthropicRequest.model, debug, estimateInputTokens, privateInput, tools?.capture, diagnostics, context)

      // The upstream may stream for a client that did not ask to (a source
      // that forces streaming, a Responses upstream given no stream flag, a
      // retry the upstream demanded); that client expects one JSON message.
      // Claude Code sends such a request as its fallback after a failed
      // stream and reads `usage` straight off the reply.
      if (context.collecting) {
        const collected = await collectAnthropicMessage(streamToAnthropic)
        if (clientAbort.signal.aborted) {
          console.log(`[RequestHandler] client_disconnected wire=openai api_type=${apiType} duration_ms=${Date.now() - oaiUpstreamStartTs} host=${logHost(backendUrl)} — collected stream dropped`)
          return
        }
        const outcome = 'error' in collected
          ? 'error=true'
          : `stop=${collected.message.stop_reason} blocks=${collected.message.content.length}`
        console.log(`[RequestHandler] stream_collected wire=openai api_type=${apiType} status=${upstreamResp.status} duration_ms=${Date.now() - oaiUpstreamStartTs} ${outcome} host=${logHost(backendUrl)}`)
        if ('error' in collected) {
          return sendError(res, collected.error.type, collected.error.message, undefined, { apiKey })
        }
        res.json(collected.message)
        return
      }

      res.setHeader('Content-Type', 'text/event-stream')
      res.setHeader('Cache-Control', 'no-cache')
      res.setHeader('Connection', 'keep-alive')
      await streamToAnthropic(res)
      console.log(`[RequestHandler] stream_end wire=openai api_type=${apiType} status=${upstreamResp.status} duration_ms=${Date.now() - oaiUpstreamStartTs} client_aborted=${clientAbort.signal.aborted} host=${logHost(backendUrl)}`)
      return
    }

    // Handle non-streaming response
    const openaiResponse = await upstreamResp.json()
    if (privateInput && isFailedResponse(openaiResponse)) {
      return sendError(res, 'api_error', 'The model response failed. Please retry.')
    }
    const anthropicResponse = apiType === 'responses'
      ? convertOpenAIResponsesToAnthropic(openaiResponse, credentials)
      : convertOpenAIChatToAnthropic(openaiResponse, anthropicRequest.model, credentials)
    tools?.captureResponse(openaiResponse, anthropicResponse.content)

    fillResponseUsageFallback(anthropicResponse, anthropicRequest)
    res.json(anthropicResponse)
  } catch (error: any) {
    if (error instanceof ToolInputError) return sendError(res, 'api_error', error.message)
    // Handle abort/timeout
    if (error?.name === 'AbortError') {
      if (clientAbort.signal.aborted) {
        console.log(`[RequestHandler] client_disconnected wire=openai api_type=${apiType} duration_ms=${Date.now() - oaiUpstreamStartTs} host=${logHost(backendUrl)} — upstream aborted`)
        return
      }
      console.error('[RequestHandler] AbortError (timeout)')
      return sendError(res, 'timeout_error', 'Request timed out')
    }

    const detail = error?.message || 'Internal error'
    return sendError(res, 'api_error', privateInput ? privateTransportError(detail) : detail, undefined, { apiKey })
  }
}

// ============================================================================
// Main Entry Point
// ============================================================================

/**
 * Handle messages request — unified entry point for all providers.
 *
 * Flow:
 *   1. Run interceptors on Anthropic-format request (before any conversion)
 *   2. Route to appropriate handler based on apiType:
 *      - anthropic_passthrough: direct proxy, zero conversion
 *      - chat_completions/responses: full OpenAI conversion pipeline
 */
export async function handleMessagesRequest(
  anthropicRequest: AnthropicRequest,
  config: BackendConfig,
  res: ExpressResponse,
  options: RequestHandlerOptions = {}
): Promise<void> {
  const { apiType: configApiType } = config

  // Run interceptors on Anthropic-format request (before any conversion)
  const interceptResult = await runInterceptors(
    anthropicRequest,
    {
      originalModel: anthropicRequest.model,
      stripImages: configApiType === 'anthropic_passthrough' && config.visionOverride === false,
      stripAudio: configApiType === 'anthropic_passthrough' || configApiType === 'kiro',
      res
    }
  )

  // If interceptor sent a response, we're done
  if (interceptResult.intercepted && 'responded' in interceptResult) {
    return
  }

  // Normalize the system prompt's opening identity line (see utils/normalize-system-prompt.ts).
  const { request, modified: systemNormalized } = normalizeSystemPrompt(interceptResult.request)
  const requestModified = interceptResult.intercepted || systemNormalized

  // Route based on apiType
  if (configApiType === 'anthropic_passthrough') {
    // The version gate lives upstream of this path only (see
    // utils/claude-code-attribution.ts).
    const { request: attributed, modified: attributionNormalized } = normalizeClaudeCodeAttribution(request)
    return handleAnthropicPassthrough(attributed, config, res, {
      ...options,
      requestModified: requestModified || attributionNormalized
    })
  }

  if (configApiType === 'kiro') {
    return handleKiroRequest(request, config, res, { timeoutMs: options.timeoutMs, headersTimeoutMs: options.headersTimeoutMs })
  }

  return handleOpenAIConversion(request, config, res, options)
}

/**
 * Handle token counting request using model-aware tokenizers.
 *
 * Uses @anthropic-ai/tokenizer for Claude, gpt-tokenizer for GPT models,
 * and cl100k_base as fallback for other models (Qwen, DeepSeek, etc.).
 */
export function handleCountTokensRequest(
  messages: unknown,
  system: unknown,
  model?: string
): { input_tokens: number } {
  let count = 0

  if (system) {
    count += countTokens(JSON.stringify(system), model)
  }
  if (messages) {
    count += countTokens(JSON.stringify(messages), model)
  }

  return { input_tokens: count }
}
