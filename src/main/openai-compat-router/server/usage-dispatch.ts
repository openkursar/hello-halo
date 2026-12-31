import { randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import type { Response as ExpressResponse } from 'express'
import type { BackendConfig } from '../types'
import { isRefusal, isRefusalMessage, readWireUsage, type WireUsage } from '../usage'

/** Only numeric usage fields are copied from upstream; missing keys stay missing. */
export type RawUsage = WireUsage

type UsageWire = 'anthropic' | 'openai' | 'kiro'
type DispatchReason = 'initial' | 'failover' | 'schema_inline_resend' | 'forced_stream_resend' | 'internal'
type Outcome = 'succeeded' | 'failed' | 'cancelled'
type UsageFlags = { input: boolean; output: boolean; cacheRead: boolean; cacheCreation: boolean }

export interface UsageDispatchFact {
  sourceRun?: string
  sourceSeq?: number
  requestId: string
  attempt: number
  dispatch: number
  requestIdSource: 'sdk_header' | 'router_minted'
  sessionKey: string | null
  dispatchReason: DispatchReason
  sourceId: string | null
  groupId: string | null
  /** Known provider adapter ID; otherwise the dispatched protocol family. */
  providerType: string
  requestedModel: string
  dispatchedModel?: string
  responseModel?: string
  /** Legacy effective model: response if known, otherwise the outbound request. */
  actualModel: string | null
  startedAt: number
  /** Receipt of upstream status and headers, not time to first token. */
  firstByteAt: number | null
  firstTokenAt?: number
  endedAt: number
  outcome: Outcome
  httpStatus: number | null
  errorClass: string | null
  usageWire: UsageWire
  usageRaw: RawUsage
  usageEstimated: { input: boolean; output: boolean }
  usageEstimateValues?: { input?: number; output?: number }
  usageZeroFilled: UsageFlags
  estimator: { method: 'chars_x1.35' | 'kiro_input'; version: 1 } | null
}

const REQUEST_HEADER = 'x-halo-usage-request'
const SESSION_HEADER = 'x-halo-usage-session'
export const HALO_USAGE_HEADERS: ReadonlySet<string> = new Set([REQUEST_HEADER, SESSION_HEADER])

export function stripUsageHeaders(headers: Record<string, string>): void {
  for (const key of Object.keys(headers)) {
    if (HALO_USAGE_HEADERS.has(key.toLowerCase())) delete headers[key]
  }
}

type DispatchListener = (fact: Readonly<UsageDispatchFact>) => void
export type UsageDispatchStart = Readonly<Pick<UsageDispatchFact,
  'sessionKey' | 'requestIdSource' | 'requestId' | 'sourceRun' | 'sourceSeq' | 'attempt' | 'dispatch' | 'startedAt'>>
type DispatchObserver = DispatchListener | { capture(start: UsageDispatchStart): DispatchListener | undefined }
const listeners = new Set<{ observer: DispatchObserver }>()
let lastListenerWarning = -Infinity

/** Capture at physical send, settle at most once. Neither callback may wait on I/O. */
export function onUsageDispatch(observer: DispatchObserver): () => void {
  const subscription = { observer }
  listeners.add(subscription)
  return () => { listeners.delete(subscription) }
}

function warnListener(stage: 'capture' | 'finish') {
  const now = Date.now()
  if (now - lastListenerWarning >= 60_000) {
    lastListenerWarning = now
    console.warn('[Router] usage dispatch missed by a failing subscriber', { stage })
  }
}

function captureListeners({ sessionKey, requestIdSource, requestId, sourceRun, sourceSeq, attempt, dispatch, startedAt }: UsageDispatchStart) {
  const captured: DispatchListener[] = []
  const start = Object.freeze({ sessionKey, requestIdSource, requestId, sourceRun, sourceSeq, attempt, dispatch, startedAt })
  for (const subscription of listeners) {
    const { observer } = subscription
    try {
      const listener = typeof observer === 'function' ? observer : observer.capture(start)
      if (listener) captured.push(fact => { if (listeners.has(subscription)) listener(fact) })
    } catch { warnListener('capture') }
  }
  return captured
}

function emitUsageDispatch(captured: DispatchListener[], fact: UsageDispatchFact): void {
  if (listeners.size === 0) return
  for (const details of [fact.usageRaw.prompt_tokens_details, fact.usageRaw.input_tokens_details,
    fact.usageRaw.completion_tokens_details, fact.usageRaw.output_tokens_details]) {
    if (details) Object.freeze(details)
  }
  Object.freeze(fact.usageRaw)
  Object.freeze(fact.usageEstimated)
  Object.freeze(fact.usageZeroFilled)
  if (fact.usageEstimateValues) Object.freeze(fact.usageEstimateValues)
  if (fact.estimator) Object.freeze(fact.estimator)
  Object.freeze(fact)
  for (const listener of captured) {
    try { listener(fact) } catch { warnListener('finish') }
  }
}

function identifier(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 256 && /^[\w.:[\]/@+ -]+$/.test(value) && value.trim() === value
    ? value : null
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

const FLAT_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
  'prompt_tokens', 'completion_tokens', 'total_tokens', 'prompt_cache_hit_tokens'] as const

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

type DispatchRequestIdentity = Pick<UsageDispatchFact,
  'requestId' | 'attempt' | 'requestIdSource' | 'sessionKey' | 'requestedModel' | 'sourceRun' | 'sourceSeq'>

let sourceRun: string | undefined
let sourceSeq = 0

function positiveInteger(value: string): number | undefined {
  if (!/^[1-9]\d{0,15}$/.test(value)) return
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : undefined
}

function sdkIdentity(header: string | string[] | undefined) {
  if (typeof header !== 'string' || header.length > 100) return
  const fields = header.split(';')
  const [requestId, ordinal, run, sequence] = fields
  if (!/^rq_[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(requestId)) return
  const attempt = positiveInteger(ordinal)
  if (!attempt) return
  if (fields.length === 2) return { requestId, attempt, requestIdSource: 'sdk_header' as const }
  if (fields.length !== 4 || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/.test(run)) return
  const seq = positiveInteger(sequence)
  if (seq) return { requestId, attempt, requestIdSource: 'sdk_header' as const, sourceRun: run, sourceSeq: seq }
}

export function createUsageRequest(headers: IncomingHttpHeaders | undefined, model: unknown, routeSessionKey?: string): UsageRequest | undefined {
  if (listeners.size === 0) return
  // Neither header participates in authentication, routing or sticky sessions.
  const identity = sdkIdentity(headers?.[REQUEST_HEADER]) ?? {
    requestId: `rr_${Date.now()}_${randomUUID()}`, attempt: 1, requestIdSource: 'router_minted' as const,
    sourceRun: sourceRun ??= randomUUID(), sourceSeq: ++sourceSeq,
  }
  const session = routeSessionKey ?? headers?.[SESSION_HEADER]
  const sessionKey = typeof session === 'string' && /^s_[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(session)
    ? session : null
  return new UsageRequest({
    ...identity,
    sessionKey,
    requestedModel: identifier(model) ?? '',
  })
}

export class UsageRequest {
  private dispatch = 0
  constructor(private readonly identity: DispatchRequestIdentity) {}

  lane(res: ExpressResponse, groupId: string | null = null, sourceId?: string, failover = false): UsageDispatchLane {
    return new UsageDispatchLane(res, this.identity, groupId, sourceId, failover, () => ++this.dispatch, () => --this.dispatch)
  }
}

/** One lane per resolved backend; resends replace the in-flight send, not its identity. */
export class UsageDispatchLane {
  private current?: UsageDispatch
  private closed = false
  private readonly onClose = () => {
    if (!this.res.writableFinished) this.finish('cancelled')
  }

  constructor(
    private readonly res: ExpressResponse,
    private readonly identity: DispatchRequestIdentity,
    private readonly groupId: string | null,
    private readonly sourceId: string | undefined,
    private readonly failover: boolean,
    private readonly allocate: () => number,
    private readonly releaseUnsent: () => void,
  ) {}

  start(config: BackendConfig, wire: UsageWire, model: unknown, providerType: string, reason?: DispatchReason): UsageDispatch | undefined {
    if (this.closed || listeners.size === 0) return
    this.endCurrent('failed', 'http_error')
    const dispatch = this.allocate()
    const dispatchedModel = identifier(model)
    if (this.groupId === null) this.res.on('close', this.onClose)
    this.current = new UsageDispatch({
      ...this.identity,
      dispatch,
      dispatchReason: reason ?? (this.failover ? 'failover' : wire === 'kiro' ? 'internal' : 'initial'),
      sourceId: this.sourceId ?? config.sourceId ?? null,
      groupId: this.groupId,
      providerType: identifier(providerType) ?? wire,
      dispatchedModel: dispatchedModel ?? undefined,
      actualModel: dispatchedModel,
      startedAt: Date.now(),
      firstByteAt: null,
      httpStatus: null,
      usageWire: wire,
      usageRaw: {},
      usageEstimated: { input: false, output: false },
      usageZeroFilled: { input: false, output: false, cacheRead: false, cacheCreation: false },
      estimator: null,
    })
    return this.current
  }

  finish(outcome?: Outcome, errorClass?: string): void {
    this.closed = true
    this.endCurrent(outcome, errorClass)
  }

  private endCurrent(outcome?: Outcome, errorClass?: string): void {
    if (!this.current) return
    const current = this.current
    this.current = undefined
    if (this.groupId === null) this.res.off('close', this.onClose)
    if (current.wasBlocked) this.releaseUnsent()
    else current.finish(outcome, errorClass)
  }
}

export class UsageDispatch {
  private failure: string | null = null
  private finished = false
  private converted: UsageFlags | null = null
  private reportedOnly = false
  private pendingInput?: number
  private inputFallback?: () => number
  private outputFallback?: number
  wasBlocked = false

  private readonly captured: DispatchListener[]

  constructor(private readonly fields: Omit<UsageDispatchFact, 'endedAt' | 'outcome' | 'errorClass'>) {
    this.captured = captureListeners(fields)
  }

  headers(response: Response): void {
    if (this.finished) return
    this.fields.firstByteAt = Date.now()
    this.fields.httpStatus = response.status
    if (!response.ok) this.fail('http_error')
  }

  content(value?: string): void {
    if (!this.finished && this.fields.firstTokenAt === undefined && (value === undefined || /\S/.test(value))) {
      this.fields.firstTokenAt = Date.now()
    }
  }

  observeEnvelope(body: unknown, mode: 'response' | 'usage_only' = 'response'): void {
    const root = asRecord(body)
    const response = asRecord(root?.response) ?? root
    const usage = response?.usage ?? root?.usage ?? asRecord(response?.error)?.usage
    if (mode === 'usage_only') return this.observe(undefined, usage)
    this.observe(response?.model ?? root?.model, usage)
    const type = root?.type ?? root?.event
    const choice = Array.isArray(response?.choices) ? response.choices[0] : undefined
    if (isRefusal(response?.stop_reason) || isRefusal(asRecord(response?.incomplete_details)?.reason) ||
        isRefusal(choice?.finish_reason) || choice?.message?.refusal ||
        (Array.isArray(response?.output) && response.output.some(isRefusalMessage))) this.skipEstimates()
    if (response?.status === 'cancelled' || type === 'response.cancelled') this.fail('cancelled')
    else if (response?.status === 'failed' || type === 'response.failed' || type === 'response.error' || type === 'error' || response?.error) {
      this.fail('response_error')
    } else if ((response?.status === 'incomplete' || type === 'response.incomplete') &&
        asRecord(response?.incomplete_details)?.reason !== 'max_output_tokens') this.fail('incomplete_response')
  }

  observe(model: unknown, value: unknown): void {
    if (this.finished) return
    const responseModel = identifier(model)
    if (responseModel) {
      this.fields.responseModel = responseModel
      this.fields.actualModel = responseModel
    }
    const usage = asRecord(value)
    if (!usage) return
    const raw = this.fields.usageRaw
    for (const key of FLAT_FIELDS) {
      const n = count(usage[key])
      if (n !== undefined) raw[key] = n
    }
    for (const key of ['prompt_tokens_details', 'input_tokens_details'] as const) {
      const n = count(asRecord(usage[key])?.cached_tokens)
      if (n !== undefined) raw[key] = { cached_tokens: n }
    }
    for (const key of ['completion_tokens_details', 'output_tokens_details'] as const) {
      const n = count(asRecord(usage[key])?.reasoning_tokens)
      if (n !== undefined) raw[key] = { reasoning_tokens: n }
    }
  }

  // Native streams do not need context repair. Only walk the prompt if this send settles without accounting.
  onMissingInput(estimate: () => number): void {
    if (!this.finished) this.inputFallback = estimate
  }

  onMissingOutput(value: number): void {
    if (!this.finished) this.outputFallback = value
  }

  // Refusal is a delivered response, but context-window repair is not evidence of its cost.
  skipEstimates(): void {
    this.reportedOnly = true
  }

  // A client disconnect can settle the lane before the stream's normal fallback runs.
  rememberInputEstimate(value: number): void {
    if (!this.finished) this.pendingInput = value
  }

  estimate(component: 'input' | 'output', value: number, method: 'chars_x1.35' | 'kiro_input' = 'chars_x1.35'): void {
    if (this.finished || count(value) === undefined || value === 0) return
    const values = this.fields.usageEstimateValues ??= {}
    values[component] = value
    this.fields.estimator = { method, version: 1 }
  }

  normalized(converted: UsageFlags): void {
    if (!this.finished) this.converted = converted
  }

  fail(errorClass: string): void {
    if (!this.finished) this.failure ??= errorClass
  }

  exception(error: unknown): void {
    const name = error instanceof Error ? error.name : null
    if (name === 'ProxyRequiredError') {
      const reason = (error as { reason?: unknown }).reason
      // No upstream connection was attempted for these guarded refusals.
      this.wasBlocked = this.fields.httpStatus === null && (reason === 'none' || reason === 'bypassed')
      this.fail('proxy_required')
    } else {
      this.fail(name === 'AbortError' ? 'timeout' : this.fields.httpStatus === null ? 'transport_error' : 'response_error')
    }
  }

  finish(outcome?: Outcome, errorClass?: string): void {
    if (this.finished) return
    const { usageRaw: raw, usageWire } = this.fields
    const { input, output, cacheRead, total } = readWireUsage(raw, usageWire === 'openai')
    const missingInput = input === undefined
    const missingOutput = output === undefined
    const terminal = this.failure === 'cancelled' ? 'cancelled' : outcome ?? (this.failure ? 'failed' : 'succeeded')
    if (terminal === 'succeeded' && !this.reportedOnly && total === undefined) {
      if (missingOutput && this.outputFallback && this.fields.usageEstimateValues?.output === undefined) {
        this.estimate('output', this.outputFallback)
      }
      if (missingInput && !cacheRead && !raw.cache_creation_input_tokens && this.inputFallback) {
        try { this.estimate('input', this.inputFallback()) }
        catch { console.warn('[Router] Unable to estimate missing native input usage', { wire: usageWire }) }
      }
    }
    this.inputFallback = undefined
    if (terminal !== 'succeeded' && this.pendingInput && this.fields.firstTokenAt !== undefined &&
        missingInput && total === undefined && !cacheRead && !raw.cache_creation_input_tokens) {
      this.estimate('input', this.pendingInput)
    }
    this.finished = true
    const estimates = this.fields.usageEstimateValues
    const flags = this.fields.usageEstimated
    // Context-window repair may have supplied a fallback even when the provider explicitly reported zero.
    if (estimates) {
      const allowEstimate = !this.reportedOnly && total === undefined && (terminal === 'succeeded' || this.fields.firstTokenAt !== undefined)
      flags.input = missingInput && allowEstimate && estimates.input !== undefined
      flags.output = missingOutput && allowEstimate && estimates.output !== undefined
      if (!flags.input && !flags.output) {
        delete this.fields.usageEstimateValues
        this.fields.estimator = null
      } else {
        this.fields.usageEstimateValues = {
          ...(flags.input && { input: estimates.input }), ...(flags.output && { output: estimates.output }),
        }
      }
    }
    if (this.converted) {
      this.fields.usageZeroFilled = {
        input: this.converted.input && missingInput && estimates?.input === undefined,
        output: this.converted.output && missingOutput && estimates?.output === undefined,
        cacheRead: this.converted.cacheRead && cacheRead === undefined,
        cacheCreation: this.converted.cacheCreation && raw.cache_creation_input_tokens === undefined,
      }
    }
    emitUsageDispatch(this.captured, {
      ...this.fields,
      endedAt: Date.now(),
      outcome: terminal,
      errorClass: terminal === 'failed' ? this.failure ?? errorClass ?? 'response_error' : null,
    })
  }
}

export const NORMALIZED_USAGE = { input: true, output: true, cacheRead: true, cacheCreation: true }
export const PRIMARY_USAGE = { input: true, output: true, cacheRead: false, cacheCreation: false }
