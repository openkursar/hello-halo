import { setImmediate as yieldToMain } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import type { UsageAnomaly, UsageQuery } from '../../../../shared/types/usage'
import { tokenHistoryWindow } from '../ledger/history-changes'
import { activityModelScope, usageScope, type createUsageQueries } from './read'
import { dayKey } from './period'

const DAY = 86_400_000
const sources = new Set(['space_chat', 'human_chat', 'automation', 'team'])
type DailyUsage = { index: number; value: number; estimated: number }
type Surge = { day: string; target: number | string; value: number; p95: number; estimated: number; baselineIncludesEstimates: boolean }
type Streak = Extract<UsageAnomaly, { type: 'consecutive_failures' }>
type Snapshot = { window: ReturnType<typeof tokenHistoryWindow>; revision: number; result: Promise<Surge[]> }
const cache = new WeakMap<Database.Database, Map<string, Snapshot>>()

async function tokenSurges(db: Database.Database, query: UsageQuery, from: number, end: string) {
  const first = from - 28 * DAY
  const until = Date.parse(end)
  const length = Math.round((until - first) / DAY)
  const since = Number(db.prepare("SELECT value FROM meta WHERE key='detail_since'").pluck().get()) || 0
  const gapDays = new Set<string>()
  const gaps = db.prepare(`SELECT first_day, last_day FROM p_gap WHERE last_day >= ? AND first_day < ?`)
    .iterate(dayKey(first), end) as Iterable<{ first_day: string; last_day: string }>
  for (const gap of gaps) {
    const start = Math.max(first, Date.parse(gap.first_day))
    const last = Math.min(until - DAY, Date.parse(gap.last_day))
    for (let day = start; day <= last; day += DAY) gapDays.add(dayKey(day))
  }
  const scope = usageScope(query, { models: true })
  const select = db.prepare(`SELECT day, app_dim, work_kind, SUM(total) AS tokens, SUM(estimated) AS estimated
    FROM p_daily_tokens WHERE day >= ? AND day < ?${scope.suffix}
    GROUP BY day, app_dim, work_kind HAVING SUM(complete + partial) > 0 ORDER BY day`)
  const history = new Map<number | string, DailyUsage[]>()
  const result: Surge[] = []
  for (let offset = 0; offset < length; offset += 7) {
    await yieldToMain()
    const days = Array.from({ length: Math.min(7, length - offset) }, (_, i) => dayKey(first + (offset + i) * DAY))
    const rows = select.all(days[0], dayKey(first + (offset + days.length) * DAY), ...scope.binds) as {
      day: string; app_dim: number; work_kind: string; tokens: number; estimated: number
    }[]
    let cursor = 0
    for (const [i, day] of days.entries()) {
      const index = i + offset
      const values = new Map<string | number, DailyUsage>()
      function add(target: string | number, row: typeof rows[number]) {
        const sample = values.get(target)
        if (!sample) values.set(target, { index, value: row.tokens, estimated: row.estimated })
        else { sample.value += row.tokens; sample.estimated += row.estimated }
      }
      while (cursor < rows.length && rows[cursor].day === day) {
        const row = rows[cursor++]
        if (row.app_dim) add(row.app_dim, row)
        add(sources.has(row.work_kind) ? row.work_kind : 'other', row)
      }
      if (first + index * DAY < since || gapDays.has(day)) continue
      for (const [target, current] of values) {
        const { value, estimated } = current
        let series = history.get(target)
        if (!series) { series = []; history.set(target, series) }
        while (series.length && series[0].index < index - 28) series.shift()
        if (index >= 28 && value >= 10_000 && series.length >= 14) {
          const rank = Math.ceil(.95 * series.length)
          const tolerance = series.length - rank
          let higher = 0
          // Usually just one or two baseline days rule out a surge, without sorting the window.
          for (const sample of series) {
            if ((2 * sample.value >= value || value - sample.value < 10_000) && ++higher > tolerance) break
          }
          if (higher <= tolerance) {
            const p95 = series.map(sample => sample.value).sort((a, b) => a - b)[rank - 1]
            result.push({ day, target, value, p95, estimated, baselineIncludesEstimates: series.some(sample => sample.estimated > 0) })
            result.sort((a, b) => (b.value - b.p95) - (a.value - a.p95))
            if (result.length > 2) result.pop()
          }
        }
        series.push(current)
      }
    }
  }
  return result
}

function readSurges(db: Database.Database, query: UsageQuery, from: number, end: string) {
  const window = tokenHistoryWindow(db, dayKey(from - 28 * DAY), end)
  let recent = cache.get(db)
  if (!recent) { recent = new Map(); cache.set(db, recent) }
  const key = JSON.stringify([query, from, end])
  const item = recent.get(key)
  if (item && item.window === window && item.revision === window.revision) return item.result
  const result = tokenSurges(db, query, from, end)
  recent.delete(key)
  recent.set(key, { window, revision: window.revision, result })
  if (recent.size > 8) recent.delete(recent.keys().next().value!)
  void result.catch(() => { if (recent.get(key)?.result === result) recent.delete(key) })
  return result
}

function failureStreak(db: Database.Database, query: UsageQuery, from: number, to: number, now: number): Streak | null {
  if (query.source && query.source !== 'all' && query.source !== 'automation') return null
  const scope = usageScope(query, { alias: 'a' })
  const models = activityModelScope(query, 'a.activity_id')
  const where = `a.work_kind = 'automation' AND a.app_dim <> 0${scope.suffix}${models.suffix}`
  const binds = [...scope.binds, ...models.binds]
  const candidates = db.prepare(`SELECT a.app_dim, dim.key, dim.deleted, COALESCE(dim.display_name, dim.key) AS name, MAX(a.first_started_at) AS recent
    FROM p_activity a JOIN dim ON dim.id = a.app_dim WHERE ${where} AND a.status = 'failed' AND a.first_started_at BETWEEN ? AND ?
    AND EXISTS (SELECT 1 FROM p_activity_day d WHERE d.activity_id = a.activity_id AND d.started > 0 AND d.day >= ? AND d.day < ?)
    GROUP BY a.app_dim ORDER BY recent DESC, a.app_dim`).all(...binds, from - DAY, now, dayKey(from), dayKey(to)) as
      { app_dim: number; key: string; name: string; deleted: number; recent: number }[]
  if (!candidates.length) return null
  const through = Number(db.prepare("SELECT value FROM meta WHERE key='evicted_through'").pluck().get()) || -1
  const triggerScope = usageScope(query, { alias: 'f' })
  const lastSkip = query.models?.length ? undefined : db.prepare(`SELECT f.occurred_at FROM fact f WHERE f.kind = 'trigger'
    AND f.work_kind = 'automation' AND f.activity_id IS NULL AND f.app_dim = ? AND f.occurred_at <= ?${triggerScope.suffix}
    AND json_extract(f.payload, '$.decision') IN ('skipped','rejected') ORDER BY f.occurred_at DESC LIMIT 1`)
  const latestOther = db.prepare(`SELECT MAX(COALESCE(a.first_started_at, a.accepted_at)) AS at FROM p_activity a
    WHERE ${where} AND a.app_dim = ? AND a.status <> 'failed' AND COALESCE(a.first_started_at, a.accepted_at) <= ?`)
  const count = db.prepare(`SELECT COUNT(*) AS count FROM p_activity a WHERE ${where} AND a.status = 'failed'
    AND a.app_dim = ? AND a.first_started_at > ? AND a.first_started_at <= ?`)
  for (const app of candidates) {
    const skip = lastSkip?.get(app.app_dim, now, ...triggerScope.binds) as { occurred_at: number } | undefined
    const other = latestOther.get(...binds, app.app_dim, now) as { at: number | null }
    const stop = Math.max(through, skip?.occurred_at ?? -1, other.at ?? -1)
    if (stop >= app.recent) continue
    const row = count.get(...binds, app.app_dim, stop, app.recent) as { count: number }
    if (row.count > 5) return { type: 'consecutive_failures', appId: app.key, name: app.deleted ? '' : app.name, deleted: Boolean(app.deleted), count: row.count, lastAt: app.recent }
  }
  return null
}

export async function findUsageAnomalies(queries: ReturnType<typeof createUsageQueries>, input: UsageQuery, now = Date.now()): Promise<UsageAnomaly[]> {
  const { db, query, current } = queries.context(input)
  if (query.offset !== 0) return []
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone: query.timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
  const surges = await readSurges(db, query, current.from, format.format(now))
  const name = db.prepare(`SELECT key, deleted, CASE WHEN deleted THEN '' ELSE COALESCE(display_name, key) END AS name FROM dim WHERE id = ?`)
  const result: UsageAnomaly[] = []
  for (const row of surges) {
    const target = typeof row.target === 'number' ? name.get(row.target) as { key: string; name: string; deleted: number } | undefined : { key: row.target, name: row.target, deleted: 0 }
    if (target) result.push({ type: 'token_surge', ...row,
      target: { by: typeof row.target === 'number' ? 'app' : 'source', ...target, deleted: Boolean(target.deleted) } })
  }
  const streak = failureStreak(db, query, current.from, current.to, now)
  if (streak) result.push(streak)
  return result
}
