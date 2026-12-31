/**
 * Unit tests for Analytics Startup Snapshot
 *
 * Tests:
 *   - Snapshot emission (installed_apps.snapshot)
 *   - Watermark-based replay (app.run.replay)
 *   - Edge cases: no apps, uninitialized analytics, empty history
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { runStartupSnapshot } from '../../../../src/main/services/analytics/snapshot'
import { catalogNaming, markAppName } from '../../../../src/main/services/analytics/reporting-names'
import { analytics } from '../../../../src/main/services/analytics/analytics.service'
import type { AppManagerService, InstalledApp } from '../../../../src/main/apps/manager/types'
import { installAppsSubscribers } from '../../../../src/main/services/analytics/subscribers/apps.subscriber'
import type { AppRuntimeService, RunCompletion, RunFinishedHandler, RunStartedHandler } from '../../../../src/main/apps/runtime/types'

// Mock the analytics service
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: {
    initialized: true,
    // whenSettled must resolve true so snapshot runs in tests; production
    // uses it to block on the bootstrap race.
    whenSettled: vi.fn().mockResolvedValue(true),
    track: vi.fn().mockResolvedValue(undefined),
    getSnapshotState: vi.fn().mockReturnValue({}),
    setSnapshotState: vi.fn(),
  },
}))

const mockTrack = analytics.track as ReturnType<typeof vi.fn>
const mockGetSnapshotState = analytics.getSnapshotState as ReturnType<typeof vi.fn>
const mockSetSnapshotState = analytics.setSnapshotState as ReturnType<typeof vi.fn>

// ── Test Fixtures ──────────────────────────────────────────────────────

function createApp(id: string, status: string = 'active', trusted = true): InstalledApp {
  const app = {
    id,
    specId: `spec-${id}`,
    status,
    spec: { type: 'automation', version: '1.0.0', name: `App ${id}`, store: { install_source: 'store' } } as any,
    installedAt: 1700000000000,
    spaceId: 'space-1',
  } as InstalledApp
  return trusted ? markAppName(app, catalogNaming) : app
}

function createRun(
  runId: string,
  appId: string,
  status: 'ok' | 'error' | 'skipped',
  finishedAt: number
): RunCompletion {
  return {
    runId,
    appId,
    status,
    stopped: false,
    triggerType: 'schedule',
    startedAt: finishedAt - 1000,
    finishedAt,
    durationMs: 1000,
  }
}

// ── Mock Service Factories ─────────────────────────────────────────────

function makeAppManager(apps: InstalledApp[]): AppManagerService {
  return {
    listApps: vi.fn().mockReturnValue(apps),
  } as unknown as AppManagerService
}

function makeRuntime(runsMap: Record<string, RunCompletion[]>): AppRuntimeService {
  return {
    getRecentRunOutcomes: vi.fn((appId: string) => runsMap[appId] ?? []),
  } as unknown as AppRuntimeService
}

describe('runStartupSnapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Default: analytics initialized, no prior watermark
    ;(analytics as any).initialized = true
    mockGetSnapshotState.mockReturnValue({})
  })

  // ── Skip cases ──────────────────────────────────────────────────────

  it('should skip when analytics is not initialized', async () => {
    ;(analytics as any).initialized = false
    const mgr = makeAppManager([createApp('a1')])
    const rt = makeRuntime({})

    await runStartupSnapshot(mgr, rt)
    expect(mockTrack).not.toHaveBeenCalled()
  })

  // ── Installed apps snapshot ──────────────────────────────────────────

  it('keeps manual and unknown app names out of both the snapshot and replay without losing their counts', async () => {
    const apps = [createApp('manual', 'active', false), createApp('unknown', 'active', false)]
    apps[0].spec.store = { install_source: 'manual', tags: [] }
    apps[1].spec.store = undefined
    await runStartupSnapshot(makeAppManager(apps), makeRuntime({ manual: [createRun('r1', 'manual', 'ok', 1000)],
      unknown: [createRun('r2', 'unknown', 'ok', 2000)] }))
    expect(mockTrack).toHaveBeenCalledTimes(3)
    expect(JSON.stringify(mockTrack.mock.calls)).not.toMatch(/spec-manual|spec-unknown/)
    expect(mockTrack.mock.calls[0][1].count).toBe(2)
  })

  it('should emit installed_apps.snapshot for active apps', async () => {
    const apps = [createApp('a1'), createApp('a2')]
    const mgr = makeAppManager(apps)
    const rt = makeRuntime({})

    await runStartupSnapshot(mgr, rt)

    expect(mockTrack).toHaveBeenCalledWith(
      'installed_apps.snapshot',
      expect.objectContaining({
        count: 2,
        apps: expect.arrayContaining([
          expect.objectContaining({ appId: 'a1', specId: 'spec-a1' }),
          expect.objectContaining({ appId: 'a2', specId: 'spec-a2' }),
        ]),
      })
    )
  })

  it('should exclude uninstalled apps from snapshot', async () => {
    const apps = [createApp('a1', 'active'), createApp('a2', 'uninstalled')]
    const mgr = makeAppManager(apps)
    const rt = makeRuntime({})

    await runStartupSnapshot(mgr, rt)

    const snapshotCall = mockTrack.mock.calls.find(
      ([name]) => name === 'installed_apps.snapshot'
    )
    expect(snapshotCall).toBeDefined()
    expect(snapshotCall![1].count).toBe(1)
    expect(snapshotCall![1].apps).toHaveLength(1)
    expect(snapshotCall![1].apps[0].appId).toBe('a1')
  })

  it('should emit snapshot with count=0 when no apps installed', async () => {
    const mgr = makeAppManager([])
    const rt = makeRuntime({})

    await runStartupSnapshot(mgr, rt)

    expect(mockTrack).toHaveBeenCalledWith(
      'installed_apps.snapshot',
      { apps: [], count: 0 }
    )
  })

  // ── Run replay ─────────────────────────────────────────────────────

  it('should replay runs newer than the watermark', async () => {
    mockGetSnapshotState.mockReturnValue({ lastSnapshotTs: 1000, lastSnapshotRunId: null })

    const apps = [createApp('a1')]
    const runs: RunCompletion[] = [
      createRun('r1', 'a1', 'ok', 900),     // before watermark — skip
      createRun('r2', 'a1', 'ok', 1500),    // after watermark — replay
      createRun('r3', 'a1', 'error', 2000), // after watermark — replay
    ]
    const mgr = makeAppManager(apps)
    const rt = makeRuntime({ a1: runs })

    await runStartupSnapshot(mgr, rt)

    const replayCalls = mockTrack.mock.calls.filter(
      ([name]) => name === 'app.run.replay'
    )
    expect(replayCalls).toHaveLength(2)
    expect(replayCalls[0][1].runId).toBe('r2')
    expect(replayCalls[1][1].runId).toBe('r3')
  })

  it('should advance watermark to latest replayed run', async () => {
    mockGetSnapshotState.mockReturnValue({ lastSnapshotTs: 0 })

    const apps = [createApp('a1')]
    const runs: RunCompletion[] = [
      createRun('r1', 'a1', 'ok', 100),
      createRun('r2', 'a1', 'ok', 500),
    ]
    const mgr = makeAppManager(apps)
    const rt = makeRuntime({ a1: runs })

    await runStartupSnapshot(mgr, rt)

    expect(mockSetSnapshotState).toHaveBeenCalledWith({
      runId: 'r2',
      ts: 500,
    })
  })

  it('should skip runs with the same runId as the watermark', async () => {
    mockGetSnapshotState.mockReturnValue({
      lastSnapshotTs: 500,
      lastSnapshotRunId: 'r2',
    })

    const apps = [createApp('a1')]
    const runs: RunCompletion[] = [
      createRun('r2', 'a1', 'ok', 500),  // matches watermark — skip
      createRun('r3', 'a1', 'ok', 600),  // after watermark — replay
    ]
    const mgr = makeAppManager(apps)
    const rt = makeRuntime({ a1: runs })

    await runStartupSnapshot(mgr, rt)

    const replayCalls = mockTrack.mock.calls.filter(
      ([name]) => name === 'app.run.replay'
    )
    expect(replayCalls).toHaveLength(1)
    expect(replayCalls[0][1].runId).toBe('r3')
  })

  it('replays a continued run again and orders tied finishes across a cursor boundary', async () => {
    mockGetSnapshotState.mockReturnValue({ lastSnapshotTs: 500, lastSnapshotRunId: 'r2' })
    const rt = makeRuntime({ a1: [
      createRun('r2', 'a1', 'ok', 600),
      createRun('r4', 'a1', 'error', 500),
      createRun('r1', 'a1', 'ok', 500),
      createRun('r3', 'a1', 'skipped', 500),
    ] })
    await runStartupSnapshot(makeAppManager([createApp('a1')]), rt)
    const replay = mockTrack.mock.calls.filter(([name]) => name === 'app.run.replay')
    expect(replay.map(([, props]) => props.runId)).toEqual(['r3', 'r4', 'r2'])
    expect(mockSetSnapshotState).toHaveBeenCalledWith({ runId: 'r2', ts: 600 })
  })

  it.each([
    ['ok', false, 'app.run.completed', 'ok'],
    ['error', false, 'app.run.failed', 'error'],
    ['error', true, 'app.run.cancelled', 'cancelled'],
    ['ok', true, 'app.run.cancelled', 'cancelled'],
  ] as const)('shares the live event ID on replay: %s, stopped=%s', async (status, stopped, eventName, expectedStatus) => {
    const app = createApp('a1')
    const run = { ...createRun('r1', app.id, status, 2000), stopped, errorMessage: '/private/file: private details', tokensUsed: 123 }
    const mgr = makeAppManager([app])
    const rt = makeRuntime({ a1: [run] })
    mgr.getApp = () => app
    mgr.onAppInstalled = mgr.onAppUninstalled = () => () => {}
    let start!: RunStartedHandler
    let finish!: RunFinishedHandler
    rt.onRunStarted = handler => { start = handler; return () => {} }
    rt.onRunFinished = handler => { finish = handler; return () => {} }
    const unsubscribe = installAppsSubscribers(mgr, rt)
    const live = { ...run, status, sessionKey: 'private-session', outcome: status === 'error' ? 'error' as const : 'noop' as const }
    start(live)
    finish({ ...live, status: 'waiting_user', outcome: 'useful', stopped: false })
    expect(mockTrack.mock.calls.map(([name]) => name)).toEqual(['app.run.started'])
    finish(live)
    await runStartupSnapshot(mgr, rt)
    finish({ ...live, startedAt: 3000, finishedAt: 4000, triggerType: 'continue_followup' })
    unsubscribe()

    const [started, finished, replay, continued] = mockTrack.mock.calls.filter(([name]) => name.startsWith('app.run.'))
    expect(started[0]).toBe('app.run.started')
    expect(finished[0]).toBe(eventName)
    expect(replay[0]).toBe('app.run.replay')
    expect(replay[1]).toEqual(finished[1])
    expect(finished[1]).toMatchObject({ appId: 'a1', runId: 'r1', activityId: 'run:r1', status: expectedStatus,
      eventId: expect.any(String), startedAt: 1000, finishedAt: 2000, durationMs: 1000 })
    expect(started[1].activityId).toBe(finished[1].activityId)
    expect(started[1].eventId).not.toBe(finished[1].eventId)
    expect(continued[1].eventId).not.toBe(finished[1].eventId)
    expect(finished[1].errorCode).toBe(expectedStatus === 'error' ? 'unknown' : undefined)
    for (const [, props] of [started, finished, replay]) {
      expect(props).not.toHaveProperty('tokensUsed')
      expect(props).not.toHaveProperty('sessionKey')
      expect(props).not.toHaveProperty('errorMessage')
    }
  })

  it('reports only recognized system codes, never a free-form error prefix', async () => {
    const runs = ['ETIMEDOUT: private details', 'ENOTFOUND private.host', 'ECONNREFUSED', 'ETIMEDOUT_PRIVATE'].map(
      (errorMessage, index) => ({ ...createRun(`r${index}`, 'a1', 'error', 2000 + index), errorMessage })
    )
    await runStartupSnapshot(makeAppManager([createApp('a1')]), makeRuntime({ a1: runs }))
    const replay = mockTrack.mock.calls.filter(([name]) => name === 'app.run.replay')
    expect(replay.map(([, props]) => props.errorCode)).toEqual(['ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED', 'unknown'])
  })

  it('should cap replay at MAX_REPLAY_EVENTS (2000)', async () => {
    mockGetSnapshotState.mockReturnValue({ lastSnapshotTs: 0 })

    const apps = [createApp('a1')]
    const runs: RunCompletion[] = []
    for (let i = 0; i < 2100; i++) {
      runs.push(createRun(`r${i}`, 'a1', 'ok', 100 + i))
    }
    const mgr = makeAppManager(apps)
    const rt = makeRuntime({ a1: runs })

    await runStartupSnapshot(mgr, rt)

    const replayCalls = mockTrack.mock.calls.filter(
      ([name]) => name === 'app.run.replay'
    )
    // Capped at 2000 (MAX_REPLAY_EVENTS) even though 2100 candidates exist
    expect(replayCalls).toHaveLength(2000)
  })

  it('should not set watermark when no runs are replayed', async () => {
    mockGetSnapshotState.mockReturnValue({ lastSnapshotTs: 9999 })

    const apps = [createApp('a1')]
    const runs: RunCompletion[] = [
      createRun('r1', 'a1', 'ok', 100), // all below watermark
    ]
    const mgr = makeAppManager(apps)
    const rt = makeRuntime({ a1: runs })

    await runStartupSnapshot(mgr, rt)
    expect(mockSetSnapshotState).not.toHaveBeenCalled()
  })
})
