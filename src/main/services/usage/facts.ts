import type {
  ActivityOutcome, UsageChannel, UsageComponents, UsageEndedBy, UsageFeature, UsageInitiator, UsageTrigger, WorkKind,
} from '../../../shared/types/usage'
import type { EngineId } from '../../../shared/types/engine'
import type { EpochEndReason, EpochOutcome } from '../../../shared/apps/team-types'

export interface UsageDimension { key: string; name?: string; deleted?: boolean; formal?: boolean; localOnly?: boolean }

export interface UsageContext {
  workKind: WorkKind | null
  feature?: UsageFeature
  trigger: UsageTrigger
  initiator: UsageInitiator
  channel: UsageChannel
  app?: UsageDimension
  team?: UsageDimension
  workspace?: UsageDimension
  conversationId?: string
  conversationName?: string
  taskName?: string
  ownerNodeId?: string
  runId?: string
  teamTaskId?: string
  epochId?: string
  setupId?: string
  parentActivityId?: string
  parentActivityIsRun?: boolean
  rootActivityId?: string
  rootActivityIsRun?: boolean
  parentExecutionId?: string
}

export interface UsageIdentity {
  sourceRun?: string
  sourceSeq?: number
  telemetry?: import('./telemetry-contract').UsageTelemetryStamp
  activityId?: string
  segmentId?: string
  requestId?: string
  attempt?: number
  dispatch?: number
  toolCallId?: string
}

export type ModelOutcome = 'succeeded' | 'failed' | 'cancelled' | 'unknown'
export type ToolOutcome = ModelOutcome | 'rejected'
export type IntervalKind = 'queue' | 'ask_user' | 'decision_wait' | 'elicitation' | 'retry_backoff' | 'session_setup'
export interface UsageInterval { startedAt: number; endedAt: number }
export interface ModelMeasurement {
  authority: 'sdk' | 'router' | 'engine_stream'
  route?: 'direct' | 'routed'
  inputProfile?: import('../../../shared/types/usage').UsageInputProfile
  model: UsageDimension
  responseModel?: UsageDimension
  source?: UsageDimension
  groupId?: string
  provider?: string
  engine?: EngineId
  purpose?: string
  retryReason?: string
  retryLayer?: 'transport' | 'loop'
  rawRetryAttempt?: number
  dispatchReason?: string
  requestIdSource?: 'sdk_header' | 'router_minted'
  startedAt: number | null
  firstByteAt?: number | null
  firstTokenAt: number | null
  endedAt: number
  outcome: ModelOutcome
  httpStatus?: number
  errorKind?: string
  stopReason?: string
  reasoningEffort?: string
  retriesExhausted?: boolean
  providerRequestId?: string
  providerIdPlaceholder?: boolean
  estimatorMethod?: string
  usage: UsageComponents
}

interface FactPayloads {
  activity_started: { acceptedAt: number; executionId?: string; appVersion?: string; platform?: string; arch?: string }
  activity_resumed: { acceptedAt: number; executionId: string }
  activity_ended: { executionId: string; outcome: ActivityOutcome; endedBy: UsageEndedBy; reasonCode?: string; synthetic?: boolean }
  segment_started: { executionId: string; engine: EngineId; engineVersion?: string; provenance: 'new' | 'resumed' | 'recovered' }
  segment_ended: { endedBy: UsageEndedBy; synthetic?: boolean }
  activity_linked: { conversationId: string; messageId: string }
  model_attempt: ModelMeasurement
  model_dispatch: ModelMeasurement
  tool_call: {
    sourceRef?: string; resultTokens?: number
    tool: UsageDimension; toolKind: 'builtin' | 'mcp'; mcpServer?: UsageDimension
    ownership: 'halo_builtin' | 'user_configured' | 'unknown'
    outcome: ToolOutcome; rejectStage?: string; decisionSource?: string; errorClass?: string
    requestedAt: number; startedAt: number | null; endedAt: number; waitMs?: number
    excludedFromTotal: boolean; parentToolCallId?: string; backgroundTaskId?: string
  }
  skill_load: {
    sourceRef?: string; resultTokens?: number
    skill: UsageDimension; scope: string; entryMode: 'user_command' | 'agent_tool' | 'engine_auto'
    outcome: 'loaded' | 'failed' | 'denied' | 'not_found'
  }
  file_change: { fileKey: string; added: number | null; removed: number | null; method: 'write' | 'edit' | 'patch' }
  interval: UsageInterval & { intervalKind: IntervalKind; blocking: boolean }
  decision_opened: { decisionId: string; questionCount: number }
  decision_closed: { decisionId: string; closeReason: 'answered' | 'expired' | 'cancelled' | 'superseded'; firstAnsweredAt?: number }
  trigger: { trigger: UsageTrigger; decision: 'accepted' | 'rejected' | 'skipped' | 'merged'; reasonCode?: string }
  mid_turn_input: { disposition: 'merged' | 'queued' | 'dropped' | 'new_activity' }
  delivery: { deliveryId: string; channelType: string; state: 'requested' | 'accepted' | 'delivered' | 'failed' | 'unknown'; ms?: number }
  app_state_changed: { from: string; to: string }
  team_task: { teamTaskId: string; epochId?: string; status: string; assigneeAppId?: string }
  epoch_ended: { epochId: string; endReason: EpochEndReason; outcome: EpochOutcome | null }
  model_fallback: { fromModel: string; toModel: string; reason?: string; httpStatus?: number }
  compaction: { reason?: string; contextBefore?: number; contextAfter?: number; usageIncludedInParent?: boolean }
  usage_observation: { scope: 'turn' | 'execution' | 'message'; cumulative: UsageComponents }
  mcp_server_status: { server: UsageDimension; status: 'connected' | 'failed' | 'disconnected'; errorClass?: string; connectMs?: number }
  toolset_changed: { added: number; removed: number; reason: 'open' | 'close' | 'refresh' }
  background_task: { taskId: string; outcome: ToolOutcome; exitCode?: number; reason?: string; startedAt?: number; endedAt?: number; timedOut?: boolean }
  recording_gap: { reason: string; from: number; to: number; knownLost: number | null }
}

export type UsageFactKind = keyof FactPayloads
export type UsageFact<K extends UsageFactKind = UsageFactKind> = {
  [T in K]: UsageIdentity & {
    eventId: string
    kind: T
    v: number
    occurredAt: number
    observedAt: number
    tzOffsetMin: number
    timeZone?: string
    context?: UsageContext
    payload: FactPayloads[T]
  }
}[K]

export type UsageFactInput<K extends UsageFactKind> = UsageIdentity & {
  kind: K
  eventId: string
  occurredAt?: number
  context?: UsageContext
  payload: FactPayloads[K]
}

let localZone: { name: string; env: string | undefined; offset: number; checkedAt: number } | undefined

function captureTimeZone(now: number) {
  const env = process.env.TZ
  const offset = new Date(now).getTimezoneOffset()
  if (!localZone || localZone.env !== env || localZone.offset !== offset || Math.abs(now - localZone.checkedAt) >= 60_000) {
    localZone = { name: Intl.DateTimeFormat().resolvedOptions().timeZone, env, offset, checkedAt: now }
  }
  return localZone.name
}

export function materializeFact<K extends UsageFactKind>(input: UsageFactInput<K>, now = Date.now(), timeZone?: string): UsageFact<K> {
  const occurredAt = input.occurredAt ?? now
  return { ...input, occurredAt, observedAt: now, v: 1, tzOffsetMin: -new Date(occurredAt).getTimezoneOffset(),
    ...(input.kind === 'segment_started' || input.kind === 'recording_gap' ? { timeZone: timeZone ?? captureTimeZone(now) } : {}) } as UsageFact<K>
}
