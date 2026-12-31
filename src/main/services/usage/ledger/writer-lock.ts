import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'

// A zero-byte sibling stays put across atomic replacement. SQLite's OS lock dies with
// this writer, without holding a transaction on the ledger or stealing stale locks.
export function lockWriter(path: string) {
  mkdirSync(dirname(path), { recursive: true })
  const lock = new Database(`${path}.writer`, { timeout: 0 })
  try {
    lock.exec('BEGIN IMMEDIATE')
    return () => lock.close()
  } catch (error) {
    lock.close()
    if ((error as NodeJS.ErrnoException).code === 'SQLITE_BUSY') throw new Error('USAGE_LEDGER_BUSY')
    throw error
  }
}
