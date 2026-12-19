/**
 * Observability — exporter factory.
 *
 * The contract and bounds live in queued-exporter.ts so every target shares
 * one definition.
 * All targets are OTLP/HTTP variations (the legacy Langfuse v3 JSON ingestion
 * API was sunset by Langfuse Cloud in Nov 2026 and is not implemented):
 *
 *   'langfuse' — Langfuse v4 OTLP: POST {host}/api/public/otel/v1/traces with
 *                Basic (pk:sk) or Bearer (sk) auth and the v4 ingestion header.
 *   'otlp'     — generic OTLP/HTTP: POST {host}/v1/traces, no vendor headers.
 *   'langsmith'— LangSmith: POST {host}/otel/v1/traces with its x-api-key and
 *                project headers.
 *
 * Delivery contract: 2xx on the POST is "synced" (no destination offers a
 * uniform read-back, and an immediate read after write is unreliable on
 * async ingestion). Failures retry with later exports up to MAX_ATTEMPTS,
 * then drop with a warning; the queue is bounded so a dead endpoint cannot
 * grow memory without limit. The secret never appears in any log line.
 */

import type { ResolvedObservability } from './observability-settings'
import { LangfuseV4Exporter } from './langfuse-exporter'
import { GenericOtlpExporter, LangsmithExporter } from './otlp-exporter'
import type { ObservabilityExporter } from './queued-exporter'

export {
  MAX_ATTEMPTS,
  FETCH_TIMEOUT_MS,
  MAX_PENDING_TRACES,
  MAX_BATCH_BYTES,
  type ExportTarget,
  type ObservabilityExporter,
} from './queued-exporter'

/**
 * One exporter instance per effective configuration, keyed by the connection
 * values (config is re-read per turn, so an identity key would rebuild the
 * exporter every turn and destroy the retry contract).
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
  if (!resolved.enabled || !resolved.config) {
    // Disabled: full-content traces must not keep draining to the old
    // destination after the switch flips — drop the queue.
    cached?.exporter.discard()
    return null
  }
  const key = cacheKey(resolved)
  if (cached && cached.key === key) return cached.exporter
  const previous = cached
  const format = resolved.format
  cached = {
    key,
    exporter: format === 'otlp'
      ? new GenericOtlpExporter(resolved.config)
      : format === 'langsmith'
        ? new LangsmithExporter(resolved.config)
        : new LangfuseV4Exporter(resolved.config),
  }
  // Destination changed: discard the old queue rather than draining
  // full-content traces to a destination the user just moved away from.
  if (previous) previous.exporter.discard()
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
