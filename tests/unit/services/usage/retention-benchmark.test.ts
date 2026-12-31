import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, statfsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { USAGE_RETENTION_GIB, type UsageInputProfile } from '../../../../src/shared/types/usage'
import { materializeFact } from '../../../../src/main/services/usage/facts'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const budget = USAGE_RETENTION_GIB * GiB
const available = () => {
  const disk = statfsSync(tmpdir())
  return disk.bavail * disk.bsize
}

it.skipIf(process.env.HALO_BENCH_USAGE_RETENTION !== '1')('distinguishes a pinned WAL from a full ledger and reclaims while accepting writes', async () => {
  const free = available()
  if (free < 8 * GiB) throw new Error('Retention benchmark requires 8 GiB free on the temporary volume')
  const started = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'halo-usage-archive-'))
  const path = join(dir, 'usage.db')
  const at = Date.parse('2026-02-01T00:00:00Z')
  const now = at + 15 * 86_400_000
  const ledger = createUsageDatabase(path, () => now)
  let reader: Database.Database | undefined
  let written = 0, removed = 0
  const sourceRun = randomUUID()
  const usage = normalizeUsage({ input: 3200, output: 10, cacheRead: 0, cacheCreation: 0 })
  const inputProfile: UsageInputProfile = {
    version: 1, basis: 'openai', estimatorVersion: 1, coverage: 'complete', categories: [['tool_result', 3200]], flags: [],
    sources: Array.from({ length: 32 }, () => ['tool_result', randomUUID(), 100, 100, 0, 0]),
  }
  const receipt = (seq: number, time = at + seq) => {
    const requestId = `rr_${time}_${randomUUID()}`
    return materializeFact({ kind: 'model_attempt', requestId, eventId: `ma:${requestId}#1`, sourceRun, sourceSeq: seq,
      attempt: 1, payload: { authority: 'sdk', model: { key: 'model' }, startedAt: time, firstTokenAt: null, endedAt: time + 1,
        outcome: 'succeeded', usage, inputProfile } }, time + 1)
  }
  const snapshot = () => {
    const { reusableBytes = 0, usedBytes = 0, paused } = ledger.status().storage!
    const file = (suffix: string) => statSync(path + suffix, { throwIfNoEntry: false })?.size ?? 0
    const db = ledger.open()
    const pages = Number(db.pragma('page_count', { simple: true })) * Number(db.pragma('page_size', { simple: true }))
    return { written, removed, paused, db: file(''), wal: file('-wal'), shm: file('-shm'), reusableBytes,
      usedBytes, occupied: pages - reusableBytes, elapsedMs: Math.round(performance.now() - started) }
  }
  function guard() {
    if (performance.now() - started > 150_000 || available() < 4 * GiB || snapshot().usedBytes > budget + 128 * MiB) {
      throw new Error('Retention benchmark exceeded time or space budget')
    }
  }
  const fill = (pin: boolean) => {
    while (pin ? snapshot().usedBytes < budget : !ledger.maintaining) {
      if (written % 1024 === 0) guard()
      if (pin && !reader && statSync(path).size >= budget - 108 * MiB) {
        reader = new Database(path, { readonly: true })
        reader.exec('BEGIN; SELECT total FROM p_daily_tokens LIMIT 1')
      }
      const batch = Array.from({ length: 32 }, (_, i) => receipt(written + i + 1))
      written += ledger.append(batch).inserted
    }
    expect(ledger.status().storage?.paused).toBe(false)
    expect(ledger.maintaining).toBe(!pin)
    return snapshot()
  }
  try {
    const db = ledger.open()
    const pinned = fill(true)
    expect(reader?.inTransaction).toBe(true)
    expect(pinned.wal).toBeGreaterThan(32 * MiB)
    expect(db.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(written)
    reader!.close()
    reader = undefined
    db.pragma('wal_checkpoint(TRUNCATE)')
    const released = snapshot()
    expect(released.paused).toBe(false)
    const full = fill(false)
    expect(full.occupied).toBeGreaterThanOrEqual(budget)
    await yieldToLoop()
    expect(ledger.maintaining).toBe(true)
    expect(ledger.append([receipt(++written, now)]).inserted).toBe(1)
    while (ledger.maintaining) { guard(); await yieldToLoop() }
    removed = written - Number(db.prepare('SELECT COUNT(*) FROM fact').pluck().get())
    expect(removed).toBeGreaterThan(0)
    expect(db.prepare('SELECT MIN(seq) FROM fact').pluck().get()).toBe(removed + 1)
    const recovered = snapshot()
    expect(recovered.paused).toBe(false)
    expect(recovered.occupied).toBeLessThan(budget - 64 * MiB)
    expect(ledger.append([receipt(written + 1, now)]).inserted).toBe(1)
    written++
    expect(db.prepare('SELECT SUM(total) FROM p_daily_tokens').pluck().get()).toBe((written - removed) * 3210)
    expect(db.prepare('SELECT COUNT(*) FROM archive_tokens').pluck().get()).toBe(0)
    expect(db.prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(written - removed)
    expect(db.prepare('SELECT SUM(carried) FROM p_input_source').pluck().get()).toBe((written - removed) * 3200)
    expect(ledger.status().storage?.detailSince).toBeGreaterThan(at)
    const resumed = snapshot()
    ledger.close(true)
    console.log('[Usage retention benchmark]', JSON.stringify({ free, pinned, released, full, recovered, resumed, closedBytes: statSync(path).size }))
  } finally {
    reader?.close()
    ledger.close(false)
    rmSync(dir, { recursive: true, force: true })
    expect(existsSync(dir)).toBe(false)
  }
}, 165_000)
