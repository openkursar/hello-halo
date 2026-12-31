import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { analytics } from '../analytics'
import type { UsageChannel } from '../analytics/usage'
import type { DeliveryRead, UsageTelemetryAck, UsageTelemetryGrant, UsageTelemetryPage } from './telemetry-contract'

const TICK_MS = 60_000
const MAX_BACKOFF_MS = 30 * TICK_MS
const BATCHES_PER_TICK = 10

interface UsageTelemetryUploaderDeps {
  read(grant: UsageTelemetryGrant): Promise<DeliveryRead> | DeliveryRead
  checkpoint(ack: UsageTelemetryAck): Promise<void> | void
  paused(): boolean
  // Storage pressure prevents new reads, not acknowledgement of an already sent batch.
  suspended?(): boolean
  changed?(): void
  channel?: () => UsageChannel | null
  now?: () => number
  random?: () => number
}

export function createUsageTelemetryUploader(deps: UsageTelemetryUploaderDeps) {
  const now = deps.now ?? Date.now
  const random = deps.random ?? Math.random
  const current = deps.channel ?? (() => analytics.usageChannel())
  let timer: NodeJS.Timeout | undefined
  let controller: AbortController | undefined
  let stopped = false
  let dirty = false
  let backoffMs = 0
  let resumeAt = 0
  let rejected = false
  let active: UsageChannel | null = null
  let lastSample = 0
  let lastProduced = 0
  let confirmed = 0

  function backoff(reason: 'receiver' | 'ledger', status?: number, retryAfterMs = 0) {
    backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs ? 2 * backoffMs : TICK_MS)
    const delay = Math.max(retryAfterMs, Math.round(backoffMs * (1 + random() * 0.2)))
    resumeAt = now() + delay
    console.warn('[UsageTelemetry] Delivery backed off', { reason, status, delay })
  }

  function cancel() {
    if (controller) {
      dirty = true
      controller.abort()
    }
  }

  function reset() {
    cancel()
    clearTimeout(timer)
    timer = undefined
    dirty = false
    lastProduced = confirmed = 0
    lastSample = now()
  }

  function deactivate() {
    cancel()
    if (timer) clearTimeout(timer)
    timer = undefined
    if (active && !stopped) deps.changed?.()
    active?.signal.removeEventListener('abort', deactivate)
    active = null
  }

  function activate() {
    const channel = stopped ? null : current()
    if (active !== channel) {
      deactivate()
      if (channel && !channel.signal.aborted) {
        active = channel
        channel.signal.addEventListener('abort', deactivate, { once: true })
        rejected = false
        backoffMs = resumeAt = lastProduced = confirmed = 0
        lastSample = now()
      }
    }
    return active
  }

  async function tick() {
    const channel = activate()
    if (!channel || rejected || controller || deps.paused() || now() < resumeAt) return
    const startedAt = now()
    const running = new AbortController()
    controller = running
    const valid = () => !running.signal.aborted && channel === current() && !channel.signal.aborted && !deps.paused()
    let latest: UsageTelemetryPage | null = null
    let accepted = 0
    let through = 0
    try {
      for (let index = 0; index < BATCHES_PER_TICK && valid(); index++) {
        if (index) await yieldToLoop()
        if (!valid() || deps.suspended?.()) break
        dirty = false
        const page = await deps.read(channel.grant)
        if (!valid() || page === 'empty' || page === null) break
        if (page === 'rebuilding') { dirty = true; break }
        if (page.receipt.generation !== channel.grant.stamp.generation) throw new Error('USAGE_GRANT_CHANGED')
        latest = page
        dirty ||= page.pending > page.tickets.length
        if (page.batch) {
          const result = await channel.send(page.batch, running.signal)
          if (!valid()) break
          if (result === 'cancelled' || result === 'unavailable') { dirty = true; break }
          const count = result === 'accepted' ? page.tickets.length : result.accepted ?? 0
          const uncertain = channel.grant.ack === 'legacy' && result !== 'accepted'
          if (count > 0 || uncertain) {
            through = page.tickets[uncertain ? page.tickets.length - 1 : count - 1]
            await deps.checkpoint({ ...page.receipt, through, accepted: count, uncertain })
            if (!valid()) break
            accepted += count
            confirmed += count
          }
          if (result !== 'accepted') {
            dirty ||= !uncertain && count < page.tickets.length
            if (result.kind === 'retry') backoff('receiver', result.status, result.retryAfterMs)
            else {
              rejected = true
              deps.changed?.()
              console.warn('[UsageTelemetry] Receiver rejected batch; paused until reauthorization', { status: result.status })
            }
            break
          }
          backoffMs = resumeAt = 0
        }
        if (!page.more || now() - startedAt >= TICK_MS / 2) break
        const age = page.oldestAt === null ? 0 : now() - page.oldestAt
        if (age < TICK_MS && index >= 1) break
      }
    } catch {
      if (!running.signal.aborted) {
        dirty = true
        backoff('ledger')
      }
    } finally {
      if (controller === running) controller = undefined
      if (latest && !running.signal.aborted && now() - lastSample >= TICK_MS) {
        const minutes = (now() - lastSample) / TICK_MS
        console.log('[UsageTelemetry] Delivery state', { through, accepted, pendingAtRead: latest.pending,
          oldestMs: latest.oldestAt === null ? null : Math.max(0, now() - latest.oldestAt),
          producedPerMin: Math.round(Math.max(0, latest.produced - lastProduced) / minutes),
          acceptedPerMin: Math.round(confirmed / minutes) })
        lastProduced = latest.produced
        lastSample = now()
        confirmed = 0
      }
    }
  }

  function schedule(delay: number) {
    if (!dirty || !active || stopped || rejected || timer || deps.paused() || deps.suspended?.()) return
    timer = setTimeout(() => {
      timer = undefined
      const started = now()
      void (dirty ? tick() : Promise.resolve()).finally(() => {
        schedule(Math.max(1_000, TICK_MS - (now() - started)))
      })
    }, delay).unref()
  }

  return {
    start() { if (activate()) schedule(Math.round((0.5 + random()) * TICK_MS)) },
    stamp() {
      const channel = activate()
      return channel && !rejected ? channel.grant.stamp : null
    },
    resume(pending = false) {
      if (controller) return
      dirty ||= pending
      schedule(TICK_MS)
    },
    capture() {
      const channel = activate()
      if (!channel || rejected) return undefined
      dirty = true
      if (!timer && !controller) schedule(Math.round((0.5 + random()) * TICK_MS))
      return channel.grant.stamp
    },
    committed() {
      if (!active || rejected) return
      dirty = true
      if (!controller) schedule(TICK_MS)
    },
    cancel,
    reset,
    stop() { stopped = true; deactivate() },
    tick,
  }
}
