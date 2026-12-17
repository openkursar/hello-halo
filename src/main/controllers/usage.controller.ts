import type { RpcHandlers } from '../../shared/rpc/define'
import { usageRpc } from '../../shared/rpc/contracts/usage.contract'
import { getUsageService } from '../services/usage'
import { resolveConversationTranscriptPath } from '../services/conversation.service'
import { hasAppRunTranscript } from '../apps/runtime'

export const usageReadHandlers = {
  usageGetSummary: query => getUsageService().queries.summary(query),
  usageGetBreakdown: query => getUsageService().queries.breakdown(query),
  usageGetTrend: query => getUsageService().queries.trend(query),
  usageGetTools: query => getUsageService().queries.tools(query),
  usageGetFactList: query => getUsageService().queries.drills(query),
  usageGetActivities: query => getUsageService().queries.activities(query),
  usageGetActivityDetail: request => {
    const result = getUsageService().queries.detail(request)
    const target = result?.link?.target
    if (result?.link && target?.kind === 'space') {
      result.link.exists = Boolean(resolveConversationTranscriptPath(target.spaceId, result.link.conversationId))
    } else if (result?.link && target?.kind === 'run') {
      if (hasAppRunTranscript(target.appId, target.runId)) result.link.exists = true
      else result.link = null
    }
    return result
  },
  usageGetAnomalies: query => getUsageService().queries.anomalies(query),
  usageGetMessageUsage: request => getUsageService().queries.messages(request),
  usageGetStatus: () => getUsageService().queries.status(),
} satisfies Omit<RpcHandlers<typeof usageRpc>, 'usageExportCsv' | 'usageCancelExport' | 'usageClear'>

export const planUsageExport = (query: Parameters<RpcHandlers<typeof usageRpc>['usageExportCsv']>[0]) => getUsageService().queries.planCsv(query)
export const writeUsageExport = (...args: Parameters<ReturnType<typeof getUsageService>['queries']['writeCsv']>) => getUsageService().queries.writeCsv(...args)

export async function clearUsage() {
  await getUsageService().clear()
  return { ok: true as const }
}
