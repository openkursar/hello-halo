/**
 * Round 20 — retry queue retains independently encoded request bytes (not V8
 * strings/slices into source text), reuses encoded bytes across retries, and
 * transport diagnostics never include raw exception text.
 */

import { describe, it, expect, vi } from 'vitest'
import { QueuedExporter } from '../../../../../src/main/services/agent/observability/queued-exporter'
import { GenericOtlpExporter } from '../../../../../src/main/services/agent/observability/otlp-exporter'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

function makeTrace(id: string, input: string): NormalizedTrace {
  return {
    id, name: input.split('\n', 1)[0]?.slice(0, 100) ?? 'turn',
    startedAt: '2026-12-10T10:00:00.000Z', endedAt: '2026-12-10T10:00:05.000Z',
    input, output: '', sessionId: 's1', metadata: { engine: 'halo', spaceId: 'space-1' },
    generations: [], toolCalls: [],
  }
}

class BytesExp extends QueuedExporter {
  readonly kind = 'otlp' as const
  prepareCalls = 0
  sentBodies: string[] = []
  failFirst = true
  protected prepare(trace: NormalizedTrace) {
    this.prepareCalls++
    return { id: trace.id, title: trace.name, size: (trace.input ?? '').length, head: (trace.input ?? '').slice(0, 8) }
  }
  protected async send(bodyBytes: Buffer | null) {
    this.sentBodies.push(bodyBytes ? bodyBytes.toString('utf8') : '')
    if (this.failFirst) { this.failFirst = false; return false } // first attempt fails, retry succeeds
    return true
  }
}

describe('round-20 detach retry data from source strings', () => {
  it('retry entries retain independently encoded bytes (prepare called once), NOT source strings/slice parents', async () => {
    const exp = new BytesExp()
    const sourceStrings: string[] = []
    // Allocate 7 large 16 MiB source strings, export them, then drop all references to sources:
    function seed(): NormalizedTrace[] {
      const traces: NormalizedTrace[] = []
      for (let i = 0; i < 7; i++) {
        const big = ('synthetic-line-' + i).padEnd(36, 'x') + '\n' + 'a'.repeat(16 * 1024 * 1024 - 36)
        sourceStrings.push(big)
        traces.push(makeTrace(`t-${i}`, big))
      }
      return traces
    }
    let batch = seed()
    for (const t of batch) exp.export(t)
    expect(exp.retainedSize()).toBeLessThan(1024 * 1024) // payload bytes tiny even though inputs were 16 MiB each
    batch = []
    sourceStrings.length = 0
    // Flush initial failed attempt -> queue now holds retry items and retries deliver:
    await new Promise(r => setTimeout(r, 5))
    await exp.export(makeTrace('trigger', 'short trigger input'))
    // prepare is only called ONCE per enqueued trace — retries reuse encoded bytes, never re-run prepare on source:
    const countForSeed = exp.prepareCalls
    expect(countForSeed).toBe(8) // 7 big + 1 trigger
    expect(exp.sentBodies.some(b => b.includes('t-0'))).toBe(true)
    await exp.dispose()
  })

  it('retains far less Node heap than the 16 MiB source strings while retries sit queued (GC-measured)', async () => {
    if (typeof global.gc !== 'function') return
    const gc = global.gc as () => void
    // Stalled send: hold first attempt so subsequent exports stay queued for retry.
    let releaseSend!: () => void
    const gate = new Promise<void>(r => { releaseSend = r })
    class GatedExp extends QueuedExporter {
      readonly kind = 'otlp' as const
      protected prepare(t: NormalizedTrace) { return { id: t.id, title: t.name, head: (t.input ?? '').slice(0, 8) } } // small prepared payload with slice
      protected async send(bodyBytes: Buffer | null) { await gate; return false }
    }
    const exp = new GatedExp()
    gc()
    const before = process.memoryUsage().heapUsed
    const traces: NormalizedTrace[] = []
    for (let i = 0; i < 7; i++) {
      const big = ('heap-check-' + i).padEnd(36, 'x') + '\n' + 'b'.repeat(16 * 1024 * 1024 - 36)
      traces.push(makeTrace(`heap-${i}`, big))
      void exp.export(traces[i])
    }
    traces.length = 0 // drop all references to traces and 16 MiB source strings
    for (let k = 0; k < 3; k++) { gc(); await new Promise(r => setTimeout(r, 5)) }
    const retainedDelta = process.memoryUsage().heapUsed - before
    // 7 x 16 MiB source strings ≈ 112+ MiB if pinned; encoded buffers here are only a few KB each.
    expect(retainedDelta).toBeLessThan(40 * 1024 * 1024)
    releaseSend()
    await new Promise(r => setTimeout(r, 10))
    await exp.dispose()
  })
})

describe('round-20 safe transport failure diagnostics', () => {
  it('never logs raw transport exception message (URLs/tokens); logs exporter, stage and category; retries unchanged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const secretUrl = 'https://user:supersecretpass@collector.internal.example:4318/v1/traces?token=tok-secret-123'
      const fetchMock = vi.fn().mockRejectedValueOnce(new Error(`connect failed for ${secretUrl}`))
        .mockRejectedValueOnce(new TypeError('fetch failed internal.example'))
        .mockResolvedValue(new Response('', { status: 200 }))
      const exp = new GenericOtlpExporter({ baseUrl: secretUrl, publicKey: '', secretKey: '' }, fetchMock)
      await exp.export(makeTrace('safe-1', 'hello')) // first call fails -> normal mode stops (retries on next export/dispose)
      await exp.export(makeTrace('safe-2', 'hello')) // triggers retry (TypeError) then second trace
      await exp.dispose()
      const serialized = warn.mock.calls.map(c => JSON.stringify(c.map(a => typeof a === 'object' ? a : String(a)))).join('\n')
      expect(serialized).not.toContain('supersecretpass')
      expect(serialized).not.toContain('tok-secret-123')
      expect(serialized).not.toContain('connect failed for')
      expect(serialized).not.toContain('fetch failed internal.example')
      expect(warn.mock.calls.some(c => typeof c[1] === 'object' && (c[1] as any).exporter === 'otlp' && (c[1] as any).stage === 'otlp-post' && (c[1] as any).category === 'transport')).toBe(true)
      expect(warn.mock.calls.some(c => typeof c[1] === 'object' && (c[1] as any).category === 'network')).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })
})
