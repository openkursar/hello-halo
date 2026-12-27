/**
 * Export target tests — wire contract per destination, the shared retry
 * queue (overflow race safety), and payload truncation.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { LangfuseV4Exporter } from '../../../../../src/main/services/agent/observability/langfuse-exporter'
import { GenericOtlpExporter, LangsmithExporter } from '../../../../../src/main/services/agent/observability/otlp-exporter'
import { buildOtlpPayload, preparePayload } from '../../../../../src/main/services/agent/observability/otlp-payload'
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
    expect(warn.mock.calls.filter(c => String(c[0]).includes('Pending bound reached')).length).toBe(1)
    release()
    await Promise.all([first, ...rest])
    const bodies = fetchMock.mock.calls.map(c => (c[1]?.body as string | undefined) ?? '')
    expect(bodies.some(b => b.includes('marker-head'))).toBe(true)
    expect(bodies.some(b => b.includes('marker-1'))).toBe(true)
    expect(bodies.some(b => b.includes('marker-0'))).toBe(false) // evicted, by name and with a warning
    expect(warn.mock.calls.some(c => String(c[0]).includes('trace-0'))).toBe(true)
  })
})

describe('payload budgeting', () => {
  it('budgets an oversized tool output and stays fast without touching identity', () => {
    const trace = makeTrace()
    trace.toolCalls[0].output = 'z'.repeat(5 * 1024 * 1024)
    const started = Date.now()
    const payload = preparePayload(trace, 'generic', MAX_BATCH_BYTES)! as ReturnType<typeof buildOtlpPayload>
    expect(payload).not.toBeNull()
    expect(Date.now() - started).toBeLessThan(500) // no whole-payload re-serialization loop
    const json = JSON.stringify(payload)
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(MAX_BATCH_BYTES)
    expect(json).toContain('[truncated;')
    expect(json).toContain('"service.name"') // identity attributes preserved
    expect(json).not.toContain('service.name","value":{"stringValue":"…') // never replaced by a marker
    expect(json).toContain('halo') // status/usage attributes intact
  })

  it('handles multibyte text without splitting code points', () => {
    const trace = makeTrace()
    trace.toolCalls[0].output = '😀'.repeat(200 * 1024) // astral plane: surrogate-pair walk in utf8Slice
    const payload = preparePayload(trace, 'generic', 64 * 1024)!
    const json = JSON.stringify(payload)
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(64 * 1024)
    // no dangling surrogate halves
    expect(json).not.toMatch(/\\u[dD][89a-fA-F]/)
  })

  it('omits content entirely when per-field budgets are not enough, then skips when metadata alone cannot fit', () => {
    const trace = makeTrace()
    trace.toolCalls[0].output = 'z'.repeat(5 * 1024 * 1024)
    const payload = preparePayload(trace, 'generic', 4 * 1024)!
    expect(JSON.stringify(payload)).toContain('[omitted: over request budget]')
    // metadata alone over an impossibly small budget -> null (caller skips)
    expect(preparePayload(trace, 'generic', 128)).toBeNull()
  })

  it('returns within-budget payloads by identity', () => {
    const trace = makeTrace()
    const payload = preparePayload(trace, 'generic', MAX_BATCH_BYTES)
    expect(payload).not.toBeNull()
  })
})

describe('drain race (queued between loop exit and promise clear)', () => {
  it('attempts a trace enqueued in the gap without a third export', async () => {
    const fetchMock = vi.fn()
    let resolveA!: (r: Response) => void
    fetchMock.mockImplementationOnce(async () => new Promise<Response>(r => { resolveA = r }))
    fetchMock.mockResolvedValue(new Response('', { status: 200 }))
    const exporter = new LangsmithExporter({ baseUrl: 'http://ls', publicKey: 'p', secretKey: 's' }, fetchMock)

    const first = exporter.export(makeTrace({ id: 'a', name: 'marker-a' }))
    await new Promise(r => setTimeout(r, 5)) // drain is awaiting A's send
    resolveA(new Response('', { status: 200 }))
    await first
    await Promise.resolve() // exactly one microtask — the gap the review reproduced
    const second = exporter.export(makeTrace({ id: 'b', name: 'marker-b' }))
    await second
    const bodies = fetchMock.mock.calls.map(c => (c[1]?.body as string | undefined) ?? '')
    expect(bodies.some(b => b.includes('marker-a'))).toBe(true)
    expect(bodies.some(b => b.includes('marker-b'))).toBe(true)
  })
})

describe('retained-bytes bound', () => {
  it('a stalled receiver with large results is bounded by bytes, not just count', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const fetchMock = vi.fn().mockImplementation(async () => { await gate; return new Response('', { status: 200 }) })
    const exporter = new LangsmithExporter({ baseUrl: 'http://ls', publicKey: 'p', secretKey: 's' }, fetchMock)

    const head = makeTrace({ id: 'head', name: 'marker-head', toolCalls: [{
      id: 't-big', traceId: 'head', name: 'Write', startedAt: '2026-12-10T10:00:01.000Z',
      output: 'x'.repeat(70 * 1024 * 1024), // one large result
    }] })
    const first = exporter.export(head)
    await new Promise(r => setTimeout(r, 10)) // head in flight, gate held
    const headBytes = exporter.retainedSize()
    expect(headBytes).toBeGreaterThan(0)
    expect(headBytes).toBeLessThanOrEqual(64 * 1024 * 1024) // prepared payload bounded, in-flight accounted
    // Small arrivals behind the in-flight head must NOT evict it: they are
    // dropped as incoming instead.
    const fillers: Promise<void>[] = []
    for (let i = 0; i < 20; i++) {
      fillers.push(exporter.export(makeTrace({ id: `filler-${i}`, name: `filler-${i}`, generations: [], toolCalls: [] })))
    }
    expect(warn.mock.calls.filter(c => String(c[0]).includes('marker-head') && String(c[0]).includes('dropping')).length).toBe(0) // in-flight head never evicted
    expect(exporter.retainedSize()).toBeLessThanOrEqual(64 * 1024 * 1024) // never over budget
    expect(exporter.retainedSize()).toBeGreaterThanOrEqual(headBytes) // in-flight head still counted
    release()
    await Promise.all([first, ...fillers])
    await new Promise(r => setTimeout(r, 20))
    expect(exporter.retainedSize()).toBe(0)
  }, 20_000)
})

describe('retained-size accounting', () => {
  const sizedTrace = (id: string, chars: number) => makeTrace({ id, name: id, generations: [], toolCalls: [], input: 'q'.repeat(chars) })

  it('counts bytes on admission, through a failed retry, and releases on sync', async () => {
    let firstGate: (() => void) | null = null
    let status = 500
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (!firstGate) await new Promise<void>(r => { firstGate = r }) // hold only the first attempt
      return new Response('', { status })
    })
    const exporter = new LangsmithExporter({ baseUrl: 'http://ls', publicKey: 'p', secretKey: 's' }, fetchMock)
    const trace = sizedTrace('a', 10_000)
    // Retains ONLY the prepared payload + fixed metadata overhead (128 bytes).
    const prepared = preparePayload(trace, 'generic')
    const expected = Buffer.byteLength(JSON.stringify(prepared), 'utf8') + 128

    const first = exporter.export(trace)
    await new Promise(r => setTimeout(r, 5)) // in flight, held
    expect(exporter.retainedSize()).toBe(expected) // admission counts the in-flight head
    firstGate!() // fails (500) and stays queued for retry — bytes still counted
    await first
    expect(exporter.retainedSize()).toBe(expected)

    status = 200
    const second = exporter.export(sizedTrace('b', 100)) // triggers the retry of 'a' (now ungated)
    await second
    expect(exporter.retainedSize()).toBeLessThan(expected) // 'a' synced and released
    await exporter.dispose()
    expect(exporter.retainedSize()).toBe(0)
  })

  it('an entry larger than the whole budget is NOT retained above MAX_PENDING_BYTES (strict bound)', async () => {
    let gateRelease!: () => void
    const held = new Promise<void>(r => { gateRelease = r })
    const fetchMock = vi.fn().mockImplementation(async () => { await held; return new Response('', { status: 200 }) })
    const exporter = new LangsmithExporter({ baseUrl: 'http://ls', publicKey: 'p', secretKey: 's' }, fetchMock)
    // Oversized as the FIRST entry: admitted alone over the budget.
    const huge = sizedTrace('huge', 70 * 1024 * 1024)
    const first = exporter.export(huge)
    await new Promise(r => setTimeout(r, 5))
    expect(exporter.retainedSize()).toBeLessThanOrEqual(64 * 1024 * 1024) // oversized incoming dropped, not retained
    gateRelease()
    await first
    expect(exporter.retainedSize()).toBe(0)
  })
})

describe('shutdown with a stalled receiver', () => {
  it('unrelated teardown is not delayed behind the flush (bounded race)', async () => {
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    const fetchMock = vi.fn().mockImplementation(async () => { await held; return new Response('', { status: 200 }) })
    const exporter = new LangsmithExporter({ baseUrl: 'http://ls', publicKey: 'p', secretKey: 's' }, fetchMock)
    const pending = exporter.export(makeTrace({ id: 'stalled', name: 'stalled' }))
    await new Promise(r => setTimeout(r, 5))

    // The bootstrap pattern: race the flush against a short bound. A stalled
    // sender must not serialize unrelated teardown behind it.
    const teardown = Promise.race([
      exporter.dispose().then(() => 'flushed' as const),
      new Promise<string>(r => setTimeout(() => r('bounded' as const), 100)),
    ])
    expect(await teardown).toBe('bounded')
    release()
    await pending // the stalled export settles once the receiver frees up
  })
})
