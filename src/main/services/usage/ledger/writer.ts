import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import type { UsageFact } from '../facts'
import type { DeliveryRetentionStamp, UsageTelemetryAck, UsageTelemetryGrant, UsageTelemetryStamp } from '../telemetry-contract'
import { createFactQueue } from './queue'
import { createWriterProcess } from './writer-process'
import type { DeletedKind, LedgerCommit } from './writer-protocol'

const FLUSH_DELAY_MS = 1_000
const DELETE_LIMIT = 2_000
const DELETE_BYTES = 512 * 1024

export function createUsageWriter(database: string, changed: (reset?: boolean, commit?: LedgerCommit) => void,
  retentionStamp?: DeliveryRetentionStamp) {
  const queue = createFactQueue()
  const deletions = new Set<Promise<unknown>>()
  let deleteCount = 0
  let deleteBytes = 0
  let timer: NodeJS.Timeout | undefined
  let urgent = false
  let inFlight: Promise<void> | undefined
  let ledgerId: string | undefined
  let retryAt = 0
  let failures = 0
  let attempts = 0
  let closed = false
  let clearing = false
  let disabled = false
  let uncertain = false
  let paused = false
  let conflictWarningAt = -Infinity
  const busy = () => clearing || !!inFlight || (!disabled && ((!paused && queue.pending) || deleteCount > 0))
  // An idle writer can retire with a paused queue, but only this host can still drain it.
  const clean = () => !queue.pending && !deleteCount && !uncertain
  const worker = createWriterProcess(database, changed, busy, clean, retentionStamp)

  function cancelScheduled() {
    clearTimeout(timer)
    timer = undefined
    urgent = false
  }

  function schedule() {
    if (closed || clearing || disabled || inFlight || !queue.pending || paused) return
    const delay = Math.max(0, retryAt - Date.now())
    const immediate = !delay && queue.fullBatch
    if (timer && (!immediate || urgent)) return
    cancelScheduled()
    urgent = immediate
    timer = setTimeout(() => {
      cancelScheduled()
      inFlight = flush().finally(() => { inFlight = undefined; schedule() })
    }, immediate ? 0 : delay || FLUSH_DELAY_MS).unref()
  }

  function suspend(reason: string) {
    console.warn('[Usage] Recording suspended', { reason, pending: queue.count, deletions: deleteCount })
    disabled = true
    cancelScheduled()
    changed(true)
  }

  async function flush() {
    try {
      ledgerId ??= (await worker.call('open', undefined)).ledgerId
      const batch = queue.batch()
      if (!batch.facts.length) return
      const commit = await worker.call('append', batch, ledgerId)
      queue.settle()
      if (commit.conflicts && Date.now() - conflictWarningAt >= 60_000) {
        conflictWarningAt = Date.now()
        console.warn('[Usage] Conflicting usage facts rejected', { count: commit.conflicts })
      }
      // A lost ACK can return zero inserts on replay, but still advances the reader's version.
      if (commit.inserted || attempts) changed(false, attempts ? { ...commit, days: null, workDays: null } : commit)
      attempts = 0
      if (failures) console.info('[Usage] Writes recovered', { pending: queue.count })
      failures = 0
      retryAt = 0
      paused = false
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      if (code === 'USAGE_LEDGER_CHANGED' || code === 'USAGE_LEDGER_NOT_WRITABLE') { suspend(code); return }
      if (closed && disabled) return
      if (!failures) {
        console.warn('[Usage] Backing off writer', { pending: queue.count, deletions: deleteCount, storage: code === 'USAGE_STORAGE_PAUSED' })
        changed(true)
      }
      failures++
      retryAt = Date.now() + Math.min(60_000, 500 * 2 ** Math.min(failures - 1, 7))
      if (code === 'USAGE_STORAGE_PAUSED') {
        paused = true
        retryAt = Date.now() + 1_000
      } else if (ledgerId && ++attempts >= 3) {
        queue.settle('write_failed')
        attempts = 0
      }
    }
  }

  function enqueue(fact: UsageFact, liveDispatch?: string) {
    if (closed || disabled) return
    if (paused && Date.now() >= retryAt) { paused = false; retryAt = 0 }
    if (paused) queue.lose('storage_paused', fact.occurredAt, fact.telemetry)
    else queue.admit(fact, liveDispatch)
    schedule()
  }

  // A native session loses its reverse lookup on deletion. Keep only its opaque key, without revoking unrelated reads.
  async function markChatDeleted(key: string) {
    if (closed || clearing || uncertain) throw new Error('USAGE_LEDGER_BUSY')
    const task = (async () => {
      if (!ledgerId && !queue.pending && !inFlight) {
        try { await lstat(database) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
          throw error
        }
      }
      await worker.call('deleted', { kind: 'chat', keys: [key] }, ledgerId)
    })()
    deletions.add(task)
    try { await task } finally { deletions.delete(task) }
  }

  async function markDeleted(kind: DeletedKind, keys: readonly string[], stopReaders?: () => Promise<unknown>) {
    if (!keys.length) return
    if (closed || clearing || uncertain || deleteCount + keys.length > DELETE_LIMIT) throw new Error('USAGE_LEDGER_BUSY')
    let bytes = 0
    for (const key of keys) {
      if (!key || key.length > 256) throw new Error('USAGE_INVALID_IDENTIFIER')
      bytes += Buffer.byteLength(key)
    }
    if (deleteBytes + bytes > DELETE_BYTES) throw new Error('USAGE_LEDGER_BUSY')
    deleteCount += keys.length
    deleteBytes += bytes
    const barrier = (async () => {
      if (stopReaders) {
        let deadline: NodeJS.Timeout | undefined
        const timeout = new Promise<void>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('USAGE_LEDGER_BUSY')), 5_000).unref()
        })
        try { await Promise.race([stopReaders(), timeout]) } finally { clearTimeout(deadline) }
      }
      ledgerId ??= (await worker.call('open', undefined)).ledgerId
      await worker.call('deleted', { kind, keys }, ledgerId)
    })()
    deletions.add(barrier)
    try { await barrier }
    finally {
      deletions.delete(barrier)
      deleteCount -= keys.length
      deleteBytes -= bytes
      // A lost acknowledgement can still mean that names were removed.
      changed(true)
    }
  }

  async function replace(nextId: string) {
    ledgerId ??= (await worker.call('open', undefined)).ledgerId
    try { await worker.call('clear', { nextId }, ledgerId) }
    catch (error) {
      // The process may have exited after rename but before replying. Never replay old data on an unknown ledger.
      for (const delay of [0, 600, 1_200, 2_500]) {
        if (delay) await wait(delay)
        const replaced = await worker.call('verify', { nextId }, ledgerId).catch(() => undefined)
        if (replaced) return
        if (replaced === false) throw error
      }
      uncertain = true
      suspend('unconfirmed_replacement')
      throw new Error('USAGE_LEDGER_CHANGED')
    }
  }

  async function clear(stopReaders: () => Promise<unknown>, reset: () => void) {
    if (deleteCount) throw new Error('USAGE_LEDGER_BUSY')
    clearing = true
    cancelScheduled()
    let deadline: NodeJS.Timeout | undefined
    try {
      const timeout = new Promise<void>((_, reject) => {
        deadline = setTimeout(() => {
          console.warn('[Usage] Could not quiesce ledger readers and writer before clear')
          reject(new Error('USAGE_LEDGER_BUSY'))
        }, 5_000).unref()
      })
      await Promise.race([Promise.all([stopReaders(), inFlight]), timeout])
      clearTimeout(deadline)
      const nextId = randomUUID()
      await replace(nextId)
      ledgerId = nextId
      queue.reset()
      attempts = failures = retryAt = 0
      disabled = uncertain = paused = false
      reset()
      changed(true)
    } finally { clearTimeout(deadline); clearing = false; schedule() }
  }

  function assertReadable() {
    if (clearing || closed || uncertain || deleteCount) throw new Error('USAGE_LEDGER_BUSY')
  }
  async function snapshot(exporting = false) {
    assertReadable()
    const current = await worker.call('snapshot', { exporting }, ledgerId)
    assertReadable()
    if (ledgerId && ledgerId !== current.ledgerId) throw new Error('USAGE_LEDGER_CHANGED')
    ledgerId = current.ledgerId
    return current
  }
  async function status(stamp: UsageTelemetryStamp | null = null) {
    const result = await worker.call('status', stamp, ledgerId)
    if (paused && !result.storage?.paused) {
      paused = false
      retryAt = 0
      cancelScheduled()
      schedule()
    }
    if ((disabled || (failures >= 3 && !paused)) && result.recording !== 'disabled_newer_db') result.recording = 'error'
    return result
  }
  function telemetryRead(grant: UsageTelemetryGrant) {
    assertReadable()
    return worker.call('read', grant, ledgerId)
  }
  function telemetryCheckpoint(ack: UsageTelemetryAck) {
    assertReadable()
    return worker.call('checkpoint', ack, ledgerId)
  }

  async function shutdown() {
    closed = true
    cancelScheduled()
    await Promise.allSettled([inFlight, ...deletions])
    while (!disabled && queue.pending) {
      await flush()
      if (failures) break
    }
    if (queue.pending || deleteCount) console.warn('[Usage] Shutdown left uncommitted usage', { pending: queue.count, deletions: deleteCount })
    await worker.close(clean())
  }

  function terminate() {
    closed = disabled = true
    cancelScheduled()
    worker.terminate()
  }
  return { enqueue, markDeleted, markChatDeleted, clear, shutdown, terminate, status, snapshot, telemetryRead, telemetryCheckpoint,
    get blocked() { return clearing || closed || uncertain || deleteCount > 0 },
    get suspended() { return disabled || paused },
    get pending() { return queue.count }, get bytes() { return queue.bytes } }
}
