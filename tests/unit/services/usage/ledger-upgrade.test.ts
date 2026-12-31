import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import type { InstalledApp } from '../../../../src/main/apps/manager'
import { runUsageName, usageApp } from '../../../../src/main/apps/runtime/usage-identity'
import { createDatabaseManager } from '../../../../src/main/platform/store/node'
import { markAppName, ownerNaming } from '../../../../src/main/services/analytics/reporting-names'
import { materializeFact } from '../../../../src/main/services/usage/facts'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { usageMigrations } from '../../../../src/main/services/usage/ledger/schema'
import { planUsageCsv, usageCsvLines } from '../../../../src/main/services/usage/query/csv'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'

const disk = vi.hoisted(() => ({ path: '', size: 0, free: 4 * 1024 ** 3 }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, statfsSync: () => ({ bavail: disk.free, bsize: 1 }), statSync: (path: string, options: object) => path === disk.path && disk.size
    ? { size: disk.size } : fs.statSync(path, options) }
})

const at = Date.parse('2026-11-17T14:00:00Z')
const plan = planUsageCsv({ period: 'week', offset: 0, timezone: 'UTC' }, at + 100)
const privateLabel = 'Local delegation · member'
const app = { id: 'actor', specId: 'generated', spec: { name: privateLabel, author: 'Halo', store: { install_source: 'manual' } } } as InstalledApp
const context = { workKind: 'team', trigger: 'user_message', channel: 'desktop', initiator: 'owner', app: usageApp(app) } as const
const start = materializeFact({ kind: 'activity_started', activityId: 'work', eventId: 'start', context, payload: { acceptedAt: at } }, at)
const segment = materializeFact({ kind: 'segment_started', activityId: 'work', segmentId: 'segment', eventId: 'segment', context,
  payload: { executionId: 'work', engine: 'halo', provenance: 'new' } }, at)

beforeEach(() => {
  disk.path = join(globalThis.__HALO_TEST_DIR__, 'usage.db')
  disk.size = 0
  disk.free = 4 * 1024 ** 3
})

it('continues recording at the disk floor while a projection rebuild waits for its own reserve', async () => {
  let ledger = createUsageDatabase(disk.path)
  try {
    ledger.append([start])
    ledger.open().exec(`ALTER TABLE p_segment DROP COLUMN workspace_dim;
      ALTER TABLE p_activity_time DROP COLUMN workspace_dim;
      DROP TABLE p_activity_tokens;
      DROP TABLE p_activity_day;
      DROP INDEX p_activity_moved;
      ALTER TABLE p_activity DROP COLUMN moved;`)
    ledger.setMeta('projection_version', 11)
    ledger.close(true)
    disk.free = 1024 ** 3
    ledger = createUsageDatabase(disk.path)
    expect(ledger.status()).toMatchObject({ storage: { paused: false, canRebuild: false }, rebuilding: { progress: 0 } })
    expect(ledger.append([segment]).inserted).toBe(1)
    ledger.close(true)
    disk.free += 64 * 1024 ** 2
    ledger = createUsageDatabase(disk.path)
    ledger.open()
    await vi.waitFor(() => expect(ledger.ready).toBe(true))
    expect(ledger.open().prepare('SELECT COUNT(*) FROM p_segment').pluck().get()).toBe(1)
    expect(ledger.append([start, segment]).inserted).toBe(0)
  } finally { ledger.close(true) }
})

function previousLedger(clean: boolean) {
  const manager = createDatabaseManager(disk.path)
  try {
    const db = manager.getAppDatabase()
    manager.runMigrations(db, 'usage', usageMigrations.slice(0, 4))
    db.prepare("INSERT INTO dim(kind,key,display_name,first_seen_at,last_seen_at,exportable) VALUES ('app', 'actor', ?, ?, ?, 1)")
      .run(privateLabel, at, at)
    db.prepare("INSERT INTO meta VALUES ('host_run_id', 'old'), ('host_pid', ?), ('clean_shutdown', ?)").run(String(process.pid), String(Number(clean)))
  } finally { manager.closeAll() }
}

it('upgrades a clean idle ledger despite PID reuse and withdraws unverifiable export rights without changing local names', () => {
  previousLedger(true)
  const ledger = createUsageDatabase(disk.path, Date.now, undefined, { runId: 'new', pid: process.pid })
  try {
    const db = ledger.open()
    expect(db.prepare('SELECT display_name,exportable FROM dim').get()).toEqual({ display_name: privateLabel, exportable: 0 })
    const keyOnly = { ...context, app: { key: app.id } }
    ledger.append([{ ...start, context: keyOnly }, { ...segment, context: keyOnly }])
    const csv = () => [...usageCsvLines(db, plan)].join('')
    expect(csv()).toContain('activity,')
    expect(csv()).not.toContain(privateLabel)
    const skipped = (app: { key: string; name?: string; localOnly?: boolean }, step: number) => materializeFact({
      kind: 'trigger', eventId: `check:${step}`, context: { ...context, app, trigger: 'periodic_check', initiator: 'system' },
      payload: { trigger: 'periodic_check', decision: 'skipped', reasonCode: 'paused' },
    }, at + step)
    ledger.append([skipped(usageApp(app), 1), skipped({ key: app.id, name: privateLabel }, 2)])
    expect(csv()).not.toContain(privateLabel)
    expect(runUsageName(app).appNameLocalOnly).toBe(true)
    const verified = markAppName({ ...app, spec: { ...app.spec, name: 'Owner label' } }, ownerNaming)
    ledger.append([skipped(usageApp(verified), 3)])
    expect(runUsageName(verified).appNameLocalOnly).toBe(false)
    expect(csv()).toContain('Owner label')
    ledger.append([skipped(usageApp(structuredClone(verified)), 4)])
    expect(csv()).not.toContain('Owner label')
  } finally { ledger.close(true) }
})

it('does not invent a running clock or a shutdown for ownerless work after a dirty v3 upgrade', async () => {
  const manager = createDatabaseManager(disk.path)
  try {
    const db = manager.getAppDatabase()
    manager.runMigrations(db, 'usage', usageMigrations.slice(0, 3))
    db.exec(`INSERT INTO meta VALUES ('clean_shutdown','0'), ('projection_version','8'), ('recording_started_at','${at}')`)
    const insert = db.prepare(`INSERT INTO fact(event_id, kind, v, occurred_at, observed_at, tz_offset_min, day, activity_id,
      segment_id, work_kind, app_dim, team_dim, workspace_dim, context, payload)
      VALUES (?, ?, 1, ?, ?, 0, '2026-11-17', ?, ?, 'team', 0, 0, 0, ?, ?)`)
    const add = (event: string, kind: string, activity: string, payload: object, segmentId: string | null = null) =>
      insert.run(event, kind, at, at, activity, segmentId, JSON.stringify(context), JSON.stringify(payload))
    add('started', 'activity_started', 'work', start.payload)
    add('segment', 'segment_started', 'work', segment.payload, 'segment')
    add('waiting', 'activity_started', 'pending', start.payload)
    add('do:decision', 'decision_opened', 'pending', { decisionId: 'decision', questionCount: 1 })
  } finally { manager.closeAll() }

  for (const phase of ['upgrade', 'reopen', 'rebuild', 'recover']) {
    const ledger = createUsageDatabase(disk.path, () => at + 60_000)
    try {
      const db = ledger.open()
      await vi.waitFor(() => expect(ledger.ready).toBe(true))
      const details = createUsageDetails(ledger, createUsageQueries(ledger), () => at + 60_000)
      expect(details.detail({ activityId: 'work' })).toMatchObject({ row: { status: 'unknown', endedAt: null }, split: null })
      expect(details.detail({ activityId: 'pending' })?.row.status).toBe('awaiting')
      expect(db.prepare('SELECT ended_at FROM p_segment').pluck().get()).toBeNull()
      expect(db.prepare("SELECT COUNT(*) FROM fact WHERE kind IN ('segment_ended', 'activity_ended')").pluck().get()).toBe(0)
      expect([...usageCsvLines(db, plan)].join('')).toContain(',unknown,')
      if (phase !== 'recover') expect(db.prepare('SELECT COUNT(*) FROM p_gap').pluck().get()).toBe(1)
      if (phase === 'reopen') ledger.setMeta('projection_version', 0)
      if (phase === 'recover') {
        ledger.append([materializeFact({ kind: 'activity_resumed', activityId: 'work', eventId: 'resume', context,
          payload: { executionId: 'later', acceptedAt: at + 60_000 } }, at + 60_000)])
        expect(details.detail({ activityId: 'work' })?.row.status).toBe('running')
      }
    } finally { ledger.close(phase !== 'rebuild', phase === 'reopen') }
  }
})

it('leaves an unclean legacy ledger alone when the recorded PID is still alive', () => {
  previousLedger(false)
  const ledger = createUsageDatabase(disk.path, Date.now, undefined, { runId: 'new', pid: process.pid })
  try { expect(ledger.open).toThrow('USAGE_LEDGER_BUSY') }
  finally { ledger.close(false) }
  const manager = createDatabaseManager(disk.path)
  try {
    const db = manager.getAppDatabase()
    expect(db.prepare("SELECT value FROM meta WHERE key='host_run_id'").pluck().get()).toBe('old')
    expect(db.prepare('SELECT exportable FROM dim').pluck().get()).toBe(1)
  } finally { manager.closeAll() }
})

it('recovers for read and export without pausing recording at the former storage threshold', async () => {
  let ledger = createUsageDatabase(disk.path)
  try {
    ledger.append([start, segment])
    const MiB = 1024 * 1024
    disk.size = 1700 * MiB
    expect(ledger.append([materializeFact({ kind: 'trigger', eventId: `trigger:${disk.size}:${ledger.getMeta('fact_high_water')}`,
      payload: { trigger: 'system', decision: 'skipped' } }, at)]).inserted).toBe(1)
    ledger.close(false)
    ledger = createUsageDatabase(disk.path)
    disk.size = 2010 * MiB
    ledger.open()
    await vi.waitFor(() => expect(ledger.maintaining).toBe(false))
    expect(ledger.ready).toBe(true)
    disk.size = 1700 * MiB
    expect(ledger.status().storage).toMatchObject({ paused: false, canRebuild: true, canExport: true })
    await vi.waitFor(() => expect(ledger.ready).toBe(true))
    expect(ledger.exportPath()).toBe(disk.path)
    expect([...usageCsvLines(ledger.open(), plan)].join('')).toContain('activity,')
    expect(ledger.open().prepare('SELECT status FROM p_activity').pluck().get()).toBe('unknown')
    expect(ledger.append([materializeFact({ kind: 'trigger', eventId: `trigger:${disk.size}:${ledger.getMeta('fact_high_water')}`,
      payload: { trigger: 'system', decision: 'skipped' } }, at)]).inserted).toBe(1)
  } finally { ledger.close(true) }
})
