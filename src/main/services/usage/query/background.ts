/// <reference types="electron-vite/node" />
import { utilityProcess, type UtilityProcess } from 'electron'
import type { LedgerSnapshot, LedgerCommit } from '../ledger/writer-protocol'
import type { ReadMethods } from './read-worker'
import { activityCursor, createActivitySnapshots, type ActivitySnapshot } from './activity-snapshot'

export function createBackgroundReads(snapshot: () => Promise<LedgerSnapshot>) {
  let child: UtilityProcess | undefined
  let modulePath: Promise<string> | undefined
  let idle: NodeJS.Timeout | undefined
  let deadline: NodeJS.Timeout | undefined
  let stopping: Promise<void> | undefined
  let sequence = 0
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

  const snapshots = createActivitySnapshots<ActivitySnapshot>()

  function stop() {
    snapshots.clear()
    return stopReader()
  }

  function stopReader() {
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
      idle = setTimeout(stopReader, 5_000).unref()
      return
    }
    deadline = setTimeout(() => {
      console.warn('[Usage] Cancelling stalled query process', { pending: pending.size })
      void stop()
    }, 30_000).unref()
  }

  function start(path: string) {
    const worker = utilityProcess.fork(path, [], { serviceName: 'Halo usage queries' })
    worker.on('message', ({ id, error, result, activity }) => {
      const job = pending.get(id)
      if (!job) return
      pending.delete(id)
      if (activity) snapshots.remember(activity)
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
      modulePath ??= import('./read-worker.ts?modulePath').then(module => module.default).catch(error => {
        modulePath = undefined
        throw error
      })
      const [path, state] = await Promise.all([modulePath, snapshot()])
      if (stopping) await stopping
      if (!pending.has(id)) return
      child ??= start(path)
      const cursor = method === 'detail' && activityCursor((input as { cursor?: unknown } | null)?.cursor)
      const activity = cursor ? snapshots.lookup(cursor.id) : undefined
      child.postMessage({ id, method, input, ...state, activity })
    } catch (error) {
      if (!pending.has(id)) return
      const code = error instanceof Error && /^USAGE_[A-Z_]+$/.test(error.message) ? error.message : 'USAGE_READ_FAILED'
      console.warn('[Usage] Could not dispatch query', { method, code, cause: (error as NodeJS.ErrnoException)?.code })
      pending.get(id)?.reject(new Error(code))
      pending.delete(id)
      if (!pending.size) void stop()
    }
  }

  function read<K extends keyof ReadMethods>(method: K, input: Parameters<ReadMethods[K]>[0]) {
    return new Promise<Awaited<ReturnType<ReadMethods[K]>>>((resolve, reject) => {
      if (pending.size >= 16) throw new Error('USAGE_READ_BUSY')
      clearTimeout(idle)
      const id = ++sequence
      pending.set(id, { resolve: value => resolve(value as Awaited<ReturnType<ReadMethods[K]>>), reject })
      if (pending.size === 1) watchProgress()
      void dispatch(id, method, input)
    })
  }

  function invalidate(commit: LedgerCommit) {
    try { child?.postMessage(commit) }
    catch { console.warn('[Usage] Reader missed commit notice', { commit: commit.commit }) }
  }
  return { read, stop, invalidate }
}
