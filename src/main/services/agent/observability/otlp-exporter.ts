/**
 * Observability — OTLP/JSON exporter (optional second channel).
 *
 * POSTs an OTLP/JSON trace payload to `${baseUrl}/otel/v1/traces`, which makes
 * it compatible with LangSmith (`https://api.smith.langchain.com`) and any
 * OTLP/HTTP collector. It is the OPTIONAL exporter — the Langfuse ingestion
 * API remains the primary path; this one exists so the same normalized model
 * can reach OTel-native backends without gen_ai semantic-convention coupling:
 * attributes are plain `halo.*` keys plus a few well-known generic ones.
 *
 * Auth mapping (documented in docs/langfuse-observability.md):
 *   secretKey  -> `x-api-key` header (LangSmith API key)
 *   publicKey  -> `Langsmith-Project` header (project name, e.g. "default")
 *
 * Deliberate scope limits:
 * - No read-back: OTLP collectors have no uniform GET API, so a 2xx accept is
 *   "synced" (contrast with the ingestion exporter's write-after-read contract).
 * - OTLP demands 16-byte hex trace ids and 8-byte span ids; they are derived
 *   deterministically from our globally-unique string ids (sha256), keeping
 *   parent/child linkage stable across retries.
 */

import { createHash } from 'node:crypto'
import type { LangfuseObservabilityConfig } from '../../../../shared/types/observability'
import type { NormalizedTrace } from './model'
import { FETCH_TIMEOUT_MS, MAX_PENDING_TRACES, type ObservabilityExporter } from './exporter'

/** OTLP ids must be hex: 32 chars for a trace, 16 for a span. Deterministic from our unique ids. */
function hexId(id: string, bytes: number): string {
  return createHash('sha256').update(id).digest('hex').slice(0, bytes * 2)
}

function attr(key: string, value: unknown): { key: string; value: { stringValue?: string; intValue?: number; doubleValue?: number; boolValue?: boolean } } | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'number') return Number.isInteger(value) ? { key, value: { intValue: value } } : { key, value: { doubleValue: value } }
  if (typeof value === 'boolean') return { key, value: { boolValue: value } }
  return { key, value: { stringValue: typeof value === 'string' ? value : JSON.stringify(value) } }
}

function attrs(entries: Array<[string, unknown]>): Array<{ key: string; value: { stringValue?: string; intValue?: number; doubleValue?: number; boolValue?: boolean } }> {
  return entries.map(([k, v]) => attr(k, v)).filter((a): a is NonNullable<typeof a> => a !== null)
}

function nano(iso: string): string {
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? '0' : String(ms * 1e6)
}

/** Build the OTLP/JSON payload for one turn. Exported for tests. */
export function buildOtlpPayload(trace: NormalizedTrace): Record<string, unknown> {
  const otlpTraceId = hexId(trace.id, 16)
  const span = (
    id: string, parentSpanId: string | undefined, name: string,
    startedAt: string, endedAt: string | undefined,
    attributes: Array<[string, unknown]>,
  ) => ({
    traceId: otlpTraceId,
    spanId: hexId(id, 8),
    ...(parentSpanId ? { parentSpanId: hexId(parentSpanId, 8) } : {}),
    name,
    kind: 1, // INTERNAL — we map semantic kinds onto attributes, not span kinds (see header).
    startTimeUnixNano: nano(startedAt),
    endTimeUnixNano: nano(endedAt ?? startedAt),
    attributes: attrs(attributes),
    status: {},
  })

  const spans: unknown[] = []
  spans.push(span(trace.id, undefined, trace.name, trace.startedAt, trace.endedAt, [
    ['halo.kind', 'turn'],
    ['halo.engine', trace.metadata.engine],
    ['halo.status', trace.metadata.status],
    ['halo.engine_version', trace.metadata.engineVersion],
    ['halo.space_id', trace.metadata.spaceId],
    ['halo.app_id', trace.metadata.appId],
    ['halo.channel', trace.metadata.channel],
    ['halo.session_id', trace.sessionId],
    ['input', trace.input],
    ['output', trace.output],
  ]))

  for (const gen of trace.generations) {
    spans.push(span(gen.id, trace.id, gen.model ?? 'generation', gen.startedAt, gen.endedAt, [
      ['halo.kind', 'generation'],
      ['model', gen.model],
      ['input', gen.input !== undefined ? JSON.stringify(gen.input) : undefined],
      ['output', gen.output],
      ['halo.thinking', gen.thinking],
      ['usage.input', gen.usage?.input],
      ['usage.output', gen.usage?.output],
      ['usage.total', gen.usage?.total],
      ['usage.cache_read', gen.usage?.cacheRead],
      ['usage.cache_creation', gen.usage?.cacheCreation],
    ]))
  }

  for (const tool of trace.toolCalls) {
    spans.push(span(tool.id, tool.generationId ?? trace.id, tool.name, tool.startedAt, tool.endedAt, [
      ['halo.kind', 'tool_call'],
      ['halo.tool_name', tool.name],
      ['halo.tool_error', tool.isError],
      ['input', tool.input !== undefined ? JSON.stringify(tool.input) : undefined],
      ['output', tool.output],
    ]))
  }

  return {
    resourceSpans: [{
      resource: {
        attributes: attrs([
          ['service.name', 'halo'],
          ['service.version', trace.metadata.engineVersion],
        ]),
      },
      scopeSpans: [{ scope: { name: 'halo-observability' }, spans }],
    }],
  }
}

export class OtlpHttpExporter implements ObservabilityExporter {
  readonly kind = 'otlp' as const
  private queue: Promise<void> = Promise.resolve()
  private queued = 0

  constructor(
    private readonly config: LangfuseObservabilityConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private get baseUrl(): string {
    return (this.config.baseUrl ?? '').trim().replace(/\/+$/, '')
  }

  export(trace: NormalizedTrace): Promise<void> {
    // Fire-and-forget (no read-back API), but bounded: a dead endpoint must
    // not accumulate unbounded queued turn content in memory.
    if (this.queued >= MAX_PENDING_TRACES) {
      console.warn(`[Observability] OTLP queue full — dropping trace ${trace.id}`)
      return Promise.resolve()
    }
    this.queued += 1
    const run = this.queue.then(() => this.post(trace)).finally(() => {
      this.queued -= 1
    })
    this.queue = run.catch(() => undefined)
    return run
  }

  private async post(trace: NormalizedTrace): Promise<void> {
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/otel/v1/traces`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // LangSmith mapping (see file header). Harmless to generic collectors.
          // A stored empty string (UI save) must not become an empty header.
          'x-api-key': this.config.secretKey ?? '',
          'Langsmith-Project': this.config.publicKey?.trim() || 'default',
        },
        body: JSON.stringify(buildOtlpPayload(trace)),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (response.status < 200 || response.status >= 300) {
        console.warn(`[Observability] OTLP export rejected: HTTP ${response.status}`)
      }
    } catch (error) {
      console.warn('[Observability] OTLP export failed:', error instanceof Error ? error.message : error)
    }
  }

  async dispose(): Promise<void> {
    await this.queue
  }
}
