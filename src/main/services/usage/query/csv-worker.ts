import Database from 'better-sqlite3'
import { closeSync, openSync, writeFileSync } from 'node:fs'
import { usageCsvLines, type planUsageCsv } from './csv'

export interface CsvJob {
  database: string
  output: string
  plan: ReturnType<typeof planUsageCsv>
}

function writeCsv({ database, output, plan }: CsvJob) {
  const db = new Database(database, { readonly: true, fileMustExist: true })
  try {
    const fd = openSync(output, 'wx', 0o600)
    try {
      db.transaction(() => {
        let batch = ''
        for (const row of usageCsvLines(db, plan)) {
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
