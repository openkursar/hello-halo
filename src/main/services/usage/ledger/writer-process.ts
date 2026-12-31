/// <reference types="electron-vite/node" />
import { randomUUID } from 'node:crypto'
import { utilityProcess, type UtilityProcess } from 'electron'
import type { DeliveryRetentionStamp } from '../telemetry-contract'
import { advertiseHost } from './host-presence'
import type { WriterInput, WriterMethod, WriterOutput, WriterReply } from './writer-protocol'

const IDLE_MS = 60_000
const RPC_TIMEOUT_MS = 30_000

export function createWriterProcess(database: string, changed: (reset: boolean) => void, busy: () => boolean, canCloseCleanly: () => boolean,
  retentionStamp?: DeliveryRetentionStamp) {
  const host = { runId: randomUUID(), pid: process.pid, presence: true }
  let releaseHost: (() => void) | undefined
  let child: UtilityProcess | undefined
  let starting: Promise<UtilityProcess> | undefined
  let retiring: Promise<void> | undefined
  let exited: Promise<void> | undefined
  let idle: NodeJS.Timeout | undefined
  let heartbeat: NodeJS.Timeout | undefined
  let stopped = false
  let sequence = 0
  let failures = 0
  let retryAt = 0
  let lastFailure = -Infinity
  const pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void; timeout: NodeJS.Timeout }>()

  function rejectPending() {
    for (const job of pending.values()) {
      clearTimeout(job.timeout)
      job.reject(new Error('USAGE_WRITER_EXITED'))
    }
    pending.clear()
  }

  function stop() {
    clearTimeout(idle)
    const worker = child
    if (!worker) return
    child = undefined
    rejectPending()
    if (!worker.kill()) worker.once('spawn', () => worker.kill())
  }

  function failed() {
    const now = Date.now()
    failures = now - lastFailure >= 60_000 ? 1 : failures + 1
    lastFailure = now
    retryAt = now + Math.min(60_000, 250 * 2 ** Math.min(8, failures - 1))
  }

  async function waitForExit() {
    if (!exited) return
    let deadline: NodeJS.Timeout | undefined
    const timeout = new Promise<void>((_, reject) => {
      deadline = setTimeout(() => reject(new Error('USAGE_WRITER_UNAVAILABLE')), 3_000).unref()
    })
    try { await Promise.race([exited, timeout]) } finally { clearTimeout(deadline) }
  }

  async function launch() {
    // A kill request is not proof of exit. Never open the file in a second writer.
    await waitForExit()
    if (stopped || Date.now() < retryAt) throw new Error('USAGE_WRITER_UNAVAILABLE')
    const { default: path } = await import('./write-worker.ts?modulePath')
    if (stopped) throw new Error('USAGE_WRITER_UNAVAILABLE')
    releaseHost ??= await advertiseHost(database, host.runId)
    if (stopped) { endPresence(); throw new Error('USAGE_WRITER_UNAVAILABLE') }
    const worker = utilityProcess.fork(path, [], { serviceName: 'Halo usage ledger' })
    child = worker
    exited = new Promise<void>(resolve => worker.once('exit', code => {
      if (child === worker) {
        console.warn('[Usage] Writer exited unexpectedly', { code, pending: pending.size })
        child = undefined
        failed()
        rejectPending()
        clearTimeout(idle)
      }
      clearInterval(heartbeat)
      exited = undefined
      resolve()
    }))
    heartbeat = setInterval(() => console.info('[Usage] Writer state', { pending: pending.size, requests: sequence, failures }), 300_000).unref()
    worker.once('error', () => {
      console.warn('[Usage] Fatal writer process error', { pending: pending.size })
      if (worker === child) { failed(); stop() }
    })
    worker.on('message', (reply: WriterReply) => {
      if (worker !== child) return
      if ('maintenance' in reply) { changed(reply.maintenance); scheduleIdle(); return }
      const job = pending.get(reply.id)
      if (!job) return
      clearTimeout(job.timeout)
      pending.delete(reply.id)
      if (reply.error) job.reject(new Error(reply.error))
      else job.resolve(reply.result)
      scheduleIdle()
    })
    return worker
  }

  function scheduleIdle() {
    clearTimeout(idle)
    if (pending.size || stopped || !child) return
    idle = setTimeout(() => {
      if (busy() || pending.size) { scheduleIdle(); return }
      retiring = close(canCloseCleanly(), true).finally(() => { retiring = undefined })
    }, IDLE_MS).unref()
  }

  async function call<K extends WriterMethod>(method: K, input: WriterInput<K>, ledgerId?: string): Promise<WriterOutput<K>> {
    if (retiring) await retiring
    if (stopped || pending.size >= 32) throw new Error('USAGE_WRITER_UNAVAILABLE')
    const worker = child ?? await (starting ??= launch().catch(error => {
      if (!stopped && Date.now() >= retryAt) { failed(); console.warn('[Usage] Could not start isolated writer', { failures }) }
      throw error
    }).finally(() => { starting = undefined }))
    if (child !== worker || pending.size >= 32 || stopped) throw new Error('USAGE_WRITER_UNAVAILABLE')
    clearTimeout(idle)
    return new Promise<WriterOutput<K>>((resolve, reject) => {
      const id = ++sequence
      const timeout = setTimeout(() => {
        console.warn('[Usage] Writer stalled; stopping process', { method, pending: pending.size })
        failed()
        stop()
      }, RPC_TIMEOUT_MS).unref()
      pending.set(id, { resolve: value => resolve(value as WriterOutput<K>), reject, timeout })
      try { worker.postMessage({ id, method, input, host, database, ledgerId, retentionStamp: retentionStamp?.() }) }
      catch {
        console.warn('[Usage] Could not send writer operation', { method })
        failed()
        stop()
      }
    })
  }

  async function close(clean: boolean, idle: boolean) {
    if (!child && !starting) return
    try {
      if (!await call('close', { clean, idle })) return
    } catch { console.warn('[Usage] Writer close not acknowledged', { idle }) }
    stop()
    await waitForExit().catch(() => console.warn('[Usage] Waiting for writer exit before any restart'))
  }
  function endPresence() {
    releaseHost?.()
    releaseHost = undefined
  }
  function terminate() { stopped = true; stop(); endPresence() }
  return { call, terminate, close: (clean: boolean) => close(clean, false).finally(endPresence) }
}
