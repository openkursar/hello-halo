/**
 * Exporter factory tests — one instance per effective configuration, keyed by
 * the connection values (not object identity: config is re-read per turn, so
 * an identity key would rebuild the exporter every turn and destroy the
 * retry contract).
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  getExporter,
  disposeExporter,
  __resetExporterForTests,
} from '../../../../../src/main/services/agent/observability/exporter'
import type { ResolvedObservability } from '../../../../../src/main/services/agent/observability/observability-settings'

function resolved(format: 'ingestion' | 'otlp', over: Record<string, string> = {}): ResolvedObservability {
  return {
    enabled: true,
    format,
    config: { baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk', ...over },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  __resetExporterForTests()
})

describe('getExporter', () => {
  it('returns null when disabled', () => {
    expect(getExporter({ enabled: false, config: null, format: 'ingestion' })).toBeNull()
  })

  it('creates one exporter per connection config and reuses it across calls', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ successes: [] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const first = getExporter(resolved('ingestion'))
    const second = getExporter(resolved('ingestion')) // new object, same values
    expect(second).toBe(first)
  })

  it('picks the implementation by format', () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })))
    expect(getExporter(resolved('ingestion'))?.kind).toBe('ingestion')
    expect(getExporter(resolved('otlp'))?.kind).toBe('otlp')
  })

  it('recreates the exporter when the secret key changes and drains the old one', async () => {
    const fetches: string[][] = []
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: { body: string }) => {
      fetches.push([String(url), init?.body ?? ''])
      // Read-backs always miss: the trace stays pending until dispose drains it.
      if (String(url).includes('/api/public/traces/')) return new Response('{}', { status: 404 })
      return new Response(JSON.stringify({ successes: [] }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const before = getExporter(resolved('ingestion'))
    await before!.export({
      id: 'trace-pending', name: 'p', startedAt: new Date().toISOString(),
      metadata: { engine: 'halo', spaceId: 's' }, generations: [], toolCalls: [],
    })
    expect(fetches.filter(([url]) => url.includes('/api/public/traces/trace-pending'))).toHaveLength(1)
    const after = getExporter(resolved('ingestion', { secretKey: 'sk-rotated' }))
    expect(after).not.toBe(before)
    // The replaced exporter's drain is fire-and-forget; let its microtasks land.
    // It retries the pending trace once more against the OLD configuration.
    await new Promise(r => setTimeout(r, 10))
    await disposeExporter()
    const readBacks = fetches.filter(([url]) => url.includes('/api/public/traces/trace-pending'))
    expect(readBacks.length).toBeGreaterThanOrEqual(2)
  })

  it('disposeExporter flushes pending retries and clears the cache', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/ingestion')) return new Response(JSON.stringify({ successes: [] }), { status: 200 })
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const exporter = getExporter(resolved('ingestion'))!
    await exporter.export({
      id: 'trace-1', name: 't', startedAt: new Date().toISOString(),
      metadata: { engine: 'halo', spaceId: 's' }, generations: [], toolCalls: [],
    })
    expect(fetchMock.mock.calls.length).toBe(2) // ingest + read-back 404
    await disposeExporter() // drains: one retry attempt
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(getExporter(resolved('ingestion'))).not.toBe(exporter)
  })
})
