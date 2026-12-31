import { randomUUID } from 'node:crypto'
import { projectInputProfile, sourceRefPattern } from './usage-profile'
import { ALL_BUILTIN_TOOLS } from '../../../../shared/apps/capability-policy'
import { ENGINE_IDS } from '../../../../shared/types/engine'
import { USAGE_FORMAT_VERSION } from '../../../../shared/types/usage'
import { AnalyticsEvents as events, type AnalyticsEvent, type UserContext } from '../types'
import { allowsTelemetryField } from './telemetry-fields'

export const USAGE_BATCH_EVENTS = 200
export const USAGE_BATCH_BYTES = 256 * 1024

const commonFields = new Set([
  'eventId', 'v', 'occurredAt', 'tzOffsetMin', 'ownerNodeId', 'activityId', 'segmentId', 'requestId', 'attempt', 'dispatch',
  'workKind', 'feature', 'trigger', 'initiator', 'channel', 'appId', 'teamId', 'spaceId', 'conversationId', 'runId',
  'epochId', 'teamTaskId', 'toolCallId',
])
const fields: Record<string, readonly string[]> = {
  [events.USAGE_INPUT_PROFILE]: ['boundary'],
  [events.ACTIVITY_STARTED]: ['appVersion', 'platform', 'arch', 'conversationName'],
  [events.ACTIVITY_ENDED]: ['outcome', 'endedBy', 'synthetic'],
  [events.SEGMENT_ENDED]: ['endedBy', 'synthetic'],
  [events.LLM_INVOCATION]: [
    'source', 'status', 'modelName', 'responseModel', 'sourceName', 'engine', 'modelProvider', 'purpose', 'retryReason', 'retryLayer',
    'rawRetryAttempt', 'dispatchReason', 'requestIdSource', 'stopReason', 'httpStatus', 'errorCode', 'retriesExhausted', 'outcome',
    'reasoningEffort', 'estimatorMethod', 'durationMs', 'firstTokenMs', 'inputInclusive', 'inputTokens', 'outputTokens',
    'cacheReadTokens', 'cacheCreationTokens', 'reasoningTokens', 'inputQ', 'outputQ', 'cacheReadQ', 'cacheCreationQ', 'reasoningQ',
  ],
  [events.LLM_FALLBACK]: ['modelName', 'responseModel', 'fallbackReason', 'httpStatus'],
  [events.CONTEXT_COMPACTION]: ['compactionReason', 'contextBefore', 'contextAfter'],
  [events.TOOL_CALL]: ['toolKind', 'ownership', 'toolOutcome', 'rejectStage', 'decisionSource', 'errorClass', 'waitMs',
    'durationMs', 'excludedFromTotal', 'background', 'toolName', 'mcpId', 'mcpToolName'],
  [events.SKILL_LOAD]: ['skillId', 'skillScope', 'entryMode', 'skillOutcome'],
  [events.FILE_CHANGE]: ['linesAdded', 'linesRemoved', 'method'],
  [events.MCP_CONNECT]: ['mcpId', 'status', 'scene', 'connectMs', 'errorClass'],
  [events.TRIGGER_DECISION]: ['triggerDecision', 'reasonCode'],
  [events.APP_STATE_CHANGED]: ['fromState', 'toState'],
  [events.DECISION_OPENED]: ['decisionId', 'questionCount'],
  [events.DECISION_CLOSED]: ['decisionId', 'closeReason'],
  [events.ACTIVITY_INTERVAL]: ['intervalKind', 'blocking', 'durationMs'],
  [events.TEAM_TASK_STATUS]: ['taskStatus', 'assigneeAppId', 'taskName'],
  [events.TEAM_RUN_ENDED]: ['epochOutcome', 'endReason'],
  [events.MESSAGE_DELIVERY]: ['deliveryId', 'deliveryState', 'channelType', 'durationMs'],
  [events.USAGE_RECORDING_GAP]: ['gapReason', 'knownLost', 'durationMs'],
}

export function requiresUsageBatch(name: string, properties?: Record<string, unknown>): boolean {
  if (name === events.MCP_CONNECT) return properties?.scene === 'runtime'
  return Object.hasOwn(fields, name) || name === 'usage.fact' || name === 'tool.usage_summary'
}

const NUMBER_FIELDS = new Set([
  'v', 'occurredAt', 'tzOffsetMin', 'attempt', 'dispatch', 'waitMs',
  'rawRetryAttempt', 'httpStatus', 'durationMs', 'firstTokenMs', 'inputTokens',
  'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'reasoningTokens', 'linesAdded', 'linesRemoved',
  'questionCount', 'knownLost', 'connectMs', 'contextBefore', 'contextAfter', 'revision', 'normalizationVersion',
  'totalTokens', 'estimatedTokens', 'providerTotalTokens', 'unsettledInput', 'unsettledOutput', 'from', 'to',
])
const BOOLEAN_FIELDS = new Set(['inputIncludesCacheRead', 'inputIncludesCacheCreation', 'outputIncludesReasoning', 'unsplittable', 'synthetic', 'retriesExhausted', 'inputInclusive', 'background', 'excludedFromTotal', 'blocking'])
const SENSITIVE_NAMES = new Set(['modelName', 'responseModel', 'sourceName', 'mcpId', 'mcpToolName', 'skillId', 'conversationName', 'taskName'])
const ID_FIELDS = new Set(['requestId', 'activityId', 'segmentId', 'ownerNodeId', 'appId', 'teamId', 'spaceId', 'conversationId',
  'runId', 'epochId', 'teamTaskId', 'decisionId', 'deliveryId', 'assigneeAppId', 'rootActivityId', 'parentActivityId', 'parentExecutionId'])
const QUALITY = ['reported', 'estimated', 'zero_filled', 'absent']
const OUTCOME = ['succeeded', 'failed', 'cancelled', 'unknown', 'skipped', 'never_ran']
const APP_STATES = ['active', 'paused', 'error', 'needs_login', 'waiting_user', 'uninstalled']
const ENUMS: Record<string, readonly string[]> = {
  source: ['agent', 'app-chat', 'app-run', 'consolidation', 'connection_test'],
  authority: ['sdk', 'router', 'engine_stream'], boundary: ['engine', 'dispatch'], route: ['direct', 'routed'],
  coverage: ['complete', 'partial', 'none'], providerTotalQ: QUALITY,
  protocol: ['anthropic', 'openai', 'responses', 'chat_completions', 'anthropic_passthrough', 'custom', 'kiro'],
  scene: ['runtime'], status: ['ok', 'error', 'cancelled', 'unknown', 'connected', 'failed', 'disconnected'],
  workKind: ['space_chat', 'human_chat', 'automation', 'team', 'consolidation', 'connection_test'],
  feature: ['knowledge_ask', 'code_review', 'team_setup', 'mcp_test', 'api_test'],
  trigger: ['user_message', 'manual', 'schedule', 'event', 'http', 'webhook', 'file', 'im_message', 'reminder',
    'conversation_send', 'periodic_check', 'escalation_followup', 'continue_followup', 'team_dispatch', 'system'],
  initiator: ['owner', 'colleague', 'guest', 'system', 'ai'],
  channel: ['desktop', 'remote_web', 'mobile', 'im', 'http', 'internal'],
  outcome: OUTCOME,
  endedBy: ['completed', 'user_stop', 'internal_stop', 'controller_stop', 'shutdown', 'timeout', 'max_turns', 'error', 'superseded'],
  platform: ['darwin', 'win32', 'linux'], arch: ['arm64', 'x64', 'ia32', 'arm'],
  engine: ENGINE_IDS,
  modelProvider: ['anthropic', 'openai', 'anthropic_passthrough', 'chat_completions', 'responses', 'kiro', 'groq', 'openrouter', 'requesty', 'orcarouter', 'deepseek', 'moonshot', 'zhipu', 'tencent', 'openai-codex', 'custom'],
  purpose: ['main', 'compaction', 'max_tokens_continuation', 'stop_hook_continue', 'open_work_check', 'completion_check', 'goal_change'],
  compactionReason: ['auto', 'manual', 'overflow'],
  retryReason: ['transport_error', 'timeout', 'rate_limit', 'overloaded', 'http_5xx', 'empty_response', 'context_overflow',
    'stream_incomplete', 'non_streaming_fallback', 'model_fallback', 'network', 'server_error', 'auth_error', 'invalid_response', 'tool_call_format', 'unreadable_tool_call', 'output_limit', 'reasoning_strip', 'image_input', 'unknown'],
  retryLayer: ['transport', 'loop'], dispatchReason: ['initial', 'failover', 'schema_inline_resend', 'forced_stream_resend', 'internal'],
  requestIdSource: ['sdk_header', 'router_minted'],
  stopReason: ['end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'stop', 'length', 'tool_calls', 'content_filter', 'refusal', 'completed', 'unknown'],
  errorCode: ['api_error', 'authentication_error', 'permission_error', 'rate_limit_error', 'overloaded_error', 'invalid_request_error', 'http_error', 'proxy_required', 'timeout', 'transport_error', 'response_error', 'stream_failure', 'missing_completion', 'upstream_error', 'invalid_response', 'empty_stream', 'truncated_tool', 'empty', 'stream-error', 'handler_error', 'unknown', 'cancelled',
    'authentication_failed', 'rate_limit', 'invalid_request', 'billing_error', 'server_error'],
  reasoningEffort: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'adaptive'],
  estimatorMethod: ['chars_x1.35', 'kiro_input'],
  inputQ: QUALITY, outputQ: QUALITY, cacheReadQ: QUALITY, cacheCreationQ: QUALITY, reasoningQ: QUALITY,
  toolName: [...ALL_BUILTIN_TOOLS, 'Agent', 'Task', 'CallTool', 'ToolSearch', 'Goal', 'Plan'], toolKind: ['builtin', 'mcp'],
  ownership: ['halo_builtin', 'user_configured', 'unknown'], toolOutcome: [...OUTCOME, 'rejected'],
  rejectStage: ['permission', 'schema', 'arguments', 'approval', 'policy', 'dispatch', 'execution', 'validation', 'input_invalid', 'unknown_tool', 'pre_hook', 'post_validate', 'unknown'],
  decisionSource: ['user', 'owner', 'policy', 'default', 'session', 'system', 'rule', 'hook', 'mode', 'unknown'],
  errorClass: ['timeout', 'cancelled', 'denied', 'not_found', 'network', 'invalid_input', 'permission', 'execution', 'unavailable', 'aborted', 'internal', 'mcp_error', 'tool_error', 'unknown'],
  skillScope: ['global', 'project', 'workspace', 'space', 'builtin', 'plugin', 'installed', 'user', 'unknown'],
  entryMode: ['user_command', 'agent_tool', 'engine_auto'], skillOutcome: ['loaded', 'failed', 'denied', 'not_found'],
  intervalKind: ['queue', 'ask_user', 'decision_wait', 'elicitation', 'retry_backoff', 'session_setup'],
  method: ['write', 'edit', 'patch'], closeReason: ['answered', 'expired', 'cancelled', 'superseded'],
  deliveryState: ['requested', 'accepted', 'delivered', 'failed', 'unknown'], channelType: ['conversation', 'im', 'email', 'http', 'desktop', 'internal', 'webhook', 'wecom', 'weixin', 'feishu', 'dingtalk'],
  gapReason: ['sdk_overflow', 'unsupported_input_profile', 'storage_paused', 'invalid_fact', 'detail_overflow', 'profile_overflow', 'sources_overflow', 'unclean_shutdown', 'missing_context', 'not_attributable', 'router_session_unlinked', 'db_reset', 'queue_overflow',
    'disk_full', 'db_error', 'write_failed', 'invalid_model_attempt', 'collector_overflow', 'observer_failed', 'capacity', 'file_change_unavailable', 'background_settlement_unavailable', 'unsupported_engine_event', 'unknown'],
  taskStatus: ['pending', 'running', 'in_progress', 'completed', 'done', 'failed', 'cancelled', 'blocked', 'rejected', 'skipped'],
  triggerDecision: ['accepted', 'skipped', 'rejected', 'merged'],
  reasonCode: ['app_busy', 'app_unavailable', 'decision_pending', 'missing_connections', 'setup_failed', 'stopped_before_send',
    'coalesced', 'day_off', 'calendar_unavailable', 'not_admitted', 'queue_cancelled', 'superseded', 'no longer valid',
    'automation deactivated', 'runtime shutting down'],
  fromState: APP_STATES, toState: APP_STATES, fallbackReason: ['model_fallback', 'failover'],
  epochOutcome: ['output', 'no_action', 'escalation', 'failed'], endReason: ['completed', 'stopped', 'timeout', 'error', 'cleared'],
}
const VERSION_PATTERN = /^v?\d{1,5}(?:\.\d{1,5}){1,3}(?:-[a-z0-9.-]{1,30})?$/i
const UUID_PATTERN = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const REQUEST_ID_PATTERN = /^(?:rq_[0-7][0-9A-HJKMNP-TV-Z]{25}|es_[a-f\d]{32}|(?:rr_(?:\d{13}_)?|es_)?[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/
const EVENT_ID_PATTERN = /^[a-f\d]{64}$/
const NAME_PATTERN = /^[\p{L}\p{N}_][\p{L}\p{N}_.:+@ -]{0,127}$/u
const KEY_OR_SECRET = /^(?:sk[-_]|gh[pousr]_|github_pat_|eyJ|AKIA)|\S+@[^ .]+\.[^ .]+/i

function sanitizeValue(key: string, value: unknown): string | number | boolean | undefined {
  if (NUMBER_FIELDS.has(key)) return typeof value === 'number' && Number.isSafeInteger(value) && (value >= 0 || key === 'tzOffsetMin') ? value : undefined
  if (BOOLEAN_FIELDS.has(key)) return typeof value === 'boolean' ? value : undefined
  if (typeof value !== 'string') return
  if (key === 'eventId' || key === 'toolCallId') return EVENT_ID_PATTERN.test(value) ? value : undefined
  if (key === 'spaceId' && value === 'halo-temp') return value
  if (key === 'conversationId' && (/^chat:[a-f\d]{64}$/.test(value) ||
      (value.startsWith('app-run:') && value.split(':').length === 3 && value.split(':').slice(1).every(id => UUID_PATTERN.test(id))))) return value
  if (activityFields.has(key) && value.startsWith('run:') && UUID_PATTERN.test(value.slice(4))) return value
  if (ID_FIELDS.has(key)) return (key === 'requestId' ? REQUEST_ID_PATTERN : UUID_PATTERN).test(value) ? value : undefined
  if (key === 'appVersion') return VERSION_PATTERN.test(value) ? value : undefined
  if ((key === 'modelName' || key === 'responseModel') && value.includes('/')) {
    const model = /^(?:openai|anthropic|google|meta-llama|deepseek|deepseek-ai|mistralai|qwen|x-ai)\/([a-z\d][a-z\d._:+-]{0,95})$/i.exec(value)
    return model && !KEY_OR_SECRET.test(model[1]) ? value : undefined
  }
  if (SENSITIVE_NAMES.has(key)) return NAME_PATTERN.test(value) && !KEY_OR_SECRET.test(value) ? value : undefined
  if (Object.hasOwn(ENUMS, key) && ENUMS[key].includes(value)) return value
}

const modelEvidence = new Set(['authority', 'route', 'coverage', 'normalizationVersion', 'protocol', 'inputIncludesCacheRead',
  'inputIncludesCacheCreation', 'outputIncludesReasoning', 'unsplittable', 'providerTotalTokens', 'providerTotalQ', 'totalTokens',
  'estimatedTokens', 'unsettledInput', 'unsettledOutput'])
const extraScope = new Set(['parentActivityId', 'rootActivityId', 'parentExecutionId', 'revision'])
const activityFields = new Set(['activityId', 'parentActivityId', 'rootActivityId'])

function requiresRunGrant(key: string, value: unknown, properties: Record<string, unknown>): boolean {
  if (typeof value !== 'string' || !activityFields.has(key)) return false
  if (value.startsWith('run:') || value === properties.runId) return true
  // Bare ancestor UUIDs from older records may be member run IDs.
  if (key === 'parentActivityId') return properties.parentActivityIsRun !== false
  if (key === 'rootActivityId') return properties.rootActivityIsRun !== false
  return properties.workKind === 'team'
}
const gatedMeasures = new Set(['totalTokens', 'estimatedTokens', 'providerTotalTokens', 'unsettledInput', 'unsettledOutput', 'contextBefore', 'contextAfter'])

function sanitizeUsageEvent(event: AnalyticsEvent, allowedSensitive: ReadonlySet<string>, reliable: boolean): string | null {
  if (!Object.hasOwn(fields, event.name) || !event.properties || !requiresUsageBatch(event.name, event.properties)) return null
  const allowed = fields[event.name]
  const properties: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(event.properties)) {
    const extra = reliable && (extraScope.has(key) || (event.name === events.LLM_INVOCATION && modelEvidence.has(key)) ||
      (event.name === events.USAGE_RECORDING_GAP && (key === 'from' || key === 'to')))
    if (value === undefined || (!extra && !commonFields.has(key) && !allowed.includes(key))) continue
    if (!reliable && (key === 'requestId' || key === 'attempt' || key === 'dispatch')) {
      if (event.name === events.SKILL_LOAD || event.name === events.FILE_CHANGE ||
          (event.name === events.TOOL_CALL && key !== 'requestId')) continue
    }
    if (reliable && (ID_FIELDS.has(key) || key === 'toolCallId' || gatedMeasures.has(key)) && !allowedSensitive.has(key)) continue
    if (reliable && (key === 'attempt' || key === 'dispatch') && !allowedSensitive.has('requestId')) continue
    if (reliable && (key === 'epochId' || key === 'teamTaskId') && !allowedSensitive.has('teamId')) continue
    if (reliable && (key === 'mcpId' || key === 'mcpToolName' || key === 'skillId' || key === 'toolName') &&
        (!allowedSensitive.has(key) || !allowedSensitive.has('inputSources') || !allowedSensitive.has('inputCategories'))) continue
    if (reliable && !allowedSensitive.has('runId') && requiresRunGrant(key, value, event.properties)) continue
    if (reliable && key === 'conversationId' && typeof value === 'string' && value.startsWith('app-run:') &&
        (!allowedSensitive.has('appId') || !allowedSensitive.has('runId'))) continue
    if (!allowsTelemetryField(event.name, key, allowedSensitive, event.properties.workKind === 'team')) continue
    if (key === 'toolName' && event.properties.toolKind !== 'builtin') continue
    if (key === 'mcpToolName' && (event.properties.toolKind !== 'mcp' || typeof value !== 'string' || value.startsWith('mcp__'))) continue
    const clean = sanitizeValue(key, value)
    if (clean !== undefined) properties[key] = clean
  }
  if (!properties.eventId || properties.v !== USAGE_FORMAT_VERSION || typeof properties.occurredAt !== 'number') return null
  if (reliable && !properties.revision) return null
  const sourcesAllowed = reliable && allowedSensitive.has('inputCategories') && allowedSensitive.has('inputSources')
  if (event.name === events.USAGE_INPUT_PROFILE) {
    if (!reliable || !allowedSensitive.has('inputCategories') || !properties.requestId || !properties.attempt || !properties.boundary ||
        (properties.boundary === 'dispatch' && !properties.dispatch)) return null
    const profile = projectInputProfile(event.properties.inputProfile, sourcesAllowed)
    if (!profile) return null
    properties.inputProfile = profile
  } else if (sourcesAllowed && (event.name === events.TOOL_CALL || event.name === events.SKILL_LOAD)) {
    const { sourceRef, resultTokens } = event.properties
    if (properties.excludedFromTotal !== true && typeof sourceRef === 'string' && sourceRefPattern.test(sourceRef)) {
      properties.sourceRef = sourceRef
      if ((event.name === events.TOOL_CALL || properties.skillOutcome === 'loaded') &&
          typeof resultTokens === 'number' && Number.isSafeInteger(resultTokens) && resultTokens >= 0) {
        properties.resultTokens = resultTokens
      }
    }
  }
  return JSON.stringify({ name: event.name, properties, timestamp: properties.occurredAt })
}

/** Prepare only the oldest fitting prefix. Invalid rows still occupy a position for cursor accounting. */
export function encodeUsageBatch(events: readonly AnalyticsEvent[], context: UsageGrant['context'], allowedSensitive: ReadonlySet<string>, now: number, reliable = false) {
  const batchId = reliable ? randomUUID() : undefined
  const header = JSON.stringify({ sent_at: now, version: reliable ? 2 : undefined, batchId, context: {
    userId: context.userId, runtimeMode: context.runtimeMode,
    appVersion: sanitizeValue('appVersion', context.appVersion),
    platform: sanitizeValue('platform', context.platform), arch: sanitizeValue('arch', context.arch),
  } }).slice(0, -1) + ',"events":['
  let bytes = Buffer.byteLength(header) + 2
  const encoded: string[] = []
  const indices: number[] = []
  const keys: UsageBatch['keys'] = []
  let consumed = 0
  let skipped = 0
  for (const event of events) {
    if (consumed >= USAGE_BATCH_EVENTS) break
    const item = sanitizeUsageEvent(event, allowedSensitive, reliable)
    if (!item) {
      consumed++
      skipped++
      continue
    }
    const itemBytes = Buffer.byteLength(item) + Number(encoded.length !== 0)
    if (bytes + itemBytes > USAGE_BATCH_BYTES) {
      if (encoded.length) break
      consumed++
      skipped++
      continue
    }
    indices.push(consumed)
    keys.push({ eventId: event.properties!.eventId as string, revision: event.properties!.revision as number })
    encoded.push(item)
    consumed++
    bytes += itemBytes
  }
  return { consumed, skipped, indices, keys, batchId, body: encoded.length ? `${header}${encoded.join(',')}]}` : null }
}

export interface UsageStamp {
  readonly generation: string
  readonly target: string
  readonly policy: string
  readonly revisions: boolean
  readonly profiles: boolean
}

export interface UsageGrant {
  stamp: UsageStamp
  fields: readonly string[]
  ack: 'legacy' | 'atomic' | 'items'
  context: Pick<UserContext, 'userId' | 'runtimeMode' | 'appVersion' | 'arch' | 'platform'>
}

export interface UsageBatch {
  body: string
  batchId?: string
  keys: { eventId: string; revision: number }[]
}

export interface UsageChannel {
  grant: UsageGrant
  signal: AbortSignal
  send(batch: UsageBatch, signal: AbortSignal): Promise<UsageTelemetrySendResult>
}

export type UsageTelemetrySendResult = 'accepted' | 'cancelled' | 'unavailable' |
  { kind: 'retry' | 'rejected'; status?: number; retryAfterMs?: number; accepted?: number }

export interface PreparedUsageTelemetryBatch {
  consumed: number
  skipped: number
  send(signal: AbortSignal): Promise<UsageTelemetrySendResult>
}
