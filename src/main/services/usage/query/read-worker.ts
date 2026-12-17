import Database from 'better-sqlite3'
import type { UsageStatus } from '../../../../shared/types/usage'
import { createUsageDetails } from './detail'
import { createUsageQueries } from './read'

export type ReadMethods = Pick<ReturnType<typeof createUsageQueries>, 'summary' | 'breakdown' | 'activities' | 'trend'> &
  Pick<ReturnType<typeof createUsageDetails>, 'tools' | 'drills'>
export type ReadJob = {
  [K in keyof ReadMethods]: { method: K; input: Parameters<ReadMethods[K]>[0]; id: number; database: string; status: UsageStatus }
}[keyof ReadMethods]

function read(job: ReadJob) {
  const db = new Database(job.database, { readonly: true, fileMustExist: true })
  try {
    const ledger = { open: () => db, status: () => job.status }
    const reads = createUsageQueries(ledger)
    return db.transaction(() => {
      switch (job.method) {
        case 'summary': return reads.summary(job.input)
        case 'trend': return reads.trend(job.input)
        case 'activities': return reads.activities(job.input)
        case 'breakdown': return reads.breakdown(job.input)
        case 'tools': return createUsageDetails(ledger, reads).tools(job.input)
        case 'drills': return createUsageDetails(ledger, reads).drills(job.input)
      }
    })()
  } finally { db.close() }
}

process.parentPort.on('message', ({ data }: { data: ReadJob }) => {
  try {
    process.parentPort.postMessage({ id: data.id, result: read(data) })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    const code = /^(Invalid usage|Too many usage)/.test(message) ? message : 'USAGE_READ_FAILED'
    if (code === 'USAGE_READ_FAILED') console.warn('[Usage] Snapshot read failed', { method: data.method, code: (error as NodeJS.ErrnoException).code })
    process.parentPort.postMessage({ id: data.id, error: code })
  }
})
