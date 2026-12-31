import { join } from 'node:path'
import { utilityProcess } from 'electron'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { analytics } from '../../../../src/main/services/analytics'
import type { UsageChannel } from '../../../../src/main/services/analytics/usage'
import { getUsageService, initUsage, shutdownUsage } from '../../../../src/main/services/usage'
import { materializeFact } from '../../../../src/main/services/usage/facts'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { createEviction } from '../../../../src/main/services/usage/ledger/eviction'
import { createUsageWriter } from '../../../../src/main/services/usage/ledger/writer'
import { createUsageTelemetryUploader } from '../../../../src/main/services/usage/telemetry'
import { deliveryStatus, usageTelemetryLedger } from '../../../../src/main/services/usage/telemetry-ledger'
import { forkWorker } from './worker-harness'

vi.mock('../../../../src/main/foundation/config.service', () => ({ getHaloDir: () => globalThis.__HALO_TEST_DIR__ }))
vi.mock('../../../../src/main/services/analytics', () => ({
  analytics: { whenSettled: async () => {}, usageChannel: () => channel },
}))
vi.mock('electron', () => ({ app: { getVersion: () => 'test' }, utilityProcess: { fork: vi.fn() } }))
vi.mock('../../../../src/main/services/usage/query/read-worker.ts?modulePath', () => ({ default: 'reader' }))
vi.mock('../../../../src/main/services/usage/ledger/write-worker.ts?modulePath', () => ({ default: 'writer' }))
vi.mock('../../../../src/main/services/usage/query/csv-worker.ts?modulePath', () => ({ default: 'csv' }))

const minute = 60_000
const stamp = { generation: 'current', target: 'target', policy: 'policy', profiles: false, revisions: false }
const prior = { ...stamp, generation: 'prior' }
const trigger = (eventId: string, at: number, telemetry = stamp) => materializeFact({ kind: 'trigger', eventId,
  payload: { trigger: 'manual', decision: 'skipped' }, telemetry }, at)
let path: string
let channel: UsageChannel
beforeEach(() => {
  path = join(globalThis.__HALO_TEST_DIR__, 'usage.db')
  channel = { grant: { stamp, fields: [], ack: 'atomic', context: {
    userId: 'fixture', appVersion: '1.0.0', platform: 'darwin', arch: 'arm64' } },
    signal: new AbortController().signal, send: vi.fn(async () => 'accepted' as const) }
  vi.mocked(utilityProcess.fork).mockReset().mockImplementation(() => forkWorker(globalThis.__HALO_TEST_DIR__, 'writer'))
})
afterEach(async () => {
  vi.useRealTimers()
  await shutdownUsage()
})

it('reports grant and age restrictions without issuing tickets or invalidating a receipt', () => {
  const now = Date.now(), week = 7 * 86_400_000
  const ledger = createUsageDatabase(':memory:', () => now)
  try {
    ledger.append([trigger('old', now - week - 1), trigger('boundary', now - week), trigger('revoked', now, prior),
      trigger('target', now, { ...stamp, target: 'other' }), trigger('policy', now, { ...stamp, policy: 'other' })])
    expect(deliveryStatus(ledger, null, now).delivery).toMatchObject({ pending: 0, restricted: 5, skipped: 5, oldestAt: null })
    expect(deliveryStatus(ledger, stamp, now).delivery).toMatchObject({ pending: 1, restricted: 3, expired: 1, skipped: 4, oldestAt: now - week })
    expect(ledger.open().prepare('SELECT issued, pending FROM usage_delivery_state').get()).toEqual({ issued: 0, pending: 5 })
    const transport = usageTelemetryLedger(ledger, () => now)
    const page = transport.read(channel.grant)!
    expect(page.tickets).toEqual([1])
    expect(deliveryStatus(ledger, prior, now).delivery).toMatchObject({ pending: 0, skipped: 5 })
    transport.checkpoint({ ...page.receipt, accepted: 1, through: page.tickets[0] })
    expect(deliveryStatus(ledger, stamp, now).delivery).toMatchObject({ accepted: 1, pending: 0, skipped: 4 })
  } finally { ledger.close(true) }
})

it('reclaims revoked references before newer local history and rolls back the restriction with the deletion', () => {
  const now = Date.now()
  const ledger = createUsageDatabase(':memory:', () => now)
  try {
    const db = ledger.open()
    ledger.append(Array.from({ length: 100 }, (_, i) => trigger(`revoked-${i}`, now - 5 * minute + i, prior)))
    expect(createEviction(db)(now).removed).toBe(0)
    ledger.append([{ ...trigger('local', now - 4 * minute), telemetry: undefined }])
    db.exec("CREATE TRIGGER blocked BEFORE DELETE ON fact BEGIN SELECT RAISE(ABORT,'interrupted'); END")
    const evict = createEviction(db)
    expect(() => evict(now, null)).toThrow('interrupted')
    expect(ledger.status().delivery).toMatchObject({ pending: 100, restricted: 0, expired: 0 })
    db.exec('DROP TRIGGER blocked')
    expect(evict(now, null).removed).toBe(100)
    expect(db.prepare('SELECT event_id FROM fact').pluck().all()).toEqual(['local'])
    expect(ledger.status().delivery).toMatchObject({ pending: 0, restricted: 100, skipped: 100, expired: 0 })
  } finally { ledger.close(true) }
})

it('keeps current tickets and offline work while distinguishing obsolete grants from expired deliveries', () => {
  const now = Date.now(), week = 7 * 86_400_000
  const ledger = createUsageDatabase(':memory:', () => now)
  try {
    ledger.append([trigger('in-flight', now - week)])
    const transport = usageTelemetryLedger(ledger, () => now)
    const page = transport.read(channel.grant)!
    expect(page.tickets).toEqual([1])
    ledger.append([trigger('offline', now - 3 * minute), trigger('expired', now - week - 1),
      trigger('revoked', now - 3 * minute, prior), trigger('revoked-old', now - week - 1, prior),
      trigger('target', now - 3 * minute, { ...stamp, target: 'other' }),
      trigger('policy', now - 3 * minute, { ...stamp, policy: 'other' }), trigger('recent', now - minute, prior)])
    const db = ledger.open()
    expect(createEviction(db)(now, stamp).removed).toBe(5)
    expect(db.prepare('SELECT event_id FROM fact ORDER BY seq').pluck().all()).toEqual(['in-flight', 'offline', 'recent'])
    transport.checkpoint({ ...page.receipt, through: 1, accepted: 1 })
    expect(ledger.status().delivery).toMatchObject({ pending: 2, restricted: 4, expired: 1, accepted: 1, skipped: 5 })
  } finally { ledger.close(true) }
})

it('resumes a retired activity without mistaking a revoked delivery for an expired one during startup', () => {
  const now = Date.now()
  const ledger = createUsageDatabase(':memory:', () => now)
  try {
    ledger.append([{ ...trigger('retired', now - 3 * minute, prior), activityId: 'retired' }])
    ledger.setMeta('eviction_activity', 'retired')
    ledger.setMeta('eviction_seq', 1)
    const evict = createEviction(ledger.open())
    expect(evict(now)).toEqual({ removed: 0, more: false })
    expect(ledger.status().delivery).toMatchObject({ pending: 1, restricted: 0, expired: 0 })
    expect(evict(now, stamp)).toMatchObject({ removed: 1, restricted: 1 })
    expect(ledger.status().delivery).toMatchObject({ pending: 0, restricted: 1, expired: 0 })
  } finally { ledger.close(true) }
})

it('does not equate pending activation with a disabled grant in the isolated writer', async () => {
  const channelState = vi.spyOn(analytics, 'usageChannel').mockReturnValue(null)
  let settle!: (ready: boolean) => void
  const ready = new Promise<boolean>(resolve => { settle = resolve })
  const activation = vi.spyOn(analytics, 'whenSettled').mockReturnValue(ready)
  const stamps: unknown[] = []
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => forkWorker(globalThis.__HALO_TEST_DIR__, 'writer', {
    observed(job) { if (job.method === 'status') stamps.push(job.retentionStamp) },
  }))
  try {
    initUsage(vi.fn())
    expect(utilityProcess.fork).not.toHaveBeenCalled()
    const { queries } = getUsageService()
    await queries.status()
    settle(true)
    await new Promise<void>(resolve => setImmediate(resolve))
    await queries.status()
    channelState.mockReturnValue(channel)
    await queries.status()
    expect(stamps).toEqual([undefined, null, stamp])
    expect(channel.send).not.toHaveBeenCalled()
  } finally { activation.mockRestore(); channelState.mockRestore() }
})

it('sleeps on a blocked read, then retries a rebuild and transient failure only after new work', async () => {
  vi.useFakeTimers()
  const read = vi.fn().mockReturnValueOnce(null).mockReturnValueOnce('rebuilding')
    .mockRejectedValueOnce(new Error('transient')).mockReturnValue('empty')
  const uploader = createUsageTelemetryUploader({ channel: () => channel, read, paused: () => false, checkpoint: vi.fn(), random: () => 0.5 })
  try {
    uploader.start()
    await vi.advanceTimersByTimeAsync(5 * minute)
    expect(read).not.toHaveBeenCalled()
    uploader.capture()
    await vi.advanceTimersByTimeAsync(5 * minute)
    expect(read).toHaveBeenCalledOnce()
    uploader.committed()
    await vi.advanceTimersByTimeAsync(8 * minute)
    expect(read).toHaveBeenCalledTimes(4)
    expect(channel.send).not.toHaveBeenCalled()
  } finally { uploader.stop() }
})

it('settles a legacy batch even if storage pauses while awaiting the receipt', async () => {
  vi.useFakeTimers()
  let suspended = false
  const ledger = createUsageDatabase(':memory:')
  channel.grant.ack = 'legacy'
  channel.send = vi.fn(async () => { suspended = true; return 'accepted' as const })
  const uploader = createUsageTelemetryUploader({ ...usageTelemetryLedger(ledger), channel: () => channel,
    paused: () => false, suspended: () => suspended, random: () => 0.5 })
  try {
    ledger.append([trigger('pending', Date.now())])
    uploader.capture()
    await vi.advanceTimersByTimeAsync(2 * minute)
    expect(ledger.status().delivery).toMatchObject({ accepted: 1, pending: 0 })
    expect(channel.send).toHaveBeenCalledOnce()
  } finally { uploader.stop(); ledger.close(true) }
})

it('rechecks a grant withdrawn during a status read and never starts delivery for the obsolete result', async () => {
  const ledger = createUsageDatabase(path)
  try { ledger.append([trigger('revoked', Date.now())]) } finally { ledger.close(true) }
  const grant = new AbortController()
  channel.signal = grant.signal
  const changed = vi.fn()
  const reads: string[] = []
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => forkWorker(globalThis.__HALO_TEST_DIR__, 'writer', {
    observed(job) {
      reads.push(job.method)
      if (job.method === 'status') grant.abort()
    },
  }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  initUsage(changed)
  expect((await getUsageService().queries.status()).delivery).toMatchObject({ pending: 0, restricted: 1 })
  await vi.advanceTimersByTimeAsync(3 * minute)
  expect(changed).toHaveBeenCalledWith(expect.objectContaining({ delivery: true }))
  expect(reads).not.toContain('read')
  expect(utilityProcess.fork).toHaveBeenCalledOnce()
  expect(channel.send).not.toHaveBeenCalled()
})

it('wakes on a status read after low disk and finds the permitted record behind a full page of old grants', async () => {
  const now = Date.now() - 1000
  const ledger = createUsageDatabase(path)
  try {
    ledger.append([...Array.from({ length: 200 }, (_, i) => trigger(`prior-${i}`, now, prior)), trigger('current', now + 1)])
  } finally { ledger.close(true) }
  let stopped!: () => void
  const exit = new Promise<void>(resolve => { stopped = resolve })
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => {
    const child = forkWorker(globalThis.__HALO_TEST_DIR__, 'writer', { fault: 'low-disk' })
    child.once('exit', stopped)
    return child
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  initUsage(vi.fn())
  const { queries } = getUsageService()
  await vi.advanceTimersByTimeAsync(3 * minute)
  expect(utilityProcess.fork).not.toHaveBeenCalled()
  expect(await queries.status()).toMatchObject({ storage: { paused: true }, delivery: { pending: 0, unverified: 1, restricted: 200 } })
  await vi.advanceTimersByTimeAsync(minute)
  await exit
  await vi.advanceTimersByTimeAsync(5 * minute)
  expect(utilityProcess.fork).toHaveBeenCalledOnce()
  expect(channel.send).not.toHaveBeenCalled()
  expect(await queries.status()).toMatchObject({ storage: { paused: false }, delivery: { pending: 0, unverified: 1, restricted: 200 } })
  await vi.advanceTimersByTimeAsync(minute)
  await vi.waitFor(() => expect(channel.send).toHaveBeenCalledOnce(), { timeout: 3000 })
  expect(vi.mocked(channel.send).mock.calls[0][0].keys).toHaveLength(1)
  expect((await queries.status()).delivery).toMatchObject({ pending: 0, restricted: 200, accepted: 1 })
})

it('keeps an unclean marker through low-disk retirement and reports one unknown gap on host replacement', async () => {
  let stopped!: () => void
  const exit = new Promise<void>(resolve => { stopped = resolve })
  vi.mocked(utilityProcess.fork).mockImplementation(() => {
    const child = forkWorker(globalThis.__HALO_TEST_DIR__, 'writer', { fault: 'low-disk' })
    child.once('exit', stopped)
    return child
  })
  const writer = createUsageWriter(path, () => {})
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    writer.enqueue(trigger('not-written', Date.now()))
    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(() => expect(writer.suspended).toBe(true), { timeout: 3000 })
    await vi.advanceTimersByTimeAsync(minute)
    await exit
    const db = new Database(path, { readonly: true })
    try {
      expect(db.prepare("SELECT value FROM meta WHERE key='clean_shutdown'").pluck().get()).toBe('0')
      expect(db.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(0)
    } finally { db.close() }
    vi.useRealTimers()
    await writer.shutdown()
    const next = createUsageDatabase(path)
    try {
      await next.openWorker(true)
      await vi.waitFor(() => expect(next.status().rebuilding).toBeNull())
      const rows = next.open().prepare("SELECT payload FROM fact WHERE kind='recording_gap'").pluck().all() as string[]
      expect(rows).toHaveLength(1)
      expect(JSON.parse(rows[0])).toMatchObject({ reason: 'unclean_shutdown', knownLost: null })
    } finally { next.close(true) }
  } finally { writer.terminate() }
})
