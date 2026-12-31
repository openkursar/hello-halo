import type { RpcHandlers } from '../../shared/rpc/define'
import { usageRpc } from '../../shared/rpc/contracts/usage.contract'
import type { ActivityRow, DrillRow, RecentActivityRow, WorkRow } from '../../shared/types/usage'
import { titleFromFirstMessage } from '../../shared/conversation-title'
import { getUsageService, usageConversationKey, usageReadGeneration, type ActivityTitleTarget } from '../services/usage'
import { getConversationLabels, resolveConversationTranscriptPath } from '../services/conversation.service'
import { getChatTurnPreviews, hasAppRunTranscript } from '../apps/runtime'
import { getTeamStore } from '../apps/team'

type TitledRow = RecentActivityRow | WorkRow | DrillRow

async function applyActivityTitles(rows: TitledRow[], targets: ActivityTitleTarget[]) {
  if (!targets.length) return
  const labels = new Map<string, ActivityRow['label'][]>()
  for (const row of rows) {
    if (!('activityId' in row) || !row.activityId) continue
    const label = typeof row.label === 'string' ? (row as DrillRow).activityLabel : row.label
    if (!label) continue
    const group = labels.get(row.activityId) ?? []
    group.push(label)
    labels.set(row.activityId, group)
  }
  const tasks: Extract<ActivityTitleTarget, { teamId: string }>[] = []
  const spaces = new Map<string, Extract<ActivityTitleTarget, { spaceId: string }>[]>()
  const chats: Extract<ActivityTitleTarget, { appId: string }>[] = []
  for (const target of targets) {
    if ('teamId' in target) tasks.push(target)
    else if ('appId' in target) chats.push(target)
    else {
      const group = spaces.get(target.spaceId) ?? []
      group.push(target)
      spaces.set(target.spaceId, group)
    }
  }
  function assign(target: ActivityTitleTarget, title?: string, input?: string) {
    const preview = input && titleFromFirstMessage(input)
    for (const label of labels.get(target.activityId) ?? []) {
      if (title) label.title = title
      if (preview) label.turnPreview = preview
    }
  }
  const lookups = [...spaces].map(async ([spaceId, group]) => {
    const { titles, previews, deleted } = await getConversationLabels(spaceId, group)
    for (const target of group) {
      if (deleted.has(target.conversationId)) {
        for (const label of labels.get(target.activityId) ?? []) label.chatDeleted = true
      } else assign(target, titles.get(target.conversationId), target.replyId && previews.get(target.replyId))
    }
  })
  if (chats.length) lookups.push(getChatTurnPreviews(chats, usageConversationKey).then(previews => {
    for (const target of chats) assign(target, undefined, previews.get(target.replyId))
  }))
  await Promise.all(lookups)
  if (tasks.length) {
    try {
      const titles = getTeamStore()?.getTaskTitles(tasks)
      tasks.forEach((task, i) => assign(task, titles?.[i]))
    } catch (error) {
      console.warn('[Usage] Task titles unavailable', { count: tasks.length, code: (error as NodeJS.ErrnoException).code })
    }
  }
}

async function titledPage<P extends { rows: TitledRow[]; titleTargets: ActivityTitleTarget[] }>(result: Promise<P>) {
  const generation = usageReadGeneration()
  const { titleTargets, ...page } = await result
  await applyActivityTitles(page.rows, titleTargets)
  if (generation !== usageReadGeneration()) throw new Error('USAGE_LEDGER_CHANGED')
  return page
}

export const usageReadHandlers = {
  usageGetSummary: query => getUsageService().queries.summary(query),
  usageGetBreakdown: query => getUsageService().queries.breakdown(query),
  usageGetTrend: query => getUsageService().queries.trend(query),
  usageGetTools: query => getUsageService().queries.tools(query),
  usageGetFactList: query => titledPage(getUsageService().queries.drills(query)),
  usageGetActivities: query => titledPage(getUsageService().queries.activities(query)),
  usageGetWork: query => titledPage(getUsageService().queries.work(query)),
  usageGetWorkActivities: query => getUsageService().queries.workActivities(query),
  usageGetReview: query => getUsageService().queries.review(query),
  usageGetRunSummary: query => getUsageService().queries.runSummary(query),
  usageGetInputSources: request => getUsageService().queries.sources(request),
  usageGetActivityDetail: async request => {
    const generation = usageReadGeneration()
    const detail = await getUsageService().queries.detail(request)
    if (!detail) return null
    const { titleTargets, ...result } = detail
    await applyActivityTitles([result.row], titleTargets)
    if (generation !== usageReadGeneration()) throw new Error('USAGE_LEDGER_CHANGED')
    const target = result.link?.target
    if (result.link && target?.kind === 'space') {
      result.link.exists = Boolean(resolveConversationTranscriptPath(target.spaceId, result.link.conversationId))
    } else if (result.link && target?.kind === 'run') {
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
