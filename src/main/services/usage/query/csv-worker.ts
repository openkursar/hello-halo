import Database from 'better-sqlite3'
import { closeSync, openSync, statfsSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { usageCsvLines, type planUsageCsv } from './csv'
import { diskFloor } from '../ledger/storage-budget'

export interface CsvJob {
  database: string
  ledgerId: string
  output: string
  plan: ReturnType<typeof planUsageCsv>
}

const MAX_BYTES = 64 * 1024 * 1024

function writeCsv({ database, ledgerId, output, plan }: CsvJob) {
  const disk = statfsSync(dirname(output))
  if (disk.bavail * disk.bsize < diskFloor + 2 * MAX_BYTES) throw new Error('USAGE_STORAGE_PAUSED')
  const db = new Database(database, { readonly: true, fileMustExist: true })
  try {
    const fd = openSync(output, 'wx', 0o600)
    try {
      db.transaction(() => {
        if (db.prepare("SELECT value FROM meta WHERE key = 'ledger_id'").pluck().get() !== ledgerId) throw new Error('USAGE_LEDGER_CHANGED')
        let batch = ''
        let bytes = 0
        for (const row of usageCsvLines(db, plan)) {
          bytes += Buffer.byteLength(row)
          if (bytes > MAX_BYTES) throw new Error('USAGE_EXPORT_TOO_LARGE')
          batch += row
          if (batch.length >= 32_768) { writeFileSync(fd, batch); batch = '' }
        }
        if (batch) writeFileSync(fd, batch)
      })()
    } finally { closeSync(fd) }
  } finally { db.close() }
}

process.parentPort.once('message', ({ data }: { data: CsvJob }) => {
  try {
    writeCsv(data)
    process.parentPort.postMessage('ok')
  } catch (error) {
    const code = error instanceof Error && error.message === 'USAGE_EXPORT_TOO_LARGE' ? error.message : 'USAGE_EXPORT_FAILED'
    if (code === 'USAGE_EXPORT_FAILED') console.warn('[Usage] CSV worker could not write the snapshot', { code: (error as NodeJS.ErrnoException).code })
    process.parentPort.postMessage(code)
  }
})
