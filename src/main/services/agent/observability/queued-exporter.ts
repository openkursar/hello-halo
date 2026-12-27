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
  export(trace: NormalizedTrace, scope?: string): Promise<void>
  /** Flush pending retries (best effort — each attempt is bounded by the request timeout). */
  dispose(): Promise<void>
  /** Drop every queued trace without sending (destination change). */
  discard(): void
  /** Drop only one scope's queued traces, preserving independently enabled scopes. */
  discardScope(scope: string): void
  /** Scope keys currently queued (used to reconcile on settings changes). */
  pendingScopes(): string[]
  /** Set the live retry-eligibility policy checked before each send. */
  setScopePolicy(fn: (scope: string) => boolean): void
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
  /** Owning scope key (digital human appId, or 'global'). */
  scope: string
  /** Marked cancelled when its scope is discarded mid-flight. */
  cancelled: boolean
}

export abstract class QueuedExporter implements ObservabilityExporter {
  abstract readonly kind: ExportTarget
  private pending: PendingTrace[] = []
  private inFlight: PendingTrace | null = null
  private drainPromise: Promise<void> | null = null
  private disposed = false
  /** Live policy: should this scope's queued entries still be sent at retry time? */
  private canRetryScope: ((scope: string) => boolean) | null = null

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
    const evictIndex = this.inFlight ? 1 : 0
    const evicted = this.pending.splice(evictIndex, 1)[0]
    if (evicted) {
      this.retainedBytes -= evicted.bytes
      console.warn(`[Observability] Pending bound reached — dropping waiting trace ${evicted.trace.id}`)
    }
  }

  export(trace: NormalizedTrace, scope = 'global'): Promise<void> {
    // A retired exporter (disposed / replaced / shut down) never accepts new
    // turns — late-resolving callbacks from turns started earlier cannot
    // resurrect sends to an old destination after shutdown.
    if (this.disposed) return Promise.resolve()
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
    this.pending.push({ trace, attempts: 0, prepared, bytes, scope, cancelled: false })
    return this.ensureDrain()
  }

  /** Set the live retry-eligibility policy (effective scope enabled + current destination). */
  setScopePolicy(fn: (scope: string) => boolean): void {
    this.canRetryScope = fn
  }

  pendingScopes(): string[] {
    return [...new Set(this.pending.map(entry => entry.scope))]
  }

  /** Discard every queued trace without sending (destination change). */
  discard(): void {
    for (const entry of this.pending) entry.cancelled = true
    this.pending.length = 0
    this.retainedBytes = 0
  }

  /** Discard only one scope's entries; other scopes' retries stay untouched. */
  discardScope(scope: string): void {
    // Mark cancelled so an in-flight entry that later settles is not retried.
    for (const entry of this.pending) {
      if (entry.scope === scope) entry.cancelled = true
    }
    const kept: PendingTrace[] = []
    for (const entry of this.pending) {
      if (entry.scope === scope && entry !== this.inFlight) {
        this.retainedBytes -= entry.bytes
      } else {
        kept.push(entry)
      }
    }
    this.pending = kept
  }

  /** Currently retained bytes (original records + prepared payloads). Test-visible. */
  retainedSize(): number {
    return this.retainedBytes
  }

  private ensureDrain(): Promise<void> {
    if (!this.drainPromise) {
      this.drainPromise = this.runDrainPump()
    }
    return this.drainPromise
  }

  /**
   * Single atomic pump: drainPromise is cleared BEFORE the pump promise
   * resolves (no .then-chain follow-up), so any caller awaiting export() or
   * dispose() never receives a stale promise that resolves before remaining
   * work finishes.
   */
  private async runDrainPump(): Promise<void> {
    try {
      for (;;) {
        const drained = await this.drainLoop()
        if (this.pending.length === 0 || !drained) {
          this.drainPromise = null
          return
        }
      }
    } catch (error) {
      this.drainPromise = null
      throw error
    }
  }

  /** Drains until the queue is empty; returns true when it ended empty. */
  private async drainLoop(): Promise<boolean> {
    while (this.pending.length > 0) {
      const entry = this.pending[0]
      // Effective destination/scope check BEFORE every attempt (including
      // retries at shutdown or during another app's export): an entry whose
      // scope has been disabled is dropped even if it never runs again.
      if (entry.cancelled || (this.canRetryScope && !this.canRetryScope(entry.scope))) {
        this.pending.splice(this.pending.indexOf(entry), 1)
        this.retainedBytes -= entry.bytes
        continue
      }
      entry.attempts += 1
      let synced = false
      this.inFlight = entry
      try {
        synced = await this.send(entry.trace, entry.prepared)
      } catch (error) {
        console.warn(`[Observability] Export failed (trace ${entry.trace.id}):`, error instanceof Error ? error.message : error)
      }
      this.inFlight = null
      // Removal is by reference: the queue may have been reordered while the
      // attempt was in flight; a blind shift could discard an unattempted trace.
      if (entry.cancelled) {
        // Its scope was discarded while this attempt was in flight: release
        // bytes now (it stayed in `pending` for accounting) and never retry.
        const idx = this.pending.indexOf(entry)
        if (idx !== -1) this.pending.splice(idx, 1)
        this.retainedBytes -= entry.bytes
        continue
      }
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
    this.disposed = true
    return this.ensureDrain()
  }
}
