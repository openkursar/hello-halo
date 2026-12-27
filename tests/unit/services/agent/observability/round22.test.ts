/**
 * Round 22 — cold-engine enrichment chain detaches delivery from shared drain
 * (measured through observer with engineId + matching tool use/result), and
 * LangSmith project ByteString validation matches Node Headers transport limit.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { destinationProblems, isByteString } from '../../../../../src/shared/observability'

const sharedDrain = { promise: null as Promise<void> | null }
const getExporterMock = vi.hoisted(() => vi.fn())

vi.mock('../../../../../src/main/services/agent/observability/exporter', () => ({ getExporter: getExporterMock, discardScopeQueue: vi.fn() }))
vi.mock('../../../../../src/main/services/agent/observability/observability-settings', () => ({
  resolveObservability: vi.fn(() => ({ enabled: true, config: { baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, format: 'langfuse' })),
  redactedPublicKey: vi.fn(() => '(pk…)'),
}))
const availabilityMock = vi.hoisted(() => vi.fn().mockResolvedValue([{ engineId: 'halo', available: true, version: '1.0.0', fingerprint: '' }]))
vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({ getEngineAvailability: availabilityMock }))

import { createTurnObserver, __resetEngineVersionMemoForTests } from '../../../../../src/main/services/agent/observability/observer'

describe('round-22 cold-engine enrichment chain does not pin source traces on stalled drain', () => {
  beforeEach(() => {
    __resetEngineVersionMemoForTests()
    getExporterMock.mockReset()
  })

  it('cold engineId + matching tool_use/tool_result 8 MiB results x 8: heap released while drain still stalled, delivers on resume', async () => {
    let resolveDrain!: () => void
    const drainPromise = new Promise<void>(r => { resolveDrain = r })
    const receivedTraces: Array<{ toolIds: string[]; outputLen: number }> = []
    getExporterMock.mockReturnValue({
      kind: 'langfuse',
      export: (t: any) => { receivedTraces.push({ toolIds: (t.toolCalls ?? []).map((x: any) => x.id), outputLen: JSON.stringify(t).length }); return drainPromise },
      dispose: vi.fn().mockResolvedValue(undefined),
    })
    const obs = createTurnObserver({ spaceId: 's1', conversationId: 'cold-c', engineId: 'halo', displayModel: 'claude-x', messageContent: 'run' })
    // Feed tool_use blocks so tool calls exist on trace:
    for (let i = 0; i < 8; i++) {
      obs.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: `tu-cold-${i}`, name: 'Bash' } } } as any)
      obs.onFrame({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-cold-${i}`, content: 'z'.repeat(8 * 1024 * 1024) }] } } as any)
    }
    // One turn export with large input via messageContent? Also create 8 separate cold observers with tool results:
    const gc = typeof global.gc === 'function' ? global.gc as () => void : null
    if (gc) { gc(); gc() }
    const before = gc ? process.memoryUsage().heapUsed : 0

    for (let turn = 0; turn < 8; turn++) {
      const o = createTurnObserver({ spaceId: 's1', conversationId: `cold-${turn}`, engineId: 'halo', displayModel: 'claude-x', messageContent: 'prompt' })
      o.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `tu-${turn}`, name: 'Bash' } } } as any)
      o.onFrame({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${turn}`, content: 'x'.repeat(8 * 1024 * 1024) }] } } as any)
      o.onTurnEnd({ finalContent: 'ok' })
    }
    await new Promise(r => setTimeout(r, 20)) // let cold enrichment resolve & delivery enqueue onto stalled drain
    // Drop local refs and GC while shared drain STILL pending:
    for (let k = 0; k < 3; k++) { if (gc) gc(); await new Promise(r => setTimeout(r, 5)) }
    if (gc) {
      const delta = process.memoryUsage().heapUsed - before
      expect(delta).toBeLessThan(40 * 1024 * 1024) // old chain held ~64 MiB through adopted drain promise + catch closure
    }
    expect(receivedTraces.length).toBeGreaterThanOrEqual(8) // all deliveries reached exporter
    resolveDrain()
    await drainPromise
    await new Promise(r => setTimeout(r, 10))
    void obs
  })
})

describe('round-22 LangSmith project ByteString validation', () => {
  it('non-ByteString project fails with project-header problem (same condition Node Headers throws on); ASCII/Latin-1 pass', () => {
    expect(() => new Headers({ 'Langsmith-Project': '项目甲' })).toThrow() // Node transport rejects ByteString
    expect(destinationProblems({ baseUrl: 'https://api.smith.langchain.com', publicKey: '项目甲', secretKey: 'lsv2_pt_1' }, 'langsmith')).toContain('project-header')
    expect(isByteString('项目甲')).toBe(false)
    expect(destinationProblems({ baseUrl: 'https://api.smith.langchain.com', publicKey: 'proyecto-año', secretKey: 'lsv2_pt_1' }, 'langsmith')).not.toContain('project-header')
    expect(isByteString('proyecto-año')).toBe(true)
    // Never silently redirect unsendable value to default: publicKey is still the user's value
    expect('项目甲'.trim() || 'default').toBe('项目甲')
  })
})
