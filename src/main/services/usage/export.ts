/// <reference types="electron-vite/node" />
import { utilityProcess } from 'electron'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CsvJob } from './query/csv-worker'
import type { planUsageCsv } from './query/csv'

async function writeSnapshot(job: CsvJob, signal: AbortSignal) {
  const { default: workerPath } = await import('./query/csv-worker.ts?modulePath')
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const child = utilityProcess.fork(workerPath, [], { serviceName: 'Halo usage export' })
    let result: string | undefined
    const stop = () => { child.kill() }
    const deadline = setTimeout(() => {
      console.warn('[Usage] Stopping stalled CSV writer')
      stop()
    }, 60_000).unref()
    child.once('error', () => { console.warn('[Usage] CSV process failed'); stop() })
    child.once('exit', () => {
      clearTimeout(deadline)
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(signal.reason)
      else if (result === 'ok') resolve()
      else reject(new Error(result === 'USAGE_EXPORT_TOO_LARGE' ? result : 'USAGE_EXPORT_FAILED'))
    })
    child.once('message', (code: string) => { result = code; stop() })
    child.once('spawn', () => { if (signal.aborted) stop(); else child.postMessage(job) })
    signal.addEventListener('abort', stop, { once: true })
  })
}

export function createCsvExports(snapshot: () => Promise<Pick<CsvJob, 'database' | 'ledgerId'>>) {
  const active = new Map<AbortController, Promise<unknown>>()
  return {
    async write<T>(plan: ReturnType<typeof planUsageCsv>, signal: AbortSignal,
      destination: string | null, deliver: (file: string, signal: AbortSignal) => Promise<T>) {
      if (active.size >= 2) throw new Error('USAGE_EXPORT_BUSY')
      const controller = new AbortController()
      const abort = () => controller.abort()
      signal.throwIfAborted()
      signal.addEventListener('abort', abort, { once: true })
      const task = (async () => {
        const { database, ledgerId } = await snapshot()
        controller.signal.throwIfAborted()
        const dir = await mkdtemp(join(destination ? dirname(destination) : tmpdir(), '.halo-usage-export-'))
        const output = join(dir, plan.fileName)
        try {
          await writeSnapshot({ database, ledgerId, output, plan }, controller.signal)
          controller.signal.throwIfAborted()
          if (destination) await rename(output, destination)
          return await deliver(destination ?? output, controller.signal)
        } finally {
          try { await rm(dir, { force: true, recursive: true }) }
          catch (error) { console.warn('[Usage] Could not remove CSV staging directory', { code: (error as NodeJS.ErrnoException).code }) }
        }
      })()
      active.set(controller, task)
      try { return await task } finally { signal.removeEventListener('abort', abort); active.delete(controller) }
    },
    async cancelAll() {
      for (const controller of active.keys()) controller.abort()
      await Promise.allSettled(active.values())
    },
  }
}
