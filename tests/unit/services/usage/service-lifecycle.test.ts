import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { utilityProcess } from 'electron'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getUsageService, initUsage, markUsageDeleted, shutdownUsage, usageReadGeneration } from '../../../../src/main/services/usage'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { materializeFact } from '../../../../src/main/services/usage/facts'
import { forkWorker } from './worker-harness'

let dir: string
vi.mock('../../../../src/main/foundation/config.service', () => ({ getHaloDir: () => dir }))
vi.mock('../../../../src/main/services/analytics', () => ({
  analytics: { whenSettled: async () => {}, usageChannel: () => null }, isUsageTelemetryEnabled: () => false,
}))
vi.mock('electron', () => ({ app: { getVersion: () => 'test' }, utilityProcess: { fork: vi.fn() } }))
vi.mock('../../../../src/main/services/usage/query/read-worker.ts?modulePath', () => ({ default: 'reader' }))
vi.mock('../../../../src/main/services/usage/ledger/write-worker.ts?modulePath', () => ({ default: 'writer' }))
vi.mock('../../../../src/main/services/usage/query/csv-worker.ts?modulePath', () => ({ default: 'csv' }))

const query = { period: 'year', offset: 0, timezone: 'UTC' } as const
const changed = vi.fn()
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'halo-usage-service-'))
  changed.mockReset()
  vi.mocked(utilityProcess.fork).mockReset().mockImplementation(path => forkWorker(dir, path as 'writer' | 'reader' | 'csv'))
  initUsage(changed)
  expect(utilityProcess.fork).not.toHaveBeenCalled()
})
afterEach(async () => {
  vi.useRealTimers()
  await shutdownUsage()
  rmSync(dir, { recursive: true, force: true })
})

it('uses a single isolated reader for the dashboard, replies and details and a separate CSV writer', async () => {
  const { queries, collector } = getUsageService()
  const at = Date.now()
  for (let i = 0; i < 200; i++) collector.add({ kind: 'activity_started', activityId: `a${i}`, eventId: `event-${i}`,
    context: { workKind: 'space_chat', initiator: 'owner', channel: 'desktop', trigger: 'user_message' }, payload: { acceptedAt: at } })
  await vi.waitFor(async () => expect((await queries.status()).recording).toBe('on'), { timeout: 3000 })
  const [summary, detail, messages, anomalies, sources] = await Promise.all([queries.summary(query), queries.detail({ activityId: 'a1' }),
    queries.messages({ conversationId: 'conversation', messageIds: ['reply'] }), queries.anomalies(query), queries.sources(query)])
  expect(summary.gapCount).toBe(0)
  expect(detail?.row.activityId).toBe('a1')
  expect(messages).toEqual({ reply: null })
  expect(anomalies).toEqual([])
  expect(sources.rows).toEqual([])
  const plan = await queries.planCsv(query)
  const csv = await queries.writeCsv(plan, new AbortController().signal, null, async path => readFileSync(path, 'utf8'))
  expect(csv).toContain('Halo AI usage')
  expect(vi.mocked(utilityProcess.fork).mock.calls.map(([path]) => path)).toEqual(['writer', 'reader', 'csv'])
})

function seedWorkspace() {
  const ledger = createUsageDatabase(join(dir, 'usage.db'))
  const context = { workKind: 'space_chat', trigger: 'user_message', initiator: 'owner', channel: 'desktop',
    workspace: { key: 'space', name: 'Private workspace' } } as const
  const at = Date.now()
  try {
    ledger.append([materializeFact({ kind: 'activity_started', activityId: 'a', context, eventId: 'started', payload: { acceptedAt: at } }, at)])
  } finally { ledger.close(true) }
}

it('does not treat an unwritten queue during shutdown as a never-started ledger', async () => {
  const at = Date.now()
  getUsageService().collector.add({ kind: 'activity_started', activityId: 'a', eventId: 'start', payload: { acceptedAt: at } })
  const closed = shutdownUsage()
  await expect(markUsageDeleted('workspace', 'space')).rejects.toThrow('USAGE_NOT_READY')
  await closed
})

it.each(['delete-before', 'delete-after', 'ack'] as const)('fences reads until name removal is durable, including writer interruption: %s', async fault => {
  seedWorkspace()
  if (fault !== 'ack') vi.mocked(utilityProcess.fork).mockImplementationOnce(() => forkWorker(dir, 'writer', { fault }))
  const service = getUsageService()
  const generation = usageReadGeneration()
  const plan = await service.queries.planCsv(query)
  const removing = markUsageDeleted('workspace', 'space')
  expect(usageReadGeneration()).not.toBe(generation)
  await expect(service.queries.planCsv(query)).rejects.toThrow('USAGE_LEDGER_BUSY')
  expect(() => service.queries.writeCsv(plan, new AbortController().signal, null, async () => {})).toThrow('USAGE_LEDGER_CLEARING')
  if (fault === 'ack') await removing
  else await expect(removing).rejects.toThrow()
  await shutdownUsage()
  await expect(markUsageDeleted('app', 'actor')).rejects.toThrow('USAGE_NOT_READY')
  initUsage(changed)
  const { queries } = getUsageService()
  await vi.waitFor(async () => expect((await queries.status()).rebuilding).toBeNull())
  const csv = await queries.writeCsv(await queries.planCsv(query), new AbortController().signal, null, async path => readFileSync(path, 'utf8'))
  expect(csv).toContain('activity,')
  expect(csv.includes('Private workspace')).toBe(fault === 'delete-before')
})

it.each(['format_version', 'projection_version', 'incompatible', 'rebuilding'] as const)('browses only verified, complete newer ledgers: %s', async mode => {
  seedWorkspace()
  const path = join(dir, 'usage.db')
  const db = new Database(path)
  const at = Date.UTC(new Date().getUTCFullYear(), 0, 1)
  const compatible = mode === 'format_version' || mode === 'projection_version'
  try {
    db.prepare("UPDATE meta SET value='999' WHERE key=?").run(mode === 'format_version' ? mode : 'projection_version')
    if (mode === 'incompatible') db.exec('ALTER TABLE p_daily_tokens RENAME COLUMN total TO incompatible_total')
    if (mode === 'rebuilding') db.exec("UPDATE meta SET value='999' WHERE key='rebuild_version'")
    db.exec("ALTER TABLE p_activity ADD COLUMN future TEXT DEFAULT 'Future private text'")
    db.prepare("UPDATE meta SET value='1' WHERE key='recording_started_at'").run()
    db.prepare("INSERT INTO meta VALUES ('detail_since', ?)").run(String(at))
  } finally { db.close() }
  const before = readFileSync(path)
  const { queries } = getUsageService()
  expect(await queries.status()).toMatchObject({ recording: 'disabled_newer_db', newerDatabase: compatible ? 'read_only' : 'incompatible' })
  if (compatible) {
    expect((await queries.status()).detailSince).toBe(at)
    expect(await queries.summary(query)).toMatchObject({ gapCount: 0, previousRange: null, previousTokens: null, previousWorkMs: null, previousActivities: null })
    const detail = await queries.detail({ activityId: 'a' })
    expect(detail?.row.label.workspaceName).toBe('Private workspace')
    expect(JSON.stringify(detail)).not.toContain('Future private text')
  } else await expect(queries.summary(query)).rejects.toThrow('USAGE_LEDGER_NOT_WRITABLE')
  await expect(queries.planCsv(query)).rejects.toThrow('USAGE_LEDGER_NOT_WRITABLE')
  await expect(markUsageDeleted('workspace', 'space')).rejects.toThrow('USAGE_LEDGER_NOT_WRITABLE')
  await expect(getUsageService().clear()).rejects.toThrow('USAGE_LEDGER_NOT_WRITABLE')
  await shutdownUsage()
  expect(readFileSync(path).equals(before)).toBe(true)
})

it('bounds the whole shutdown even when the writer is stalled', async () => {
  const pending = vi.fn()
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => forkWorker(dir, 'writer', { fault: 'stall',
    observed: job => { if (job.method === 'append') pending() } }))
  const service = getUsageService()
  for (let i = 0; i < 200; i++) service.collector.add({ kind: 'activity_started', activityId: `a${i}`, eventId: `as:${i}`, payload: { acceptedAt: Date.now() } })
  await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce(), { timeout: 3000 })
  const { observer } = service.collector
  const context = { workKind: 'space_chat', initiator: 'owner', channel: 'desktop', trigger: 'user_message', conversationId: 'c' } as const
  const start = performance.now()
  observer.opened({ key: 'test', engine: 'halo', kind: 'session', routed: false })
  observer.attached?.('test', { context })
  observer.frame('test', { type: 'system', subtype: 'init' })
  const finish = observer.claimTurn?.('test')
  const sent = performance.now()
  service.collector.input(context, 'merged')
  const appended = performance.now()
  observer.frame('test', { type: 'system', subtype: 'tool_outcome', v: 1, tool_use_id: 'call', tool_name: 'Read', outcome: 'succeeded' })
  const tool = performance.now()
  finish?.('cancelled', 'user_stop')
  const stopped = performance.now()
  expect(service.collector.activeCount).toBe(0)
  expect(stopped - start).toBeLessThan(200)
  await shutdownUsage()
  const shutdown = performance.now() - stopped
  console.log('[Usage observer with stalled writer]', { send: sent - start, append: appended - sent, tool: tool - appended, stop: stopped - tool, shutdown })
  expect(shutdown).toBeLessThan(2_000)
})

it('waits for the reader to exit on clear and refuses a file selection from before the clear', async () => {
  const service = getUsageService()
  const plan = await service.queries.planCsv(query)
  const reader = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn(() => true) })
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => {
    queueMicrotask(() => reader.emit('spawn'))
    return reader as unknown as Electron.UtilityProcess
  })
  const result = expect(service.queries.tools({ ...query, view: 'tools' })).rejects.toThrow('USAGE_READ_CANCELLED')
  await vi.waitFor(() => expect(reader.postMessage).toHaveBeenCalledTimes(1))
  const clearing = service.clear()
  await result
  expect(() => service.queries).toThrow('USAGE_LEDGER_CLEARING')
  expect(reader.kill).toHaveBeenCalledTimes(1)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  reader.emit('exit', 0)
  await clearing
  const deliver = vi.fn()
  expect(() => service.queries.writeCsv(plan, new AbortController().signal, join(dir, 'old.csv'), deliver)).toThrow('USAGE_LEDGER_CLEARING')
  expect(deliver).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(2000)
  expect(changed.mock.calls).toEqual([[{ at: expect.any(Number), reset: true }]])
  expect((await service.queries.status()).recording).toBe('not_started')
})
