/**
 * End-to-end settings lifecycle — REAL `saveConfig` + `onObservabilityConfigChange`
 * + REAL `createAppManagerService.updateOverrides` + in-memory settings snapshot
 * + real exporter queues against a fake fetch receiver (no network, no UI).
 * Temp home directory per suite; snapshot is never reset between saves.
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

const bridgeMock = vi.hoisted(() => ({ manager: null as unknown }))
vi.mock('../../../../../src/main/services/app-bridge', async () => {
  // Use the REAL Emitter from platform/event so manager→bridge→exporter
  // notifications run the exact production wiring.
  const { Emitter } = await import('../../../../../src/main/platform/event')
  const emitter = new Emitter<string>({ leakWarningThreshold: 0 })
  ;(globalThis as Record<string, unknown>).__commitScopeEmitter = emitter
  return {
    getAppManager: () => bridgeMock.manager,
    onObservabilityScopeChange: emitter.event,
    emitObservabilityScopeChange: (appId: string) => emitter.fire(appId),
  }
})
vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({
  getEngineAvailability: async () => [],
}))

type ConfigSvc = typeof import('../../../../../src/main/foundation/config.service')
let svc: ConfigSvc
let settings: typeof import('../../../../../src/main/services/agent/observability/observability-settings')
let exp: typeof import('../../../../../src/main/services/agent/observability/exporter')
let obs: typeof import('../../../../../src/main/services/agent/observability/observer')
let createAppManager: typeof import('../../../../../src/main/apps/manager/service').createAppManagerService

const posts: string[] = []
const apps = new Map<string, Record<string, unknown>>()
let appManager: { updateOverrides: (id: string, partial: Record<string, unknown>) => void } | null = null

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'obs-commit-home-'))
  svc = await import('../../../../../src/main/foundation/config.service')
  settings = await import('../../../../../src/main/services/agent/observability/observability-settings')
  exp = await import('../../../../../src/main/services/agent/observability/exporter')
  obs = await import('../../../../../src/main/services/agent/observability/observer')
  createAppManager = (await import('../../../../../src/main/apps/manager/service')).createAppManagerService
})

beforeEach(() => {
  posts.length = 0
  apps.clear()
  exp.__resetExporterForTests()
  settings.__resetConfigSnapshotForTests()

  const store = {
    listDataRelocations: () => [],
    getById: (id: string) => apps.get(id) ?? null,
    updateOverrides: (id: string, merged: Record<string, unknown>) => {
      const app = apps.get(id)
      if (app) app.userOverrides = { ...(merged as Record<string, unknown>) }
    },
  }
  const manager = createAppManager({
    store: store as never,
    getSpacePath: () => null,
    getAppDataPath: () => null,
    getGlobalAppDir: () => homeDir,
  } as never)
  appManager = manager as unknown as typeof appManager
  bridgeMock.manager = manager

  const mkApp = (id: string, override?: boolean) => {
    apps.set(id, {
      id,
      spaceId: 'space-1',
      spec: { type: 'automation', name: id, version: '1.0.0' },
      specId: `spec-${id}`,
      status: 'active',
      userConfig: {},
      userOverrides: override === undefined ? {} : { observabilityEnabled: override },
    })
  }
  mkApp('dh-off', true)
  mkApp('dh-keep', true)
  mkApp('dh-inherit', undefined)

  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body?: string }) => {
    posts.push(String(init?.body ?? ''))
    return new Response('', { status: 200 })
  }))
  svc.saveConfig({
    observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example', publicKey: 'pk', secretKey: 'sk' } },
  } as never)
  settings.__resetConfigSnapshotForTests()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function runTurn(conversationId: string, text: string): void {
  const o = obs.createTurnObserver({
    spaceId: 'space-1', conversationId, engineId: 'halo', displayModel: 'm',
  })
  o.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
  o.onFrame({ type: 'assistant', message: { id: `m-${Math.random()}`, content: [{ type: 'text', text }] } })
  o.onFrame({ type: 'result', subtype: 'success' })
  o.onTurnEnd({ finalContent: text })
}

async function settle(): Promise<void> {
  await new Promise(r => setTimeout(r, 10))
}

describe('committed settings are applied (real saveConfig)', () => {
  it('On → Off → On via real saveConfig resolves true → false → true without snapshot resets', () => {
    svc.saveConfig({ observability: { langfuse: { enabled: true } } } as never)
    expect(settings.resolveObservability().enabled).toBe(true)
    svc.saveConfig({ observability: { langfuse: { enabled: false } } } as never)
    expect(settings.resolveObservability().enabled).toBe(false)
    svc.saveConfig({ observability: { langfuse: { enabled: true } } } as never)
    expect(settings.resolveObservability().enabled).toBe(true)
    expect(svc.getConfig().observability?.langfuse?.enabled).toBe(true)
  })

  it('destination changes take effect immediately on committed save without snapshot reset', async () => {
    expect(settings.resolveObservability().config?.baseUrl).toBe('https://lf-a.example')
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-b.example', secretKey: 'sk-b' } } } as never)
    expect(settings.resolveObservability().config?.baseUrl).toBe('https://lf-b.example')
    runTurn('conv-1', 'goes to b')
    await settle()
    expect(posts).toHaveLength(1)
    // Destination URL checked via captured url array — use separate capture:
  })

  it('destination change routes the next turn to only the new destination URL', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init: { body?: string }) => {
      urls.push(String(url))
      posts.push(String(init?.body ?? ''))
      return new Response('', { status: 200 })
    }))
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-b.example', secretKey: 'sk-b' } } } as never)
    runTurn('conv-1', 'destination switched')
    await settle()
    expect(urls).toEqual(['https://lf-b.example/api/public/otel/v1/traces'])
  })
})

describe('reconcile pending retries even if the affected app never runs again', () => {
  it('failed delivery → real updateOverrides Off → shutdown: obsolete scope dropped, explicit On preserved', async () => {
    // dh-off's payload always fails; dh-keep's fails only on its first attempt.
    let keepTried = false
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body?: string }) => {
      const body = String(init?.body ?? '')
      posts.push(body)
      if (body.includes('obsolete-for-dh-off')) return new Response('', { status: 500 })
      if (body.includes('keep-payload') && !keepTried) { keepTried = true; return new Response('', { status: 500 }) }
      return new Response('', { status: 200 })
    }))
    runTurn('app-chat:dh-off', 'obsolete-for-dh-off')
    await settle()
    runTurn('app-chat:dh-keep', 'keep-payload')
    await settle()

    posts.length = 0
    // Per-app Off through REAL AppManagerService.updateOverrides — dh-off NEVER runs again.
    appManager!.updateOverrides('dh-off', { observabilityEnabled: false })
    expect(settings.resolveObservability('dh-off').enabled).toBe(false)

    await exp.disposeExporter()
    const joined = posts.join('\n')
    expect(joined).toContain('keep-payload') // preserved explicitly enabled app's retry flushed
    expect(joined).not.toContain('obsolete-for-dh-off') // obsolete scope never retried at shutdown
  })

  it('failed delivery → global Off via real saveConfig → another app export or shutdown: inherited queue dropped, explicit On kept', async () => {
    let keepTried = false
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body?: string }) => {
      const body = String(init?.body ?? '')
      posts.push(body)
      if (body.includes('from-inheriting-app')) return new Response('', { status: 500 })
      if (body.includes('keep-retry') && !keepTried) { keepTried = true; return new Response('', { status: 500 }) }
      return new Response('', { status: 200 })
    }))
    runTurn('app-chat:dh-inherit', 'from-inheriting-app')
    await settle()
    runTurn('app-chat:dh-keep', 'keep-retry')
    await settle()

    // Global Off via REAL saveConfig — inherited apps turn off, explicit On stays on.
    svc.saveConfig({ observability: { langfuse: { enabled: false } } } as never)
    expect(settings.resolveObservability('dh-inherit').enabled).toBe(false)
    expect(settings.resolveObservability('dh-keep').enabled).toBe(true)

    posts.length = 0
    // Another app's export, then shutdown — no intervening turn for dh-inherit.
    // Let async engine-version enrichment land before shutdown begins.
    runTurn('app-chat:dh-keep', 'new-turn-for-explicit-app')
    await settle()
    await exp.disposeExporter()
    const joined = posts.join('\n')
    expect(joined).toContain('keep-retry')
    expect(joined).toContain('new-turn-for-explicit-app')
    expect(joined).not.toContain('from-inheriting-app')
  })

  it('drain-time policy alone blocks an obsolete scope at retry time', async () => {
    const { LangsmithExporter } = await import('../../../../../src/main/services/agent/observability/otlp-exporter')
    const bodies: string[] = []
    const e = new LangsmithExporter({ baseUrl: 'https://ls.example', publicKey: 'p', secretKey: 's' }, (async (_u: unknown, init: { body: string }) => {
      bodies.push(init.body)
      return new Response('', { status: 500 })
    }) as never)
    e.setScopePolicy(scope => scope !== 'dh-off')
    await e.export({
      id: 't-1', name: 'drop-me', startedAt: new Date().toISOString(),
      metadata: { engine: 'halo', spaceId: 's' }, generations: [], toolCalls: [],
    } as never, 'dh-off')
    await e.dispose()
    expect(bodies.join('\n')).not.toContain('drop-me')
  })
})

describe('Follow global override persistence (JSON Merge Patch semantics)', () => {
  it('undefined (IPC) and null (HTTP) both clear the override back to inherit', () => {
    expect(appManager).not.toBeNull()
    appManager!.updateOverrides('dh-keep', { observabilityEnabled: true })
    expect(settings.resolveObservability('dh-keep').enabled).toBe(true)
    appManager!.updateOverrides('dh-keep', { observabilityEnabled: undefined })
    expect((apps.get('dh-keep')?.userOverrides as Record<string, unknown>)?.observabilityEnabled).toBeUndefined()
    appManager!.updateOverrides('dh-keep', { observabilityEnabled: false })
    appManager!.updateOverrides('dh-keep', { observabilityEnabled: null as unknown as undefined })
    expect((apps.get('dh-keep')?.userOverrides as Record<string, unknown>)?.observabilityEnabled).toBeUndefined()
  })
})
