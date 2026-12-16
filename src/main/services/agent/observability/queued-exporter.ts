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
}

/** Attempts (initial send + retries) before a trace is dropped with a warning. */
export const MAX_ATTEMPTS = 3
/** Per-request ceiling so a hung endpoint cannot hold the queue forever. */
export const FETCH_TIMEOUT_MS = 10_000
/** In-memory pending bound: full turn content queues here, so it cannot grow without limit. */
export const MAX_PENDING_TRACES = 50
/** Request-body ceiling for one OTLP POST; oversized payloads are truncated with a marker. */
export const MAX_BATCH_BYTES = 4 * 1024 * 1024

interface PendingTrace {
  trace: NormalizedTrace
  attempts: number
  /** Prepared once before enqueueing — retries must not repeat the work. */
  prepared: unknown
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

  export(trace: NormalizedTrace): Promise<void> {
    if (this.pending.length >= MAX_PENDING_TRACES) {
      // During a drain the head is in flight — evict the oldest WAITING
      // entry, never the in-flight one.
      const evictIndex = this.drainPromise && this.pending.length > 1 ? 1 : 0
      const evicted = this.pending.splice(evictIndex, 1)[0]
      console.warn(`[Observability] Pending queue full — dropping oldest trace ${evicted?.trace.id}`)
    }
    this.pending.push({ trace, attempts: 0, prepared: this.prepare(trace) })
    return this.ensureDrain()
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
      if (idx === -1) continue // evicted while in flight — nothing to remove
      if (synced) {
        this.pending.splice(idx, 1)
        continue
      }
      if (entry.attempts >= MAX_ATTEMPTS) {
        console.warn(`[Observability] Dropping trace ${entry.trace.id} after ${entry.attempts} attempts`)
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
