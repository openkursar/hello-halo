/**
 * Integration tests — the REAL settings resolver, observer and exporter
 * factory against a fake receiver (stubbed global fetch). Only the true
 * boundaries are mocked: config.service, app-bridge, and the engine
 * availability probe. These cover the export decisions the maintainer asked
 * to see verified with production-shaped fixtures: digital-human on/off/
 * inherit in native, IM and team contexts, plus destination and attribution
 * across an idle session boundary.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const getConfigMock = vi.hoisted(() => vi.fn())
// Synchronous save-notification subscribers, invoked by saveConfig writes.
const configSubscribers = vi.hoisted(() => ({ current: [] as Array<(cfg: unknown) => void> }))
const overridesByApp = vi.hoisted(() => ({ current: new Map<string, boolean>() }))
const getAppManagerMock = vi.hoisted(() => vi.fn((): { getApp: (appId: string) => { userOverrides: { observabilityEnabled: boolean } } | null } | null => ({
  getApp: (appId: string) => {
    const value = overridesByApp.current.get(appId)
    return value === undefined ? null : { userOverrides: { observabilityEnabled: value } }
  },
})))
const availabilityMock = vi.hoisted(() => vi.fn().mockResolvedValue([
  { engineId: 'halo', available: true, version: '3.2.0', fingerprint: '' },
]))

vi.mock('../../../../../src/main/foundation/config.service', () => ({
  getConfig: getConfigMock,
  onObservabilityConfigChange: (handler: (cfg: unknown) => void) => {
    configSubscribers.current.push(handler)
    return () => { configSubscribers.current = configSubscribers.current.filter(h => h !== handler) }
  },
}))
vi.mock('../../../../../src/main/services/app-bridge', () => ({ getAppManager: getAppManagerMock }))
vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({ getEngineAvailability: availabilityMock }))

import { createTurnObserver, __resetEngineVersionMemoForTests } from '../../../../../src/main/services/agent/observability/observer'
import { __resetConfigSnapshotForTests } from '../../../../../src/main/services/agent/observability/observability-settings'
import { __resetExporterForTests } from '../../../../../src/main/services/agent/observability/exporter'
import { buildImSessionKey, buildTeamSessionKey } from '../../../../../src/shared/apps/im-keys'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

const posts: Array<{ url: string; body: string }> = []

beforeEach(() => {
  vi.clearAllMocks()
  __resetExporterForTests()
  __resetEngineVersionMemoForTests()
  configSubscribers.current.length = 0
  __resetConfigSnapshotForTests()
  overridesByApp.current.clear()
  posts.length = 0
  getConfigMock.mockReturnValue({
    observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a', publicKey: 'pk', secretKey: 'sk' } },
  })
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init: { body?: string }) => {
    posts.push({ url: String(url), body: typeof init?.body === 'string' ? init.body : '' })
    return new Response('', { status: 200 })
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function turn(conversationId: string, appId?: string, text = 'answer'): void {
  const obs = createTurnObserver({
    spaceId: 'space-1',
    conversationId,
    engineId: 'halo',
    displayModel: 'test-model',
    messageContent: 'question',
    ...(appId ? { appId } : {}),
  })
  obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1', model: 'test-model' })
  obs.onFrame({ type: 'assistant', message: { id: `m-${Date.now()}-${Math.random()}`, content: [{ type: 'text', text }] } })
  obs.onFrame({ type: 'result', subtype: 'success', session_id: 's1' })
  obs.onTurnEnd({ finalContent: text })
}

async function flushed(): Promise<void> {
  await new Promise(r => setTimeout(r, 10))
}

describe('real resolver decisions against a fake receiver', () => {
  it('global On + digital-human Off exports nothing', async () => {
    overridesByApp.current.set('dh-9', false)
    turn('app-chat:dh-9')
    await flushed()
    expect(posts).toHaveLength(0)
  })

  it('global Off + digital-human On exports exactly once, to the configured destination', async () => {
    getConfigMock.mockReturnValue({
      observability: { langfuse: { enabled: false, baseUrl: 'https://lf-a', publicKey: 'pk', secretKey: 'sk' } },
    })
    overridesByApp.current.set('dh-9', true)
    turn('app-chat:dh-9')
    await flushed()
    expect(posts).toHaveLength(1)
    expect(posts[0].url).toBe('https://lf-a/api/public/otel/v1/traces')
    const trace = JSON.parse(posts[0].body).resourceSpans[0].scopeSpans[0].spans
      .map((s: { attributes: Array<{ key: string; value: { stringValue?: string } }> }) =>
        Object.fromEntries(s.attributes.map(a => [a.key, a.value.stringValue])))
    expect(trace[0]['halo.app_id']).toBe('dh-9')
    expect(trace[0]['halo.channel']).toBe('native')
    expect(trace[0]['halo.space_id']).toBe('space-1')
  })

  it('inheritance follows the saved global setting', async () => {
    turn('app-chat:dh-9') // no override
    await flushed()
    expect(posts).toHaveLength(1)
    // The saved setting reaches the in-memory snapshot via saveConfig's
    // synchronous notification — no per-turn file checks.
    const next = { langfuse: { enabled: false } }
    getConfigMock.mockReturnValue({ observability: next })
    for (const handler of configSubscribers.current) handler(next)
    turn('app-chat:dh-9')
    await flushed()
    expect(posts).toHaveLength(1) // still one — inherited Off suppressed the second turn
  })

  it('team and IM session keys resolve the same owner as native', async () => {
    overridesByApp.current.set('dh-9', false)
    turn(buildTeamSessionKey('dh-9', 'team-1', 'epoch-2'))
    turn(buildImSessionKey('dh-9', 'wecom', 'direct', 'room-1'))
    await flushed()
    expect(posts).toHaveLength(0) // both suppressed by the same explicit Off
    overridesByApp.current.clear()
    getConfigMock.mockReturnValue({
      observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a', publicKey: 'pk', secretKey: 'sk' } },
    })
    turn(buildTeamSessionKey('dh-9', 'team-1', 'epoch-2'))
    await flushed()
    expect(posts).toHaveLength(1)
    expect(posts[0].body).toContain('halo.app_id') // attribution asserted via body below
    const teamTrace = JSON.parse(posts[0].body).resourceSpans[0].scopeSpans[0].spans[0].attributes
      .map((a: { key: string; value: { stringValue?: string } }) => [a.key, a.value.stringValue])
    const attrs = Object.fromEntries(teamTrace)
    expect(attrs['halo.app_id']).toBe('dh-9')
    expect(attrs['halo.channel']).toBe('team')
  })

  it('scheduled runs carry the owning app through the explicit appId path', async () => {
    overridesByApp.current.set('dh-9', false)
    turn('app-run:dh-9:run-1', 'dh-9')
    await flushed()
    expect(posts).toHaveLength(0)
  })

  it('a resident reader waiting across a settings change (in-memory snapshot) uses the new destination on the next turn with zero file checks per turn', async () => {
    turn('conv-space')
    await flushed()
    expect(posts).toHaveLength(1)
    expect(posts[0].url).toBe('https://lf-a/api/public/otel/v1/traces')

    // Snapshot warmed: subsequent turns must NOT call getConfig at all.
    getConfigMock.mockClear()
    turn('conv-space')
    turn('conv-space')
    await flushed()
    expect(getConfigMock).not.toHaveBeenCalled()

    await new Promise(r => setTimeout(r, 60)) // idle interval; the resident reader blocks here
    const secondTurnStart = Date.now()

    // Settings change notification refreshes the in-memory snapshot once.
    const next = { langfuse: { enabled: true, baseUrl: 'https://lf-b', publicKey: 'pk', secretKey: 'sk' } }
    getConfigMock.mockReturnValue({ observability: next })
    for (const handler of configSubscribers.current) handler(next)
    getConfigMock.mockClear()
    turn('conv-space')
    await flushed()
    expect(getConfigMock).not.toHaveBeenCalled() // already in memory
    expect(posts).toHaveLength(4)
    expect(posts[3].url).toBe('https://lf-b/api/public/otel/v1/traces') // only the new destination
    const spans = JSON.parse(posts[3].body).resourceSpans[0].scopeSpans[0].spans
    const startedNs = Number(spans[0].startTimeUnixNano)
    expect(startedNs / 1e6).toBeGreaterThanOrEqual(secondTurnStart - 5) // idle excluded
  })
})
