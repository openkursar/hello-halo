/**
 * Round-10 review regressions:
 * - Destination boundary enforced at persistence (same-target vs target/host
 *   changes) through BOTH transports (desktop IPC controller updateConfig
 *   and remote HTTP controller setConfig).
 * - In-flight byte accounting on discard (never double-released, in-flight
 *   accounted until settlement) and switching away A → B → A before the old
 *   request settles.
 * - Final flush at shutdown does not starve unrelated waiting entries behind
 *   a retryable failure.
 * - Delivery retirement during asynchronous enrichment when destination
 *   changes before send.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let homeDir = ''
vi.mock('node:os', async orig => {
  const real = await orig<typeof import('node:os')>()
  return { ...real, homedir: () => homeDir }
})
vi.mock('os', async orig => {
  const real = await orig<typeof import('os')>()
  return { ...real, homedir: () => homeDir }
})

const overridesByApp = vi.hoisted(() => ({ current: new Map<string, boolean>() }))
vi.mock('../../../../../src/main/services/app-bridge', () => ({
  getAppManager: () => ({
    getApp: (appId: string) => {
      const v = overridesByApp.current.get(appId)
      return v === undefined ? null : { userOverrides: { observabilityEnabled: v } }
    },
  }),
}))
const availabilityGate = vi.hoisted(() => ({ gate: null as Promise<void> | null }))
vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({
  getEngineAvailability: async () => {
    if (availabilityGate.gate) await availabilityGate.gate
    return [{ engineId: 'halo', available: true, version: '3.3.0', fingerprint: '' }]
  },
}))

type ConfigSvc = typeof import('../../../../../src/main/foundation/config.service')
let svc: ConfigSvc
let ctrl: typeof import('../../../../../src/main/controllers/config.controller')
let exp: typeof import('../../../../../src/main/services/agent/observability/exporter')
let obs: typeof import('../../../../../src/main/services/agent/observability/observer')
let settings: typeof import('../../../../../src/main/services/agent/observability/observability-settings')
let LangsmithExporterCtor: typeof import('../../../../../src/main/services/agent/observability/otlp-exporter').LangsmithExporter

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'obs-r10-home-'))
  svc = await import('../../../../../src/main/foundation/config.service')
  ctrl = await import('../../../../../src/main/controllers/config.controller')
  exp = await import('../../../../../src/main/services/agent/observability/exporter')
  settings = await import('../../../../../src/main/services/agent/observability/observability-settings')
  obs = await import('../../../../../src/main/services/agent/observability/observer')
  LangsmithExporterCtor = (await import('../../../../../src/main/services/agent/observability/otlp-exporter')).LangsmithExporter
})

beforeEach(() => {
  availabilityGate.gate = null
  overridesByApp.current.clear()
  exp.__resetExporterForTests()
  settings.__resetConfigSnapshotForTests()
  obs.__resetEngineVersionMemoForTests()
  svc.saveConfig({
    observability: { langfuse: { enabled: false, baseUrl: 'https://lf-a.example', publicKey: 'pk-orig', secretKey: 'sk-orig' } },
  } as never)
  settings.__resetConfigSnapshotForTests()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('persistence destination boundary via both transports', () => {
  it('desktop IPC updateConfig: same-target toggle keeps secret; target change without secret clears it', () => {
    // Same-target switch toggle (draft-only format not committed when switch-only).
    const r1 = ctrl.updateConfig({ observability: { langfuse: { enabled: true } } }, undefined, true)
    expect(r1.success).toBe(true)
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('sk-orig')
    expect(svc.getConfig().observability?.langfuse?.baseUrl).toBe('https://lf-a.example')

    // Format change with partial patch (no secretKey) -> stored secret cleared.
    const r2 = ctrl.updateConfig({ observability: { langfuse: { format: 'langsmith' } } }, undefined, true)
    expect(r2.success).toBe(true)
    expect(svc.getConfig().observability?.langfuse?.format).toBe('langsmith')
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('')

    // Explicitly re-entered secret on new destination is persisted.
    const r3 = ctrl.updateConfig({ observability: { langfuse: { secretKey: 'lsv2_new' } } }, undefined, true)
    expect(r3.success).toBe(true)
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('lsv2_new')
  })

  it('remote HTTP setConfig: host change partial patch clears secret, sentinel round-trip preserves, response masked', () => {
    const r1 = ctrl.setConfig({ observability: { langfuse: { baseUrl: 'https://lf-c.example' } } })
    expect(r1.success).toBe(true)
    // Remote response masks secret; stored value was cleared (destination changed) -> empty masked stays ''.
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('')

    // Explicit secret set on new host; subsequent remote patch with '***' sentinel keeps it on same target.
    ctrl.setConfig({ observability: { langfuse: { secretKey: 'lsv2_keep' } } })
    const r3 = ctrl.setConfig({ observability: { langfuse: { secretKey: '***', publicKey: 'proj-2' } } })
    expect(r3.success).toBe(true)
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('lsv2_keep')
    expect(svc.getConfig().observability?.langfuse?.publicKey).toBe('proj-2')
    // Remote response never leaks plaintext secret.
    const data = r3.data as Record<string, unknown>
    const lf = (data.observability as Record<string, unknown>).langfuse as Record<string, unknown>
    expect(lf.secretKey).toBe('***')
    // Invalid format rejected at persistence boundary.
    const bad = ctrl.setConfig({ observability: { langfuse: { format: 'bogus-format' } } })
    expect(bad.success).toBe(false)
  })

  it('global switch-only disable does not alter destination of an explicit On digital human', () => {
    overridesByApp.current.set('dh-keep', true)
    svc.saveConfig({ observability: { langfuse: { enabled: true } } } as never)
    // Switch-only patch as emitted by handleToggle(false).
    ctrl.updateConfig({ observability: { langfuse: { enabled: false } } }, undefined, true)
    const keep = settings.resolveObservability('dh-keep')
    expect(keep.enabled).toBe(true) // independently enabled app unaffected
    expect(keep.config?.baseUrl).toBe('https://lf-a.example') // saved destination intact
    expect(keep.config?.secretKey).toBe('sk-orig')
    expect(settings.resolveObservability().enabled).toBe(false) // global off
  })
})

describe('queue byte release and switching destinations away and back', () => {
  function traceSized(id: string, chars: number) {
    return {
      id, name: id, startedAt: '2026-12-10T10:00:00.000Z',
      metadata: { engine: 'halo', spaceId: 's' },
      generations: [], toolCalls: [{
        id: `${id}-t`, traceId: id, name: 'Bash', startedAt: '2026-12-10T10:00:01.000Z',
        output: 'x'.repeat(chars),
      }],
    } as never
  }

  it('discard during pending send keeps in-flight bytes until settle and never double-releases', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const bodies: string[] = []
    const exporter = new LangsmithExporterCtor({ baseUrl: 'https://ls.example', publicKey: 'p', secretKey: 's' }, (async (_u: unknown, init: { body: string }) => {
      await gate
      bodies.push(init.body)
      return new Response('', { status: 200 })
    }) as never)

    const t = traceSized('head', 40_000)
    const { buildOtlpPayload } = await import('../../../../../src/main/services/agent/observability/otlp-payload')
    const headBytes = Buffer.byteLength(JSON.stringify(t), 'utf8') +
      Buffer.byteLength(JSON.stringify(buildOtlpPayload(t, 'generic')), 'utf8')
    const p = exporter.export(t, 'global')
    await new Promise(r => setTimeout(r, 5))
    expect(exporter.retainedSize()).toBe(headBytes) // in-flight accounted

    exporter.discard()
    expect(exporter.retainedSize()).toBe(headBytes) // still counted until send settles!
    exporter.discard() // idempotent — never double-releases
    expect(exporter.retainedSize()).toBe(headBytes)

    release()
    await p
    await exporter.dispose()
    expect(exporter.retainedSize()).toBe(0) // released exactly once, never negative
    expect(bodies).toHaveLength(1) // cancelled in-flight not retried
  })

  it('switching A → B → A before old request settles: old A exporter retired, new A exporter serves new turns', async () => {
    let releaseOldA!: () => void
    const oldGate = new Promise<void>(r => { releaseOldA = r })
    let holdOld = true
    const bodies: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init: { body: string }) => {
      const body = init.body
      bodies.push(body)
      if (body.includes('old-a-body') && holdOld) { holdOld = false; await oldGate }
      return new Response('', { status: 200 })
    }))
    const traceWithMarker = (id: string, marker: string) => ({
      id, name: id, input: marker, startedAt: '2026-12-10T10:00:00.000Z',
      metadata: { engine: 'halo', spaceId: 's' }, generations: [], toolCalls: [],
    } as never)

    svc.saveConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example', publicKey: 'pk', secretKey: 'sk-a' } } } as never)
    const exA1 = exp.getExporter(settings.resolveObservability())!
    const pOld = exA1.export(traceWithMarker('old-a', 'old-a-body'), 'global')
    await new Promise(r => setTimeout(r, 5))
    expect(exA1.retainedSize()).toBeGreaterThan(0) // old in-flight accounted

    // Switch A → B → A back before old request settles (explicit new secrets per destination boundary).
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-b.example', secretKey: 'sk-b' } } } as never)
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-a.example', secretKey: 'sk-a2' } } } as never)
    const exA2 = exp.getExporter(settings.resolveObservability())!
    expect(exA2).not.toBe(exA1)
    exA2.export(traceWithMarker('new-a', 'new-a-body'), 'global')

    releaseOldA()
    await pOld
    await new Promise(r => setTimeout(r, 10))
    expect(exA1.retainedSize()).toBe(0) // released once on settle, never negative
    expect(bodies.filter(b => b.includes('old-a-body'))).toHaveLength(1) // old request never retried
    expect(bodies.filter(b => b.includes('new-a-body'))).toHaveLength(1) // new turn served on new A
  })


  it('final flush at shutdown gives unrelated waiting entries a first attempt despite a retryable failure', async () => {
    let holdA1 = true
    let releaseA1!: () => void
    const firstA = new Promise<void>(r => { releaseA1 = r })
    const starts: string[] = []
    const aCount = { n: 0 }
    const q = new LangsmithExporterCtor({ baseUrl: 'https://ls.example', publicKey: 'p', secretKey: 's' }, (async (_u: unknown, init: { body: string }) => {
      const body = init.body
      if (body.includes('t-A')) {
        starts.push('A')
        const n = ++aCount.n
        if (holdA1) { holdA1 = false; await firstA }
        return new Response('', { status: n === 1 ? 500 : 200 })
      }
      if (body.includes('t-B')) { starts.push('B'); return new Response('', { status: 200 }) }
      starts.push('C')
      return new Response('', { status: 200 })
    }) as never)
    const mk = (id: string) => ({
      id, name: id, startedAt: '2026-12-10T10:00:00.000Z',
      metadata: { engine: 'halo', spaceId: 's' }, generations: [], toolCalls: [],
    } as never)
    const pA = q.export(mk('t-A'), 'global') // A1 in flight on gate
    await new Promise(r => setTimeout(r, 5))
    const pB = q.export(mk('t-B'), 'global')
    const pC = q.export(mk('t-C'), 'global')
    const pDispose = q.dispose() // upgrades the in-flight normal pump to finalFlush
    releaseA1() // A1 returns 500
    await Promise.all([pA, pB, pC, pDispose])
    expect(starts).toEqual(['A', 'B', 'C', 'A']) // B and C first attempts before A's retry
  })


})

describe('delivery boundary during asynchronous enrichment', () => {
  it('a turn whose destination changes during engine-version enrichment is retired, not sent to the new destination', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      urls.push(String(url))
      return new Response('', { status: 200 })
    }))
    // Bind turn 1 on destination A with a COLD engine-version memo (delays probe).
    svc.saveConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example' } } } as never)
    const probeGate = (() => { let r!: () => void; const p = new Promise<void>(res => { r = res }); return { p, r } })()
    availabilityGate.gate = probeGate.p

    const o1 = obs.createTurnObserver({ spaceId: 'space-1', conversationId: 'conv-1', engineId: 'halo', displayModel: 'm' })
    o1.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    o1.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'turn one on A' }] } })
    o1.onTurnEnd({ finalContent: 'turn one on A' }) // async enrichment pending on probeGate

    // Switch destination to B while enrichment is still waiting.
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-b.example', secretKey: 'sk-b' } } } as never)
    availabilityGate.gate = null
    probeGate.r() // release enrichment — turn 1 must now be retired (destination changed)
    await new Promise(r => setTimeout(r, 15))

    // A NEW turn after the switch goes to B.
    const o2 = obs.createTurnObserver({ spaceId: 'space-1', conversationId: 'conv-1', engineId: 'halo', displayModel: 'm' })
    o2.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    o2.onFrame({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'turn two on B' }] } })
    o2.onTurnEnd({ finalContent: 'turn two on B' })
    await new Promise(r => setTimeout(r, 15))

    expect(urls.every(u => u.includes('lf-b.example'))).toBe(true)
    expect(urls).toHaveLength(1) // only turn 2 exported, turn 1 retired
  })
})

describe('two-turn Codex-shaped stream input contract', () => {
  it('omits prompt input without backfilling chat echoes across two turns when userMessage echoes are dropped', () => {
    // Codex normalizer drops userMessage items; session-consumer passes messageContent = undefined.
    const framesTurn = (msgId: string, answer: string, toolId: string, input: number, outputTokens: number) => [
      { type: 'system', subtype: 'init', session_id: 'codex-s1', model: 'gpt-x' },
      { type: 'stream_event', event: { type: 'message_start', message: { id: msgId, model: 'gpt-x' } } },
      { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } } },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { id: msgId, model: 'gpt-x', content: [{ type: 'tool_use', id: toolId, name: 'shell', input: { cmd: 'ls' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'file.txt' }] } },
      { type: 'stream_event', event: { type: 'message_delta', usage: { input_tokens: input, output_tokens: outputTokens } } },
      { type: 'stream_event', event: { type: 'message_stop' } },
      { type: 'result', subtype: 'success', session_id: 'codex-s1' },
    ]

    const exported: import('../../../../../src/main/services/agent/observability/model').NormalizedTrace[] = []
    const pushExporter = {
      kind: 'langfuse' as const,
      export: vi.fn(async (trace: import('../../../../../src/main/services/agent/observability/model').NormalizedTrace) => { exported.push(trace) }),
      dispose: vi.fn(async () => undefined),
      discard: vi.fn(),
      discardScope: vi.fn(),
      pendingScopes: () => [],
      setScopePolicy: () => undefined,
    }
    vi.spyOn(settings, 'resolveObservability').mockReturnValue({ enabled: true, format: 'langfuse', config: { baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: 'sk' } })
    // Use the real exporter pipeline with fake fetch to avoid mocking module exports.
    void pushExporter
    const bodies: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init: { body?: string }) => {
      bodies.push(String(init?.body ?? ''))
      return new Response('', { status: 200 })
    }))
    svc.saveConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example' } } } as never)

    for (const [idx, q] of [[1, 'FIRST_PROMPT'], [2, 'SECOND_PROMPT']] as const) {
      const o = obs.createTurnObserver({ spaceId: 'space-1', conversationId: 'codex-conv', engineId: 'codex', displayModel: 'gpt-x' })
      for (const f of framesTurn(`m-cx-${idx}`, `Reply to ${q}`, `tu-${idx}`, 100 + idx, 10)) o.onFrame(f)
      o.onTurnEnd({ finalContent: `Reply to ${q}` })
    }
    return new Promise<void>(resolve => setTimeout(resolve, 20)).then(() => {
      expect(bodies).toHaveLength(2)
      const trace2 = JSON.parse(bodies[1])
      const spans = trace2.resourceSpans[0].scopeSpans[0].spans
      const rootAttrs = Object.fromEntries(spans[0].attributes.map((a: { key: string; value: { stringValue?: string } }) => [a.key, a.value.stringValue]))
      // input is absent because Codex drops prompt echoes — never backfilled from turn 1.
      expect('input' in rootAttrs || spans[0].attributes.some((a: { key: string }) => a.key === 'input')).toBe(false)
      expect(bodies[1]).not.toContain('FIRST_PROMPT')
      expect(bodies[1]).not.toContain('Reply to FIRST_PROMPT')
      expect(bodies[1]).toContain('Reply to SECOND_PROMPT')
    })
  })
})
