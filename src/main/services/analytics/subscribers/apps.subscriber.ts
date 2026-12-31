/**
 * Apps Analytics Subscriber
 *
 * Wires AppManagerService and AppRuntimeService lifecycle events into
 * the analytics pipeline. Events are emitted as fire-and-forget telemetry
 * — handlers never block or throw into the business path.
 *
 * Contract:
 *   - `app.installed` / `app.uninstalled` come from AppManagerService
 *   - `app.run.*` comes from AppRuntimeService, including startup catch-up.
 *
 * All properties forwarded here are structural identifiers (ids, specIds,
 * statuses, timestamps, durations). No user content, no prompts, no file
 * paths. The telemetry provider applies a second whitelist pass on top of
 * this, so additions here are still filtered if they aren't in the
 * per-event whitelist.
 */

import type { AppManagerService, InstalledApp } from '../../../apps/manager'
import type {
  AppRuntimeService,
  RunCompletion,
  RunFinishedEvent,
  RunStartedEvent,
} from '../../../apps/runtime/types'
import { analytics } from '../analytics.service'
import { AnalyticsEvents } from '../types'
import { analyticsEventId } from '../event-id'
import { appSpecFields } from '../reporting-names'

// A run failure can be free-form model output. Only emit known codes, never a message fragment.
function runErrorCode(message = ''): string {
  if (/^ETIMEDOUT(?:[\s:]|$)/.test(message)) return 'ETIMEDOUT'
  if (/^ECONNREFUSED(?:[\s:]|$)/.test(message)) return 'ECONNREFUSED'
  if (/^ENOTFOUND(?:[\s:]|$)/.test(message)) return 'ENOTFOUND'
  return 'unknown'
}

function runIdentity(run: RunStartedEvent | RunCompletion, app: InstalledApp | null) {
  return {
    appId: run.appId,
    ...appSpecFields(app),
    runId: run.runId,
    activityId: `run:${run.runId}`,
    trigger: run.triggerType,
    startedAt: run.startedAt,
  }
}

export function trackRunCompletion(run: RunCompletion | RunFinishedEvent, app: InstalledApp | null, source: 'live' | 'replay'): void {
  const status = run.stopped ? 'cancelled' : run.status
  if (status === 'waiting_user') return
  const name = source === 'replay' ? AnalyticsEvents.APP_RUN_REPLAY
    : status === 'cancelled' ? AnalyticsEvents.APP_RUN_CANCELLED
    : status === 'error' ? AnalyticsEvents.APP_RUN_FAILED
    : AnalyticsEvents.APP_RUN_COMPLETED

  void analytics.track(name, {
    ...runIdentity(run, app),
    // A continuation reuses its run ID. Only the latest finish is retained for replay.
    eventId: analyticsEventId('app.run.finished', run.appId, run.runId, run.finishedAt),
    status,
    durationMs: run.durationMs,
    finishedAt: run.finishedAt,
    ...(status === 'error' ? { errorCode: runErrorCode(run.errorMessage) } : {}),
  })
}

/** Unsubscribe functions returned by the two services, stored for cleanup. */
type Unsub = () => void

/**
 * Install subscribers on the given services.
 *
 * Idempotent-friendly: callers should only invoke this once per service
 * instance (the bootstrap flow guarantees this). Returns an unsubscribe
 * function that tears down all registrations. Shutdown is currently a
 * no-op because the process exits shortly after cleanup — the unsubscribe
 * is exposed for testability.
 */
export function installAppsSubscribers(
  appManager: AppManagerService,
  runtime: AppRuntimeService
): () => void {
  const unsubscribers: Unsub[] = []

  unsubscribers.push(
    appManager.onAppInstalled((app: InstalledApp) => {
      // `track` is async but we intentionally do not await — analytics is
      // fire-and-forget. Errors are swallowed by the analytics service.
      void analytics.track(AnalyticsEvents.APP_INSTALLED, {
        appId: app.id,
        ...appSpecFields(app),
        version: app.spec.version,
        type: app.spec.type,
      })
    })
  )

  unsubscribers.push(
    appManager.onAppUninstalled((app: InstalledApp, reason) => {
      void analytics.track(AnalyticsEvents.APP_UNINSTALLED, {
        appId: app.id,
        ...appSpecFields(app),
        type: app.spec.type,
        reason,
      })
    })
  )

  unsubscribers.push(
    runtime.onRunStarted((evt: RunStartedEvent) => {
      void analytics.track(AnalyticsEvents.APP_RUN_STARTED, {
        ...runIdentity(evt, appManager.getApp(evt.appId)),
        eventId: analyticsEventId(AnalyticsEvents.APP_RUN_STARTED, evt.appId, evt.runId, evt.startedAt),
      })
    })
  )

  unsubscribers.push(
    runtime.onRunFinished(evt => {
      trackRunCompletion(evt, appManager.getApp(evt.appId), 'live')
    })
  )

  return () => {
    for (const unsub of unsubscribers) {
      try {
        unsub()
      } catch (err) {
        console.warn('[Analytics/Apps] Unsubscribe failed:', err)
      }
    }
  }
}
