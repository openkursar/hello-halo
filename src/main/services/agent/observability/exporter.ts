/**
 * Observability — exporter contract and factory.
 *
 * The contract (interface + wire limits + attempt/queue bounds) lives here so
 * every exporter shares one definition; the Langfuse Ingestion and OTLP
 * implementations import it from this module.
 *
 * Reliability contract (these exist because the failure modes are silent —
 * production pitfalls, encoded as behavior + tests):
 * 1. Batching is chunked: at most MAX_EVENTS_PER_CHUNK events AND at most
 *    MAX_CHUNK_BYTES per request. Langfuse silently drops over-limit batches
 *    (success response, nothing persisted). Chunks are sent in order with a
 *    small sleep between them.
 * 2. trace-create for a trace precedes its child observations in the batch
 *    order, otherwise children are accepted but never attached.
 * 3. Observation ids are globally unique and embed the trace id (see
 *    model.ts) because observation-create IGNORES an existing id instead of
 *    updating it — a retried event must carry the same id and never collide
 *    with another trace's.
 * 4. Write-after-read: after a batch is accepted, the trace is fetched back.
 *    Not readable => the turn stays in the pending queue and is retried with
 *    the next export; after MAX_ATTEMPTS it is dropped with a warning. (The
 *    OTLP channel has no uniform read-back API; a 2xx accept is "synced" there.)
 * 5. The secret key never appears in any log line; diagnostics show at most
 *    the public key's first 8 characters.
 */

import type { NormalizedTrace } from './model'
import type { ResolvedObservability } from './observability-settings'
import { LangfuseIngestionExporter } from './langfuse-exporter'
import { OtlpHttpExporter } from './otlp-exporter'

export interface ObservabilityExporter {
  readonly kind: 'ingestion' | 'otlp'
  /**
   * Export one turn trace. Resolves when the trace is confirmed persisted
   * ('synced') or queued for a later retry — never throws into the caller;
   * the stream must never break because reporting did.
   */
  export(trace: NormalizedTrace): Promise<void>
  /** Flush pending retries (best effort). Called at shutdown. */
  dispose(): Promise<void>
}

export const MAX_EVENTS_PER_CHUNK = 40
export const MAX_CHUNK_BYTES = 400 * 1024
/** Attempts (initial send + retries) before a trace is dropped with a warning. */
export const MAX_ATTEMPTS = 3
/** Per-request ceiling so a hung endpoint cannot hold the queue forever. */
export const FETCH_TIMEOUT_MS = 10_000
/** In-memory pending bound: full turn content queues here, so it cannot grow without limit. */
export const MAX_PENDING_TRACES = 50

/**
 * One exporter instance per effective configuration, keyed by the connection
 * values themselves (not object identity — config is re-read per turn). The
 * retry queue lives in the exporter, so recreating it on every turn would
 * drop pending retries and break the documented retry contract. A config
 * change produces a new key; the outgoing exporter drains its queue
 * best-effort before being replaced.
 */
let cached: { key: string; exporter: ObservabilityExporter } | null = null

function cacheKey(resolved: ResolvedObservability): string {
  const config = resolved.config
  return JSON.stringify([
    resolved.format,
    (config?.baseUrl ?? '').trim().replace(/\/+$/, ''),
    config?.publicKey ?? '',
    config?.secretKey ?? '',
  ])
}

export function getExporter(resolved: ResolvedObservability): ObservabilityExporter | null {
  if (!resolved.enabled || !resolved.config) return null
  const key = cacheKey(resolved)
  if (cached && cached.key === key) return cached.exporter
  const previous = cached
  cached = {
    key,
    exporter: resolved.format === 'otlp'
      ? new OtlpHttpExporter(resolved.config)
      : new LangfuseIngestionExporter(resolved.config),
  }
  if (previous) void previous.exporter.dispose()
  return cached.exporter
}

/** Drain pending retries at shutdown. */
export async function disposeExporter(): Promise<void> {
  const current = cached
  cached = null
  if (current) await current.exporter.dispose()
}

/** Test hook: drop the cached exporter without draining. */
export function __resetExporterForTests(): void {
  cached = null
}
