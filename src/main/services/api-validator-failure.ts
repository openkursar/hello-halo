/**
 * How a failed connection test reads: a fixed category chosen from the HTTP
 * status the gateway answered with, and the gateway's own words beside it.
 *
 * The status decides the category, never the gateway's wording: a refusal that
 * mentions a timeout is still a refusal. Words only decide when no status
 * reached the engine (a refused connection, a stream that broke).
 */

import { replyAsText, sanitizeGatewayText } from '../../shared/gateway-error-text'

export const MSG_TIMEOUT = 'Connection timeout - server may be slow or unreachable'
export const MSG_ACCESS_DENIED = 'Access denied - check API key permissions'
export const MSG_INVALID_KEY = 'Invalid API key'
export const MSG_MODEL_UNAVAILABLE = 'Requested model is not available'
export const MSG_NOT_FOUND = 'API endpoint not found - check URL'
export const MSG_RATE_LIMITED = 'Rate limited - try again later'
export const MSG_UNREACHABLE = 'Cannot connect to API server - check URL'
export const MSG_FAILED = 'Connection failed'

/** What the engine reported about a request the gateway answered. */
export interface FailureNotice {
  status?: number
  reason?: string
}

export interface ConnectionFailure {
  message: string
  /** The gateway's own words, sanitized; absent when it said nothing useful. */
  detail?: string
  status?: number
}

/** An engine failure whose text names the status and reason the provider gave. */
export class EngineFailure extends Error {
  constructor(text: string, readonly notice?: FailureNotice) {
    super(text)
    this.name = 'EngineFailure'
  }
}

const MODEL_UNAVAILABLE = /model.{0,80}(?:not found|not available|unavailable|does not exist)|(?:unknown|invalid) model|model_not_found/i
// The engine words a provider failure as `<provider> API error (<status>): <reason>`.
const ENGINE_REPLY = /\bAPI error \((\d{3})\)(?::\s*([\s\S]*))?/

/** The status and reason inside the first engine failure text that carries them. */
export function noticeFromEngineTexts(texts: string[]): FailureNotice | undefined {
  for (const text of texts) {
    const match = ENGINE_REPLY.exec(text)
    if (match) return { status: Number(match[1]), reason: match[2]?.trim() || undefined }
  }
  return undefined
}

/** Category from wording alone, for failures that carry no status. */
function categoryFromWords(message: string, name: string, timedOut: boolean): string {
  if (timedOut || name === 'AbortError' || /aborted|timeout|timed out/i.test(message)) return MSG_TIMEOUT
  // Before the 401 check: an engine's failure notice calls a 403 `authentication_failed` too.
  if (/\b403\b|forbidden|permission_denied/i.test(message)) return MSG_ACCESS_DENIED
  if (/\b401\b|unauthorized|authentication_failed|invalid api key/i.test(message)) return MSG_INVALID_KEY
  if (MODEL_UNAVAILABLE.test(message)) return MSG_MODEL_UNAVAILABLE
  if (/\b404\b|not found/i.test(message)) return MSG_NOT_FOUND
  if (/\b429\b|rate.?limit/i.test(message)) return MSG_RATE_LIMITED
  if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed/i.test(message)) return MSG_UNREACHABLE
  return MSG_FAILED
}

function categoryFromStatus(status: number, reason: string): string {
  switch (status) {
    case 401: return MSG_INVALID_KEY
    case 403: return MSG_ACCESS_DENIED
    case 429: return MSG_RATE_LIMITED
    case 404: return MODEL_UNAVAILABLE.test(reason) ? MSG_MODEL_UNAVAILABLE : MSG_NOT_FOUND
    case 400:
    case 422: return MODEL_UNAVAILABLE.test(reason) ? MSG_MODEL_UNAVAILABLE : MSG_FAILED
  }
  // The router reports its own transport failures as server errors, in its own words.
  if (status >= 500) {
    const message = categoryFromWords(reason, '', false)
    return message === MSG_TIMEOUT || message === MSG_UNREACHABLE ? message : MSG_FAILED
  }
  return MSG_FAILED
}

function readableDetail(reason: string, apiKey: string): string | undefined {
  const words = replyAsText(reason, apiKey)
  // The router's stand-in for an empty body says nothing the status does not.
  if (!words || /^HTTP \d{3}$/.test(words.trim())) return undefined
  return sanitizeGatewayText(words, apiKey)
}

function failureFromNotice(notice: FailureNotice, apiKey: string, silence: string): ConnectionFailure {
  if (notice.status === undefined) {
    const message = categoryFromWords(notice.reason ?? '', '', false)
    return { message: message === MSG_FAILED ? silence : message }
  }
  const reason = notice.reason ?? ''
  const message = categoryFromStatus(notice.status, reason)
  return {
    message,
    status: notice.status,
    // A transport failure's wording is Halo's own, not the gateway's.
    detail: message === MSG_UNREACHABLE ? undefined : readableDetail(reason, apiKey)
  }
}

/** A failed test: the engine's failure, or the deadline running out while the engine kept retrying. */
export function describeConnectionFailure(
  error: unknown,
  context: { timedOut: boolean; lastRetry?: FailureNotice },
  apiKey: string
): ConnectionFailure {
  const notice = error instanceof EngineFailure ? error.notice : context.timedOut ? context.lastRetry : undefined
  if (notice) return failureFromNotice(notice, apiKey, context.timedOut ? MSG_TIMEOUT : MSG_FAILED)

  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const name = error instanceof Error ? error.name : ''
  return { message: categoryFromWords(message, name, context.timedOut) }
}

/** The engine stopped without a verdict after answering with a failure it meant to retry. */
export function describeEndedStream(lastRetry: FailureNotice | undefined, apiKey: string): ConnectionFailure | undefined {
  return lastRetry ? failureFromNotice(lastRetry, apiKey, MSG_FAILED) : undefined
}
