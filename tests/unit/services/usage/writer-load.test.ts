import { join } from 'node:path'
import { statSync } from 'node:fs'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as wait } from 'node:timers/promises'
import { serialize } from 'node:v8'
import Database from 'better-sqlite3'
import { utilityProcess } from 'electron'
import { expect, it, vi } from 'vitest'
import { materializeFact, type UsageFact } from '../../../../src/main/services/usage/facts'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageWriter } from '../../../../src/main/services/usage/ledger/writer'
import { forkWorker, prepareWorker } from './worker-harness'

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }))
vi.mock('../../../../src/main/services/usage/ledger/write-worker.ts?modulePath', () => ({ default: 'writer' }))

function* work(concurrency: number, rounds: number, profiles: boolean): Generator<UsageFact> {
  const now = Date.now() - 100_000
  const actors = Array.from({ length: concurrency }, (_, i) => ({ activityId: `activity-${i}`, segmentId: `segment-${i}`,
    context: { workKind: 'team', channel: 'desktop', trigger: 'user_message', initiator: 'owner', conversationId: `conversation-${i}`,
      team: { key: 'team' }, app: { key: `app-${i}` }, epochId: 'epoch' } } as const))
  for (const a of actors) {
    yield materializeFact({ ...a, kind: 'activity_started', eventId: `as:${a.activityId}`, payload: { acceptedAt: now } }, now)
    yield materializeFact({ ...a, kind: 'segment_started', eventId: `ss:${a.activityId}`,
      payload: { executionId: a.activityId, engine: 'halo', provenance: 'new' } }, now)
  }
  for (let n = 0; n < rounds; n++) for (const [i, a] of actors.entries()) {
    const requestId = `rq_${i}_${n}`
    const startedAt = now + n * 10
    const endedAt = startedAt + 5
    const id = { requestId, attempt: 1 }
    const payload = { startedAt, firstTokenAt: startedAt + 2, endedAt, outcome: 'succeeded' as const,
      usage: normalizeUsage({ input: 90, output: 0, cacheRead: 0, cacheCreation: 0 }) }
    yield materializeFact({ ...id, kind: 'model_dispatch', dispatch: 1, eventId: `md:${requestId}#1#1`,
      payload: { ...payload, model: { key: 'A' }, authority: 'router', requestIdSource: 'sdk_header' } }, endedAt)
    yield materializeFact({ ...id, ...a, kind: 'model_attempt', eventId: `ma:${requestId}#1`,
      payload: { ...payload, model: { key: 'B' }, authority: 'sdk', purpose: 'compact', inputProfile: profiles ? {
        version: 1, basis: 'openai', estimatorVersion: 1, categories: [['tool_result', 90]], coverage: 'complete', flags: [],
        sources: [['tool_result', 'read', 90, n ? 90 : 0, n ? 0 : 90, 0]],
      } : undefined } }, endedAt)
    yield materializeFact({ ...id, ...a, kind: 'tool_call', eventId: `tc:${requestId}`, toolCallId: `tool-${n}`,
      payload: { tool: { key: 'Read' }, toolKind: 'builtin', ownership: 'halo_builtin', startedAt: endedAt, requestedAt: endedAt,
        endedAt: endedAt + 3, outcome: 'succeeded', excludedFromTotal: false } }, endedAt + 3)
  }
  for (const a of actors) {
    yield materializeFact({ ...a, kind: 'segment_ended', eventId: `se:${a.activityId}`, payload: { endedBy: 'completed' } }, now + rounds * 10)
    yield materializeFact({ ...a, kind: 'activity_ended', eventId: `ae:${a.activityId}`,
      payload: { executionId: a.activityId, endedBy: 'completed', outcome: 'succeeded' } }, now + rounds * 10)
  }
}

const loads = [
  { concurrency: 30, profiles: false, rounds: 500, delay: 0 },
  { concurrency: 30, profiles: true, rounds: 500, delay: 0 },
  { concurrency: 30, profiles: true, rounds: 1000, delay: 0 },
  { concurrency: 60, profiles: true, rounds: 500, delay: 285 },
  { concurrency: 60, profiles: true, rounds: 500, delay: 570 },
]

it.skipIf(process.env.HALO_BENCH_USAGE_WRITER !== '1').each(loads)('measures isolated writer $concurrency × $rounds, profiles=$profiles, delay=$delay',
  async ({ concurrency, profiles, rounds, delay }) => {
    const dir = globalThis.__HALO_TEST_DIR__
    const path = join(dir, 'usage.db')
    const file = prepareWorker(dir, 'writer')
    const workerMs: number[] = []
    let outstanding = 0, maxInFlight = 0, batches = 0, wireBytes = 0, largest = 0, childRss = 0, childCpu = 0
    let peakCount = 0, peakBytes = 0, peakRss = 0, worstAdmission = 0, submitted = 0, firstCommit = 0
    let resumed = 0, backlog = 0, caughtUp = 0
    const writer = createUsageWriter(path, () => {})
    vi.mocked(utilityProcess.fork).mockImplementationOnce(() => forkWorker(dir, 'writer', {
      delay, observed(job) {
        if (job.method !== 'append') return
        batches++
        maxInFlight = Math.max(maxInFlight, ++outstanding)
        const size = serialize(job).length
        largest = Math.max(largest, size)
        wireBytes += size
      }, response(reply) {
        if (!reply.rss) return
        outstanding--
        childRss = Math.max(childRss, reply.rss)
        childCpu += reply.cpu
        workerMs.push(reply.elapsed)
        firstCommit ||= performance.now() - start
        if (delay && workerMs.length === 5) { resumed = performance.now(); backlog = writer.pending }
        if (resumed && !caughtUp && writer.pending < 500) caughtUp = performance.now() - resumed
      },
    }, file))
    const loop = monitorEventLoopDelay({ resolution: 1 })
    loop.enable()
    const start = performance.now()
    const cpu = process.cpuUsage()
    try {
      for (const fact of work(concurrency, rounds, profiles)) {
        const began = performance.now()
        writer.enqueue(fact)
        worstAdmission = Math.max(worstAdmission, performance.now() - began)
        peakCount = Math.max(peakCount, writer.pending)
        peakBytes = Math.max(peakBytes, writer.bytes)
        // Maintain the same rate after the stall; the producer never waits on a write receipt.
        if (++submitted % 120 === 0) { peakRss = Math.max(peakRss, process.memoryUsage.rss()); await wait(35) }
      }
      const live = await writer.status()
      const wal = statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0
      await writer.shutdown()
      const elapsed = performance.now() - start
      const usage = process.cpuUsage(cpu)
      loop.disable()
      const db = new Database(path, { readonly: true, fileMustExist: true })
      try {
        const count = db.prepare('SELECT COUNT(*) FROM p_model WHERE counted=1').pluck().get()
        const facts = db.prepare('SELECT COUNT(*) FROM fact').pluck().get()
        const gaps = db.prepare('SELECT COUNT(*) FROM p_gap').pluck().get()
        workerMs.sort((a, b) => a - b)
        console.log('[Usage writer benchmark]', JSON.stringify({ node: process.version, concurrency, rounds, delay, profiles,
          submitted, facts, count, gaps, peakCount, peakBytes, maxInFlight, largest, wireBytes, batches, firstCommit, elapsed,
          loopMs: [loop.percentile(95), loop.percentile(99), loop.max].map(n => n / 1e6), worstAdmission,
          peakRss, childRss, cpuMs: (usage.system + usage.user) / 1000, childCpuMs: childCpu / 1000,
          writerP99: workerMs[Math.ceil(workerMs.length * .99) - 1], writerMax: workerMs.at(-1),
          liveBytes: live.dbBytes, wal, bytes: statSync(path).size, backlog, caughtUp }))
        expect(maxInFlight).toBe(1)
        expect(largest).toBeLessThanOrEqual(256 * 1024)
        expect(peakCount).toBeLessThanOrEqual(5000)
        expect(peakBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
        if (delay === 570) { expect(gaps).toBeGreaterThan(0); expect(caughtUp).toBeGreaterThan(0) }
        if (!delay) { expect(facts).toBe(submitted); expect(count).toBe(concurrency * rounds); expect(gaps).toBe(0) }
      } finally { db.close() }
    } finally { loop.disable(); writer.terminate() }
  }, 120_000)
