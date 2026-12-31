import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { materializeFact, type UsageContext } from '../../../../src/main/services/usage/facts'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { csvCell, planUsageCsv, usageCsvLines } from '../../../../src/main/services/usage/query/csv'

vi.mock('../../../../src/main/foundation/config.service', () => ({ getHaloDir: () => '/unused' }))

const at = Date.parse('2026-11-17T14:00:00Z')
const usageContext = { workKind: 'space_chat', trigger: 'user_message', initiator: 'owner', channel: 'desktop',
  conversationId: 'c', workspace: { key: 'w', name: 'Project' } } satisfies UsageContext
const identity = { activityId: 'a', segmentId: 's', occurredAt: at, context: usageContext }
const period = { period: 'week', offset: 0, timezone: 'UTC' } as const
const start = materializeFact({ ...identity, kind: 'activity_started', eventId: 'as:a', payload: { acceptedAt: at } }, at)
const segment = materializeFact({ ...identity, kind: 'segment_started', eventId: 'ss:s', payload: { executionId: 's', engine: 'halo', provenance: 'new' } }, at)
const link = materializeFact({ ...identity, kind: 'activity_linked', eventId: 'link:s:m', payload: { conversationId: 'c', messageId: 'm' } }, at)
const sdk = materializeFact({ ...identity, kind: 'model_attempt', requestId: 'rq_one', attempt: 1, eventId: 'ma:rq_one#1',
  payload: { model: { key: 'fixture' }, authority: 'sdk', startedAt: at - 10, firstTokenAt: at - 5, endedAt: at,
    outcome: 'succeeded', usage: normalizeUsage({ input: 100, output: 5, cacheRead: 0, cacheCreation: 0 }) } }, at)
const route = materializeFact({ ...identity, kind: 'model_dispatch', requestId: 'rq_one', attempt: 1, dispatch: 1, eventId: 'md:rq_one#1#1',
  payload: { model: { key: 'fixture' }, authority: 'router', startedAt: at - 10, firstTokenAt: null, endedAt: at,
    outcome: 'succeeded', usage: normalizeUsage({ input: 100, cacheRead: 0, cacheCreation: 0 }, { output: 12 }) } }, at)

describe('local usage ledger', () => {
  let dir: string
  let path: string
  let ledger: ReturnType<typeof createUsageDatabase>
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'halo-usage-'))
    path = join(dir, 'usage.db')
    ledger = createUsageDatabase(path, () => at + 600)
  })
  afterEach(() => { ledger.close(true); rmSync(dir, { recursive: true, force: true }) })

  it.each([[sdk, route], [route, sdk]])('accounts for the same physical send only once in either arrival order', (first, last) => {
    ledger.append([start, segment, first, last, link])
    const query = createUsageQueries(ledger, () => at + 2_000)
    expect(query.summary(period).tokens).toEqual({ total: 112, estimated: 12, coverage: 'complete' })
    expect(query.summary(period).activities.started).toBe(1)
    const details = createUsageDetails(ledger, query)
    expect(details.messages({ conversationId: 'c', messageIds: ['m', 'some-other-reply'] }).m?.total).toBe(112)
    expect(details.messages({ conversationId: 'c', messageIds: ['some-other-reply'] })['some-other-reply']).toBeNull()
  })

  it.each([false, true])('assigns an unlinked router send to its exact SDK attempt (router first: %s)', async routerFirst => {
    const unmatched = { ...route, activityId: undefined, segmentId: undefined, context: undefined }
    ledger.append([start, segment, ...(routerFirst ? [unmatched, sdk] : [sdk, unmatched]), link])
    const scope = { ...period, source: 'chat' as const, workspaceIds: ['w'], models: ['fixture'] }
    const check = () => {
      const query = createUsageQueries(ledger, () => at + 2_000)
      const detail = createUsageDetails(ledger, query)
      expect(query.summary(period).tokens.total).toBe(112)
      expect(query.summary(scope).tokens.total).toBe(112)
      expect(query.summary({ ...period, source: 'other' }).tokens.total).toBe(0)
      expect(detail.messages({ conversationId: 'c', messageIds: ['m'] }).m).toMatchObject({ total: 112, attempts: 1 })
      expect(detail.detail({ activityId: 'a' })?.attempts.map(attempt => attempt.total)).toEqual([112])
      expect([...usageCsvLines(ledger.open(), planUsageCsv(scope, at + 2_000))].join('')).toMatch(/model_call,[^\r\n]+,A1\r\n/)
      expect(ledger.open().prepare('SELECT activity_id FROM fact WHERE event_id = ?').get(route.eventId)).toEqual({ activity_id: null })
    }
    check()
    ledger.setMeta('projection_version', 0)
    ledger.close(true)
    ledger = createUsageDatabase(path, () => at + 600)
    ledger.open()
    await vi.waitFor(() => expect(ledger.status().rebuilding).toBeNull())
    check()
  })

  it.each([true, false])('retains SDK diagnostics and counts a routed retry once (SDK first: %s)', sdkFirst => {
    const retry = { ...sdk, eventId: 'ma:rq_one#2', attempt: 2, payload: { ...sdk.payload, purpose: 'compaction',
      retryReason: 'server_error', startedAt: at + 1, firstTokenAt: at + 11, endedAt: at + 81 } }
    const first = { ...route, eventId: 'md:rq_one#2#1', attempt: 2, segmentId: undefined, activityId: undefined, context: undefined,
      payload: { ...route.payload, source: { key: 'same', name: 'First account' }, dispatchReason: 'initial', startedAt: at + 5,
        endedAt: at + 10, usage: normalizeUsage(), outcome: 'failed' as const } }
    const resend = { ...first, eventId: 'md:rq_one#2#2', dispatch: 2, payload: { ...route.payload, source: first.payload.source,
      startedAt: at + 15, endedAt: at + 35, dispatchReason: 'schema_inline_resend' } }
    const messages = { conversationId: 'c', messageIds: ['m'] }
    ledger.append([start, segment, sdk, ...(sdkFirst ? [retry, resend, first] : [resend, first, retry]), link])
    const query = createUsageQueries(ledger, () => at + 2000)
    const details = createUsageDetails(ledger, query, () => at + 2000)
    expect(details.messages(messages).m).toMatchObject({ total: 217, estimated: 12, coverage: 'complete', attempts: 2, retries: 1,
      byModel: [{ model: 'fixture', total: 217 }] })
    const detail = details.detail({ activityId: 'a' })!
    expect(detail.split?.modelMs).toBe(80)
    expect(detail.attempts).toHaveLength(2)
    expect(detail.attempts[1]).toMatchObject({ purpose: 'compaction', retryReason: 'server_error', firstTokenMs: 10, durationMs: 80,
      outcome: 'succeeded', total: 112, estimated: 12, coverage: 'complete', dispatches: 2, accountSwitches: 0,
      dispatchDetails: [{ dispatch: 1, reason: 'initial', outcome: 'failed', coverage: 'none' },
        { dispatch: 2, reason: 'schema_inline_resend', account: 'First account', outcome: 'succeeded', total: 112 }] })
    expect(query.breakdown({ ...period, by: 'model' }).rows).toMatchObject([{ tokens: 217, attempts: 2, retries: 1, failedAttempts: 0 }])
    expect(details.drills({ ...period, target: { by: 'model', key: 'fixture' } }).rows).toMatchObject([
      { activityId: 'a', outcome: 'succeeded', durationMs: 30, tokens: 112 }, { tokens: 105 },
    ])
    const failover = { ...resend, eventId: 'md:rq_one#2#3', dispatch: 3, payload: { ...resend.payload, dispatchReason: 'failover',
      model: { key: 'another-model' }, source: { key: 'different', name: 'First account' } } }
    ledger.append([failover])
    expect(details.detail({ activityId: 'a' })!.attempts[1]).toMatchObject({ dispatches: 3, accountSwitches: 1, total: 224, model: 'another-model' })
    expect(details.messages(messages).m).toMatchObject({ total: 329, attempts: 2, retries: 1 })
  })

  it('groups router-only sends without inventing SDK timing or a switch for an unknown account', () => {
    const first = { ...route, payload: { ...route.payload, source: { key: 'known' }, startedAt: at, endedAt: at + 10 } }
    const second = { ...route, dispatch: 2, eventId: 'md:rq_one#1#2', payload: { ...route.payload,
      startedAt: at + 50, endedAt: at + 100, dispatchReason: 'forced_stream_resend' } }
    ledger.append([start, segment, second, first, link])
    const details = createUsageDetails(ledger, createUsageQueries(ledger), () => at + 2000)
    expect(details.detail({ activityId: 'a' })?.attempts).toMatchObject([{ total: 224, attempt: 1, dispatches: 2, accountSwitches: 0,
      startedAt: at, durationMs: 100, firstTokenMs: null, dispatchDetails: [{ dispatch: 1 }, { dispatch: 2 }] }])
    expect(details.messages({ conversationId: 'c', messageIds: ['m'] }).m).toMatchObject({ total: 224, attempts: 1, retries: 0 })
  })

  it('preserves each dispatch’s local-day tokens when a call finishes in the next week', () => {
    const monday = Date.parse('2026-11-23T00:00:00Z')
    const first = { ...route, occurredAt: monday - 1, tzOffsetMin: 0, payload: { ...route.payload,
      outcome: 'failed' as const, startedAt: monday - 5, endedAt: monday - 1 } }
    const last = { ...route, dispatch: 2, eventId: 'md:rq_one#1#2', occurredAt: monday + 5, tzOffsetMin: 0,
      payload: { ...route.payload, startedAt: monday + 1, endedAt: monday + 5 } }
    ledger.append([start, segment, first, last, link])
    const query = createUsageQueries(ledger, () => monday + 10)
    const details = createUsageDetails(ledger, query)
    const target = { by: 'model' as const, key: 'fixture' }
    expect(query.breakdown({ ...period, offset: -1, by: 'model' }).rows).toMatchObject([{ tokens: 112, attempts: 0, failedAttempts: 0 }])
    expect(details.drills({ ...period, offset: -1, target }).rows).toMatchObject([
      { requestId: 'rq_one', attempt: 1, tokens: 112, durationMs: 4, outcome: 'failed', occurredAt: monday - 1 },
    ])
    expect(query.breakdown({ ...period, by: 'model' }).rows).toMatchObject([{ tokens: 112, attempts: 1, failedAttempts: 0 }])
    expect(details.drills({ ...period, target }).rows).toMatchObject([{ requestId: 'rq_one', attempt: 1, tokens: 112, durationMs: 4, outcome: 'succeeded' }])
    expect(details.drills({ ...period, period: 'month', target }).rows).toMatchObject([{ tokens: 224, durationMs: 10, outcome: 'succeeded' }])
    expect(details.detail({ activityId: 'a', requestId: 'rq_one', attempt: 1 })?.attempts).toMatchObject([{ total: 224, dispatches: 2 }])
  })

  it('keeps unavailable usage, reported zero and a missing reply distinct', () => {
    const measurement = (id: string, usage: ReturnType<typeof normalizeUsage>) => ({
      ...sdk, requestId: id, eventId: `ma:${id}#1`, payload: { ...sdk.payload, usage },
      segmentId: id,
    })
    ledger.append([start, segment,
      { ...link, segmentId: 'zero', payload: { ...link.payload, messageId: 'zero' }, eventId: 'link:zero' },
      { ...link, segmentId: 'unknown', payload: { ...link.payload, messageId: 'unknown' }, eventId: 'link:unknown' },
      measurement('zero', normalizeUsage({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0 })),
      measurement('unknown', normalizeUsage()),
    ])
    const messages = createUsageDetails(ledger, createUsageQueries(ledger)).messages({ conversationId: 'c', messageIds: ['zero', 'unknown', 'missing'] })
    expect(messages.zero).toMatchObject({ total: 0, coverage: 'complete', components: { input: { value: 0, quality: 'reported' } } })
    expect(messages.unknown).toMatchObject({ coverage: 'none', components: { input: { value: null, quality: 'absent' } } })
    expect(messages.missing).toBeNull()
  })

  it('keeps compaction metadata separate from model usage and transcript content', () => {
    const facts: Parameters<typeof ledger.append>[0][number][] = []
    const collector = createUsageCollector(fact => facts.push(fact), () => at)
    collector.observer.opened({ key: 'compact-session', engine: 'halo', kind: 'session', routed: false, context: { context: usageContext } })
    collector.observer.frame('compact-session', { type: 'system', subtype: 'init' })
    collector.observer.frame('compact-session', { type: 'system', subtype: 'compact_boundary', uuid: 'boundary',
      compact_metadata: { trigger: 'auto', pre_tokens: 1800 }, summary: 'private summary', usage: { input_tokens: 9000 } })
    const fact = facts.find(entry => entry.kind === 'compaction')
    expect(fact?.payload).toEqual({ reason: 'auto', contextBefore: 1800, contextAfter: undefined })
    expect(JSON.stringify(fact)).not.toContain('private summary')
    expect(facts.some(entry => entry.kind === 'model_attempt')).toBe(false)
  })

  it('keeps immutable duplicates out and counts conflicting payloads', () => {
    expect(ledger.append([start, segment, sdk, sdk, sdk])).toEqual({ inserted: 3, conflicts: 0 })
    expect(ledger.append([{ ...sdk, payload: { ...sdk.payload, outcome: 'failed' } }])).toEqual({ inserted: 0, conflicts: 1 })
    expect(ledger.getMeta('conflict_count')).toBe('1')
    expect(ledger.open().prepare('SELECT count(*) AS count FROM fact').get()).toEqual({ count: 3 })
  })

  it('reconstructs projections from facts and surfaces an unclean shutdown', async () => {
    ledger.append([start, segment, sdk, link])
    ledger.setMeta('projection_version', 0)
    ledger.close(false)
    const maintenance = vi.fn()
    ledger = createUsageDatabase(path, () => at + 600, maintenance)
    expect(() => ledger.exportPath()).toThrow('USAGE_LEDGER_REBUILDING')
    await vi.waitFor(() => expect(ledger.status().rebuilding).toBeNull())
    expect(maintenance.mock.calls).toEqual([[false], [true]])
    expect(ledger.exportPath()).toBe(path)
    const query = createUsageQueries(ledger, () => at + 2_000)
    expect(query.summary(period).tokens.total).toBe(105)
    expect(query.summary(period).gaps.map(gap => gap.reason)).toContain('unclean_shutdown')
    expect(query.activities(period).rows[0].status).toBe('unknown')
  })

  it('recovers all interrupted pages without closing an awaiting decision or new execution', async () => {
    const automation = { ...usageContext, workKind: 'automation' as const }
    const activity = (id: string, context: UsageContext = usageContext) => [
      { ...start, eventId: `as:${id}`, activityId: id, segmentId: undefined, context },
      { ...segment, eventId: `ss:${id}`, activityId: id, segmentId: id, context,
        payload: { ...segment.payload, executionId: id } },
    ]
    for (let n = 0; n < 110; n++) ledger.append(activity(`old-${n}`))
    const pending = activity('awaiting', automation)
    ledger.append([...pending, materializeFact({ kind: 'decision_opened', eventId: 'do:one', occurredAt: at + 200,
      activityId: 'awaiting', context: automation, payload: { decisionId: 'one', questionCount: 1 } }, at + 200)])
    ledger.close(false)
    const maintenance = vi.fn()
    ledger = createUsageDatabase(path, () => at + 600, maintenance)
    expect(() => ledger.exportPath()).toThrow('USAGE_LEDGER_REBUILDING')
    ledger.append(activity('new'))
    await vi.waitFor(() => expect(ledger.status().rebuilding).toBeNull())
    const db = ledger.open()
    expect(db.prepare("SELECT COUNT(*) AS count FROM p_activity WHERE status = 'unknown'").get()).toEqual({ count: 110 })
    expect(db.prepare('SELECT activity_id, status FROM p_activity WHERE ended_at IS NULL ORDER BY activity_id').all())
      .toEqual([{ activity_id: 'awaiting', status: 'awaiting' }, { activity_id: 'new', status: 'running' }])
    expect(db.prepare('SELECT activity_id FROM p_segment WHERE ended_at IS NULL').all()).toEqual([{ activity_id: 'new' }])
    expect(db.prepare("SELECT ended_at FROM p_segment WHERE activity_id = 'awaiting'").get()).toEqual({ ended_at: at })
    expect(maintenance.mock.calls).toEqual([[true]])
    expect(ledger.exportPath()).toBe(path)
    const summary = createUsageQueries(ledger, () => at + 600).summary(period)
    expect(summary.gapCount).toBe(111)
    expect(summary.gaps).toHaveLength(100)
  })

  it('projects runtime skips and measures persisted decisions across a restart', () => {
    let time = at
    const makeCollector = () => createUsageCollector(fact => ledger.append([fact]), () => time, () => 'Named workspace')
    let collector = makeCollector()
    const run = { appId: 'person', workspaceId: 'w', trigger: 'manual' as const, runId: 'one' }
    collector.observeRun({ ...run, runId: 'skipped', triggerId: 'skipped', kind: 'trigger', decision: 'skipped', reasonCode: 'app_busy', at: time })
    collector.observeRun({ ...run, triggerId: 'accepted', kind: 'trigger', decision: 'accepted', at: time })
    const finish = collector.observeRun({ ...run, kind: 'execution_admitted', executionId: 'first', resumed: false, at: time })
    collector.observer.opened({ key: 'session', engine: 'halo', kind: 'session', routed: false,
      context: { executionId: 'first', context: { ...usageContext, workKind: 'automation', runId: run.runId, workspace: { key: 'w' } } } })
    collector.observer.frame('session', { type: 'system', subtype: 'init' })
    time += 100
    collector.observeRun({ ...run, kind: 'decision_opened', decisionId: 'one-decision', questionCount: 2, at: time })
    const waiting = { outcome: 'awaiting', endedBy: 'internal_stop', at: time } as const
    collector.observer.finished?.('session', waiting)
    finish?.(waiting)
    const details = () => createUsageDetails(ledger, createUsageQueries(ledger, () => time), () => time)
    expect(details().detail({ activityId: 'run:one' })?.row.status).toBe('awaiting')
    expect(ledger.open().prepare("SELECT activity_id, json_extract(payload, '$.reasonCode') AS reason FROM fact WHERE event_id = 'trigger:skipped:skipped'").get())
      .toEqual({ activity_id: null, reason: 'app_busy' })
    expect(ledger.open().prepare("SELECT COUNT(*) AS count FROM p_activity WHERE activity_id = 'run:skipped'").get()).toEqual({ count: 0 })
    ledger.close(true)
    ledger = createUsageDatabase(path, () => time)
    collector = makeCollector()
    time += 900
    collector.observeRun({ ...run, kind: 'decision_closed', decisionId: 'one-decision', reason: 'answered', at: time })
    collector.observeRun({ ...run, kind: 'decision_closed', decisionId: 'one-decision', reason: 'answered', at: time })
    expect(details().detail({ activityId: 'run:one' })).toMatchObject({ decisions: 1, split: { wait: { decisionMs: 900 } } })
    expect(ledger.open().prepare("SELECT COUNT(*) AS count FROM fact WHERE kind = 'decision_closed'").get()).toEqual({ count: 1 })
  })

  it('stops recording when a newer compatible-format database is opened', () => {
    ledger.append([start])
    ledger.setMeta('format_version', 2)
    ledger.close(true)
    ledger = createUsageDatabase(path)
    expect(ledger.status().recording).toBe('disabled_newer_db')
    expect(() => ledger.exportPath()).toThrow('USAGE_LEDGER_NOT_WRITABLE')
    expect(ledger.append([segment]).inserted).toBe(0)
    expect(ledger.open().prepare('SELECT count(*) AS count FROM fact').get()).toEqual({ count: 1 })
  })

  it('keeps the ledger on a busy checkpoint and only clears after atomic replacement', async () => {
    ledger.append([start, segment, sdk, link])
    ledger.setMeta('telemetry_cursor_seq', 3)
    const origin = ledger.getMeta('origin_instance_id')
    const cleared = vi.fn()
    const reader = new Database(path)
    try {
      reader.exec('BEGIN; SELECT * FROM fact;')
      await expect(ledger.replaceWithEmpty(cleared)).rejects.toThrow('USAGE_LEDGER_BUSY')
      expect(cleared).not.toHaveBeenCalled()
      expect(createUsageQueries(ledger, () => at + 2_000).summary(period).tokens.total).toBe(105)
      expect(ledger.getMeta('telemetry_cursor_seq')).toBe('3')
    } finally { reader.close() }
    await ledger.replaceWithEmpty(cleared)
    expect(cleared).toHaveBeenCalledOnce()
    expect(ledger.status()).toMatchObject({ recording: 'not_started', recordingStartedAt: null })
    expect(ledger.getMeta('origin_instance_id')).toBe(origin)
    expect(ledger.getMeta('telemetry_cursor_seq')).toBeNull()
    expect(ledger.getMeta('cleared_at')).toBe(String(at + 600))
    expect(ledger.open().prepare('SELECT COUNT(*) AS count FROM fact').get()).toEqual({ count: 0 })
  })

  it('exports CSV with statement-safe filters and prevents formula injection', () => {
    ledger.append([start, segment, sdk, route])
    const csv = [...usageCsvLines(ledger.open(), planUsageCsv({ ...period, models: ['fixture'] }, at + 2_000))].join('')
    expect(csv.startsWith('\ufeff# Halo AI usage')).toBe(true)
    expect(csv.match(/model_call/g)).toHaveLength(1)
    expect(csv).toContain('112,12,100,12,0,0')
    expect(csvCell(' =SUM(1,2)')).toBe('"\' =SUM(1,2)"')
  })
})
