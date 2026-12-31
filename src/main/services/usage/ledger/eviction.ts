import type Database from 'better-sqlite3'
import type { UsageFact } from '../facts'
import { createDeliveryRetention } from '../telemetry-ledger'
import type { UsageTelemetryStamp } from '../telemetry-contract'
import { usageCallBucket } from './call-bucket'
import { markUsageTokenDayChanged } from './history-changes'
import { createProjector } from './projections'
import { decodeFact, type FactRow } from './record'
import { createSealer, replayWindow } from './retention'
import { createReviewRetention } from './review-retention'
import { PROJECTION_VERSION } from './schema'

const dayMs = 86_400_000
const deliveryWindow = 7 * dayMs
const settlementWindow = 120_000
const pageSize = 100
const groupLimit = 200

type Candidate = { at: number; id: string | null; seq: number }
type Evidence = FactRow & { day: string; work_kind: string; pending: number; owner: string | null }
type Model = Parameters<ReturnType<typeof createProjector>['countModel']>[0] & { counted: number; attempt_tokens: number | null }

function isAnchor(row: Evidence) {
  return ['activity_started', 'activity_resumed', 'activity_ended', 'segment_started', 'segment_ended', 'activity_linked',
    'decision_opened', 'decision_closed'].includes(row.kind) || (row.kind === 'interval' && JSON.parse(row.payload).blocking)
}

// Advance both indexes independently: a protected item must not pin all later history.
export function createEviction(db: Database.Database) {
  const project = createProjector(db)
  const preserveReview = createReviewRetention(db)
  const delivery = createDeliveryRetention(db)
  const meta = db.prepare('SELECT value FROM meta WHERE key = ?').pluck()
  const set = db.prepare('INSERT INTO meta VALUES (?, ?) ON CONFLICT DO UPDATE SET value=excluded.value')
  const activities = db.prepare(`SELECT last_fact_at AS at, activity_id AS id, 0 AS seq FROM p_activity
    WHERE last_fact_at = @at AND activity_id < @id AND last_fact_at < @until
    UNION ALL SELECT last_fact_at, activity_id, 0 FROM p_activity WHERE last_fact_at > @at AND last_fact_at < @until
    ORDER BY at, id DESC LIMIT @limit`)
  const separate = db.prepare(`SELECT occurred_at AS at, NULL AS id, seq FROM fact WHERE activity_id IS NULL
    AND (occurred_at, seq) > (?, ?) AND occurred_at < ? ORDER BY occurred_at, seq LIMIT ?`)
  const ancestry = db.prepare(`WITH RECURSIVE family(id) AS (
      VALUES (?) UNION SELECT a.parent_activity FROM p_activity a JOIN family ON a.activity_id=family.id
        WHERE a.parent_activity IS NOT NULL LIMIT 65
    ) SELECT id, a.ended_at IS NULL OR a.last_fact_at >= ? OR a.open_decisions > 0
      OR EXISTS(SELECT 1 FROM p_segment WHERE activity_id=id AND ended_at IS NULL)
      OR EXISTS(SELECT 1 FROM archive_tokens WHERE activity_id=id)
      OR EXISTS(SELECT 1 FROM archive_call WHERE activity_id=id) AS protected
    FROM family LEFT JOIN p_activity a ON a.activity_id=id`)
  const children = db.prepare('SELECT 1 FROM p_activity WHERE parent_activity=? LIMIT 1')
  const lost = db.prepare(`INSERT INTO usage_history_loss VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET
    own=MAX(own,excluded.own), delegates=MAX(delegates,excluded.delegates)`)
  const select = `SELECT f.*, m.activity_id AS owner, EXISTS(SELECT 1 FROM usage_delivery d WHERE d.fact_seq=f.seq AND d.pending=1) AS pending
    FROM fact f LEFT JOIN p_model m USING(seq)`
  const activity = db.prepare(`${select} WHERE f.activity_id=? AND f.seq>? ORDER BY f.seq LIMIT ?`)
  const latest = db.prepare('SELECT seq FROM fact WHERE activity_id=? ORDER BY seq DESC LIMIT 1').pluck()
  const individual = db.prepare(`${select} WHERE f.seq=?`)
  const closing = db.prepare(`${select} WHERE f.event_id=? AND f.kind='decision_closed' AND f.activity_id IS NULL`)
  const request = db.prepare(`${select} WHERE f.request_id=? ORDER BY f.seq LIMIT ?`)
  const byModel = db.prepare('SELECT * FROM p_model WHERE seq=?')
  const scope = 'day=? AND work_kind=? AND app_dim=? AND team_dim=? AND workspace_dim=?'
  const emptyTokens = db.prepare(`DELETE FROM p_daily_tokens WHERE ${scope} AND model_dim=? AND observations=0 AND attempts=0`)
  const emptyActivityTokens = db.prepare('DELETE FROM p_activity_tokens WHERE activity_id=? AND day=? AND workspace_dim=? AND model_dim=? AND observations=0')
  const reduceTools = db.prepare('UPDATE p_activity SET tool_calls=tool_calls-1 WHERE activity_id=?')
  const callKey = `${scope} AND category=? AND key=? AND server=? AND bucket=?`
  const withdrawCall = db.prepare(`UPDATE p_daily_call SET calls=calls-1, succeeded=succeeded-?, failed=failed-?,
    rejected=rejected-?, cancelled=cancelled-?, unfinished=unfinished-?, commands=commands-?, agent_tools=agent_tools-? WHERE ${callKey}`)
  const emptyCalls = db.prepare(`DELETE FROM p_daily_call WHERE ${callKey} AND calls=0`)
  const days = db.prepare(`SELECT d.*, a.work_kind, a.app_dim, a.team_dim FROM p_activity_day d
    JOIN p_activity a USING(activity_id) WHERE d.activity_id=?`)
  const archivedDecisions = db.prepare(`SELECT day, work_kind, app_dim, team_dim, workspace_dim, COUNT(*) AS count
    FROM fact WHERE activity_id=? AND kind='decision_opened' AND seq<=? GROUP BY day, work_kind, app_dim, team_dim, workspace_dim`)
  const reduceDecisions = db.prepare(`UPDATE p_daily_activity SET decisions=decisions-? WHERE ${scope}`)
  const withdrawActivity = db.prepare(`UPDATE p_daily_activity SET started=started-@started, failed=failed-@failed,
    work_ms=work_ms-@work_ms, added=added-@added, removed=removed-@removed,
    unknown_lines=unknown_lines-@unknown_lines WHERE day=@day AND work_kind=@work_kind AND app_dim=@app_dim AND team_dim=@team_dim AND workspace_dim=@workspace_dim`)
  const emptyDays = db.prepare(`DELETE FROM p_daily_activity WHERE ${scope} AND NOT (started OR failed OR work_ms OR added OR removed OR decisions OR unknown_lines)`)
  const fileKey = `${scope} AND activity_id=? AND file_key=?`
  const decreaseFile = db.prepare(`UPDATE p_daily_file SET changes=changes-1 WHERE ${fileKey}`)
  const emptyFile = db.prepare(`DELETE FROM p_daily_file WHERE ${fileKey} AND changes=0`)
  const removeFacts = db.prepare('DELETE FROM fact WHERE seq IN (SELECT value FROM json_each(?))')
  const removeEvidence = ['p_input_source', 'p_input_profile', 'p_model', 'p_gap'].map(table =>
    db.prepare(`DELETE FROM ${table} WHERE seq IN (SELECT value FROM json_each(?))`))
  const removeActivity = [db.prepare('DELETE FROM p_message WHERE segment_id IN (SELECT segment_id FROM p_segment WHERE activity_id=?)'),
    db.prepare('DELETE FROM archive_segment WHERE segment_id IN (SELECT segment_id FROM p_segment WHERE activity_id=?)'),
    ...['usage_review_loss', 'usage_history_loss', 'p_segment', 'p_activity_day', 'p_activity_time', 'p_activity_tokens', 'p_daily_file', 'p_activity'].map(table =>
      db.prepare(`DELETE FROM ${table} WHERE activity_id=?`))]
  const fragment = db.prepare(`INSERT OR IGNORE INTO archive_segment SELECT segment_id FROM p_model
    WHERE seq IN (SELECT value FROM json_each(?)) AND segment_id IS NOT NULL`)
  const retire = db.prepare('INSERT OR REPLACE INTO expired_activity VALUES (?, ?)')
  const seal = db.prepare('INSERT OR REPLACE INTO archive_request VALUES (?, ?)')
  const sealSource = createSealer(db)
  const expire = [db.prepare(`DELETE FROM expired_activity WHERE activity_id IN
    (SELECT activity_id FROM expired_activity WHERE expired_at < ? ORDER BY expired_at LIMIT ?)`),
    db.prepare(`DELETE FROM archive_seal WHERE (source_run, first_seq) IN
      (SELECT source_run, first_seq FROM archive_seal WHERE sealed_at < ? ORDER BY sealed_at LIMIT ?)`),
    db.prepare(`DELETE FROM archive_request WHERE request_id IN
    (SELECT request_id FROM archive_request WHERE sealed_at < ? ORDER BY sealed_at LIMIT ?)`)]

  function withdraw(row: Evidence) {
    if (row.kind === 'model_dispatch' || row.kind === 'model_attempt') {
      const model = byModel.get(row.seq) as Model
      if (!model.counted) return
      const payload: UsageFact<'model_attempt'>['payload'] = JSON.parse(row.payload)
      project.countModel(model, payload.usage, -1, model.attempt_tokens !== null)
      emptyTokens.run(model.day, model.work_kind, model.app_dim, model.team_dim, model.workspace_dim, model.model_dim)
      emptyActivityTokens.run(model.activity_id ?? '', model.day, model.workspace_dim, model.model_dim)
    } else if (row.kind === 'decision_opened') {
      reduceDecisions.run(1, row.day, row.work_kind, row.app_dim, row.team_dim, row.workspace_dim)
      emptyDays.run(row.day, row.work_kind, row.app_dim, row.team_dim, row.workspace_dim)
    } else if (row.kind === 'file_change') {
      const { fileKey, added, removed } = (decodeFact(row) as UsageFact<'file_change'>).payload
      const scope = [row.day, row.work_kind, row.app_dim, row.team_dim, row.workspace_dim]
      const key = [...scope, row.activity_id ?? '', fileKey]
      decreaseFile.run(...key)
      emptyFile.run(...key)
      project.addActivityDay(row.day, row.work_kind, { app: row.app_dim, team: row.team_dim, workspace: row.workspace_dim },
        row.activity_id, row.occurred_at, added == null || removed == null ? { unknownLines: -1 } : { added: -added, removed: -removed })
      emptyDays.run(...scope)
    } else if (row.kind === 'tool_call' || row.kind === 'skill_load') {
      const fact = decodeFact(row) as UsageFact<'tool_call' | 'skill_load'>
      if (fact.kind === 'tool_call' && fact.payload.excludedFromTotal) return
      const call = usageCallBucket(fact)
      const key = [row.day, row.work_kind, row.app_dim, row.team_dim, row.workspace_dim, call.category, call.key, call.server, call.bucket]
      if (row.activity_id && fact.kind === 'tool_call') reduceTools.run(row.activity_id)
      withdrawCall.run(call.succeeded, call.failed, call.rejected, call.cancelled, call.unfinished, call.commands, call.agentTools, ...key)
      emptyCalls.run(...key)
    }
  }

  function protectedDelivery(row: Evidence, now: number, stamp?: UsageTelemetryStamp | null) {
    return row.pending && row.occurred_at >= now - deliveryWindow && delivery.protected(row.seq, stamp)
  }

  // A long series of follow-ups can fill several pages with lifecycle records alone.
  // Validate them in slices, then retire their projections atomically before draining the old sequence range.
  let scan: { id: string; through: number; after: number; boundary: number; since: number } | undefined
  function collect({ id, seq }: Candidate, now: number, stamp?: UsageTelemetryStamp | null) {
    if (id && children.get(id)) return
    const family = id ? ancestry.all(id, now - settlementWindow) as { id: string; protected: number }[] : []
    if (family.length > 64 || family.some(row => row.protected)) return
    if (scan && (scan.id !== id || latest.get(id) !== scan.through)) scan = undefined
    const base = id ? activity.all(id, scan?.after ?? 0, groupLimit + 1) as Evidence[] : [individual.get(seq) as Evidence]
    if (!base[0] || (!id && (base[0].owner || ['decision_closed', 'decision_opened'].includes(base[0].kind)))) return
    const result: Evidence[] = []
    const anchors: Evidence[] = []
    const requests = new Set<string>()
    let partial = base.length > groupLimit
    for (const row of base) {
      if (!row.request_id) {
        if (id && isAnchor(row)) {
          anchors.push(row)
          if (row.kind === 'decision_opened') {
            const close = closing.get(`dc:${JSON.parse(row.payload).decisionId}`) as Evidence | undefined
            if (close) anchors.push(close)
          }
        }
        else if (result.length < groupLimit) result.push(row)
        else { partial = true; break }
        continue
      }
      if (requests.has(row.request_id)) continue
      const group = request.all(row.request_id, groupLimit + 1) as Evidence[]
      if (group.length + result.length > groupLimit) { partial = true; break }
      if (group.some(item => isAnchor(item) || (item.kind === 'model_attempt' && JSON.parse(item.payload).route === 'routed' &&
          !group.some(send => send.kind === 'model_dispatch' && send.attempt === item.attempt)) ||
          (item.kind === 'model_dispatch' && JSON.parse(item.payload).requestIdSource === 'sdk_header' &&
          !group.some(mirror => mirror.kind === 'model_attempt' && mirror.attempt === item.attempt)))) return
      requests.add(row.request_id)
      result.push(...group)
    }
    // Independent dispatches count against the same limit as their SDK receipts.
    if (result.length + anchors.length > groupLimit) partial = true
    const unsafe = (row: Evidence) => row.v !== 1 || (row.activity_id && row.activity_id !== id) || (row.owner && row.owner !== id) ||
      row.occurred_at >= now - settlementWindow || row.observed_at >= now - settlementWindow ||
      protectedDelivery(row, now, stamp)
    if (id && !result.length && (scan || anchors.length > groupLimit)) {
      if (anchors.some(unsafe) || !base.every(isAnchor)) { scan = undefined; return }
      scan ??= { id, through: Number(latest.get(id)), after: 0, boundary: 0, since: 0 }
      for (const row of anchors) {
        scan.boundary = Math.max(scan.boundary, row.occurred_at)
        scan.since = Math.max(scan.since, Date.parse(row.day) + dayMs)
      }
      scan.after = base.at(-1)!.seq
      if (scan.after < scan.through) return 'scanning'
      const drain = scan
      scan = undefined
      return { result, requests, partial: false, family, drain }
    }
    if (scan) { partial = true; scan = undefined }
    if (!partial) result.push(...anchors)
    if (!result.length || result.some(unsafe)) return
    return { result, requests, partial, family, drain: undefined }
  }

  let last = { at: -1, id: '' }
  let point = { at: -1, seq: 0 }
  return db.transaction((now: number, stamp?: UsageTelemetryStamp | null) => {
    if (!Number.isSafeInteger(now) || now <= deliveryWindow || Number(meta.get('projection_version')) !== PROJECTION_VERSION ||
        Number(meta.get('rebuild_version')) || Number(meta.get('recovery_cutoff'))) throw new Error('USAGE_EVICTION_UNSAFE')
    let restricted = 0
    function finish(removed: number, more: boolean) {
      if (restricted) delivery.recordRestricted(restricted)
      return { removed, more, ...(restricted && { restricted }) }
    }
    const draining = meta.get('eviction_activity') as string | undefined
    if (draining) {
      const through = Number(meta.get('eviction_seq'))
      const rows = activity.all(draining, 0, groupLimit) as Evidence[]
      const batch: Evidence[] = []
      for (const row of rows) {
        if (row.seq > through) break
        const close = row.kind === 'decision_opened' && closing.get(`dc:${JSON.parse(row.payload).decisionId}`) as Evidence | undefined
        if (batch.length + (close ? 2 : 1) > groupLimit) break
        batch.push(row)
        if (close) batch.push(close)
      }
      // A restarted writer can resume a retired activity before the host resolves its grant.
      if (batch.some(row => protectedDelivery(row, now, stamp))) return finish(0, false)
      for (const row of batch) if (row.pending) restricted += delivery.restrict(row.seq, stamp)
      const ids = batch.map(row => row.seq)
      if (ids.length) removeFacts.run(JSON.stringify(ids))
      if (!ids.length || ids.includes(through)) set.run('eviction_activity', '')
      return finish(ids.length, true)
    }
    const works = activities.all({ ...last, until: now - settlementWindow, limit: pageSize }) as Candidate[]
    const points = separate.all(point.at, point.seq, now - settlementWindow, pageSize) as Candidate[]
    const page = [...works, ...points].sort((a, b) => a.at - b.at).slice(0, pageSize)
    let removed = 0, visited = 0, partial = false, drainingStarted = false
    let boundary = Number(meta.get('evicted_through')) || 0
    let since = Number(meta.get('detail_since')) || 0
    let next = last, cursor = point
    for (const candidate of page) {
      const group = collect(candidate, now, stamp)
      if (group === 'scanning') { partial = true; break }
      if (group && removed && removed + group.result.length > groupLimit) break
      visited++
      if (candidate.id) next = { at: candidate.at, id: candidate.id }
      else cursor = candidate
      if (!group) continue
      for (const row of group.result) {
        if (row.pending) restricted += delivery.restrict(row.seq, stamp)
        withdraw(row)
        if (row.source_run && row.source_seq && row.request_id) sealSource(row.source_run, row.source_seq, now)
        boundary = Math.max(boundary, row.occurred_at)
        since = Math.max(since, Date.parse(row.day) + dayMs)
      }
      for (const key of group.requests) seal.run(key, now)
      for (const { id } of group.family) {
        if (id !== candidate.id) lost.run(id, 0, 1)
        else if (group.partial) lost.run(id, 1, 0)
      }
      const ids = JSON.stringify(group.result.map(row => row.seq))
      if (group.partial) fragment.run(ids)
      for (const statement of removeEvidence) statement.run(ids)
      removeFacts.run(ids)
      removed += group.result.length
      if (candidate.id) {
        if (group.partial) {
          partial = true
          next = last
          break
        }
        if (group.drain) {
          set.run('eviction_activity', candidate.id)
          set.run('eviction_seq', String(group.drain.through))
          boundary = Math.max(boundary, group.drain.boundary)
          since = Math.max(since, group.drain.since)
          for (const row of archivedDecisions.all(candidate.id, group.drain.through) as Record<string, string | number>[]) {
            const key = [row.day, row.work_kind, row.app_dim, row.team_dim, row.workspace_dim]
            reduceDecisions.run(row.count, ...key)
            emptyDays.run(...key)
          }
          drainingStarted = true
        }
        preserveReview(candidate.id)
        for (const day of days.all(candidate.id) as Record<string, string | number>[]) {
          withdrawActivity.run(day)
          emptyDays.run(day.day, day.work_kind, day.app_dim, day.team_dim, day.workspace_dim)
        }
        for (const statement of removeActivity) statement.run(candidate.id)
        retire.run(candidate.id, now)
      }
      if (drainingStarted || removed >= groupLimit) break
    }
    if (removed || drainingStarted) {
      for (const statement of expire) statement.run(now - replayWindow, groupLimit)
      set.run('detail_since', String(since))
      set.run('evicted_through', String(boundary))
      set.run('archive_revision', String(Number(meta.get('archive_revision') ?? 0) + 1))
      set.run('commit_seq', String(Number(meta.get('commit_seq')) + 1))
      markUsageTokenDayChanged(db)
    }
    last = next
    point = cursor
    return finish(removed, visited < page.length || page.length === pageSize || partial || drainingStarted)
  })
}
