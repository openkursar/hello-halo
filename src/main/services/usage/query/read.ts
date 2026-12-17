import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { USAGE_PAGE_SIZE, type ActivityRow, type ActivityStatusFilter, type BreakdownRow, type RecentActivityRow, type SourceGroup,
  type TokenCoverage, type BreakdownQuery, type UsageQuery, type UsageRange, type UsageSummary, type UsageTotal } from '../../../../shared/types/usage'
import type { UsageDatabase } from '../ledger/database'
import { dayKey, periodsFor, usageId, usageIds, usageQuery } from './period'

type Row = Record<string, any>
type SqlParam = number | string | null
const group = (kind: string): SourceGroup => ['space_chat', 'human_chat', 'automation', 'team'].includes(kind) ? kind as SourceGroup : 'other'
const groupSql = "CASE WHEN work_kind IN ('space_chat','human_chat','automation','team') THEN work_kind ELSE 'other' END"
const tokenColumns = 'SUM(total) AS total, SUM(estimated) AS estimated, SUM(complete) AS complete, SUM(partial) AS partial, SUM(missing) AS missing, SUM(attempts) AS attempts, SUM(retries) AS retries, SUM(failed) AS failed'

export function coverage(row: Row): TokenCoverage {
  return row.partial || (row.complete && row.missing) ? 'partial' : row.complete ? 'complete' : 'none'
}
export function totals(row: Row): UsageTotal {
  return { total: row.total ?? 0, estimated: row.estimated ?? 0, coverage: coverage(row) }
}

export function usageScope(query: UsageQuery, { models = false, alias = '' } = {}) {
  const prefix = alias ? `${alias}.` : ''
  const clauses: string[] = []
  const binds: SqlParam[] = []
  switch (query.source) {
    case 'chat': clauses.push(`${prefix}work_kind IN ('space_chat', 'human_chat')`); break
    case 'other': clauses.push(`${prefix}work_kind NOT IN ('space_chat','human_chat','automation','team')`); break
    case 'team': case 'automation': clauses.push(`${prefix}work_kind = ?`); binds.push(query.source); break
  }
  for (const [kind, ids] of [['app', query.appIds], ['team', query.teamIds], ['workspace', query.workspaceIds], ['model', models ? query.models : undefined]] as const) {
    if (!ids?.length) continue
    clauses.push(`${prefix}${kind}_dim IN (SELECT id FROM dim WHERE kind = '${kind}' AND key IN (${ids.map(() => '?').join(',')}))`)
    binds.push(...ids)
  }
  return { suffix: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', binds }
}

export function activityModelScope(query: UsageQuery, activity: string) {
  if (!query.models?.length) return { suffix: '', binds: [] as SqlParam[] }
  const selected = usageScope({ ...query, source: undefined, appIds: undefined, teamIds: undefined, workspaceIds: undefined }, { models: true, alias: 'matched' })
  return { suffix: ` AND EXISTS (SELECT 1 FROM p_model matched WHERE matched.activity_id = ${activity} AND matched.counted = 1${selected.suffix})`, binds: selected.binds }
}

function pageOffset(cursor?: string) {
  if (cursor === undefined) return 0
  if (typeof cursor !== 'string' || !/^\d{1,5}$/.test(cursor)) throw new Error('Invalid usage cursor')
  return Number(cursor)
}

function listPage<T>(rows: T[], cursor?: string) {
  const offset = pageOffset(cursor)
  return { rows: rows.slice(0, USAGE_PAGE_SIZE), nextCursor: rows.length > USAGE_PAGE_SIZE ? String(offset + USAGE_PAGE_SIZE) : null }
}

export function activityRow(row: Row): ActivityRow {
  return {
    activityId: row.activity_id, label: { kind: group(row.work_kind), appName: row.app_name, teamName: row.team_name,
      workspaceName: row.workspace_name, trigger: row.trigger, appDeleted: Boolean(row.app_deleted),
      teamDeleted: Boolean(row.team_deleted), workspaceDeleted: Boolean(row.workspace_deleted) }, startedAt: row.first_started_at ?? row.accepted_at,
    endedAt: row.ended_at, status: row.status, tokens: row.tokens, estimated: row.estimated, coverage: coverage(row),
    workMs: row.work_ms, toolCalls: row.tool_calls,
  }
}

export const activityNames = `LEFT JOIN dim app ON app.id = a.app_dim LEFT JOIN dim team ON team.id = a.team_dim
  LEFT JOIN dim workspace ON workspace.id = a.workspace_dim`
function dimensionNames(prefix: '' | 'trigger_') {
  return ['app', 'team', 'workspace'].map(kind => {
    const alias = `${prefix}${kind}`
    return `CASE WHEN NOT ${alias}.deleted THEN ${alias}.display_name END AS ${alias}_name, ${alias}.deleted AS ${alias}_deleted`
  }).join(', ')
}
export const activitySelect = `a.*, ${dimensionNames('')}`

export function createUsageQueries(ledger: Pick<UsageDatabase, 'open' | 'status'>, clock = Date.now) {
  const context = (input: UsageQuery) => {
    const query = usageQuery(input)
    const db = ledger.open()
    const status = ledger.status()
    return { db, query, status, ...periodsFor(query, clock(), status.recordingStartedAt) }
  }
  function tokens(db: Database.Database, query: UsageQuery, range: UsageRange, select = '', groupBy = '', tail = '', extra: SqlParam[] = []) {
    const scope = usageScope(query, { models: true })
    return db.prepare(`SELECT ${select ? `${select}, ` : ''}${tokenColumns} FROM p_daily_tokens WHERE day >= ? AND day < ?${scope.suffix}
      ${groupBy ? ` GROUP BY ${groupBy} HAVING SUM(attempts) > 0 OR SUM(complete + partial + missing) > 0` : ''} ${tail}`).all(dayKey(range.from), dayKey(range.to), ...scope.binds, ...extra) as Row[]
  }
  function activityTotalsQuery(query: UsageQuery, range: UsageRange, select = '', by = '') {
    const filtered = Boolean(query.models?.length)
    const scope = usageScope(query, { alias: filtered ? 'a' : '' })
    const models = activityModelScope(query, 'd.activity_id')
    const needsActivity = filtered && (Boolean(scope.suffix) || by === 'id')
    const source = !filtered ? 'p_daily_activity' : needsActivity
      ? 'p_activity_day d JOIN p_activity a ON a.activity_id = d.activity_id' : 'p_activity_day d'
    const measure = filtered ? 'd.' : ''
    const sql = `SELECT ${select ? `${select}, ` : ''}SUM(${measure}started) AS started, SUM(${measure}failed) AS failed,
      SUM(${measure}work_ms) AS work_ms, SUM(${measure}added) AS added, SUM(${measure}removed) AS removed, SUM(${measure}decisions) AS decisions
      FROM ${source} WHERE day >= ? AND day < ?${scope.suffix}${models.suffix}${by ? ` GROUP BY ${by}` : ''}`
    return { sql, binds: [dayKey(range.from), dayKey(range.to), ...scope.binds, ...models.binds] }
  }

  function activityTotals(db: Database.Database, query: UsageQuery, range: UsageRange, select?: string, by?: string) {
    const { sql, binds } = activityTotalsQuery(query, range, select, by)
    return db.prepare(sql).all(...binds) as Row[]
  }

  function summary(input: UsageQuery): UsageSummary {
    const { db, query, status, current, previous } = context(input)
    const actual = totals(tokens(db, query, current)[0])
    const old = previous ? totals(tokens(db, query, previous)[0]) : null
    const a = activityTotals(db, query, current)[0]
    const oldA = previous ? activityTotals(db, query, previous)[0] : null
    const filesScope = usageScope(query, { alias: 'f' })
    const fileModels = activityModelScope(query, 'f.activity_id')
    const { files } = db.prepare(`SELECT COUNT(DISTINCT f.file_key) AS files FROM p_daily_file f WHERE f.day >= ? AND f.day < ?${filesScope.suffix}${fileModels.suffix}`)
      .get(dayKey(current.from), dayKey(current.to), ...filesScope.binds, ...fileModels.binds) as { files: number }
    const bySource = tokens(db, query, current, `${groupSql} AS source`, 'source')
    const top = tokens(db, query, current, 'app_dim AS id', 'id', 'ORDER BY total DESC LIMIT 2').find(row => row.id)
    const person = top ? db.prepare('SELECT key, display_name, deleted FROM dim WHERE id = ?').get(top.id) as Row | undefined : undefined
    const gaps = db.prepare(`SELECT f.payload, COUNT(*) OVER () AS count FROM p_gap g JOIN fact f USING(seq)
      WHERE g.last_day >= ? AND g.first_day < ? ORDER BY f.occurred_at DESC, f.seq DESC LIMIT 100`)
      .all(dayKey(current.from), dayKey(current.to)) as Row[]
    return {
      range: current, previousRange: previous, recordingStartedAt: status.recordingStartedAt, tokens: actual,
      previousTokens: old && old.coverage !== 'none' ? old.total : null, workMs: a.work_ms ?? 0, previousWorkMs: oldA ? oldA.work_ms ?? 0 : null,
      activities: { started: a.started ?? 0, failed: a.failed ?? 0 }, previousActivities: oldA ? oldA.started ?? 0 : null,
      lines: files ? { added: a.added ?? 0, removed: a.removed ?? 0, files, coverage: 'partial' } : null,
      decisions: a.decisions ?? 0, bySource: bySource.map(row => ({ group: row.source, tokens: row.total })),
      topApp: person && top ? { appId: person.key, name: person.deleted ? '' : person.display_name ?? person.key,
        deleted: Boolean(person.deleted), tokens: coverage(top) === 'none' ? null : top.total } : null,
      gapCount: gaps[0]?.count ?? 0, gaps: gaps.map(row => JSON.parse(row.payload)), estimatedShare: actual.total ? actual.estimated / actual.total : 0,
    }
  }

  function breakdown(input: BreakdownQuery) {
    const { db, query, current } = context(input)
    const columns = { source: groupSql, app: 'app_dim', team: 'team_dim', workspace: 'workspace_dim', model: 'model_dim' }
    if (!Object.hasOwn(columns, input.by)) throw new Error('Invalid usage grouping')
    const column = columns[input.by]
    const [limit, offset] = [USAGE_PAGE_SIZE + 1, pageOffset(input.cursor)]
    const activities = activityTotalsQuery(query, current, `${column} AS id`, 'id')
    const scope = usageScope(query, { models: true })
    const search = input.search === undefined || input.search === '' ? '' : usageId(input.search).trim()
    const selected = input.selected === undefined ? [] : usageIds(input.selected)
    const tokenGroups = `SELECT ${column} AS id, ${tokenColumns} FROM p_daily_tokens WHERE day >= ? AND day < ?${scope.suffix}
      GROUP BY id HAVING SUM(attempts) > 0 OR SUM(complete + partial + missing) > 0`
    const grouped = input.by === 'model' ? tokenGroups : `WITH token_groups AS (${tokenGroups}),
      activity_groups AS (${activities.sql}), groups AS (
        SELECT id FROM token_groups UNION SELECT id FROM activity_groups WHERE started OR failed OR work_ms OR added OR removed OR decisions
      ) SELECT groups.id, COALESCE(t.total, 0) AS total, COALESCE(t.estimated, 0) AS estimated, t.complete, t.partial, t.missing,
        a.started, a.failed, a.work_ms, a.added, a.removed FROM groups
      LEFT JOIN token_groups t ON t.id = groups.id LEFT JOIN activity_groups a ON a.id = groups.id
      ${input.by === 'source' ? '' : 'WHERE groups.id <> 0'}`
    const binds = [dayKey(current.from), dayKey(current.to), ...scope.binds, ...(input.by === 'model' ? [] : activities.binds)]
    const named = input.by === 'source' ? `SELECT g.*, g.id AS key, 0 AS deleted, g.id AS name FROM (${grouped}) g` :
      `SELECT g.*, COALESCE(d.key, CAST(g.id AS TEXT)) AS key, d.deleted,
        CASE WHEN d.deleted THEN '' ELSE COALESCE(d.display_name, d.key, CAST(g.id AS TEXT)) END AS name
        FROM (${grouped}) g LEFT JOIN dim d ON d.id = g.id`
    const records = db.prepare(`WITH named AS (${named}), page AS (SELECT *, 0 AS pinned FROM named ${search ? 'WHERE instr(lower(name), lower(?)) > 0' : ''}
        ORDER BY total DESC, id LIMIT ? OFFSET ?)
      SELECT * FROM page ${selected.length ? `UNION ALL SELECT *, 1 AS pinned FROM named WHERE key IN (${selected.map(() => '?')})` : ''}`)
      .all(...binds, ...(search ? [search] : []), limit, offset, ...selected) as Row[]
    const toRow = (row: Row): BreakdownRow => {
      return { key: row.key, name: row.name, deleted: Boolean(row.deleted),
        tokens: row.total, estimated: row.estimated, coverage: coverage(row), activities: row.started ?? 0, failed: input.by === 'model' ? 0 : row.failed ?? 0,
        workMs: row.work_ms ?? 0, lines: row.added || row.removed ? { added: row.added ?? 0, removed: row.removed ?? 0 } : null,
        ...(input.by === 'model' ? { attempts: row.attempts, retries: row.retries, failedAttempts: row.failed } : {}) }
    }
    return { ...listPage(records.filter(row => !row.pinned).map(toRow), input.cursor), total: totals(tokens(db, query, current)[0]).total,
      ...(input.selected ? { selected: records.filter(row => row.pinned).map(toRow) } : {}) }
  }

  function trend(input: UsageQuery & { metric: 'tokens' | 'workMs' }) {
    const { db, query, current } = context(input)
    if (!['tokens', 'workMs'].includes(input.metric)) throw new Error('Invalid usage metric')
    const column = query.period === 'year' ? 'substr(day, 1, 7)' : 'day'
    const rows = input.metric === 'tokens' ? tokens(db, query, current, `${column} AS bucket`, 'bucket')
      : activityTotals(db, query, current, `${column} AS bucket`, 'bucket')
    const byBucket = new Map(rows.map(row => [row.bucket, row]))
    const buckets = []
    for (let i = current.from; i < current.to;) {
      const start = dayKey(i)
      const row = byBucket.get(query.period === 'year' ? start.slice(0, 7) : start)
      const value: number | null = input.metric === 'workMs' ? row?.work_ms ?? 0 : !row ? 0 : coverage(row) === 'none' ? null : row.total
      buckets.push({ start, value, estimated: row?.estimated ?? 0 })
      const d = new Date(i)
      i = query.period === 'year' ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) : i + 86_400_000
    }
    return { buckets }
  }

  function activities(input: UsageQuery & { status?: ActivityStatusFilter; cursor?: string }) {
    const { db, query, current } = context(input)
    const scope = usageScope(query, { alias: 'a' })
    const offset = pageOffset(input.cursor)
    if (input.status && !['all', 'succeeded', 'failed', 'cancelled', 'running', 'awaiting', 'skipped'].includes(input.status)) throw new Error('Invalid usage activity status')
    const status = input.status && input.status !== 'all' ? input.status : null
    const activityScope = activityModelScope(query, 'a.activity_id')
    const start = dayKey(current.from)
    const end = dayKey(current.to)
    const includeTriggers = !query.models?.length && (status === null || status === 'skipped')
    const statusScope = status === 'skipped' ? "AND a.status IN ('skipped', 'never_ran')" : status ? 'AND a.status = ?' : ''
    const activityWhere = `EXISTS (SELECT 1 FROM p_activity_day d WHERE d.activity_id = a.activity_id AND d.day >= ? AND d.day < ?
      ${status === 'failed' ? 'AND d.failed = 1' : ''})${scope.suffix}
      ${statusScope}${activityScope.suffix}`
    const activityBinds = [start, end, ...scope.binds, ...(status && status !== 'skipped' ? [status] : []), ...activityScope.binds]
    if (includeTriggers) {
      const triggerScope = usageScope(query, { alias: 'f' })
      const fetch = offset + USAGE_PAGE_SIZE + 1
      const rows = db.prepare(`WITH activities AS (
          SELECT a.activity_id, a.last_fact_at AS sort_at FROM p_activity a WHERE ${activityWhere}
          ORDER BY a.last_fact_at DESC, a.activity_id LIMIT ?
        ), triggers AS (
          SELECT f.seq, f.occurred_at AS sort_at FROM fact f WHERE f.kind = 'trigger' AND f.activity_id IS NULL
          AND f.occurred_at >= ? AND f.occurred_at < ? AND f.day >= ? AND f.day < ?${triggerScope.suffix}
          AND json_extract(f.payload, '$.decision') IN ('skipped', 'rejected')
          ORDER BY f.occurred_at DESC, f.seq DESC LIMIT ?
        ), page AS (
          SELECT activity_id, NULL AS trigger_seq, sort_at FROM activities
          UNION ALL SELECT NULL AS activity_id, seq AS trigger_seq, sort_at FROM triggers
          ORDER BY sort_at DESC, activity_id ASC NULLS LAST, trigger_seq DESC LIMIT ? OFFSET ?
        ) SELECT ${activitySelect}, page.trigger_seq, page.sort_at, trigger.event_id AS trigger_event_id,
          trigger.work_kind AS trigger_work_kind, json_extract(trigger.payload, '$.trigger') AS trigger_kind,
          json_extract(trigger.payload, '$.decision') AS trigger_status, ${dimensionNames('trigger_')}
        FROM page LEFT JOIN p_activity a ON a.activity_id = page.activity_id ${activityNames}
        LEFT JOIN fact trigger ON trigger.seq = page.trigger_seq LEFT JOIN dim trigger_app ON trigger_app.id = trigger.app_dim
        LEFT JOIN dim trigger_team ON trigger_team.id = trigger.team_dim LEFT JOIN dim trigger_workspace ON trigger_workspace.id = trigger.workspace_dim
        ORDER BY page.sort_at DESC, page.activity_id ASC NULLS LAST, page.trigger_seq DESC`)
        .all(...activityBinds, fetch, current.from - 86_400_000, current.to + 86_400_000, start, end,
          ...triggerScope.binds, fetch, USAGE_PAGE_SIZE + 1, offset) as Row[]
      return listPage(rows.map((row): RecentActivityRow => row.trigger_seq == null ? activityRow(row) : {
        kind: 'trigger', rowKey: `trigger:${createHash('sha256').update(row.trigger_event_id).digest('hex').slice(0, 24)}`,
        observedAt: row.sort_at, status: row.trigger_status,
        label: { kind: group(row.trigger_work_kind), appName: row.trigger_app_name, teamName: row.trigger_team_name,
          workspaceName: row.trigger_workspace_name, trigger: row.trigger_kind, appDeleted: Boolean(row.trigger_app_deleted),
          teamDeleted: Boolean(row.trigger_team_deleted), workspaceDeleted: Boolean(row.trigger_workspace_deleted) },
      }), input.cursor)
    }
    const rows = db.prepare(`SELECT ${activitySelect} FROM p_activity a ${activityNames} WHERE ${activityWhere}
      ORDER BY a.last_fact_at DESC, a.activity_id LIMIT ? OFFSET ?`).all(...activityBinds, USAGE_PAGE_SIZE + 1, offset) as Row[]
    if (!query.models?.length || !rows.length) return listPage(rows.map(activityRow), input.cursor)
    const models = usageScope(query, { models: true })
    const matched = db.prepare(`SELECT activity_id, SUM(tokens) AS total, SUM(estimated) AS estimated,
        SUM(coverage = 'complete') AS complete, SUM(coverage = 'partial') AS partial,
        SUM(coverage = 'none' AND outcome = 'succeeded') AS missing
      FROM p_model WHERE counted = 1 AND day >= ? AND day < ? AND activity_id IN (${rows.map(() => '?').join(',')})${models.suffix}
      GROUP BY activity_id`).all(dayKey(current.from), dayKey(current.to), ...rows.map(row => row.activity_id), ...models.binds) as Row[]
    const byId = new Map(matched.map(row => [row.activity_id, totals(row)]))
    return listPage(rows.map(row => {
      const { total: tokens, estimated, coverage } = byId.get(row.activity_id) ?? totals({})
      return { ...activityRow(row), tokens, estimated, coverage }
    }), input.cursor)
  }
  return { summary, breakdown, trend, activities, context }
}
