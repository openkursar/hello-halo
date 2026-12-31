import type Database from 'better-sqlite3'

interface HistoryWindow { from: string; to: string; revision: number }
const windows = new WeakMap<Database.Database, Map<string, HistoryWindow>>()

// Capture the exact days touched by projections, including corrections to prior dispatches.
const changes = new WeakMap<Database.Database, { days: Set<string>; work: Set<string> }>()

export function markWorkDayChanged(db: Database.Database, day?: string) {
  const work = changes.get(db)?.work
  if (work) work.add(work.size >= 32 ? '*' : day ?? '*')
}

export function trackTokenDays<T>(db: Database.Database, write: () => T) {
  const days = new Set<string>()
  const work = new Set<string>()
  changes.set(db, { days, work })
  try {
    const result = write()
    return { ...result, days: days.has('*') ? null : [...days], workDays: work.has('*') ? null : [...work] }
  } finally { changes.delete(db) }
}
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
  const days = changes.get(db)?.days
  markWorkDayChanged(db, day)
  if (days) days.add(days.size >= 32 ? '*' : day ?? '*')
  const history = windows.get(db)
  if (history) for (const window of history.values()) {
    if (!day || (day >= window.from && day < window.to)) window.revision++
  }
}
