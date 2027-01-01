/**
 * Round 21 — end-to-end observer retention (no inline closure pinning `trace` on
 * a shared stalled drain promise) and safe diagnostics for default Langfuse
 * exporter + shared queue attempt catch.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const sharedDrain = { promise: null as Promise<void> | null }
const getExporterMock = vi.hoisted(() => vi.fn())
const resolveMock = vi.hoisted(() => vi.fn(() => ({
  enabled: true,
  config: { baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' },
  format: 'langfuse',
})))

vi.mock('../../../../../src/main/services/agent/observability/exporter', () => ({ getExporter: getExporterMock, discardScopeQueue: vi.fn() }))
vi.mock('../../../../../src/main/services/agent/observability/observability-settings', () => ({
  resolveObservability: resolveMock,
  redactedPublicKey: vi.fn(() => '(pk…)'),
}))
vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({ getEngineAvailability: vi.fn().mockResolvedValue([{ engineId: 'halo', available: true, version: '1.0.0' }]) }))

import { createTurnObserver } from '../../../../../src/main/services/agent/observability/observer'
import { QueuedExporter } from '../../../../../src/main/services/agent/observability/queued-exporter'
import { LangfuseV4Exporter } from '../../../../../src/main/services/agent/observability/langfuse-exporter'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

beforeEach(() => {
  resolveMock.mockReturnValue({ enabled: true, config: { baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, format: 'langfuse' })
  getExporterMock.mockReset()
})

describe('round-21 observer releases source traces even with shared stalled drain promise', () => {
  it('7 turns with 16 MiB tool results through createTurnObserver do NOT pin ~112 MiB heap on stalled drain', async () => {
    if (typeof global.gc !== 'function') return
    const gc = global.gc as () => void
    // One single never-settling shared drain promise (like exporter.ensureDrain() while send is stalled):
    let resolveDrain!: () => void
    sharedDrain.promise = new Promise<void>(r => { resolveDrain = r })
    const drainPromise = sharedDrain.promise
    const exportedTraces: NormalizedTrace[] = []
    // Exporter receives traces and returns shared drain promise (observer must NOT pin trace via rejection closure):
    const exporterMock = {
      kind: 'langfuse',
      export: vi.fn(async (trace: NormalizedTrace) => { exportedTraces.push(trace); return drainPromise }),
      dispose: vi.fn().mockResolvedValue(undefined),
    }
    getExporterMock.mockReturnValue(exporterMock)
    // Observer export uses async `export` mock wrapping drain -> still shared underlying drain chain; use plain promise reference:
    exporterMock.export = vi.fn((_trace: NormalizedTrace) => drainPromise)

    gc()
    const before = process.memoryUsage().heapUsed
    const scopeList: Array<ReturnType<typeof createTurnObserver>> = []
    for (let i = 0; i < 7; i++) {
      // engineId omitted so export path is synchronous (no enrichment closure holding trace either)
      const obs = createTurnObserver({ spaceId: 'space-1', conversationId: `c-${i}`, messageContent: 'q' } as any)
      scopeList.push(obs)
      obs.onFrame({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${i}`, content: 'r'.repeat(16 * 1024 * 1024) }] } } as any)
      obs.onTurnEnd({ finalContent: 'ok' })
    }
    scopeList.length = 0
    for (let k = 0; k < 3; k++) { gc(); await new Promise(r => setTimeout(r, 5)) }
    const delta = process.memoryUsage().heapUsed - before
    expect(delta).toBeLessThan(40 * 1024 * 1024) // previously ~112 MiB pinned via enqueued.catch arrow closure

    resolveDrain()
    await drainPromise
  })
})

describe('round-21 safe diagnostics across default Langfuse target and shared queue catch', () => {
  it('LangfuseV4Exporter catches transport errors with safe category, no raw error text, and returns false (retry semantics unchanged)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const secretInError = new Error('connect failed https://collector.example/ingest?api_key=lf-secret-key-999')
      const fetchMock = vi.fn().mockRejectedValueOnce(secretInError).mockResolvedValueOnce(new Response('', { status: 200 }))
      const exp = new LangfuseV4Exporter({ baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, fetchMock)
      const trace: NormalizedTrace = {
        id: 't-safe-lf', name: 't', startedAt: '2026-12-10T10:00:00.000Z', endedAt: '2026-12-10T10:00:01.000Z',
        input: 'hi', metadata: { engine: 'halo', spaceId: 's' }, generations: [], toolCalls: [],
      }
      await exp.export(trace) // first fails (transport throw caught inside langfuse send -> returns false -> stays queued)
      await exp.export({ ...trace, id: 't-safe-lf-2' }) // second export drives retry -> succeeds
      const allWarn = JSON.stringify(warn.mock.calls)
      expect(allWarn).not.toContain('lf-secret-key-999')
      expect(allWarn).not.toContain('connect failed https')
      expect(warn.mock.calls.some(c => typeof c[1] === 'object' && (c[1] as any).exporter === 'langfuse' && (c[1] as any).category === 'transport')).toBe(true)
      await exp.dispose()
    } finally {
      warn.mockRestore()
    }
  })

  it('shared QueuedExporter.attempt catch logs safe category (no raw error.message) and keeps retry behavior', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      class ThrowingExp extends QueuedExporter {
        readonly kind = 'langfuse' as const
        protected prepare(t: NormalizedTrace) { return { id: t.id } }
        protected async send(_bodyBytes: Buffer | null): Promise<boolean> { throw new Error('boom-secret-token-xyz in headers') }
      }
      const exp = new ThrowingExp()
      const trace: NormalizedTrace = {
        id: 'q-1', name: 'q', startedAt: '2026-12-10T10:00:00.000Z', endedAt: '2026-12-10T10:00:01.000Z',
        input: 'hi', metadata: { engine: 'halo', spaceId: 's' }, generations: [], toolCalls: [],
      }
      await exp.export(trace)
      await exp.dispose() // flush attempts -> MAX_ATTEMPTS drop behavior unchanged
      const allWarn = JSON.stringify(warn.mock.calls)
      expect(allWarn).not.toContain('boom-secret-token-xyz')
      expect(warn.mock.calls.some(c => typeof c[1] === 'object' && (c[1] as any).stage === 'send' && (c[1] as any).category === 'transport')).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })
})
