import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { materializeFact, type UsageContext } from '../../../../src/main/services/usage/facts'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { runSummary } from '../../../../src/main/services/usage/query/run-summary'

const now = Date.parse('2026-01-02T12:00:00Z')
const run = { runId: 'one' }
const root = 'run:one'
const context: UsageContext = { workKind: 'automation', trigger: 'manual', channel: 'desktop', initiator: 'owner', ...run }

function activity(activityId: string, input: number, parentActivityId?: string) {
  const identity = { activityId, segmentId: activityId, context: parentActivityId ? { ...context, parentActivityId, workKind: 'team' as const } : context }
  return [
    materializeFact({ ...identity, eventId: `start:${activityId}`, kind: 'activity_started', payload: { acceptedAt: now } }, now),
    materializeFact({ ...identity, eventId: `part:${activityId}`, kind: 'segment_started', payload: { executionId: activityId, engine: 'halo', provenance: 'new' } }, now),
    materializeFact({ ...identity, eventId: `attempt:${activityId}`, requestId: activityId, attempt: 1, kind: 'model_attempt',
      payload: { authority: 'sdk', model: { key: 'm' }, outcome: 'succeeded', startedAt: now, endedAt: now + 2, firstTokenAt: null,
        usage: normalizeUsage({ input, output: 0, cacheRead: 0, cacheCreation: 0 }) } }, now + 2),
    materializeFact({ ...identity, eventId: `end:${activityId}`, kind: 'activity_ended', payload: { executionId: activityId, outcome: 'succeeded', endedBy: 'completed' } }, now + 3),
  ]
}

describe('run summary', () => {
  let ledger: ReturnType<typeof createUsageDatabase>
  beforeEach(() => { ledger = createUsageDatabase(':memory:', () => now + 10) })
  afterEach(() => { ledger.close(true); vi.restoreAllMocks() })

  it('agrees with detail for nested collaborators, without reading requests, files, or timings', () => {
    ledger.append([...activity(root, 100), ...activity('child', 10, root), ...activity('grandchild', 5, 'child'), ...activity('run:other', 900)])
    const db = ledger.open()
    const detail = createUsageDetails(ledger, createUsageQueries(ledger)).detail({ activityId: root })!
    const prepare = vi.spyOn(db, 'prepare')
    const result = runSummary(db, run)
    expect(result).toEqual({ status: 'succeeded', own: { total: 100, estimated: 0, coverage: 'complete' },
      includingDelegates: { total: 115, estimated: 0, coverage: 'complete' } })
    expect(detail.tokens).toMatchObject(result!.own)
    expect(detail.includingDelegates).toEqual(result!.includingDelegates)
    expect(prepare.mock.calls.map(([sql]) => sql).join(' ')).not.toMatch(/\b(fact|p_model|p_activity_time|p_daily_file|dim)\b/)
  })

  it('marks the count partial even when only a segment of the run was archived', () => {
    ledger.append(activity(root, 150))
    const db = ledger.open()
    db.prepare('INSERT INTO archive_segment(segment_id) VALUES (?)').run(root)
    expect(runSummary(db, run)?.own).toEqual({ total: 150, estimated: 0, coverage: 'partial' })
  })

  it('preserves measured zero, rejects invalid identifiers and never treats a missing run as zero', () => {
    ledger.append(activity(root, 0))
    const db = ledger.open()
    expect(runSummary(db, run)).toEqual({ status: 'succeeded', own: { total: 0, estimated: 0, coverage: 'complete' } })
    expect(runSummary(db, { runId: 'unrelated' })).toBeNull()
    expect(() => runSummary(db, { runId: '' })).toThrow(/Invalid usage/)
    expect(() => runSummary(db, { runId: 'a'.repeat(257) })).toThrow(/Invalid usage/)
  })

  it('does not double-count cycles or present a bounded prefix as complete', () => {
    ledger.append([...activity(root, 10), ...activity('child', 5, root)])
    const db = ledger.open()
    db.prepare('UPDATE p_activity SET parent_activity = ? WHERE activity_id = ?').run('child', root)
    expect(runSummary(db, run)?.includingDelegates?.total).toBe(15)
    db.exec(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < 3000)
      INSERT INTO p_activity(activity_id,execution_seq,accepted_at,last_fact_at,work_kind,trigger,app_dim,team_dim,workspace_dim,status,tokens,complete,parent_activity)
      SELECT 'member-'||i,i,0,i,'team','team_dispatch',0,0,0,'succeeded',1,1,'run:one' FROM seq`)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = runSummary(db, run)
    expect(result?.own.total).toBe(10)
    expect(result?.includingDelegates?.coverage).toBe('partial')
    expect(result?.includingDelegates?.total).toBeLessThan(3015)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
