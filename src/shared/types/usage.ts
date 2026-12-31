export const USAGE_FORMAT_VERSION = 1
export const USAGE_RETENTION_GIB = 3
export const USAGE_CHANGED_EVENT = 'usage:changed'
export type UsageChange = {
  at: number; reset?: boolean; delivery?: boolean; workDays?: string[] | null
  chat?: { key: string; deleted: boolean }
}
export const USAGE_PAGE_SIZE = 20
export const USAGE_FILTER_LIMIT = 100
export const USAGE_MESSAGE_BATCH = 50

export type WorkKind = 'space_chat' | 'human_chat' | 'automation' | 'team' | 'consolidation' | 'connection_test'
export type UsageFeature = 'knowledge_ask' | 'code_review' | 'team_setup' | 'mcp_test' | 'api_test'
export type UsageTrigger = 'user_message' | 'manual' | 'schedule' | 'event' | 'http' | 'webhook' | 'file' |
  'im_message' | 'reminder' | 'conversation_send' | 'periodic_check' | 'escalation_followup' |
  'continue_followup' | 'team_dispatch' | 'system'
export type UsageInitiator = 'owner' | 'colleague' | 'guest' | 'system' | 'ai'
export type UsageChannel = 'desktop' | 'remote_web' | 'mobile' | 'im' | 'http' | 'internal'
export type ActivityOutcome = 'succeeded' | 'failed' | 'cancelled' | 'skipped' | 'never_ran' | 'unknown'
export type UsageEndedBy = 'completed' | 'user_stop' | 'internal_stop' | 'controller_stop' | 'shutdown' |
  'timeout' | 'max_turns' | 'error' | 'superseded'
export type ActivityStatus = ActivityOutcome | 'running' | 'awaiting'
export type ActivityStatusFilter = 'all' | 'succeeded' | 'failed' | 'cancelled' | 'running' | 'awaiting' | 'skipped'

export type UsageQuality = 'reported' | 'estimated' | 'zero_filled' | 'absent'
export type TokenCoverage = 'complete' | 'partial' | 'none'
export interface UsageComponent { value: number | null; quality: UsageQuality }
export interface UsageComponents {
  input: UsageComponent
  output: UsageComponent
  cacheRead: UsageComponent
  cacheCreation: UsageComponent
  reasoning: UsageComponent
  inputInclusive: boolean
  /** Some, but not all, counted calls supplied cache reads. */
  cacheReadPartial?: boolean
  providerTotal?: UsageComponent
  normalizationVersion?: 2
  protocol?: string
  inputIncludesCacheRead?: boolean
  inputIncludesCacheCreation?: boolean
  outputIncludesReasoning?: boolean
  unsplittable?: boolean
  measured?: UsageTotal
  unsettledEstimate?: { input?: number; output?: number }
  unallocated?: Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheCreation' | 'reasoning', number>>
}
export interface UsageTotal { total: number; estimated: number; coverage: TokenCoverage }

export type UsagePeriod = 'week' | 'month' | 'year'
export type SourceGroup = 'space_chat' | 'human_chat' | 'automation' | 'team' | 'other'
export type SourceChip = 'all' | 'chat' | SourceGroup
export interface UsageQuery {
  period: UsagePeriod
  offset: number
  timezone: string
  source?: SourceChip
  workspaceIds?: string[]
  appIds?: string[]
  teamIds?: string[]
  models?: string[]
}
export interface UsageRange { from: number; to: number }
export interface UsageGap extends UsageRange { reason: string }
export interface UsageLineChanges { added: number | null; removed: number | null }
export interface UsageFileChanges extends UsageLineChanges { files: number; coverage: TokenCoverage }
export interface UsageSummary {
  range: UsageRange
  previousRange: UsageRange | null
  recordingStartedAt: number | null
  tokens: UsageTotal
  composition?: UsageComponents
  previousTokens: number | null
  workMs: number
  previousWorkMs: number | null
  activities: { started: number; failed: number }
  previousActivities: number | null
  lines: UsageFileChanges | null
  bySource: { group: SourceGroup; tokens: number }[]
  topApp: { appId: string; name: string; deleted: boolean; tokens: number | null } | null
  decisions: number
  gapCount: number
  gaps: UsageGap[]
  estimatedShare: number
}

export type UsageBreakdown = 'source' | 'app' | 'team' | 'workspace' | 'model'
export interface BreakdownRow {
  key: string; name: string; deleted: boolean
  tokens: number; estimated: number; coverage: TokenCoverage
  activities: number; failed: number; workMs: number
  lines: UsageLineChanges | null
  attempts?: number; retries?: number; failedAttempts?: number
}
export type UsageToolView = 'tools' | 'mcp' | 'skills'
export interface ToolRow {
  key: string; name: string; kind: 'builtin' | 'mcp'; serverName: string | null
  calls: number; succeeded: number; failed: number; rejected: number; cancelled: number; unfinished: number
  medianMs: number | null
}
export interface SkillRow {
  key: string; name: string; scope: string
  requests: number; loaded: number; failedOrDenied: number; userCommand: number; agentTool: number
}
export interface ActivityRow {
  activityId: string
  label: {
    kind: SourceGroup; appName: string | null; teamName: string | null; workspaceName: string | null; trigger: UsageTrigger
    appDeleted?: boolean; teamDeleted?: boolean; workspaceDeleted?: boolean; taskRef?: string; title?: string
    feature?: UsageFeature; workKind?: WorkKind
    chatKey?: string; turnPreview?: string; chatDeleted?: boolean
    teamTask?: { key: string; memberId?: string }
  }
  lastAt?: number; cacheRead?: number
  startedAt: number; endedAt: number | null; status: ActivityStatus
  tokens: number; estimated: number; coverage: TokenCoverage; workMs: number; toolCalls: number
}
export interface UsageTriggerRow {
  kind: 'trigger'
  rowKey: string
  label: ActivityRow['label']
  observedAt: number
  status: 'skipped' | 'rejected'
}
export type RecentActivityRow = ActivityRow | UsageTriggerRow
export type ActivityQuery = UsageQuery & { status?: ActivityStatusFilter; cursor?: string; sort?: 'recent' | 'tokens' }
export interface RunUsageSummary {
  own: UsageTotal; includingDelegates?: UsageTotal; status: ActivityStatus
}
export type ReviewQuery = { spaceId: string; conversationId: string }
export interface ReviewUsage {
  own: UsageTotal; includingDelegates?: UsageTotal; endedAt: number | null; startedAt: number
}

// A representative activity identifies a group without exposing private task or conversation keys.
export type WorkQuery = UsageQuery & { bucket?: string; metric?: 'tokens' | 'workMs'; cursor?: string; activityId?: string; memberId?: string }
export interface WorkRow extends UsageTotal {
  workId: string; activityId: string; label: ActivityRow['label']; activities: number; members: number; workMs: number; lastAt: number
}
export interface WorkPage extends UsagePage<WorkRow> {
  total: UsageTotal
  range: UsageRange
}
export interface WorkActivityPage extends UsagePage<ActivityRow> {
  total: UsageTotal
  workMs: number
  contributors: (UsageTotal & { memberId: string; name: string | null; deleted: boolean; workMs: number })[]
  moreContributors: boolean
}

// These numeric identities are persisted in usage records. Never reassign an existing ID.
export const USAGE_HOST_SOURCES = {
  product: ['system', 1], instructions: ['system', 2], memory: ['memory', 3], knowledge: ['knowledge', 4],
  canvas: ['attachment', 5], attachment: ['attachment', 6], user: ['user', 7], collaboration: ['collaboration', 8],
  context: ['host', 9], history: ['history', 10], guide: ['system', 11], report: ['collaboration', 12],
  check: ['automation', 13], task: ['automation', 14], environment: ['environment', 15], reminder: ['automation', 16],
  channel: ['environment', 17], relay: ['collaboration', 18], decision: ['automation', 19],
} as const

export const USAGE_INPUT_CATEGORIES: readonly string[] = ['system', 'mcp_guide', 'tool_definition', 'mcp_definition', 'skill_catalog',
  'skill_body', 'skill_reminder', 'memory', 'knowledge', 'attachment', 'user', 'collaboration', 'assistant', 'tool_input',
  'thinking', 'summary', 'tool_result', 'mcp_result', 'other', 'host', 'unknown', 'automation', 'environment', 'history',
  'protocol', 'mcp_directory', 'reminder']
export const USAGE_INPUT_FLAGS: readonly string[] = ['retry', 'media', 'overflow', 'invalid_segments', 'unclassified', 'transformed', 'history']
export interface UsageInputProfile {
  version: 1
  basis: 'anthropic' | 'openai' | 'custom'
  estimatorVersion: 1
  coverage: 'complete' | 'partial'
  categories: [category: string, tokens: number][]
  sources: [category: string, ref: string, tokens: number, repeated: number, first: number, unknown: number][]
  flags: string[]
}
export interface UsageSourceRow {
  key: string; name: string; category: string; basis: string; estimatorVersion: number
  produced: number | null; carried: number | null; repeated: number | null; first: number | null; unknown: number | null
}
export type UsageSourcePage = UsagePage<UsageSourceRow> & { covered: number; missing: number; unclassified: number }
export interface DetailQuery { activityId: string; cursor?: string; requestId?: string; attempt?: number; executionId?: string }
export interface ActivityDetail {
  row: ActivityRow
  pageNumber?: number
  nextCursor: string | null
  previousCursor?: string | null
  executions?: { id: string; number: number }[]
  archived?: boolean
  includingDelegates?: UsageTotal
  largestRequest?: { requestId: string; attempt: number; tokens: number }
  unlinkedAttempts?: number
  counts: { requests: number; attempts: number; retries: number; dispatches: number }
  split: {
    modelMs: number; toolMs: number; waitMs: number; otherMs: number; elapsedMs: number; sampledAt?: number
    wait: { queueMs: number; askUserMs: number; decisionMs: number; elicitationMs: number }
  } | null
  tokens: UsageComponents & UsageTotal
  attempts: (UsageTotal & {
    requestId: string; executionId: string | null; components: UsageComponents
    executionNumber?: number; requestNumber?: number; reportedInput?: number
    tools?: { name: string; serverName: string | null }[]; moreTools?: boolean
    inputProfile?: UsageInputProfile; sourceNames?: Record<string, string>
    purpose: string; attempt: number; retryReason: string | null; dispatches: number; accountSwitches: number
    dispatchDetails: (UsageTotal & { dispatch: number; reason: string | null; model: string; account: string | null; outcome: string })[]
    model: string; account: string | null; startedAt: number | null; firstTokenMs: number | null
    durationMs: number | null; outcome: string
  })[]
  tools: { requestId?: string; attempt?: number; produced?: number; name: string; serverName: string | null; outcome: string; errorClass: string | null; toolMs: number | null; requestedAt: number }[]
  skills: { name: string; scope?: string; entryMode: string; outcome: string; occurredAt: number }[]
  files: UsageFileChanges | null
  decisions: number
  reconciliation: { reportedCumulative: number; detailSum: number } | null
  link: {
    conversationId: string; messageId: string | null; exists: boolean
    target?: { kind: 'space'; spaceId: string } | { kind: 'app-chat'; appId: string } | { kind: 'run'; appId: string; runId: string }
  } | null
  truncated: boolean
}
export interface MessageUsage extends UsageTotal {
  components: UsageComponents
  attempts: number; retries: number
  byModel: { model: string; total: number | null }[]
}
export type UsageAnomaly =
  | { type: 'token_surge'; day: string; target: { by: 'app' | 'source'; key: string; name: string; deleted?: boolean }; value: number; p95: number; estimated?: number; baselineIncludesEstimates?: boolean }
  | { type: 'consecutive_failures'; appId: string; name: string; deleted?: boolean; count: number; lastAt: number }
export interface UsageStatus {
  recording: 'on' | 'not_started' | 'disabled_newer_db' | 'error'
  newerDatabase?: 'read_only' | 'incompatible'
  detailSince?: number
  rebuilding: { progress: number } | null
  recordingStartedAt: number | null
  dbBytes: number | null
  storage?: { paused: boolean; canRebuild?: boolean; canExport?: boolean; reason?: string; detailSince?: number; reusableBytes?: number; usedBytes?: number; backupBytes?: number; availableBytes?: number }
  delivery?: { pending: number; unverified?: number; oldestAt: number | null; accepted: number; skipped: number; expired: number; restricted: number; invalid: number; capacity: number; late: number; produced: number }
}
export type DrillTarget = { by: 'model' | 'tool' | 'mcp' | 'skill'; key: string; server?: string } |
  { by: 'input'; key: string; category: string; basis: string; estimatorVersion: number } |
  { by: 'app' | 'source'; key: string; day: string }
export interface DrillRow {
  requestId?: string
  attempt?: number
  activityLabel?: ActivityRow['label']
  activityId: string | null; occurredAt: number; label: string; outcome: string
  durationMs: number | null; tokens: number | null; estimated?: number
}
export interface UsagePage<T> { rows: T[]; nextCursor: string | null; restarted?: boolean }
export type UsageExport = { saved: boolean; handedOff?: boolean; fileName: string }
export type BreakdownQuery = UsageQuery & { by: UsageBreakdown; cursor?: string; search?: string; selected?: string[] }
