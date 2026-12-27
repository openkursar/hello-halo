/**
 * Error replies — how the router answers a request it cannot fulfil.
 *
 * When to retry is the client's decision, never the backend's. The engines
 * behind the router retry on their own rhythm but obey a backend's retry
 * hints when they see one, and a backend can ask for hours: a subscription
 * limit answers with a `retry-after` pointing at its reset, and the turn then
 * waits that long in silence. So no error reply carries a backend's retry
 * hints, and the router adds no wait of its own. It keeps the upstream's
 * status, so a 429 stays a 429, and makes one judgment itself: a spent quota
 * or an unpaid account is not retried at all. So is a refusal for want of a
 * proxy the user's Settings require: nothing changes until they act.
 */

import type { Response as ExpressResponse } from 'express'
import { parseProxyRequired, proxyRequiredMessage } from '../../../shared/constants/proxy-required'
import { formatGatewayError, parseGatewayError, sanitizeGatewayText } from '../../../shared/gateway-error-text'

/** Anthropic error type → HTTP status. */
const ERROR_STATUS_MAP: Record<string, number> = {
  invalid_request_error: 400,
  authentication_error: 401,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  overloaded_error: 529,
  timeout_error: 504
}

/** HTTP status → Anthropic error type (official types only). */
const STATUS_ERROR_MAP: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  500: 'api_error',
  529: 'overloaded_error'
}

/** The status of a refusal for want of a required proxy: the service is unavailable until the user acts. */
const PROXY_REQUIRED_STATUS = 503

/** Response headers through which a backend steers when, or whether, its client retries. */
const BACKEND_RETRY_HINTS = ['retry-after', 'retry-after-ms', 'x-should-retry']

/**
 * Wording of a spent quota or an unpaid account — limits that retrying within
 * a request cannot lift. Matched against the upstream's error type and message
 * because providers report them under generic statuses (usually 429).
 */
const QUOTA_EXHAUSTED_PATTERN =
  /quota|usage[\s_-]?limit|billing|insufficient[\s_-]?(balance|credit|funds|quota)|credit balance|credits?[\s_-]?limit[\s_-]?exceeded|budget(?:[\s_-]+has[\s_-]+been)?[\s_-]?exceeded|exceeded[\s_-]?budget|payment required|余额不足|额度|配额/i

/** Placeholder keys local servers expect ("ollama", "EMPTY") are ordinary words; redacting them would eat error text. */
const MIN_REDACTED_KEY_LENGTH = 12

/** The key to keep out of text the engine and the chat read; none for a placeholder. */
function secretOf(apiKey: string): string {
  return apiKey.length >= MIN_REDACTED_KEY_LENGTH ? apiKey : ''
}

interface UpstreamError { type: string; message: string; body?: string; quotaExhausted: boolean }

const PRIVATE_ERROR_MESSAGE = 'The model request failed. Details were withheld to protect private input.'

export function privateTransportError(message: string): string {
  const proxy = parseProxyRequired(message)
  return proxy ? proxyRequiredMessage(proxy) : PRIVATE_ERROR_MESSAGE
}

export function isFailedResponse(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const result = value as { status?: unknown; type?: unknown; error?: unknown }
  return result.status === 'failed' || result.type === 'error' || result.type === 'response.failed' || !!result.error
}

// The SDK recognizes these messages before replaying a rejected request. Never
// copy vendor prose, field paths, request IDs, or an unvalidated token count.
function privateRecoveryMessage(status: number, fields: unknown[], reason?: string): string | undefined {
  if (status !== 400 && status !== 422) return
  const text = reason?.slice(0, 2048).trim() ?? ''
  const outputImage = /\b(?:(?:output|generated|requested) image|image (?:generation|output)|for (?:the )?(?:generated )?output)\b/i.test(text)
  if (!outputImage && (fields.some(field => field === 'invalid_image' || field === 'invalid_image_format' || field === 'invalid_base64_image' || field === 'unsupported_image_format' || field === 'invalid_image_dimensions')
    || /\b(?:invalid image|image cannot be empty|invalid base64 image|unsupported image (?:format|type)|invalid dimensions for (?:the )?image)\b/i.test(text)
    || /\b(?:could not (?:process|decode)|unable to decode) (?:the )?image\b/i.test(text)
    || /\bimage dimensions exceed(?:s|ed)? (?:the )?max(?:imum)? (?:allowed |supported )?(?:size|dimensions)\b/i.test(text)
    || /\bimage (?:type|dimensions|format) (?:is |are )?(?:invalid|unsupported|not supported)\b/i.test(text))) {
    return 'Invalid image.'
  }
  if (!outputImage && (fields.includes('unsupported_image') || fields.includes('image_input_not_supported')
    || /\b(?:unsupported image|does(?: not|n't) support image(?:s| input)?|image input is not supported)\b/i.test(text))) {
    return 'This model does not support image input.'
  }
  if (status === 400 && (fields.includes('invalid_thinking_signature')
    || (reason !== undefined && reason.length <= 2048 && /^messages\.\d+\.content\.\d+\.thinking\.signature: Field required$/.test(text))
    || /^(?:messages\.\d+\.content\.\d+:\s*)?(?:invalid [`'"]?signature[`'"]? in [`'"]?thinking[`'"]? block|invalid thinking signature|thinking(?: block)? signature is invalid)(?=$|[.:,])/i.test(text))) {
    return 'Invalid signature in thinking block.'
  }
  if (!reason || reason.length > 2048) return
  const range = /^(?:Upstream request failed:\s*)?(?:\[invalid_request_error\]\s*)?(['"`]?)max_(?:tokens|completion_tokens|output_tokens)\1\s+must\s+be\s+between\s+1\s+and\s+([1-9]\d{0,15})(?:\s+\(request_id:\s*[a-z0-9_-]+\))?\.?$/i.exec(text)
  const ceiling = range?.[2] ?? /^\[1210\]\[max_tokens参数非法：限制数值范围\[1,([1-9]\d{0,15})\]\]\[[a-zA-Z0-9_-]{1,128}\]$/.exec(text)?.[1]
  if (ceiling && Number.isSafeInteger(Number(ceiling))) return `max_tokens must be between 1 and ${Number(ceiling)}`
}

export function getImageRequestError(status: number, errorText: string, exceptionName?: string): UpstreamError {
  const error = getUpstreamError(status, errorText, '', { privateInput: true, exceptionName })
  if (error.type !== 'upstream_error') return error
  return { ...error, type: status === 422 ? 'invalid_request_error' : 'api_error' }
}

export function getUpstreamError(status: number, errorText: string, apiKey = '', options?: { passthrough?: boolean; privateInput?: boolean; exceptionName?: string }): UpstreamError {
  const raw = parseGatewayError(errorText)
  const quotaExhausted = isQuotaExhausted(status, raw.type, raw.code, raw.envelopeType, raw.envelopeCode, options?.exceptionName, raw.reason)
  // A gateway may quote any fragment of the input, even in the error type.
  // Keep the local retry decision, but only relay fixed protocol values.
  if (options?.privateInput) {
    const fields = [raw.type, raw.code, raw.envelopeType, raw.envelopeCode, options.exceptionName]
    const context = fields.some(field => field === 'context_length_exceeded' || field === 'context_window_exceeded' || field === 'prompt_too_long')
    const payloadLimit = fields.some(field => field === 'payload_too_large' || field === 'request_too_large' || field === 'request_entity_too_large')
    const messageOnly = !payloadLimit && (status === 400 || status === 413 || status === 422) && typeof raw.reason === 'string' &&
      /(?:prompt|input) is too long|input tokens exceed the maximum|maximum context length|context window (?:limit )?exceeded|exceeds the (?:model's )?context window|exceeds the available context size|context_(?:length|window)_exceeded|prompt_too_long|输入长度超过模型最大限制|超出最大上下文长度/i.test(raw.reason)
    if (context || (messageOnly && !quotaExhausted)) {
      return { type: 'context_length_exceeded', message: 'Model context window exceeded. The prompt is too long.', quotaExhausted }
    }
    if (quotaExhausted) return { type: 'insufficient_quota', message: 'The account quota is exhausted or payment is required.', quotaExhausted }
    const type = STATUS_ERROR_MAP[status] ?? 'upstream_error'
    const recovery = !payloadLimit && privateRecoveryMessage(status, fields, raw.reason)
    if (recovery) return { type, message: recovery, quotaExhausted }
    const message = status === 413 ? 'The request payload is too large.'
      : status === 429 ? 'The model provider rate limit was reached.'
      : PRIVATE_ERROR_MESSAGE
    return { type, message, quotaExhausted }
  }
  const error = formatGatewayError(raw, secretOf(apiKey), { passthrough: options?.passthrough === true })
  // Conversion otherwise loses a structured context refusal behind a generic HTTP 413.
  const contextCode = status === 413 && [raw.code, raw.envelopeCode, raw.envelopeType].find(value =>
    value === 'context_length_exceeded' || value === 'context_window_exceeded' || value === 'prompt_too_long')
  return { ...error, type: contextCode || error.type || STATUS_ERROR_MAP[status] || 'api_error', message: error.message ?? `HTTP ${status}`, quotaExhausted }
}

/**
 * Status to answer with. A known Anthropic error type decides — the upstream
 * named the failure precisely. A vendor-specific type keeps the upstream's own
 * status, so a 429 stays a 429 instead of collapsing into a generic 500.
 */
function resolveStatus(errorType: string, upstreamStatus: number | undefined): number {
  // A generic invalid_request_error must not hide a transport rejection.
  if (upstreamStatus === 413) return 413
  const mapped = ERROR_STATUS_MAP[errorType]
  if (mapped) return mapped
  if (upstreamStatus !== undefined && upstreamStatus >= 400 && upstreamStatus < 600) return upstreamStatus
  return 500
}

/** The HTTP status an Anthropic error type stands for, when it names one. */
export function statusForErrorType(errorType: string | undefined): number | undefined {
  return errorType ? ERROR_STATUS_MAP[errorType] : undefined
}

/** True when the failure is a spent quota or billing problem, not a passing condition. */
function isQuotaExhausted(status: number, ...fields: unknown[]): boolean {
  return status === 402 || (status >= 400 && status < 500
    && fields.some(field => typeof field === 'string' && QUOTA_EXHAUSTED_PATTERN.test(field)))
}

/**
 * Give an error reply the router's retry headers: none of the backend's
 * hints, and `x-should-retry: false` for a spent quota or when the caller
 * already used up its alternatives. Anything else is retried on the client's
 * own rhythm.
 */
export function applyRetryPolicy(
  res: ExpressResponse,
  status: number,
  refused: boolean
): void {
  const relayedHints = BACKEND_RETRY_HINTS.filter((header) => res.hasHeader(header))
  for (const header of relayedHints) res.removeHeader(header)

  if (isEvidenceSink(res)) res.noteRetryDecision(refused)
  if (refused) res.setHeader('x-should-retry', 'false')

  if (relayedHints.length > 0 || refused) {
    console.log(`[RequestHandler] retry_policy status=${status} backend_hints_dropped=${relayedHints.join(',') || 'none'} retry=${refused ? 'refused_quota_or_billing' : 'client_rhythm'}`)
  }
}

/**
 * A response that wants to know what the upstream said beyond the status
 * (the retry hints the router never relays to its own caller).
 */
export interface UpstreamEvidenceSink {
  noteUpstreamHeaders(headers: Headers): void
  noteRetryDecision(refused: boolean): void
}

function isEvidenceSink(res: unknown): res is UpstreamEvidenceSink {
  const sink = res as Partial<UpstreamEvidenceSink>
  return typeof sink.noteUpstreamHeaders === 'function' && typeof sink.noteRetryDecision === 'function'
}

export function sendUpstreamError(res: ExpressResponse, error: UpstreamError, upstream: Response, status?: number): void {
  sendError(res, error.type, error.message, upstream, { refuseRetry: error.quotaExhausted, status })
}

/**
 * Send an error in Anthropic JSON format (HTTP error status + JSON body, not
 * SSE). Pass the upstream status when relaying an upstream failure, so a 429
 * stays a 429; its headers reach a response that collects them.
 */
export function sendError(
  res: ExpressResponse,
  errorType: string,
  message: string,
  upstream?: { status: number; headers?: Headers },
  options?: { refuseRetry?: boolean; status?: number; apiKey?: string }
): void {
  if (upstream?.headers && isEvidenceSink(res)) res.noteUpstreamHeaders(upstream.headers)
  const proxyRequired = parseProxyRequired(message) !== null
  const status = options?.status ?? (proxyRequired ? PROXY_REQUIRED_STATUS : resolveStatus(errorType, upstream?.status))
  const refuseRetry = proxyRequired || (options?.refuseRetry ?? isQuotaExhausted(status, errorType, message))
  const secret = secretOf(options?.apiKey ?? '')
  errorType = sanitizeGatewayText(errorType, secret) ?? 'api_error'
  message = sanitizeGatewayText(message, secret) ?? ''
  if (!upstream) console.error(`[RequestHandler] Sending error: HTTP ${status} ${errorType} - ${message}`)

  res.status(status)
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('request-id', `req_${Date.now()}`)
  applyRetryPolicy(res, status, refuseRetry)
  res.json({
    type: 'error',
    error: { type: errorType, message }
  })
}
