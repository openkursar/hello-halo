/**
 * Observability — exporter contract, bounds, and the shared retry queue.
 * Concrete targets (langfuse v4, generic OTLP, LangSmith) build on this.
 *
 * One drain loop at a time (shared by exports and dispose), removal by
 * reference (an in-flight entry is never discarded by an eviction), bounded
 * depth: full turn content queues in memory, so a dead endpoint must not
 * grow it without limit.
 */

import type { NormalizedTrace } from './model'

export type ExportTarget = 'langfuse' | 'otlp' | 'langsmith'

export interface ObservabilityExporter {
  readonly kind: ExportTarget
  /**
   * Export one turn trace. Resolves when the trace is accepted ('synced') or
   * queued for a later retry — never throws into the caller; the stream must
   * never break because reporting did.
   */
  export(trace: NormalizedTrace): Promise<void>
  /** Flush pending retries (best effort — each attempt is bounded by the request timeout). */
  dispose(): Promise<void>
  /** Drop every queued trace without sending (disable / destination change). */
  discard(): void
}

/** Attempts (initial send + retries) before a trace is dropped with a warning. */
export const MAX_ATTEMPTS = 3
/** Per-request ceiling so a hung endpoint cannot hold the queue forever. */
export const FETCH_TIMEOUT_MS = 10_000
/** In-memory pending bound: full turn content queues here, so it cannot grow without limit. */
export const MAX_PENDING_TRACES = 50
/** Retained-bytes bound: original records plus prepared payloads together. */
export const MAX_PENDING_BYTES = 64 * 1024 * 1024

function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}
/** Request-body ceiling for one OTLP POST; oversized payloads are truncated with a marker. */
export const MAX_BATCH_BYTES = 4 * 1024 * 1024

interface PendingTrace {
  trace: NormalizedTrace
  attempts: number
  /** Prepared once before enqueueing — retries must not repeat the work. */
  prepared: unknown
  /** Retained size (original record + prepared payload) for the bytes bound. */
  bytes: number
}

export abstract class QueuedExporter implements ObservabilityExporter {
  abstract readonly kind: ExportTarget
  private readonly pending: PendingTrace[] = []
  private drainPromise: Promise<boolean> | null = null

  protected abstract send(trace: NormalizedTrace, prepared: unknown): Promise<boolean>

  /** Prepare the wire payload once per trace lifecycle (before queueing). */
  protected prepare(_trace: NormalizedTrace): unknown {
    return undefined
  }

  private retainedBytes = 0

  /** Evict the oldest WAITING entry and account its bytes. The in-flight
   * head is selected only when no drain is running (then pending[0] is
   * waiting, not in flight). */
  private evictOldestWaiting(): void {
    const evictIndex = this.drainPromise && this.pending.length > 1 ? 1 : 0
    const evicted = this.pending.splice(evictIndex, 1)[0]
    if (evicted) {
      this.retainedBytes -= evicted.bytes
      console.warn(`[Observability] Pending bound reached — dropping waiting trace ${evicted.trace.id}`)
    }
  }

  export(trace: NormalizedTrace): Promise<void> {
    const prepared = this.prepare(trace)
    const bytes = byteSize(trace) + byteSize(prepared)
    // Bound BOTH record count and retained bytes; a stalled receiver with
    // large results must not grow memory without limit. A failed send keeps
    // counting until the entry is actually released (removal subtracts); the
    // in-flight head counts from admission until its send settles.
    if (this.drainPromise && this.pending.length > 0) {
      // A drain is running: pending[0] is in flight and is NEVER evicted.
      // Make room from the waiting entries; if the incoming trace still
      // cannot fit behind the in-flight head, drop the incoming one.
      while (this.pending.length > 1 &&
             (this.pending.length >= MAX_PENDING_TRACES || this.retainedBytes + bytes > MAX_PENDING_BYTES)) {
        this.evictOldestWaiting()
      }
      if (this.pending.length >= MAX_PENDING_TRACES || this.retainedBytes + bytes > MAX_PENDING_BYTES) {
        console.warn(`[Observability] Pending bound reached — dropping incoming trace ${trace.id}`)
        return Promise.resolve()
      }
    } else {
      // No drain running: pending[0] (if any) is waiting and may be evicted.
      while (this.pending.length > 0 &&
             (this.pending.length >= MAX_PENDING_TRACES || this.retainedBytes + bytes > MAX_PENDING_BYTES)) {
        this.evictOldestWaiting()
      }
    }
    // An entry larger than the entire budget is admitted alone: everything
    // older has been evicted above (or nothing was queued, or the in-flight
    // head stays and later arrivals are dropped), it is attempted up to
    // MAX_ATTEMPTS, and its own bytes are accounted from admission.
    this.retainedBytes += bytes
    this.pending.push({ trace, attempts: 0, prepared, bytes })
    return this.ensureDrain()
  }

  /** Discard every queued trace without sending (disable/destination change). */
  discard(): void {
    this.pending.length = 0
    this.retainedBytes = 0
  }

  /** Currently retained bytes (original records + prepared payloads). Test-visible. */
  retainedSize(): number {
    return this.retainedBytes
  }

  private ensureDrain(): Promise<void> {
    if (!this.drainPromise) {
      this.drainPromise = this.drainLoop().then((endedEmpty) => {
        this.drainPromise = null
        // A trace queued in the gap between the loop's last length check and
        // this clearing must not wait for a third export to be attempted.
        // A failure-driven break (head awaiting its next retry) is left for
        // the next export, preserving the spread-out retry contract.
        if (endedEmpty && this.pending.length > 0) void this.ensureDrain()
        return endedEmpty
      })
    }
    return this.drainPromise.then(() => undefined)
  }

  /** Drains until the queue is empty; returns true when it ended empty. */
  private async drainLoop(): Promise<boolean> {
    while (this.pending.length > 0) {
      const entry = this.pending[0]
      entry.attempts += 1
      let synced = false
      try {
        synced = await this.send(entry.trace, entry.prepared)
      } catch (error) {
        console.warn(`[Observability] Export failed (trace ${entry.trace.id}):`, error instanceof Error ? error.message : error)
      }
      // Removal is by reference: the queue may have been reordered while the
      // attempt was in flight; a blind shift could discard an unattempted trace.
      const idx = this.pending.indexOf(entry)
      if (idx === -1) continue // evicted while in flight — bytes already accounted
      // Bytes count until the entry is ACTUALLY released: only a removal
      // (synced, drop after MAX_ATTEMPTS) subtracts; a failed send that
      // stays queued for retry keeps counting.
      if (synced) {
        this.retainedBytes -= entry.bytes
        this.pending.splice(idx, 1)
        continue
      }
      if (entry.attempts >= MAX_ATTEMPTS) {
        console.warn(`[Observability] Dropping trace ${entry.trace.id} after ${entry.attempts} attempts`)
        this.retainedBytes -= entry.bytes
        this.pending.splice(idx, 1)
        continue
      }
      // Not synced: retry with the next export or dispose.
      return false
    }
    return true
  }

  dispose(): Promise<void> {
    return this.ensureDrain()
  }
}
