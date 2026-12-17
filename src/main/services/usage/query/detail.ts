import { USAGE_MESSAGE_BATCH, USAGE_PAGE_SIZE, type ActivityDetail, type DrillRow, type DrillTarget, type MessageUsage,
  type SkillRow, type ToolRow, type UsageQuery, type UsageToolView } from '../../../../shared/types/usage'
import { buildRunSenderKey } from '../../../../shared/apps/im-keys'
import type { UsageFact, UsageInterval } from '../facts'
import { mergeUsage, measureUsage, splitElapsed, unionIntervals } from '../metrics'
import type { UsageDatabase } from '../ledger/database'
import { decodeFact } from '../ledger/record'
import { activityModelScope, activityNames, activityRow, activitySelect, totals, usageScope, type createUsageQueries } from './read'
import { dayKey, usageId } from './period'

type Row = Record<string, any>
const maxDetail = 1000
const waitKinds = new Set(['queue', 'ask_user', 'decision_wait', 'elicitation'])
const cursorOffset = (value?: string) => value === undefined ? 0 : /^\d{1,5}$/.test(value) ? Number(value) : (() => { throw new Error('Invalid usage cursor') })()
const page = <T>(rows: T[], offset: number) => ({ rows: rows.slice(0, USAGE_PAGE_SIZE), nextCursor: rows.length > USAGE_PAGE_SIZE ? String(offset + USAGE_PAGE_SIZE) : null })
const duration = (rows: readonly UsageInterval[]) => unionIntervals(rows).reduce((total, row) => total + row.endedAt - row.startedAt, 0)

type ModelFact = UsageFact<'model_attempt' | 'model_dispatch'>
const attemptKey = (requestId: string, attempt: number) => `${requestId}#${attempt}`

function describeAttempts(records: { fact: ModelFact; counted: number | null }[]): ActivityDetail['attempts'] {
  const groups = new Map<string, { sdk?: ModelFact; sdkCounted: boolean; dispatches: ModelFact[] }>()
  for (const { fact, counted } of records) {
    const key = attemptKey(fact.requestId!, fact.attempt!)
    let group = groups.get(key)
    if (!group) { group = { sdkCounted: false, dispatches: [] }; groups.set(key, group) }
    if (fact.kind === 'model_dispatch') group.dispatches.push(fact)
    else { group.sdk = fact; group.sdkCounted = Boolean(counted) }
  }
  return [...groups.values()].map(({ sdk, sdkCounted, dispatches }) => {
    dispatches.sort((a, b) => a.dispatch! - b.dispatch!)
    const last = dispatches.at(-1)
    const result = sdk ?? last!
    const actual = last?.payload ?? result.payload
    const startedAt = sdk?.payload.startedAt ?? dispatches[0]?.payload.startedAt ?? null
    const firstTokenAt = result.payload.firstTokenAt
    const billed = sdk && sdkCounted ? [sdk] : dispatches
    let total = 0, estimated = 0, complete = 0, partial = 0, missing = 0
    for (const { payload } of billed) {
      const measured = measureUsage(payload.usage)
      total += measured.total; estimated += measured.estimated
      if (measured.coverage === 'complete') complete++
      if (measured.coverage === 'partial') partial++
      if (measured.coverage === 'none' && payload.outcome === 'succeeded') missing++
    }
    let accountSwitches = 0
    const dispatchDetails = dispatches.map(({ dispatch, payload }, index) => {
      const previous = dispatches[index - 1]
      if (previous && previous.dispatch! + 1 === dispatch && previous.payload.source?.key && payload.source?.key &&
        previous.payload.source.key !== payload.source.key) accountSwitches++
      return { ...measureUsage(payload.usage), dispatch: dispatch!, reason: payload.dispatchReason ?? null,
        model: payload.responseModel?.key ?? payload.model.key, account: payload.source?.name ?? null, outcome: payload.outcome }
    })
    return { ...totals({ total, estimated, complete, partial, missing }), purpose: result.payload.purpose ?? 'main', attempt: result.attempt!,
      retryReason: result.payload.retryReason ?? null, dispatches: dispatches.length || 1, dispatchDetails, accountSwitches,
      model: actual.responseModel?.key ?? actual.model.key, account: actual.source?.name ?? null, startedAt,
      firstTokenMs: firstTokenAt !== null && startedAt !== null ? Math.max(0, firstTokenAt - startedAt) : null,
      durationMs: startedAt === null ? null : Math.max(0, result.payload.endedAt - startedAt), outcome: result.payload.outcome }
  }).sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity))
}

export function createUsageDetails(ledger: Pick<UsageDatabase, 'open'>, queries: ReturnType<typeof createUsageQueries>, clock = Date.now) {
  function detail({ activityId }: { activityId: string }): ActivityDetail | null {
    const db = ledger.open()
    const record = db.prepare(`SELECT ${activitySelect}, app.key AS app_key FROM p_activity a ${activityNames} WHERE a.activity_id = ?`).get(usageId(activityId)) as Row | undefined
    if (!record) return null
    const row = activityRow(record)
    const raw = db.prepare(`WITH own AS (
        SELECT f.*, m.counted FROM fact f LEFT JOIN p_model m ON m.seq = f.seq
        WHERE f.activity_id = ? ORDER BY f.seq LIMIT ?
      ), joined AS (
        SELECT f.*, m.counted FROM p_model m JOIN fact f ON f.seq = m.seq
        WHERE m.activity_id = ? AND m.counted = 1 AND f.activity_id IS NULL ORDER BY m.seq LIMIT ?
      ), scoped AS (SELECT * FROM own UNION ALL SELECT * FROM joined ORDER BY seq LIMIT ?)
      SELECT scoped.*, closed.occurred_at AS closed_at FROM scoped LEFT JOIN fact closed ON scoped.kind = 'decision_opened'
        AND closed.event_id = 'dc:' || json_extract(scoped.payload, '$.decisionId') AND closed.kind = 'decision_closed'
        AND (closed.activity_id IS NULL OR closed.activity_id = scoped.activity_id) ORDER BY scoped.seq`)
      .all(activityId, maxDetail + 1, activityId, maxDetail + 1, maxDetail + 1) as
      (Parameters<typeof decodeFact>[0] & { counted: number | null; closed_at: number | null })[]
    const truncated = raw.length > maxDetail
    const facts = raw.slice(0, maxDetail).map(entry => ({ fact: decodeFact(entry), counted: entry.counted, decisionClosedAt: entry.closed_at }))
    const intervals = facts.flatMap(({ fact, decisionClosedAt }) => {
      if (fact.kind === 'interval') return [fact.payload]
      if (fact.kind !== 'decision_opened') return []
      const endedAt = decisionClosedAt ?? (row.status === 'awaiting' ? clock() : null)
      return endedAt === null ? [] : [{ intervalKind: 'decision_wait' as const, blocking: true, startedAt: fact.occurredAt, endedAt }]
    })
    const models = facts.flatMap(({ fact, counted }) =>
      fact.kind === 'model_attempt' || fact.kind === 'model_dispatch' ? [{ fact, counted }] : [])
    const toolCalls = facts.flatMap(({ fact }) => fact.kind === 'tool_call' && !fact.payload.excludedFromTotal ? [fact.payload] : [])
    const skills = facts.flatMap(({ fact }) => fact.kind === 'skill_load' ? [{ name: fact.payload.skill.name ?? fact.payload.skill.key,
      scope: fact.payload.scope, entryMode: fact.payload.entryMode, outcome: fact.payload.outcome, occurredAt: fact.occurredAt }] : [])
    const { files } = db.prepare('SELECT COUNT(DISTINCT file_key) AS files FROM p_daily_file WHERE activity_id = ?').get(activityId) as { files: number }
    const lines = files ? db.prepare('SELECT SUM(added) AS added, SUM(removed) AS removed FROM p_activity_day WHERE activity_id = ?')
      .get(activityId) as { added: number; removed: number } : null
    const observed = facts.flatMap(({ fact }) => fact.kind === 'usage_observation' ? [measureUsage(fact.payload.cumulative).total] : [])
    const summary = mergeUsage(models.flatMap(({ fact, counted }) => counted ? [fact.payload.usage] : []))
    const endedAt = row.endedAt ?? clock()
    const startedAt = Math.min(row.startedAt, record.accepted_at)
    const waiting = intervals.filter(interval => waitKinds.has(interval.intervalKind))
    const split = splitElapsed({ startedAt, endedAt }, [...models.flatMap(({ fact: { payload } }) => payload.startedAt === null ? [] :
      [{ startedAt: payload.startedAt, endedAt: payload.endedAt }]), ...intervals.filter(interval => interval.intervalKind === 'retry_backoff')],
    toolCalls.flatMap(call => call.startedAt === null ? [] : [{ startedAt: call.startedAt, endedAt: call.endedAt }]), waiting)
    const wait = (kind: string) => duration(waiting.filter(interval => interval.intervalKind === kind))
    const linkRow = record.link_seq == null ? undefined : db.prepare('SELECT payload, context FROM fact WHERE seq = ? AND kind = ?')
      .get(record.link_seq, 'activity_linked') as { payload: string; context: string | null } | undefined
    const link = linkRow ? JSON.parse(linkRow.payload) as UsageFact<'activity_linked'>['payload'] : undefined
    const context = linkRow?.context ? JSON.parse(linkRow.context) as UsageFact['context'] : undefined
    const runTarget = record.work_kind === 'automation' && record.app_key && record.run_id &&
      record.conversation_id === buildRunSenderKey(record.app_key, record.run_id)
      ? { kind: 'run' as const, appId: record.app_key as string, runId: record.run_id as string } : null
    const reportedCumulative = observed.reduce((max, value) => Math.max(max, value), 0)
    return {
      row, split: { ...split, wait: { queueMs: wait('queue'), askUserMs: wait('ask_user'), decisionMs: wait('decision_wait'), elicitationMs: wait('elicitation') } },
      tokens: { ...summary, total: row.tokens, estimated: row.estimated, coverage: row.coverage },
      attempts: describeAttempts(models),
      tools: toolCalls.map(call => ({ name: call.tool.name ?? call.tool.key, serverName: call.mcpServer?.name ?? call.mcpServer?.key ?? null,
        outcome: call.outcome, errorClass: call.errorClass ?? null, toolMs: call.startedAt === null ? null : call.endedAt - call.startedAt, requestedAt: call.requestedAt })),
      skills, files: lines ? { ...lines, files, coverage: 'partial' } : null,
      decisions: record.decision_count, reconciliation: reportedCumulative > row.tokens ? { reportedCumulative, detailSum: row.tokens } : null,
      link: record.app_deleted || record.team_deleted || record.workspace_deleted ? null : runTarget ? { conversationId: record.conversation_id, messageId: null, exists: false, target: runTarget }
        : link ? { conversationId: link.conversationId, messageId: link.messageId, exists: false,
          target: context?.workKind === 'space_chat' && context.workspace?.key ? { kind: 'space', spaceId: context.workspace.key } : undefined } : null,
      truncated,
    }
  }

  function messages({ conversationId, messageIds }: { conversationId: string; messageIds: string[] }): Record<string, MessageUsage | null> {
    usageId(conversationId)
    if (!Array.isArray(messageIds) || messageIds.length > USAGE_MESSAGE_BATCH) throw new Error('Too many message identifiers')
    const ids = Array.from(new Set(Array.from(messageIds, usageId)))
    const result: Record<string, MessageUsage | null> = Object.create(null)
    for (const id of ids) result[id] = null
    if (!ids.length) return result
    let remaining = 5_000
    const select = ledger.open().prepare(`SELECT m.tokens, m.estimated, m.coverage, m.outcome, m.request_id, m.attempt, f.payload, d.key AS model_name
      FROM p_message p JOIN p_model m ON m.segment_id = p.segment_id AND m.counted = 1
      JOIN fact f ON f.seq = m.seq LEFT JOIN dim d ON d.id = m.model_dim
      WHERE p.conversation_id = ? AND p.message_id = ? LIMIT ?`)
    for (const [index, id] of ids.entries()) {
      const limit = Math.floor(remaining / (ids.length - index))
      const entries = select.all(conversationId, id, limit + 1) as Row[]
      remaining -= Math.min(limit, entries.length)
      // The reply contract has no lower-bound marker; never present a partial sum as its total.
      if (!entries.length || entries.length > limit) continue
      let total = 0; let estimated = 0; let complete = 0; let partial = 0; let missing = 0; let retries = 0
      const models = new Map<string, number | null>()
      const attempts = new Set<string>()
      for (const row of entries) {
        total += row.tokens; estimated += row.estimated
        if (row.coverage === 'complete') complete++
        if (row.coverage === 'partial') partial++
        if (row.coverage === 'none' && row.outcome === 'succeeded') missing++
        const key = attemptKey(row.request_id, row.attempt)
        if (!attempts.has(key) && row.attempt > 1) retries++
        attempts.add(key)
        if (row.model_name) {
          const previous = models.get(row.model_name)
          models.set(row.model_name, row.coverage === 'none' ? previous ?? null : (previous ?? 0) + row.tokens)
        }
      }
      result[id] = { ...totals({ total, estimated, complete, partial, missing }), attempts: attempts.size, retries,
        byModel: [...models].map(([model, modelTotal]) => ({ model, total: modelTotal })),
        components: mergeUsage(entries.map(row => JSON.parse(row.payload).usage)) }
    }
    return result
  }

  function tools(input: UsageQuery & { view: UsageToolView; sort?: string; mcpServer?: string; cursor?: string }) {
    const { db, query, current } = queries.context(input)
    if (!['tools', 'mcp', 'skills'].includes(input.view)) throw new Error('Invalid usage tool view')
    const scope = usageScope(query, { alias: 'f' })
    const offset = cursorOffset(input.cursor)
    const skill = input.view === 'skills'
    const kind = skill ? 'skill_load' : 'tool_call'
    const filter = skill ? '' : `AND json_extract(payload, '$.excludedFromTotal') = 0 ${input.view === 'mcp' ? "AND json_extract(payload, '$.toolKind') = 'mcp'" : ''}`
    const server = input.mcpServer === undefined ? null : usageId(input.mcpServer)
    if (!query.models?.length) {
      const daily = usageScope(query)
      const binds = [dayKey(current.from), dayKey(current.to), ...daily.binds, ...(server ? [server] : [])]
      const from = `FROM p_daily_call WHERE day >= ? AND day < ?${daily.suffix}
        AND ${skill ? "category = 'skill'" : input.view === 'mcp' ? "category = 'mcp'" : "category IN ('builtin', 'mcp')"}
        ${server ? 'AND server = ?' : ''}`
      const measures = `key, category, server, MAX(name) AS name, MAX(scope) AS scope,
        SUM(calls) AS calls, SUM(succeeded) AS succeeded, SUM(failed) AS failed, SUM(rejected) AS rejected,
        SUM(cancelled) AS cancelled, SUM(unfinished) AS unfinished, SUM(commands) AS commands, SUM(agent_tools) AS agent_tools`
      const groups = 'GROUP BY key, category, server'
      const order = 'ORDER BY calls DESC, key, category, server LIMIT ? OFFSET ?'
      const sql = skill ? `SELECT ${measures} ${from} ${groups} ${order}` : `
        WITH histogram AS (SELECT ${measures}, bucket ${from} ${groups}, bucket)
        SELECT ${measures}, json_group_array(json_array(bucket, calls) ORDER BY bucket) FILTER (WHERE bucket >= 0) AS buckets
        FROM histogram ${groups} ${order}`
      const totals = db.prepare(sql).all(...binds, USAGE_PAGE_SIZE + 1, offset) as Row[]
      return page(totals.map((row): SkillRow | ToolRow => {
        if (skill) return { key: row.key, name: row.name ?? row.key, scope: row.scope ?? 'unknown', requests: row.calls,
          loaded: row.succeeded, failedOrDenied: row.failed, userCommand: row.commands, agentTool: row.agent_tools }
        const buckets = JSON.parse(row.buckets) as [number, number][]
        const midpoint = Math.ceil(buckets.reduce((sum, [, calls]) => sum + calls, 0) / 2)
        let accumulated = 0
        const median = buckets.find(([, calls]) => (accumulated += calls) >= midpoint)
        return { key: row.key, name: row.name ?? row.key, kind: row.category, serverName: row.server || null, calls: row.calls,
          succeeded: row.succeeded, failed: row.failed, rejected: row.rejected, cancelled: row.cancelled, unfinished: row.unfinished,
          medianMs: median ? Math.round(2 ** (median[0] + .5)) : null }
      }), offset)
    }
    const modelScope = activityModelScope(query, 'f.activity_id')
    const rows = db.prepare(`SELECT json_extract(payload, '$.${skill ? 'skill' : 'tool'}.key') AS key,
      MAX(json_extract(payload, '$.${skill ? 'skill' : 'tool'}.name')) AS name, json_extract(payload, '$.mcpServer.key') AS server,
      MAX(json_extract(payload, '$.scope')) AS scope, json_extract(payload, '$.toolKind') AS tool_kind, COUNT(*) AS count,
      SUM(json_extract(payload, '$.outcome') IN ('loaded','succeeded')) AS succeeded,
      SUM(json_extract(payload, '$.outcome') IN ('failed','denied','not_found')) AS failed,
      SUM(json_extract(payload, '$.outcome') = 'rejected') AS rejected, SUM(json_extract(payload, '$.outcome') = 'cancelled') AS cancelled,
      SUM(json_extract(payload, '$.outcome') = 'unknown') AS unfinished,
      SUM(json_extract(payload, '$.entryMode') = 'user_command') AS commands,
      SUM(json_extract(payload, '$.entryMode') = 'agent_tool') AS agent_tools
      FROM fact f WHERE f.kind = ? AND f.occurred_at >= ? AND f.occurred_at < ? AND f.day >= ? AND f.day < ?${scope.suffix} ${filter}
      ${server ? "AND json_extract(payload, '$.mcpServer.key') = ?" : ''}
      ${modelScope.suffix}
      GROUP BY key, tool_kind, server ORDER BY count DESC, key, tool_kind, server LIMIT ? OFFSET ?`).all(kind, current.from - 86_400_000, current.to + 86_400_000,
    dayKey(current.from), dayKey(current.to), ...scope.binds, ...(server ? [server] : []), ...modelScope.binds, USAGE_PAGE_SIZE + 1, offset) as Row[]
    return page(rows.map((row): ToolRow | SkillRow => skill ? {
      key: row.key, name: row.name ?? row.key, scope: row.scope, requests: row.count, loaded: row.succeeded,
      failedOrDenied: row.failed, userCommand: row.commands ?? 0, agentTool: row.agent_tools ?? 0,
    } : {
      key: row.key, name: row.name ?? row.key, kind: row.tool_kind, serverName: row.server, calls: row.count, succeeded: row.succeeded,
      failed: row.failed, rejected: row.rejected, cancelled: row.cancelled, unfinished: row.unfinished, medianMs: null,
    }), offset)
  }

  function drills(input: UsageQuery & { target: DrillTarget; cursor?: string }) {
    const { db, query, current } = queries.context(input)
    const offset = cursorOffset(input.cursor)
    const key = usageId(input.target?.key)
    const by = input.target.by
    const bounds = [dayKey(current.from), dayKey(current.to)] as const
    const pagination = [USAGE_PAGE_SIZE + 1, offset]
    if (by === 'app' || by === 'source') {
      const day = usageId(input.target.day)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid usage day')
      if (day < bounds[0] || day >= bounds[1]) return page<DrillRow>([], offset)
      const source = key === 'other' ? "a.work_kind NOT IN ('space_chat','human_chat','automation','team')" : 'a.work_kind = ?'
      const group = by === 'app' ? 'app.key = ?' : source
      const scope = usageScope(query, { alias: 'a' })
      const modelScope = activityModelScope(query, 'a.activity_id')
      const models = usageScope(query, { models: true, alias: 'm' })
      const rows = db.prepare(`SELECT ${activitySelect}, d.occurred_at, d.work_ms AS day_work_ms,
        (SELECT SUM(CASE WHEN m.coverage <> 'none' THEN m.tokens END) FROM p_model m WHERE m.activity_id = a.activity_id AND m.day = d.day AND m.counted = 1${models.suffix}) AS day_tokens
        FROM p_activity_day d JOIN p_activity a ON a.activity_id = d.activity_id ${activityNames}
        WHERE d.day = ? AND ${group}${scope.suffix}${modelScope.suffix} ORDER BY d.occurred_at DESC, a.activity_id LIMIT ? OFFSET ?`)
        .all(...models.binds, day, ...(by === 'source' && key === 'other' ? [] : [key]), ...scope.binds, ...modelScope.binds, ...pagination) as Row[]
      return page(rows.map((row): DrillRow => ({ activityId: row.activity_id, occurredAt: row.occurred_at,
        activityLabel: activityRow(row).label, label: row.app_name ?? row.team_name ?? row.workspace_name ?? row.work_kind, outcome: row.status, durationMs: row.day_work_ms, tokens: row.day_tokens })), offset)
    }
    if (!['model', 'tool', 'mcp', 'skill'].includes(by)) throw new Error('Invalid usage facts target')
    const modelScope = usageScope(query, { models: true, alias: 'p' })
    if (by === 'model') {
      const rows = db.prepare(`SELECT p.activity_id, p.ended_at, p.attempt_started_at, p.outcome,
          CASE WHEN p.coverage <> 'none' OR EXISTS (SELECT 1 FROM p_model m WHERE m.request_id = p.request_id
            AND m.attempt = p.attempt AND m.model_dim = p.model_dim AND m.counted = 1 AND m.coverage <> 'none')
          THEN p.attempt_tokens END AS attempt_tokens
        FROM p_model p WHERE p.model_dim = (SELECT id FROM dim WHERE kind = 'model' AND key = ?) AND p.counted = 1 AND p.attempt_tokens IS NOT NULL
          AND p.ended_at >= ? AND p.ended_at < ? AND p.day >= ? AND p.day < ?${modelScope.suffix}
        ORDER BY p.ended_at DESC, p.seq DESC LIMIT ? OFFSET ?`)
        .all(key, current.from - 86_400_000, current.to + 86_400_000, ...bounds, ...modelScope.binds, ...pagination) as Row[]
      return page(rows.map((row): DrillRow => ({ activityId: row.activity_id, occurredAt: row.ended_at,
        label: key, outcome: row.outcome, durationMs: row.attempt_started_at === null ? null : Math.max(0, row.ended_at - row.attempt_started_at),
        tokens: row.attempt_tokens })), offset)
    }
    const factScope = usageScope(query, { alias: 'f' })
    const activityScope = activityModelScope(query, 'f.activity_id')
    const toolPredicate = by === 'skill' ? '' : `AND json_extract(f.payload, '$.excludedFromTotal') = 0
      ${by === 'mcp' ? "AND json_extract(f.payload, '$.toolKind') = 'mcp'" : ''}`
    const records = db.prepare(`SELECT f.activity_id, f.occurred_at, f.payload, NULL AS tokens FROM fact f WHERE f.kind = ?
        AND f.occurred_at >= ? AND f.occurred_at < ? AND f.day >= ? AND f.day < ?${factScope.suffix}${activityScope.suffix}
        ${toolPredicate} AND json_extract(f.payload, ?) = ? ORDER BY f.occurred_at DESC, f.seq DESC LIMIT ? OFFSET ?`)
        .all(by === 'skill' ? 'skill_load' : 'tool_call', current.from - 86_400_000, current.to + 86_400_000, ...bounds,
          ...factScope.binds, ...activityScope.binds, by === 'skill' ? '$.skill.key' : '$.tool.key', key, ...pagination)
    return page((records as Row[]).map((row): DrillRow => { const data = JSON.parse(row.payload); return { activityId: row.activity_id,
      occurredAt: row.occurred_at, label: row.label ?? data.tool?.name ?? data.skill?.name ?? key, outcome: data.outcome,
      durationMs: data.startedAt == null ? null : Math.max(0, data.endedAt - data.startedAt), tokens: row.tokens } }), offset)
  }

  return { detail, messages, tools, drills }
}
