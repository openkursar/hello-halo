import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { UsageComponents, UsageQuery } from '../../../../src/shared/types/usage'
import { createDatabaseManager } from '../../../../src/main/platform/store/node'
import { materializeFact, type UsageFact } from '../../../../src/main/services/usage/facts'
import { createArchiveSimulation } from '../../../../src/main/services/usage/ledger/archive-aggregate'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { usageMigrations } from '../../../../src/main/services/usage/ledger/schema'
import { mergeUsage, normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { usageComposition } from '../../../../src/main/services/usage/query/composition'

const day = 86_400_000
const at = Date.UTC(2026, 4, 1)
const range = { from: at - day, to: at + day }
const query: UsageQuery = { period: 'year', offset: 0, timezone: 'UTC' }
const context = { workKind: 'team', trigger: 'user_message', channel: 'desktop', initiator: 'owner',
  app: { key: 'actor' }, workspace: { key: 'project' }, team: { key: 'group' } } as const
const member = { activityId: 'activity', context }
const sourceRun = randomUUID()
const reported = normalizeUsage({ input: 100, output: 15, cacheRead: 60, cacheCreation: 10, reasoning: 7, total: 115 }, {}, [], true)

function send(index: number, usage: UsageComponents, model = 'real', time = at): UsageFact<'model_dispatch'> {
  const requestId = `rr_${time - 1}_${randomUUID()}`
  return { ...materializeFact({ ...member, sourceRun, sourceSeq: index, eventId: `dispatch:${index}`, kind: 'model_dispatch',
    requestId, attempt: 1, dispatch: 1, payload: { authority: 'router', model: { key: model }, usage,
      startedAt: time - 1, endedAt: time, firstTokenAt: null, outcome: 'succeeded' } }, time), tzOffsetMin: 0 }
}

let directory: string
let path: string
let ledger: ReturnType<typeof createUsageDatabase>
const composition = (filters: Partial<UsageQuery> = {}, period = range) => usageComposition(ledger.open(), { ...query, ...filters }, period)
const activities = () => ledger.open().prepare(`SELECT activity_id, day, total, estimated, observations, cache_read, cache_known, cache_estimated
  FROM p_activity_tokens WHERE observations > 0 ORDER BY day, model_dim, workspace_dim`).all()

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'halo-usage-archive-'))
  path = join(directory, 'usage.db')
  ledger = createUsageDatabase(path)
})
afterEach(() => {
  ledger.close(true)
  rmSync(directory, { recursive: true, force: true })
})

it.each([true, false])('replaces SDK evidence and reassigns only the matching anonymous sends (router first: %s)', async routerFirst => {
  const first = { ...send(1, reported, 'real', at - 1), activityId: undefined, context: undefined }
  const last = { ...first, occurredAt: at, dispatch: 2, eventId: 'last', payload: { ...first.payload, endedAt: at,
    model: { key: 'fallback' }, usage: normalizeUsage({ output: 4 }, { input: 3, cacheRead: 2 }, ['cacheCreation']) } }
  const mirror: UsageFact<'model_attempt'> = { ...first, ...member, eventId: 'sdk', kind: 'model_attempt', dispatch: undefined,
    payload: { ...first.payload, model: { key: 'alias' }, authority: 'sdk', usage: normalizeUsage({ total: 1000 }) } }
  const anonymous = { ...send(2, normalizeUsage({ output: 1 }), 'unknown'), context: undefined, activityId: undefined }
  ledger.append(routerFirst ? [first, last] : [mirror])
  expect(composition()?.measured?.total).toBe(routerFirst ? 124 : 1000)
  ledger.append(routerFirst ? [mirror, anonymous] : [first, last, anonymous])
  expect(ledger.append([mirror, last]).inserted).toBe(0)
  const memberQuery: UsageQuery = { ...query, source: 'team', teamIds: ['group'], appIds: ['actor'], workspaceIds: ['project'] }
  expect(composition({ source: 'other' })?.measured?.total).toBe(1)
  expect(composition({ models: ['alias'] })).toBeUndefined()
  expect(composition({ ...memberQuery, teamIds: ['other'] })).toBeUndefined()
  expect(composition(memberQuery)?.unsplittable).toBeUndefined()
  expect(composition(memberQuery)).toMatchObject({ input: { value: 33, quality: 'estimated' }, output: { value: 19, quality: 'reported' },
    cacheRead: { value: 62, quality: 'estimated' }, cacheCreation: { value: 10, quality: 'reported' }, reasoning: { value: 7 },
    measured: { total: 124, estimated: 5, coverage: 'partial' } })
  expect(composition({ models: ['fallback'] })?.cacheCreation).toEqual({ value: 0, quality: 'zero_filled' })
  expect(composition(memberQuery, { from: at - day, to: at })?.measured?.total).toBe(115)
  const before = { composition: composition(), activities: activities() }
  expect(before.activities).toEqual([
    { activity_id: 'activity', day: '2026-04-30', total: 115, estimated: 0, observations: 1, cache_read: 60, cache_known: 1, cache_estimated: 0 },
    { activity_id: 'activity', day: '2026-05-01', total: 9, estimated: 5, observations: 1, cache_read: 2, cache_known: 1, cache_estimated: 1 },
    { activity_id: '', day: '2026-05-01', total: 1, estimated: 0, observations: 1, cache_read: 0, cache_known: 0, cache_estimated: 0 },
  ])
  ledger.setMeta('projection_version', 9)
  ledger.close(true)
  ledger.open()
  await vi.waitFor(() => expect(ledger.ready).toBe(true))
  expect({ composition: composition(), activities: activities() }).toEqual(before)
})

it('keeps cache coverage independent from missing output and cache writes across filters and archival', async () => {
  const zero = normalizeUsage({ input: 10, cacheRead: 0 })
  const missing = normalizeUsage({ input: 40 }, {}, ['cacheRead'])
  const unsplit = normalizeUsage({ input: 50 }, {}, [], true)
  ledger.append([send(1, zero, 'zero'), send(2, missing, 'missing'), send(3, unsplit, 'inclusive'), send(4, reported)])
  function check() {
    for (const [models, rows, value, partial] of [
      [['zero', 'real'], [zero, reported], 60, false],
      [['zero', 'missing'], [missing, zero], 0, true],
      [['inclusive', 'real'], [reported, unsplit], 60, true],
      [['missing', 'inclusive'], [missing, unsplit], 0, false],
    ] as const) {
      const summary = composition({ models: [...models] })!
      const detail = mergeUsage(rows)
      expect(summary.cacheRead).toEqual(detail.cacheRead)
      expect(summary.cacheRead.value).toBe(value)
      expect(Boolean(summary.cacheReadPartial)).toBe(partial)
      expect(Boolean(detail.cacheReadPartial)).toBe(partial)
      expect(summary.measured?.total).toBe(detail.measured?.total)
    }
  }
  check()
  expect(createArchiveSimulation(ledger.open(), { allowTemporaryCleanup: true })(at + 35 * day).archived).toBe(4)
  check()
})

it('retains mixed quality and unsplittable totals through archival, without reading requests at query time', async () => {
  const values = [reported, normalizeUsage({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }),
    normalizeUsage({ input: 3 }, {}, [], true), normalizeUsage({ total: 11 }), normalizeUsage()]
  const facts = values.map((usage, i) => send(i + 1, usage))
  ledger.append(facts)
  const expected = mergeUsage(values)
  const before = composition()
  expect(before).toMatchObject({ inputInclusive: true, unsplittable: true, input: expected.input, output: expected.output,
    cacheRead: expected.cacheRead, cacheCreation: expected.cacheCreation, reasoning: expected.reasoning, measured: expected.measured })
  const db = ledger.open()
  expect(createArchiveSimulation(db, { allowTemporaryCleanup: true })(at + 35 * day).archived).toBe(values.length)
  expect(db.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(0)
  ledger.setMeta('projection_version', 9)
  ledger.close(true)
  ledger.open()
  await vi.waitFor(() => expect(ledger.ready).toBe(true))
  expect(composition()).toEqual(before)
  expect(activities()).toMatchObject([{ total: 129, observations: 5, cache_read: 60, cache_known: 2 }])
  expect(ledger.append(facts).inserted).toBe(0)
})

it('keeps totals from older archives and unversioned receipts without presenting a fragment as the full split', async () => {
  const manager = createDatabaseManager(path)
  try {
    const db = manager.getAppDatabase()
    manager.runMigrations(db, 'usage', usageMigrations.slice(0, 5))
    db.exec(`INSERT INTO meta VALUES ('projection_version','9');
      INSERT INTO dim(id,kind,key,first_seen_at,last_seen_at) VALUES (1,'model','real',1,1);
      INSERT INTO archive_tokens VALUES ('activity','2026-05-01','team',0,0,0,1,${at},17,3,0,1,0,1,0,0);`)
  } finally { manager.closeAll() }
  ledger.open()
  await vi.waitFor(() => expect(ledger.ready).toBe(true))
  ledger.append([send(1, reported), send(2, { ...reported, normalizationVersion: undefined }, 'old'), send(3, reported, 'new')])
  expect(composition()).toMatchObject({ unsplittable: true, cacheReadPartial: true, cacheRead: { value: 120 },
    input: { value: null }, output: { value: null }, measured: { total: 362 } })
  expect(composition({ models: ['real'] })).toMatchObject({ cacheReadPartial: true, cacheRead: { value: 60 }, measured: { total: 132 } })
  expect(composition({ models: ['old'] })).toBeUndefined()
  expect(composition({ models: ['new'] })?.measured?.total).toBe(115)
  expect(composition({ models: ['real'], workspaceIds: ['project'] })?.measured?.total).toBe(115)
  expect(activities()).toMatchObject([{ total: 17, estimated: 3, cache_known: 0, observations: 1 },
    { total: 115, estimated: 0, cache_known: 1, observations: 1 }, { total: 115, cache_known: 0 }, { total: 115, cache_known: 1 }])
})
