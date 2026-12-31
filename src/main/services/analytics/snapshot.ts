/**
 * Startup Analytics Snapshot
 *
 * At bootstrap time (once per launch), ship two classes of telemetry to
 * the backend so dashboards stay accurate regardless of client uptime:
 *
 *   1. `installed_apps.snapshot` — the current population of non-uninstalled
 *      automation apps. Replaces any previous snapshot on the backend, so
 *      the backend can reconcile drift when the client was offline.
 *   2. `app.run.replay` — any `automation_runs` rows that finished after
 *      the last persisted watermark. Used to catch up on runs that finished
 *      while the backend was unreachable OR while the client was offline.
 *
 * The exclusive cursor is (finishedAt, runId), so tied timestamps can
 * cross the replay limit and a continued run can finish again.
 */

import type { AppManagerService, InstalledApp } from '../../apps/manager'
import type { AppRuntimeService, RunCompletion } from '../../apps/runtime/types'
import { analytics } from './analytics.service'
import { trackRunCompletion } from './subscribers/apps.subscriber'
import { appSpecFields } from './reporting-names'
import { AnalyticsEvents } from './types'

/** Upper bound on runs fetched per app during replay. */
const MAX_RUNS_PER_APP = 200

/** Upper bound on total replay events shipped in one startup cycle. */
const MAX_REPLAY_EVENTS = 2000

/**
 * Run the startup snapshot + replay.
 *
 * Called once from bootstrap after apps/runtime is initialized. Safe to
 * call even if analytics is not initialized (the underlying `track()` is
 * a no-op in that case).
 *
 * Visible for testing.
 */
export async function runStartupSnapshot(
  appManager: AppManagerService,
  runtime: AppRuntimeService
): Promise<void> {
  // Bootstrap starts `initializeExtendedServices()` (which calls us) and
  // `initAnalytics()` on the same `setImmediate` tick, so init may not have
  // completed yet when we arrive here. Wait for init to settle (with a cap
  // to prevent hanging forever if analytics init is never called), then
  // skip if the service opted out (dev mode, empty credentials).
  const settled = await analytics.whenSettled(10_000)
  if (!settled) {
    console.warn('[Analytics/Snapshot] analytics.init did not settle within 10s; skipping')
    return
  }
  if (!analytics.initialized) {
    return
  }

  let apps: InstalledApp[]
  try {
    apps = appManager.listApps()
  } catch (err) {
    console.warn('[Analytics/Snapshot] Cannot list apps for snapshot and replay:', err)
    return
  }

  try {
    emitInstalledSnapshot(apps)
  } catch (err) {
    console.warn('[Analytics/Snapshot] installed snapshot failed:', err)
  }

  try {
    emitRunsReplay(apps, runtime)
  } catch (err) {
    console.warn('[Analytics/Snapshot] runs replay failed:', err)
  }
}

/**
 * Emit a single `installed_apps.snapshot` event summarizing the active
 * app population. Uninstalled apps are excluded.
 */
function emitInstalledSnapshot(apps: InstalledApp[]): void {
  // An empty snapshot distinguishes no installations from missing data.
  const summaries = apps.filter(app => app.status !== 'uninstalled').map(summarizeApp)

  void analytics.track(AnalyticsEvents.INSTALLED_APPS_SNAPSHOT, {
    apps: summaries,
    count: summaries.length,
  })
}

/** Extract the subset of spec fields we are willing to ship. */
function summarizeApp(app: InstalledApp): Record<string, unknown> {
  return {
    appId: app.id,
    ...appSpecFields(app),
    type: app.spec.type,
    version: app.spec.version,
    status: app.status,
    installedAt: app.installedAt,
  }
}

/**
 * Replay finished runs newer than the persisted watermark as
 * `app.run.replay` events, then advance the watermark.
 */
function emitRunsReplay(apps: InstalledApp[], runtime: AppRuntimeService): void {
  const { lastSnapshotTs = 0, lastSnapshotRunId = '' } = analytics.getSnapshotState()
  const candidates: Array<{ app: InstalledApp; run: RunCompletion }> = []
  for (const app of apps) {
    for (const run of runtime.getRecentRunOutcomes(app.id, MAX_RUNS_PER_APP)) {
      if (run.finishedAt > lastSnapshotTs || (run.finishedAt === lastSnapshotTs && run.runId > lastSnapshotRunId)) {
        candidates.push({ app, run })
      }
    }
  }

  if (candidates.length === 0) return

  candidates.sort(({ run: a }, { run: b }) => a.finishedAt - b.finishedAt ||
    (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
  const limited = candidates.slice(0, MAX_REPLAY_EVENTS)
  for (const { app, run } of limited) trackRunCompletion(run, app, 'replay')

  // Advance the watermark to the most recent finished run we shipped.
  const last = limited[limited.length - 1]
  analytics.setSnapshotState({
    runId: last.run.runId,
    ts: last.run.finishedAt,
  })

  console.log(
    `[Analytics/Snapshot] Replayed ${limited.length} run(s); watermark → ${last.run.finishedAt}`
  )
}
