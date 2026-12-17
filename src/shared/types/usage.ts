export const USAGE_FORMAT_VERSION = 1
export const USAGE_CHANGED_EVENT = 'usage:changed'
export type UsageChange = { at: number; reset?: boolean }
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
}
export interface UsageTotal { total: number; estimated: number; coverage: TokenCoverage }

export type UsagePeriod = 'week' | 'month' | 'year'
export type SourceGroup = 'space_chat' | 'human_chat' | 'automation' | 'team' | 'other'
export type SourceChip = 'all' | 'chat' | 'automation' | 'team' | 'other'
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
export interface UsageSummary {
  range: UsageRange
  previousRange: UsageRange | null
  recordingStartedAt: number | null
  tokens: UsageTotal
  previousTokens: number | null
  workMs: number
  previousWorkMs: number | null
  activities: { started: number; failed: number }
  previousActivities: number | null
  lines: { added: number; removed: number; files: number; coverage: TokenCoverage } | null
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
  lines: { added: number; removed: number } | null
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
    appDeleted?: boolean; teamDeleted?: boolean; workspaceDeleted?: boolean
  }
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

export interface ActivityDetail {
  row: ActivityRow
  split: {
    modelMs: number; toolMs: number; waitMs: number; otherMs: number; elapsedMs: number
    wait: { queueMs: number; askUserMs: number; decisionMs: number; elicitationMs: number }
  } | null
  tokens: UsageComponents & UsageTotal
  attempts: (UsageTotal & {
    purpose: string; attempt: number; retryReason: string | null; dispatches: number; accountSwitches: number
    dispatchDetails: (UsageTotal & { dispatch: number; reason: string | null; model: string; account: string | null; outcome: string })[]
    model: string; account: string | null; startedAt: number | null; firstTokenMs: number | null
    durationMs: number | null; outcome: string
  })[]
  tools: { name: string; serverName: string | null; outcome: string; errorClass: string | null; toolMs: number | null; requestedAt: number }[]
  skills: { name: string; scope?: string; entryMode: string; outcome: string; occurredAt: number }[]
  files: { added: number; removed: number; files: number; coverage: TokenCoverage } | null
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
  | { type: 'token_surge'; day: string; target: { by: 'app' | 'source'; key: string; name: string; deleted?: boolean }; value: number; p95: number }
  | { type: 'consecutive_failures'; appId: string; name: string; deleted?: boolean; count: number; lastAt: number }
export interface UsageStatus {
  recording: 'on' | 'not_started' | 'disabled_newer_db' | 'error'
  rebuilding: { progress: number } | null
  recordingStartedAt: number | null
  dbBytes: number | null
}
export type DrillTarget = { by: 'model' | 'tool' | 'mcp' | 'skill'; key: string } |
  { by: 'app' | 'source'; key: string; day: string }
export interface DrillRow {
  activityLabel?: ActivityRow['label']
  activityId: string | null; occurredAt: number; label: string; outcome: string
  durationMs: number | null; tokens: number | null
}
export interface UsagePage<T> { rows: T[]; nextCursor: string | null }
export type UsageExport = { saved: boolean; handedOff?: boolean; fileName: string }
export type BreakdownQuery = UsageQuery & { by: UsageBreakdown; cursor?: string; search?: string; selected?: string[] }
