import { randomUUID } from 'node:crypto'
import { materializeFact, type UsageFact } from '../facts'
import type { UsageDatabase } from './database'

const CAPACITY = 5_000
const BATCH = 200
const FLUSH_DELAY_MS = 1_000

export function createUsageWriter(database: UsageDatabase, changed: () => void, clock = Date.now) {
  let queue: UsageFact[] = []
  let loss: { reason: string; from: number; to: number; knownLost: number } | undefined
  let timer: NodeJS.Timeout | NodeJS.Immediate | undefined
  let timerKind: 'timeout' | 'immediate' | undefined
  let failures = 0
  let retryAt = 0
  let closed = false
  let disabled = false
  let lastEnqueuedAt = 0
  let conflictWarningAt = Number.NEGATIVE_INFINITY

  function cancelScheduled() {
    if (timerKind === 'immediate') clearImmediate(timer as NodeJS.Immediate)
    if (timerKind === 'timeout') clearTimeout(timer as NodeJS.Timeout)
    timer = undefined
    timerKind = undefined
  }

  function lose(reason: string, from: number, to: number, count: number) {
    if (loss) {
      loss.from = Math.min(loss.from, from)
      loss.to = Math.max(loss.to, to)
      loss.knownLost += count
    } else {
      loss = { reason, from, to, knownLost: count }
      console.warn('[Usage] Usage records dropped', { reason })
    }
  }

  function schedule() {
    if (closed || disabled || (!queue.length && !loss)) return
    const delay = Math.max(0, retryAt - clock())
    if (delay) {
      if (timer) return
      timerKind = 'timeout'
      timer = setTimeout(tick, delay).unref()
    } else if (queue.length >= BATCH) {
      if (timerKind === 'immediate') return
      cancelScheduled()
      timerKind = 'immediate'
      timer = setImmediate(tick).unref()
    } else if (!timer) {
      timerKind = 'timeout'
      timer = setTimeout(tick, FLUSH_DELAY_MS).unref()
    }
  }

  function tick() {
    cancelScheduled()
    flush()
    schedule()
  }

  function flush() {
    if (disabled) return false
    if (loss && queue.length < CAPACITY * .8) {
      queue.push(materializeFact({ kind: 'recording_gap', eventId: `gap:${randomUUID()}`, payload: loss }, clock()))
      loss = undefined
    }
    if (!queue.length) return true
    const batch = queue.slice(0, BATCH)
    try {
      const { inserted, conflicts } = database.append(batch)
      if (!database.writable) {
        if (!disabled) console.warn('[Usage] Recording suspended; queued usage records will not be written', { count: queue.length })
        disabled = true
        queue = []
        loss = undefined
        return false
      }
      queue.splice(0, batch.length)
      if (failures) console.info('[Usage] Usage writes recovered', { pending: queue.length })
      failures = 0
      retryAt = 0
      if (conflicts && clock() - conflictWarningAt >= 60_000) {
        conflictWarningAt = clock()
        console.warn('[Usage] Conflicting usage facts rejected', { count: conflicts })
      }
      if (inserted) changed()
      return true
    } catch (error) {
      if (!failures) console.error('[Usage] Usage writes failed; backing off', { code: (error as { code?: string }).code, pending: queue.length })
      failures++
      retryAt = clock() + Math.min(60_000, 5_000 * 2 ** Math.min(failures - 1, 4))
      if (failures >= 3 && batch.some(fact => fact.kind !== 'recording_gap')) {
        queue.splice(0, batch.length)
        for (const fact of batch) {
          if (fact.kind === 'recording_gap') queue.push(fact)
          else lose('write_failed', fact.occurredAt, fact.occurredAt, 1)
        }
      }
      return false
    }
  }

  function enqueue(fact: UsageFact) {
    if (closed || disabled) return
    lastEnqueuedAt = clock()
    if (queue.length < CAPACITY) queue.push(fact)
    else lose('queue_overflow', fact.occurredAt, fact.occurredAt, 1)
    schedule()
  }

  function reset() {
    cancelScheduled()
    queue = []
    loss = undefined
    disabled = false
    failures = 0
    retryAt = 0
    lastEnqueuedAt = 0
  }

  async function shutdown() {
    closed = true
    cancelScheduled()
    const deadline = clock() + 1_000
    while (queue.length || loss) {
      if (clock() >= deadline || !flush()) {
        console.warn('[Usage] Usage shutdown could not drain all queued records', { pending: queue.length })
        database.close(false)
        return
      }
      if (queue.length) await new Promise<void>(resolve => setImmediate(resolve))
    }
    database.close(true)
  }

  return { enqueue, reset, shutdown, get pending() { return queue.length }, get lastEnqueuedAt() { return lastEnqueuedAt } }
}
