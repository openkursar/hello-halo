import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { listPage } from './list-page'
import { USAGE_PAGE_SIZE, type ReviewQuery, type ReviewUsage, type WorkActivityPage, type WorkPage, type WorkQuery } from '../../../../shared/types/usage'
import { dayKey, usageId } from './period'
import { activityModelScope, selectedActivityNames, activityRow, activitySelect, activityTitleTargets, activityDayExceptions, titledActivitySelect, type createUsageQueries } from './read'
import { modelFilter, totals, usageScope, workspaceFilter } from './scope'
import { activityMeasures, MAX_ACTIVITIES, ownHistoryLoss, usageFamily } from './run-summary'
import { REVIEW_LOSS } from '../ledger/review-retention'

type Row = Record<string, any>
type Reads = ReturnType<typeof createUsageQueries>

// The projected group key never leaves the reader. Unnamed work stands alone.
const identity = `CASE
  WHEN a.work_kind = 'team' AND a.team_dim AND a.epoch_id <> '' THEN json_array('team',a.team_dim,a.epoch_id)
  WHEN a.work_kind = 'space_chat' AND a.conversation_id <> '' THEN json_array('space',a.workspace_dim,a.conversation_id)
  WHEN a.work_kind = 'human_chat' AND a.conversation_id <> '' THEN json_array('chat',a.app_dim,a.conversation_id)
  ELSE json_array('activity',a.activity_id) END`

function workMatch(db: Database.Database, representative?: string) {
  if (!representative) return { suffix: '', binds: [] }
  const row = db.prepare('SELECT work_kind, team_dim, epoch_id, app_dim, workspace_dim, conversation_id FROM p_activity WHERE activity_id = ?').get(representative) as Row | undefined
  if (row?.work_kind === 'team' && row.team_dim && row.epoch_id) {
    return { suffix: " AND a.work_kind = 'team' AND a.team_dim = ? AND a.epoch_id = ?", binds: [row.team_dim, row.epoch_id] }
  }
  if (row?.work_kind === 'space_chat' && row.conversation_id) {
    return { suffix: " AND a.work_kind = 'space_chat' AND a.workspace_dim = ? AND a.conversation_id = ?", binds: [row.workspace_dim, row.conversation_id] }
  }
  if (row?.work_kind === 'human_chat' && row.conversation_id) {
    return { suffix: " AND a.work_kind = 'human_chat' AND a.app_dim = ? AND a.conversation_id = ?", binds: [row.app_dim, row.conversation_id] }
  }
  return { suffix: ' AND a.activity_id = ?', binds: [representative] }
}

function workSelection(reads: Reads, input: WorkQuery, representative?: string) {
  const { db, current, query } = reads.context(input)
  const member = input.memberId === undefined ? undefined : /^member:(\d{1,16})$/.exec(usageId(input.memberId))?.[1]
  if (input.memberId !== undefined && !member) throw new Error('Invalid usage member')
  if (input.metric !== undefined && input.metric !== 'tokens' && input.metric !== 'workMs') throw new Error('Invalid usage metric')
  let { from, to } = current
  if (input.bucket !== undefined) {
    const day = usageId(input.bucket)
    const date = new Date(`${day}T00:00:00Z`)
    if (!Number.isFinite(date.getTime()) || dayKey(date.getTime()) !== day || date.getTime() < from || date.getTime() >= to ||
      (query.period === 'year' && date.getUTCDate() !== 1)) throw new Error('Invalid usage bucket')
    from = date.getTime()
    to = query.period === 'year' ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) : from + 86400000
  }
  const scope = usageScope({ ...query, workspaceIds: undefined }, { alias: 'a' })
  const spaces = workspaceFilter(query, 'd')
  const models = modelFilter(query, 'm')
  const membership = activityModelScope(query, 'a.activity_id')
  const range = { from, to }
  const days = [dayKey(from), dayKey(to)] as const
  const order = input.metric === 'workMs' ? 'work_ms DESC, total DESC' : 'total DESC, work_ms DESC'
  const paging = listPage(db, query, range, ['work', input.metric, representative, member], input.cursor)
  const selection = { db, range, days, query, order, member, page: paging }
  const exceptions = representative ? null : activityDayExceptions(db, ...days, query.period === 'year' && !input.bucket, !!spaces.suffix)
  const chosen = workMatch(db, representative)
  const columns = `a.rowid AS position, a.activity_id, a.app_dim, ${representative ? 'NULL' : identity} AS work_key`
  // The ranking counts each member's own usage, not its delegated subtree.
  const loss = db.prepare('SELECT 1 FROM usage_history_loss LIMIT 1').get() ? ` + ${ownHistoryLoss}` : ''
  const measured = `SUM(m.total) AS total, SUM(m.estimated) AS estimated, SUM(m.complete) AS complete,
    SUM(m.partial) AS partial, COALESCE(SUM(m.missing), 0)${loss} AS missing`
  const cache = `CASE WHEN SUM(m.cache_known) = SUM(m.observations) AND SUM(m.cache_estimated) = 0 THEN SUM(m.cache_read) END`
  const binds: (string | number | null)[] = []
  const parts: string[] = []
  if (exceptions) {
    const wholeScope = usageScope(query, { alias: 'a' })
    const filtered = !!query.models?.length
    const amounts = filtered ? measured : `CASE WHEN a.complete + a.partial + a.missing > 0 THEN a.tokens END AS total,
      a.estimated, a.complete, a.partial, a.missing${loss} AS missing`
    parts.push(`SELECT ${columns}, a.last_fact_at AS last_at, a.work_ms, ${amounts}, NULL AS cache_read
      FROM p_activity a ${filtered ? `JOIN p_activity_tokens m ON m.activity_id = a.activity_id AND m.observations > 0${models.suffix}` : ''}
      WHERE 1${wholeScope.suffix}${exceptions.length ? ' AND a.activity_id NOT IN (SELECT value FROM json_each(?))' : ''}
      ${filtered ? 'GROUP BY a.rowid' : ''}`)
    binds.push(...models.binds, ...wholeScope.binds)
    if (exceptions.length) binds.push(JSON.stringify(exceptions))
  }
  if (representative) {
    const tokenSpaces = workspaceFilter(query, 'm')
    parts.push(`SELECT ${columns}, d.last_at, d.work_ms, ${measured}, ${cache} AS cache_read
      FROM (SELECT activity_id, MAX(occurred_at) AS last_at, SUM(work_ms) AS work_ms FROM p_activity_day d
        WHERE day >= ? AND day < ?${spaces.suffix} AND activity_id IN (SELECT a.activity_id FROM p_activity a WHERE 1${chosen.suffix})
        GROUP BY activity_id) d JOIN p_activity a ON a.activity_id = d.activity_id
      LEFT JOIN p_activity_tokens m ON m.activity_id = d.activity_id AND m.day >= ? AND m.day < ? AND m.observations > 0${tokenSpaces.suffix}${models.suffix}
      WHERE 1${scope.suffix}${membership.suffix} GROUP BY d.activity_id`)
    binds.push(...days, ...spaces.binds, ...chosen.binds, ...days, ...tokenSpaces.binds, ...models.binds, ...scope.binds, ...membership.binds)
  } else if (!exceptions || exceptions.length) {
    // The date index already groups sends by activity-day. Charge its work once across models,
    // then count distinct activities across days in the final ranking.
    parts.push(`SELECT ${columns}, d.occurred_at AS last_at, d.work_ms, ${measured}, NULL AS cache_read
      FROM p_activity_day d CROSS JOIN p_activity a ON a.activity_id = d.activity_id
      LEFT JOIN p_activity_tokens m ON m.activity_id = d.activity_id AND m.day = d.day AND m.workspace_dim = d.workspace_dim
        AND m.observations > 0${models.suffix}
      WHERE d.day >= ? AND d.day < ?${exceptions ? ' AND d.activity_id IN (SELECT value FROM json_each(?))' : ''}
        ${spaces.suffix}${scope.suffix}${membership.suffix} GROUP BY d.day, d.activity_id, d.workspace_dim`)
    binds.push(...models.binds, ...days, ...(exceptions ? [JSON.stringify(exceptions)] : []), ...spaces.binds, ...scope.binds, ...membership.binds)
  }
  return { ...selection, sql: `WITH measured AS (${parts.join(' UNION ALL ')})`, binds, sliced: !exceptions || !!exceptions.length }
}

const aggregate = `SUM(total) AS total, SUM(estimated) AS estimated, SUM(complete) AS complete,
  SUM(partial) AS partial, SUM(missing) AS missing, SUM(work_ms) AS work_ms`

export function workPage(reads: Reads, input: WorkQuery) {
  const { db, sql, binds, order, days, range, query, page, sliced } = workSelection(reads, input)
  const names = selectedActivityNames(query)
  const ranked = db.prepare(`${sql}, ranked AS (
    SELECT work_key, MIN(position) AS id, COUNT(${sliced ? 'DISTINCT position' : '*'}) AS activities, COUNT(DISTINCT NULLIF(app_dim,0)) AS members,
      MAX(last_at) AS last_at, ${aggregate} FROM measured GROUP BY work_key
    ORDER BY ${order}, last_at DESC, id LIMIT ? OFFSET ?
  ) SELECT ${titledActivitySelect}, r.work_key, r.total, r.estimated AS scoped_estimated, r.complete AS scoped_complete,
    r.partial AS scoped_partial, r.missing AS scoped_missing, r.activities, r.members, r.work_ms AS scoped_work, r.last_at
    FROM ranked r JOIN p_activity a ON a.rowid = r.id ${names.sql}
    ORDER BY ${order.replaceAll('work_ms', 'r.work_ms')}, r.last_at DESC, r.id`)
  const scope = usageScope(query, { models: true })
  const overall = db.prepare(`SELECT SUM(total) AS total, SUM(estimated) AS estimated, SUM(complete) AS complete,
    SUM(partial) AS partial, SUM(missing) AS missing FROM p_daily_tokens WHERE day >= ? AND day < ?${scope.suffix}`)
    .get(...days, ...scope.binds) as Row
  const result = page((limit, offset) => (ranked.all(...binds, limit, offset, ...names.binds) as Row[]).map(row => {
    const { activityId, label } = activityRow(row)
    if (row.members > 1) label.appName = null
    const workId = createHash('sha256').update(row.work_key).digest('hex').slice(0, 32)
    const work = { workId, activityId, label, activities: row.activities, members: row.members, lastAt: row.last_at, workMs: row.scoped_work,
      ...totals({ total: row.total, estimated: row.scoped_estimated, complete: row.scoped_complete, partial: row.scoped_partial, missing: row.scoped_missing }) }
    return { work, targets: activityTitleTargets([row]) }
  }))
  const work: WorkPage = { ...result, rows: result.rows.map(item => item.work), total: totals(overall), range }
  return { ...work, titleTargets: result.rows.flatMap(item => item.targets) }
}

export function workActivities(reads: Reads, input: WorkQuery & { activityId: string }) {
  const { db, sql, binds, order, page, member, query } = workSelection(reads, input, usageId(input.activityId))
  const names = selectedActivityNames(query)
  const contributors = db.prepare(`${sql}, grouped AS (
    SELECT app_dim, ${aggregate} FROM measured GROUP BY app_dim
  ), ranked AS (
    SELECT g.*, SUM(total) OVER () AS all_tokens, SUM(work_ms) OVER () AS all_work,
      SUM(estimated) OVER () AS all_estimated, SUM(complete) OVER () AS all_complete,
      SUM(partial) OVER () AS all_partial, SUM(missing) OVER () AS all_missing,
      ROW_NUMBER() OVER (ORDER BY ${order}, app_dim) AS rank FROM grouped g
  ) SELECT r.*, CASE WHEN NOT d.deleted THEN d.display_name END AS name, d.deleted
    FROM ranked r LEFT JOIN dim d ON d.id = r.app_dim
    WHERE r.rank <= ? OR r.app_dim = ? ORDER BY r.rank`).all(...binds, USAGE_PAGE_SIZE + 1, member ?? null) as Row[]
  const rows = db.prepare(`${sql} SELECT ${activitySelect}, m.total, m.estimated AS scoped_estimated,
    m.complete AS scoped_complete, m.partial AS scoped_partial, m.missing AS scoped_missing,
    m.work_ms AS scoped_work, m.cache_read, m.last_at FROM measured m JOIN p_activity a ON a.activity_id = m.activity_id ${names.sql}
    ${member ? 'WHERE m.app_dim = ?' : ''}
    ORDER BY m.last_at DESC, m.activity_id LIMIT ? OFFSET ?`)
  const all = contributors[0]
  const result: WorkActivityPage = {
    total: totals({ total: all?.all_tokens, estimated: all?.all_estimated, complete: all?.all_complete, partial: all?.all_partial, missing: all?.all_missing }),
    workMs: all?.all_work ?? 0,
    ...page((limit, offset) => (rows.all(...binds, ...names.binds, ...(member ? [member] : []), limit, offset) as Row[]).map(row => {
      const usage = totals({ total: row.total, estimated: row.scoped_estimated, complete: row.scoped_complete, partial: row.scoped_partial, missing: row.scoped_missing })
      return { ...activityRow(row), workMs: row.scoped_work, lastAt: row.last_at, tokens: usage.total,
        estimated: usage.estimated, coverage: usage.coverage, cacheRead: row.cache_read ?? undefined }
    })),
    contributors: contributors.filter(row => row.rank <= USAGE_PAGE_SIZE || String(row.app_dim) === member).map(row => ({
      ...totals(row), memberId: `member:${row.app_dim}`, name: row.name, deleted: !!row.deleted, workMs: row.work_ms,
    })),
    moreContributors: contributors.length > USAGE_PAGE_SIZE,
  }
  return result
}

export function reviewUsage(db: Database.Database, input: ReviewQuery): ReviewUsage | null {
  const rows = db.prepare(`WITH first AS (
    SELECT a.conversation_id, a.workspace_dim, a.execution_seq AS start, l.through_seq, COALESCE(l.missing, 0) AS lost
    FROM p_activity a JOIN dim w ON w.id = a.workspace_dim LEFT JOIN usage_review_loss l USING(activity_id)
    WHERE a.work_kind = 'space_chat' AND a.feature = 'code_review' AND a.conversation_id = ?
      AND w.kind = 'workspace' AND w.key = ? AND NOT w.deleted ORDER BY a.execution_seq LIMIT 1
  ), bounds AS MATERIALIZED (
    SELECT first.*, COALESCE(through_seq, (
      SELECT MIN(p.execution_seq) FROM p_activity p WHERE p.work_kind = 'space_chat' AND p.conversation_id = first.conversation_id
        AND p.workspace_dim = first.workspace_dim AND p.execution_seq > first.start AND p.trigger = 'user_message' AND p.initiator IS NOT 'ai'
    ), 9223372036854775807) AS stop FROM first
  ), own AS (
    SELECT p.activity_id, b.lost FROM bounds b CROSS JOIN p_activity p
    WHERE p.work_kind = 'space_chat' AND p.conversation_id = b.conversation_id AND p.workspace_dim = b.workspace_dim
      AND p.execution_seq >= b.start AND p.execution_seq < b.stop ORDER BY p.execution_seq LIMIT ?
  ) SELECT a.activity_id, a.accepted_at, a.ended_at, own.lost, ${activityMeasures}
    FROM own JOIN p_activity a USING(activity_id) ORDER BY a.execution_seq`)
    .all(usageId(input.conversationId), usageId(input.spaceId), MAX_ACTIVITIES + 1) as Row[]
  if (!rows.length) return null
  const truncated = rows.length > MAX_ACTIVITIES
  if (truncated) {
    console.warn('[Usage] Review exceeded the activity limit; showing partial usage', { limit: MAX_ACTIVITIES })
    rows.pop()
  }
  const lost = rows[0].lost
  const own = { total: 0, estimated: 0, complete: 0, partial: 0, missing: Number(truncated || !!(lost & REVIEW_LOSS.continuation)) }
  let lostDelegates = !!(lost & REVIEW_LOSS.delegates)
  let endedAt: number | null = truncated || lost ? null : 0
  let startedAt = rows[0].accepted_at
  for (const row of rows) {
    own.total += row.total
    own.estimated += row.estimated
    own.complete += row.complete
    own.partial += row.partial
    own.missing += row.missing
    lostDelegates ||= !!row.lost_delegates
    startedAt = Math.min(startedAt, row.accepted_at)
    if (endedAt !== null) endedAt = row.ended_at === null ? null : Math.max(endedAt, row.ended_at)
  }
  return { own: totals(own), startedAt, ...usageFamily(db, rows.map(row => row.activity_id), own, lostDelegates, endedAt) }
}
