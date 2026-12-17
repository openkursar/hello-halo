import { join } from 'node:path'
import { app } from 'electron'
import { getHaloDir } from '../../foundation/config.service'
import { createUsageCollector, usageConversationKey } from './collector'
import type { UsageFactInput, UsageFactKind, UsageContext } from './facts'
import { createUsageDatabase } from './ledger/database'
import { createUsageWriter } from './ledger/writer'
import { createUsageQueries } from './query/read'
import { createBackgroundReads } from './query/background'
import { createUsageDetails } from './query/detail'
import { planUsageCsv } from './query/csv'
import { createCsvExports } from './export'
import { findUsageAnomalies } from './query/anomalies'
import { analytics, isUsageTelemetryEnabled, prepareUsageTelemetryBatch } from '../analytics'
import { createUsageTelemetryUploader, usageTelemetryLedger } from './telemetry'
import type { UsageChange, UsageQuery } from '../../../shared/types/usage'

export type { UsageContext } from './facts'
export type { UsageAttach } from './collector'

let service: ReturnType<typeof createService> | undefined

function createService(changed: (event: UsageChange) => void, workspaceName?: (id: string) => string | undefined, sourceName?: (id: string) => string | undefined) {
  const path = join(getHaloDir(), 'usage.db')
  const ledger = createUsageDatabase(path, Date.now, notify)
  let changedTimer: NodeJS.Timeout | undefined
  let clearing: Promise<void> | undefined
  let pendingReset = false
  function notify(reset = false) {
    pendingReset ||= reset
    if (changedTimer) return
    changedTimer = setTimeout(() => {
      changedTimer = undefined
      const event = { at: Date.now(), ...(pendingReset ? { reset: true } : {}) }
      pendingReset = false
      try { changed(event) } catch { console.warn('[Usage] Could not notify clients of ledger changes') }
    }, 2_000).unref()
  }
  const writer = createUsageWriter(ledger, notify)
  const collector = createUsageCollector(writer.enqueue, Date.now, workspaceName, sourceName, app.getVersion())
  const uploader = createUsageTelemetryUploader({
    ...usageTelemetryLedger(ledger), enabled: isUsageTelemetryEnabled, prepareBatch: prepareUsageTelemetryBatch,
    isIdle: () => !clearing && collector.activeCount === 0 && writer.pending === 0 && Date.now() - writer.lastEnqueuedAt >= 10_000,
  })
  let closed = false
  void analytics.whenSettled().then(() => { if (!closed && isUsageTelemetryEnabled()) uploader.start() })
  const csv = createCsvExports(ledger.exportPath)
  let plans = new WeakSet<ReturnType<typeof planUsageCsv>>()
  const background = createBackgroundReads(ledger)
  const reads = createUsageQueries(ledger)
  const detail = createUsageDetails(ledger, reads)
  const queries = {
    status: ledger.status,
    detail: detail.detail,
    summary: (query: UsageQuery) => query.models?.length ? background.read('summary', query) : reads.summary(query),
    trend: (query: Parameters<typeof reads.trend>[0]) => query.models?.length && query.metric === 'workMs'
      ? background.read('trend', query) : reads.trend(query),
    breakdown: (query: Parameters<typeof reads.breakdown>[0]) => query.models?.length && query.by !== 'model'
      ? background.read('breakdown', query) : reads.breakdown(query),
    activities: (query: Parameters<typeof reads.activities>[0]) => query.models?.length || query.status === 'failed'
      ? background.read('activities', query) : reads.activities(query),
    tools: (query: Parameters<typeof detail.tools>[0]) => query.models?.length || query.period !== 'week'
      ? background.read('tools', query) : detail.tools(query),
    drills: (query: Parameters<typeof detail.drills>[0]) => query.models?.length || query.period === 'year'
      ? background.read('drills', query) : detail.drills(query),
    messages: (request: Parameters<typeof detail.messages>[0]) => detail.messages({ ...request,
      conversationId: typeof request?.conversationId === 'string' ? usageConversationKey(request.conversationId) : request?.conversationId }),
    anomalies: (query: UsageQuery) => findUsageAnomalies(reads, query),
    planCsv(input: UsageQuery) {
      const plan = planUsageCsv(input)
      ledger.exportPath()
      plans.add(plan)
      return plan
    },
    writeCsv<T>(plan: ReturnType<typeof planUsageCsv>, signal: AbortSignal, destination: string | null,
      deliver: (file: string, signal: AbortSignal) => Promise<T>) {
      if (closed || clearing || !plans.delete(plan)) throw new Error('USAGE_LEDGER_CLEARING')
      return csv.write(plan, signal, destination, deliver)
    },
  }

  async function clear() {
    if (clearing) return clearing
    uploader.cancel()
    clearing = Promise.all([csv.cancelAll(), background.stop()]).then(() => ledger.replaceWithEmpty(() => {
      writer.reset()
      collector.reset()
      plans = new WeakSet()
      notify(true)
    }))
    try { await clearing } finally { clearing = undefined }
  }

  return {
    collector,
    markDeleted(kind: 'app' | 'team' | 'workspace', key: string | readonly string[]) {
      const keys = typeof key === 'string' ? [key] : key
      if (ledger.markDeleted(kind, keys, writer.pending > 0 || collector.activeCount > 0)) notify(true)
    },
    get queries() {
      if (clearing) throw new Error('USAGE_LEDGER_CLEARING')
      return queries
    },
    clear,
    async close() {
      closed = true
      uploader.stop()
      await Promise.all([csv.cancelAll(), background.stop()])
      if (clearing) await clearing.catch(() => console.warn('[Usage] Usage clear did not finish before shutdown'))
      collector.shutdown()
      await writer.shutdown()
      if (changedTimer) clearTimeout(changedTimer)
      changedTimer = undefined
    },
  }
}

export function initUsage(changed: (event: UsageChange) => void, workspaceName?: (id: string) => string | undefined, sourceName?: (id: string) => string | undefined) {
  service ??= createService(changed, workspaceName, sourceName)
  return service.collector
}

export function observeRunUsage(observation: Parameters<ReturnType<typeof createUsageCollector>['observeRun']>[0]) {
  return service?.collector.observeRun(observation)
}

let lastObservationWarning = -Infinity
function observeSafely(kind: string, run: () => void) {
  if (!service) return
  try { run() } catch {
    const at = Date.now()
    if (at - lastObservationWarning >= 60_000) {
      lastObservationWarning = at
      console.warn('[Usage] Domain fact was not recorded', { kind })
    }
  }
}

export function markUsageDeleted(kind: 'app' | 'team' | 'workspace', key: string | readonly string[]) {
  observeSafely(`${kind}_deleted`, () => service?.markDeleted(kind, key))
}

export function observeUsageFact<K extends UsageFactKind>(input: UsageFactInput<K>) {
  observeSafely(input.kind, () => service?.collector.add(input))
}

export function observeUsageInput(context: UsageContext, disposition: 'merged' | 'queued' | 'dropped' | 'new_activity') {
  observeSafely('mid_turn_input', () => service?.collector.input(context, disposition))
}

/** Pass the turn's captured key for a reply, or null if it has no proven turn. */
export function startUsageDelivery(context: UsageContext, channelType: string, replyKey?: object | null) {
  const collector = service?.collector
  if (!collector) return undefined
  let record: ReturnType<typeof collector.delivery>
  observeSafely('delivery', () => { record = collector.delivery(context, channelType, replyKey) })
  if (!record) return undefined
  return (state: Parameters<NonNullable<typeof record>>[0]) => {
    if (service?.collector === collector) observeSafely('delivery', () => record?.(state))
  }
}

export function getUsageService() {
  if (!service) throw new Error('USAGE_NOT_READY')
  return service
}

export async function shutdownUsage() {
  const previous = service
  service = undefined
  await previous?.close()
}
