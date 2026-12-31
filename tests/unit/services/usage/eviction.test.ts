import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { materializeFact, type UsageFact } from '../../../../src/main/services/usage/facts'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { createEviction } from '../../../../src/main/services/usage/ledger/eviction'
import { storageBudget } from '../../../../src/main/services/usage/ledger/storage-budget'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { planUsageCsv, usageCsvLines } from '../../../../src/main/services/usage/query/csv'

const day = 86_400_000
const midnight = Date.UTC(2026, 0, 1)
const now = midnight + 30 * day
const context = { workKind: 'space_chat', channel: 'desktop', trigger: 'user_message', initiator: 'owner', workspace: { key: 'space' } } as const
const query = { period: 'year', offset: 0, timezone: 'UTC' } as const
const model = (id: string, at: number, n: number, requestId = `req:${id}:${n}`) => ({ ...materializeFact({
  kind: 'model_attempt', context, activityId: id, segmentId: id, eventId: `model:${requestId}`, requestId, attempt: 1,
  payload: { authority: 'sdk', model: { key: 'model' }, outcome: 'succeeded', startedAt: at - 1, endedAt: at,
    firstTokenAt: null, usage: normalizeUsage({ input: n, output: 0, cacheRead: 0, cacheCreation: 0 }) },
}, at), tzOffsetMin: 0 })
function work(id: string, at: number, n: number) {
  const identity = { context, activityId: id, segmentId: id }
  return [
    materializeFact({ ...identity, kind: 'activity_started', eventId: `as:${id}`, payload: { acceptedAt: at } }, at),
    materializeFact({ ...identity, kind: 'segment_started', eventId: `ss:${id}`, payload: { executionId: id, engine: 'halo', provenance: 'new' } }, at, 'UTC'),
    model(id, at + 3, n),
    materializeFact({ ...identity, kind: 'activity_linked', eventId: `link:${id}`, payload: { conversationId: 'chat', messageId: id } }, at + 4),
    materializeFact({ ...identity, kind: 'segment_ended', eventId: `se:${id}`, payload: { endedBy: 'completed' } }, at + 5),
    materializeFact({ ...identity, kind: 'activity_ended', eventId: `ae:${id}`, payload: { executionId: id, outcome: 'succeeded', endedBy: 'completed' } }, at + 6),
  ].map(row => ({ ...row, tzOffsetMin: 0 }))
}
let ledger: ReturnType<typeof createUsageDatabase>
let path: string
beforeEach(() => {
  path = join(globalThis.__HALO_TEST_DIR__, 'usage.db')
  ledger = createUsageDatabase(path, () => now)
})
afterEach(() => ledger.close(false))

it('retains a carried source across a projection upgrade after its producing turn expired', async () => {
  const produced = work('producer', midnight, 5)
  const consumed = work('consumer', now - 1000, 120)
  const attempt = model('consumer', now - 997, 120)
  const sourceRef = 'library-lookup'
  ledger.append([...produced, materializeFact({ context, activityId: 'producer', segmentId: 'producer', kind: 'tool_call',
    eventId: 'lookup', toolCallId: 'lookup', payload: { tool: { key: 'lookup' }, toolKind: 'mcp', mcpServer: { key: 'Library' },
      ownership: 'user_configured', outcome: 'succeeded', requestedAt: midnight, startedAt: midnight, endedAt: midnight + 4,
      excludedFromTotal: false, resultTokens: 99, sourceRef } }, midnight + 4),
    ...consumed.filter(row => row.kind !== 'model_attempt'), { ...attempt, payload: { ...attempt.payload, inputProfile: {
      version: 1, basis: 'anthropic', estimatorVersion: 1, coverage: 'complete', categories: [['mcp_result', 99]],
      sources: [['mcp_result', sourceRef, 99, 0, 99, 0]], flags: [],
    } } }])
  expect(createEviction(ledger.open())(now).removed).toBe(produced.length + 1)
  const sources = () => createUsageDetails(ledger, createUsageQueries(ledger, () => now)).sources(query)
  const remaining = sources()
  expect(remaining).toMatchObject({ unclassified: 0, rows: [{ name: 'Library · lookup', produced: null, carried: 99 }] })
  ledger.setMeta('projection_version', 11)
  ledger.close(true)
  ledger = createUsageDatabase(path, () => now)
  ledger.open()
  await vi.waitFor(() => expect(ledger.ready).toBe(true))
  expect(sources()).toEqual(remaining)
})

it('uses occupied pages for eviction and the independent 1 GiB free disk floor for admission', () => {
  const GiB = 1024 ** 3
  const full = { usedBytes: 3 * GiB, reusableBytes: 0, availableBytes: GiB }
  expect(storageBudget({ ...full, usedBytes: 2 * GiB }).reclaim).toBe(false)
  expect(storageBudget({ ...full, reusableBytes: 1 }).reclaim).toBe(false)
  expect(storageBudget(full)).toMatchObject({ paused: false, reclaim: true, canExport: false, canRebuild: false })
  expect(storageBudget({ ...full, availableBytes: GiB - 1 })).toMatchObject({ paused: true, reason: 'low_disk', reclaim: false })
  expect(storageBudget({ ...full, ledgerBytes: 1.6 * GiB })).toMatchObject({ paused: false, reclaim: false })
  expect(storageBudget({ ...full, reusableBytes: GiB / 4 }, true).reclaim).toBe(false)
})

it('atomically expires the oldest completed work across years, not the first inserted or in-flight work', async () => {
  const db = ledger.open()
  const live = work('active', midnight - day, 7).slice(0, 3)
  const oldest = work('oldest', midnight - 2, 10)
  const current = work('current', now - 100, 90)
  const waiting = work('pending', now - day, 8)
  const facts = [...current, ...waiting, ...live, ...oldest]
  ledger.append(facts)
  db.exec(`INSERT INTO usage_delivery(fact_seq,profile,target,generation,policy,occurred_at,ready_at,pending)
    SELECT seq,0,'local','test','test',occurred_at,occurred_at,1 FROM fact WHERE activity_id='pending'`)
  const reader = new Database(path, { readonly: true })
  const evict = createEviction(db)
  try {
    reader.exec('BEGIN; SELECT total FROM p_daily_tokens')
    db.exec("CREATE TRIGGER blocked BEFORE DELETE ON fact BEGIN SELECT RAISE(ABORT,'interrupted'); END")
    expect(() => evict(now)).toThrow('interrupted')
    expect(ledger.getMeta('evicted_through')).toBeNull()
    expect(db.prepare('SELECT SUM(total) FROM p_daily_tokens').pluck().get()).toBe(115)
    db.exec('DROP TRIGGER blocked')
    expect(evict(now).removed).toBe(oldest.length)
    expect(reader.prepare('SELECT SUM(total) FROM p_daily_tokens').pluck().get()).toBe(115)
    expect(db.prepare('SELECT SUM(total) FROM p_daily_tokens').pluck().get()).toBe(105)
    expect(db.prepare('SELECT COUNT(*) FROM usage_delivery WHERE pending=1').pluck().get()).toBe(6)
    expect(db.prepare("SELECT status FROM p_activity WHERE activity_id='active'").pluck().get()).toBe('running')
    expect(db.prepare("SELECT COUNT(*) FROM p_message WHERE message_id='oldest'").pluck().get()).toBe(0)
    expect(ledger.append(oldest).inserted).toBe(0)
    expect([...usageCsvLines(db, planUsageCsv(query, now))].join('')).toContain('partial export')
  } finally { reader.close() }
  const summary = () => createUsageQueries(ledger, () => now).summary(query)
  const before = summary()
  expect(before.tokens.total).toBe(98)
  ledger.setMeta('projection_version', 0)
  ledger.close(true)
  ledger = createUsageDatabase(path, () => now)
  ledger.open()
  await vi.waitFor(() => expect(ledger.ready).toBe(true))
  expect(summary()).toEqual(before)
  expect(ledger.append(oldest).inserted).toBe(0)
  expect(ledger.append([model('active', now, 42)]).inserted).toBe(1)
  expect(Number(ledger.getMeta('fact_high_water'))).toBe(facts.length + 1)
})

it('keeps a routed mirror and all of its sends together and does not replay them under a fresh source', () => {
  const rows = work('cross', midnight, 10)
  const requestId = `rr_${midnight}_00000000-0000-0000-0000-000000000000`
  const mirror = model('cross', midnight + 2, 100, requestId)
  mirror.payload.route = 'routed'
  const dispatch: UsageFact<'model_dispatch'> = { ...mirror, activityId: undefined, segmentId: undefined, context: undefined,
    kind: 'model_dispatch', dispatch: 1, eventId: 'send', payload: { ...mirror.payload, authority: 'router' } }
  rows.splice(2, 1, mirror)
  ledger.append(rows)
  const db = ledger.open()
  expect(createEviction(db)(now).removed).toBe(0)
  ledger.append([dispatch])
  expect(db.prepare('SELECT SUM(total) FROM p_daily_tokens').pluck().get()).toBe(100)
  expect(createEviction(db)(now).removed).toBe(7)
  expect(db.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(0)
  expect(ledger.append([{ ...dispatch, sourceRun: 'later', occurredAt: now, eventId: 'new' }]).inserted).toBe(0)
})

it.each([99, 100])('counts independent sends in the page limit for %i routed requests', count => {
  const rows: UsageFact[] = work('routed', midnight, 1).filter(row => row.kind !== 'activity_linked' && row.kind !== 'model_attempt')
  for (let i = 0; i < count; i++) {
    const mirror = model('routed', midnight + 2, 1, `send-${i}`)
    mirror.payload.route = 'routed'
    rows.splice(2, 0, { ...mirror, activityId: undefined, segmentId: undefined, context: undefined,
      kind: 'model_dispatch', dispatch: 1, eventId: `wire-${i}`, payload: { ...mirror.payload, authority: 'router' } }, mirror)
  }
  ledger.append(rows)
  const db = ledger.open()
  const step = createEviction(db)
  if (count === 100) expect(step(now)).toEqual({ removed: 0, more: true })
  const first = step(now)
  expect(first.removed).toBe(count * 2)
  expect(db.prepare('SELECT COUNT(*) FROM p_model').pluck().get()).toBe(0)
  expect(step(now).removed).toBe(4)
  expect(db.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(0)
})

it('reclaims repeated file edits before newer work and restores the same counts from the surviving receipts', async () => {
  const rows: UsageFact[] = work('edits', midnight, 1).filter(row => row.kind !== 'model_attempt')
  for (let i = 0; i < 110; i++) {
    const receipt = model('edits', midnight + 2, 1, `edit-${i}`)
    rows.splice(2, 0, receipt, { ...receipt, kind: 'file_change', eventId: `file-${i}`,
      payload: { fileKey: i === 109 ? 'old' : 'same', added: i === 109 ? null : 2, removed: i === 109 ? null : 1, method: 'edit' } })
  }
  ledger.append([...rows, ...work('newer', midnight + day, 3)])
  const db = ledger.open()
  expect(createEviction(db)(now).removed).toBe(200)
  const check = () => {
    expect(ledger.open().prepare('SELECT changes FROM p_daily_file').pluck().all()).toEqual([10])
    expect(ledger.open().prepare('SELECT added, removed, unknown_lines FROM p_daily_activity WHERE started=1 ORDER BY day LIMIT 1').get())
      .toEqual({ added: 20, removed: 10, unknown_lines: 0 })
    expect(ledger.open().prepare('SELECT SUM(total) FROM p_daily_tokens').pluck().get()).toBe(13)
    expect(ledger.open().prepare("SELECT own FROM usage_history_loss WHERE activity_id='edits'").pluck().get()).toBe(1)
  }
  check()
  ledger.setMeta('projection_version', 0)
  ledger.close(true)
  ledger = createUsageDatabase(path, () => now)
  ledger.open()
  await vi.waitFor(() => expect(ledger.ready).toBe(true))
  check()
  expect(createEviction(ledger.open())(now).removed).toBe(31)
  expect(ledger.open().prepare('SELECT COUNT(*) FROM p_daily_activity').pluck().get()).toBe(0)
})

it('keeps an active ancestor, marks missing descendants and rejects old receipts after a new execution', () => {
  const child = (id: string, parentActivityId: string) => work(id, midnight, 1).map(row => ({ ...row, context: { ...context, parentActivityId } }))
  const root = work('root', midnight + day, 3)
  const requestId = `rr_${midnight}_00000000-0000-0000-0000-000000000000`
  const old = model('root', midnight + day, 4, requestId)
  ledger.append([...root.slice(0, 3), old, ...child('child', 'root'), ...child('grandchild', 'child')])
  const db = ledger.open()
  expect(createEviction(db)(now).removed).toBe(0)
  ledger.append(root.slice(3))
  db.exec("UPDATE p_activity SET last_fact_at=last_fact_at-1 WHERE activity_id='child'")
  expect(createEviction(db)(now).removed).toBe(6)
  expect(db.prepare('SELECT activity_id FROM usage_history_loss WHERE delegates=1 ORDER BY activity_id').pluck().all()).toEqual(['child','root'])
  expect(createEviction(db)(now).removed).toBe(13)
  const resumed = materializeFact({ context, activityId: 'root', eventId: 'resume', kind: 'activity_resumed', payload: { acceptedAt: now, executionId: 'later' } }, now)
  expect(ledger.append([resumed, model('root', now, 5)]).inserted).toBe(2)
  db.exec('DELETE FROM archive_request; DELETE FROM expired_activity')
  expect(ledger.append([{ ...old, eventId: 'replay', occurredAt: now }]).inserted).toBe(0)
  expect(db.prepare("SELECT own FROM usage_history_loss WHERE activity_id='root'").pluck().get()).toBe(1)
})

it('retires more than a page of follow-up lifecycles and does not restore them after interruption', async () => {
  const facts: UsageFact[] = []
  for (let i = 0; i < 51; i++) {
    const at = midnight + i * 100
    const executionId = `step-${i}`
    const rows: UsageFact[] = work(executionId, at, 1).filter(row => row.kind !== 'activity_linked').map(row => ({ ...row, activityId: 'repeated' }))
    if (i) rows[0] = materializeFact({ kind: 'activity_resumed', context, activityId: 'repeated', eventId: `ar:${i}`, payload: { acceptedAt: at, executionId } }, at)
    if (i === 20) {
      const moved = { ...context, workspace: { key: 'moved' } }
      rows.splice(2, 0,
        materializeFact({ kind: 'decision_opened', activityId: 'repeated', context: moved, eventId: 'do:follow', payload: { decisionId: 'follow', questionCount: 1 } }, at + 1),
        materializeFact({ kind: 'decision_closed', activityId: 'repeated', context: moved, eventId: 'dc:follow', payload: { decisionId: 'follow', closeReason: 'answered' } }, at + 2))
    }
    facts.push(...rows)
  }
  ledger.append(facts)
  const db = ledger.open()
  const evict = createEviction(db)
  for (let count = 0; count < 15 && !ledger.getMeta('eviction_activity'); count++) {
    const page = evict(now)
    expect(page.removed).toBeLessThanOrEqual(200)
    expect(page.more).toBe(true)
  }
  expect(ledger.getMeta('eviction_activity')).toBe('repeated')
  expect(evict(now).removed).toBe(200)
  expect(db.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(6)
  expect(db.prepare('SELECT * FROM p_daily_activity').all()).toEqual([])
  ledger.setMeta('projection_version', 0)
  ledger.close(true)
  ledger = createUsageDatabase(path, () => now)
  ledger.open()
  await vi.waitFor(() => expect(ledger.ready && !ledger.maintaining).toBe(true))
  for (const table of ['fact', 'p_activity', 'p_daily_activity', 'p_daily_tokens', 'p_segment']) {
    expect(ledger.open().prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(0)
  }
})

it('expires a decision and its independent closure under the workspace where the decision was made', () => {
  const other = { ...context, workspace: { key: 'moved' } }
  ledger.append([...work('move', midnight, 10),
    materializeFact({ activityId: 'move', context: other, kind: 'decision_opened', eventId: 'do:b', payload: { decisionId: 'b', questionCount: 1 } }, midnight + 8),
    materializeFact({ kind: 'decision_closed', eventId: 'dc:b', payload: { decisionId: 'b', closeReason: 'answered' } }, midnight + 10)])
  const db = ledger.open()
  expect(createEviction(db)(now).removed).toBe(8)
  expect(db.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(0)
  expect(db.prepare('SELECT COUNT(*) FROM p_daily_activity').pluck().get()).toBe(0)
})

it('does not retire a dispatch waiting for the original SDK request', () => {
  const wire = model('wire', midnight, 10)
  ledger.append([{ ...wire, activityId: undefined, segmentId: undefined, kind: 'model_dispatch', dispatch: 1,
    payload: { ...wire.payload, authority: 'router', requestIdSource: 'sdk_header' } }])
  expect(createEviction(ledger.open())(now).removed).toBe(0)
})

it('withdraws a large closed activity by complete request groups and never reports a fragment as a full reply', () => {
  const rows = work('large', midnight, 1)
  rows.splice(3, 0, ...Array.from({ length: 230 }, (_, i) => model('large', midnight + 4, i + 2)))
  ledger.append(rows)
  const db = ledger.open()
  const step = createEviction(db)
  const page = step(now)
  expect(page.more).toBe(true)
  expect(page.removed).toBeLessThanOrEqual(200)
  expect(createUsageDetails(ledger, createUsageQueries(ledger)).messages({ conversationId: 'chat', messageIds: ['large'] }).large).toBeNull()
  expect(step(now).removed + page.removed).toBe(rows.length)
  expect(db.prepare('SELECT COUNT(*) FROM p_daily_tokens').pluck().get()).toBe(0)
  expect(db.prepare('SELECT COUNT(*) FROM p_activity').pluck().get()).toBe(0)
})
