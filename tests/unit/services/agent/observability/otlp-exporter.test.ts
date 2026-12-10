/**
 * OTLP/JSON exporter tests — the optional second channel, targeting
 * LangSmith-compatible endpoints. Covers payload shape (hex ids, span
 * parenting, attributes), endpoint/headers mapping, and failure logging
 * without secret leakage.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { OtlpHttpExporter, buildOtlpPayload } from '../../../../../src/main/services/agent/observability/otlp-exporter'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

function makeTrace(): NormalizedTrace {
  return {
    id: 'trace-1',
    name: 'trace one',
    startedAt: '2026-12-10T10:00:00.000Z',
    endedAt: '2026-12-10T10:00:05.000Z',
    input: 'do the thing',
    output: 'done',
    sessionId: 'sess-1',
    metadata: { engine: 'halo', engineVersion: '1.0.0', spaceId: 'space-1', appId: 'dh-1', channel: 'native' },
    generations: [{
      id: 'trace-1-gen-1',
      traceId: 'trace-1',
      model: 'claude-x',
      startedAt: '2026-12-10T10:00:00.500Z',
      endedAt: '2026-12-10T10:00:04.500Z',
      output: 'done',
      thinking: 'hmm',
      usage: { input: 10, output: 5, total: 15, cacheRead: 3 },
    }],
    toolCalls: [{
      id: 'trace-1-tool-1',
      traceId: 'trace-1',
      generationId: 'trace-1-gen-1',
      name: 'Bash',
      startedAt: '2026-12-10T10:00:01.000Z',
      endedAt: '2026-12-10T10:00:02.000Z',
      input: { command: 'ls' },
      output: 'file.ts',
      isError: true,
    }],
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('buildOtlpPayload', () => {
  it('emits one resourceSpans entry with valid hex trace/span ids and parenting', () => {
    const payload = buildOtlpPayload(makeTrace()) as {
      resourceSpans: Array<{
        resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> }
        scopeSpans: Array<{ spans: Array<Record<string, unknown>> }>
      }>
    }
    expect(payload.resourceSpans).toHaveLength(1)
    const resource = payload.resourceSpans[0]
    expect(resource.resource.attributes).toContainEqual({ key: 'service.name', value: { stringValue: 'halo' } })

    const spans = resource.scopeSpans[0].spans
    expect(spans).toHaveLength(3) // turn + generation + tool
    for (const span of spans) {
      expect(String(span.traceId)).toMatch(/^[0-9a-f]{32}$/)
      expect(String(span.spanId)).toMatch(/^[0-9a-f]{16}$/)
      expect(Number(span.endTimeUnixNano)).toBeGreaterThanOrEqual(Number(span.startTimeUnixNano))
    }
    const [turn, gen, tool] = spans
    // Parenting: generation under turn, tool under generation.
    expect(gen.parentSpanId).toBe(turn.spanId)
    expect(tool.parentSpanId).toBe(gen.spanId)
    expect(turn.name).toBe('trace one')

    const genAttrs = Object.fromEntries((gen.attributes as Array<{ key: string; value: { stringValue?: string; intValue?: number } }>).map(a => [a.key, a.value]))
    expect(genAttrs['model']).toEqual({ stringValue: 'claude-x' })
    expect(genAttrs['usage.input']).toEqual({ intValue: 10 })
    expect(genAttrs['usage.cache_read']).toEqual({ intValue: 3 })
    expect(genAttrs['halo.thinking']).toEqual({ stringValue: 'hmm' })
    expect(genAttrs['input']).toBeUndefined() // no gen input captured -> absent

    const turnAttrs = Object.fromEntries((turn.attributes as Array<{ key: string; value: { stringValue?: string } }>).map(a => [a.key, a.value]))
    expect(turnAttrs['halo.engine']).toEqual({ stringValue: 'halo' })
    expect(turnAttrs['halo.app_id']).toEqual({ stringValue: 'dh-1' })
    expect(turnAttrs['halo.channel']).toEqual({ stringValue: 'native' })
    expect(turnAttrs['input']).toEqual({ stringValue: 'do the thing' })

    const toolAttrs = Object.fromEntries((tool.attributes as Array<{ key: string; value: { stringValue?: string; boolValue?: boolean } }>).map(a => [a.key, a.value]))
    expect(toolAttrs['halo.tool_error']).toEqual({ boolValue: true })
    expect(toolAttrs['input']).toEqual({ stringValue: JSON.stringify({ command: 'ls' }) })
  })

  it('derives stable ids: same input ids, same hex ids', () => {
    const a = buildOtlpPayload(makeTrace()) as any
    const b = buildOtlpPayload(makeTrace()) as any
    expect(a.resourceSpans[0].scopeSpans[0].spans.map((s: any) => s.spanId))
      .toEqual(b.resourceSpans[0].scopeSpans[0].spans.map((s: any) => s.spanId))
  })
})

describe('OtlpHttpExporter', () => {
  it('posts to {baseUrl}/otel/v1/traces with x-api-key and project headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
    const exporter = new OtlpHttpExporter({ baseUrl: 'https://api.smith.langchain.com/', publicKey: 'my-project', secretKey: 'lsv2_key' }, fetchMock)

    await exporter.export(makeTrace())

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.smith.langchain.com/otel/v1/traces')
    expect(init.method).toBe('POST')
    expect(init.headers['x-api-key']).toBe('lsv2_key')
    expect(init.headers['Langsmith-Project']).toBe('my-project')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(init.body).resourceSpans).toHaveLength(1)
  })

  it('defaults the project header when no public key is set', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 202 }))
    const exporter = new OtlpHttpExporter({ baseUrl: 'http://collector', secretKey: 'k' }, fetchMock)
    await exporter.export(makeTrace())
    expect(fetchMock.mock.calls[0][1].headers['Langsmith-Project']).toBe('default')
  })

  it('warns on rejection without leaking the secret', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) })
    const fetchMock = vi.fn().mockResolvedValue(new Response('nope', { status: 401 }))
    const exporter = new OtlpHttpExporter({ baseUrl: 'http://collector', publicKey: 'p', secretKey: 'lsv2_secret' }, fetchMock)

    await exporter.export(makeTrace())
    expect(logs.join('\n')).toContain('401')
    expect(logs.join('\n')).not.toContain('lsv2_secret')
  })

  it('serializes concurrent exports', async () => {
    const order: string[] = []
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: { body: string }) => {
      order.push(JSON.parse(init.body).resourceSpans[0].scopeSpans[0].spans[0].name)
      return new Response('', { status: 200 })
    })
    const exporter = new OtlpHttpExporter({ baseUrl: 'http://c', secretKey: 'k' }, fetchMock)
    await Promise.all([
      exporter.export({ ...makeTrace(), id: 'a', name: 'first', generations: [], toolCalls: [], metadata: { engine: 'halo', spaceId: 's' } }),
      exporter.export({ ...makeTrace(), id: 'b', name: 'second', generations: [], toolCalls: [], metadata: { engine: 'halo', spaceId: 's' } }),
    ])
    expect(order).toHaveLength(2)
    expect(new Set(order).size).toBe(2)
  })
})

describe('OtlpHttpExporter header, status, and queue bounds', () => {
  it('never sends an empty Langsmith-Project header (stored "" falls back to default)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
    const exporter = new OtlpHttpExporter({ baseUrl: 'http://c', secretKey: 'k', publicKey: '' }, fetchMock)
    await exporter.export(makeTrace())
    expect(fetchMock.mock.calls[0][1].headers['Langsmith-Project']).toBe('default')
  })

  it('writes halo.status on the turn span', () => {
    const payload = buildOtlpPayload({ ...makeTrace(), metadata: { ...makeTrace().metadata, status: 'interrupted' as const } }) as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string; attributes: Array<{ key: string; value: { stringValue?: string } }> }> }> }>
    }
    const turn = payload.resourceSpans[0].scopeSpans[0].spans[0]
    const attrs = Object.fromEntries(turn.attributes.map(a => [a.key, a.value.stringValue]))
    expect(attrs['halo.status']).toBe('interrupted')
  })

  it('bounds the queued traces when the endpoint is dead', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) })
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const fetchMock = vi.fn().mockImplementation(async () => { await gate; return new Response('', { status: 200 }) })
    const exporter = new OtlpHttpExporter({ baseUrl: 'http://c', secretKey: 'k' }, fetchMock)
    const exports: Promise<void>[] = []
    for (let i = 0; i < 60; i++) {
      exports.push(exporter.export({ ...makeTrace(), id: `t-${i}`, name: `n-${i}`, generations: [], toolCalls: [] }))
    }
    await new Promise(r => setTimeout(r, 20))
    expect(logs.filter(l => l.includes('OTLP queue full')).length).toBeGreaterThanOrEqual(10)
    release()
    await Promise.all(exports)
  }, 15_000)
})
