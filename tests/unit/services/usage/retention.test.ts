import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { materializeFact, type UsageContext, type UsageFact } from '../../../../src/main/services/usage/facts'
import { createArchiveSimulation } from '../../../../src/main/services/usage/ledger/archive-aggregate'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { createUsageRetention, issuedAt } from '../../../../src/main/services/usage/ledger/retention'
import { createProjections, dropProjections, PROJECTION_VERSION, usageMigrations } from '../../../../src/main/services/usage/ledger/schema'
import { createDatabaseManager } from '../../../../src/main/platform/store/node'
import { storageBudget } from '../../../../src/main/services/usage/ledger/storage-budget'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { sourceBreakdown } from '../../../../src/main/services/usage/query/sources'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, statfsSync: vi.fn(fs.statfsSync) }
})

const day = 86_400_000
const MiB = 1024 * 1024
const midnight = Date.parse('2026-11-23T00:00:00Z')
const now = midnight + 35 * day
const permission = { allowTemporaryCleanup: true } as const
const high = { usedBytes: 3072 * MiB, reusableBytes: 0, availableBytes: 2048 * MiB }
const context = { workKind: 'automation', trigger: 'schedule', initiator: 'system', channel: 'internal',
  app: { key: 'person' }, workspace: { key: 'space' } } satisfies UsageContext
const scope = { period: 'year', offset: 0, timezone: 'UTC', appIds: ['person'] } as const
const identity = { activityId: 'activity', segmentId: 'segment', context }
const sourceRun = randomUUID()

function sent(seq: number, at = midnight, tokens = 90): UsageFact<'model_dispatch'> {
  const requestId = `rr_${at - 10}_${randomUUID()}`
  return { ...materializeFact({ ...identity, kind: 'model_dispatch', eventId: `md:${requestId}#1#1`, requestId, attempt: 1,
    dispatch: 1, sourceRun, sourceSeq: seq, payload: { model: { key: 'b' }, authority: 'router', outcome: 'succeeded',
      startedAt: at - 10, firstTokenAt: null, endedAt: at, usage: normalizeUsage({ input: tokens, output: 0, cacheRead: 0, cacheCreation: 0 }) } }, at), tzOffsetMin: 0 }
}

function opened() {
  return [materializeFact({ ...identity, kind: 'activity_started', eventId: 'as:a', payload: { acceptedAt: midnight - 100 } }, midnight - 100),
    materializeFact({ ...identity, kind: 'segment_started', eventId: 'ss:s', payload: { executionId: 's', engine: 'halo', provenance: 'new' } }, midnight - 100)]
}

describe('usage retention', () => {
  let path: string, directory: string
  let ledger: ReturnType<typeof createUsageDatabase>
  const reopen = () => {
    ledger.close(true)
    ledger = createUsageDatabase(path, () => now)
    return ledger.open()
  }
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'halo-usage-archive-'))
    path = join(directory, 'usage.db')
    ledger = createUsageDatabase(path, () => now)
  })
  afterEach(() => {
    ledger.close(true)
    rmSync(directory, { recursive: true, force: true })
  })

  it('preserves skill output separately from the consuming request after archival', () => {
    const model = sent(1)
    ledger.append([model, materializeFact({ ...identity, kind: 'skill_load', requestId: model.requestId, attempt: 1,
      eventId: 'skill', payload: { sourceRef: 'sample', resultTokens: 93, skill: { key: 'space:sample', name: 'sample' },
        scope: 'space', entryMode: 'agent_tool', outcome: 'loaded' } }, midnight + 1)])
    const details = createUsageDetails(ledger, createUsageQueries(ledger, () => midnight + day))
    const query = { ...scope, appIds: ['person'], models: ['b'] }
    const before = details.sources(query)
    expect(before.rows).toMatchObject([{ category: 'skill_body', produced: 93, carried: null }])
    expect(createArchiveSimulation(ledger.open(), permission)(now).archived).toBe(2)
    expect(details.sources(query)).toEqual(before)
  })

  it('rejects a replay after removing the last receipt and after expiring the original source run', async () => {
    const original = sent(1)
    ledger.append([original])
    const archive = createArchiveSimulation(ledger.open(), permission)
    expect(archive(now).archived).toBe(1)
    expect(ledger.open().prepare('SELECT * FROM fact').get()).toBeUndefined()
    expect(ledger.append([original, { ...original, eventId: 'resend', dispatch: 2 }])).toEqual({ inserted: 0, conflicts: 2 })
    expect(ledger.append([sent(1, now)])).toEqual({ inserted: 0, conflicts: 1 })
    archive(now + 8 * day)
    expect(ledger.open().prepare('SELECT 1 FROM archive_seal').get()).toBeUndefined()
    expect(ledger.open().prepare('SELECT 1 FROM archive_request').get()).toBeUndefined()
    ledger.setMeta('projection_version', 0)
    reopen()
    await vi.waitFor(() => expect(ledger.status().rebuilding).toBeNull())
    expect(ledger.append([{ ...original, sourceRun: randomUUID(), occurredAt: now, observedAt: now }]).inserted).toBe(0)
    expect(ledger.open().prepare('SELECT total, attempts FROM p_daily_tokens').get()).toEqual({ total: 90, attempts: 1 })
    expect(ledger.append([sent(2, now, 42)]).inserted).toBe(1)
    expect(ledger.open().prepare('SELECT seq FROM fact').pluck().get()).toBe(2)
    expect(issuedAt('rq_01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe(1469922850259)
  })

  it('rebuilds a cross-day retry, carried sources and calls without duplicating the SDK mirror or losing a resumed failure', async () => {
    const last = { ...sent(1, midnight + 1), dispatch: 2 }
    const first = { ...last, dispatch: 1, eventId: 'first', occurredAt: midnight - 1, activityId: undefined, context: undefined,
      payload: { ...last.payload, outcome: 'failed' as const, model: { key: 'a' }, endedAt: midnight - 1,
        usage: normalizeUsage({ input: 10, output: 0, cacheCreation: 0, cacheRead: 0 }) } }
    const mirror: UsageFact<'model_attempt'> = { ...last, dispatch: undefined, eventId: 'sdk', kind: 'model_attempt',
      payload: { ...last.payload, model: { key: 'group-alias' }, authority: 'sdk', route: 'routed', inputProfile: { version: 1, estimatorVersion: 1,
        basis: 'openai', coverage: 'complete', categories: [['tool_result', 24_000]], flags: [],
        sources: [['tool_result', 'browser', 22_000, 10_000, 12_000, 0]] } } }
    const tool = materializeFact({ ...identity, kind: 'tool_call', eventId: 'tool', toolCallId: 'tool', requestId: last.requestId,
      payload: { tool: { key: 'Snapshot' }, toolKind: 'builtin', ownership: 'halo_builtin', outcome: 'succeeded',
        requestedAt: midnight, startedAt: midnight + 2, endedAt: midnight + 12, excludedFromTotal: false,
        sourceRef: 'browser', resultTokens: 10_000 } }, midnight + 12)
    ledger.append([...opened(), first, mirror, last, tool,
      materializeFact({ ...identity, kind: 'segment_ended', eventId: 'se:s', payload: { endedBy: 'error' } }, midnight + 100),
      materializeFact({ ...identity, kind: 'activity_ended', eventId: 'ae:a', payload: { executionId: 's', outcome: 'failed', endedBy: 'error' } }, midnight + 101)])
    const report = () => {
      const queries = createUsageQueries(ledger, () => midnight + day)
      const query = { ...scope, appIds: ['person'] }
      const summary = queries.summary(query)
      const db = ledger.open()
      const details = createUsageDetails(ledger, queries)
      return { tokens: summary.tokens, activities: summary.activities, source: sourceBreakdown(db, query, summary.range),
        failedLane: details.tools({ ...query, models: ['a'], view: 'tools' }).rows,
        producer: details.tools({ ...query, models: ['b'], view: 'tools' }).rows,
        carriedByB: details.sources({ ...query, models: ['b'] }).rows[0]?.carried,
        byLane: queries.activities({ ...query, models: ['a'] }).rows,
        days: db.prepare('SELECT day, total, attempts FROM p_daily_tokens WHERE total > 0 ORDER BY day').all(),
        calls: db.prepare('SELECT key, calls, succeeded, bucket FROM p_daily_call').all(),
        activity: db.prepare('SELECT tokens, tool_calls, work_ms FROM p_activity').get(),
        byModel: queries.summary({ ...query, models: ['a'] }).activities }
    }
    const before = report()
    expect(before).toMatchObject({ tokens: { total: 100 }, activities: { started: 1, failed: 1 }, byModel: { started: 1, failed: 1 },
      days: [{ day: '2026-11-22', total: 10 }, { day: '2026-11-23', total: 90 }], activity: { tokens: 100, tool_calls: 1 },
      failedLane: [], producer: [{ key: 'Snapshot', calls: 1 }], byLane: [{ tokens: 10 }], carriedByB: 22000,
      source: { covered: 1, missing: 0, unclassified: 2000, rows: [{ produced: 10000, carried: 22000, repeated: 10000 }] } })
    expect(createArchiveSimulation(ledger.open(), permission)(now).archived).toBe(4)
    expect(report()).toEqual(before)
    expect(ledger.open().prepare('SELECT * FROM p_input_source').get()).toBeUndefined()
    expect(ledger.open().prepare('SELECT tokens FROM archive_input_category').pluck().get()).toBe(24000)
    ledger.setMeta('projection_version', 0)
    reopen()
    await vi.waitFor(() => expect(ledger.status().rebuilding).toBeNull())
    expect(report()).toEqual(before)
    ledger.append([materializeFact({ ...identity, eventId: 'resume', kind: 'activity_resumed',
      payload: { executionId: 'continued', acceptedAt: now } }, now)])
    expect(report().activities).toEqual({ started: 1, failed: 0 })
  })

  it('does not present retained fragments as a whole reply or reconstruct a split from incomplete evidence', () => {
    ledger.append([...opened(), sent(1), sent(2, now, 42), materializeFact({ ...identity, kind: 'activity_linked',
      eventId: 'reply', payload: { conversationId: 'conversation', messageId: 'reply' } }, now)])
    const details = createUsageDetails(ledger, createUsageQueries(ledger, () => now), () => now)
    const reply = () => details.messages({ conversationId: 'conversation', messageIds: ['reply'] }).reply
    expect(reply()?.total).toBe(132)
    expect(createArchiveSimulation(ledger.open(), permission)(now).archived).toBe(1)
    expect(reply()).toBeNull()
    expect(details.detail({ activityId: 'activity' })).toMatchObject({ tokens: { total: 132, coverage: 'partial' },
      archived: true, truncated: true, split: null, attempts: [{ total: 42 }] })
  })

  it('protects the entire group until a missing dispatch settles and the late receipt ages out', () => {
    const dispatch = sent(1)
    const mirror: UsageFact<'model_attempt'> = { ...dispatch, kind: 'model_attempt', eventId: 'mirror', dispatch: undefined,
      payload: { ...dispatch.payload, authority: 'sdk', route: 'routed' } }
    const prior = { ...dispatch, attempt: 2, eventId: 'prior' }
    ledger.append([mirror, prior])
    const archive = createArchiveSimulation(ledger.open(), permission)
    expect(archive(now).archived).toBe(0)
    ledger.append([{ ...dispatch, observedAt: now }])
    expect(archive(now + 6 * day, high).archived).toBe(0)
    expect(archive(now + 8 * day, high).archived).toBe(3)
    expect(ledger.open().prepare('SELECT SUM(total), SUM(attempts) FROM archive_tokens').raw().get()).toEqual([180, 2])
    expect(ledger.open().prepare('SELECT segment_id FROM archive_segment').pluck().all()).toEqual(['segment'])
  })

  it('rolls back a failed group, then archives older groups of ongoing work around holes and unresolved identities', () => {
    const db = ledger.open()
    const one = sent(1), two = sent(2), three = sent(3)
    ledger.append([...opened(), three, one, { ...two, observedAt: now }, { ...sent(4), sourceRun: undefined, sourceSeq: undefined }])
    const archive = createArchiveSimulation(db, permission)
    db.exec("CREATE TRIGGER blocked BEFORE DELETE ON fact BEGIN SELECT RAISE(ABORT, 'test interruption'); END")
    expect(() => archive(now)).toThrow('test interruption')
    expect(db.prepare('SELECT 1 FROM archive_seal').get()).toBeUndefined()
    expect(db.prepare('SELECT 1 FROM archive_tokens').get()).toBeUndefined()
    expect(ledger.status().storage?.detailSince).toBeUndefined()
    db.exec('DROP TRIGGER blocked')
    expect(archive(now).archived).toBe(2)
    expect(db.prepare('SELECT first_seq, last_seq FROM archive_seal ORDER BY first_seq').raw().all()).toEqual([[1, 1], [3, 3]])
    expect(db.prepare('SELECT status FROM p_activity').pluck().get()).toBe('running')
    expect(archive(now + 31 * day).archived).toBe(1)
    expect(db.prepare('SELECT first_seq, last_seq FROM archive_seal').raw().all()).toEqual([[1, 3]])
    expect(db.prepare('SELECT COUNT(*) FROM p_model').pluck().get()).toBe(1)
    expect(ledger.status().storage?.detailSince).toBe(midnight + day)
  })

  it('resumes bounded archive replay at a committed cursor, including new hot receipts during recovery', async () => {
    const db = ledger.open()
    const facts = Array.from({ length: 365 }, (_, index) => sent(index + 1, midnight - index * day, index + 1))
    ledger.append(facts.slice(0, 200))
    ledger.append(facts.slice(200))
    const archive = createArchiveSimulation(db, permission)
    expect(archive(now)).toMatchObject({ archived: 200, more: true })
    expect(archive(now)).toMatchObject({ archived: 165, more: false })
    const retention = createUsageRetention(db)
    db.transaction(() => {
      db.exec(`${dropProjections}\n${createProjections}`)
      retention.resetRestore()
      ledger.setMeta('projection_version', 0)
      ledger.setMeta('rebuild_version', PROJECTION_VERSION)
      ledger.setMeta('rebuild_at', 365)
      ledger.setMeta('rebuild_to', 365)
      expect(retention.restore()).toBe(false)
    })()
    expect(() => archive(now)).toThrow('USAGE_LEDGER_REBUILDING')
    reopen()
    ledger.append([sent(366, now, 13)])
    await vi.waitFor(() => expect(ledger.status().rebuilding).toBeNull())
    expect(ledger.open().prepare('SELECT SUM(total), SUM(attempts) FROM p_daily_tokens').raw().get()).toEqual([365 * 366 / 2 + 13, 366])
  })

  it('makes room only on opted-in temporary ledgers and protects in-flight delivery before the late window', () => {
    const other = new Database(join(directory, 'other.db'))
    try { expect(() => createArchiveSimulation(other, permission)).toThrow('USAGE_TEMPORARY_LEDGER_REQUIRED') }
    finally { other.close() }
    const db = ledger.open()
    ledger.append([sent(1, now - 15 * day), sent(2, now - 6 * day)])
    db.exec(`INSERT INTO usage_delivery(fact_seq,profile,target,generation,policy,occurred_at,ready_at,pending)
      SELECT seq,0,'local','test','test',occurred_at,occurred_at,1 FROM fact`)
    const archive = createArchiveSimulation(db, permission)
    expect(archive(now).archived).toBe(0)
    expect(archive(now, high)).toMatchObject({ archived: 1, reclaiming: true })
    expect(db.prepare('SELECT pending, expired FROM usage_delivery_state').get()).toEqual({ pending: 1, expired: 1 })
    expect(archive(now, { ...high, reusableBytes: 32 * MiB }).reclaiming).toBe(true)
    expect(archive(now, { ...high, reusableBytes: 450 * MiB }).reclaiming).toBe(false)
    expect(storageBudget({ ...high, availableBytes: 128 * MiB })).toMatchObject({ reason: 'low_disk', canRebuild: false, canExport: false })
    expect(storageBudget({ ...high, availableBytes: undefined }).paused).toBe(true)
  })

  it('migrates old unprofiled measurements without inventing a category or treating them as reclaimable', async () => {
    const manager = createDatabaseManager(path)
    const legacy = manager.getAppDatabase()
    try {
      manager.runMigrations(legacy, 'usage', usageMigrations.slice(0, 3))
      const fact = sent(1)
      legacy.prepare(`INSERT INTO fact(event_id, kind, v, occurred_at, observed_at, tz_offset_min, day, request_id, attempt,
        dispatch, work_kind, app_dim, team_dim, workspace_dim, payload) VALUES (?, 'model_dispatch', 1, ?, ?, 0, '2026-11-23',
        ?, 1, 1, 'unattributed', 0, 0, 0, ?)`).run(fact.eventId, midnight, midnight, fact.requestId, JSON.stringify(fact.payload))
      legacy.exec("INSERT INTO meta VALUES('projection_version', '8')")
    } finally { manager.closeAll() }
    const db = ledger.open()
    await vi.waitFor(() => expect(ledger.status().rebuilding).toBeNull())
    const query = { period: 'year', offset: 0, timezone: 'UTC' } as const
    const summary = createUsageQueries(ledger, () => now).summary(query)
    expect(summary.tokens.total).toBe(90)
    expect(sourceBreakdown(db, query, summary.range)).toMatchObject({ covered: 0, missing: 1, rows: [] })
    expect(createArchiveSimulation(db, permission)(now).archived).toBe(0)
    expect(db.pragma('auto_vacuum', { simple: true })).toBe(0)
  })

  it('keeps the old projection intact on low disk until it can safely rebuild', async () => {
    ledger.append([sent(1)])
    ledger.setMeta('projection_version', 0)
    ledger.close(true)
    vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(directory), bavail: 1 })
    const db = ledger.open()
    expect(ledger.status()).toMatchObject({ rebuilding: null, storage: { paused: true, canRebuild: false } })
    expect(ledger.ready).toBe(false)
    expect(ledger.exportPath).toThrow('USAGE_LEDGER_REBUILDING')
    expect(db.prepare('SELECT SUM(total) FROM p_daily_tokens').pluck().get()).toBe(90)
    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 2_000)
    try { expect(ledger.status().rebuilding).not.toBeNull() } finally { clock.mockRestore() }
    await vi.waitFor(() => expect(ledger.ready).toBe(true))
    expect(db.prepare('SELECT SUM(total) FROM p_daily_tokens').pluck().get()).toBe(90)
  })

  it('stops actual writes on simulated low disk and resumes without reclaiming an old receipt', () => {
    ledger.append([sent(1)])
    ledger.close(true)
    const disk = statfsSync(directory)
    vi.mocked(statfsSync).mockReturnValueOnce({ ...disk, bavail: 1 })
    expect(() => ledger.append([sent(2, now)])).toThrow('USAGE_STORAGE_PAUSED')
    expect(ledger.status().storage).toMatchObject({ paused: true, reason: 'low_disk', canExport: false })
    expect(ledger.open().prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(1)
    expect(ledger.open().prepare('SELECT 1 FROM archive_tokens').get()).toBeUndefined()
    reopen()
    expect(ledger.append([sent(2, now)]).inserted).toBe(1)
    expect(ledger.status().storage?.paused).toBe(false)
    expect(ledger.open().prepare('SELECT SUM(total) FROM p_daily_tokens').pluck().get()).toBe(180)
  })

  it('accounts for a pinned WAL separately from reusable pages and corrupt backups', () => {
    writeFileSync(`${path}.corrupt.1`, 'backup')
    ledger.append([sent(1)])
    const db = ledger.open()
    expect(db.pragma('auto_vacuum', { simple: true })).toBe(2)
    const reader = new Database(path, { readonly: true })
    try {
      reader.exec('BEGIN; SELECT * FROM fact')
      ledger.append([sent(2)])
      const bytes = ['', '-wal', '-shm'].reduce((sum, suffix) => sum + statSync(path + suffix).size, 0)
      expect(ledger.status().storage).toMatchObject({ usedBytes: bytes, backupBytes: 6, paused: false })
      expect(createArchiveSimulation(db, permission)(now).archived).toBe(2)
      expect(reader.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(1)
      expect(db.prepare('SELECT SUM(total) FROM archive_tokens').pluck().get()).toBe(180)
    } finally { reader.close() }
  })
})
