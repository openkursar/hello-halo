import type Database from 'better-sqlite3'
import type { UsageFact } from '../facts'
import { createStorageMonitor } from './storage-budget'
import { activityTokenColumns, activityTokenTotals, compositionColumns, tokenTotals } from './token-totals'

export const replayWindow = 7 * 86_400_000
const pageSize = 250
const callTotals = `calls = calls + excluded.calls, succeeded = succeeded + excluded.succeeded,
  failed = failed + excluded.failed, rejected = rejected + excluded.rejected, cancelled = cancelled + excluded.cancelled,
  unfinished = unfinished + excluded.unfinished, commands = commands + excluded.commands, agent_tools = agent_tools + excluded.agent_tools`

function restorePage(db: Database.Database, table: 'archive_tokens' | 'archive_call' | 'archive_input_name', from: number, to: number) {
  const rows = `FROM ${table} WHERE rowid > ? AND rowid <= ?`
  if (table === 'archive_input_name') {
    db.prepare(`INSERT OR IGNORE INTO p_input_name SELECT ref, name ${rows}`).run(from, to)
    return
  }
  const tokens = table === 'archive_tokens'
  const daily = tokens ? `INSERT INTO p_daily_tokens SELECT day, work_kind, app_dim, team_dim, workspace_dim, model_dim,
      total, estimated, complete, partial, missing, attempts, retries, failed, ${compositionColumns.join(', ')} ${rows}
      ON CONFLICT DO UPDATE SET ${tokenTotals}`
    : `INSERT INTO p_daily_call SELECT day, work_kind, app_dim, team_dim, workspace_dim, category, key, name, server, scope,
      bucket, calls, succeeded, failed, rejected, cancelled, unfinished, commands, agent_tools ${rows} ON CONFLICT DO UPDATE SET ${callTotals}`
  db.prepare(daily).run(from, to)
  if (tokens) db.prepare(`INSERT INTO p_activity_tokens SELECT day, activity_id, workspace_dim, model_dim, ${activityTokenColumns} ${rows}
    ON CONFLICT DO UPDATE SET ${activityTokenTotals}`).run(from, to)
  db.prepare(`INSERT INTO p_activity_day(day, activity_id, workspace_dim, occurred_at) SELECT day, activity_id, workspace_dim, occurred_at ${rows}
    AND activity_id <> '' ON CONFLICT DO UPDATE SET occurred_at = MAX(occurred_at, excluded.occurred_at)`).run(from, to)
  const totals = tokens ? `SUM(total) AS t, SUM(estimated) AS e, SUM(complete) AS c, SUM(partial) AS p, SUM(missing) AS m`
    : `SUM(CASE WHEN category <> 'skill' THEN calls ELSE 0 END) AS calls`
  const update = tokens ? 'tokens = tokens + t, estimated = estimated + e, complete = complete + c, partial = partial + p, missing = missing + m'
    : 'tool_calls = tool_calls + calls'
  db.prepare(`UPDATE p_activity SET ${update}, last_fact_at = MAX(last_fact_at, last_at)
    FROM (SELECT activity_id, MAX(occurred_at) AS last_at, ${totals} ${rows} AND activity_id <> '' GROUP BY activity_id) a
    WHERE p_activity.activity_id = a.activity_id`).run(from, to)
}

// A request's original issuance survives redelivery under another producer run. Unknown legacy IDs cannot prove freshness.
export function issuedAt(requestId: string) {
  const router = /^rr_(\d{13})_[a-f0-9-]{36}$/i.exec(requestId)
  if (router) return Number(router[1])
  const sdk = /^rq_([0-7][0-9A-HJKMNP-TV-Z]{9})[0-9A-HJKMNP-TV-Z]{16}$/.exec(requestId)
  if (!sdk) return null
  let time = 0
  for (const character of sdk[1]) time = time * 32 + '0123456789ABCDEFGHJKMNPQRSTVWXYZ'.indexOf(character)
  return time
}

// Disjoint runs of sealed source numbers keep holes open without retaining every event key forever.
export function createSealer(db: Database.Database) {
  const exceptionLimit = 128
  const previous = db.prepare(`SELECT first_seq, last_seq FROM archive_seal WHERE source_run = ? AND first_seq <= ?
    ORDER BY first_seq DESC LIMIT 1`)
  const next = db.prepare('SELECT last_seq FROM archive_seal WHERE source_run = ? AND first_seq = ?').pluck()
  const full = db.prepare('SELECT 1 FROM archive_seal WHERE source_run = ? LIMIT 1 OFFSET ?')
  const remove = db.prepare('DELETE FROM archive_seal WHERE source_run = ? AND first_seq = ?')
  const seal = db.prepare(`INSERT INTO archive_seal VALUES (?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET last_seq = excluded.last_seq, sealed_at = excluded.sealed_at`)
  return (run: string, seq: number, now: number) => {
    const left = previous.get(run, seq) as { first_seq: number; last_seq: number } | undefined
    if (left && left.last_seq >= seq) return false
    const first = left?.last_seq === seq - 1 ? left.first_seq : seq
    const last = next.get(run, seq + 1) as number | undefined
    if (!last && first === seq && full.get(run, exceptionLimit - 1)) return false
    if (last) remove.run(run, seq + 1)
    seal.run(run, first, last ?? seq, now)
    return true
  }
}

export function createUsageRetention(db: Database.Database, clock: () => number = Date.now) {
  const storage = createStorageMonitor(db)
  const read = db.prepare('SELECT value FROM meta WHERE key = ?').pluck()
  const set = db.prepare('INSERT INTO meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const sealedRequest = db.prepare('SELECT 1 FROM archive_request WHERE request_id = ?')
  const sealedSource = db.prepare(`SELECT last_seq FROM archive_seal WHERE source_run = ? AND first_seq <= ?
    ORDER BY first_seq DESC LIMIT 1`).pluck()
  const pending = db.prepare('SELECT 1 FROM fact WHERE request_id = ? LIMIT 1')

  const retired = db.prepare('SELECT 1 FROM expired_activity WHERE activity_id=?')
  const live = db.prepare(`SELECT 1 FROM fact WHERE activity_id=? AND seq > CASE
    WHEN activity_id=(SELECT value FROM meta WHERE key='eviction_activity')
    THEN CAST((SELECT value FROM meta WHERE key='eviction_seq') AS INTEGER) ELSE 0 END ORDER BY seq DESC LIMIT 1`)

  const incomplete = db.prepare('SELECT 1 FROM usage_history_loss WHERE activity_id=? AND own=1')
  const resumed = db.prepare(`INSERT INTO usage_history_loss VALUES (?,1,0) ON CONFLICT DO UPDATE SET own=1`)
  function expired(fact: UsageFact, through: number, liveDispatch?: string) {
    const id = fact.activityId
    if (fact.requestId) {
      if (sealedRequest.get(fact.requestId)) return true
      if (pending.get(fact.requestId)) return false
      if (fact.sourceRun && fact.sourceSeq && Number(sealedSource.get(fact.sourceRun, fact.sourceSeq)) >= fact.sourceSeq) return true
      const issued = issuedAt(fact.requestId)
      if (issued !== null && issued <= through && (!id || incomplete.get(id) || !live.get(id))) {
        // Only a locally witnessed send can cross the issuance cutoff. Beyond the
        // seal lifetime, an old request header could name an already deleted group.
        if (fact.kind !== 'model_dispatch' || liveDispatch !== fact.eventId ||
            fact.eventId !== `md:${fact.requestId}#${fact.attempt}#${fact.dispatch}` ||
            fact.payload.startedAt === null || issued > fact.payload.startedAt || fact.payload.startedAt > fact.occurredAt ||
            issued < clock() - replayWindow) return true
      }
    }
    if (id && fact.kind === 'activity_resumed' && fact.occurredAt > through) {
      if (!live.get(id)) resumed.run(id)
      return false
    }
    if (id && retired.get(id) && !live.get(id)) return true
    return fact.occurredAt <= through && (!id || incomplete.get(id) || !live.get(id))
  }

  const archiveCutoff = () => Number(read.get('archive_cutoff')) || 0

  function accepts(fact: UsageFact, cutoff = archiveCutoff()) {
    if (!cutoff || !fact.requestId || !['model_attempt', 'model_dispatch', 'tool_call', 'skill_load'].includes(fact.kind)) return true
    if (sealedRequest.get(fact.requestId)) return false
    if (fact.sourceRun && fact.sourceSeq !== undefined && Number(sealedSource.get(fact.sourceRun, fact.sourceSeq)) >= fact.sourceSeq) return false
    // A previously observed group may still need a late correction. Old unidentified receipts cannot start new groups.
    if (pending.get(fact.requestId)) return true
    const start = issuedAt(fact.requestId)
    return start !== null && start > cutoff && fact.occurredAt > cutoff &&
      Boolean(fact.sourceRun && Number.isSafeInteger(fact.sourceSeq) && fact.sourceSeq! > 0)
  }

  function resetRestore() {
    set.run('archive_restore_table', '0')
    set.run('archive_restore_after', '0')
  }

  // Progress commits with the projection page. The writer keeps the report unavailable until all three bases are applied.
  function restore() {
    if (!db.inTransaction) throw new Error('USAGE_RESTORE_REQUIRES_TRANSACTION')
    const tables = ['archive_tokens', 'archive_call', 'archive_input_name'] as const
    let index = Number(read.get('archive_restore_table'))
    let after = Number(read.get('archive_restore_after'))
    while (index < tables.length) {
      const table = tables[index]
      const ids = db.prepare(`SELECT rowid FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`).pluck().all(after, pageSize) as number[]
      if (ids.length) restorePage(db, table, after, ids.at(-1)!)
      if (ids.length === pageSize) {
        set.run('archive_restore_after', String(ids.at(-1)))
        return false
      }
      after = 0
      set.run('archive_restore_after', '0')
      set.run('archive_restore_table', String(++index))
    }
    return true
  }

  return { storage, expired, accepts, archiveCutoff, resetRestore, restore }
}

export { callTotals }
