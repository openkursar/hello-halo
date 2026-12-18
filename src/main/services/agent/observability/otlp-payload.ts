/**
 * Observability — OTLP/JSON payload builder, shared by the export targets.
 *
 * One turn maps to one OTLP trace: the turn is the root span, generations
 * are child spans, tool calls nest under their generation. Target-specific
 * attribute conventions are layered by the caller (see langfuse-exporter.ts
 * and otlp-exporter.ts) through the `attributeStyle` parameter — the base
 * mapping stays plain `halo.*` plus generic input/output so no destination's
 * semantic-convention drift leaks into the normalized model.
 */

import { createHash } from 'node:crypto'
import type { NormalizedTrace } from './model'

export type AttributeStyle = 'generic' | 'langfuse-v4'

/** OTLP ids must be hex: 32 chars for a trace, 16 for a span. Deterministic from our unique ids. */
function hexId(id: string, bytes: number): string {
  return createHash('sha256').update(id).digest('hex').slice(0, bytes * 2)
}

interface AttrValue {
  stringValue?: string
  intValue?: number
  doubleValue?: number
  boolValue?: boolean
}

function attr(key: string, value: unknown): { key: string; value: AttrValue } | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'number') return Number.isInteger(value) ? { key, value: { intValue: value } } : { key, value: { doubleValue: value } }
  if (typeof value === 'boolean') return { key, value: { boolValue: value } }
  return { key, value: { stringValue: typeof value === 'string' ? value : JSON.stringify(value) } }
}

function attrs(entries: Array<[string, unknown]>): Array<{ key: string; value: AttrValue }> {
  return entries.map(([k, v]) => attr(k, v)).filter((a): a is NonNullable<typeof a> => a !== null)
}

function nano(iso: string): string {
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? '0' : String(ms * 1e6)
}

/** Build the OTLP/JSON ExportTraceServiceRequest for one turn. Exported for tests. */
export function buildOtlpPayload(trace: NormalizedTrace, attributeStyle: AttributeStyle = 'generic'): Record<string, unknown> {
  const v4 = attributeStyle === 'langfuse-v4'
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
    kind: 1, // INTERNAL — kinds ride attributes, not span kinds (avoids convention drift)
    startTimeUnixNano: nano(startedAt),
    endTimeUnixNano: nano(endedAt ?? startedAt),
    attributes: attrs(attributes),
    status: {},
  })

  const spans: unknown[] = []
  // Root span. Langfuse v4 reads the trace's input/output and name from the
  // root span attributes (the old langfuse.trace.* keys are legacy).
  spans.push(span(trace.id, undefined, trace.name, trace.startedAt, trace.endedAt, [
    ['halo.kind', 'turn'],
    ['halo.engine', trace.metadata.engine],
    ['halo.status', trace.metadata.status],
    ['halo.engine_version', trace.metadata.engineVersion],
    ['halo.space_id', trace.metadata.spaceId],
    ['halo.app_id', trace.metadata.appId],
    ['halo.channel', trace.metadata.channel],
    ['halo.session_id', trace.sessionId],
    ...(v4 ? [['langfuse.trace.name', trace.name] as [string, unknown]] : []),
    ['input', trace.input],
    ['output', trace.output],
  ]))

  for (const gen of trace.generations) {
    // v4 recognizes generation spans by the gen_ai conventions and surfaces
    // model + token usage; cache fields are additive custom attributes.
    spans.push(span(gen.id, trace.id, gen.model ?? 'generation', gen.startedAt, gen.endedAt, [
      ['halo.kind', 'generation'],
      ...(v4 ? [
        ['gen_ai.system', 'halo'] as [string, unknown],
        ['gen_ai.request.model', gen.model] as [string, unknown],
        ['gen_ai.usage.input_tokens', gen.usage?.input] as [string, unknown],
        ['gen_ai.usage.output_tokens', gen.usage?.output] as [string, unknown],
      ] : []),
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

/**
 * Payload budgeting. Content fields (input/output/thinking) are budgeted
 * FIRST, per field, without repeatedly serializing the whole payload —
 * identity, status and usage attributes are never touched. The final UTF-8
 * byte limit is enforced once before POST; if the payload is still over
 * budget after content is omitted, preparation fails and the sender skips
 * the turn with a diagnostic instead of emitting an oversized request.
 */
import { MAX_BATCH_BYTES } from './queued-exporter'

const CONTENT_ATTRIBUTE_KEYS = new Set(['input', 'output', 'halo.thinking'])
const PER_FIELD_BUDGET_BYTES = 1024 * 1024

function utf8Slice(text: string, budget: number): string {
  if (Buffer.byteLength(text, 'utf8') <= budget) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) lo = mid
    else hi = mid - 1
  }
  // Walk back to a code-point boundary so multibyte text never splits.
  let cut = lo
  while (cut > 0 && (text.charCodeAt(cut) & 0xdc00) === 0xdc00) cut--
  return text.slice(0, cut)
}

interface AttributeEntry { key: string; value: { stringValue?: string } }
interface SpanLike { attributes?: AttributeEntry[] }
interface ResourceSpansLike { scopeSpans?: Array<{ spans?: SpanLike[] }> }

/**
 * Build and budget the OTLP payload for one turn. Returns null when the
 * payload cannot be brought under the byte budget even after content
 * omission (metadata alone too large) — the caller must skip, not POST.
 */
export function preparePayload(trace: NormalizedTrace, attributeStyle: AttributeStyle, budget: number = MAX_BATCH_BYTES): Record<string, unknown> | null {
  const payload = buildOtlpPayload(trace, attributeStyle)
  const spans = (payload.resourceSpans as ResourceSpansLike[]).flatMap(rs => rs.scopeSpans?.flatMap(ss => ss.spans ?? []) ?? [])
  const contentAttrs: AttributeEntry[] = []
  for (const span of spans) {
    for (const entry of span.attributes ?? []) {
      if (CONTENT_ATTRIBUTE_KEYS.has(entry.key) && typeof entry.value?.stringValue === 'string') {
        contentAttrs.push(entry)
      }
    }
  }
  // Per-field budgeting, measured on the field alone — no whole-payload
  // serialization inside the loop.
  for (const entry of contentAttrs) {
    const text = entry.value.stringValue!
    if (Buffer.byteLength(text, 'utf8') > PER_FIELD_BUDGET_BYTES) {
      entry.value.stringValue = `${utf8Slice(text, PER_FIELD_BUDGET_BYTES)}…[truncated; ${text.length} chars]`
    }
  }
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') <= budget) return payload
  // Over budget after per-field truncation: omit content fields entirely,
  // keeping identity/status/usage intact.
  for (const entry of contentAttrs) {
    entry.value.stringValue = '…[omitted: over request budget]'
  }
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') <= budget) return payload
  console.warn(`[Observability] Trace ${trace.id} over ${budget}B even with content omitted — skipping`)
  return null
}
