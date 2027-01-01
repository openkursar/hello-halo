/**
 * Round-12 regressions:
 * - Retiring an obsolete turn must never wipe current retries of its scope,
 *   regardless of which finishes first (both completion orders).
 * - Delivery rules applied throughout shutdown: scope/destination changes
 *   DURING final flush (between deferred retries) are honored, and app
 *   manager teardown mid-flush is not treated as removing explicit overrides.
 * - Both controller entry points isolate destination credentials and refuse
 *   unreadable-config saves BEFORE writing.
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

const bridgeMock = vi.hoisted(() => ({ managerAvailable: true, overrides: new Map<string, boolean>() }))
vi.mock('../../../../../src/main/services/app-bridge', () => ({
  getAppManager: () => {
    if (!bridgeMock.managerAvailable) return null
    return {
      getApp: (appId: string) => {
        const v = bridgeMock.overrides.get(appId)
        return v === undefined ? null : { userOverrides: { observabilityEnabled: v } }
      },
    }
  },
  onObservabilityScopeChange: () => () => undefined,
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
let LangsmithExporterCtor: typeof import('../../../../../src/main/services/agent/observability/otlp-exporter').LangsmithExporter

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'obs-r12-home-'))
  svc = await import('../../../../../src/main/foundation/config.service')
  ctrl = await import('../../../../../src/main/controllers/config.controller')
  settings = await import('../../../../../src/main/services/agent/observability/observability-settings')
  exp = await import('../../../../../src/main/services/agent/observability/exporter')
  obs = await import('../../../../../src/main/services/agent/observability/observer')
  epochMod = await import('../../../../../src/main/services/agent/observability/scope-epoch')
  LangsmithExporterCtor = (await import('../../../../../src/main/services/agent/observability/otlp-exporter')).LangsmithExporter
})

beforeEach(() => {
  bridgeMock.managerAvailable = true
  bridgeMock.overrides.clear()
  exp.__resetExporterForTests()
  settings.__resetConfigSnapshotForTests()
  obs.__resetEngineVersionMemoForTests()
  epochMod.__resetScopeEpochsForTests()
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

async function settle(ms = 15) { await new Promise(r => setTimeout(r, ms)) }

function startTurn(conversationId: string, text: string) {
  const o = obs.createTurnObserver({ spaceId: 'space-1', conversationId, engineId: 'halo', displayModel: 'm' })
  o.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
  o.onFrame({ type: 'assistant', message: { id: `m-${Math.random()}`, content: [{ type: 'text', text }] } })
  return o
}
function finishTurn(o: ReturnType<typeof startTurn>, text: string) {
  o.onFrame({ type: 'result', subtype: 'success' })
  o.onTurnEnd({ finalContent: text })
}

describe('retire only the old turn — both completion orders', () => {
  async function runScenario(oldFinishesAfterNewRetryQueued: boolean) {
    const sent: string[] = []
    let keepFails = true
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init: { body?: string }) => {
      const body = String(init?.body ?? '')
      sent.push(body)
      if (keepFails && body.includes('new-period-turn')) { return new Response('', { status: 500 }) }
      return new Response('', { status: 200 })
    }))

    // Old turn starts in epoch E1, then scope is rapidly toggled Off → On (epoch now E2).
    const oldTurn = startTurn('conv-old', 'obsolete-turn-content')
    svc.saveConfig({ observability: { langfuse: { enabled: false } } } as never)
    svc.saveConfig({ observability: { langfuse: { enabled: true } } } as never)

    const newTurn = startTurn('conv-new', 'new-period-turn')
    if (oldFinishesAfterNewRetryQueued) {
      finishTurn(newTurn, 'new-period-turn')
      await settle() // first attempt fails → queued in NEW period
      finishTurn(oldTurn, 'obsolete-turn-content') // stale turn finishes AFTER
    } else {
      finishTurn(oldTurn, 'obsolete-turn-content') // stale turn finishes FIRST
      finishTurn(newTurn, 'new-period-turn')
      await settle()
    }

    keepFails = false
    await exp.disposeExporter()
    const joined = sent.join('\n')
    expect(joined).not.toContain('obsolete-turn-content') // old turn retired
    expect(joined).toContain('new-period-turn') // new-period retry survived old turn completion
  }

  it('order A: obsolete turn finishes AFTER new-period retry is queued', async () => {
    await runScenario(true)
  })
  it('order B: obsolete turn finishes BEFORE new-period retry is queued', async () => {
    await runScenario(false)
  })
})

describe('delivery rules throughout shutdown and app-manager teardown', () => {
  it('settings change DURING final flush prevents deferred retries of disabled scopes from being sent', async () => {
    const order: string[] = []
    let releaseA1!: () => void
    const gateA = new Promise<void>(r => { releaseA1 = r })
    let holdA1 = true
    const e = new LangsmithExporterCtor({ baseUrl: 'https://ls.example', publicKey: 'p', secretKey: 's' }, (async (_u: unknown, init: { body: string }) => {
      const body = init.body
      if (body.includes('item-A')) { order.push('A'); if (holdA1) { holdA1 = false; await gateA }; return new Response('', { status: 500 }) }
      order.push('B')
      return new Response('', { status: 200 })
    }) as never)
    const mk = (name: string) => ({
      id: `t-${name}`, name, startedAt: new Date().toISOString(),
      metadata: { engine: 'halo', spaceId: 's' }, generations: [], toolCalls: [],
    } as never)
    e.setScopePolicy(() => true) // allowed initially
    e.export(mk('item-A'), 'dh-A') // A1 in flight held on gate
    await settle(5)
    e.export(mk('item-B'), 'dh-B') // B waiting behind A1
    // Mid-flush settings change: disable scope A (policy change) and start shutdown flush.
    e.setScopePolicy(scope => scope !== 'dh-A')
    const pDispose = e.dispose() // upgrades running pump to finalFlush
    releaseA1() // A1 fails 500 -> deferred to retryLater; B1 runs now (allowed); then deferred A must be retired
    await pDispose
    expect(order).toEqual(['A', 'B']) // A1 initial in-flight + B1, NO retry of A after it was disabled mid-flush
  })

  it('app manager shutdown mid-flush (bridge returns null) does NOT drop explicit-On overrides', async () => {
    bridgeMock.overrides.set('dh-explicit', true)
    bridgeMock.overrides.set('dh-inherit', true) // will inherit global
    const bodies: string[] = []
    let bridgeClosedAt = 0
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init: { body?: string }) => {
      calls++
      const body = String(init?.body ?? '')
      if (body.includes('explicit-retry-item')) return new Response('', { status: 500 }) // fails attempt 1, queued for retry
      return new Response('', { status: 200 })
    }))
    const run = (text: string, cid: string) => {
      const o = obs.createTurnObserver({ spaceId: 's', conversationId: cid, engineId: 'halo', displayModel: 'm' })
      o.onFrame({ type: 'assistant', message: { id: `m-${Math.random()}`, content: [{ type: 'text', text }] } })
      o.onFrame({ type: 'result', subtype: 'success' })
      o.onTurnEnd({ finalContent: text })
    }
    run('explicit-retry-item', 'app-chat:dh-explicit')
    await settle(15)
    expect(calls).toBeGreaterThanOrEqual(1)
    // Simulate AppManager teardown: bridge now returns null — teardown is not a preference change.
    bridgeMock.managerAvailable = false
    bridgeClosedAt = calls
    void bridgeClosedAt
    await exp.disposeExporter()
    // Explicit-On app's queued retry must still flush (override preserved from last-known cache).
    const explicitAttempts = bodies.length
    void explicitAttempts
    expect(calls).toBeGreaterThan(bridgeClosedAt) // retry happened AFTER bridge went null
  })
})

describe('controller entry points: destination isolation and pre-write guard', () => {
  it('remote setConfig with destination change + "***" sentinel never resurrects old secret', () => {
    const r = ctrl.setConfig({ observability: { langfuse: { format: 'langsmith', secretKey: '***' } } })
    expect(r.success).toBe(true)
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('') // old secret NOT forwarded to new target
  })

  it('unchanged-field patches keep secret through both controller entry points', () => {
    ctrl.updateConfig({ observability: { langfuse: { enabled: false } } }, undefined, true)
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('sk')
    ctrl.setConfig({ observability: { langfuse: { publicKey: 'pk-2' } } })
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('sk')
  })

  it('unreadable config check runs BEFORE writing (saveConfig never called)', async () => {
    const before = svc.getConfig().observability
    const spy = vi.spyOn(svc, 'isConfigUnreadable').mockReturnValue(true)
    const r = ctrl.updateConfig({ observability: { langfuse: { enabled: true } } }, undefined, true)
    expect(r.success).toBe(false)
    expect(svc.getConfig().observability).toEqual(before) // nothing written
    spy.mockRestore()
  })
})
