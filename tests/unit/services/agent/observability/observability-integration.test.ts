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
  // A nonexistent path: statSync fails, so the settings cache is bypassed
  // and every resolve reads the current mock — what these tests want.
  getConfigPath: () => '/nonexistent/observability-test-config.json',
}))
vi.mock('../../../../../src/main/services/app-bridge', () => ({ getAppManager: getAppManagerMock }))
vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({ getEngineAvailability: availabilityMock }))

import { createTurnObserver } from '../../../../../src/main/services/agent/observability/observer'
import { __resetEngineVersionMemoForTests } from '../../../../../src/main/services/agent/observability/observer'
import { __resetExporterForTests } from '../../../../../src/main/services/agent/observability/exporter'
import { buildImSessionKey, buildTeamSessionKey } from '../../../../../src/shared/apps/im-keys'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

const posts: Array<{ url: string; body: string }> = []

beforeEach(() => {
  vi.clearAllMocks()
  __resetExporterForTests()
  __resetEngineVersionMemoForTests()
  overridesByApp.current.clear()
  posts.length = 0
  getConfigMock.mockReturnValue({
    observability: { langfuse: { enabled: true, baseUrl: 'http://lf-a', publicKey: 'pk', secretKey: 'sk' } },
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
      observability: { langfuse: { enabled: false, baseUrl: 'http://lf-a', publicKey: 'pk', secretKey: 'sk' } },
    })
    overridesByApp.current.set('dh-9', true)
    turn('app-chat:dh-9')
    await flushed()
    expect(posts).toHaveLength(1)
    expect(posts[0].url).toBe('http://lf-a/api/public/otel/v1/traces')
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
    getConfigMock.mockReturnValue({ observability: { langfuse: { enabled: false } } })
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
      observability: { langfuse: { enabled: true, baseUrl: 'http://lf-a', publicKey: 'pk', secretKey: 'sk' } },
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

  it('the next turn after an idle session uses the new destination and excludes the idle wait', async () => {
    turn('conv-space')
    await flushed()
    expect(posts).toHaveLength(1)
    expect(posts[0].url).toBe('http://lf-a/api/public/otel/v1/traces')

    await new Promise(r => setTimeout(r, 60)) // idle interval; a resident consumer blocks here
    const secondTurnStart = Date.now()

    getConfigMock.mockReturnValue({
      observability: { langfuse: { enabled: true, baseUrl: 'http://lf-b', publicKey: 'pk', secretKey: 'sk' } },
    })
    turn('conv-space')
    await flushed()
    expect(posts).toHaveLength(2)
    expect(posts[1].url).toBe('http://lf-b/api/public/otel/v1/traces') // only the new destination
    const spans = JSON.parse(posts[1].body).resourceSpans[0].scopeSpans[0].spans
    const startedNs = Number(spans[0].startTimeUnixNano)
    expect(startedNs / 1e6).toBeGreaterThanOrEqual(secondTurnStart - 5) // idle excluded
  })
})
