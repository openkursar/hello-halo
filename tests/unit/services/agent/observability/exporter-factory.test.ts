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

// The factory's drain-time retry policy queries settings for the scope's
// current config; feed it the config passed to getExporter in these tests.
const policyState = vi.hoisted(() => ({ resolved: null as unknown }))
vi.mock('../../../../../src/main/services/agent/observability/observability-settings', () => ({
  resolveObservability: () => policyState.resolved,
  applyCommittedObservability: () => undefined,
}))

function resolved(format: 'langfuse' | 'otlp' | 'langsmith', over: Record<string, string> = {}): ResolvedObservability {
  const r: ResolvedObservability = {
    enabled: true,
    format,
    config: { baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk', ...over },
  }
  policyState.resolved = r
  return r
}

function makeTrace(over: Record<string, unknown> = {}) {
  return {
    id: 'trace-1', name: 'trace one', startedAt: new Date().toISOString(),
    metadata: { engine: 'halo', spaceId: 's' }, generations: [], toolCalls: [], ...over,
  } as never
}

afterEach(() => {
  vi.unstubAllGlobals()
  __resetExporterForTests()
})

describe('getExporter', () => {
  it('returns null when disabled', () => {
    expect(getExporter({ enabled: false, config: null, format: 'langfuse' })).toBeNull()
  })

  it('creates one exporter per connection config and reuses it across calls', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ successes: [] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const first = getExporter(resolved('langfuse'))
    const second = getExporter(resolved('langfuse')) // new object, same values
    expect(second).toBe(first)
  })

  it('picks the implementation by format', () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })))
    expect(getExporter(resolved('langfuse'))?.kind).toBe('langfuse')
    expect(getExporter(resolved('otlp'))?.kind).toBe('otlp')
  })

  it('recreates the exporter when the connection values change and discards the old queue', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response('', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)

    const before = getExporter(resolved('langfuse'))
    await before!.export(makeTrace({ id: 'trace-pending', name: 'marker-pending' }))
    expect(fetchMock.mock.calls.length).toBe(1)
    const after = getExporter(resolved('langfuse', { secretKey: 'sk-rotated' }))
    expect(after).not.toBe(before)
    await new Promise(r => setTimeout(r, 10))
    await disposeExporter()
    // A destination change must NOT drain full-content traces to the old
    // endpoint: the queue was discarded, so no retry posts for the pending trace.
    const pendingPosts = fetchMock.mock.calls.filter(c => (c[1]?.body as string | undefined)?.includes('marker-pending'))
    expect(pendingPosts).toHaveLength(1) // only the initial attempt
  })

  it('disabling discards the pending queue instead of draining it', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response('', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)
    const exporter = getExporter(resolved('langfuse'))!
    await exporter.export(makeTrace({ id: 'trace-off', name: 'marker-off' }))
    expect(fetchMock.mock.calls.length).toBe(1)
    // The switch flips off: the queue must not keep retrying to the destination.
    expect(getExporter({ enabled: false, config: null, format: 'langfuse' })).toBeNull()
    await new Promise(r => setTimeout(r, 10))
    const posts = fetchMock.mock.calls.filter(c => (c[1]?.body as string | undefined)?.includes('marker-off'))
    expect(posts).toHaveLength(1)
    // Re-enabling for the same destination reuses the (now empty) exporter.
    expect(getExporter(resolved('langfuse'))).toBe(exporter)
  })

  it('disposeExporter flushes pending retries and clears the cache', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)
    const cfg = resolved('langfuse')
    const exporter = getExporter(cfg)!
    await exporter.export({
      id: 'trace-1', name: 't', startedAt: new Date().toISOString(),
      metadata: { engine: 'halo', spaceId: 's' }, generations: [], toolCalls: [],
    })
    expect(fetchMock.mock.calls.length).toBe(1) // single POST; 2xx is synced, no read-back
    await disposeExporter() // final flush: retries failed item up to MAX_ATTEMPTS within budget
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(3)
    // Shutdown latches: no new exporter may be created after disposeExporter.
    expect(getExporter(resolved('langfuse'))).toBeNull()
  })
})
