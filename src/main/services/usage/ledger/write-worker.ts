import { createUsageDatabase, type UsageDatabase } from './database'
import { trackTokenDays } from './history-changes'
import { deliveryStatus, usageTelemetryLedger } from '../telemetry-ledger'
import type { WriterJob, WriterMethod, WriterOutput, WriterReply } from './writer-protocol'

const send = (reply: WriterReply) => process.parentPort.postMessage(reply)
let ledger: UsageDatabase | undefined
let retentionStamp: WriterJob['retentionStamp']
let previousProgress = 0
function maintenance(finished: boolean) {
  if (!finished && Date.now() - previousProgress < 1_000) return
  previousProgress = Date.now()
  send({ maintenance: finished })
}

async function execute(job: WriterJob): Promise<WriterOutput<WriterMethod>> {
  retentionStamp = job.retentionStamp
  const db = ledger ??= createUsageDatabase(job.database, Date.now, maintenance, job.host, () => retentionStamp)
  if (job.method === 'close') {
    if (job.input.idle && db.maintaining) return false
    db.close(job.input.clean, job.input.idle)
    return true
  }
  await db.openWorker(job.method === 'status' || job.method === 'read')
  if (job.method === 'status') return deliveryStatus(db, job.input)
  if (job.method === 'read') {
    const { recording, rebuilding, storage } = db.status()
    if (recording === 'not_started') return 'empty'
    if (recording !== 'on' || storage?.paused) return null
    if (!db.ready) return rebuilding && storage?.canRebuild ? 'rebuilding' : null
  }
  const connection = db.open()
  const ledgerId = db.getMeta('ledger_id')
  if (job.method === 'verify') {
    if (ledgerId === job.input.nextId) { db.verifyReplacement(ledgerId); return true }
    if (ledgerId === job.ledgerId) return false
    throw new Error('USAGE_LEDGER_CHANGED')
  }
  if (job.ledgerId && job.ledgerId !== ledgerId) throw new Error('USAGE_LEDGER_CHANGED')
  if (!ledgerId) throw new Error('USAGE_LEDGER_NOT_WRITABLE')
  const version = () => ({ ledgerId, commit: Number(db.getMeta('commit_seq')) })
  if (job.method === 'snapshot') {
    const status = db.status()
    if (!db.writable && (job.input.exporting || status.newerDatabase !== 'read_only')) throw new Error('USAGE_LEDGER_NOT_WRITABLE')
    if (db.writable && !db.ready) throw new Error('USAGE_LEDGER_REBUILDING')
    return { ...version(), database: job.input.exporting ? db.exportPath() : job.database, status }
  }
  if (!db.writable) throw new Error('USAGE_LEDGER_NOT_WRITABLE')
  switch (job.method) {
    case 'open': return version()
    case 'append': {
      const receipt = trackTokenDays(connection, () => db.append(job.input.facts, job.input.liveDispatches))
      return { ...receipt, ...version() }
    }
    case 'clear': return db.replaceWithEmpty(() => {}, job.input.nextId)
    case 'deleted': return db.markDeleted(job.input.kind, job.input.keys, true)
    case 'read': return usageTelemetryLedger(db).read(job.input)
    case 'checkpoint': return usageTelemetryLedger(db).checkpoint(job.input)
  }
}

async function respond(job: WriterJob) {
  try { send({ id: job.id, result: await execute(job) }) }
  catch (error) {
    const message = error instanceof Error ? error.message : ''
    const code = /^USAGE_[A-Z_]+$/.test(message) ? message : 'USAGE_WRITER_FAILED'
    if (code === 'USAGE_WRITER_FAILED') console.warn('[Usage] Writer operation failed', { method: job.method, code: (error as NodeJS.ErrnoException)?.code })
    send({ id: job.id, error: code })
  }
}

process.on('unhandledRejection', () => {
  console.error('[Usage] Aborting writer after an unhandled rejection')
  process.exit(1)
})
let pending = Promise.resolve()
process.parentPort.on('message', ({ data }: { data: WriterJob }) => {
  pending = pending.then(() => respond(data))
})
