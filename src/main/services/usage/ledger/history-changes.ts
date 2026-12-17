import type Database from 'better-sqlite3'

interface HistoryWindow { from: string; to: string; revision: number }
const windows = new WeakMap<Database.Database, Map<string, HistoryWindow>>()

// A ledger with no historical readers has no tracking state. Both queries and writes use capture-local day keys.
export function tokenHistoryWindow(db: Database.Database, from: string, to: string): HistoryWindow {
  let history = windows.get(db)
  if (!history) { history = new Map(); windows.set(db, history) }
  const key = `${from}:${to}`
  const window = history.get(key) ?? { from, to, revision: 0 }
  history.delete(key)
  history.set(key, window)
  if (history.size > 8) {
    const oldest = history.keys().next().value!
    history.get(oldest)!.revision++
    history.delete(oldest)
  }
  return window
}

export function markUsageTokenDayChanged(db: Database.Database, day?: string) {
  const history = windows.get(db)
  if (history) for (const window of history.values()) {
    if (!day || (day >= window.from && day < window.to)) window.revision++
  }
}
