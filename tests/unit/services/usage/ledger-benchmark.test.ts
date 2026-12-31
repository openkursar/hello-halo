import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { materializeFact, type UsageContext, type UsageFact } from '../../../../src/main/services/usage/facts'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { hostSource } from '../../../../src/main/services/usage/input-profile'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'

vi.mock('../../../../src/main/foundation/config.service', () => ({ getHaloDir: () => '/unused' }))

it.skipIf(process.env.HALO_BENCH_USAGE !== '1')('measures one year of heavy local recording', () => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-usage-benchmark-'))
  const ledger = createUsageDatabase(join(dir, 'usage.db'))
  const dayMs = 86_400_000
  const start = Date.parse('2026-01-01T00:00:00Z')
  const now = start + dayMs * 364 + 80_000_000
  const query = { period: 'year', timezone: 'UTC', offset: 0 } as const
  const context: UsageContext = { workKind: 'space_chat', trigger: 'user_message', channel: 'desktop', initiator: 'owner' }
  const usage = normalizeUsage({ input: 100, output: 20, cacheRead: 0, cacheCreation: 0 })
  const profiles = process.env.HALO_BENCH_USAGE_PROFILES === '1'
  const writes: number[] = []
  let batch: UsageFact[] = []
  function submit(fact: UsageFact) {
    batch.push(fact)
    if (batch.length < 200) return
    const t0 = performance.now()
    ledger.append(batch)
    writes.push(performance.now() - t0)
    batch = []
  }
  const percentile = (values: number[], fraction: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1]
  function profile(read: () => unknown) {
    return percentile(Array.from({ length: 50 }, () => { const t0 = performance.now(); read(); return performance.now() - t0 }), .95)
  }
  try {
    const t0 = performance.now()
    for (let day = 0; day < 365; day++) {
      for (let i = 0; i < 1_000; i++) {
        const activityId = `activity-${day}-${i}`
        const occurredAt = start + day * dayMs + (i + 10) * 1_000
        const contextForFact = { ...context, workspace: { key: `workspace-${i % 12}`, name: `Workspace ${i % 12}` } }
        const common = { occurredAt, activityId, segmentId: activityId, context: contextForFact }
        submit(materializeFact({ ...common, kind: 'activity_started', eventId: `as:${activityId}`, payload: { acceptedAt: occurredAt } }, occurredAt))
        submit(materializeFact({ ...common, kind: 'segment_started', eventId: `ss:${activityId}`, payload: { engine: 'halo', provenance: 'new', executionId: activityId } }, occurredAt))
        submit(materializeFact({ ...common, kind: 'model_attempt', eventId: `ma:${activityId}#1`, requestId: activityId, attempt: 1, payload: {
          authority: 'sdk', model: { key: `model-${i % 8}` }, startedAt: occurredAt, endedAt: occurredAt + 200,
          firstTokenAt: occurredAt + 50, outcome: 'succeeded', usage,
          inputProfile: profiles ? { version: 1, basis: 'anthropic', estimatorVersion: 1, flags: [], coverage: 'complete',
            categories: [['system', 80], ['user', 20]], sources: [['system', hostSource(1), 80, 0, 80, 0]] } : undefined,
        } }, occurredAt))
        submit(materializeFact({ ...common, kind: 'segment_ended', eventId: `se:${activityId}`, occurredAt: occurredAt + 200, payload: { endedBy: 'completed' } }, occurredAt))
        submit(materializeFact({ ...common, kind: 'activity_ended', eventId: `ae:${activityId}`, occurredAt: occurredAt + 200,
          payload: { executionId: activityId, endedBy: 'completed', outcome: 'succeeded' } }, occurredAt))
      }
    }
    expect(batch).toHaveLength(0)
    const elapsed = performance.now() - t0
    const reads = createUsageQueries(ledger, () => now)
    const details = createUsageDetails(ledger, reads, () => now)
    expect(reads.summary(query).tokens.total).toBe(43_800_000)
    const began = performance.now()
    const sources = details.sources(query)
    const sourceMs = performance.now() - began
    expect(sources.covered).toBe(profiles ? 365000 : 0)
    if (profiles) expect(sources.rows[0].carried).toBe(29_200_000)
    const messageIds = Array.from({ length: 50 }, (_, i) => `activity-${i * 7}-${i}`)
    const messages = () => details.messages({ conversationId: 'sample', messageIds })
    ledger.open().prepare(`INSERT INTO p_message SELECT 'sample', value, value FROM json_each(?)`).run(JSON.stringify(messageIds))
    expect(Object.values(messages()).filter(row => row?.total === 120)).toHaveLength(50)
    console.log('[Usage benchmark]', JSON.stringify({ profiles, sourceMs,
      facts: 1_825_000, bytes: ledger.status().dbBytes, elapsedMs: elapsed, batchP50Ms: percentile(writes, .5), batchP99Ms: percentile(writes, .99),
      summaryP95Ms: profile(() => reads.summary(query)), breakdownP95Ms: profile(() => reads.breakdown({ ...query, by: 'model' })),
      trendP95Ms: profile(() => reads.trend({ ...query, metric: 'tokens' })), activityP95Ms: profile(() => reads.activities(query)),
      filterP95Ms: profile(() => reads.summary({ ...query, models: ['model-0'] })),
      detailP95Ms: profile(() => details.detail({ activityId: 'activity-1-0' })), messagesP95Ms: profile(messages),
    }))
  } finally {
    ledger.close(true)
    rmSync(dir, { recursive: true, force: true })
  }
}, 180_000)
