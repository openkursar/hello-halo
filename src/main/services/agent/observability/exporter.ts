/**
 * Observability — exporter singleton and factory.
 *
 * One exporter instance per effective config (identity-compared): the retry
 * queue lives in the exporter, so recreating it on every turn would drop
 * pending retries. A config update replaces the config object, which
 * invalidates the cache; the outgoing exporter drains its queue best-effort.
 */

import type { ResolvedObservability } from './observability-settings'
import { LangfuseIngestionExporter, type ObservabilityExporter } from './langfuse-exporter'
import { OtlpHttpExporter } from './otlp-exporter'

let cached: { key: unknown; exporter: ObservabilityExporter } | null = null

export function getExporter(resolved: ResolvedObservability): ObservabilityExporter | null {
  if (!resolved.enabled || !resolved.config) return null
  if (cached && cached.key === resolved.config) return cached.exporter
  const previous = cached
  cached = {
    key: resolved.config,
    exporter: resolved.format === 'otlp'
      ? new OtlpHttpExporter(resolved.config)
      : new LangfuseIngestionExporter(resolved.config),
  }
  if (previous) void previous.exporter.dispose()
  return cached.exporter
}

/** Test hook: drop the cached exporter (does NOT drain). */
export function __resetExporterForTests(): void {
  cached = null
}
