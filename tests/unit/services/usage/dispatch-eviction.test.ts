import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Response } from 'express'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createUsageRequest, onUsageDispatch, type UsageDispatchFact } from '../../../../src/main/openai-compat-router/server/usage-dispatch'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { createEviction } from '../../../../src/main/services/usage/ledger/eviction'
import { createFactQueue } from '../../../../src/main/services/usage/ledger/queue'
import { replayWindow } from '../../../../src/main/services/usage/ledger/retention'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'

const start = Date.UTC(2026, 0, 1)
const first = 'rq_01KDVDNA000000000000000001'
const second = 'rq_01KDVDNAZ80000000000000002'
const sessionKey = `s_${randomUUID()}`
const run = randomUUID()
const config = { url: 'http://unused.invalid', key: '' }
const context = { workKind: 'space_chat', trigger: 'user_message', initiator: 'owner', channel: 'desktop', conversationId: 'chat' } as const
let ledger: ReturnType<typeof createUsageDatabase>
let collector: ReturnType<typeof createUsageCollector>
let queue: ReturnType<typeof createFactQueue>
let unsubscribe: () => void

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  ledger = createUsageDatabase(':memory:')
  queue = createFactQueue()
  collector = createUsageCollector(queue.admit)
  unsubscribe = onUsageDispatch({ capture: collector.captureDispatch })
  collector.observer.opened({ key: sessionKey, kind: 'session', engine: 'halo', routed: true })
  begin()
})

afterEach(() => {
  unsubscribe()
  ledger.close(true)
  vi.useRealTimers()
})

function begin() {
  collector.observer.attached!(sessionKey, { context })
  collector.observer.frame(sessionKey, { type: 'system', subtype: 'init' })
}

function request(id = first, seq = 1, attempt = 1, key = sessionKey) {
  return createUsageRequest({ 'x-halo-usage-request': `${id};${attempt};${run};${seq}` }, 'model', key)!
}

function send(call = request(), input = 100, failover = false) {
  const lane = call.lane(new EventEmitter() as Response, 'group', 'source', failover)
  const dispatch = lane.start(config, 'openai', 'model', 'openai')!
  dispatch.observe('model', { prompt_tokens: input, completion_tokens: 20 })
  return lane
}

function mirror(attempt = 1) {
  collector.observer.frame(sessionKey, { type: 'system', subtype: 'request_attempt', v: 1, request_id: first,
    source_run: run, source_seq: 1, attempt, model: 'model', started_at: start, ended_at: Date.now(), outcome: 'succeeded',
    usage_raw: { input: 100, output: 20 } })
}

function flush() {
  const batch = queue.batch()
  const result = ledger.append(batch.facts, batch.liveDispatches)
  queue.settle()
  return result
}

function evictLaterSend() {
  vi.setSystemTime(start + 1000)
  const lane = createUsageRequest({}, 'other')!.lane(new EventEmitter() as Response)
  lane.start(config, 'openai', 'other', 'openai')!.observe('other', { prompt_tokens: 5 })
  lane.finish('succeeded')
  flush()
  vi.setSystemTime(start + 150_000)
  expect(createEviction(ledger.open())(Date.now()).removed).toBe(1)
  expect(Number(ledger.getMeta('evicted_through'))).toBe(start + 1000)
  vi.setSystemTime(start + 200_000)
}

it.each([false, true])('settles an older in-flight send once across capacity cleanup (SDK first: %s)', sdkFirst => {
  const lane = send()
  evictLaterSend()
  if (sdkFirst) { mirror(); expect(flush().inserted).toBe(1) }
  lane.finish('succeeded')
  lane.finish('cancelled')
  const batch = queue.batch()
  expect(batch.facts).toHaveLength(1)
  if (!sdkFirst) {
    expect(ledger.append(structuredClone(batch.facts)).conflicts).toBe(1)
    expect(ledger.append(batch.facts, ['another-send']).conflicts).toBe(1)
  }
  expect(flush()).toEqual({ inserted: 1, conflicts: 0 })
  expect(ledger.append(batch.facts, batch.liveDispatches)).toEqual({ inserted: 0, conflicts: 0 })
  if (!sdkFirst) { mirror(); expect(flush().inserted).toBe(1) }
  collector.observer.captureReply!(sessionKey)!.linkReply('answer')
  flush()
  const reads = createUsageQueries(ledger)
  expect(createUsageDetails(ledger, reads).messages({ conversationId: 'chat', messageIds: ['answer'] }).answer?.total).toBe(120)
  expect(ledger.open().prepare('SELECT SUM(total) FROM p_daily_tokens').pluck().get()).toBe(120)
})

it('keeps independent sends through failover and retry, even when the mirror follows later', () => {
  const call = request()
  const lane = send(call, 10)
  evictLaterSend()
  lane.finish('failed')
  send(call, 20, true).finish('failed')
  send(request(first, 1, 2), 30).finish('succeeded')
  expect(flush()).toEqual({ inserted: 3, conflicts: 0 })
  mirror(); mirror(2); flush()
  expect(ledger.open().prepare('SELECT tokens FROM p_activity').pluck().get()).toBe(120)
})

it('does not borrow a later turn, a detached receipt or an unknown SDK session', () => {
  let receipt: Readonly<UsageDispatchFact> | undefined
  const stop = onUsageDispatch(fact => { receipt = fact })
  try {
    const lane = send()
    evictLaterSend()
    collector.observer.frame(sessionKey, { type: 'result', subtype: 'success' })
    begin(); flush()
    lane.finish('succeeded')
    const batch = queue.batch()
    queue.reset()
    collector.dispatch(receipt!)
    send(request(second, 2, 1, `s_${randomUUID()}`)).finish('succeeded')
    expect(flush()).toEqual({ inserted: 0, conflicts: 2 })
    expect(ledger.append(batch.facts, batch.liveDispatches).inserted).toBe(1)
    expect(ledger.open().prepare('SELECT activity_id FROM p_model WHERE counted=1').pluck().get()).toBeNull()
  } finally { stop() }
})

it('keeps a deleted request and its source sequence sealed, even after the seal ages out', () => {
  send().finish('succeeded'); mirror()
  collector.observer.frame(sessionKey, { type: 'result', subtype: 'success' })
  flush()
  vi.setSystemTime(start + 150_000)
  const db = ledger.open()
  expect(createEviction(db)(Date.now()).removed).toBeGreaterThan(0)
  begin(); flush()
  send(request(first, 42)).finish('succeeded')
  send(request('rq_01KDVDNA000000000000000003', 1)).finish('succeeded')
  expect(flush()).toEqual({ inserted: 0, conflicts: 2 })
  vi.setSystemTime(Date.now() + replayWindow + 1)
  const other = createUsageRequest({}, 'other')!.lane(new EventEmitter() as Response)
  other.start(config, 'openai', 'other', 'openai')!
  other.finish(); flush()
  vi.setSystemTime(Date.now() + 150_000)
  createEviction(db)(Date.now())
  expect(db.prepare('SELECT 1 FROM archive_request WHERE request_id=?').get(first)).toBeUndefined()
  send(request(first, 43)).finish('succeeded')
  expect(flush()).toEqual({ inserted: 0, conflicts: 1 })
})

it.each(['clear', 'replace'] as const)('invalidates a captured send on %s even in the same millisecond', operation => {
  const lane = send()
  if (operation === 'clear') {
    collector.reset()
    collector.observer.frame(sessionKey, { type: 'result', subtype: 'success' })
    begin()
  } else {
    unsubscribe()
    unsubscribe = onUsageDispatch({ capture: collector.captureDispatch })
  }
  queue.reset()
  lane.finish('succeeded')
  expect(queue.pending).toBe(false)
  send(request(second, 2)).finish('succeeded')
  expect(queue.count).toBe(1)
})
