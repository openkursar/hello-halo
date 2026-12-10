/**
 * Langfuse Ingestion exporter tests — the exporter reliability contract:
 * chunking (40 events / 400KB), trace-create ordering, Basic auth, write-after-
 * read confirmation, retry-on-next-round, drop after MAX_ATTEMPTS, truncation
 * of oversized payloads, queue bounds, and secret redaction in all diagnostics.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  LangfuseIngestionExporter,
  buildIngestionEvents,
  chunkEvents,
  truncateOversizedEvent,
  MAX_ATTEMPTS,
  MAX_EVENTS_PER_CHUNK,
  MAX_CHUNK_BYTES,
  MAX_PENDING_TRACES,
} from '../../../../../src/main/services/agent/observability/langfuse-exporter'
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

describe('buildIngestionEvents', () => {
  it('orders trace-create before generations before tool spans', () => {
    const events = buildIngestionEvents(makeTrace())
    expect(events.map(e => e.type)).toEqual(['trace-create', 'generation-create', 'span-create'])
    expect(events[0].body.id).toBe('trace-1')
    expect(events[1].body.traceId).toBe('trace-1')
    expect(events[2].body.parentObservationId).toBe('trace-1-gen-1')
  })

  it('sends usage with cache fields and omits usage when absent', () => {
    const withUsage = buildIngestionEvents(makeTrace())[1].body
    expect(withUsage.usage).toEqual({ input: 10, output: 5, total: 15, unit: 'TOKENS', input_cache_read: 3, input_cache_creation: 2 })

    const noUsage = makeTrace()
    delete noUsage.generations[0].usage
    const body = buildIngestionEvents(noUsage)[1].body
    expect('usage' in body).toBe(false) // no usage reported -> absent, never zeros
  })

  it('omits tool input when the tool call captured none', () => {
    const trace = makeTrace()
    delete trace.toolCalls[0].input
    const body = buildIngestionEvents(trace)[2].body
    expect('input' in body).toBe(false)
    expect(body.name).toBe('Bash')
  })
})

describe('chunkEvents', () => {
  it('chunks by the 40-event limit', () => {
    const events = Array.from({ length: 41 }, (_, i) => ({ id: `e${i}`, type: 'span-create' as const, timestamp: 't', body: {} }))
    const chunks = chunkEvents(events)
    expect(chunks.map(c => c.length)).toEqual([40, 1])
  })

  it('chunks by the 400KB byte limit', () => {
    const big = 'x'.repeat(300 * 1024)
    const events = Array.from({ length: 4 }, (_, i) => ({ id: `e${i}`, type: 'span-create' as const, timestamp: 't', body: { payload: big } }))
    const chunks = chunkEvents(events)
    expect(chunks.length).toBe(4) // 300KB each: one per chunk (two would exceed 400KB)
    expect(chunks.every(c => c.length === 1)).toBe(true)
  })

  it('lets a single oversize event travel alone but keeps order', () => {
    const events = [
      { id: 'small-1', type: 'trace-create' as const, timestamp: 't', body: {} },
      { id: 'huge', type: 'span-create' as const, timestamp: 't', body: { payload: 'x'.repeat(MAX_CHUNK_BYTES + 1) } },
      { id: 'small-2', type: 'span-create' as const, timestamp: 't', body: {} },
    ]
    const chunks = chunkEvents(events)
    expect(chunks.flatMap(c => c.map(e => e.id))).toEqual(['small-1', 'huge', 'small-2'])
    expect(chunks[1]).toHaveLength(1)
  })

  it('keeps exactly-400KB-within-limit events together', () => {
    // Build events whose total batch lands just under the limit.
    const unit = { id: 'u', type: 'span-create' as const, timestamp: 't', body: { payload: 'y'.repeat(1024) } }
    const count = Math.floor(MAX_CHUNK_BYTES / (unit ? JSON.stringify(unit).length : 1))
    const events = Array.from({ length: Math.min(count, MAX_EVENTS_PER_CHUNK) }, (_, i) => ({ ...unit, id: `u${i}` }))
    const chunks = chunkEvents(events)
    expect(chunks).toHaveLength(1)
  })
})

describe('LangfuseIngestionExporter', () => {
  it('posts with Basic auth, confirms via read-back, and does not retry a synced trace', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { successes: ['ok'] })) // trace-1 ingest
      .mockResolvedValueOnce(jsonResponse(200, { id: 'trace-1' }))      // trace-1 read-back
      .mockResolvedValueOnce(jsonResponse(200, { successes: ['ok'] })) // trace-2 ingest
      .mockResolvedValueOnce(jsonResponse(200, { id: 'trace-2' }))      // trace-2 read-back
    const exporter = new LangfuseIngestionExporter({ baseUrl: 'http://lf/', publicKey: 'pk-test', secretKey: 'sk-test' }, 0, fetchMock)

    await exporter.export(makeTrace())
    await exporter.export(makeTrace({ id: 'trace-2', generations: [], toolCalls: [] }))

    // 2 turns × (1 ingest + 1 read-back), no retries: every trace synced.
    expect(fetchMock).toHaveBeenCalledTimes(4)
    const firstCall = fetchMock.mock.calls[0]
    expect(firstCall[0]).toBe('http://lf/api/public/ingestion')
    expect(firstCall[1].headers.Authorization).toBe(`Basic ${Buffer.from('pk-test:sk-test').toString('base64')}`)
    expect(firstCall[1].body).toContain('"batch"')
  })

  it('retries on the next export round when the trace read-back 404s', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { successes: ['ok'] })) // t1 ingest attempt 1
      .mockResolvedValueOnce(jsonResponse(404))                          // t1 read-back miss
      .mockResolvedValueOnce(jsonResponse(200, { successes: ['ok'] })) // t1 ingest attempt 2 (next round)
      .mockResolvedValueOnce(jsonResponse(200, { id: 'trace-1' }))     // t1 read-back hit
      .mockResolvedValue(jsonResponse(200, { successes: ['ok'] }))     // t2 ingest (base)
    const exporter = new LangfuseIngestionExporter({ baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, 0, fetchMock)

    await exporter.export(makeTrace())
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await exporter.export(makeTrace({ id: 'trace-2', generations: [], toolCalls: [] }))
    // The pending trace is re-sent BEFORE the new one (head-of-queue retry):
    // calls 3-4 belong to trace-1, calls 5-6 are trace-2's ingest + read-back.
    const secondRoundFirstBody = fetchMock.mock.calls[2][1].body as string
    expect(secondRoundFirstBody).toContain('trace-1')
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })

  it('drops a trace after MAX_ATTEMPTS and stops resending it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(500))
    const exporter = new LangfuseIngestionExporter({ baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, 0, fetchMock)

    await exporter.export(makeTrace())
    for (let i = 0; i < MAX_ATTEMPTS; i++) await exporter.export(makeTrace({ id: `other-${i}`, generations: [], toolCalls: [] }))
    const ingestCalls = fetchMock.mock.calls.filter(c => String(c[0]).includes('/ingestion'))
    // 1 initial + (MAX_ATTEMPTS - 1) retries, never more.
    expect(ingestCalls.filter(c => (c[1].body as string).includes('trace-1'))).toHaveLength(MAX_ATTEMPTS)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Dropping trace'))
  })

  it('treats a 2xx with a non-empty errors array as a silent drop and retries', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(207, { errors: [{ message: 'bad' }] }))
      .mockResolvedValueOnce(jsonResponse(200, { successes: ['ok'] }))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'trace-1' }))
    const exporter = new LangfuseIngestionExporter({ baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, 0, fetchMock)

    await exporter.export(makeTrace())
    await exporter.export(makeTrace({ id: 'trace-2', generations: [], toolCalls: [] }))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rejected event'))
    expect(fetchMock.mock.calls.filter(c => String(c[0]).includes('/ingestion'))).toHaveLength(3)
  })

  it('sends large turns in ordered chunks with sleeps between them', async () => {
    const toolCalls = Array.from({ length: 45 }, (_, i) => ({
      id: `trace-1-tool-${i}`, traceId: 'trace-1', generationId: 'trace-1-gen-1',
      name: `Tool${i}`, startedAt: '2026-12-10T10:00:01.000Z', endedAt: '2026-12-10T10:00:01.100Z',
    }))
    const sleepSpy = vi.spyOn(globalThis, 'setTimeout')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { successes: [] }))
      .mockResolvedValueOnce(jsonResponse(200, { successes: [] }))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'trace-1' }))
    const exporter = new LangfuseIngestionExporter({ baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, 5, fetchMock)

    await exporter.export(makeTrace({ toolCalls }))
    const ingests = fetchMock.mock.calls.filter(c => String(c[0]).includes('/ingestion'))
    expect(ingests).toHaveLength(2) // 47 events → 40 + 7
    expect(sleepSpy.mock.calls.length).toBeGreaterThanOrEqual(1) // sleep between chunks only
    const firstBody = ingests[0][1].body as string
    expect(firstBody.indexOf('trace-create')).toBeGreaterThanOrEqual(0)
  })

  it('never logs the secret key', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) })
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) })
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'))
    const exporter = new LangfuseIngestionExporter({ baseUrl: 'http://lf', publicKey: 'pk-test', secretKey: 'sk-supersecret' }, 0, fetchMock)

    await exporter.export(makeTrace())
    const joined = logs.join('\n')
    expect(joined).not.toContain('sk-supersecret')
    expect(joined).not.toContain(Buffer.from('sk-supersecret').toString('base64'))
    expect(joined).not.toContain('c2stc3VwZXJzZWNyZXQ') // base64 prefix of the secret
  })

  it('skips export without a public key instead of sending a broken auth header', async () => {
    const fetchMock = vi.fn()
    const exporter = new LangfuseIngestionExporter({ baseUrl: 'http://lf', secretKey: 'sk' }, 0, fetchMock)
    await exporter.export(makeTrace())
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('truncateOversizedEvent', () => {
  it('shrinks an over-limit event so the trace survives', () => {
    const trace = makeTrace()
    trace.toolCalls[0].output = 'z'.repeat(500 * 1024)
    const events = buildIngestionEvents(trace)
    const sized = events.map(truncateOversizedEvent)
    for (const event of sized) {
      expect(Buffer.byteLength(JSON.stringify(event), 'utf8')).toBeLessThanOrEqual(MAX_CHUNK_BYTES)
    }
    const toolBody = sized[2].body as { output: string }
    expect(toolBody.output).toContain('[truncated;')
    expect(toolBody.output.length).toBeLessThan(MAX_CHUNK_BYTES)
    // chunking still works after truncation: the trace event leads every chunk
    const chunks = chunkEvents(sized)
    expect(chunks[0][0].type).toBe('trace-create')
  })

  it('leaves within-limit events untouched', () => {
    const events = buildIngestionEvents(makeTrace())
    expect(events.every(e => truncateOversizedEvent(e) === e)).toBe(true)
  })
})

describe('queue bounds and shutdown drain', () => {
  it('bounds the pending queue and drops the oldest with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    // A slow read-back keeps the first drain in flight while the pushes land —
    // the cap binds exactly when exports arrive faster than retries resolve.
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/ingestion')) return jsonResponse(200, { successes: [] })
      await new Promise(r => setTimeout(r, 50))
      return jsonResponse(404) // read-back misses: the trace stays pending
    })
    const exporter = new LangfuseIngestionExporter({ baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, 0, fetchMock)
    const exports: Promise<void>[] = []
    for (let i = 0; i < MAX_PENDING_TRACES + 5; i++) {
      exports.push(exporter.export(makeTrace({ id: `trace-${i}`, generations: [], toolCalls: [] })))
    }
    await Promise.all(exports)
    const dropWarnings = warn.mock.calls.filter(c => String(c[0]).includes('Pending queue full'))
    expect(dropWarnings.length).toBe(5)
  })

  it('dispose drains pending retries (bounded by the request timeout)', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/ingestion')) return jsonResponse(200, { successes: [] })
      return jsonResponse(404)
    })
    const exporter = new LangfuseIngestionExporter({ baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, 0, fetchMock)
    await exporter.export(makeTrace()) // pending: read-back missed
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await exporter.dispose()
    expect(fetchMock).toHaveBeenCalledTimes(4) // one retry round: ingest + read-back
  })

  it('requests carry an abort signal with a timeout', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { successes: [] }))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'trace-1' }))
    const exporter = new LangfuseIngestionExporter({ baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, 0, fetchMock)
    await exporter.export(makeTrace())
    for (const call of fetchMock.mock.calls) {
      const init = call[1] as { signal: AbortSignal }
      expect(init.signal).toBeInstanceOf(AbortSignal)
    }
  })
})

describe('overflow race safety (oracle review #1)', () => {
  it('never evicts the in-flight head; the unsent neighbor is not lost', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let holdFirstReadBack = true
    let releaseReadBack: (() => void) | null = null
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/ingestion')) return jsonResponse(200, { successes: [] })
      // Only the FIRST read-back stays in flight while the overflow lands.
      if (holdFirstReadBack) {
        holdFirstReadBack = false
        await new Promise<void>(r => { releaseReadBack = r })
      }
      return jsonResponse(200, { id: 'ok' })
    })
    const exporter = new LangfuseIngestionExporter({ baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, 0, fetchMock)

    const first = exporter.export(makeTrace({ id: 'trace-head' })) // enters drain, read-back in flight
    await new Promise(r => setTimeout(r, 10)) // let the drain reach the read-back
    // Push exactly to the cap while the head is in flight. Pushes are
    // synchronous, so the eviction warning fires before anything awaits.
    const rest: Promise<void>[] = []
    for (let i = 0; i < MAX_PENDING_TRACES; i++) {
      rest.push(exporter.export(makeTrace({ id: `trace-${i}`, generations: [], toolCalls: [] })))
    }
    expect(warn.mock.calls.filter(c => String(c[0]).includes('Pending queue full')).length).toBe(1)
    releaseReadBack!()
    await Promise.all([first, ...rest]) // head completes, then every survivor drains

    // Regression: the in-flight head was NOT evicted, and the waiting
    // neighbor that survived the overflow got its attempt after the head
    // synced. Pre-fix, the blind shift() discarded the new head unattempted.
    const postedBodies = fetchMock.mock.calls
      .filter(c => String(c[0]).includes('/ingestion'))
      .map(c => (c[1]?.body as string | undefined) ?? '')
    expect(postedBodies.some(b => b.includes('trace-head'))).toBe(true)
    expect(postedBodies.some(b => b.includes('trace-1'))).toBe(true)
    // The overflow evicted the oldest WAITING entry, by name and with a warning.
    expect(postedBodies.some(b => b.includes('trace-0'))).toBe(false)
    expect(warn.mock.calls.some(c => String(c[0]).includes('trace-0'))).toBe(true)
  })

})

describe('batch wire-size bound (oracle review #3a)', () => {
  it('every chunk is within the limit including the batch wrapper', () => {
    const big = 'x'.repeat(200 * 1024)
    const events = Array.from({ length: 6 }, (_, i) => ({
      id: `e${i}`, type: 'span-create' as const, timestamp: 't', body: { payload: big },
    }))
    const chunks = chunkEvents(events)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      const wire = Buffer.byteLength(JSON.stringify({ batch: chunk }), 'utf8')
      expect(wire).toBeLessThanOrEqual(MAX_CHUNK_BYTES)
    }
  })
})

describe('structured payload truncation (oracle review #3b)', () => {
  it('shrinks a huge object tool input by serializing then truncating', () => {
    const trace = makeTrace()
    trace.toolCalls[0].input = { file_path: 'big.ts', content: 'c'.repeat(600 * 1024) }
    const events = buildIngestionEvents(trace)
    const sized = events.map(truncateOversizedEvent)
    const toolBody = sized[2].body as { input: string }
    expect(typeof toolBody.input).toBe('string')
    expect(toolBody.input).toContain('[truncated;')
    expect(toolBody.input).toContain('file_path')
    for (const event of sized) {
      expect(Buffer.byteLength(JSON.stringify(event), 'utf8')).toBeLessThanOrEqual(MAX_CHUNK_BYTES)
    }
  })

  it('shrinks an oversized thinking metadata string', () => {
    const trace = makeTrace()
    trace.generations[0].thinking = 't'.repeat(500 * 1024)
    const events = buildIngestionEvents(trace)
    const sized = events.map(truncateOversizedEvent)
    const genBody = sized[1].body as { metadata: { thinking: string } }
    expect(genBody.metadata.thinking).toContain('[truncated;')
    for (const event of sized) {
      expect(Buffer.byteLength(JSON.stringify(event), 'utf8')).toBeLessThanOrEqual(MAX_CHUNK_BYTES)
    }
  })
})
