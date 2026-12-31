import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { USAGE_PAGE_SIZE, type ActivityRow, type ActivityQuery, type BreakdownRow, type RecentActivityRow, type SourceGroup,
  type BreakdownQuery, type UsageQuery, type UsageRange, type UsageSummary } from '../../../../shared/types/usage'
import { coverage, totals, usageScope, modelFilter, workspaceFilter } from './scope'
import { usageComposition } from './composition'
import { usageChatKey } from '../chat-key'
import { listPage } from './list-page'
import { readGap, requireVersion, incompatible } from './record-fields'
import { ownHistoryLoss } from './run-summary'
import type { UsageDatabase } from '../ledger/database'
import { producingModelCondition } from '../ledger/call-bucket'
import { dayKey, periodsFor, usageId, usageIds, usageQuery } from './period'

type Row = Record<string, any>
type SqlParam = number | string | null
const group = (kind: string): SourceGroup => ['space_chat', 'human_chat', 'automation', 'team'].includes(kind) ? kind as SourceGroup : 'other'
const groupSql = "CASE WHEN work_kind IN ('space_chat','human_chat','automation','team') THEN work_kind ELSE 'other' END"
const tokenColumns = 'SUM(total) AS total, SUM(estimated) AS estimated, SUM(complete) AS complete, SUM(partial) AS partial, SUM(missing) AS missing, SUM(attempts) AS attempts, SUM(retries) AS retries, SUM(failed) AS failed'

export { coverage, totals, usageScope } from './scope'

// A lifetime total is safe only if every contribution belongs to the selection.
export function activityDayExceptions(db: Database.Database, start: string, end: string, annual: boolean, workspace = false) {
  const limit = annual ? 256 : 0
  const outside = db.prepare(`SELECT activity_id FROM p_activity_day WHERE day < ?
    UNION ALL SELECT activity_id FROM p_activity_day WHERE day >= ?
    ${workspace ? 'UNION ALL SELECT activity_id FROM p_activity WHERE moved = 1' : ''} LIMIT ?`).pluck().all(start, end, limit + 1) as string[]
  return outside.length <= limit ? outside : null
}

export function activityModelScope(query: UsageQuery, activity: string) {
  if (!query.models?.length) return { suffix: '', binds: [] as SqlParam[] }
  const selected = modelFilter(query, 'matched')
  return { suffix: ` AND EXISTS (SELECT 1 FROM p_activity_tokens matched WHERE matched.activity_id = ${activity}
    AND matched.observations > 0${selected.suffix})`, binds: selected.binds }
}

export function producingModelScope(query: UsageQuery, alias: string, models: 'p_model' | 'visible' = 'p_model') {
  if (!query.models?.length) return { suffix: '', binds: [] as SqlParam[] }
  const selected = usageScope({ period: query.period, timezone: query.timezone, offset: query.offset, models: query.models }, { models: true, alias: 'producer' })
  return { suffix: ` AND EXISTS (SELECT 1 FROM ${models} producer WHERE ${producingModelCondition(alias, models)}${selected.suffix})`, binds: selected.binds }
}

export function activityRow(row: Row, recent?: Row): ActivityRow {
  const counts = recent ?? row
  const task = row.epoch_id && row.team_dim ? createHash('sha256').update(`${row.team_dim}:${row.epoch_id}`).digest('hex') : undefined
  const space = row.work_kind === 'space_chat' && row.feature !== 'knowledge_ask' && row.workspace_key
  const native = row.work_kind === 'human_chat' && !row.feature && row.app_dim
  const chatKey = (space || native) && row.conversation_id && !row.team_dim
    ? usageChatKey(space || undefined, row.conversation_id) : undefined
  return {
    activityId: row.activity_id, lastAt: row.sort_at ?? row.last_fact_at,
    label: { kind: group(row.work_kind), workKind: row.work_kind, feature: row.feature ?? undefined, appName: row.app_name, teamName: row.team_name,
      taskRef: task?.slice(0, 8),
      ...(recent && task && row.work_kind === 'team' && { teamTask: {
        key: `team:${task.slice(0, 32)}`, memberId: row.app_dim ? `member:${row.app_dim}` : undefined,
      } }),
      ...(chatKey && { chatKey }), ...(row.chat_deleted && { chatDeleted: true }),
      workspaceName: row.workspace_name, trigger: row.trigger, appDeleted: Boolean(row.app_deleted),
      teamDeleted: Boolean(row.team_deleted), workspaceDeleted: Boolean(row.workspace_deleted) }, startedAt: row.first_started_at ?? row.accepted_at,
    endedAt: row.ended_at, status: row.status, tokens: recent ? recent.total ?? 0 : row.tokens, estimated: counts.estimated ?? 0,
    coverage: coverage({ complete: counts.complete, partial: counts.partial, missing: counts.missing || row.lost_own }),
    workMs: row.work_ms, toolCalls: row.tool_calls,
  }
}

const namesFor = (workspace: string) => `LEFT JOIN dim app ON app.id = a.app_dim LEFT JOIN dim team ON team.id = a.team_dim
  LEFT JOIN dim workspace ON workspace.id = ${workspace}`
export const activityNames = namesFor('a.workspace_dim')

export function selectedActivityNames(query: UsageQuery) {
  const spaces = workspaceFilter(query, 'selected')
  const sql = !spaces.suffix ? activityNames : namesFor(`CASE WHEN a.moved = 1 THEN (
    SELECT selected.workspace_dim FROM p_activity_day selected WHERE selected.activity_id = a.activity_id${spaces.suffix}
    ORDER BY selected.day LIMIT 1) ELSE a.workspace_dim END`)
  return { sql, binds: spaces.binds }
}
function dimensionNames(prefix: '' | 'trigger_') {
  return ['app', 'team', 'workspace'].map(kind => {
    const alias = `${prefix}${kind}`
    return `CASE WHEN NOT ${alias}.deleted THEN ${alias}.display_name END AS ${alias}_name, ${alias}.deleted AS ${alias}_deleted`
  }).join(', ')
}
export const activitySelect = `a.*, ${dimensionNames('')}, workspace.key AS workspace_key,
  CASE WHEN a.work_kind = 'human_chat' THEN EXISTS (
    SELECT 1 FROM dim chat WHERE chat.kind = 'chat' AND chat.key = a.conversation_id AND chat.deleted = 1
  ) END AS chat_deleted`
export const titledActivitySelect = `${activitySelect}, team.key AS team_key, ${ownHistoryLoss} AS lost_own`

export type ActivityTitleTarget = { activityId: string } & (
  | { teamId: string; epochId: string }
  | { spaceId: string; conversationId: string; replyId?: string; acceptedAt?: number; requirePersonalSource?: boolean }
  | { appId: string; conversationKey: string; replyId: string; requirePersonalSource?: boolean }
)

function recentChat(row: Row, record: ActivityRow, targets: ActivityTitleTarget[]) {
  if (!record.label.chatKey || row.feature || row.chat_deleted || row.app_deleted || row.workspace_deleted || !row.reply_id ||
    row.trigger !== 'user_message' || row.initiator !== 'owner') return
  const requirePersonalSource = row.channel !== 'desktop'
  const target = targets[0]
  if (target && 'spaceId' in target) {
    target.replyId = row.reply_id
    target.acceptedAt = row.accepted_at
    target.requirePersonalSource = requirePersonalSource
  } else if (row.work_kind === 'human_chat' && row.app_key) {
    targets.push({ activityId: record.activityId, appId: row.app_key, conversationKey: row.conversation_id, replyId: row.reply_id, requirePersonalSource })
  }
}

export function activityTitleTargets(rows: Row[]): ActivityTitleTarget[] {
  const targets: ActivityTitleTarget[] = []
  for (const row of rows.slice(0, USAGE_PAGE_SIZE)) {
    if (!row.activity_id || row.app_deleted || row.team_deleted || row.workspace_deleted) continue
    if (row.work_kind === 'team' && row.team_key && row.epoch_id) {
      targets.push({ activityId: row.activity_id, teamId: row.team_key, epochId: row.epoch_id })
    } else if (row.work_kind === 'space_chat' && row.feature !== 'knowledge_ask' && row.workspace_key && row.conversation_id) {
      targets.push({ activityId: row.activity_id, spaceId: row.workspace_key, conversationId: row.conversation_id })
    }
  }
  return targets
}

export function lineChanges(row: Row) {
  return row.unknown_lines ? { added: null, removed: null } : { added: row.added ?? 0, removed: row.removed ?? 0 }
}

export function createUsageQueries(ledger: Pick<UsageDatabase, 'open' | 'status'>, clock = Date.now) {
  const context = (input: UsageQuery) => {
    const query = usageQuery(input)
    const db = ledger.open()
    const status = ledger.status()
    const { current, previous } = periodsFor(query, clock(), status.recordingStartedAt)
    const since = status.detailSince
    return { db, query, status, current, previous: previous && since !== undefined && !(previous.from >= since) ? null : previous }
  }
  function tokens(db: Database.Database, query: UsageQuery, range: UsageRange, select = '', groupBy = '', tail = '', extra: SqlParam[] = []) {
    const scope = usageScope(query, { models: true })
    return db.prepare(`SELECT ${select ? `${select}, ` : ''}${tokenColumns} FROM p_daily_tokens WHERE day >= ? AND day < ?${scope.suffix}
      ${groupBy ? ` GROUP BY ${groupBy} HAVING SUM(attempts) > 0 OR SUM(complete + partial + missing) > 0` : ''} ${tail}`).all(dayKey(range.from), dayKey(range.to), ...scope.binds, ...extra) as Row[]
  }
  function activityTotalsQuery(query: UsageQuery, range: UsageRange, select = '', by = '') {
    const filtered = Boolean(query.models?.length)
    const scope = usageScope(query, filtered ? { alias: 'a', workspaceAlias: 'd' } : {})
    const membership = activityModelScope(query, 'd.activity_id')
    const needsActivity = filtered && (Boolean(scope.suffix) || by === 'id')
    const source = !filtered ? 'p_daily_activity' : needsActivity
      ? 'p_activity_day d JOIN p_activity a ON a.activity_id = d.activity_id' : 'p_activity_day d'
    const measure = filtered ? 'd.' : ''
    const sql = `SELECT ${select ? `${select}, ` : ''}SUM(${measure}started) AS started, SUM(${measure}failed) AS failed,
      SUM(${measure}work_ms) AS work_ms, SUM(${measure}added) AS added, SUM(${measure}removed) AS removed,
      SUM(${measure}unknown_lines) AS unknown_lines, SUM(${measure}decisions) AS decisions
      FROM ${source} WHERE day >= ? AND day < ?${scope.suffix}${membership.suffix}${by ? ` GROUP BY ${by}` : ''}`
    return { sql, binds: [dayKey(range.from), dayKey(range.to), ...scope.binds, ...membership.binds] }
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
    const gaps = db.prepare(`SELECT f.v, f.payload, COUNT(*) OVER () AS count FROM p_gap g JOIN fact f USING(seq)
      WHERE g.last_day >= ? AND g.first_day < ? ORDER BY f.occurred_at DESC, f.seq DESC LIMIT 100`)
      .all(dayKey(current.from), dayKey(current.to)) as Row[]
    return {
      range: current, previousRange: previous, recordingStartedAt: status.recordingStartedAt, tokens: actual,
      composition: usageComposition(db, query, current),
      previousTokens: old && old.coverage !== 'none' ? old.total : null, workMs: a.work_ms ?? 0, previousWorkMs: oldA ? oldA.work_ms ?? 0 : null,
      activities: { started: a.started ?? 0, failed: a.failed ?? 0 }, previousActivities: oldA ? oldA.started ?? 0 : null,
      lines: files ? { ...lineChanges(a), files, coverage: 'partial' } : null,
      decisions: a.decisions ?? 0, bySource: bySource.map(row => ({ group: row.source, tokens: row.total })),
      topApp: person && top ? { appId: person.key, name: person.deleted ? '' : person.display_name ?? person.key,
        deleted: Boolean(person.deleted), tokens: coverage(top) === 'none' ? null : top.total } : null,
      gapCount: gaps[0]?.count ?? 0, gaps: gaps.map(row => readGap(row.v, row.payload)), estimatedShare: actual.total ? actual.estimated / actual.total : 0,
    }
  }

  function breakdown(input: BreakdownQuery) {
    const { db, query, current } = context(input)
    const columns = { source: groupSql, app: 'app_dim', team: 'team_dim', workspace: 'workspace_dim', model: 'model_dim' }
    if (!Object.hasOwn(columns, input.by)) throw new Error('Invalid usage grouping')
    const column = columns[input.by]
    const activityColumn = query.models?.length && input.by === 'workspace' ? 'd.workspace_dim' : column
    const activities = activityTotalsQuery(query, current, `${activityColumn} AS id`, 'id')
    const scope = usageScope(query, { models: true })
    const search = input.search === undefined || input.search === '' ? '' : usageId(input.search).trim()
    const selected = input.selected === undefined ? [] : usageIds(input.selected)
    const page = listPage(db, query, current, ['breakdown', input.by, search, selected], input.cursor)
    const tokenGroups = `SELECT ${column} AS id, ${tokenColumns} FROM p_daily_tokens WHERE day >= ? AND day < ?${scope.suffix}
      GROUP BY id HAVING SUM(attempts) > 0 OR SUM(complete + partial + missing) > 0`
    const grouped = input.by === 'model' ? tokenGroups : `WITH token_groups AS (${tokenGroups}),
      activity_groups AS (${activities.sql}), groups AS (
        SELECT id FROM token_groups UNION SELECT id FROM activity_groups WHERE started OR failed OR work_ms OR added OR removed OR unknown_lines OR decisions
      ) SELECT groups.id, COALESCE(t.total, 0) AS total, COALESCE(t.estimated, 0) AS estimated, t.complete, t.partial, t.missing,
        a.started, a.failed, a.work_ms, a.added, a.removed, a.unknown_lines FROM groups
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
    const toRow = (row: Row): BreakdownRow => {
      return { key: row.key, name: row.name, deleted: Boolean(row.deleted),
        tokens: row.total, estimated: row.estimated, coverage: coverage(row), activities: row.started ?? 0, failed: input.by === 'model' ? 0 : row.failed ?? 0,
        workMs: row.work_ms ?? 0, lines: row.added || row.removed || row.unknown_lines ? lineChanges(row) : null,
        ...(input.by === 'model' ? { attempts: row.attempts, retries: row.retries, failedAttempts: row.failed } : {}) }
    }
    let pinned: BreakdownRow[] = []
    const result = page((limit, offset) => {
      const rows = records.all(...binds, ...(search ? [search] : []), limit, offset, ...selected) as Row[]
      if (input.selected) pinned = rows.filter(row => row.pinned).map(toRow)
      return rows.filter(row => !row.pinned).map(toRow)
    })
    return { ...result, total: totals(tokens(db, query, current)[0]).total, ...(input.selected ? { selected: pinned } : {}) }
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

  function activities(input: ActivityQuery) {
    if (input.sort !== undefined && input.sort !== 'recent' && input.sort !== 'tokens') throw new Error('Invalid usage sort')
    const { db, query, current } = context(input)
    const spaces = workspaceFilter(query)
    const moved = spaces.suffix && db.prepare('SELECT 1 FROM p_activity WHERE moved = 1 LIMIT 1').get()
    const scope = usageScope(moved ? { ...query, workspaceIds: undefined } : query, { alias: 'a' })
    const page = listPage(db, query, current, ['activities', input.sort, input.status], input.cursor)
    if (input.status && !['all', 'succeeded', 'failed', 'cancelled', 'running', 'awaiting', 'skipped'].includes(input.status)) throw new Error('Invalid usage activity status')
    const status = input.status && input.status !== 'all' ? input.status : null
    const activityScope = activityModelScope(query, 'a.activity_id')
    const start = dayKey(current.from)
    const end = dayKey(current.to)
    const includeTriggers = !query.models?.length && (status === null || status === 'skipped')
    const statusScope = status === 'skipped' ? " AND a.status IN ('skipped', 'never_ran')" : status ? ' AND a.status = ?' : ''
    const ranked = input.sort === 'tokens'
    const whole = ranked && !moved && !query.models?.length && status !== 'failed' && activityDayExceptions(db, start, end, false) !== null
    const byDate = !whole && (ranked || query.offset !== 0 || moved)
    const activityWhere = whole ? `1${scope.suffix}${statusScope}` : byDate ? `a.activity_id = days.activity_id${scope.suffix}${statusScope}${activityScope.suffix}`
      : `EXISTS (SELECT 1 FROM p_activity_day d WHERE d.activity_id = a.activity_id AND d.day >= ? AND d.day < ?
        ${status === 'failed' ? 'AND d.failed = 1' : ''})${scope.suffix}${statusScope}${activityScope.suffix}`
    const from = byDate ? `(SELECT activity_id, MAX(occurred_at) AS latest FROM p_activity_day WHERE day >= ? AND day < ?${moved ? spaces.suffix : ''}
      ${status === 'failed' ? 'AND failed = 1' : ''} GROUP BY activity_id) days CROSS JOIN p_activity a` : 'p_activity a'
    const time = byDate ? 'days.latest' : 'a.last_fact_at'
    const activityBinds = [...(whole ? [] : [start, end]), ...(moved ? spaces.binds : []), ...scope.binds,
      ...(status && status !== 'skipped' ? [status] : []), ...activityScope.binds]
    const models = modelFilter(query)
    const amount = whole ? 'CASE WHEN a.complete + a.partial > 0 THEN a.tokens END' : ranked ? `(SELECT SUM(total) FROM p_activity_tokens WHERE activity_id = a.activity_id AND day >= ? AND day < ?
      AND observations > 0 AND complete + partial > 0${spaces.suffix}${models.suffix})` : 'NULL'
    const selectBinds = ranked && !whole ? [start, end, ...spaces.binds, ...models.binds, ...activityBinds] : activityBinds
    const priority = ranked ? 'amount DESC, ' : ''
    const recentSelect = `${titledActivitySelect}, app.key AS app_key,
      (SELECT json_extract(link.payload, '$.messageId') FROM fact link WHERE link.seq = a.link_seq
        AND link.kind = 'activity_linked' AND link.activity_id = a.activity_id AND link.conversation_id = a.conversation_id) AS reply_id`
    const names = selectedActivityNames(query)
    const result = page(readRows)
    return { ...result, rows: result.rows.map(item => item.record), titleTargets: result.rows.flatMap(item => item.targets) }

    function readRows(limit: number, offset: number) {
      let rows: Row[]
      if (includeTriggers) {
        const triggerScope = usageScope(query, { alias: 'f' })
        const fetch = offset + limit
        rows = db.prepare(`WITH activities AS (
            SELECT a.activity_id, ${time} AS sort_at, ${amount} AS amount FROM ${from} WHERE ${activityWhere}
            ORDER BY ${priority}sort_at DESC, a.activity_id LIMIT ?
          ), triggers AS (
            SELECT f.seq, f.occurred_at AS sort_at FROM fact f WHERE f.kind = 'trigger' AND f.activity_id IS NULL
            AND f.occurred_at >= ? AND f.occurred_at < ? AND f.day >= ? AND f.day < ?${triggerScope.suffix}
            AND json_extract(f.payload, '$.decision') IN ('skipped', 'rejected')
            ORDER BY f.occurred_at DESC, f.seq DESC LIMIT ?
          ), page AS (
            SELECT activity_id, NULL AS trigger_seq, sort_at, amount FROM activities
            UNION ALL SELECT NULL AS activity_id, seq AS trigger_seq, sort_at, NULL AS amount FROM triggers
            ORDER BY ${priority}sort_at DESC, activity_id ASC NULLS LAST, trigger_seq DESC LIMIT ? OFFSET ?
          ) SELECT ${recentSelect}, page.trigger_seq, page.sort_at, trigger.event_id AS trigger_event_id,
            trigger.work_kind AS trigger_work_kind, trigger.v AS trigger_version,
            CASE WHEN json_type(trigger.payload, '$.trigger') = 'text' THEN json_extract(trigger.payload, '$.trigger') END AS trigger_kind,
            json_extract(trigger.payload, '$.decision') AS trigger_status, ${dimensionNames('trigger_')}
          FROM page LEFT JOIN p_activity a ON a.activity_id = page.activity_id ${names.sql}
          LEFT JOIN fact trigger ON trigger.seq = page.trigger_seq LEFT JOIN dim trigger_app ON trigger_app.id = trigger.app_dim
          LEFT JOIN dim trigger_team ON trigger_team.id = trigger.team_dim LEFT JOIN dim trigger_workspace ON trigger_workspace.id = trigger.workspace_dim
          ORDER BY ${priority}page.sort_at DESC, page.activity_id ASC NULLS LAST, page.trigger_seq DESC`)
          .all(...selectBinds, fetch, current.from - 86_400_000, current.to + 86_400_000, start, end,
            ...triggerScope.binds, fetch, limit, offset, ...names.binds) as Row[]
      } else {
        rows = db.prepare(`WITH page AS (SELECT a.activity_id, ${time} AS sort_at, ${amount} AS amount FROM ${from} WHERE ${activityWhere}
          ORDER BY ${priority}sort_at DESC, a.activity_id LIMIT ? OFFSET ?)
          SELECT ${recentSelect}, page.sort_at FROM page JOIN p_activity a ON a.activity_id = page.activity_id ${names.sql}
          ORDER BY ${priority}page.sort_at DESC, a.activity_id`).all(...selectBinds, limit, offset, ...names.binds) as Row[]
      }
      if (!rows.length) return []
      const filter = `day >= ? AND day < ? AND activity_id IN (${rows.map(() => '?').join(',')})${spaces.suffix}`
      const parameters = [start, end, ...rows.map(row => row.activity_id), ...spaces.binds]
      const matched = db.prepare(`SELECT activity_id, SUM(total) AS total, SUM(estimated) AS estimated,
        SUM(complete) AS complete, SUM(partial) AS partial, SUM(missing) AS missing,
        CASE WHEN SUM(cache_known) = SUM(observations) AND SUM(cache_estimated) = 0 THEN SUM(cache_read) END AS cache_read
        FROM p_activity_tokens WHERE observations > 0 AND ${filter}${models.suffix} GROUP BY activity_id`).all(...parameters, ...models.binds) as Row[]
      const byId = new Map(matched.map(row => [row.activity_id, row]))
      const durations = db.prepare(`SELECT activity_id, SUM(work_ms) AS work_ms FROM p_activity_day
        WHERE ${filter} GROUP BY activity_id`).all(...parameters) as Row[]
      const work = new Map(durations.map(row => [row.activity_id, row.work_ms]))
      const records = rows.map((row): RecentActivityRow => {
        if (row.trigger_seq != null) {
          requireVersion(row.trigger_version)
          if (row.trigger_kind == null) incompatible('trigger')
          return {
            kind: 'trigger', rowKey: `trigger:${createHash('sha256').update(row.trigger_event_id).digest('hex').slice(0, 24)}`,
            observedAt: row.sort_at, status: row.trigger_status,
            label: { kind: group(row.trigger_work_kind), appName: row.trigger_app_name, teamName: row.trigger_team_name,
              workspaceName: row.trigger_workspace_name, trigger: row.trigger_kind, appDeleted: Boolean(row.trigger_app_deleted),
              teamDeleted: Boolean(row.trigger_team_deleted), workspaceDeleted: Boolean(row.trigger_workspace_deleted) },
          }
        }
        const measured = byId.get(row.activity_id)
        return { ...activityRow(row, measured ?? {}), workMs: work.get(row.activity_id) ?? 0,
          cacheRead: measured?.cache_read ?? undefined }
      })
      return records.map((record, index) => {
        const targets = activityTitleTargets([rows[index]])
        if ('activityId' in record) recentChat(rows[index], record, targets)
        return { record, targets }
      })
    }
  }
  return { summary, breakdown, trend, activities, context }
}
