import { readdirSync, statfsSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type Database from 'better-sqlite3'
import { USAGE_RETENTION_GIB } from '../../../../shared/types/usage'

const MiB = 1024 * 1024
const workspaceBytes = USAGE_RETENTION_GIB * 1024 * MiB
export const diskFloor = 1024 * MiB
const rebuildReserve = 64 * MiB
const exportReserve = 2 * 64 * MiB

interface UsageFootprint {
  usedBytes: number
  reusableBytes: number
  availableBytes?: number
  ledgerBytes?: number
}

export function storageBudget({ usedBytes, ledgerBytes = usedBytes, reusableBytes, availableBytes }: UsageFootprint, reclaiming = false) {
  // A reader can pin a large WAL. Duplicated pages are not a reason to erase history.
  const occupied = ledgerBytes - reusableBytes
  const roomFor = (extra: number) => availableBytes !== undefined && availableBytes >= diskFloor + extra
  const reason = availableBytes === undefined ? 'disk_unavailable' : availableBytes < diskFloor ? 'low_disk' : undefined
  const reclaim = !reason && occupied >= workspaceBytes - (reclaiming ? rebuildReserve : 0)
  const nearLimit = occupied >= workspaceBytes - 4 * MiB
  return { paused: Boolean(reason), reason, reclaim, nearLimit, canRebuild: roomFor(rebuildReserve), canExport: roomFor(exportReserve) }
}

function size(path: string) { return statSync(path, { throwIfNoEntry: false })?.size ?? 0 }

function backupSize(path: string) {
  const directory = dirname(path)
  const prefixes = ['', '-shm', '-wal'].map(suffix => `${basename(path)}${suffix}.corrupt.`)
  let total = 0
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isFile() && prefixes.some(prefix => entry.name.startsWith(prefix))) total += size(join(directory, entry.name))
  }
  return total
}

export function createStorageMonitor(db: Database.Database) {
  const pageBytes = db.pragma('page_size', { simple: true }) as number
  const freePages = db.prepare('PRAGMA freelist_count').pluck()
  const detailSince = db.prepare("SELECT value FROM meta WHERE key = 'detail_since'").pluck()
  let backupBytes: number | undefined
  let availableBytes: number | undefined
  let measureAfter = 0
  const pages = db.prepare('PRAGMA page_count').pluck()
  let previousReason: string | undefined

  function measure(now: number): UsageFootprint {
    const reusableBytes = (freePages.get() as number) * pageBytes
    if (db.memory) return { usedBytes: 0, reusableBytes: 0, availableBytes: Number.MAX_SAFE_INTEGER }
    const usedBytes = size(db.name) + size(`${db.name}-wal`) + size(`${db.name}-shm`)
    if (now >= measureAfter) {
      const disk = statfsSync(dirname(db.name))
      availableBytes = disk.bavail * disk.bsize
      measureAfter = now + 1_000
    }
    backupBytes ??= backupSize(db.name)
    const ledgerBytes = (pages.get() as number) * pageBytes
    return { usedBytes, ledgerBytes, reusableBytes, availableBytes }
  }

  return (reclaiming = false) => {
    const now = performance.now()
    let footprint: UsageFootprint
    let code: string | undefined
    try {
      footprint = measure(now)
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code
      footprint = { usedBytes: 0, reusableBytes: 0 }
    }
    const budget = storageBudget(footprint, reclaiming)
    if (budget.reason !== previousReason) {
      if (budget.reason) console.warn('[Usage] Recording paused by storage budget', { reason: budget.reason, code, ...footprint })
      else console.info('[Usage] Recording storage available again', footprint)
      previousReason = budget.reason
    }
    const since = detailSince.get()
    return { ...footprint, ...budget, backupBytes, detailSince: since == null ? undefined : Number(since) }
  }
}
