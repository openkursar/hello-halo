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
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const getConfigMock = vi.hoisted(() => vi.fn())
// A REAL file backs the settings cache: statSync succeeds, so the mtime
// cache is genuinely exercised (hit while unchanged, miss after a touch) —
// no bypass. Mutating its mtime simulates a settings write on disk.
const configFile = mkdtempSync(join(tmpdir(), 'observability-')) + '/config.json'
writeFileSync(configFile, '{}')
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
  getConfigPath: () => configFile,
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
  __resetConfigSnapshotForTests()
  utimesSync(configFile, new Date(), new Date()) // fresh mtime per test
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
    // The saved setting reaches the resolver through the real cache path:
    // new values AND a fresh mtime (a write on disk bumps it).
    getConfigMock.mockReturnValue({ observability: { langfuse: { enabled: false } } })
    utimesSync(configFile, new Date(), new Date())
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

  it('a resident reader waiting across a settings change (through the real mtime cache) uses the new destination on the next turn', async () => {
    const callsBefore = getConfigMock.mock.calls.length
    turn('conv-space')
    await flushed()
    expect(posts).toHaveLength(1)
    expect(posts[0].url).toBe('http://lf-a/api/public/otel/v1/traces')

    // Same settings, next turn of the same resident session: the mtime cache
    // must HIT — getConfig (read/parse/decrypt) is not re-run.
    turn('conv-space')
    await flushed()
    expect(getConfigMock.mock.calls.length).toBe(callsBefore + 1)

    await new Promise(r => setTimeout(r, 60)) // idle interval; the resident reader blocks here
    const secondTurnStart = Date.now()

    // A settings write on disk: new values AND a fresh mtime (cache MISS).
    getConfigMock.mockReturnValue({
      observability: { langfuse: { enabled: true, baseUrl: 'http://lf-b', publicKey: 'pk', secretKey: 'sk' } },
    })
    utimesSync(configFile, new Date(), new Date())
    turn('conv-space')
    await flushed()
    expect(getConfigMock.mock.calls.length).toBe(callsBefore + 2) // cache miss read the new file
    expect(posts).toHaveLength(3)
    expect(posts[2].url).toBe('http://lf-b/api/public/otel/v1/traces') // only the new destination
    const spans = JSON.parse(posts[2].body).resourceSpans[0].scopeSpans[0].spans
    const startedNs = Number(spans[0].startTimeUnixNano)
    expect(startedNs / 1e6).toBeGreaterThanOrEqual(secondTurnStart - 5) // idle excluded
  })
})
