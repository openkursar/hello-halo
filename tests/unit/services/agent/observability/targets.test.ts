/**
 * Export target tests — wire contract per destination, the shared retry
 * queue (overflow race safety), and payload truncation.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { LangfuseV4Exporter } from '../../../../../src/main/services/agent/observability/langfuse-exporter'
import { GenericOtlpExporter, LangsmithExporter } from '../../../../../src/main/services/agent/observability/otlp-exporter'
import { buildOtlpPayload, truncateOversizedAttributes } from '../../../../../src/main/services/agent/observability/otlp-payload'
import { MAX_ATTEMPTS, MAX_BATCH_BYTES, MAX_PENDING_TRACES } from '../../../../../src/main/services/agent/observability/exporter'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

function makeTrace(overrides: Partial<NormalizedTrace> = {}): NormalizedTrace {
  return {
    id: 'trace-1',
    name: 'trace one',
    startedAt: '2026-12-10T10:00:00.000Z',
    endedAt: '2026-12-10T10:00:05.000Z',
    input: 'do the thing',
    output: 'done',
    sessionId: 'sess-1',
    metadata: { engine: 'halo', engineVersion: '1.0.0', spaceId: 'space-1' },
    generations: [{
      id: 'trace-1-gen-1',
      traceId: 'trace-1',
      model: 'claude-x',
      startedAt: '2026-12-10T10:00:00.500Z',
      endedAt: '2026-12-10T10:00:04.500Z',
      output: 'done',
      usage: { input: 10, output: 5, total: 15, cacheRead: 3, cacheCreation: 2 },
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
    }],
    ...overrides,
  }
}

function jsonResponse(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('LangfuseV4Exporter', () => {
  it('posts OTLP to the v4 endpoint with version header and Basic auth', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
    const exporter = new LangfuseV4Exporter({ baseUrl: 'https://cloud.langfuse.com/', publicKey: 'pk-lf-x', secretKey: 'sk-lf-y' }, fetchMock)
    await exporter.export(makeTrace())

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://cloud.langfuse.com/api/public/otel/v1/traces')
    expect(init.method).toBe('POST')
    expect(init.headers['x-langfuse-ingestion-version']).toBe('4')
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from('pk-lf-x:sk-lf-y').toString('base64')}`)
    expect(init.signal).toBeInstanceOf(AbortSignal)
    const body = JSON.parse(init.body)
    expect(body.resourceSpans).toHaveLength(1)
  })

  it('falls back to Bearer auth when only a secret key is configured', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
    const exporter = new LangfuseV4Exporter({ baseUrl: 'https://lf', secretKey: 'sk-lf-y' }, fetchMock)
    await exporter.export(makeTrace())
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer sk-lf-y')
  })

  it('marks generation spans with gen_ai attributes for v4 recognition', async () => {
    const payload = buildOtlpPayload(makeTrace(), 'langfuse-v4') as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ attributes: Array<{ key: string; value: { stringValue?: string; intValue?: number } }> }> }> }>
    }
    const spans = payload.resourceSpans[0].scopeSpans[0].spans
    const gen = spans[1]
    const attrs = Object.fromEntries(gen.attributes.map(a => [a.key, a.value.intValue ?? a.value.stringValue]))
    expect(attrs['gen_ai.request.model']).toBe('claude-x')
    expect(attrs['gen_ai.usage.input_tokens']).toBe(10)
    expect(attrs['gen_ai.usage.output_tokens']).toBe(5)
    const turn = spans[0]
    const turnAttrs = Object.fromEntries(turn.attributes.map(a => [a.key, a.value.stringValue]))
    expect(turnAttrs['langfuse.trace.name']).toBe('trace one')
  })

  it('never logs the secret on rejection', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) })
    const fetchMock = vi.fn().mockResolvedValue(new Response('nope', { status: 401 }))
    const exporter = new LangfuseV4Exporter({ baseUrl: 'https://lf', publicKey: 'pk', secretKey: 'sk-supersecret' }, fetchMock)
    await exporter.export(makeTrace())
    expect(logs.join('\n')).not.toContain('sk-supersecret')
    expect(logs.join('\n')).not.toContain(Buffer.from('sk-supersecret').toString('base64'))
  })
})

describe('GenericOtlpExporter and LangsmithExporter', () => {
  it('generic OTLP posts to /v1/traces with no vendor headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
    const exporter = new GenericOtlpExporter({ baseUrl: 'http://collector:4318', secretKey: 'k' }, fetchMock)
    await exporter.export(makeTrace())
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://collector:4318/v1/traces')
    expect(init.headers).not.toHaveProperty('x-api-key')
    expect(init.headers).not.toHaveProperty('Langsmith-Project')
    expect(init.headers).not.toHaveProperty('Authorization')
  })

  it('langsmith posts to /otel/v1/traces with x-api-key and project headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 202 }))
    const exporter = new LangsmithExporter({ baseUrl: 'https://api.smith.langchain.com/', publicKey: 'my-project', secretKey: 'lsv2_key' }, fetchMock)
    await exporter.export(makeTrace())
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.smith.langchain.com/otel/v1/traces')
    expect(init.headers['x-api-key']).toBe('lsv2_key')
    expect(init.headers['Langsmith-Project']).toBe('my-project')
  })

  it('langsmith never sends an empty project header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
    const exporter = new LangsmithExporter({ baseUrl: 'http://c', secretKey: 'k', publicKey: '' }, fetchMock)
    await exporter.export(makeTrace())
    expect(fetchMock.mock.calls[0][1].headers['Langsmith-Project']).toBe('default')
  })
})

describe('shared retry queue', () => {
  it('retries a failed trace with the next export and drops it after MAX_ATTEMPTS', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).endsWith('/otel/v1/traces')) return jsonResponse(500)
      return jsonResponse(500)
    })
    const exporter = new LangsmithExporter({ baseUrl: 'http://ls', publicKey: 'p', secretKey: 's' }, fetchMock)
    await exporter.export(makeTrace({ id: 'trace-A', name: 'marker-A' }))
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await exporter.export(makeTrace({ id: `other-${i}`, name: `marker-other-${i}`, generations: [], toolCalls: [] }))
    }
    const posts = fetchMock.mock.calls.filter(c => (c[1]?.body as string | undefined)?.includes('marker-A'))
    expect(posts).toHaveLength(MAX_ATTEMPTS)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Dropping trace'))
  })

  it('never evicts the in-flight head; the unsent neighbor is not lost', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let holdFirst = true
    let release!: () => void
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (holdFirst) {
        holdFirst = false
        await new Promise<void>(r => { release = r })
      }
      return jsonResponse(200)
    })
    const exporter = new LangsmithExporter({ baseUrl: 'http://ls', publicKey: 'p', secretKey: 's' }, fetchMock)
    const first = exporter.export(makeTrace({ id: 'trace-head', name: 'marker-head' }))
    await new Promise(r => setTimeout(r, 10))
    const rest: Promise<void>[] = []
    for (let i = 0; i < MAX_PENDING_TRACES; i++) {
      rest.push(exporter.export(makeTrace({ id: `trace-${i}`, name: `marker-${i}`, generations: [], toolCalls: [] })))
    }
    expect(warn.mock.calls.filter(c => String(c[0]).includes('Pending queue full')).length).toBe(1)
    release()
    await Promise.all([first, ...rest])
    const bodies = fetchMock.mock.calls.map(c => (c[1]?.body as string | undefined) ?? '')
    expect(bodies.some(b => b.includes('marker-head'))).toBe(true)
    expect(bodies.some(b => b.includes('marker-1'))).toBe(true)
    expect(bodies.some(b => b.includes('marker-0'))).toBe(false) // evicted, by name and with a warning
    expect(warn.mock.calls.some(c => String(c[0]).includes('trace-0'))).toBe(true)
  })
})

describe('payload truncation', () => {
  it('shrinks an oversized tool output so the request stays under budget', () => {
    const trace = makeTrace()
    trace.toolCalls[0].output = 'z'.repeat(600 * 1024)
    const payload = buildOtlpPayload(trace)
    const budget = 200 * 1024
    const sized = truncateOversizedAttributes(payload, budget)
    expect(Buffer.byteLength(JSON.stringify(sized), 'utf8')).toBeLessThanOrEqual(budget)
    expect(JSON.stringify(sized)).toContain('[truncated;')
  })

  it('leaves within-budget payloads untouched by identity', () => {
    const payload = buildOtlpPayload(makeTrace())
    expect(truncateOversizedAttributes(payload, MAX_BATCH_BYTES)).toBe(payload)
  })
})
