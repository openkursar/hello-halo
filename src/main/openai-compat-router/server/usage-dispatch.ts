import { randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import type { Response as ExpressResponse } from 'express'
import type { BackendConfig } from '../types'
import { readWireUsage, type WireUsage } from '../usage'

/** Only numeric usage fields are copied from upstream; missing keys stay missing. */
export interface RawUsage extends WireUsage {
  total_tokens?: number
}

type UsageWire = 'anthropic' | 'openai' | 'kiro'
type DispatchReason = 'initial' | 'failover' | 'schema_inline_resend' | 'forced_stream_resend' | 'internal'
type Outcome = 'succeeded' | 'failed' | 'cancelled'
type UsageFlags = { input: boolean; output: boolean; cacheRead: boolean; cacheCreation: boolean }

export interface UsageDispatchFact {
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
  actualModel: string | null
  startedAt: number
  /** Receipt of upstream status and headers, not time to first token. */
  firstByteAt: number | null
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

const listeners = new Set<(fact: Readonly<UsageDispatchFact>) => void>()
let lastListenerWarning = -Infinity

/** Synchronously observe terminal provider sends; the subscriber must not wait on I/O. */
export function onUsageDispatch(listener: (fact: Readonly<UsageDispatchFact>) => void): () => void {
  const subscription = (fact: Readonly<UsageDispatchFact>) => listener(fact)
  listeners.add(subscription)
  return () => { listeners.delete(subscription) }
}

export function emitUsageDispatch(fact: UsageDispatchFact): void {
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
  for (const listener of [...listeners]) {
    try { listener(fact) } catch {
      const now = Date.now()
      if (now - lastListenerWarning >= 60_000) {
        lastListenerWarning = now
        console.warn('[Router] usage dispatch missed by a failing subscriber')
      }
    }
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

interface DispatchRequestIdentity {
  requestId: string
  attempt: number
  requestIdSource: UsageDispatchFact['requestIdSource']
  sessionKey: string | null
  requestedModel: string
}

export function createUsageRequest(headers: IncomingHttpHeaders | undefined, model: unknown, routeSessionKey?: string): UsageRequest | undefined {
  if (listeners.size === 0) return
  // Neither header participates in authentication, routing or sticky sessions.
  const request = headers?.[REQUEST_HEADER]
  const match = typeof request === 'string' && request.length <= 46
    ? /^(rq_[0-7][0-9A-HJKMNP-TV-Z]{25});([1-9]\d{0,15})$/.exec(request) : null
  const attempt = match ? Number(match[2]) : 1
  const useHeader = match !== null && Number.isSafeInteger(attempt)
  const session = routeSessionKey ?? headers?.[SESSION_HEADER]
  const sessionKey = typeof session === 'string' && /^s_[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(session)
    ? session : null
  return new UsageRequest({
    requestId: useHeader ? match![1] : `rr_${randomUUID()}`,
    attempt: useHeader ? attempt : 1,
    requestIdSource: useHeader ? 'sdk_header' : 'router_minted',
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
    if (this.groupId === null) this.res.on('close', this.onClose)
    this.current = new UsageDispatch({
      ...this.identity,
      dispatch,
      dispatchReason: reason ?? (this.failover ? 'failover' : wire === 'kiro' ? 'internal' : 'initial'),
      sourceId: this.sourceId ?? config.sourceId ?? null,
      groupId: this.groupId,
      providerType: identifier(providerType) ?? wire,
      actualModel: identifier(model),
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
  wasBlocked = false

  constructor(private readonly fields: Omit<UsageDispatchFact, 'endedAt' | 'outcome' | 'errorClass'>) {}

  headers(response: Response): void {
    if (this.finished) return
    this.fields.firstByteAt = Date.now()
    this.fields.httpStatus = response.status
    if (!response.ok) this.fail('http_error')
  }

  observe(model: unknown, value: unknown): void {
    if (this.finished) return
    this.fields.actualModel = identifier(model) ?? this.fields.actualModel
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

  estimate(component: 'input' | 'output', value: number, method: 'chars_x1.35' | 'kiro_input' = 'chars_x1.35'): void {
    if (this.finished || count(value) === undefined) return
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
    this.finished = true
    const { usageRaw: raw, usageWire, usageEstimateValues: estimates } = this.fields
    const { input, output, cacheRead } = readWireUsage(raw, usageWire === 'openai')
    const missingInput = input === undefined
    const missingOutput = output === undefined
    const flags = this.fields.usageEstimated
    flags.input = estimates?.input !== undefined
    flags.output = estimates?.output !== undefined
    if (this.converted) {
      this.fields.usageZeroFilled = {
        input: this.converted.input && missingInput && !flags.input,
        output: this.converted.output && missingOutput && !flags.output,
        cacheRead: this.converted.cacheRead && cacheRead === undefined,
        cacheCreation: this.converted.cacheCreation && raw.cache_creation_input_tokens === undefined,
      }
    }
    const terminal = outcome ?? (this.failure ? 'failed' : 'succeeded')
    emitUsageDispatch({
      ...this.fields,
      endedAt: Date.now(),
      outcome: terminal,
      errorClass: terminal === 'failed' ? this.failure ?? errorClass ?? 'response_error' : null,
    })
  }
}

export const NORMALIZED_USAGE = { input: true, output: true, cacheRead: true, cacheCreation: true }
export const PRIMARY_USAGE = { input: true, output: true, cacheRead: false, cacheCreation: false }
