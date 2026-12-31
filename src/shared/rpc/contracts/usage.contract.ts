import { rpcMethod } from '../define'
import type {
  ActivityDetail, ActivityQuery, BreakdownRow, DrillRow, DrillTarget, MessageUsage, RecentActivityRow,
  ReviewQuery, ReviewUsage, RunUsageSummary, WorkActivityPage, WorkPage, WorkQuery,
  BreakdownQuery, SkillRow, ToolRow, UsageAnomaly, UsageExport, UsagePage, UsageQuery, UsageStatus,
  DetailQuery, UsageSourcePage, UsageSummary, UsageToolView,
} from '../../types/usage'

export const usageRpc = {
  usageGetSummary: rpcMethod<[UsageQuery], UsageSummary>('usage:get-summary'),
  usageGetBreakdown: rpcMethod<[BreakdownQuery], UsagePage<BreakdownRow> & { total: number; selected?: BreakdownRow[] }>('usage:get-breakdown'),
  usageGetTrend: rpcMethod<[UsageQuery & { metric: 'tokens' | 'workMs' }], { buckets: { start: string; value: number | null; estimated: number }[] }>('usage:get-trend'),
  usageGetTools: rpcMethod<[UsageQuery & { view: UsageToolView; sort?: string; mcpServer?: string; cursor?: string }], UsagePage<ToolRow | SkillRow>>('usage:get-tools'),
  usageGetFactList: rpcMethod<[UsageQuery & { target: DrillTarget; cursor?: string }], UsagePage<DrillRow>>('usage:get-fact-list'),
  usageGetActivities: rpcMethod<[ActivityQuery], UsagePage<RecentActivityRow>>('usage:get-activities'),
  usageGetWork: rpcMethod<[WorkQuery], WorkPage>('usage:get-work'),
  usageGetWorkActivities: rpcMethod<[WorkQuery & { activityId: string }], WorkActivityPage>('usage:get-work-activities'),
  usageGetReview: rpcMethod<[ReviewQuery], ReviewUsage | null>('usage:get-review'),
  usageGetRunSummary: rpcMethod<[{ runId: string }], RunUsageSummary | null>('usage:get-run-summary'),
  usageGetInputSources: rpcMethod<[UsageQuery & { cursor?: string }], UsageSourcePage>('usage:get-input-sources'),
  usageGetActivityDetail: rpcMethod<[DetailQuery], ActivityDetail | null>('usage:get-activity-detail'),
  usageGetAnomalies: rpcMethod<[UsageQuery], UsageAnomaly[]>('usage:get-anomalies'),
  usageGetMessageUsage: rpcMethod<[{ conversationId: string; messageIds: string[] }], Record<string, MessageUsage | null>>('usage:get-message-usage'),
  usageExportCsv: rpcMethod<[UsageQuery, string], UsageExport>('usage:export-csv'),
  usageCancelExport: rpcMethod<[string], void>('usage:cancel-export'),
  usageClear: rpcMethod<[], { ok: true }>('usage:clear'),
  usageGetStatus: rpcMethod<[], UsageStatus>('usage:get-status'),
}
