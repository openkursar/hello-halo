import Database from 'better-sqlite3'
import { createProjections, usageMigrations } from './schema'

// Compare against the reader's own empty schema, not the newer ledger's version number.
// Only called once when opening a newer database. No historical rows are inspected.
export function hasCompatibleReadSchema(db: Database.Database): boolean {
  const expected = new Database(':memory:')
  try {
    for (const migration of usageMigrations) migration.up(expected)
    expected.exec(createProjections)
    const tables = expected.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND (
      name GLOB 'p_*' OR name IN ('fact', 'dim', 'meta', 'expired_activity', 'usage_history_loss', 'usage_review_loss', 'archive_tokens', 'archive_call', 'archive_segment',
        'archive_input_profile', 'archive_input_source', 'archive_input_produced'))`).pluck().all() as string[]
    const columns = expected.prepare('SELECT name, type FROM pragma_table_info(?)')
    const actual = db.prepare('SELECT name, type FROM pragma_table_info(?)')
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
    for (const name of tables) {
      if (!table.get(name)) return false
      const known = columns.all(name) as { name: string; type: string }[]
      const fields = new Map(actual.raw().all(name) as [string, string][])
      if (known.some(column => fields.get(column.name) !== column.type)) return false
    }
    // The activity reader explicitly requires this index for bounded receipt lookup.
    db.prepare('SELECT payload FROM fact INDEXED BY fact_receipt WHERE request_id = ? LIMIT 0')
    return true
  } catch (error) {
    console.warn('[Usage] Could not verify the newer ledger read schema', { code: (error as NodeJS.ErrnoException).code })
    return false
  } finally { expected.close() }
}
