/**
 * Round-11 regressions:
 * - Reporting periods interrupted by settings transitions during a turn or
 *   between retries are retired (including rapid Off→On returning to the
 *   same values), while independently enabled scopes continue and the
 *   underlying conversation stream is untouched.
 * - Persistence rules via both transports: literal '***' never persisted on
 *   direct saveConfig; trailing-slash baseUrl normalization not treated as a
 *   host change; stale form omitting secretKey keeps current server secret.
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

const bridgeMock = vi.hoisted(() => ({ overrides: new Map<string, boolean>() }))
vi.mock('../../../../../src/main/services/app-bridge', () => ({
  getAppManager: () => ({
    getApp: (appId: string) => {
      const v = bridgeMock.overrides.get(appId)
      return v === undefined ? null : { userOverrides: { observabilityEnabled: v } }
    },
  }),
  // Real Emitter-compatible subscription via a tiny listener set so scope-change
  // events in tests follow the same synchronous contract.
  onObservabilityScopeChange: (() => {
    const listeners = new Set<(appId: string) => void>()
    ;(globalThis as Record<string, unknown>).__r11ScopeListeners = listeners
    return (handler: (appId: string) => void) => { listeners.add(handler); return () => { listeners.delete(handler) } }
  })(),
}))
vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({
  getEngineAvailability: async () => [{ engineId: 'halo', available: true, version: '3.3.0', fingerprint: '' }],
}))

type ConfigSvc = typeof import('../../../../../src/main/foundation/config.service')
let svc: ConfigSvc
let ctrl: typeof import('../../../../../src/main/controllers/config.controller')
let settings: typeof import('../../../../../src/main/services/agent/observability/observability-settings')
let exp: typeof import('../../../../../src/main/services/agent/observability/exporter')
let obs: typeof import('../../../../../src/main/services/agent/observability/observer')
let epochMod: typeof import('../../../../../src/main/services/agent/observability/scope-epoch')

const bodies: string[] = []

function emitScopeChange(appId: string): void {
  const set = (globalThis as Record<string, unknown>).__r11ScopeListeners as Set<(id: string) => void>
  for (const fn of set) fn(appId)
}

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'obs-r11-home-'))
  svc = await import('../../../../../src/main/foundation/config.service')
  ctrl = await import('../../../../../src/main/controllers/config.controller')
  settings = await import('../../../../../src/main/services/agent/observability/observability-settings')
  exp = await import('../../../../../src/main/services/agent/observability/exporter')
  obs = await import('../../../../../src/main/services/agent/observability/observer')
  epochMod = await import('../../../../../src/main/services/agent/observability/scope-epoch')
})

beforeEach(() => {
  bodies.length = 0
  bridgeMock.overrides.clear()
  exp.__resetExporterForTests()
  settings.__resetConfigSnapshotForTests()
  obs.__resetEngineVersionMemoForTests()
  epochMod.__resetScopeEpochsForTests()
  vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init: { body?: string }) => {
    bodies.push(String(init?.body ?? ''))
    return new Response('', { status: 200 })
  }))
  svc.saveConfig({
    observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example', publicKey: 'pk', secretKey: 'sk' } },
  } as never)
  settings.__resetConfigSnapshotForTests()
  epochMod.__resetScopeEpochsForTests()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function partialTurnStart(conversationId: string) {
  const o = obs.createTurnObserver({ spaceId: 'space-1', conversationId, engineId: 'halo', displayModel: 'm' })
  o.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
  o.onFrame({ type: 'assistant', message: { id: `m-${Math.random()}`, content: [{ type: 'text', text: 'partial work' }] } })
  return o
}
function partialTurnFinish(o: ReturnType<typeof partialTurnStart>, text: string) {
  o.onFrame({ type: 'result', subtype: 'success' })
  o.onTurnEnd({ finalContent: text })
}
async function settle() { await new Promise(r => setTimeout(r, 15)) }

describe('honor changes throughout a turn and across retries (scope epochs)', () => {
  it('rapid Off → On during a turn retires the turn from the interrupted period', async () => {
    const o = partialTurnStart('conv-1')
    // Rapid transitions during the turn — ends back on identical settings.
    svc.saveConfig({ observability: { langfuse: { enabled: false } } } as never)
    svc.saveConfig({ observability: { langfuse: { enabled: true } } } as never)
    partialTurnFinish(o, 'finished after off-on')
    await settle()
    expect(bodies.join('\n')).not.toContain('finished after off-on') // retired reporting period
    expect(settings.resolveObservability().enabled).toBe(true) // settings still On afterwards
  })

  it('destination A → B → A during a turn also retires the interrupted turn', async () => {
    const o = partialTurnStart('conv-2')
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-b.example', secretKey: 'sk-b' } } } as never)
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-a.example', secretKey: 'sk' } } } as never)
    partialTurnFinish(o, 'turn across A-B-A')
    await settle()
    expect(bodies.join('\n')).not.toContain('turn across A-B-A')
  })

  it('independently enabled scope is NOT retired by global rapid toggles and stream is never interrupted', async () => {
    bridgeMock.overrides.set('dh-keep', true) // explicit On independent of global
    const o = partialTurnStart('app-chat:dh-keep')
    svc.saveConfig({ observability: { langfuse: { enabled: false } } } as never)
    svc.saveConfig({ observability: { langfuse: { enabled: true } } } as never)
    // Underlying conversation frames still flow normally (observer never touches stream):
    partialTurnFinish(o, 'independent scope continues')
    await settle()
    expect(bodies.join('\n')).toContain('independent scope continues')
  })

  it('queued retry from an interrupted period is retired at retry time via epoch source', async () => {
    const { LangsmithExporter } = await import('../../../../../src/main/services/agent/observability/otlp-exporter')
    const sent: string[] = []
    const e = new LangsmithExporter({ baseUrl: 'https://ls.example', publicKey: 'p', secretKey: 's' }, (async (_u: unknown, init: { body: string }) => {
      sent.push(init.body)
      return new Response('', { status: 500 })
    }) as never)
    const epochBox = { epoch: 1 }
    e.setEpochSource(() => epochBox.epoch, undefined, () => epochBox.epoch)
    e.setScopePolicy(() => true) // scope re-enabled — only epoch change marks entries stale
    const mk = (name: string) => ({
      id: `id-${name}`, name, startedAt: new Date().toISOString(),
      metadata: { engine: 'halo', spaceId: 's' }, generations: [], toolCalls: [],
    } as never)
    await e.export(mk('stale-one'), 'dh-1')  // epoch 1 attempt 1 fails
    await e.export(mk('stale-two'), 'dh-1')  // epoch 1 head attempt 2 fails; stale-two waiting unattempted
    expect(sent.length).toBe(2)
    // Rapid Off→On equivalent: scope epoch advances while both entries still queued.
    epochBox.epoch = 2
    await e.dispose() // final flush at shutdown must NOT send any stale-epoch retry
    expect(sent.length).toBe(2) // no additional sends after epoch advanced
  })
})

describe('persistence contract end-to-end through both save paths (stale forms, sentinels, normalization)', () => {
  it('trailing slash difference on baseUrl is NOT a destination change — stored secret kept', () => {
    ctrl.updateConfig({ observability: { langfuse: { baseUrl: 'https://lf-a.example/' } } }, undefined, true)
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('sk')
  })

  it('direct saveConfig never persists a literal "***" sentinel as a secret', () => {
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-b.example', secretKey: '***' } } } as never)
    const stored = svc.getConfig().observability?.langfuse
    expect(stored?.secretKey).not.toBe('***')
    expect(stored?.secretKey).toBe('') // host changed and sentinel was not a real secret → cleared
  })

  it('stale form omitting secretKey keeps the CURRENT server secret through both transports', () => {
    // Simulate server secret changed to sk-new after a form loaded sk-old.
    svc.saveConfig({ observability: { langfuse: { secretKey: 'sk-new' } } } as never)
    // Stale desktop form patch without secretKey (omitted because user didn't type a secret):
    ctrl.updateConfig({ observability: { langfuse: { publicKey: 'pk-updated' } } }, undefined, true)
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('sk-new') // NOT overwritten by stale sk-old
    // Stale remote form with '***' sentinel via remote HTTP controller path:
    ctrl.setConfig({ observability: { langfuse: { secretKey: '***', publicKey: 'pk-updated-2' } } })
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('sk-new')
  })
})

describe('analytics grouping unchanged by observability (team turns)', () => {
  it('deriveAnalyticsSource keeps pre-existing grouping for team keys regardless of export on/off, while export uses team scope', async () => {
    const { deriveAnalyticsSource, createTurnObserver } = await import('../../../../../src/main/services/agent/observability/observer')
    const { buildTeamSessionKey } = await import('../../../../../src/shared/apps/im-keys')
    const teamKey = buildTeamSessionKey('dh-9', 'team-1', 'epoch-2')
    const expectedLegacy = { source: 'app-chat' as const, appId: 'dh-9:team:team-1:epoch-2', channel: 'native' }
    expect(deriveAnalyticsSource(teamKey)).toEqual(expectedLegacy) // export settings irrelevant to this pure fn

    // Export ON: trace gets team scope attribution while analytics fn still returns legacy grouping.
    settings.__resetConfigSnapshotForTests()
    svc.saveConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example' } } } as never)
    const o = createTurnObserver({ spaceId: 's', conversationId: teamKey, engineId: 'halo', displayModel: 'm' })
    o.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    o.onFrame({ type: 'assistant', message: { id: 'm-t', content: [{ type: 'text', text: 'team reply' }] } })
    o.onTurnEnd({ finalContent: 'team reply' })
    await settle()
    expect(deriveAnalyticsSource(teamKey)).toEqual(expectedLegacy) // unchanged even after exporting
    expect(bodies.join('\n')).toContain('dh-9')
  })
})
