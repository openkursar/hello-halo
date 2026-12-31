import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { USAGE_PAGE_SIZE, type UsagePage, type UsageQuery, type UsageRange } from '../../../../shared/types/usage'

const windowSize = USAGE_PAGE_SIZE * 10
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32)

// The commit is a fast path, not the validity boundary. After a write, compare the
// ordered rows already on screen in the same read transaction as the next page.
export function listPage(db: Database.Database, query: UsageQuery, range: UsageRange, selection: readonly unknown[], cursor?: string) {
  const match = typeof cursor === 'string' ? /^(\d{1,10}):([\da-f]{32})(?::(\d{1,16}):([\da-f]{32}))?$/.exec(cursor) : null
  const requested = Number(match?.[1] ?? 0)
  if (cursor !== undefined && (!requested || requested % USAGE_PAGE_SIZE)) throw new Error('Invalid usage cursor')
  const meta = db.prepare('SELECT value FROM meta WHERE key = ?').pluck()
  const scope = digest([meta.get('ledger_id'), query, range, selection])
  const commit = String(meta.get('commit_seq'))
  const identity = (offset: number, version: string, prefix: string) => digest([scope, offset, version, prefix])
  const valid = match && match[4] && match[2] === identity(requested, match[3], match[4])

  return function page<T>(read: (limit: number, offset: number) => T[]): UsagePage<T> {
    function result(rows: T[], offset: number, prefix: string): UsagePage<T> {
      const visible = rows.slice(0, USAGE_PAGE_SIZE)
      const next = offset + USAGE_PAGE_SIZE
      let nextCursor = null
      if (rows.length > USAGE_PAGE_SIZE) {
        const hash = digest([prefix, visible])
        nextCursor = `${next}:${identity(next, commit, hash)}:${commit}:${hash}`
      }
      return { rows: visible, nextCursor, ...(cursor !== undefined && !offset && { restarted: true }) }
    }
    if (!valid) return result(read(USAGE_PAGE_SIZE + 1, 0), 0, scope)
    if (match[3] === commit) return result(read(USAGE_PAGE_SIZE + 1, requested), requested, match[4])

    let prefix = scope
    let first: T[] | undefined
    for (let start = 0; ; start += windowSize) {
      const remaining = requested - start
      const last = remaining <= windowSize
      const rows = read(last ? remaining + USAGE_PAGE_SIZE + 1 : windowSize, start)
      first ??= rows.slice(0, USAGE_PAGE_SIZE + 1)
      const count = Math.min(remaining, windowSize)
      if (rows.length < count) return result(first, 0, scope)
      for (let i = 0; i < count; i += USAGE_PAGE_SIZE) prefix = digest([prefix, rows.slice(i, i + USAGE_PAGE_SIZE)])
      if (last) return prefix === match[4] ? result(rows.slice(count), requested, prefix) : result(first, 0, scope)
    }
  }
}
