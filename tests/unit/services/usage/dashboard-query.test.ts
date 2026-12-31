import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { materializeFact, type UsageContext, type UsageFact } from '../../../../src/main/services/usage/facts'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { findUsageAnomalies } from '../../../../src/main/services/usage/query/anomalies'
import type { UsageQuery } from '../../../../src/shared/types/usage'

vi.mock('../../../../src/main/foundation/config.service', () => ({ getHaloDir: () => '/unused' }))

const day = 86_400_000
const at = Date.parse('2026-11-02T12:00:00Z')
const query: UsageQuery = { period: 'week', offset: 0, timezone: 'UTC' }
const context: UsageContext = { workKind: 'automation', trigger: 'schedule', initiator: 'system', channel: 'internal',
  app: { key: 'assistant' }, workspace: { key: 'project' }, team: { key: 'team' } }

function model(id: string, time: number, tokens: number, ctx = context, name = 'chosen'): UsageFact<'model_attempt'> {
  return { ...materializeFact({ kind: 'model_attempt', activityId: id, requestId: id, attempt: 1, eventId: `ma:${id}`,
    occurredAt: time, context: ctx, payload: { authority: 'sdk', model: { key: name }, startedAt: time, firstTokenAt: time,
      endedAt: time, outcome: 'succeeded', usage: normalizeUsage({ input: tokens }) } }, time), tzOffsetMin: 0 }
}
function start(id: string, time: number, ctx = context) {
  return materializeFact({ kind: 'activity_started', activityId: id, eventId: `as:${id}`, occurredAt: time,
    context: ctx, payload: { acceptedAt: time } }, time)
}

describe('dashboard scopes and historical anomalies', () => {
  let ledger: ReturnType<typeof createUsageDatabase>
  beforeEach(() => { ledger = createUsageDatabase(':memory:') })
  afterEach(() => { ledger.close(true) })

  it('counts distinct files across dates, activities and model scopes, including zero-line changes', () => {
    const reads = createUsageQueries(ledger, () => at + 2 * day)
    const change = (activityId: string, id: string, fileKey: string, time: number, added: number) => ({
      ...materializeFact({ activityId, context, kind: 'file_change', eventId: id, occurredAt: time,
        payload: { fileKey, added, removed: 0, method: 'edit' } }, time), tzOffsetMin: 0,
    })
    ledger.append([start('one', at), start('two', at), model('one', at, 5, context, 'one'), model('two', at, 2, context, 'two'),
      change('one', 'f1', 'shared', at, 2), change('one', 'f2', 'shared', at + day, 1), change('two', 'f3', 'shared', at + day, 0),
      change('two', 'f4', 'empty', at + day, 0)])
    expect(reads.summary(query).lines).toEqual({ files: 2, added: 3, removed: 0, coverage: 'partial' })
    expect(reads.summary({ ...query, models: ['one'] }).lines).toMatchObject({ files: 1, added: 3 })
    expect(reads.summary({ ...query, models: ['two'] }).lines).toMatchObject({ files: 2, added: 0 })
    expect(reads.summary({ ...query, workspaceIds: ['absent'] }).lines).toBeNull()
  })

  it('omits missing entities without shrinking the share denominator or hiding unassigned chat', () => {
    const plain: UsageContext = { ...context, workKind: 'space_chat', app: undefined, team: undefined, workspace: undefined }
    ledger.append([start('plain', at, plain), model('plain', at, 7, plain)])
    const reads = createUsageQueries(ledger, () => at)
    for (const by of ['app', 'team', 'workspace'] as const) expect(reads.breakdown({ ...query, by })).toMatchObject({ rows: [], total: 7 })
    expect(reads.breakdown({ ...query, by: 'source' }).rows).toMatchObject([{ key: 'space_chat', tokens: 7 }])
  })

  it('follows the selected models, teams and workspaces until cancellation or a skipped execution breaks the streak', async () => {
    const now = at + 10_000
    const reads = createUsageQueries(ledger, () => now)
    function run(id: string, time: number, outcome: 'failed' | 'cancelled', ctx = context, name = 'chosen') {
      const identity = { activityId: id, segmentId: id, context: ctx }
      ledger.append([start(id, time, ctx), { ...materializeFact({ ...identity, kind: 'segment_started', eventId: `ss:${id}`, occurredAt: time,
        payload: { executionId: id, engine: 'halo', provenance: 'new' } }, time), tzOffsetMin: 0 }, model(id, time, 5, ctx, name),
        materializeFact({ ...identity, kind: 'activity_ended', eventId: `ended:${id}`, occurredAt: time + 1,
          payload: { executionId: id, outcome, endedBy: outcome === 'failed' ? 'error' : 'user_stop' } }, time + 1)])
    }
    const anomalies = (scope: Partial<UsageQuery> = {}) => findUsageAnomalies(reads, { ...query, ...scope }, now)
    for (let i = 0; i < 6; i++) run(`failed-${i}`, at + i * 10, 'failed')
    run('elsewhere', at + 100, 'cancelled', { ...context, team: { key: 'other-team' }, workspace: { key: 'other-space' } }, 'other-model')
    for (const filter of [{ models: ['chosen'] }, { workspaceIds: ['project'] }, { teamIds: ['team'] }]) {
      expect(await anomalies(filter)).toMatchObject([{ type: 'consecutive_failures', count: 6 }])
    }
    ledger.setMeta('evicted_through', at + 21)
    expect(await anomalies({ teamIds: ['team'] })).toEqual([])
    ledger.setMeta('evicted_through', at - 1)
    expect(await anomalies({ teamIds: ['team'] })).toMatchObject([{ type: 'consecutive_failures', count: 6 }])
    expect(await anomalies({ models: ['other-model'] })).toEqual([])
    expect(await anomalies()).toEqual([])
    ledger.append([materializeFact({ kind: 'trigger', eventId: 'skipped', context, occurredAt: at + 120,
      payload: { decision: 'skipped', trigger: 'schedule' } }, at + 120)])
    expect(await anomalies({ teamIds: ['team'] })).toEqual([])
    run('cancelled', at + 200, 'cancelled')
    run('last', at + 300, 'failed')
    expect(await anomalies({ models: ['chosen'] })).toEqual([])
  })

  it.skipIf(process.env.HALO_BENCH_USAGE !== '1')('profiles skewed models and annual tool histograms', () => {
    const first = Date.UTC(2026, 0, 1)
    const now = () => Date.UTC(2026, 11, 31, 23)
    const db = ledger.open()
    db.pragma('temp_store = MEMORY')
    ledger.setMeta('recording_started_at', first)
    db.exec(`INSERT INTO dim(id,kind,key,display_name,deleted,first_seen_at,last_seen_at) VALUES(1,'model','main','main',0,1,1),(2,'model','alt','alt',0,1,1);
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<364999)
      INSERT INTO p_activity(activity_id,execution_seq,accepted_at,first_started_at,ended_at,last_fact_at,work_kind,trigger,app_dim,team_dim,workspace_dim,status,tokens,complete)
      SELECT 'activity-' || i,i,${first}+(i/1000)*86400000+i%1000*1000,${first}+(i/1000)*86400000+i%1000*1000,
        ${first}+(i/1000)*86400000+i%1000*1000+200,${first}+(i/1000)*86400000+i%1000*1000+200,'space_chat','user_message',0,0,1+i%12,'succeeded',120,1 FROM n;
      INSERT INTO p_activity_day(day,activity_id,workspace_dim,occurred_at,started,work_ms) SELECT date(ended_at/1000,'unixepoch'),activity_id,workspace_dim,ended_at,1,200 FROM p_activity;
      INSERT INTO p_model SELECT execution_seq+1,activity_id,activity_id,activity_id,1,0,work_kind,0,0,workspace_dim,CASE WHEN execution_seq%8=0 THEN 2 ELSE 1 END,
        date(ended_at/1000,'unixepoch'),ended_at,1,'succeeded',120,0,'complete',120,first_started_at,NULL,NULL,first_started_at FROM p_activity;
      INSERT INTO p_daily_tokens (day,work_kind,app_dim,team_dim,workspace_dim,model_dim,total,estimated,complete,partial,missing,attempts,retries,failed,
        observations,input,input_known,output,output_known,cache_known,creation_known)
        SELECT day,work_kind,0,0,workspace_dim,model_dim,SUM(tokens),0,COUNT(*),0,0,COUNT(*),0,0,
          COUNT(*),100*COUNT(*),COUNT(*),20*COUNT(*),COUNT(*),COUNT(*),COUNT(*) FROM p_model GROUP BY day,work_kind,workspace_dim,model_dim;
      INSERT INTO p_activity_tokens (day,activity_id,workspace_dim,model_dim,total,estimated,complete,partial,missing,observations,cache_read,cache_known,cache_estimated)
        SELECT day,activity_id,workspace_dim,model_dim,tokens,0,1,0,0,1,0,1,0 FROM p_model;`)
    const reads = createUsageQueries(ledger, now)
    const details = createUsageDetails(ledger, reads, now)
    function sample(name: string, run: () => number, expected: number) {
      expect(run()).toBe(expected)
      const ms = Array.from({ length: 20 }, () => {
        const begin = performance.now(); run(); return performance.now() - begin
      }).sort((a, b) => a - b)
      console.log('[Usage query benchmark]', name, { p50: ms[9], p95: ms[18] })
    }
    for (const period of ['week', 'year'] as const) {
      for (const name of ['main', 'alt']) {
        sample(`${period} ${name}`, () => reads.summary({ ...query, period, models: [name] }).activities.started,
          (period === 'week' ? 4000 : 365000) * (name === 'main' ? 7 : 1) / 8)
      }
    }
    const insert = db.prepare(`INSERT INTO p_daily_call VALUES (?, 'automation', ?, 0, 0, 'builtin', ?, NULL, '', NULL, 8,1,1,0,0,0,0,0,0)`)
    for (const count of [10, 50]) {
      db.transaction(() => {
        for (let i = 0; i < 365; i++) {
          const date = new Date(first + day * i).toISOString().slice(0, 10)
          for (let person = count === 10 ? 1 : 11; person <= count; person++) {
            for (let tool = 1; tool <= 20; tool++) insert.run(date, person, `tool${tool}`)
          }
        }
      })()
      sample(`${count} people, annual tools`, () => details.tools({ ...query, period: 'year', view: 'tools' }).rows.length, 20)
    }
  }, 90_000)

  it.skipIf(process.env.HALO_BENCH_USAGE !== '1')('profiles annual anomaly reads for one hundred active digital humans', async () => {
    const first = Date.UTC(2026, 0, 1)
    const end = first + 364 * day
    const db = ledger.open()
    const insert = db.prepare(`INSERT INTO p_daily_tokens (day,work_kind,app_dim,team_dim,workspace_dim,model_dim,total,estimated,
      complete,partial,missing,attempts,retries,failed) VALUES (?, 'human_chat', ?, 0, 1, 2, 12000, 0, 1, 0, 0, 1, 0, 0)`)
    db.transaction(() => {
      for (let d = 0; d < 364; d++) {
        const date = new Date(first + d * day).toISOString().slice(0, 10)
        for (let app = 1; app <= 100; app++) insert.run(date, app)
      }
    })()
    const reads = createUsageQueries(ledger, () => end)
    const annual = { ...query, period: 'year' as const }
    let yields = 0
    let last = performance.now()
    let longestTurnMs = 0
    let heartbeat: NodeJS.Immediate
    function tick() {
      const now = performance.now()
      longestTurnMs = Math.max(longestTurnMs, now - last)
      last = now; yields++
      heartbeat = setImmediate(tick)
    }
    heartbeat = setImmediate(tick)
    const times = []
    try {
      for (let i = 0; i < 4; i++) {
        const before = performance.now()
        expect(await findUsageAnomalies(reads, annual, end)).toEqual([])
        times.push(performance.now() - before)
      }
    } finally { clearImmediate(heartbeat) }
    expect(yields).toBeGreaterThan(1)
    console.log('[Usage anomaly benchmark]', { elapsedMs: times, longestTurnMs, yields })
  })

  it('keeps daily estimates separate from the baseline and applies model filters before both', async () => {
    const today = at + 22 * day
    const reads = createUsageQueries(ledger, () => today)
    const input = { ...query, period: 'year' as const }
    const estimate = (id: string, time: number, tokens: number) => {
      const fact = model(id, time, tokens, context, 'estimated')
      fact.payload.usage = normalizeUsage({}, { input: tokens })
      return fact
    }
    for (let i = 0; i < 14; i++) ledger.append([model(`base-${i}`, at + i * day, 10_000)])
    ledger.append([estimate('baseline-estimate', at, 100), model('yesterday', today - day, 21_000), estimate('extra', today - day, 300)])
    for (const [models, expected] of [[undefined, { value: 21_300, estimated: 300, p95: 10_100, baselineIncludesEstimates: true }],
      [['chosen'], { value: 21_000, estimated: 0, p95: 10_000, baselineIncludesEstimates: false }]] as const) {
      const rows = await findUsageAnomalies(reads, { ...input, models: models?.slice() }, today)
      expect(rows).toHaveLength(2)
      for (const row of rows) expect(row).toMatchObject({ type: 'token_surge', ...expected })
    }
  })

  it.each(['succeeded', 'failed', 'cancelled'] as const)('does not turn unmetered %s calls into zero-usage baseline days', async outcome => {
    const today = at + 22 * day
    const reads = createUsageQueries(ledger, () => today)
    const anomalies = () => findUsageAnomalies(reads, { ...query, period: 'year' }, today)
    const missing = Array.from({ length: 14 }, (_, i) => {
      const fact = model(`missing-${i}`, at + i * day, 0)
      fact.payload.outcome = outcome
      fact.payload.usage = normalizeUsage()
      return fact
    })
    ledger.append([...missing, model('yesterday', today - day, 20_000)])
    expect(await anomalies()).toEqual([])
    ledger.append(Array.from({ length: 13 }, (_, i) => model(`zero-${i}`, at + i * day, 0)))
    expect(await anomalies()).toEqual([])
    const last = model('total-only', at + 13 * day, 0)
    last.payload.usage = normalizeUsage({ total: 0 })
    ledger.append([last])
    const surges = await anomalies()
    expect(surges).toHaveLength(2)
    for (const row of surges) expect(row).toMatchObject({ type: 'token_surge', p95: 0, value: 20_000, baselineIncludesEstimates: false })
  })

  it('excludes today and gap days, invalidates late measurements, and requires fourteen prior measured days', async () => {
    const today = at + 22 * day
    const reads = createUsageQueries(ledger, () => today)
    const input = { ...query, period: 'year' as const }
    const anomalies = () => findUsageAnomalies(reads, input, today)
    for (let i = 0; i < 13; i++) ledger.append([model(`baseline-${i}`, at + i * day, 10_000)])
    ledger.append([model('yesterday', today - day, 20_001), model('today', today, 90_000)])
    expect(await anomalies()).toEqual([])
    ledger.append([model('late', at + 13 * day, 10_000)])
    const surges = await anomalies()
    expect(surges).toHaveLength(2)
    expect(surges.every(row => row.type === 'token_surge' && row.p95 === 10_000 && row.value === 20_001)).toBe(true)
    ledger.append([model('more-today', today + 1, 100_000)])
    expect(await anomalies()).toEqual(surges)
    ledger.append([materializeFact({ kind: 'recording_gap', eventId: 'lost', occurredAt: today,
      payload: { from: at, to: at, reason: 'overflow', knownLost: null } }, today)])
    expect(await anomalies()).toEqual([])
  })
})
