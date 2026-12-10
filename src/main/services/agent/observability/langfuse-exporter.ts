/**
 * Observability — exporter contract ([C] in the three-layer design) and the
 * default Langfuse Ingestion API implementation.
 *
 * Reliability contract (these exist because the failure modes are silent —
 * the pitlist from production, encoded as behavior + tests):
 * 1. Batching is chunked: at most 40 events AND at most 400KB per request.
 *    Langfuse silently drops over-limit batches (success response, nothing
 *    persisted). Chunks are sent in order with a small sleep between them.
 * 2. trace-create for a trace precedes its child observations in the batch
 *    order, otherwise children are accepted but never attached.
 * 3. Observation ids are globally unique and embed the trace id (see
 *    model.ts) because observation-create IGNORES an existing id instead of
 *    updating it — a retried event must carry the same id and never collide
 *    with another trace's.
 * 4. Write-after-read: after a batch is accepted, the trace is fetched back.
 *    Not readable => the turn stays in the pending queue and is retried with
 *    the next export; after MAX_ATTEMPTS it is dropped with a warning.
 * 5. The secret key never appears in any log line; diagnostics show at most
 *    the public key's first 8 characters.
 */

import type { LangfuseObservabilityConfig } from '../../../../shared/types/observability'
import type { NormalizedGeneration, NormalizedToolCall, NormalizedTrace } from './model'
import { redactedPublicKey } from './observability-settings'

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
/** Pause between chunks so the receiver can drain — the silent-drop pitfall pairs size with rate. */
const DEFAULT_CHUNK_SLEEP_MS = 100
/** Attempts (initial send + retries) before a trace is dropped with a warning. */
export const MAX_ATTEMPTS = 3

interface IngestionEvent {
  id: string
  type: 'trace-create' | 'generation-create' | 'span-create'
  timestamp: string
  body: Record<string, unknown>
}

/** Serialize to UTF-8 bytes — JSON length in chars is not byte size. */
function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/**
 * Greedy in-order chunking by event count AND byte size. Order is preserved
 * so trace-create stays ahead of its children globally.
 */
export function chunkEvents(events: IngestionEvent[]): IngestionEvent[][] {
  const chunks: IngestionEvent[][] = []
  let current: IngestionEvent[] = []
  let currentBytes = 0
  for (const event of events) {
    const size = byteSize(event)
    if (current.length > 0 && (current.length >= MAX_EVENTS_PER_CHUNK || currentBytes + size > MAX_CHUNK_BYTES)) {
      chunks.push(current)
      current = []
      currentBytes = 0
    }
    current.push(event)
    currentBytes += size
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function usageBody(gen: NormalizedGeneration): Record<string, unknown> | undefined {
  if (!gen.usage) return undefined // no usage reported -> omit; never send zeros (model.ts contract)
  return {
    input: gen.usage.input,
    output: gen.usage.output,
    total: gen.usage.total,
    unit: 'TOKENS',
    // Cache fields are additive and version-tolerant; absent when unseen.
    ...(gen.usage.cacheRead !== undefined && { input_cache_read: gen.usage.cacheRead }),
    ...(gen.usage.cacheCreation !== undefined && { input_cache_creation: gen.usage.cacheCreation }),
  }
}

function generationBody(gen: NormalizedGeneration): Record<string, unknown> {
  return {
    id: gen.id,
    traceId: gen.traceId,
    name: gen.model ?? 'generation',
    model: gen.model,
    startTime: gen.startedAt,
    endTime: gen.endedAt ?? gen.startedAt,
    ...(gen.input !== undefined && { input: gen.input }),
    ...(gen.output !== undefined && { output: gen.output }),
    ...(gen.thinking !== undefined && { metadata: { thinking: gen.thinking } }),
    ...(usageBody(gen) !== undefined && { usage: usageBody(gen) }),
  }
}

function toolSpanBody(tool: NormalizedToolCall): Record<string, unknown> {
  return {
    id: tool.id,
    traceId: tool.traceId,
    ...(tool.generationId && { parentObservationId: tool.generationId }),
    name: tool.name,
    startTime: tool.startedAt,
    endTime: tool.endedAt ?? tool.startedAt,
    level: tool.isError ? 'ERROR' : 'DEFAULT',
    ...(tool.isError && { statusMessage: 'tool error' }),
    ...(tool.input !== undefined && { input: tool.input }), // no input captured -> omit, name+status only
    ...(tool.output !== undefined && { output: tool.output }),
  }
}

/**
 * Build the ordered ingestion batch for one trace: trace-create first, then
 * generations (parents), then tool spans (children) — the order the receiver
 * needs to attach everything on first sight.
 */
export function buildIngestionEvents(trace: NormalizedTrace): IngestionEvent[] {
  const at = trace.startedAt
  const events: IngestionEvent[] = [{
    id: `${trace.id}-trace`,
    type: 'trace-create',
    timestamp: at,
    body: {
      id: trace.id,
      name: trace.name,
      startedAt: trace.startedAt,
      ...(trace.endedAt && { endedAt: trace.endedAt }),
      ...(trace.input !== undefined && { input: trace.input }),
      ...(trace.output !== undefined && { output: trace.output }),
      ...(trace.sessionId && { sessionId: trace.sessionId }),
      ...(trace.userId && { userId: trace.userId }),
      ...(trace.tags && trace.tags.length > 0 && { tags: trace.tags }),
      metadata: trace.metadata,
    },
  }]
  for (const gen of trace.generations) {
    events.push({ id: `${gen.id}-event`, type: 'generation-create', timestamp: gen.startedAt, body: generationBody(gen) })
  }
  for (const tool of trace.toolCalls) {
    events.push({ id: `${tool.id}-event`, type: 'span-create', timestamp: tool.startedAt, body: toolSpanBody(tool) })
  }
  return events
}

interface PendingTrace {
  trace: NormalizedTrace
  attempts: number
}

export class LangfuseIngestionExporter implements ObservabilityExporter {
  readonly kind = 'ingestion' as const
  private readonly pending: PendingTrace[] = []
  private exporting = false

  constructor(
    private readonly config: LangfuseObservabilityConfig,
    private readonly chunkSleepMs: number = DEFAULT_CHUNK_SLEEP_MS,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private get baseUrl(): string {
    return (this.config.baseUrl ?? '').trim().replace(/\/+$/, '')
  }

  private authHeader(): string {
    // Basic auth per Langfuse public API: base64(publicKey + ':' + secretKey).
    return `Basic ${Buffer.from(`${this.config.publicKey ?? ''}:${this.config.secretKey ?? ''}`, 'utf8').toString('base64')}`
  }

  async export(trace: NormalizedTrace): Promise<void> {
    if (!this.config.publicKey) {
      console.warn('[Observability] ingestion format needs a public key — turn reporting skipped')
      return
    }
    this.pending.push({ trace, attempts: 0 })
    // Serialize export rounds: a turn end must never race another turn's retry drain.
    if (this.exporting) return
    this.exporting = true
    try {
      await this.drain()
    } finally {
      this.exporting = false
    }
  }

  private async drain(): Promise<void> {
    while (this.pending.length > 0) {
      const entry = this.pending[0]
      entry.attempts += 1
      const synced = await this.tryExport(entry.trace)
      if (synced) {
        this.pending.shift()
        continue
      }
      if (entry.attempts >= MAX_ATTEMPTS) {
        console.warn(`[Observability] Dropping trace ${entry.trace.id} after ${entry.attempts} attempts`)
        this.pending.shift()
        continue
      }
      // Not synced: leave at the head; the next export call retries it.
      break
    }
  }

  /** Returns true when the trace is confirmed persisted. */
  private async tryExport(trace: NormalizedTrace): Promise<boolean> {
    try {
      const chunks = chunkEvents(buildIngestionEvents(trace))
      for (let i = 0; i < chunks.length; i++) {
        const accepted = await this.postChunk(chunks[i])
        if (!accepted) return false
        if (i < chunks.length - 1 && this.chunkSleepMs > 0) {
          await new Promise(resolve => setTimeout(resolve, this.chunkSleepMs))
        }
      }
      return await this.confirmPersisted(trace.id)
    } catch (error) {
      console.warn(`[Observability] Export failed (trace ${trace.id}):`, error instanceof Error ? error.message : error)
      return false
    }
  }

  private async postChunk(events: IngestionEvent[]): Promise<boolean> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/public/ingestion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.authHeader() },
      body: JSON.stringify({ batch: events }),
    })
    if (response.status < 200 || response.status >= 300) {
      // 401 here is almost always an organization-level key used where a project key was required.
      console.warn(`[Observability] Ingestion rejected: HTTP ${response.status} (public key ${redactedPublicKey(this.config)})`)
      return false
    }
    // The API answers 207/200 with a per-event successes/errors split; a 2xx
    // with non-empty errors is still a partial silent drop.
    try {
      const body = await response.json() as { errors?: unknown[] }
      if (Array.isArray(body.errors) && body.errors.length > 0) {
        console.warn(`[Observability] Ingestion reported ${body.errors.length} rejected event(s) — will retry`)
        return false
      }
    } catch {
      // A 2xx without a JSON body (some proxies) is accepted as written.
    }
    return true
  }

  /** Write-after-read: a trace the API cannot serve back is not synced. */
  private async confirmPersisted(traceId: string): Promise<boolean> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/public/traces/${traceId}`, {
      method: 'GET',
      headers: { Authorization: this.authHeader() },
    })
    if (response.status === 200) return true
    if (response.status === 404) return false
    console.warn(`[Observability] Trace read-back returned HTTP ${response.status} — treating as not synced`)
    return false
  }

  async dispose(): Promise<void> {
    await this.drain()
  }
}
