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
  /** Set per-scope epoch source + lifetime hooks so only scopes with active work/retries are tracked. */
  setEpochSource(acquire: (scope: string) => number, releaseScope?: (scope: string) => void, currentEpoch?: (scope: string) => number): void
  /** Currently retained bytes (bounded prepared payloads + minimal retry metadata). */
  retainedSize(): number
}

/** Attempts (initial send + retries) before a trace is dropped with a warning. */
export const MAX_ATTEMPTS = 3
/** Per-request ceiling so a hung endpoint cannot hold the queue forever. */
export const FETCH_TIMEOUT_MS = 10_000
/** In-memory pending bound: full turn content queues here, so it cannot grow without limit. */
export const MAX_PENDING_TRACES = 50
/** Strict retained-bytes bound across ALL retained retry entries (including in-flight). */
export const MAX_PENDING_BYTES = 64 * 1024 * 1024

/** Safe failure category for transport errors — never log raw error.message (may contain URLs/tokens). */
export function transportErrorCategory(error: unknown): 'timeout' | 'network' | 'transport' {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timeout'
  if (error instanceof TypeError) return 'network'
  return 'transport'
}

function logDroppedIncoming(releaseScope: ((scope: string) => void) | null, scope: string, traceId: string, reason: string): Promise<void> {
  if (releaseScope) releaseScope(scope)
  console.warn(`[Observability] Pending bound reached — dropping incoming trace ${traceId} (${reason})`)
  return Promise.resolve()
}

/** Request-body ceiling for one OTLP POST; oversized payloads are truncated with a marker. */
export const MAX_BATCH_BYTES = 4 * 1024 * 1024

interface PendingTrace {
  /** Lightweight metadata only — the full original NormalizedTrace is NOT retained. */
  id: string
  attempts: number
  /** Independently encoded request bytes (fresh Buffer) prepared once at admission — never V8 string slices into source text. */
  bodyBytes: Buffer | null
  /** Retained size in bytes (encoded body + fixed retry metadata overhead). */
  bytes: number
  /** Owning scope key (digital human appId, or 'global'). */
  scope: string
  /** Marked cancelled when its scope/destination is discarded mid-flight. */
  cancelled: boolean
  /** Idempotence guard so an entry's bytes are released at most once. */
  released: boolean
  /** Reporting epoch of its scope at admission — retired if scope epoch advances. */
  epoch: number
}

export abstract class QueuedExporter implements ObservabilityExporter {
  abstract readonly kind: ExportTarget
  private pending: PendingTrace[] = []
  private inFlight: PendingTrace | null = null
  private retainedBytes = 0
  private drainPromise: Promise<void> | null = null
  private disposed = false
  private canRetryScope: ((scope: string) => boolean) | null = null
  private epochSource: ((scope: string) => number) | null = null
  private releaseEpochScope: ((scope: string) => void) | null = null
  private currentEpochForScope: ((scope: string) => number) | null = null
  /** Set when dispose() runs — even a pump already in flight upgrades to final-flush mode. */
  private finalFlushMode = false
  private flushDeadlineMs = 0

  protected abstract send(bodyBytes: Buffer | null): Promise<boolean>

  /** Prepare the wire payload once per trace lifecycle (before queueing). */
  protected prepare(_trace: NormalizedTrace): unknown {
    return undefined
  }

  /** Idempotent byte release — an entry's bytes are released at most once. */
  private release(entry: PendingTrace): void {
    if (entry.released) return
    entry.released = true
    this.retainedBytes -= entry.bytes
    // Release the scope reference held while this retry was pending.
    this.releaseEpochScope?.(entry.scope)
  }

  private removeAt(index: number): void {
    const [entry] = this.pending.splice(index, 1)
    if (entry) this.release(entry)
  }

  export(trace: NormalizedTrace, scope = 'global'): Promise<void> {
    // A retired exporter (disposed / replaced / shut down) never accepts new
    // turns — late-resolving callbacks from turns started earlier cannot
    // resurrect sends to an old destination after shutdown.
    if (this.disposed) return Promise.resolve()
    // Prepare + encode BEFORE acquiring any epoch scope reference so a
    // serialization failure (e.g. deeply nested/circular tool input) acquires
    // zero refs, leaks nothing, and never throws synchronously into the caller.
    let bodyBytes: Buffer | null
    let bytes: number
    try {
      const prepared = this.prepare(trace)
      bodyBytes = prepared === null ? null : Buffer.from(String(JSON.stringify(prepared ?? null)), 'utf8')
      bytes = (bodyBytes ? bodyBytes.byteLength : 0) + 128 // body bytes + fixed retry metadata overhead
    } catch (error) {
      console.warn('[Observability] export preparation failed', { exporter: this.kind, stage: 'prepare', category: transportErrorCategory(error) })
      return Promise.resolve()
    }
    const admissionEpoch = this.epochSource ? this.epochSource(scope) : 0
    // Strict bytes bound: even a single record larger than the whole budget is
    // never retained beyond MAX_PENDING_BYTES.
    if (bytes > MAX_PENDING_BYTES) return logDroppedIncoming(this.releaseEpochScope, scope, trace.id, 'exceeds byte budget')
    // Unified bound whether or not a send is in flight: evict oldest WAITING
    // entries first; never evict the in-flight entry; if the bound still cannot
    // be met (e.g. an in-flight entry already fills the budget), drop incoming.
    while (this.pending.some(e => e !== this.inFlight) &&
           (this.pending.length >= MAX_PENDING_TRACES || this.retainedBytes + bytes > MAX_PENDING_BYTES)) {
      this.evictOldestWaiting()
    }
    if (this.pending.length >= MAX_PENDING_TRACES || this.retainedBytes + bytes > MAX_PENDING_BYTES) {
      return logDroppedIncoming(this.releaseEpochScope, scope, trace.id, 'in-flight / queue bound full')
    }
    this.retainedBytes += bytes
    this.pending.push({ id: trace.id, attempts: 0, bodyBytes, bytes, scope, cancelled: false, released: false, epoch: admissionEpoch })
    return this.ensureDrain()
  }

  /** Set the per-scope epoch source so stale-period entries are retired before retry. */
  setEpochSource(acquire: (scope: string) => number, releaseScope?: (scope: string) => void, currentEpoch?: (scope: string) => number): void {
    this.epochSource = acquire
    this.releaseEpochScope = releaseScope ?? null
    this.currentEpochForScope = currentEpoch ?? null
  }

  /** Set the live retry-eligibility policy (effective scope enabled + current destination). */
  setScopePolicy(fn: (scope: string) => boolean): void {
    this.canRetryScope = fn
  }

  pendingScopes(): string[] {
    return [...new Set(this.pending.map(entry => entry.scope))]
  }

  /** Oldest WAITING entry — never the in-flight head. */
  private evictOldestWaiting(): void {
    const index = this.inFlight ? this.pending.findIndex(e => e !== this.inFlight) : 0
    if (index !== -1) {
      const id = this.pending[index]?.id
      this.removeAt(index)
      console.warn(`[Observability] Pending bound reached — dropping waiting trace ${id}`)
    }
  }

  /**
   * Discard every queued trace without sending (destination change).
   * The in-flight entry stays accounted in retained bytes until its send
   * settles; it is marked cancelled and never retried.
   */
  discard(): void {
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const entry = this.pending[i]
      entry.cancelled = true
      if (entry !== this.inFlight) {
        this.pending.splice(i, 1)
        this.release(entry)
      }
    }
  }

  /** Discard only one scope's entries; other scopes' retries stay untouched. */
  discardScope(scope: string): void {
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const entry = this.pending[i]
      if (entry.scope !== scope) continue
      entry.cancelled = true
      if (entry !== this.inFlight) {
        this.pending.splice(i, 1)
        this.release(entry)
      }
    }
  }

  /** Currently retained bytes (bounded prepared payloads + metadata). Test-visible. */
  retainedSize(): number {
    return this.retainedBytes
  }

  private ensureDrain(): Promise<void> {
    if (!this.drainPromise) {
      this.drainPromise = this.runDrainPump()
    }
    return this.drainPromise
  }

  /** Single atomic pump: drainPromise cleared BEFORE promise resolution. */
  private async runDrainPump(): Promise<void> {
    try {
      const retryLater: PendingTrace[] = []
      for (;;) {
        const completedPass = await this.drainOnce(retryLater)
        if (this.pending.length === 0 || !completedPass) break
      }
      // Final flush also works down deferred failures so one retryable
      // failure never blocks unrelated waiting entries' first attempt.
      while (this.finalFlushMode && retryLater.length > 0) {
        const nextRound: PendingTrace[] = []
        for (const entry of retryLater) {
          if (Date.now() > this.flushDeadlineMs || this.isRetired(entry) || entry.attempts >= MAX_ATTEMPTS) {
            this.release(entry)
            continue
          }
          const synced = await this.attempt(entry)
          if (synced || entry.attempts >= MAX_ATTEMPTS || this.isRetired(entry)) this.release(entry)
          else nextRound.push(entry)
        }
        retryLater.splice(0, retryLater.length, ...nextRound)
        if (nextRound.length === 0) break
      }
      this.drainPromise = null
    } catch (error) {
      this.drainPromise = null
      throw error
    }
  }

  /** Single retirement rule applied before EVERY send (initial or deferred retry). */
  private isRetired(entry: PendingTrace): boolean {
    if (entry.cancelled) return true
    if (this.currentEpochForScope && entry.epoch !== this.currentEpochForScope(entry.scope)) return true
    if (this.canRetryScope && !this.canRetryScope(entry.scope)) return true
    return false
  }

  /** Attempt one entry (accounting attempts and in-flight state). */
  private async attempt(entry: PendingTrace): Promise<boolean> {
    entry.attempts += 1
    this.inFlight = entry
    let synced = false
    try {
      synced = await this.send(entry.bodyBytes)
    } catch (error) {
      console.warn('[Observability] export transport failure', { exporter: this.kind, stage: 'send', traceId: entry.id, category: transportErrorCategory(error) })
    }
    this.inFlight = null
    return synced
  }

  /** One pass: returns true when pending is empty, false when stopped on a failed head (normal mode). */
  private async drainOnce(retryLater: PendingTrace[]): Promise<boolean> {
    while (this.pending.length > 0) {
      const entry = this.pending[0]
      if (this.isRetired(entry)) {
        this.removeAt(0)
        continue
      }
      const synced = await this.attempt(entry)
      if (this.isRetired(entry) || synced || entry.attempts >= MAX_ATTEMPTS) {
        if (entry.attempts >= MAX_ATTEMPTS && !synced && !entry.cancelled) {
          console.warn(`[Observability] Dropping trace ${entry.id} after ${entry.attempts} attempts`)
        }
        const removeIdx = this.pending.indexOf(entry)
        if (removeIdx !== -1) this.removeAt(removeIdx)
        else this.release(entry)
        continue
      }
      if (this.finalFlushMode) {
        // Do NOT stop unrelated waiting entries behind a retryable failure:
        // move this failed entry to the side and keep draining the queue.
        const removeIdx = this.pending.indexOf(entry)
        if (removeIdx !== -1) this.pending.splice(removeIdx, 1) // bytes stay counted until release
        retryLater.push(entry)
        continue
      }
      // Normal mode: stop on a failed head; next export/dispose retries it.
      return false
    }
    return true
  }

  /**
   * Final flush at shutdown: attempts every waiting entry's first attempt
   * before retrying failures, bounded by deadlineMs (default 2.5s inside the
   * caller's ~3s race).
   */
  dispose(): Promise<void> {
    this.disposed = true
    // Upgrade an already-running pump too, rather than leaving it in normal
    // stop-on-failure mode.
    this.finalFlushMode = true
    this.flushDeadlineMs = Date.now() + 2_500
    return this.ensureDrain()
  }
}
