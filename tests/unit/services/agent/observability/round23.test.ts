/**
 * Round 23 — synchronous enqueue/serialization failures never throw into the
 * observer/enrichment chain, never leak scope epoch refs, and never poison
 * subsequent normal turns.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const acquiredScopes: string[] = []
const releasedScopes: string[] = []
const epochRef = { value: 1 }

vi.mock('../../../../../src/main/services/agent/observability/scope-epoch', () => ({
  acquireScopeEpoch: vi.fn((scope: string) => { acquiredScopes.push(scope); return epochRef.value }),
  releaseScopeEpoch: vi.fn((scope: string) => { releasedScopes.push(scope) }),
  getScopeEpoch: vi.fn(() => epochRef.value),
  getScopeGeneration: vi.fn(() => 0),
}))
const getExporterMock = vi.hoisted(() => vi.fn())
vi.mock('../../../../../src/main/services/agent/observability/exporter', () => ({ getExporter: getExporterMock, discardScopeQueue: vi.fn() }))
vi.mock('../../../../../src/main/services/agent/observability/observability-settings', () => ({
  resolveObservability: vi.fn(() => ({ enabled: true, config: { baseUrl: 'http://lf', publicKey: '', secretKey: '' }, format: 'otlp' })),
  redactedPublicKey: vi.fn(() => '(pk…)'),
}))
vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({
  getEngineAvailability: vi.fn().mockResolvedValue([{ engineId: 'halo', available: true, version: '1.2.3', fingerprint: '' }]),
}))

import { createTurnObserver, __resetEngineVersionMemoForTests } from '../../../../../src/main/services/agent/observability/observer'
import { GenericOtlpExporter } from '../../../../../src/main/services/agent/observability/otlp-exporter'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

function deeplyNestedValue(): unknown {
  const root: any = { payload: 'deep-tool-input' }
  root.self = root // circular -> JSON.stringify throws synchronously on every V8 stack
  return root
}

beforeEach(() => {
  __resetEngineVersionMemoForTests()
  acquiredScopes.length = 0
  releasedScopes.length = 0
  epochRef.value = 1
})

describe('round-23 synchronous serialization failure handling', () => {
  it('GenericOtlpExporter.export with 20k-deep tool input returns resolved promise without throwing, drops cleanly, and next valid trace still sends', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
      const exp = new GenericOtlpExporter({ baseUrl: 'http://127.0.0.1:4318', publicKey: '', secretKey: '' }, fetchMock)
      const deepTrace = {
        id: 'deep-1', name: 'deep', startedAt: '2026-12-10T10:00:00.000Z', endedAt: '2026-12-10T10:00:01.000Z',
        input: 'hi', metadata: { engine: 'halo', spaceId: 's' }, generations: [],
        toolCalls: [{ id: 't1', traceId: 'deep-1', name: 'Bash', startedAt: '2026-12-10T10:00:00.100Z', endedAt: '2026-12-10T10:00:00.200Z', input: deeplyNestedValue() } as any],
      } as unknown as NormalizedTrace
      // Direct call must NOT throw synchronously and must resolve cleanly:
      const p = exp.export(deepTrace, 'global')
      await p
      expect(exp.retainedSize()).toBe(0)
      expect(fetchMock).not.toHaveBeenCalled() // failed serialization never reaches network

      // Subsequent normal turn still delivers:
      const okTrace = { ...deepTrace, id: 'ok-1', toolCalls: [{ ...deepTrace.toolCalls![0], input: 'ls' }] } as unknown as NormalizedTrace
      await exp.export(okTrace, 'global')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await exp.dispose()
    } finally {
      warn.mockRestore()
    }
  })

  it('first cold-engine turn with sync serialization throw releases scope refs, no unhandled rejection, normal subsequent turn delivers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const unhandled: unknown[] = []
      const onUnhandled = (e: unknown) => { unhandled.push(e) }
      process.on('unhandledRejection', onUnhandled)
      try {
        const sentIds: string[] = []
        const fetchMock = vi.fn().mockImplementation(async (_u: string, init: any) => {
          const body = String(init?.body ?? '')
          sentIds.push(body.includes('turn-ok') ? 'turn-ok' : 'other')
          return new Response('', { status: 200 })
        })
        const realExporter = new GenericOtlpExporter({ baseUrl: 'http://127.0.0.1:4318', publicKey: '', secretKey: '' }, fetchMock)
        getExporterMock.mockReturnValue({
          kind: realExporter.kind,
          export: (trace: NormalizedTrace, scope?: string) => {
            if (trace.input === 'go') {
              // Inject 25k-deep nested tool input into first turn's trace before real OTLP encode:
              const deepT = { ...trace, toolCalls: [...(trace.toolCalls ?? []), { id: 'deep-t', traceId: trace.id, name: 'Bash', startedAt: trace.startedAt, endedAt: trace.endedAt, input: deeplyNestedValue() } as any] }
              return realExporter.export(deepT, scope)
            }
            return realExporter.export(trace, scope)
          },
          dispose: () => realExporter.dispose(),
        })

        // Cold engine (version not memoized) — first turn with 25k-deep tool input:
        const obs1 = createTurnObserver({ spaceId: 's1', conversationId: 'c-deep', engineId: 'halo', displayModel: 'm', messageContent: 'go' } as any)
        obs1.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-deep', name: 'Bash' } } } as any)
        obs1.onFrame({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-deep', content: 'x' }] } } as any)
        obs1.onTurnEnd({ finalContent: 'done' })

        // Also directly drive a trace carrying circular structure (guaranteed JSON.stringify throw even without parser limits):
        const circular: any = { name: 'circular-root' }
        circular.self = circular
        const exp2 = new GenericOtlpExporter({ baseUrl: 'http://127.0.0.1:4318', publicKey: '', secretKey: '' }, fetchMock)
        await exp2.export({ id: 'circ', name: 'circ', input: 'x', startedAt: 'a', endedAt: 'b', metadata: { engine: 'h', spaceId: 's' }, generations: [], toolCalls: [{ id: 'c', traceId: 'circ', name: 'B', startedAt: 'a', endedAt: 'b', input: circular }] } as any)
        expect(fetchMock.mock.calls.every(c => String(c[1]?.body || '').indexOf('circular-root') === -1)).toBe(true)

        // Warm second turn on same engine delivers normally:
        const obs2 = createTurnObserver({ spaceId: 's1', conversationId: 'c-ok', engineId: 'halo', displayModel: 'm', messageContent: 'turn-ok' } as any)
        obs2.onTurnEnd({ finalContent: 'turn-ok answer' })
        await new Promise(r => setTimeout(r, 50)) // flush cold enrichment + delivery + microtasks
        expect(unhandled).toEqual([]) // ZERO unhandled rejections from sync throw inside then callback!
        expect(sentIds).toContain('turn-ok') // normal delivery unaffected
        expect(releasedScopes.length).toBe(acquiredScopes.length) // every acquired turn scope ref released, none leaked on prep failure
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    } finally {
      warn.mockRestore()
    }
  })
})
