/// <reference types="electron-vite/node" />
import { utilityProcess, type UtilityProcess } from 'electron'
import type { UsageDatabase } from '../ledger/database'
import type { ReadMethods } from './read-worker'

export function createBackgroundReads(ledger: UsageDatabase) {
  let child: UtilityProcess | undefined
  let idle: NodeJS.Timeout | undefined
  let deadline: NodeJS.Timeout | undefined
  let stopping: Promise<void> | undefined
  let sequence = 0
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

  function stop() {
    clearTimeout(idle)
    clearTimeout(deadline)
    for (const job of pending.values()) job.reject(new Error('USAGE_READ_CANCELLED'))
    pending.clear()
    if (!child) return stopping
    const active = child
    child = undefined
    stopping = new Promise<void>(resolve => active.once('exit', () => { stopping = undefined; resolve() }))
    if (!active.kill()) active.once('spawn', () => active.kill())
    return stopping
  }

  function watchProgress() {
    clearTimeout(deadline)
    if (!pending.size) {
      idle = setTimeout(stop, 5_000).unref()
      return
    }
    deadline = setTimeout(() => {
      console.warn('[Usage] Cancelling stalled query process', { pending: pending.size })
      void stop()
    }, 30_000).unref()
  }

  function start(path: string) {
    const worker = utilityProcess.fork(path, [], { serviceName: 'Halo usage queries' })
    worker.on('message', ({ id, error, result }) => {
      const job = pending.get(id)
      if (!job) return
      pending.delete(id)
      if (error) job.reject(new Error(error))
      else job.resolve(result)
      watchProgress()
    })
    let fatal = false
    worker.once('error', () => { fatal = true })
    worker.once('exit', code => {
      if (child !== worker) return
      child = undefined
      clearTimeout(deadline)
      console.warn('[Usage] Query process exited unexpectedly', { code, fatal, pending: pending.size })
      for (const job of pending.values()) job.reject(new Error('USAGE_READ_FAILED'))
      pending.clear()
      clearTimeout(idle)
    })
    return worker
  }

  async function dispatch(id: number, method: keyof ReadMethods, input: unknown) {
    try {
      const { default: path } = await import('./read-worker.ts?modulePath')
      if (stopping) await stopping
      if (!pending.has(id)) return
      const database = ledger.open().name
      const status = ledger.status()
      child ??= start(path)
      child.postMessage({ id, database, method, input, status })
    } catch (error) {
      console.warn('[Usage] Could not dispatch query', { method, code: (error as NodeJS.ErrnoException).code })
      pending.get(id)?.reject(new Error('USAGE_READ_FAILED'))
      pending.delete(id)
      if (!pending.size) void stop()
    }
  }

  function read<K extends keyof ReadMethods>(method: K, input: Parameters<ReadMethods[K]>[0]) {
    return new Promise<ReturnType<ReadMethods[K]>>((resolve, reject) => {
      if (pending.size >= 16) throw new Error('USAGE_READ_BUSY')
      clearTimeout(idle)
      const id = ++sequence
      pending.set(id, { resolve: value => resolve(value as ReturnType<ReadMethods[K]>), reject })
      if (pending.size === 1) watchProgress()
      void dispatch(id, method, input)
    })
  }

  return { read, stop }
}
