import { createHash } from 'node:crypto'
import { USAGE_FORMAT_VERSION } from '../../../shared/types/usage'
import {
  AnalyticsEvents, USAGE_BATCH_EVENTS,
  type AnalyticsEvent, type AnalyticsEventName, type PreparedUsageTelemetryBatch,
} from '../analytics'
import { decodeFact, type UsageDatabase } from './ledger/database'
import type { UsageFact, UsageFactKind } from './facts'

const INITIAL_DELAY_MS = 5 * 60_000
const TICK_MS = 60_000
const MAX_BACKOFF_MS = 30 * TICK_MS
const MAX_FACT_AGE_MS = 7 * 86_400_000
const BATCHES_PER_TICK = 10
const CURSOR_KEY = 'telemetry_cursor_seq'
const SKIPPED_KEY = 'telemetry_skipped'
const eventNames: Partial<Record<UsageFactKind, AnalyticsEventName>> = {
  activity_started: AnalyticsEvents.ACTIVITY_STARTED,
  activity_ended: AnalyticsEvents.ACTIVITY_ENDED,
  segment_ended: AnalyticsEvents.SEGMENT_ENDED,
  model_attempt: AnalyticsEvents.LLM_INVOCATION,
  model_dispatch: AnalyticsEvents.LLM_INVOCATION,
  model_fallback: AnalyticsEvents.LLM_FALLBACK,
  compaction: AnalyticsEvents.CONTEXT_COMPACTION,
  tool_call: AnalyticsEvents.TOOL_CALL,
  skill_load: AnalyticsEvents.SKILL_LOAD,
  file_change: AnalyticsEvents.FILE_CHANGE,
  mcp_server_status: AnalyticsEvents.MCP_CONNECT,
  trigger: AnalyticsEvents.TRIGGER_DECISION,
  decision_opened: AnalyticsEvents.DECISION_OPENED,
  decision_closed: AnalyticsEvents.DECISION_CLOSED,
  interval: AnalyticsEvents.ACTIVITY_INTERVAL,
  team_task: AnalyticsEvents.TEAM_TASK_STATUS,
  epoch_ended: AnalyticsEvents.TEAM_RUN_ENDED,
  delivery: AnalyticsEvents.MESSAGE_DELIVERY,
  app_state_changed: AnalyticsEvents.APP_STATE_CHANGED,
  recording_gap: AnalyticsEvents.USAGE_RECORDING_GAP,
}

type FactRow = Parameters<typeof decodeFact>[0] & {
  counted: number | null
  sdk_payload: string | null
  sdk_context: string | null
  model_activity: string | null
  model_segment: string | null
  final_dispatch: number
}

function decodeTelemetryFact(row: FactRow): UsageFact | null {
  if (!Object.hasOwn(eventNames, row.kind) || row.v !== USAGE_FORMAT_VERSION || row.counted === 0) return null
  const fact = decodeFact(row)
  if (fact.kind !== 'model_dispatch' || !row.sdk_payload) return fact
  const sdk: UsageFact<'model_attempt'>['payload'] = JSON.parse(row.sdk_payload)
  fact.activityId ??= row.model_activity ?? undefined
  fact.segmentId ??= row.model_segment ?? undefined
  if (!fact.context && row.sdk_context) fact.context = JSON.parse(row.sdk_context)
  const payload = fact.payload
  payload.engine ??= sdk.engine
  payload.purpose = sdk.purpose
  payload.retryReason = sdk.retryReason
  payload.retryLayer = sdk.retryLayer
  payload.rawRetryAttempt = sdk.rawRetryAttempt
  payload.reasoningEffort = sdk.reasoningEffort
  // The SDK sees only the final response, not intermediate failovers or resends.
  if (row.final_dispatch) {
    payload.responseModel ??= sdk.responseModel
    payload.stopReason ??= sdk.stopReason
    payload.retriesExhausted = sdk.retriesExhausted
    payload.firstTokenAt ??= sdk.firstTokenAt
  }
  return fact
}

export interface UsageTelemetryRow {
  seq: number
  fact: UsageFact | null
}

export interface UsageTelemetryPage {
  cursor: number
  rows: readonly UsageTelemetryRow[]
}

export interface UsageTelemetryUploaderDeps {
  enabled(): boolean
  isIdle(): boolean
  read(): UsageTelemetryPage | null
  checkpoint(page: UsageTelemetryPage, seq: number, skipped: number): void
  prepareBatch(events: readonly AnalyticsEvent[]): PreparedUsageTelemetryBatch | null
  now?: () => number
}

function metadataCount(value: string | null): number {
  const count = Number(value)
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid usage telemetry checkpoint')
  return count
}

export function usageTelemetryLedger(db: UsageDatabase): Pick<UsageTelemetryUploaderDeps, 'read' | 'checkpoint'> {
  const checkpoints = new WeakMap<UsageTelemetryPage, (seq: number, skipped: number) => void>()
  return {
    read() {
      const status = db.status()
      if (status.recording !== 'on' || status.rebuilding || !db.writable) return null
      const connection = db.open()
      const cursor = metadataCount(db.getMeta(CURSOR_KEY))
      // Keep every ordinal in the page, even when the dashboard counts a dispatch on another page instead.
      const rows = connection.prepare(`SELECT f.*, m.counted, m.activity_id AS model_activity, m.segment_id AS model_segment,
          sdk.payload AS sdk_payload, sdk.context AS sdk_context,
          sdk.seq IS NOT NULL AND NOT EXISTS (SELECT 1 FROM p_model later WHERE later.request_id = m.request_id
            AND later.attempt = m.attempt AND later.dispatch > m.dispatch) AS final_dispatch
        FROM fact f LEFT JOIN p_model m ON m.seq = f.seq
        LEFT JOIN p_model a ON m.dispatch > 0 AND a.request_id = m.request_id AND a.attempt = m.attempt AND a.dispatch = 0
        LEFT JOIN fact sdk ON sdk.seq = a.seq
        WHERE f.seq > ? ORDER BY f.seq LIMIT ?`).all(cursor, USAGE_BATCH_EVENTS) as FactRow[]
      const page: UsageTelemetryPage = { cursor, rows: rows.map(row => {
        try { return { seq: row.seq, fact: decodeTelemetryFact(row) } } catch {
          console.warn('[UsageTelemetry] Ignored unreadable fact', { seq: row.seq })
          return { seq: row.seq, fact: null }
        }
      }) }
      checkpoints.set(page, (seq, skipped) => {
        if (!connection.open || !db.writable) return
        connection.transaction(() => {
          if (metadataCount(db.getMeta(CURSOR_KEY)) !== cursor) return
          if (skipped) db.setMeta(SKIPPED_KEY, metadataCount(db.getMeta(SKIPPED_KEY)) + skipped)
          db.setMeta(CURSOR_KEY, seq)
        })()
      })
      return page
    },
    checkpoint(page, seq, skipped) {
      const commit = checkpoints.get(page)
      checkpoints.delete(page)
      commit?.(seq, skipped)
    },
  }
}

function duration(startedAt: number | null, endedAt: number | null): number | undefined {
  return startedAt !== null && endedAt !== null && endedAt >= startedAt ? endedAt - startedAt : undefined
}

const sources = { space_chat: 'agent', human_chat: 'app-chat', team: 'app-chat', automation: 'app-run',
  consolidation: 'consolidation', connection_test: 'connection_test' }

export function usageFactEvent(fact: UsageFact): AnalyticsEvent | null {
  const name = eventNames[fact.kind]
  if (!name || fact.v !== USAGE_FORMAT_VERSION) return null
  const context = fact.context
  if ((fact.kind === 'activity_started' || fact.kind === 'activity_ended') && context?.runId &&
      (context.workKind === 'automation' || context.workKind === 'team')) return null
  if (fact.kind === 'mcp_server_status' && (fact.eventId.startsWith('mcp-probe:') || context?.feature === 'mcp_test')) return null
  // A late first dispatch replaces the SDK observation under the same receiver key.
  const eventId = fact.kind === 'model_dispatch' && fact.dispatch === 1 && fact.payload.requestIdSource === 'sdk_header'
    ? `ma:${fact.requestId}#${fact.attempt}` : fact.eventId
  const props: Record<string, unknown> = {
    eventId: createHash('sha256').update(eventId).digest('hex'),
    v: fact.v, occurredAt: fact.occurredAt, tzOffsetMin: fact.tzOffsetMin,
    toolCallId: fact.toolCallId ? createHash('sha256').update(`${fact.activityId}:${fact.toolCallId}`).digest('hex') : undefined,
    spaceId: context?.workspace?.key, conversationId: context?.conversationId, runId: context?.runId,
    epochId: context?.epochId, teamTaskId: context?.teamTaskId,
    ownerNodeId: context?.ownerNodeId, activityId: fact.activityId, segmentId: fact.segmentId,
    requestId: fact.requestId, attempt: fact.attempt, dispatch: fact.dispatch, workKind: context?.workKind,
    feature: context?.feature, trigger: context?.trigger, initiator: context?.initiator, channel: context?.channel,
    appId: context?.app?.key, teamId: context?.team?.key,
  }
  switch (fact.kind) {
    case 'activity_started': {
      const { appVersion, platform, arch } = fact.payload
      Object.assign(props, { appVersion, platform, arch, conversationName: context?.conversationName })
      break
    }
    case 'activity_ended': {
      const { outcome, endedBy, synthetic } = fact.payload
      Object.assign(props, { outcome, endedBy, synthetic })
      break
    }
    case 'segment_ended': {
      const { endedBy, synthetic } = fact.payload
      Object.assign(props, { endedBy, synthetic })
      break
    }
    case 'model_attempt':
    case 'model_dispatch': {
      const { model, responseModel, source, engine, provider, purpose, retryReason, retryLayer, rawRetryAttempt,
        dispatchReason, requestIdSource, stopReason, httpStatus, errorKind, retriesExhausted, startedAt, endedAt, firstTokenAt,
        outcome, reasoningEffort, estimatorMethod, usage } = fact.payload
      Object.assign(props, {
        modelName: model?.name ?? model?.key, responseModel: responseModel?.name ?? responseModel?.key,
        source: context?.workKind ? sources[context.workKind] : undefined,
        status: outcome === 'succeeded' ? 'ok' : outcome === 'failed' ? 'error' : outcome,
        sourceName: source?.name, engine, modelProvider: provider, purpose, retryReason, retryLayer, rawRetryAttempt, dispatchReason,
        requestIdSource, stopReason, httpStatus, errorCode: errorKind, retriesExhausted, outcome, reasoningEffort, estimatorMethod,
        durationMs: duration(startedAt, endedAt), firstTokenMs: duration(startedAt, firstTokenAt), inputInclusive: usage?.inputInclusive,
      })
      for (const key of ['input', 'output', 'cacheRead', 'cacheCreation', 'reasoning'] as const) {
        props[`${key}Tokens`] = usage?.[key]?.value
        props[`${key}Q`] = usage?.[key]?.quality
      }
      break
    }
    case 'model_fallback': {
      const { fromModel, toModel, reason, httpStatus } = fact.payload
      Object.assign(props, { modelName: fromModel, responseModel: toModel, fallbackReason: reason, httpStatus })
      break
    }
    case 'compaction': {
      const { reason, contextBefore, contextAfter } = fact.payload
      Object.assign(props, { compactionReason: reason, contextBefore, contextAfter })
      break
    }
    case 'tool_call': {
      const { tool, toolKind, ownership, mcpServer, outcome, rejectStage, decisionSource, errorClass,
        startedAt, endedAt, waitMs, excludedFromTotal, backgroundTaskId } = fact.payload
      Object.assign(props, { toolKind, ownership, toolOutcome: outcome, rejectStage, decisionSource, errorClass,
        waitMs, durationMs: duration(startedAt, endedAt), excludedFromTotal, background: Boolean(backgroundTaskId) })
      if (toolKind === 'builtin') props.toolName = tool?.key
      else {
        const toolName = tool?.name ?? tool?.key
        const prefix = `mcp__${mcpServer?.key}__`
        props.mcpId = mcpServer?.name ?? mcpServer?.key
        props.mcpToolName = toolName?.startsWith(prefix) ? toolName.slice(prefix.length) : toolName
      }
      break
    }
    case 'skill_load': {
      const { skill, scope, entryMode, outcome } = fact.payload
      Object.assign(props, { skillId: skill?.name ?? skill?.key, skillScope: scope, entryMode, skillOutcome: outcome })
      break
    }
    case 'file_change': {
      const { added, removed, method } = fact.payload
      Object.assign(props, { linesAdded: added, linesRemoved: removed, method })
      break
    }
    case 'mcp_server_status': {
      const { server, status, connectMs, errorClass } = fact.payload
      Object.assign(props, { scene: 'runtime', mcpId: server?.name ?? server?.key, status, connectMs, errorClass })
      break
    }
    case 'trigger': Object.assign(props, { trigger: fact.payload.trigger, triggerDecision: fact.payload.decision, reasonCode: fact.payload.reasonCode }); break
    case 'app_state_changed': Object.assign(props, { fromState: fact.payload.from, toState: fact.payload.to }); break
    case 'decision_opened': Object.assign(props, { decisionId: fact.payload.decisionId, questionCount: fact.payload.questionCount }); break
    case 'decision_closed': Object.assign(props, { decisionId: fact.payload.decisionId, closeReason: fact.payload.closeReason }); break
    case 'interval': {
      const { intervalKind, blocking, startedAt, endedAt } = fact.payload
      Object.assign(props, { intervalKind, blocking, durationMs: duration(startedAt, endedAt) })
      break
    }
    case 'team_task': {
      const { teamTaskId, epochId, status, assigneeAppId } = fact.payload
      Object.assign(props, { teamTaskId, epochId: epochId ?? context?.epochId, taskStatus: status, assigneeAppId, taskName: context?.taskName })
      break
    }
    case 'epoch_ended': Object.assign(props, { epochId: fact.payload.epochId, epochOutcome: fact.payload.outcome, endReason: fact.payload.endReason }); break
    case 'delivery': {
      const { deliveryId, state, channelType, ms } = fact.payload
      Object.assign(props, { deliveryId, deliveryState: state, channelType, durationMs: ms })
      break
    }
    case 'recording_gap': {
      const { reason, from, to, knownLost } = fact.payload
      Object.assign(props, { gapReason: reason, knownLost, durationMs: duration(from, to) })
      break
    }
  }
  return { name, properties: props, timestamp: fact.occurredAt }
}

export function createUsageTelemetryUploader(deps: UsageTelemetryUploaderDeps) {
  const now = deps.now ?? Date.now
  let timer: NodeJS.Timeout | undefined
  let controller: AbortController | undefined
  let stopped = false
  let backoffMs = 0
  let resumeAt = 0
  let rejected = false

  function backoff(reason: 'retry' | 'ledger', status?: number) {
    backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs ? 2 * backoffMs : TICK_MS)
    resumeAt = now() + backoffMs
    console.warn('[UsageTelemetry] Batch retained for retry', { reason, status, backoffMs })
  }

  async function tick(): Promise<void> {
    if (stopped || rejected || controller || now() < resumeAt) return
    const running = new AbortController()
    let through = 0
    let accepted = 0
    let expiredCount = 0
    controller = running
    try {
      for (let batch = 0; batch < BATCHES_PER_TICK; batch++) {
        if (running.signal.aborted || !deps.enabled() || !deps.isIdle()) break
        const page = deps.read()
        if (!page?.rows.length) break
        const earliest = now() - MAX_FACT_AGE_MS
        const events: AnalyticsEvent[] = []
        const checkpoints: { seq: number; skipped: number }[] = [{ seq: page.cursor, skipped: 0 }]
        for (const row of page.rows) {
          const expired = row.fact !== null && row.fact.occurredAt < earliest
          const event = row.fact && !expired ? usageFactEvent(row.fact) : null
          if (event) {
            events.push(event)
            checkpoints.push({ seq: row.seq, skipped: checkpoints.at(-1)!.skipped })
          } else {
            const checkpoint = checkpoints.at(-1)!
            checkpoint.seq = row.seq
            if (expired) checkpoint.skipped++
          }
        }
        if (!events.length) {
          const [{ seq, skipped }] = checkpoints
          deps.checkpoint(page, seq, skipped)
          through = seq
          expiredCount += skipped
          continue
        }
        const prepared = deps.prepareBatch(events)
        if (!prepared || running.signal.aborted || !deps.enabled() || !deps.isIdle()) break
        const next = checkpoints[prepared.consumed]
        if (prepared.consumed < 1 || !next) throw new Error('Invalid telemetry batch checkpoint')
        const result = await prepared.send(running.signal)
        if (running.signal.aborted || !deps.enabled() || result === 'cancelled' || result === 'unavailable') break
        if (result === 'accepted') {
          if (prepared.skipped) console.warn('[UsageTelemetry] Skipped invalid or oversized usage events', { count: prepared.skipped, through: next.seq })
          deps.checkpoint(page, next.seq, next.skipped + prepared.skipped)
          through = next.seq
          expiredCount += next.skipped
          accepted += prepared.consumed - prepared.skipped
          backoffMs = 0
          resumeAt = 0
        } else if (result.kind === 'retry') {
          backoff('retry', result.status)
          break
        } else {
          rejected = true
          console.warn('[UsageTelemetry] Receiver rejected batch; upload paused until restart', { status: result.status })
          break
        }
      }
    } catch {
      if (!running.signal.aborted) backoff('ledger')
    } finally {
      if (controller === running) controller = undefined
      if (expiredCount) console.warn('[UsageTelemetry] Skipped records older than seven days', { through, accepted, expiredCount })
      else if (through) console.log('[UsageTelemetry] Upload progress', { through, accepted })
    }
  }

  function schedule(delay: number): void {
    timer = setTimeout(() => {
      timer = undefined
      void tick().finally(() => {
        if (!stopped && !rejected) schedule(TICK_MS)
      })
    }, delay).unref()
  }

  function cancel(): void {
    controller?.abort()
  }

  return {
    start() { if (!timer && !controller && !stopped && deps.enabled()) schedule(INITIAL_DELAY_MS) },
    cancel,
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = undefined
      cancel()
    },
    tick,
  }
}
