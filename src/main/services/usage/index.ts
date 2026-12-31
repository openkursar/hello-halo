import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import { getHaloDir } from '../../foundation/config.service'
import { createUsageCollector, usageConversationKey } from './collector'
import { usageChatKey } from './chat-key'
import type { UsageFactInput, UsageFactKind, UsageContext } from './facts'
import { createUsageWriter } from './ledger/writer'
import { createBackgroundReads } from './query/background'
import type { ReadMethods } from './query/read-worker'
import { planUsageCsv } from './query/csv'
import { createCsvExports } from './export'
import { analytics } from '../analytics'
import { createUsageTelemetryUploader } from './telemetry'
import type { UsageChange, UsageQuery } from '../../../shared/types/usage'

export type { UsageContext } from './facts'
export type { UsageAttach } from './collector'
export type { ActivityTitleTarget } from './query/read'
export { usageConversationKey }

let service: ReturnType<typeof createService> | undefined
let shuttingDown = false
let readGeneration = 0

/** Recheck after resolving optional titles outside the isolated reader. */
export function usageReadGeneration() { return readGeneration }

function createService(changed: (event: UsageChange) => void, workspaceName?: (id: string) => string | undefined, sourceName?: (id: string) => string | undefined) {
  const path = join(getHaloDir(), 'usage.db')
  let closed = false
  let changedTimer: NodeJS.Timeout | undefined
  let clearing: Promise<void> | undefined
  let pendingReset = false
  let pendingWork: Set<string> | null | undefined
  function notify(reset = false, days?: string[] | null, delivery = false) {
    if (closed) return
    pendingReset ||= reset
    if (!delivery && pendingWork !== null) {
      if (!days) pendingWork = null
      else {
        pendingWork ??= new Set()
        for (const day of days) pendingWork.add(day)
        if (pendingWork.size > 32) pendingWork = null
      }
    }
    if (changedTimer) return
    changedTimer = setTimeout(() => {
      changedTimer = undefined
      const event: UsageChange = { at: Date.now() }
      if (pendingReset) event.reset = true
      else if (pendingWork === undefined) event.delivery = true
      else if (pendingWork) event.workDays = [...pendingWork]
      pendingWork = undefined
      pendingReset = false
      try { changed(event) } catch { console.warn('[Usage] Could not notify clients of ledger changes') }
    }, 2_000).unref()
  }
  let deliverySettled = false
  function retentionStamp() {
    // A rejected upload still owns its grant. Only activation or revocation changes retention.
    const channel = analytics.usageChannel()
    if (channel) return channel.signal.aborted ? null : channel.grant.stamp
    return deliverySettled || analytics.initialized ? null : undefined
  }
  const writer = createUsageWriter(path, (reset, commit) => {
    if (commit) {
      background.invalidate(commit)
      uploader.committed()
    }
    notify(reset, commit?.workDays)
  }, retentionStamp)
  const background = createBackgroundReads(writer.snapshot)
  const uploader = createUsageTelemetryUploader({
    async read(grant) {
      const page = await writer.telemetryRead(grant)
      if (page && typeof page === 'object' && page.withheld) notify(false, undefined, true)
      return page
    },
    async checkpoint(ack) {
      await writer.telemetryCheckpoint(ack)
      notify(false, undefined, true)
    },
    paused: () => writer.blocked || closed,
    suspended: () => writer.suspended,
    changed: () => notify(false, undefined, true),
  })
  const collector = createUsageCollector((fact, liveDispatch) => {
    fact.telemetry = uploader.capture()
    writer.enqueue(fact, liveDispatch)
  }, Date.now, workspaceName, sourceName, app.getVersion())
  void analytics.whenSettled().then(settled => {
    deliverySettled = settled
    if (!closed) uploader.start()
  }).catch(() => console.warn('[Usage] Could not initialize optional delivery'))
  const csv = createCsvExports(() => writer.snapshot(true))
  let plans = new WeakSet<ReturnType<typeof planUsageCsv>>()
  const read = <K extends keyof ReadMethods>(method: K) => async (input: Parameters<ReadMethods[K]>[0]) => {
    const generation = readGeneration
    const result = await background.read(method, input)
    if (generation !== readGeneration || closed) throw new Error('USAGE_LEDGER_CHANGED')
    return result
  }
  const readMessages = read('messages')
  const queries = {
    async status() {
      const stamp = uploader.stamp()
      let status = await writer.status(stamp)
      const current = uploader.stamp()
      if (stamp !== current) {
        status = await writer.status(current)
        if (current !== uploader.stamp()) return { ...status, delivery: undefined }
      }
      if (current && status.recording === 'on' && !status.storage?.paused && (!status.rebuilding || status.storage?.canRebuild) &&
          (status.delivery?.pending || status.delivery?.unverified)) uploader.resume(true)
      return status
    },
    work: read('work'), workActivities: read('workActivities'), review: read('review'),
    runSummary: read('runSummary'),
    summary: read('summary'), trend: read('trend'), breakdown: read('breakdown'), activities: read('activities'),
    tools: read('tools'), drills: read('drills'), sources: read('sources'), detail: read('detail'), anomalies: read('anomalies'),
    messages: (request: Parameters<ReadMethods['messages']>[0]) => readMessages({ ...request,
      conversationId: typeof request?.conversationId === 'string' ? usageConversationKey(request.conversationId) : request?.conversationId }),
    async planCsv(input: UsageQuery) {
      const plan = planUsageCsv(input)
      const current = plans
      await writer.snapshot(true)
      if (closed || clearing || current !== plans) throw new Error('USAGE_LEDGER_CLEARING')
      plans.add(plan)
      return plan
    },
    writeCsv<T>(plan: ReturnType<typeof planUsageCsv>, signal: AbortSignal, destination: string | null,
      deliver: (file: string, signal: AbortSignal) => Promise<T>) {
      if (closed || clearing || !plans.delete(plan)) throw new Error('USAGE_LEDGER_CLEARING')
      return csv.write(plan, signal, destination, deliver)
    },
  }

  function stopReaders() { return Promise.all([csv.cancelAll(), background.stop()]) }

  async function clear() {
    if (clearing) return clearing
    readGeneration++
    uploader.cancel()
    clearing = writer.clear(stopReaders, () => {
      readGeneration++
      uploader.reset()
      collector.reset()
      plans = new WeakSet()
    })
    try { await clearing } finally { clearing = undefined; uploader.resume() }
  }

  return {
    collector,
    chatChanged(spaceId: string | undefined, conversation: string, deleted: boolean) {
      if (closed) return
      const key = usageChatKey(spaceId, conversation)
      if (!spaceId && deleted) void writer.markChatDeleted(conversation).catch(error => {
        console.warn('[Usage] Could not retain deleted chat marker', { key, code: error.code ?? error.name })
      })
      try { changed({ at: Date.now(), chat: { key, deleted } }) }
      catch { console.warn('[Usage] Could not notify clients of chat removal', { key, deleted }) }
    },
    async markDeleted(kind: 'app' | 'team' | 'workspace', key: string | readonly string[]) {
      if (closed || clearing) throw new Error('USAGE_LEDGER_BUSY')
      readGeneration++
      plans = new WeakSet()
      uploader.cancel()
      try { await writer.markDeleted(kind, typeof key === 'string' ? [key] : key, stopReaders) }
      finally { readGeneration++; uploader.resume() }
    },
    get queries() {
      if (clearing) throw new Error('USAGE_LEDGER_CLEARING')
      return queries
    },
    clear,
    async close() {
      closed = true
      uploader.stop()
      clearTimeout(changedTimer)
      let deadline: NodeJS.Timeout | undefined
      const timeout = new Promise<void>(resolve => {
        deadline = setTimeout(() => {
          console.warn('[Usage] Shutdown deadline reached', { pending: writer.pending, bytes: writer.bytes })
          resolve()
        }, 1_000)
      })
      const drain = async () => {
        if (clearing) await clearing.catch(() => console.warn('[Usage] Usage clear did not finish before shutdown'))
        collector.shutdown()
        await writer.shutdown()
      }
      try { await Promise.race([Promise.all([stopReaders(), drain()]), timeout]) }
      finally { clearTimeout(deadline); writer.terminate() }
    },
  }
}

export function initUsage(changed: (event: UsageChange) => void, workspaceName?: (id: string) => string | undefined, sourceName?: (id: string) => string | undefined) {
  service ??= createService(changed, workspaceName, sourceName)
  shuttingDown = false
  return service.collector
}

/** Remove only the display labels; a chat removal never clears usage or cancels the reader's page. */
export function notifyUsageChatChange({ spaceId, conversationId, deleted }: { spaceId?: string; conversationId: string; deleted: boolean }) {
  if (!spaceId && !conversationId.startsWith('app-chat:')) return
  service?.chatChanged(spaceId, usageConversationKey(conversationId), deleted)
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

/** Await the durable name barrier before permanently removing the owning record. */
export async function markUsageDeleted(kind: 'app' | 'team' | 'workspace', key: string | readonly string[]) {
  try {
    if (!service && !shuttingDown) {
      // Before initialization there is no queue. Only a genuinely absent ledger needs no barrier.
      try { await lstat(join(getHaloDir(), 'usage.db')) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        if (!service && !shuttingDown) return
      }
    }
    await getUsageService().markDeleted(kind, key)
  } catch (error) {
    console.warn('[Usage] Permanent deletion blocked: name removal not confirmed', { kind, count: typeof key === 'string' ? 1 : key.length })
    throw error
  }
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
  shuttingDown = true
  readGeneration++
  service = undefined
  await previous?.close()
}
