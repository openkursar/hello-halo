import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { materializeFact, type UsageContext } from '../../../../src/main/services/usage/facts'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { createEviction } from '../../../../src/main/services/usage/ledger/eviction'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { runSummary } from '../../../../src/main/services/usage/query/run-summary'
import { reviewUsage, workActivities, workPage } from '../../../../src/main/services/usage/query/work'

const now = Date.UTC(2026, 0, 15, 12)
const query = { period: 'week', offset: 0, timezone: 'UTC' } as const
const run: UsageContext = { workKind: 'automation', runId: 'one', channel: 'desktop', initiator: 'owner', trigger: 'manual' }
const review: UsageContext = { workKind: 'space_chat', channel: 'desktop', initiator: 'owner', trigger: 'user_message',
  workspace: { key: 'space' }, conversationId: 'chat', feature: 'code_review' }
const team: UsageContext = { ...run, workKind: 'team', team: { key: 'studio' }, app: { key: 'a', name: 'Alex' }, epochId: 'task' }
const lookup = { spaceId: 'space', conversationId: 'chat' }
const reply: UsageContext = { ...review, feature: undefined, initiator: 'ai', trigger: 'conversation_send' }
const followUp: UsageContext = { ...review, feature: undefined }

function activity(id: string, context: UsageContext, input: number, count = 1, at = now) {
  const fields = { activityId: id, segmentId: id, context }
  return [
    materializeFact({ ...fields, kind: 'activity_started', eventId: `a:${id}`, payload: { acceptedAt: at } }, at, 'UTC'),
    materializeFact({ ...fields, kind: 'segment_started', eventId: `s:${id}`, payload: { engine: 'halo', executionId: id, provenance: 'new' } }, at, 'UTC'),
    ...Array.from({ length: count }, (_, index) => materializeFact({ ...fields, kind: 'model_attempt', eventId: `m:${id}:${index}`,
      requestId: `${id}:${index}`, attempt: 1, payload: { model: { key: 'model' }, authority: 'sdk', outcome: 'succeeded', startedAt: at,
        endedAt: at + 1, firstTokenAt: null, usage: normalizeUsage({ input, output: 0, cacheRead: 0, cacheCreation: 0 }) } }, at + 1, 'UTC')),
    materializeFact({ ...fields, kind: 'segment_ended', eventId: `e:${id}`, payload: { endedBy: 'completed' } }, at + 2, 'UTC'),
    materializeFact({ ...fields, kind: 'activity_ended', eventId: `end:${id}`, payload: { executionId: id, outcome: 'succeeded', endedBy: 'completed' } }, at + 3, 'UTC'),
  ]
}

describe('usage remaining after capacity cleanup', () => {
  let ledger: ReturnType<typeof createUsageDatabase>
  beforeEach(() => { ledger = createUsageDatabase(':memory:', () => now + 1000) })
  afterEach(() => ledger.close(true))

  it('distinguishes a removed last delegate from a loss of the run itself, even for measured zero', () => {
    ledger.append([...activity('run:one', run, 0), ...activity('child', { ...team, parentActivityId: 'run:one' }, 20, 1, now + 10)])
    const db = ledger.open()
    expect(createEviction(db)(now + 600000).removed).toBe(5)
    const result = runSummary(db, { runId: 'one' })!
    expect(result.own).toMatchObject({ total: 0, coverage: 'complete' })
    expect(result.includingDelegates).toMatchObject({ total: 0, coverage: 'partial' })
    const reads = createUsageQueries(ledger, () => now + 1000)
    expect(createUsageDetails(ledger, reads).detail({ activityId: 'run:one' })).toMatchObject({
      archived: false, tokens: result.own, includingDelegates: result.includingDelegates,
    })
    expect(reads.activities(query).rows).toMatchObject([{ activityId: 'run:one', coverage: 'complete' }])
  })

  it('recognizes a resumed run with no surviving archive segments and marks both totals partial', () => {
    ledger.append(activity('run:one', run, 40))
    const db = ledger.open()
    expect(createEviction(db)(now + 600000).removed).toBe(5)
    const later = now + 700000
    const resume = materializeFact({ context: run, activityId: 'run:one', kind: 'activity_resumed', eventId: 'resume',
      payload: { executionId: 'resumed', acceptedAt: later } }, later, 'UTC')
    const resumed = activity('resumed', run, 12, 1, later).slice(1).map(row => ({ ...row, activityId: 'run:one' }))
    ledger.append([resume, ...resumed, ...activity('member', { ...team, parentActivityId: 'run:one' }, 7, 1, later)])
    const result = runSummary(db, { runId: 'one' })!
    expect(result).toMatchObject({ own: { total: 12, coverage: 'partial' }, includingDelegates: { total: 19, coverage: 'partial' } })
    const reads = createUsageQueries(ledger, () => later + 1000)
    expect(createUsageDetails(ledger, reads).detail({ activityId: 'run:one' })).toMatchObject({
      archived: true, tokens: result.own, includingDelegates: result.includingDelegates,
    })
    expect(reads.activities({ ...query, source: 'automation' }).rows).toMatchObject([{ tokens: 12, coverage: 'partial' }])
  })

  it('marks only the affected activity, member and work when a non-representative turn loses receipts', () => {
    ledger.append([...activity('first', team, 50, 1, now + 100), ...activity('fragment', { ...team, app: { key: 'b', name: 'Blair' } }, 1, 220),
      ...activity('other', { ...team, epochId: 'other' }, 7, 1, now + 200)])
    const db = ledger.open()
    const reads = createUsageQueries(ledger, () => now + 1000)
    expect(createEviction(db)(now + 600000).more).toBe(true)
    const remaining = createUsageDetails(ledger, reads).detail({ activityId: 'fragment' })!
    expect(remaining.tokens.coverage).toBe('partial')
    expect(remaining.tokens.total).toBeGreaterThan(0)
    expect(remaining.tokens.total).toBeLessThan(220)
    for (const scope of [query, { ...query, models: ['model'] }, { ...query, bucket: '2026-01-15' }]) {
      expect(workPage(reads, scope).rows).toMatchObject([
        { activityId: 'first', coverage: 'partial', total: 50 + remaining.tokens.total }, { activityId: 'other', coverage: 'complete' },
      ])
      expect(workActivities(reads, { ...scope, activityId: 'first' })).toMatchObject({ total: { coverage: 'partial' },
        rows: [{ activityId: 'first', coverage: 'complete' }, { activityId: 'fragment', coverage: 'partial' }],
        contributors: [{ name: 'Alex', coverage: 'complete' }, { name: 'Blair', coverage: 'partial' }],
      })
    }
    for (const scope of [query, { ...query, sort: 'tokens' as const }, { ...query, models: ['model'], status: 'succeeded' as const }]) {
      expect(reads.activities(scope).rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ activityId: 'fragment', coverage: 'partial' }), expect.objectContaining({ activityId: 'other', coverage: 'complete' }),
      ]))
    }
    expect(workPage(reads, { ...query, appIds: ['a'] }).rows.every(row => row.coverage === 'complete')).toBe(true)
  })

  it('retains the first user boundary when the review survives its report and the following user turn', () => {
    ledger.append([...activity('review', review, 20, 1, now - 200000), ...activity('member', { ...team, parentActivityId: 'review' }, 5, 1, now - 180000),
      ...activity('report', reply, 10, 1, now - 160000), ...activity('later', followUp, 70, 1, now - 130000),
      ...activity('unrelated', reply, 90, 1, now - 110000)])
    const db = ledger.open()
    expect(reviewUsage(db, lookup)).toMatchObject({ own: { total: 30, coverage: 'complete' }, includingDelegates: { total: 35, coverage: 'complete' } })
    expect(createEviction(db)(now).removed).toBe(15)
    expect(reviewUsage(db, lookup)).toMatchObject({ own: { total: 20, coverage: 'partial' }, includingDelegates: { total: 20, coverage: 'partial' }, endedAt: null })
    expect(createUsageDetails(ledger, createUsageQueries(ledger)).detail({ activityId: 'review' })?.tokens.coverage).toBe('complete')
    createEviction(db)(now + 600000)
    expect(reviewUsage(db, lookup)).toBeNull()
    expect(db.prepare('SELECT COUNT(*) FROM usage_review_loss').pluck().get()).toBe(0)
  })

  it('preserves a complete review if only an unrelated user boundary and later replies disappear', () => {
    ledger.append([...activity('review', review, 20, 1, now - 100000), ...activity('report', reply, 10, 1, now - 90000),
      ...activity('later', followUp, 70, 1, now - 200000), ...activity('other', reply, 90, 1, now - 160000),
      ...activity('last', reply, 110, 1, now - 10000), ...activity('elsewhere', { ...reply, workspace: { key: 'other' } }, 15, 1, now - 210000)])
    const db = ledger.open()
    const before = reviewUsage(db, lookup)
    expect(before).toMatchObject({ own: { total: 30, coverage: 'complete' }, endedAt: now - 90000 + 3 })
    expect(createEviction(db)(now).removed).toBe(15)
    expect(reviewUsage(db, lookup)).toEqual(before)
  })

  it('remembers collaborators of an evicted continuation without affecting the initial activity', () => {
    ledger.append([...activity('review', review, 20, 1, now - 10000), ...activity('report', reply, 10, 1, now - 140000),
      ...activity('member', { ...team, parentActivityId: 'report' }, 5, 1, now - 150000)])
    const db = ledger.open()
    expect(createEviction(db)(now).removed).toBe(10)
    expect(reviewUsage(db, lookup)).toMatchObject({ own: { total: 20, coverage: 'partial' }, includingDelegates: { total: 20, coverage: 'partial' }, endedAt: null })
    expect(createUsageDetails(ledger, createUsageQueries(ledger)).detail({ activityId: 'review' })?.includingDelegates).toBeUndefined()
  })

  it('keeps review follow-ups in scope, but excludes the next user turn and distinguishes delegate loss', () => {
    ledger.append([...activity('review', review, 20), ...activity('report', reply, 10), ...activity('later', followUp, 90)])
    const db = ledger.open()
    const lose = db.prepare('INSERT INTO usage_history_loss VALUES (?, ?, ?)')
    lose.run('later', 1, 1)
    expect(reviewUsage(db, lookup)).toMatchObject({ own: { total: 30, coverage: 'complete' }, includingDelegates: undefined })
    lose.run('review', 0, 1)
    expect(reviewUsage(db, lookup)).toMatchObject({ own: { total: 30, coverage: 'complete' }, includingDelegates: { total: 30, coverage: 'partial' } })
    lose.run('report', 1, 0)
    expect(reviewUsage(db, lookup)).toMatchObject({ own: { total: 30, coverage: 'partial' }, includingDelegates: { total: 30, coverage: 'partial' } })
  })

  it('counts each review activity once even across cycles, and bounds a wide collaborator tree', () => {
    ledger.append([...activity('review', review, 20), ...activity('report', { ...reply, parentActivityId: 'review' }, 10),
      ...activity('member', { ...team, parentActivityId: 'report' }, 5, 1, now + 100)])
    const db = ledger.open()
    db.exec("UPDATE p_activity SET parent_activity='member' WHERE activity_id='review'")
    expect(reviewUsage(db, lookup)).toMatchObject({ own: { total: 30, coverage: 'complete' },
      includingDelegates: { total: 35, coverage: 'complete' }, endedAt: now + 103 })
    db.exec(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < 3000)
      INSERT INTO p_activity(activity_id,execution_seq,accepted_at,last_fact_at,work_kind,trigger,app_dim,team_dim,workspace_dim,status,tokens,complete,parent_activity)
      SELECT 'delegate-'||i,i,0,i,'team','team_dispatch',0,0,0,'succeeded',1,1,'member' FROM seq`)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(reviewUsage(db, lookup)).toMatchObject({ own: { total: 30, coverage: 'complete' },
        includingDelegates: { total: 35 + 2045, coverage: 'partial' }, endedAt: null })
      expect(warn).toHaveBeenCalledTimes(1)
    } finally { warn.mockRestore() }
  })

  it('does not report archived collaborator receipts as a complete family or confuse missing data with zero', () => {
    ledger.append([...activity('run:one', run, 20), ...activity('child', { ...team, parentActivityId: 'run:one' }, 10),
      ...activity('review', review, 75), ...activity('reviewer', { ...team, parentActivityId: 'review' }, 5)])
    const db = ledger.open()
    db.exec("INSERT INTO archive_segment VALUES ('child'), ('reviewer')")
    expect(runSummary(db, { runId: 'one' })).toMatchObject({ own: { total: 20, coverage: 'complete' }, includingDelegates: { total: 30, coverage: 'partial' } })
    expect(reviewUsage(db, lookup)).toMatchObject({ own: { total: 75, coverage: 'complete' }, includingDelegates: { total: 80, coverage: 'partial' } })
    db.exec("INSERT INTO usage_history_loss VALUES ('run:one', 1, 0); UPDATE p_activity SET complete = 0, tokens = 0 WHERE activity_id = 'run:one'")
    expect(runSummary(db, { runId: 'one' })).toMatchObject({ own: { coverage: 'none' }, includingDelegates: { total: 10, coverage: 'partial' } })
  })
})
