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
import { onObservabilityConfigChange as foundationOnChange } from '../../../foundation/config.service'
import { resolveObservability, applyCommittedObservability } from './observability-settings'
import { acquireScopeEpoch, releaseScopeEpoch, getScopeEpoch } from './scope-epoch'
import { onObservabilityScopeChange } from '../../app-bridge'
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
let shuttingDown = false
let lifecycleSubscribed = false

function ensureLifecycleSubscription(): void {
  if (lifecycleSubscribed) return
  try {
    // Installed eagerly (also called at module load below) so disabled turns
    // never touching getExporter still trigger immediate reconciliation.
    foundationOnChange((committed) => {
      // Consume the COMMITTED observability object handed by saveConfig —
      // apply to the snapshot FIRST so reconciliation reads fresh values
      // regardless of listener registration order, never re-reading disk.
      applyCommittedObservability(committed)
      reconcileObservabilityQueues(committed)
    })
    onObservabilityScopeChange(() => {
      // Per-app override change: prune obsolete scopes from queues immediately.
      reconcileObservabilityQueues()
    })
    lifecycleSubscribed = true
  } catch {
    // Tests that mock config.service without the notifier.
  }
}

function connectionKeyForCommitted(config: { baseUrl?: string; publicKey?: string; secretKey?: string; format?: string } | null): string {
  const raw = config?.format
  const format = raw === 'otlp' || raw === 'langsmith' ? raw : 'langfuse'
  return connectionKey(format, config)
}

/**
 * Reconcile pending retries against effective settings (scope enablement +
 * destination), without requiring any intervening turn from an affected
 * digital human. Explicitly enabled scopes are preserved; obsolete scopes
 * and old-destination retries are dropped.
 */
export function reconcileObservabilityQueues(committed?: import('../../../../shared/types/observability').ObservabilityConfig): void {
  if (!cached) return
  if (committed && 'langfuse' in committed) {
    const committedKey = connectionKeyForCommitted(committed.langfuse ?? null)
    if (committedKey !== cached.key) {
      // Destination changed: drop every retry for the old destination.
      cached.exporter.discard()
      return
    }
  }
  for (const scope of cached.exporter.pendingScopes()) {
    const r = resolveObservability(scope === 'global' ? undefined : scope)
    if (!r.enabled || connectionKey(r.format, r.config) !== cached.key) {
      cached.exporter.discardScope(scope)
    }
  }
}

function connectionKey(format: string, config: { baseUrl?: string; publicKey?: string; secretKey?: string } | null): string {
  return JSON.stringify([
    format,
    (config?.baseUrl ?? '').trim().replace(/\/+$/, ''),
    config?.publicKey ?? '',
    config?.secretKey ?? '',
  ])
}

function cacheKey(resolved: ResolvedObservability): string {
  return connectionKey(resolved.format, resolved.config)
}

/** Drop only one scope's pending retries — called when that scope turns off. */
export function discardScopeQueue(scope: string): void {
  cached?.exporter.discardScope(scope)
}

export function getExporter(resolved: ResolvedObservability): ObservabilityExporter | null {
  // Once shutdown begins no exporter may be created — late async turn
  // callbacks (e.g. engine-version enrichment) must not spin up a fresh
  // exporter and send after disposeExporter() started draining.
  if (shuttingDown) return null
  ensureLifecycleSubscription()
  if (!resolved.enabled || !resolved.config) {
    // Never discard other scopes' queues on a disabled turn: a digital-human
    // override On must survive global-off turns. Per-scope cleanup is driven
    // by scope-keyed discardScope().
    return null
  }
  const key = cacheKey(resolved)
  if (cached && cached.key === key) return cached.exporter
  const previous = cached
  const format = resolved.format
  const created = format === 'otlp'
    ? new GenericOtlpExporter(resolved.config)
    : format === 'langsmith'
      ? new LangsmithExporter(resolved.config)
      : new LangfuseV4Exporter(resolved.config)
  // Drain-time policy: check the scope's CURRENT effective enablement and
  // that this exporter's destination is still current before every retry.
  created.setScopePolicy((scope) => {
    const r = resolveObservability(scope === 'global' ? undefined : scope)
    return r.enabled && connectionKey(r.format, r.config) === key
  })
  created.setEpochSource(acquireScopeEpoch, releaseScopeEpoch, getScopeEpoch)
  cached = { key, exporter: created }
  // Destination changed: discard the old queue rather than draining
  // full-content traces to a destination the user just moved away from.
  if (previous) previous.exporter.discard()
  return cached.exporter
}

/** Drain pending retries WITHOUT ending the lifecycle (tests / explicit flush). */
export async function flushExporter(): Promise<void> {
  const current = cached
  if (current) await current.exporter.dispose()
  // flush is best-effort non-latching: a disposed current exporter won't
  // accept new work, so drop it from cache after flushing.
  if (cached === current) cached = null
}

/** Drain pending retries at shutdown (latches shutdown so late turns cannot export). */
export async function disposeExporter(): Promise<void> {
  shuttingDown = true
  // Drain whatever was already exported; late callbacks after this point
  // hit `shuttingDown` in getExporter and are dropped.
  const current = cached
  cached = null
  if (current) await current.exporter.dispose()
}

/** Test hook: drop the cached exporter without draining. */
export function __resetExporterForTests(): void {
  cached = null
  shuttingDown = false
}

// Eager install: disabled turns bypass getExporter, so the notifier must
// already be live from module load to reconcile saved settings changes.
ensureLifecycleSubscription()
