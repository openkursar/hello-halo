import type { RpcClient } from '../../shared/rpc/define'
import { usageRpc } from '../../shared/rpc/contracts/usage.contract'
import { USAGE_CHANGED_EVENT, type UsageChange, type UsageExport, type UsageQuery } from '../../shared/types/usage'
import { getAuthToken, getRemoteServerUrl, httpRequest, isCapacitor, isElectron, onEvent, onServerUrlChange } from './_shared'
import type { ApiResponse } from './_shared'
import { ensureExtendedServicesReady } from './bootstrap-ready'

type UsageClient = RpcClient<typeof usageRpc>

function request<T>(method: { channel: string; readonly __result?: T }, body: object = {}): Promise<ApiResponse<T>> {
  return httpRequest('POST', `/api/usage/${method.channel.split(':')[1]}`, { ...body })
}

async function desktop<T>(operation: () => Promise<T>): Promise<T> {
  await ensureExtendedServicesReady()
  return operation()
}

const exportsInProgress = new Map<string, AbortController>()

async function exportCsv(query: UsageQuery, id: string): Promise<ApiResponse<UsageExport>> {
  const controller = new AbortController()
  exportsInProgress.set(id, controller)
  try {
    if (isElectron()) {
      await ensureExtendedServicesReady()
      if (controller.signal.aborted) return { success: false }
      return await window.halo.usageExportCsv(query, id)
    }
    if (isCapacitor()) {
      const base = getRemoteServerUrl()
      const token = getAuthToken()
      const unsubscribe = onServerUrlChange(() => controller.abort())
      try {
        const url = new URL(`${base}/api/usage/export-file`)
        if (!token || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
          console.warn('[Usage] Mobile CSV download needs an authenticated server address')
          return { success: false }
        }
        const issued = await httpRequest<{ ticket: string; fileName: string }>('POST', '/api/usage/export-ticket', { ...query }, { signal: controller.signal })
        if (!issued.success) return { success: false, error: issued.error }
        if (controller.signal.aborted || base !== getRemoteServerUrl() || token !== getAuthToken()) return { success: false }
        const { ticket, fileName } = issued.data ?? {}
        if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket) ||
            typeof fileName !== 'string' || !/^halo-ai-usage-\d{8}-\d{8}\.csv$/.test(fileName)) {
          console.warn('[Usage] Invalid mobile export response')
          return { success: false }
        }
        // The native download listener may handle the link without returning a window.
        url.searchParams.set('ticket', ticket)
        window.open(url.href, '_blank', 'noopener,noreferrer')
        return { success: true, data: { saved: false, handedOff: true, fileName } }
      } catch {
        console.warn('[Usage] Could not request the mobile CSV download')
        return { success: false }
      } finally { unsubscribe() }
    }
    return await httpRequest('POST', '/api/usage/export-csv', { ...query }, {
      signal: controller.signal,
      async readAttachment(response) {
        const fileName = /filename="(halo-ai-usage-\d{8}-\d{8}\.csv)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1]
        if (!fileName || response.headers.get('Content-Type')?.split(';')[0] !== 'text/csv') throw new Error('Invalid usage CSV response')
        const blob = await response.blob()
        controller.signal.throwIfAborted()
        const url = URL.createObjectURL(blob)
        try {
          const link = document.createElement('a')
          link.href = url
          link.download = fileName
          document.body.appendChild(link)
          try { link.click() } finally { link.remove() }
        } finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000) }
        return { saved: true, fileName }
      },
    })
  } finally { exportsInProgress.delete(id) }
}

export const usageApi = {
  usageGetSummary: input => isElectron() ? desktop(() => window.halo.usageGetSummary(input)) : request(usageRpc.usageGetSummary, input),
  usageGetBreakdown: input => isElectron() ? desktop(() => window.halo.usageGetBreakdown(input)) : request(usageRpc.usageGetBreakdown, input),
  usageGetTrend: input => isElectron() ? desktop(() => window.halo.usageGetTrend(input)) : request(usageRpc.usageGetTrend, input),
  usageGetInputSources: input => isElectron() ? desktop(() => window.halo.usageGetInputSources(input)) : request(usageRpc.usageGetInputSources, input),
  usageGetTools: input => isElectron() ? desktop(() => window.halo.usageGetTools(input)) : request(usageRpc.usageGetTools, input),
  usageGetFactList: input => isElectron() ? desktop(() => window.halo.usageGetFactList(input)) : request(usageRpc.usageGetFactList, input),
  usageGetActivities: input => isElectron() ? desktop(() => window.halo.usageGetActivities(input)) : request(usageRpc.usageGetActivities, input),
  usageGetWork: input => isElectron() ? desktop(() => window.halo.usageGetWork(input)) : request(usageRpc.usageGetWork, input),
  usageGetWorkActivities: input => isElectron() ? desktop(() => window.halo.usageGetWorkActivities(input)) : request(usageRpc.usageGetWorkActivities, input),
  usageGetReview: input => isElectron() ? desktop(() => window.halo.usageGetReview(input)) : request(usageRpc.usageGetReview, input),
  usageGetRunSummary: input => isElectron() ? desktop(() => window.halo.usageGetRunSummary(input)) : request(usageRpc.usageGetRunSummary, input),
  usageGetActivityDetail: async input => {
    const result = isElectron() ? await desktop(() => window.halo.usageGetActivityDetail(input)) : await request(usageRpc.usageGetActivityDetail, input)
    const detail = result.data
    if (!result.success || detail === null) return result
    // Older hosts return a successful detail without request counts or per-attempt composition.
    if (!detail?.counts || !Array.isArray(detail.attempts) || detail.attempts.some(attempt => !attempt?.components)) {
      return { success: false, code: 'USAGE_INCOMPATIBLE_ACTIVITY_DETAIL' }
    }
    return result
  },
  usageGetAnomalies: input => isElectron() ? desktop(() => window.halo.usageGetAnomalies(input)) : request(usageRpc.usageGetAnomalies, input),
  usageGetMessageUsage: input => isElectron() ? desktop(() => window.halo.usageGetMessageUsage(input)) : request(usageRpc.usageGetMessageUsage, input),
  usageExportCsv: exportCsv,
  usageCancelExport: async id => {
    exportsInProgress.get(id)?.abort()
    return isElectron() ? desktop(() => window.halo.usageCancelExport(id)) : { success: true }
  },
  usageClear: () => isElectron() ? desktop(() => window.halo.usageClear()) : Promise.resolve({ success: false }),
  usageGetStatus: () => isElectron() ? desktop(() => window.halo.usageGetStatus()) : request(usageRpc.usageGetStatus),
  onUsageChanged: (callback: (event: UsageChange) => void) => onEvent(USAGE_CHANGED_EVENT, callback),
} satisfies UsageClient & { onUsageChanged: (callback: (event: UsageChange) => void) => () => void }
