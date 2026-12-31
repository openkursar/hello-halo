import Database from 'better-sqlite3'
import type { UsageQuery } from '../../../../shared/types/usage'
import { markUsageTokenDayChanged } from '../ledger/history-changes'
import type { LedgerCommit, LedgerSnapshot } from '../ledger/writer-protocol'
import { findUsageAnomalies } from './anomalies'
import { createUsageDetails } from './detail'
import type { ActivitySnapshot } from './activity-snapshot'
import { createUsageQueries } from './read'
import { runSummary } from './run-summary'
import { reviewUsage, workActivities, workPage } from './work'

export type ReadMethods = Pick<ReturnType<typeof createUsageQueries>, 'summary' | 'breakdown' | 'activities' | 'trend'> &
  Pick<ReturnType<typeof createUsageDetails>, 'tools' | 'drills' | 'detail' | 'messages' | 'sources'> &
  { anomalies: (input: UsageQuery) => Awaited<ReturnType<typeof findUsageAnomalies>>
    work: (input: Parameters<typeof workPage>[1]) => ReturnType<typeof workPage>
    workActivities: (input: Parameters<typeof workActivities>[1]) => ReturnType<typeof workActivities>
    runSummary: (input: Parameters<typeof runSummary>[1]) => ReturnType<typeof runSummary>
    review: (input: Parameters<typeof reviewUsage>[1]) => ReturnType<typeof reviewUsage> }
export type ReadJob = {
  [K in keyof ReadMethods]: LedgerSnapshot & { method: K; input: Parameters<ReadMethods[K]>[0]; id: number; activity?: ActivitySnapshot }
}[keyof ReadMethods]

let db: Database.Database | undefined
let generation: string | undefined
let revision = -1

function invalidate(change: LedgerCommit) {
  if (!db || change.ledgerId !== generation || change.commit <= revision) return
  if (!change.days || change.commit !== revision + 1) markUsageTokenDayChanged(db)
  else for (const day of change.days) markUsageTokenDayChanged(db, day)
  revision = change.commit
}

async function read(job: ReadJob, retain: (snapshot: ActivitySnapshot) => void) {
  if (!db || generation !== job.ledgerId) {
    db?.close()
    db = new Database(job.database, { readonly: true, fileMustExist: true })
    generation = job.ledgerId
    revision = -1
  }
  const connection = db
  connection.exec('BEGIN')
  try {
    const meta = connection.prepare('SELECT value FROM meta WHERE key = ?').pluck()
    if (meta.get('ledger_id') !== job.ledgerId) throw new Error('USAGE_LEDGER_CHANGED')
    // A read can race ahead of the IPC acknowledgement or miss one after a writer crash.
    const commit = Number(meta.get('commit_seq'))
    if (commit !== revision) { markUsageTokenDayChanged(connection); revision = commit }
    const start = meta.get('recording_started_at')
    const since = meta.get('detail_since')
    const detailSince = since == null ? undefined : Number(since)
    const ledger = { open: () => connection, status: () => ({ ...job.status, detailSince, recordingStartedAt: start == null ? null : Number(start) }) }
    const reads = createUsageQueries(ledger)
    switch (job.method) {
      case 'summary': return reads.summary(job.input)
      case 'trend': return reads.trend(job.input)
      case 'activities': return reads.activities(job.input)
      case 'work': return workPage(reads, job.input)
      case 'workActivities': return workActivities(reads, job.input)
      case 'review': return reviewUsage(connection, job.input)
      case 'runSummary': return runSummary(connection, job.input)
      case 'breakdown': return reads.breakdown(job.input)
      case 'tools': return createUsageDetails(ledger, reads).tools(job.input)
      case 'drills': return createUsageDetails(ledger, reads).drills(job.input)
      case 'sources': return createUsageDetails(ledger, reads).sources(job.input)
      case 'messages': return createUsageDetails(ledger, reads).messages(job.input)
      case 'detail': return createUsageDetails(ledger, reads, Date.now, { snapshot: job.activity, retain }).detail(job.input)
      case 'anomalies': return await findUsageAnomalies(reads, job.input)
    }
  } finally { connection.exec('ROLLBACK') }
}

async function respond(data: ReadJob | LedgerCommit) {
  if (!('id' in data)) { invalidate(data); return }
  try {
    let activity: ActivitySnapshot | undefined
    const result = await read(data, snapshot => { activity = snapshot })
    process.parentPort.postMessage({ id: data.id, result, activity })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    const code = /^(Invalid usage|Too many usage|Too many message|USAGE_[A-Z_]+$)/.test(message) ? message : 'USAGE_READ_FAILED'
    if (code === 'USAGE_READ_FAILED') console.warn('[Usage] Snapshot read failed', { method: data.method, code: (error as NodeJS.ErrnoException).code })
    process.parentPort.postMessage({ id: data.id, error: code })
  }
}

process.on('unhandledRejection', () => {
  console.error('[Usage] Aborting query process after an unhandled rejection')
  process.exit(1)
})
let pending = Promise.resolve()
process.parentPort.on('message', ({ data }: { data: ReadJob | LedgerCommit }) => {
  pending = pending.then(() => respond(data))
})
