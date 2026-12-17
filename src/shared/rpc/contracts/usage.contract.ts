import { rpcMethod } from '../define'
import type {
  ActivityDetail, ActivityStatusFilter, BreakdownRow, DrillRow, DrillTarget, MessageUsage, RecentActivityRow,
  BreakdownQuery, SkillRow, ToolRow, UsageAnomaly, UsageExport, UsagePage, UsageQuery, UsageStatus,
  UsageSummary, UsageToolView,
} from '../../types/usage'

export const usageRpc = {
  usageGetSummary: rpcMethod<[UsageQuery], UsageSummary>('usage:get-summary'),
  usageGetBreakdown: rpcMethod<[BreakdownQuery], UsagePage<BreakdownRow> & { total: number; selected?: BreakdownRow[] }>('usage:get-breakdown'),
  usageGetTrend: rpcMethod<[UsageQuery & { metric: 'tokens' | 'workMs' }], { buckets: { start: string; value: number | null; estimated: number }[] }>('usage:get-trend'),
  usageGetTools: rpcMethod<[UsageQuery & { view: UsageToolView; sort?: string; mcpServer?: string; cursor?: string }], UsagePage<ToolRow | SkillRow>>('usage:get-tools'),
  usageGetFactList: rpcMethod<[UsageQuery & { target: DrillTarget; cursor?: string }], UsagePage<DrillRow>>('usage:get-fact-list'),
  usageGetActivities: rpcMethod<[UsageQuery & { status?: ActivityStatusFilter; cursor?: string }], UsagePage<RecentActivityRow>>('usage:get-activities'),
  usageGetActivityDetail: rpcMethod<[{ activityId: string }], ActivityDetail | null>('usage:get-activity-detail'),
  usageGetAnomalies: rpcMethod<[UsageQuery], UsageAnomaly[]>('usage:get-anomalies'),
  usageGetMessageUsage: rpcMethod<[{ conversationId: string; messageIds: string[] }], Record<string, MessageUsage | null>>('usage:get-message-usage'),
  usageExportCsv: rpcMethod<[UsageQuery, string], UsageExport>('usage:export-csv'),
  usageCancelExport: rpcMethod<[string], void>('usage:cancel-export'),
  usageClear: rpcMethod<[], { ok: true }>('usage:clear'),
  usageGetStatus: rpcMethod<[], UsageStatus>('usage:get-status'),
}
