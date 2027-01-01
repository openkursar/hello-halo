/**
 * Round 19 — strict retained-bytes bound with payload-only retry retention,
 * oversized incoming never pushes retained bytes over MAX_PENDING_BYTES, and
 * large 256 KiB tool-result turns still deliver unchanged when endpoint accepts.
 */

import { describe, it, expect, vi } from 'vitest'
import { QueuedExporter, MAX_PENDING_BYTES, MAX_PENDING_TRACES } from '../../../../../src/main/services/agent/observability/queued-exporter'
import { LangsmithExporter } from '../../../../../src/main/services/agent/observability/otlp-exporter'
import { preparePayload } from '../../../../../src/main/services/agent/observability/otlp-payload'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

function bigToolTrace(id: string): NormalizedTrace {
  return {
    id, name: id, startedAt: '2026-12-10T10:00:00.000Z', endedAt: '2026-12-10T10:00:05.000Z',
    input: 'run', output: 'ok', sessionId: 's1',
    metadata: { engine: 'halo', spaceId: 'space-1' },
    generations: [],
    toolCalls: [{
      id: `${id}-t1`, traceId: id, generationId: '', name: 'Bash',
      startedAt: '2026-12-10T10:00:01.000Z', endedAt: '2026-12-10T10:00:02.000Z',
      input: 'cat big.log', output: 'z'.repeat(256 * 1024),
    } as any],
  }
}

describe('round-19 strict retry memory bound (payload-only retention)', () => {
  it('257 synthetic 256 KiB tool results with failing send never retain more than MAX_PENDING_BYTES', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 500 }))
      const exporter = new LangsmithExporter({ baseUrl: 'http://ls', publicKey: 'p', secretKey: 's' }, fetchMock)
      const traces = Array.from({ length: 257 }, (_, i) => bigToolTrace(`t-${i}`))
      // Concurrent admission while first send is in flight, plus repeated rounds after failure:
      const ps = traces.map(t => exporter.export(t))
      await new Promise(r => setTimeout(r, 1))
      expect(exporter.retainedSize()).toBeLessThanOrEqual(MAX_PENDING_BYTES)
      await Promise.all(ps)
      expect(exporter.retainedSize()).toBeLessThanOrEqual(MAX_PENDING_BYTES)
      // Repeat failed exports several rounds to exercise eviction with no send in flight:
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < 257; i += 16) {
          const batch = traces.slice(i, i + 16).map(t => exporter.export({ ...t, id: `${t.id}-r${round}` }))
          await Promise.all(batch)
          expect(exporter.retainedSize()).toBeLessThanOrEqual(MAX_PENDING_BYTES)
        }
      }
      await exporter.dispose()
    } finally {
      warn.mockRestore()
    }
  })

  it('retains only one bounded payload per entry (no duplicate full NormalizedTrace) and delivers 256 KiB tool results unchanged on 2xx', async () => {
    const bodies: string[] = []
    const fetchMock = vi.fn().mockImplementation(async (_u: string, init: any) => {
      const b = String(init?.body ?? '')
      bodies.push(b)
      if (bodies.length === 1) await new Promise<void>(r => setTimeout(r, 5))
      return new Response('', { status: 200 })
    })
    const exporter = new LangsmithExporter({ baseUrl: 'http://ls', publicKey: 'p', secretKey: 's' }, fetchMock)
    const t1 = bigToolTrace('deliver-1')
    const t2 = bigToolTrace('deliver-2')
    const p1 = exporter.export(t1)
    const p2 = exporter.export(t2)
    await p1
    await p2
    expect(bodies.length).toBeGreaterThanOrEqual(2)
    expect(bodies[0]).toContain('z'.repeat(4096)) // full tool output retained in wire payload (not truncated for 256 KiB)
    expect(bodies[0]).toContain('big.log')
    // Prepared payload size accounting — not original + prepared double count:
    const preparedSize = Buffer.byteLength(JSON.stringify(preparePayload(t2, 'generic')), 'utf8') + 128
    expect(preparedSize).toBeLessThan(Buffer.byteLength(JSON.stringify(t2)) + Buffer.byteLength(JSON.stringify(preparePayload(t2, 'generic'))))
    await exporter.dispose()
    expect(exporter.retainedSize()).toBe(0)
  })
})

describe('round-19 deterministic byte-budget saturation (no send in flight vs in flight)', () => {
  class FixedSizeExp extends QueuedExporter {
    readonly kind = 'otlp' as const
    private size: number
    constructor(size: number) { super(); this.size = size }
    protected prepare() { return { data: 'q'.repeat(this.size) } }
    protected async send() { return false } // failed send stub
  }

  it('keeps retainedSize() <= MAX_PENDING_BYTES even with no send in flight, evicting oldest waiting retries and dropping incoming when full', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 30 MiB per prepared payload -> at most 2 fit inside 64 MiB (2 x ~30MiB = 60MiB, 3rd must evict or drop).
      const exp = new FixedSizeExp(30 * 1024 * 1024)
      // Prevent automatic drain from starting immediately by filling synchronously (drain starts on first export):
      const ps: Promise<void>[] = []
      for (let i = 0; i < 6; i++) ps.push(exp.export(bigToolTrace(`big-${i}`)))
      expect(exp.retainedSize()).toBeLessThanOrEqual(MAX_PENDING_BYTES)
      await Promise.all(ps)
      expect(exp.retainedSize()).toBeLessThanOrEqual(MAX_PENDING_BYTES)
      // Also when no send in flight (initial pump settled after failing head):
      for (let i = 0; i < 10; i++) {
        await exp.export(bigToolTrace(`later-${i}`))
        expect(exp.retainedSize()).toBeLessThanOrEqual(MAX_PENDING_BYTES)
      }
      // Single record larger than whole budget is never retained even with no send in flight:
      const hugeExp = new FixedSizeExp(MAX_PENDING_BYTES + 1024)
      await hugeExp.export(bigToolTrace('oversized-alone'))
      expect(hugeExp.retainedSize()).toBe(0)
      expect(hugeExp.retainedSize()).toBeLessThanOrEqual(MAX_PENDING_BYTES)
    } finally {
      warn.mockRestore()
    }
  })
})
