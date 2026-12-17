/**
 * Analytics Provider - Self-Hosted Telemetry
 *
 * Privacy-safe batched reporting to an internal telemetry endpoint.
 *
 * Protocol:
 *   POST {endpoint}/v1/events
 *   Authorization: Bearer {apiKey}
 *   Content-Type: application/json
 *   body: { sent_at, context, events[] }
 *
 * Batching strategy:
 *   - Ordinary events accumulate in memory. Usage events already live in
 *     the ledger, which owns the checkpoint and retries for those batches.
 *   - Flushed when any of:
 *       (a) queue length reaches MAX_QUEUE_SIZE (100) — hard cap, flushed
 *           immediately and the debounce timer is cancelled.
 *       (b) DEBOUNCE_FLUSH_MS (5s) of quiet since the last track() — the
 *           timer is reset on every event, so a burst ships together once
 *           the burst ends.
 *       (c) destroy() is called (shutdown) — cancels timer, drains best-effort.
 *   - Per flush: payload is reset before the HTTP call. On failure the
 *     already-shipped batch is NOT re-queued — we prefer losing a batch
 *     over duplicating or holding memory indefinitely.
 *
 * Both paths apply the field policy in telemetry-fields.ts in addition to
 * their event schemas. Snapshot arrays need their own nested field checks.
 *
 * Disabled when endpoint or apiKey is empty. When disabled the provider
 * never starts its timer and `track()` is a no-op — safe to use in
 * open-source builds where no credentials are injected.
 */

import { BaseProvider, BaseProviderOptions } from './base'
import type { AnalyticsEvent, UserContext } from '../types'
import { allowsTelemetryField } from './telemetry-fields'
import { encodeUsageBatch, requiresUsageBatch, type PreparedUsageTelemetryBatch, type UsageTelemetrySendResult } from './usage-batch'
import { HOME_EVENT_NAMES, homeEventWhitelist } from '../../../../shared/analytics/home-telemetry'

/** Hard cap on in-memory queue length. Reaching this triggers an immediate flush. */
const MAX_QUEUE_SIZE = 100

/**
 * Debounce window since the last `track()` call before auto-flushing.
 *
 * Resetting the timer on every event means a burst (e.g. startup snapshot,
 * app install + multiple run events) ships as one batch once the burst
 * settles, instead of trickling out on a fixed cadence.
 */
const DEBOUNCE_FLUSH_MS = 5_000

/** Budget for the final flush during destroy(). */
const SHUTDOWN_FLUSH_TIMEOUT_MS = 3_000

const runFields = ['appId', 'specId', 'runId', 'trigger', 'eventId', 'activityId', 'startedAt']
const finishedRunFields = [...runFields, 'finishedAt', 'durationMs', 'status']

const EVENT_WHITELIST: Record<string, readonly string[]> = {
  // Session / navigation
  'session.start':  ['view', 'platform', 'startedAt'],
  'session.end':    ['view', 'platform', 'durationMs'],
  'page.view':      ['view', 'from', 'shell'],

  // Home shell, navigation and the pages they lead to
  ...Object.fromEntries(HOME_EVENT_NAMES.map((event) => [event, homeEventWhitelist(event)])),

  // Store funnel (identifiers only — slug/type, never user content)
  'store.view':                ['tab', 'ref', 'entry', 'shell'],
  'store.detail.view':         ['appId', 'appType', 'installedState', 'source'],
  'store.card.click':          ['appId', 'appType', 'source'],
  'store.search':              ['resultCount', 'tabScope'],
  'store.category.filter':     ['cat', 'appType'],
  'store.install.click':       ['appId', 'appType', 'source'],
  'store.install.done':        ['appId', 'appType', 'source'],
  'store.empty_state':         ['scene'],
  'store.update.overwrite':    ['appId', 'toVersion'],
  'store.update.keep_current': ['appId', 'toVersion'],
  'store.featured.view':       ['count'],
  'store.publish.open':        ['appType', 'entry'],
  'store.publish.submit':      ['appType', 'result', 'entry', 'isUpdate'],
  'store.mine.view':           [],
  'store.unpublish':           ['appId'],

  // Chat message counts (identifiers only — never content)
  'message.sent':     ['source', 'direction', 'appId', 'specId', 'channel', 'chatType', 'instanceId', 'conversationId',
                       'spaceId', 'hasImages', 'modelProvider', 'modelName', 'engine', 'replyDurationMs'],
  'message.received': ['source', 'direction', 'appId', 'specId', 'channel', 'chatType', 'instanceId', 'conversationId',
                       'spaceId'],

  // Digital human lifecycle
  'app.installed':      ['appId', 'specId', 'version', 'type', 'installSource', 'durationMs'],
  'app.uninstalled':    ['appId', 'specId', 'type', 'reason'],
  'app.run.started':    runFields,
  'app.run.completed':  finishedRunFields,
  'app.run.cancelled':  finishedRunFields,
  'app.run.failed':     [...finishedRunFields, 'errorCode'],
  'app.run.replay':     [...finishedRunFields, 'errorCode'],

  // Digital human creation funnel
  'apps.create.open':   [],
  'apps.create.submit': ['mode', 'sourceType', 'result', 'skillCount'],

  // IM channel setup funnel
  'im.bind.qr_request': ['channel', 'result', 'errorCode'],
  'im.bind.result':     ['channel', 'result', 'errorCode'],

  // Settings
  'settings.source_switch': ['sourceId', 'sourceName', 'provider', 'authType'],
  'settings.model_switch':  ['sourceId', 'sourceName', 'provider', 'modelName'],

  // Startup snapshot
  'installed_apps.snapshot': ['apps', 'count'],

  // Model + tool observability
  'mcp.connect':          ['mcpId', 'status', 'toolCount', 'connectMs', 'probeDurationMs', 'scene'],
  'error.surface':        ['area', 'errorCode'],

  // Team usage reports (enterprise-internal; see team-events.ts)
  'team.roster.snapshot': [
    'schemaVersion', 'eventId', 'teamId', 'teamName', 'teamCreatedAt', 'teamStatus',
    'changeReason', 'authorityTerm', 'rosterRevision', 'pageIndex', 'pageCount',
    'memberCount', 'leadCount', 'systemCoordinatorCount', 'members',
  ],
  'team.member.run.started': [
    'schemaVersion', 'eventId', 'teamId', 'teamName', 'appId', 'runId', 'activityId', 'epochId', 'teamTaskId', 'triggerType',
  ],
  'team.member.run.finished': [
    'schemaVersion', 'eventId', 'teamId', 'teamName', 'appId', 'runId', 'activityId', 'epochId', 'teamTaskId', 'status', 'durationMs',
  ],
  'digital_human.communication.message': [
    'schemaVersion', 'eventId', 'messageId', 'scope', 'teamId', 'teamName', 'senderType',
    'recipientType', 'senderAppId', 'recipientAppId', 'recipientAppName', 'channel',
    'imProvider', 'messageKind',
  ],

  // Performance (numbers, booleans and fixed enums only; routed to this provider alone)
  'perf.heartbeat': [
    'windowSec', 'samples', 'uptimeMin', 'vdi', 'totalMemMb', 'availPctP50', 'availPctMin', 'availSource',
    'mainRssMbP50', 'mainRssMbMax', 'mainHeapMbMax', 'rendererMbP50', 'rendererMbMax', 'electronMbMax', 'gpuMbMax',
    'rendererCountMax', 'agentCountMax', 'agentMbMax', 'elP99MsP50', 'elP99MsMax', 'pressureLowPct',
    'pressureCriticalPct', 'pressureChanges', 'sessionLimit', 'residentSessionsMax', 'sessionEvictions',
    'rendererCrashes', 'rendererHangs',
  ],
  'perf.process_crash': [
    'processType', 'mainWindow', 'reason', 'exitCode', 'recovery', 'crashesInWindow', 'pressure', 'availPct',
    'rendererMb', 'vdi',
  ],
  'perf.crash_snapshot': [
    'previousExit', 'relaunchReason', 'sameVersion', 'snapshotReason', 'snapshotAgeSec', 'lastAvailPct',
    'lastRendererMb', 'lastMainRssMb', 'lastElectronMb', 'lastAgentMb', 'lastAgentCount', 'lastElP99Ms',
    'lastPressure', 'crashpadPending', 'latestDumpProcessType', 'latestDumpAgeHours', 'vdi',
  ],
  'perf.memory_pressure': [
    'from', 'to', 'availPct', 'availSource', 'rendererMb', 'agentCount', 'residentSessions', 'sessionLimit', 'vdi',
  ],
}

export interface TelemetryProviderConfig extends BaseProviderOptions {
  endpoint: string
  apiKey: string
  /** Sensitive keys explicitly permitted by product.json for this build. */
  allowedSensitiveFields?: readonly string[]
}

interface QueuedEvent extends AnalyticsEvent {
  timestamp: number
}

interface TelemetryPayload {
  sent_at: number
  context: UserContext
  events: QueuedEvent[]
}

export class TelemetryProvider extends BaseProvider {
  readonly name = 'Telemetry'
  readonly purposes = ['product', 'diagnostic'] as const

  private endpoint: string
  private apiKey: string
  private queue: QueuedEvent[] = []
  /** Debounce timer — reset on every `track()` call, cleared on flush/destroy. */
  private flushTimer: NodeJS.Timeout | null = null
  /** Captured per track() call; used when a scheduled flush fires without a fresh track. */
  private lastContext: UserContext | null = null
  private readonly allowedSensitiveFields: Set<string>
  private readonly validBatchEndpoint: boolean

  constructor(config: TelemetryProviderConfig) {
    super(config)
    // Normalize trailing slashes so `${endpoint}/v1/events` is always well-formed.
    this.endpoint = (config.endpoint || '').replace(/\/+$/, '')
    this.apiKey = config.apiKey || ''
    this.allowedSensitiveFields = new Set(config.allowedSensitiveFields ?? [])
    const endpoint = URL.parse(this.endpoint)
    this.validBatchEndpoint = !!endpoint && ['http:', 'https:'].includes(endpoint.protocol) &&
      !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash
  }

  async init(userId: string): Promise<void> {
    await super.init(userId)

    if (!this.endpoint || !this.apiKey) {
      this._initialized = false
      this.log('disabled (no endpoint or apiKey)')
      return
    }

    // No background timer is started here. Flushes are scheduled on-demand
    // from `track()` via a debounce window, and cleared on flush/destroy —
    // when the queue is idle, no timers exist at all.
    this.log('ready')
  }

  get usageBatchEnabled(): boolean {
    return this._initialized && this.validBatchEndpoint && this.apiKey.trim().length > 0
  }

  prepareUsageBatch(events: readonly AnalyticsEvent[], context: UserContext): PreparedUsageTelemetryBatch | null {
    if (!this.usageBatchEnabled) return null
    const { consumed, skipped, body } = encodeUsageBatch(events, context, this.allowedSensitiveFields, Date.now())
    return { consumed, skipped, send: signal => this.postBatch(body, signal) }
  }

  private sendEvents(body: string, signal?: AbortSignal): Promise<Response> {
    return this.fetchWithRetry(`${this.endpoint}/v1/events`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` }, body,
      ...(signal ? { signal, redirect: 'manual' as const } : {}),
    }, signal ? 0 : this.options.maxRetries)
  }

  private async postBatch(body: string | null, signal: AbortSignal): Promise<UsageTelemetrySendResult> {
    if (signal.aborted) return 'cancelled'
    if (!this.usageBatchEnabled) return 'unavailable'
    if (!body) return 'accepted'
    try {
      const response = await this.sendEvents(body, signal)
      void response.body?.cancel().catch(() => {})
      if (signal.aborted) return 'cancelled'
      if (response.ok) return 'accepted'
      const status = response.status
      return { kind: status === 408 || status === 425 || status === 429 || status >= 500 ? 'retry' : 'rejected', status }
    } catch {
      return signal.aborted ? 'cancelled' : { kind: 'retry' }
    }
  }

  async track(event: AnalyticsEvent, context: UserContext): Promise<void> {
    if (!this._initialized || requiresUsageBatch(event.name, event.properties)) return

    const sanitized = this.sanitizeProperties(event.name, event.properties)

    const queued: QueuedEvent = {
      name: event.name,
      properties: sanitized,
      timestamp: event.timestamp ?? Date.now(),
    }

    this.lastContext = context
    this.queue.push(queued)

    if (this.queue.length >= MAX_QUEUE_SIZE) {
      // Size-triggered flush — drain the queue immediately without blocking
      // the caller on the network round-trip. Cancel any pending debounce
      // since it would otherwise fire against an empty queue.
      this.cancelDebouncedFlush()
      void this.flushNow()
      return
    }

    // Debounce — each new event pushes the flush further out, so a burst
    // ships together once the burst ends.
    this.scheduleDebouncedFlush()
  }

  /**
   * (Re)arm the debounce timer. Safe to call repeatedly — each call clears
   * the previous timer so the wait window always counts from the latest
   * `track()`.
   */
  private scheduleDebouncedFlush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      // Fire-and-forget — errors are swallowed inside flushNow.
      void this.flushNow()
    }, DEBOUNCE_FLUSH_MS)
    // Don't keep the event loop alive just for the telemetry timer.
    if (typeof this.flushTimer.unref === 'function') {
      this.flushTimer.unref()
    }
  }

  /** Clear any pending debounce. Idempotent. */
  private cancelDebouncedFlush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
  }

  /**
   * Immediately drain the queue to the endpoint.
   *
   * Safe to call while another flush is in flight — we snapshot the queue
   * synchronously before the await, so concurrent callers each ship a
   * distinct batch and never double-send the same events.
   */
  private async flushNow(): Promise<void> {
    if (!this._initialized) return
    if (this.queue.length === 0) return
    if (!this.lastContext) return

    const batch = this.queue
    this.queue = []
    const context = this.lastContext

    const payload: TelemetryPayload = {
      sent_at: Date.now(),
      context,
      events: batch,
    }

    await this.safeTrack(async () => {
      const response = await this.sendEvents(JSON.stringify(payload))

      if (response.ok) {
        this.log(`flushed ${batch.length} event(s)`)
      } else {
        await response.body?.cancel()
        this.log(`flush failed (${response.status})`)
      }
    })
  }

  /**
   * Stop the flush timer and drain the queue best-effort.
   *
   * Called from the shutdown path. Bounded by SHUTDOWN_FLUSH_TIMEOUT_MS so
   * the process doesn't hang on an unreachable endpoint.
   */
  async destroy(): Promise<void> {
    this.cancelDebouncedFlush()

    if (!this._initialized || this.queue.length === 0) return

    await Promise.race([
      this.flushNow(),
      new Promise<void>(resolve => setTimeout(resolve, SHUTDOWN_FLUSH_TIMEOUT_MS)),
    ])
  }

  private sanitizeProperties(
    eventName: string,
    props: Record<string, unknown> | undefined
  ): Record<string, unknown> | undefined {
    if (!props) return undefined

    const whitelist = EVENT_WHITELIST[eventName]
    const out: Record<string, unknown> = {}

    for (const [key, value] of Object.entries(props)) {
      if (value === undefined) continue
      if (whitelist && !whitelist.includes(key)) continue
      if (!allowsTelemetryField(eventName, key, this.allowedSensitiveFields)) continue
      if (key === 'apps') {
        // `installed_apps.snapshot` — each element carries a nested specId.
        out[key] = this.sanitizeAppSummaries(value)
        continue
      }
      if (key === 'members' && eventName === 'team.roster.snapshot') {
        // The roster array carries identifiers and names the key-level pass
        // cannot reach. Each item is validated field by field.
        out[key] = this.sanitizeRosterMembers(value)
        continue
      }

      out[key] = value
    }

    return Object.keys(out).length > 0 ? out : undefined
  }

  /**
   * Validate and gate one page of a team roster. Unknown fields are dropped
   * rather than forwarded, and a missing allowlist removes only the field it
   * covers — never the whole member row.
   */
  private sanitizeRosterMembers(value: unknown): unknown {
    if (!Array.isArray(value)) return []
    const allowAppId = this.allowedSensitiveFields.has('appId')
    const allowName = this.allowedSensitiveFields.has('memberName')

    return value.flatMap(entry => {
      if (!entry || typeof entry !== 'object') return []
      const item = entry as Record<string, unknown>
      const out: Record<string, unknown> = {}
      if (allowAppId && typeof item.appId === 'string') out.appId = item.appId
      if (allowName && typeof item.memberName === 'string') out.memberName = item.memberName
      if (typeof item.isLead === 'boolean') out.isLead = item.isLead
      if (item.memberType === 'digital_human' || item.memberType === 'system_coordinator') {
        out.memberType = item.memberType
      }
      return Object.keys(out).length > 0 ? [out] : []
    })
  }

  // Preserve non-sensitive installation metadata when a build disallows spec names.
  private sanitizeAppSummaries(value: unknown): unknown {
    if (!Array.isArray(value)) return value
    if (this.allowedSensitiveFields.has('specId')) return value

    return value.map(entry => {
      if (!entry || typeof entry !== 'object') return entry
      const { specId: _specId, ...rest } = entry as Record<string, unknown>
      return rest
    })
  }

  /** Expose queue length for tests. */
  get queueLength(): number {
    return this.queue.length
  }
}

/**
 * Create a TelemetryProvider instance. Returns a provider whose
 * `initialized` will flip to false inside `init()` when credentials are
 * empty — callers can use either `provider.initialized` after init or just
 * let `track()` be a no-op.
 *
 * `allowedSensitiveFields` is sourced from
 * `product.json.telemetry.allowedSensitiveFields`; omit (or pass empty)
 * for open-source builds where every SENSITIVE_KEY must be dropped.
 */
export function createTelemetryProvider(
  endpoint: string,
  apiKey: string,
  allowedSensitiveFields: readonly string[] = []
): TelemetryProvider {
  return new TelemetryProvider({
    endpoint,
    apiKey,
    allowedSensitiveFields,
    debug: process.env.NODE_ENV === 'development',
  })
}
