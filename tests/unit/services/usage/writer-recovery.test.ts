import { statSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { utilityProcess } from 'electron'
import Database from 'better-sqlite3'
import { beforeEach, expect, it, vi } from 'vitest'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { createFactQueue } from '../../../../src/main/services/usage/ledger/queue'
import { createUsageWriter } from '../../../../src/main/services/usage/ledger/writer'
import { materializeFact } from '../../../../src/main/services/usage/facts'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { forkWorker, prepareWorker } from './worker-harness'

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }))
vi.mock('../../../../src/main/services/usage/ledger/write-worker.ts?modulePath', () => ({ default: 'writer' }))

let path: string
const now = Date.now()
const host = { runId: 'same-host', pid: process.pid }
const identity = { activityId: 'a', segmentId: 's', context: { workKind: 'team', trigger: 'user_message', channel: 'desktop',
  initiator: 'owner', team: { key: 'team', name: 'Only local' }, app: { key: 'actor', name: 'Person' } } } as const
const start = materializeFact({ ...identity, kind: 'activity_started', eventId: 'start', payload: { acceptedAt: now } })
const segment = materializeFact({ ...identity, kind: 'segment_started', eventId: 'segment',
  payload: { executionId: 'a', engine: 'halo', provenance: 'new' } })
const request = (n: number) => materializeFact({ ...identity, kind: 'model_attempt', eventId: `request:${n}`, requestId: `r${n}`,
  attempt: 1, payload: { model: { key: 'test' }, authority: 'sdk', startedAt: now, endedAt: now, firstTokenAt: null,
    outcome: 'succeeded', usage: normalizeUsage({ input: 90, output: 0, cacheRead: 0, cacheCreation: 0 }) } })

beforeEach(() => {
  path = join(globalThis.__HALO_TEST_DIR__, 'usage.db')
  vi.mocked(utilityProcess.fork).mockReset().mockImplementation(() => forkWorker(globalThis.__HALO_TEST_DIR__, 'writer'))
})

it.each(['before', 'after'] as const)('keeps a live execution and replays a batch once after a crash %s commit', async fault => {
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => forkWorker(globalThis.__HALO_TEST_DIR__, 'writer', { fault }))
  const writer = createUsageWriter(path, () => {})
  try {
    writer.enqueue(start)
    writer.enqueue(segment)
    for (let i = 0; i < 198; i++) writer.enqueue(request(i))
    await vi.waitFor(() => expect(writer.pending).toBe(0), { timeout: 4500 })
    expect(utilityProcess.fork).toHaveBeenCalledTimes(2)
    await writer.shutdown()
    const db = new Database(path, { readonly: true })
    try {
      expect(db.prepare('SELECT status,tokens FROM p_activity').get()).toEqual({ status: 'running', tokens: 198 * 90 })
      expect(db.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(200)
      expect(db.prepare('SELECT COUNT(*) FROM p_gap').pluck().get()).toBe(0)
    } finally { db.close() }
  } finally { writer.terminate() }
})

it.each(['before', 'after'] as const)('keeps admission bound to its send after a writer crash %s commit', async fault => {
  const ledger = createUsageDatabase(path)
  try {
    ledger.open()
    ledger.setMeta('evicted_through', now - 150_000)
  } finally { ledger.close(true) }
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => forkWorker(globalThis.__HALO_TEST_DIR__, 'writer', { fault }))
  const writer = createUsageWriter(path, () => {})
  const send = (n: number) => {
    const requestId = `rr_${now - 200_000}_00000000-0000-4000-8000-00000000000${n}`
    return materializeFact({ kind: 'model_dispatch', eventId: `md:${requestId}#1#1`, requestId, attempt: 1, dispatch: 1,
      payload: { ...request(n).payload, authority: 'router', route: 'routed', requestIdSource: 'router_minted', startedAt: now - 200_000 } }, now)
  }
  try {
    writer.enqueue(send(1))
    const live = send(2)
    writer.enqueue(live, live.eventId)
    writer.enqueue(send(3))
    for (let i = 0; i < 197; i++) writer.enqueue(request(i))
    await vi.waitFor(() => expect(writer.pending).toBe(0), { timeout: 4500 })
    expect(utilityProcess.fork).toHaveBeenCalledTimes(2)
    await writer.shutdown()
    const db = new Database(path, { readonly: true })
    try {
      expect(db.prepare("SELECT event_id FROM fact WHERE kind='model_dispatch'").pluck().all()).toEqual([live.eventId])
      expect(db.prepare('SELECT SUM(total) FROM p_daily_tokens').pluck().get()).toBe(198 * 90)
    } finally { db.close() }
  } finally { writer.terminate() }
})

it('retires on low disk without polling, then commits the pending batch once when space returns', async () => {
  const changed = vi.fn()
  let stopped!: () => void
  const exit = new Promise<void>(resolve => { stopped = resolve })
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => {
    const child = forkWorker(globalThis.__HALO_TEST_DIR__, 'writer', { fault: 'low-disk' })
    child.once('exit', stopped)
    return child
  })
  const writer = createUsageWriter(path, changed)
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    writer.enqueue(start)
    writer.enqueue(segment)
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(true), { timeout: 3000 })
    expect((await writer.status()).storage?.reason).toBe('low_disk')
    await vi.advanceTimersByTimeAsync(60_000)
    await exit
    await vi.advanceTimersByTimeAsync(120_000)
    expect(utilityProcess.fork).toHaveBeenCalledTimes(1)
    writer.enqueue(request(1))
    vi.useRealTimers()
    await writer.shutdown()
    const db = new Database(path, { readonly: true })
    try {
      expect(db.prepare('SELECT tokens FROM p_activity').pluck().get()).toBe(90)
      expect(db.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(3)
    } finally { db.close() }
  } finally { vi.useRealTimers(); writer.terminate() }
})

it('releases the writer when idle, then resumes the same open activity on the next write', async () => {
  let stopped!: () => void
  const exit = new Promise<void>(resolve => { stopped = resolve })
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => {
    const child = forkWorker(globalThis.__HALO_TEST_DIR__, 'writer')
    child.once('exit', stopped)
    return child
  })
  const writer = createUsageWriter(path, () => {})
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    writer.enqueue(start)
    writer.enqueue(segment)
    expect(utilityProcess.fork).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(writer.pending).toBe(0), { timeout: 3000 })
    await vi.advanceTimersByTimeAsync(60_000)
    await exit
    vi.useRealTimers()
    writer.enqueue(request(1))
    await writer.shutdown()
    expect(utilityProcess.fork).toHaveBeenCalledTimes(2)
    const db = new Database(path, { readonly: true })
    try { expect(db.prepare('SELECT status,tokens FROM p_activity').get()).toEqual({ status: 'running', tokens: 90 }) }
    finally { db.close() }
  } finally { vi.useRealTimers(); writer.terminate() }
})

it('keeps an idle host exclusive, then recovers its interrupted work when the PID is reused', async () => {
  let stopped!: () => void
  const exit = new Promise<void>(resolve => { stopped = resolve })
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => {
    const child = forkWorker(globalThis.__HALO_TEST_DIR__, 'writer')
    child.once('exit', stopped)
    return child
  })
  const first = createUsageWriter(path, () => {})
  const second = createUsageWriter(path, () => {})
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    first.enqueue(start)
    first.enqueue(segment)
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(first.pending).toBe(0), { timeout: 3000 })
    await expect(second.snapshot()).rejects.toThrow('USAGE_LEDGER_BUSY')
    expect(statSync(`${path}.writer`).size).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    await exit
    vi.useRealTimers()
    await expect(second.snapshot()).rejects.toThrow('USAGE_LEDGER_BUSY')
    await first.shutdown()
    await vi.waitFor(async () => expect((await second.snapshot()).status.recording).toBe('on'))
    await second.shutdown()
    const db = new Database(path, { readonly: true })
    try {
      expect(db.prepare('SELECT status FROM p_activity').pluck().get()).toBe('unknown')
      expect(db.prepare('SELECT COUNT(*) FROM p_gap').pluck().get()).toBe(1)
    } finally { db.close() }
  } finally { vi.useRealTimers(); first.terminate(); second.terminate() }
})

it('admits only one process racing to initialize the same empty ledger', async () => {
  const dir = globalThis.__HALO_TEST_DIR__
  const entry = prepareWorker(dir, 'writer')
  const workers = [forkWorker(dir, 'writer', {}, entry), forkWorker(dir, 'writer', {}, entry)]
  const exited = workers.map(worker => new Promise<void>(resolve => worker.once('exit', () => resolve())))
  try {
    const replies = await Promise.all(workers.map((worker, id) => new Promise<{ error?: string; result?: unknown }>(resolve => {
      worker.once('message', resolve)
      worker.postMessage({ id, database: path, host, method: 'open', input: undefined })
    })))
    expect(replies.filter(reply => reply.result)).toHaveLength(1)
    expect(replies.filter(reply => reply.error).map(reply => reply.error)).toEqual(['USAGE_LEDGER_BUSY'])
  } finally {
    for (const worker of workers) worker.kill()
    await Promise.all(exited)
  }
})

it('checks the replacement generation after losing its ACK and never replays old work', async () => {
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => forkWorker(globalThis.__HALO_TEST_DIR__, 'writer', { fault: 'clear' }))
  const writer = createUsageWriter(path, () => {})
  try {
    const before = await writer.snapshot()
    writer.enqueue(start)
    const clear = writer.clear(async () => {}, () => {})
    writer.enqueue(segment)
    await clear
    const after = await writer.snapshot()
    expect(after.ledgerId).not.toBe(before.ledgerId)
    writer.enqueue(request(2))
    await writer.shutdown()
    const db = new Database(path, { readonly: true })
    try { expect(db.prepare('SELECT event_id FROM fact').pluck().all()).toEqual(['request:2']) }
    finally { db.close() }
  } finally { writer.terminate() }
})

it('retains pending work on a busy clear and makes a later deletion sticky', async () => {
  const writer = createUsageWriter(path, () => {})
  try {
    const before = await writer.snapshot()
    const reader = new Database(path, { readonly: true })
    try {
      reader.exec('BEGIN; SELECT * FROM dim')
      writer.enqueue(start)
      await expect(writer.clear(async () => {}, () => {})).rejects.toThrow('USAGE_LEDGER_BUSY')
      expect((await writer.snapshot()).ledgerId).toBe(before.ledgerId)
    } finally { reader.close() }
    await writer.markDeleted('team', ['team'])
    writer.enqueue(request(1))
    await writer.shutdown()
    const db = new Database(path, { readonly: true })
    try {
      expect(db.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(2)
      expect(db.prepare("SELECT deleted,display_name FROM dim WHERE kind='team'").get()).toEqual({ deleted: 1, display_name: null })
      expect(db.prepare('SELECT context FROM fact').pluck().all().join()).not.toMatch(/Only local|Person/)
      expect(start.context?.team?.name).toBe('Only local')
    } finally { db.close() }
  } finally { writer.terminate() }
})

it('binds permission to the currently stored label, including changes with identical text', () => {
  const ledger = createUsageDatabase(path)
  try {
    const db = ledger.open()
    const labels = () => db.prepare("SELECT kind, display_name, exportable FROM dim WHERE kind IN ('team', 'app') ORDER BY kind").raw().all()
    const named = { ...identity.context, team: { ...identity.context.team, formal: true }, app: { ...identity.context.app, localOnly: false } }
    ledger.append([{ ...start, context: named, occurredAt: now }])
    expect(labels()).toEqual([['app', 'Person', 1], ['team', 'Only local', 1]])
    ledger.append([{ ...request(1), occurredAt: now + 1, context: { ...identity.context, team: { key: 'team' }, app: { key: 'actor' } } }])
    expect(labels()).toEqual([['app', 'Person', 1], ['team', 'Only local', 1]])
    ledger.append([{ ...request(2), occurredAt: now + 2, context: { ...identity.context, app: { ...identity.context.app, localOnly: true } } }])
    ledger.append([{ ...request(3), occurredAt: now + 1, context: named }])
    expect(labels()).toEqual([['app', 'Person', 0], ['team', 'Only local', 0]])
    ledger.append([{ ...request(4), occurredAt: now + 3, context: { ...named, team: { ...named.team, name: 'Verified' } } }])
    expect(labels()).toEqual([['app', 'Person', 1], ['team', 'Verified', 1]])
    ledger.markDeleted('team', ['team'], true)
    expect(labels()[1]).toEqual(['team', null, 0])
  } finally { ledger.close(true) }
})

it('resumes an interrupted projection page and catches newer receipts without settling the current host', async () => {
  let db = createUsageDatabase(path, Date.now, undefined, host)
  try {
    db.append([start, segment, ...Array.from({ length: 560 }, (_, i) => request(i))])
    expect(db.open().pragma('auto_vacuum', { simple: true })).toBe(2)
    db.setMeta('projection_version', 0)
    db.close(false)
    db.open()
    await yieldToLoop()
    expect(db.getMeta('rebuild_at')).toBe('500')
    db.append([request(560)])
    db.close(false)
    db = createUsageDatabase(path, Date.now, undefined, host)
    db.open()
    expect(db.getMeta('rebuild_at')).toBe('500')
    await vi.waitFor(() => expect(db.ready).toBe(true))
    expect(db.open().prepare('SELECT status,tokens FROM p_activity').get()).toEqual({ status: 'running', tokens: 561 * 90 })
    const other = createUsageDatabase(path, Date.now, undefined, { runId: 'another-host', pid: process.pid })
    try { expect(other.open).toThrow('USAGE_LEDGER_BUSY') } finally { other.close(false) }
  } finally { db.close(true) }
})

it('does not transfer a recording gap to a newer grant or disclose previously unlicensed loss', () => {
  const queue = createFactQueue()
  const stamp = { target: 'fixture', generation: 'one', policy: 'base', revisions: false, profiles: false }
  queue.lose('invalid_fact', now, stamp)
  queue.lose('invalid_fact', now + 1, { ...stamp, generation: 'two' })
  queue.lose('queue_overflow', now)
  queue.lose('queue_overflow', now + 1, stamp)
  queue.lose('profile_overflow', now, stamp)
  expect(queue.batch().facts.map(fact => fact.telemetry)).toEqual([undefined, undefined, stamp])
})

it('bounds queued plus unacknowledged encoded bytes and reports lost facts by reason', () => {
  const queue = createFactQueue()
  const large = { ...identity.context, team: { key: 'team', name: '界'.repeat(256) } }
  for (let i = 0; i < 200; i++) queue.admit({ ...request(i), context: large })
  const first = queue.batch()
  for (let i = 200; i < 5000; i++) queue.admit({ ...request(i), context: large })
  queue.admit({ ...request(5001), eventId: 'x'.repeat(1025) })
  expect(queue.batch()).toEqual(first)
  expect(queue.count).toBeLessThan(5000)
  expect(queue.bytes).toBeLessThanOrEqual(8 * 1024 * 1024)
  let accepted = 0
  const lost = new Map<string, number | null>()
  while (queue.pending) {
    const batch = queue.batch()
    expect(batch.facts.length).toBeLessThanOrEqual(200)
    expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(256 * 1024)
    for (const fact of batch.facts) {
      if (fact.kind === 'recording_gap') lost.set(fact.payload.reason, fact.payload.knownLost)
      else accepted++
    }
    queue.settle()
  }
  expect(lost.get('queue_overflow')).toBe(5000 - accepted)
  expect(lost.get('invalid_fact')).toBe(1)
  expect(queue.bytes).toBe(0)
})
