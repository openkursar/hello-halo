import type Database from 'better-sqlite3'
import { USAGE_FORMAT_VERSION, USAGE_PAGE_SIZE, type DrillRow, type DrillTarget, type UsagePage, type UsageQuery, type UsageRange,
  type UsageSourcePage, type UsageSourceRow } from '../../../../shared/types/usage'
import { detailKinds } from './scope'
import { snapshotPage } from './activity-evidence'
import { dayKey, usageId } from './period'
import { activityNames, activityRow, activitySelect, producingModelScope, usageScope } from './read'

const windowSize = USAGE_PAGE_SIZE * 10
type SourceWindow = { offset: number; page: UsageSourcePage }
const snapshots = new WeakMap<Database.Database, Map<string, SourceWindow>>()

function sourcePage(db: Database.Database, range: UsageRange, cursor?: string) {
  const archive = Number(db.prepare("SELECT value FROM meta WHERE key = 'archive_revision'").pluck().get() ?? 0)
  const suffix = `:${archive}:${range.from}`
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[\w-]{1,64}:\d{1,16}:\d{1,10}(:\d{1,16}:-?\d{1,16})?$/.test(cursor))) {
    throw new Error('Invalid usage cursor')
  }
  const restarted = cursor !== undefined && !cursor.endsWith(suffix)
  const page = snapshotPage(db, restarted ? undefined : cursor?.slice(0, -suffix.length))
  return { ...page, archive, restarted, next: page.next + suffix }
}

function sourceScope(query: UsageQuery, range: UsageRange, through: number, historical: boolean) {
  const scope = usageScope(query, { models: true, alias: 'm' })
  const dates = [dayKey(range.from), dayKey(range.to)]
  const condition = `m.day >= ? AND m.day < ?${scope.suffix}`
  const binds = [...dates, ...scope.binds]
  // A late dispatch can rewrite the SDK model and a late mirror can assign a previously unowned send.
  // Reconstruct only on a cold continuation after a write. The boundary is a validated safe integer.
  const history = historical ? `visible AS NOT MATERIALIZED (
    SELECT m.seq, m.request_id, m.attempt, m.dispatch, m.day, m.ended_at, m.outcome,
      CASE WHEN m.assigned_seq > ${through} THEN NULL ELSE m.activity_id END AS activity_id,
      CASE WHEN m.assigned_seq > ${through} THEN 'unattributed' ELSE m.work_kind END AS work_kind,
      CASE WHEN m.assigned_seq > ${through} THEN 0 ELSE m.app_dim END AS app_dim,
      CASE WHEN m.assigned_seq > ${through} THEN 0 ELSE m.team_dim END AS team_dim,
      CASE WHEN m.assigned_seq > ${through} THEN 0 ELSE m.workspace_dim END AS workspace_dim,
      (m.counted OR m.superseded_seq > ${through}) AS counted,
      ${query.models?.length ? `CASE WHEN m.dispatch = 0 AND EXISTS (
        SELECT 1 FROM p_model d WHERE d.request_id=m.request_id AND d.attempt=m.attempt AND d.dispatch>0 AND d.seq>${through})
        THEN COALESCE((SELECT d.model_dim FROM p_model d WHERE d.request_id=m.request_id AND d.attempt=m.attempt
          AND d.dispatch>0 AND d.seq<=${through} ORDER BY d.dispatch DESC LIMIT 1),
          (SELECT d.id FROM fact f JOIN dim d ON d.kind='model' AND d.key=COALESCE(f.payload->>'$.responseModel.key', f.payload->>'$.model.key') WHERE f.seq=m.seq))
        ELSE m.model_dim END` : 'm.model_dim'} AS model_dim
    FROM p_model m WHERE m.seq <= ${through}),` : ''
  const models: 'visible' | 'p_model' = historical ? 'visible' : 'p_model'
  const attempts = `SELECT m.seq, m.activity_id, m.request_id, m.attempt, m.ended_at, m.outcome, p.basis, p.estimator, p.unclassified, p.complete
    FROM ${models} m LEFT JOIN p_input_profile p USING(seq) WHERE ${condition} AND (m.dispatch = 0 OR NOT EXISTS (
      SELECT 1 FROM ${models} prior WHERE prior.request_id = m.request_id AND prior.attempt = m.attempt AND (prior.dispatch = 0 OR prior.dispatch > m.dispatch)))`
  return { condition, binds, dates, attempts, history, models } as const
}

export function sourceBreakdown(db: Database.Database, query: UsageQuery, range: UsageRange, cursor?: string): UsageSourcePage {
  const { through, high, offset, generation, archive, restarted, next } = sourcePage(db, range, cursor)
  const key = JSON.stringify([generation, archive, through, range, query])
  const cache = snapshots.get(db) ?? new Map<string, SourceWindow>()
  const cached = cache.get(key)
  function slice(page: UsageSourcePage, start: number): UsageSourcePage {
    return { ...page, rows: page.rows.slice(start, start + USAGE_PAGE_SIZE),
      nextCursor: page.rows.length > start + USAGE_PAGE_SIZE ? next : null, ...(restarted && { restarted }) }
  }
  if (cached && offset >= cached.offset && offset + USAGE_PAGE_SIZE <= cached.offset + windowSize) {
    return slice(cached.page, offset - cached.offset)
  }
  const { condition, binds, dates, attempts, history, models } = sourceScope(query, range, through, through < high)
  const quality = db.prepare(`WITH ${history} attempts AS (${attempts}), unresolved AS (
    SELECT COALESCE(SUM(s.carried),0) AS amount FROM p_input_source s JOIN attempts a USING(seq)
      LEFT JOIN p_input_name n USING(ref) WHERE n.name IS NULL
  ) SELECT COALESCE(SUM(covered),0) AS covered,
    COALESCE(SUM(missing),0) AS missing, COALESCE(SUM(unclassified),0) + (SELECT amount FROM unresolved) AS unclassified,
    CASE WHEN (SELECT amount FROM unresolved) = 0 THEN MIN(complete) END AS complete FROM (
      SELECT COUNT(basis) AS covered, COUNT(*) - COUNT(basis) AS missing, SUM(unclassified) AS unclassified, MIN(complete) AS complete FROM attempts
      UNION ALL SELECT profiles, missing, unclassified, 0 FROM archive_input_profile m WHERE ${condition}
    )`).get(...binds, ...binds) as Pick<UsageSourcePage, 'covered' | 'missing' | 'unclassified'> & { complete: number | null }
  const gap = db.prepare('SELECT 1 FROM p_gap WHERE first_day < ? AND last_day >= ? AND seq <= ? LIMIT 1').get(dates[1], dates[0], through)
  const absent = quality.complete && !quality.missing && !gap ? '0' : 'NULL'
  const tools = usageScope(query, { alias: 'f' })
  const producer = producingModelScope(query, 'f', models)
  // Keep unknown outputs in the group: SUM would treat objects as zero and silently omit missing receipts.
  const rows = db.prepare(`WITH ${history} attempts AS (${attempts}), carried AS (
      SELECT a.basis, a.estimator, s.category, s.ref, s.carried, s.repeated, s.first, s.unknown
        FROM attempts a JOIN p_input_source s USING(seq)
      UNION ALL SELECT basis, estimator, category, ref, carried, repeated, first, unknown FROM archive_input_source m WHERE ${condition}
    ), produced AS (
      SELECT json_extract(f.payload, '$.sourceRef') AS ref,
        CASE WHEN f.v = ${USAGE_FORMAT_VERSION} AND json_type(f.payload, '$.resultTokens') = 'integer'
          AND json_extract(f.payload, '$.resultTokens') BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER} THEN json_extract(f.payload, '$.resultTokens') END AS amount,
        CASE WHEN f.kind = 'skill_load' THEN 'skill_body' WHEN json_extract(f.payload, '$.toolKind') = 'mcp' THEN 'mcp_result' ELSE 'tool_result' END AS category,
        json_type(f.payload, '$.resultTokens') IS NOT NULL AS observed
        FROM fact f WHERE f.kind IN ('tool_call', 'skill_load') AND f.kind IN ${detailKinds}
          AND f.occurred_at >= ? AND f.occurred_at < ?
          AND f.day >= ? AND f.day < ? AND f.seq <= ?${tools.suffix}${producer.suffix}
          AND (f.kind = 'skill_load' OR json_extract(f.payload, '$.excludedFromTotal') = 0) AND json_type(f.payload, '$.sourceRef') = 'text'
      UNION ALL SELECT ref, CASE WHEN typeof(produced) = 'integer' AND produced BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER} THEN produced END,
        category, 1 FROM archive_input_produced m WHERE ${condition}
    ), sizes AS (
      SELECT ref, category, CASE WHEN COUNT(amount) = COUNT(*) AND TOTAL(amount) <= ${Number.MAX_SAFE_INTEGER} THEN TOTAL(amount) END AS amount
        FROM produced GROUP BY ref, category HAVING MAX(observed)
    ),
    contributions AS (SELECT ref, category, basis, estimator, SUM(carried) AS carried, SUM(repeated) AS repeated,
        SUM(first) AS first, SUM(unknown) AS unknown FROM carried GROUP BY ref, category, basis, estimator),
    results AS (
      SELECT c.*, CASE WHEN ROW_NUMBER() OVER (PARTITION BY c.ref, c.category ORDER BY c.basis, c.estimator) = 1
        THEN sizes.amount END AS produced FROM contributions c LEFT JOIN sizes USING(ref, category)
      UNION ALL SELECT ref, category, '', 0, ${absent}, ${absent}, ${absent}, ${absent}, amount FROM sizes z
        WHERE NOT EXISTS (SELECT 1 FROM contributions c WHERE c.ref = z.ref AND c.category = z.category)
    ) SELECT c.ref AS key, n.name, c.category, c.basis, c.estimator AS estimatorVersion, c.carried, c.repeated, c.first, c.unknown, c.produced
      FROM results c JOIN p_input_name n ON n.ref = c.ref
      ORDER BY c.carried DESC, c.ref, c.category, c.basis, c.estimator LIMIT ? OFFSET ?`)
    .all(...binds, ...binds, range.from - 86_400_000, range.to + 86_400_000, ...dates, through,
      ...tools.binds, ...producer.binds, ...binds, windowSize + 1, offset) as UsageSourceRow[]
  const page = { covered: quality.covered, missing: quality.missing, unclassified: quality.unclassified, rows, nextCursor: null }
  // Keep only small windows of grouped numbers and bounded source labels, never raw attempts.
  cache.delete(key)
  if (cache.size >= 4) cache.delete(cache.keys().next().value!)
  cache.set(key, { offset, page })
  snapshots.set(db, cache)
  return slice(page, 0)
}

export function sourceRequests(db: Database.Database, query: UsageQuery, range: UsageRange,
  target: Extract<DrillTarget, { by: 'input' }>, cursor?: string): UsagePage<DrillRow> {
  const { through, high, offset, restarted, next } = sourcePage(db, range, cursor)
  const { attempts, binds, history } = sourceScope(query, range, through, through < high)
  if (!Number.isSafeInteger(target.estimatorVersion)) throw new Error('Invalid usage estimator')
  const rows = db.prepare(`WITH ${history} attempts AS (${attempts}) SELECT ${activitySelect}, r.activity_id AS activityId, r.request_id AS requestId,
      r.attempt, r.ended_at AS occurredAt, n.name AS label, r.outcome, s.carried AS carried
    FROM p_input_source s JOIN attempts r USING(seq) JOIN p_input_name n USING(ref)
    LEFT JOIN p_activity a ON a.activity_id = r.activity_id ${activityNames}
    WHERE s.ref = ? AND s.category = ? AND r.basis = ? AND r.estimator = ? ORDER BY r.ended_at DESC, s.seq DESC LIMIT ? OFFSET ?`)
    .all(...binds, usageId(target.key), usageId(target.category), usageId(target.basis), target.estimatorVersion, USAGE_PAGE_SIZE + 1, offset) as Record<string, any>[]
  return { ...(restarted && { restarted }), rows: rows.slice(0, USAGE_PAGE_SIZE).map(row => ({ activityId: row.activityId, requestId: row.requestId, attempt: row.attempt,
    activityLabel: row.activity_id ? activityRow(row).label : undefined, occurredAt: row.occurredAt, label: row.label, outcome: row.outcome,
    durationMs: null, tokens: row.carried })), nextCursor: rows.length > USAGE_PAGE_SIZE ? next : null }
}
