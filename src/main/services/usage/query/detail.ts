import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { USAGE_FORMAT_VERSION, USAGE_MESSAGE_BATCH, USAGE_PAGE_SIZE, type ActivityDetail, type DetailQuery, type DrillRow, type DrillTarget, type MessageUsage,
  type SkillRow, type ToolRow, type UsageQuery, type UsageToolView } from '../../../../shared/types/usage'
import { buildRunSenderKey } from '../../../../shared/apps/im-keys'
import type { UsageFact } from '../facts'
import { mergeUsage, mergeUsageInto, normalizeUsage, measureUsage, reportedInputTokens } from '../metrics'
import type { UsageDatabase } from '../ledger/database'
import { activityEvidence, activityTotals, elapsedBreakdown, snapshotPage, type EvidenceIndex } from './activity-evidence'
import { activityCursor, createActivitySnapshots, type ActivitySnapshot } from './activity-snapshot'
import { sourceBreakdown, sourceRequests } from './sources'
import { activityModelScope, activityNames, activityRow, activitySelect, activityTitleTargets, lineChanges, producingModelScope, selectedActivityNames, titledActivitySelect, totals, usageScope, type ActivityTitleTarget, type createUsageQueries } from './read'
import { dayKey, usageId } from './period'
import { detailKinds, modelFilter, workspaceFilter } from './scope'
import { listPage } from './list-page'
import { incompatible, readComponents, readNumber, readText, requireVersion } from './record-fields'
import { archivedActivity, delegateHistoryLoss, includingDelegates } from './run-summary'

type Row = Record<string, any>

type ModelFact = UsageFact<'model_attempt' | 'model_dispatch'>
const attemptKey = (requestId: string, attempt: number) => `${requestId}#${attempt}`

function modelLabels(payload: ModelFact['payload']) {
  return { model: readText(payload.responseModel?.key ?? payload.model?.key),
    account: payload.source?.name == null ? null : readText(payload.source.name) }
}

function describeAttempts({ models: records, groups: order, names }: ReturnType<typeof activityEvidence>): ActivityDetail['attempts'] {
  const groups = new Map<string, { sdk?: ModelFact; sdkCounted: boolean; dispatches: ModelFact[] }>()
  for (const { fact, counted } of records) {
    const key = attemptKey(fact.requestId!, fact.attempt!)
    let group = groups.get(key)
    if (!group) { group = { sdkCounted: false, dispatches: [] }; groups.set(key, group) }
    if (fact.kind === 'model_dispatch') group.dispatches.push(fact)
    else { group.sdk = fact; group.sdkCounted = Boolean(counted) }
  }
  return [...groups.values()].map(({ sdk, sdkCounted, dispatches }, index) => {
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
      return { ...measureUsage(payload.usage), dispatch: dispatch!, ...modelLabels(payload), outcome: readText(payload.outcome),
        reason: payload.dispatchReason == null ? null : readText(payload.dispatchReason) }
    })
    const { executionId, executionNumber, ordinal, tools, moreTools } = order[index]
    const components = mergeUsage(billed.map(row => row.payload.usage))
    const inputProfile = sdk?.payload.inputProfile
    const sourceNames = inputProfile && Object.fromEntries(inputProfile.sources.flatMap(([, ref]) => names.has(ref) ? [[ref, names.get(ref)!]] : []))
    const comparable = !inputProfile || !actual.usage.protocol || inputProfile.basis === actual.usage.protocol
    const reportedInput = comparable && billed.length === 1 && !inputProfile?.flags.includes('transformed')
      ? reportedInputTokens(billed[0].payload.usage) : undefined
    return { ...totals({ total, estimated, complete, partial, missing }), purpose: readText(result.payload.purpose ?? 'main'), attempt: result.attempt!,
      requestId: result.requestId!, executionId, executionNumber, requestNumber: ordinal, components, inputProfile, sourceNames, reportedInput, tools, moreTools,
      retryReason: result.payload.retryReason == null ? null : readText(result.payload.retryReason), dispatches: billed.length, dispatchDetails, accountSwitches,
      ...modelLabels(actual), startedAt: startedAt === null ? null : readNumber(startedAt),
      firstTokenMs: firstTokenAt != null && startedAt !== null ? Math.max(0, readNumber(firstTokenAt) - startedAt) : null,
      durationMs: startedAt === null ? null : Math.max(0, readNumber(result.payload.endedAt) - startedAt), outcome: readText(result.payload.outcome) }
  })
}

type IndexedSnapshot = { id: string; snapshot: ActivitySnapshot; index: EvidenceIndex }
const readers = new WeakMap<Database.Database, ReturnType<typeof createActivitySnapshots<IndexedSnapshot>>>()

function captureActivity(db: Database.Database, record: Row, through: number, clock: () => number) {
  const { label, ...row } = activityRow(record)
  const { activityId } = row
  const { summary, reportedCumulative, counts, unlinkedAttempts, largestRequest } = activityTotals(db, activityId, through)
  const archived = Boolean(record.archived || record.lost_own)
  if (archived && row.coverage === 'complete') row.coverage = 'partial'
  const family = includingDelegates(db, activityId, {
    total: row.tokens, estimated: row.estimated, complete: record.complete, partial: record.partial, missing: record.missing + Number(archived),
  }, !!record.lost_delegates)
  const { files } = db.prepare('SELECT COUNT(DISTINCT file_key) AS files FROM p_daily_file WHERE activity_id = ?').get(activityId) as { files: number }
  const lines = files ? db.prepare(`SELECT SUM(added) AS added, SUM(removed) AS removed, SUM(unknown_lines) AS unknown_lines
    FROM p_activity_day WHERE activity_id = ?`).get(activityId) as Row : null
  const end = row.endedAt ?? (row.status === 'unknown' ? null : clock())
  const split = archived || end == null ? null : {
    ...elapsedBreakdown(db, activityId, through, Math.min(row.startedAt, record.accepted_at), end, row.status === 'awaiting'),
    ...(row.status === 'running' && { sampledAt: end }),
  }
  const measures: ActivitySnapshot['measures'] = {
    split, counts, archived, unlinkedAttempts, largestRequest: archived ? undefined : largestRequest, includingDelegates: family,
    tokens: { ...(archived ? normalizeUsage() : summary), total: row.tokens, estimated: row.estimated, coverage: row.coverage },
    files: lines ? { ...lineChanges(lines), files, coverage: 'partial' } : null, decisions: record.decision_count,
    reconciliation: reportedCumulative > row.tokens ? { reportedCumulative, detailSum: row.tokens } : null,
  }
  return { row, trigger: label.trigger, linkSeq: record.link_seq, measures }
}

export function createUsageDetails(ledger: Pick<UsageDatabase, 'open'>, queries: ReturnType<typeof createUsageQueries>, clock = Date.now,
  continuation?: { snapshot?: ActivitySnapshot; retain: (snapshot: ActivitySnapshot) => void }) {
  function detail(input: DetailQuery): (ActivityDetail & { titleTargets: ActivityTitleTarget[] }) | null {
    const activityId = usageId(input.activityId)
    const request = input.requestId === undefined ? null : usageId(input.requestId)
    const execution = input.executionId === undefined ? null : usageId(input.executionId)
    const { attempt } = input
    if (attempt !== undefined && (!request || !Number.isSafeInteger(attempt) || attempt < 1)) throw new Error('Invalid usage attempt')
    const cursor = activityCursor(input.cursor)
    if (input.cursor !== undefined && !cursor) throw new Error('Invalid usage cursor')
    const db = ledger.open()
    let page = snapshotPage(db, cursor?.page)
    if (page.offset % USAGE_PAGE_SIZE !== 0) throw new Error('Invalid usage cursor')
    const archiveRevision = Number(db.prepare("SELECT value FROM meta WHERE key = 'archive_revision'").pluck().get() ?? 0)
    const record = db.prepare(`SELECT ${titledActivitySelect}, app.key AS app_key, ${archivedActivity} AS archived,
      ${delegateHistoryLoss} AS lost_delegates FROM p_activity a ${activityNames} WHERE a.activity_id = ?`).get(activityId) as Row | undefined
    if (!record) return null
    let cache = readers.get(db)
    if (!cache) { cache = createActivitySnapshots<IndexedSnapshot>(); readers.set(db, cache) }
    const entry = cursor && cache.lookup(cursor.id)
    let snapshot = entry?.snapshot ?? continuation?.snapshot
    if (snapshot && (snapshot.id !== cursor?.id || snapshot.activityId !== activityId || snapshot.execution !== execution ||
      snapshot.request !== request || snapshot.attempt !== attempt || snapshot.through !== page.through || snapshot.generation !== page.generation)) throw new Error('Invalid usage snapshot')
    if (cursor && (!snapshot || snapshot.archiveRevision !== archiveRevision)) {
      page = snapshotPage(db)
      snapshot = undefined
    }
    const index = snapshot && entry ? entry.index : {}
    snapshot ??= { ...captureActivity(db, record, page.through, clock), id: randomUUID().replaceAll('-', ''), activityId,
      request, attempt, execution, generation: page.generation, through: page.through, archiveRevision }
    const evidence = activityEvidence(db, snapshot, page.offset, index)
    if (evidence.more || page.previous) {
      cache.remember({ id: snapshot.id, snapshot, index })
      continuation?.retain(snapshot)
    }
    const label = activityRow(record).label
    const row = { ...snapshot.row, label: { ...label, trigger: snapshot.trigger } }
    const linkRow = snapshot.linkSeq == null ? undefined : db.prepare('SELECT v, payload, context FROM fact WHERE seq = ? AND kind = ?')
      .get(snapshot.linkSeq, 'activity_linked') as { v: number; payload: string; context: string | null } | undefined
    if (linkRow) requireVersion(linkRow.v)
    const link = linkRow ? JSON.parse(linkRow.payload) as UsageFact<'activity_linked'>['payload'] : undefined
    const context = linkRow?.context ? JSON.parse(linkRow.context) as UsageFact['context'] : undefined
    const runTarget = record.work_kind === 'automation' && record.app_key && record.run_id &&
      record.conversation_id === buildRunSenderKey(record.app_key, record.run_id)
      ? { kind: 'run' as const, appId: record.app_key as string, runId: record.run_id as string } : null
    return {
      row, titleTargets: activityTitleTargets([record]), ...snapshot.measures, executions: evidence.executions, pageNumber: 1 + page.offset / USAGE_PAGE_SIZE,
      nextCursor: evidence.more ? `${page.next}:${snapshot.id}` : null,
      previousCursor: page.previous ? `${page.previous}:${snapshot.id}` : null,
      attempts: describeAttempts(evidence), tools: evidence.tools, skills: evidence.skills,
      link: record.app_deleted || record.team_deleted || record.workspace_deleted ? null : runTarget ? { conversationId: record.conversation_id, messageId: null, exists: false, target: runTarget }
        : link ? { conversationId: readText(link.conversationId), messageId: readText(link.messageId), exists: false,
          target: context?.workKind === 'space_chat' && context.workspace?.key ? { kind: 'space', spaceId: readText(context.workspace.key) } : undefined } : null,
      truncated: Boolean(snapshot.measures.archived || evidence.more),
    }
  }

  function messages({ conversationId, messageIds }: { conversationId: string; messageIds: string[] }): Record<string, MessageUsage | null> {
    usageId(conversationId)
    if (!Array.isArray(messageIds) || messageIds.length > USAGE_MESSAGE_BATCH) throw new Error('Too many message identifiers')
    const ids = Array.from(new Set(Array.from(messageIds, usageId)))
    const result: Record<string, MessageUsage | null> = Object.create(null)
    for (const id of ids) result[id] = null
    if (!ids.length) return result
    const select = ledger.open().prepare(`SELECT m.tokens, m.estimated, m.coverage, m.outcome, m.request_id, m.attempt,
        f.v, f.payload -> '$.usage' AS usage, d.key AS model_name
      FROM p_message p JOIN p_model m ON m.segment_id = p.segment_id AND m.counted = 1
      JOIN fact f ON f.seq = m.seq LEFT JOIN dim d ON d.id = m.model_dim
      WHERE p.conversation_id = ? AND p.message_id = ? ORDER BY m.request_id, m.attempt, m.dispatch`)
    const expired = ledger.open().prepare(`SELECT 1 FROM p_message p JOIN archive_segment s USING(segment_id)
      WHERE p.conversation_id = ? AND p.message_id = ? LIMIT 1`)
    for (const id of ids) {
      if (expired.get(conversationId, id)) continue
      const entries = select.iterate(conversationId, id) as Iterable<Row>
      const components = normalizeUsage()
      let total = 0; let estimated = 0; let complete = 0; let partial = 0; let missing = 0; let retries = 0
      const models = new Map<string, number | null>()
      let attempts = 0
      let previousAttempt: string | undefined
      for (const row of entries) {
        requireVersion(row.v)
        mergeUsageInto(components, readComponents(JSON.parse(row.usage)))
        total += row.tokens; estimated += row.estimated
        if (row.coverage === 'complete') complete++
        if (row.coverage === 'partial') partial++
        if (row.coverage === 'none' && row.outcome === 'succeeded') missing++
        const key = attemptKey(row.request_id, row.attempt)
        if (key !== previousAttempt) {
          attempts++
          if (row.attempt > 1) retries++
          previousAttempt = key
        }
        if (row.model_name) {
          const previous = models.get(row.model_name)
          models.set(row.model_name, row.coverage === 'none' ? previous ?? null : (previous ?? 0) + row.tokens)
        }
      }
      if (attempts) result[id] = { ...totals({ total, estimated, complete, partial, missing }), attempts, retries,
        byModel: [...models].map(([model, modelTotal]) => ({ model, total: modelTotal })), components }
    }
    return result
  }

  function tools(input: UsageQuery & { view: UsageToolView; sort?: string; mcpServer?: string; cursor?: string }) {
    const { db, query, current } = queries.context(input)
    if (!['tools', 'mcp', 'skills'].includes(input.view)) throw new Error('Invalid usage tool view')
    const scope = usageScope(query, { alias: 'f' })
    const skill = input.view === 'skills'
    const kind = skill ? 'skill_load' : 'tool_call'
    const filter = skill ? '' : `AND json_extract(payload, '$.excludedFromTotal') = 0 ${input.view === 'mcp' ? "AND json_extract(payload, '$.toolKind') = 'mcp'" : ''}`
    const server = input.mcpServer === undefined ? null : usageId(input.mcpServer)
    const page = listPage(db, query, current, ['tools', input.view, server], input.cursor)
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
      const totals = db.prepare(sql)
      return page((limit, offset) => (totals.all(...binds, limit, offset) as Row[]).map((row): SkillRow | ToolRow => {
        if (skill) return { key: row.key, name: row.name ?? row.key, scope: row.scope ?? 'unknown', requests: row.calls,
          loaded: row.succeeded, failedOrDenied: row.failed, userCommand: row.commands, agentTool: row.agent_tools }
        const buckets = JSON.parse(row.buckets) as [number, number][]
        const midpoint = Math.ceil(buckets.reduce((sum, [, calls]) => sum + calls, 0) / 2)
        let accumulated = 0
        const median = buckets.find(([, calls]) => (accumulated += calls) >= midpoint)
        return { key: row.key, name: row.name ?? row.key, kind: row.category, serverName: row.server || null, calls: row.calls,
          succeeded: row.succeeded, failed: row.failed, rejected: row.rejected, cancelled: row.cancelled, unfinished: row.unfinished,
          medianMs: median ? Math.round(2 ** (median[0] + .5)) : null }
      }))
    }
    const modelScope = producingModelScope(query, 'f')
    const history = usageScope(query, { models: true })
    const category = skill ? "category = 'skill'" : input.view === 'mcp' ? "category = 'mcp'" : "category IN ('builtin','mcp')"
    // json_extract alone turns nested objects into strings indistinguishable from labels.
    const field = (path: string) => `CASE WHEN json_type(payload, '$.${path}') = 'text' THEN json_extract(payload, '$.${path}') END`
    const dimension = skill ? 'skill' : 'tool'
    const rows = db.prepare(`WITH calls AS (SELECT CASE WHEN f.v = ${USAGE_FORMAT_VERSION} THEN ${field(`${dimension}.key`)} END AS key,
      MAX(${field(`${dimension}.name`)}) AS name, ${field('mcpServer.key')} AS server,
      MAX(${field('scope')}) AS scope, ${field('toolKind')} AS tool_kind, COUNT(*) AS count,
      SUM(json_extract(payload, '$.outcome') IN ('loaded','succeeded')) AS succeeded,
      SUM(json_extract(payload, '$.outcome') IN ('failed','denied','not_found')) AS failed,
      SUM(json_extract(payload, '$.outcome') = 'rejected') AS rejected, SUM(json_extract(payload, '$.outcome') = 'cancelled') AS cancelled,
      SUM(json_extract(payload, '$.outcome') = 'unknown') AS unfinished,
      SUM(json_extract(payload, '$.entryMode') = 'user_command') AS commands,
      SUM(json_extract(payload, '$.entryMode') = 'agent_tool') AS agent_tools
      FROM fact f WHERE f.kind = ? AND f.kind IN ${detailKinds} AND f.occurred_at >= ? AND f.occurred_at < ? AND f.day >= ? AND f.day < ?${scope.suffix} ${filter}
      ${server ? "AND json_extract(payload, '$.mcpServer.key') = ?" : ''}
      ${modelScope.suffix}
      GROUP BY key, tool_kind, server
      UNION ALL SELECT key, name, NULLIF(server, ''), scope, CASE WHEN category <> 'skill' THEN category END,
        calls, succeeded, failed, rejected, cancelled, unfinished, commands, agent_tools FROM archive_call
        WHERE day >= ? AND day < ? AND ${category}${history.suffix} ${server ? 'AND server = ?' : ''})
      SELECT key, MAX(name) AS name, server, MAX(scope) AS scope, tool_kind, SUM(count) AS count, SUM(succeeded) AS succeeded,
        SUM(failed) AS failed, SUM(rejected) AS rejected, SUM(cancelled) AS cancelled, SUM(unfinished) AS unfinished,
        SUM(commands) AS commands, SUM(agent_tools) AS agent_tools FROM calls
      GROUP BY key, tool_kind, server ORDER BY count DESC, key, tool_kind, server LIMIT ? OFFSET ?`)
    return page((limit, offset) => {
      const calls = rows.all(kind, current.from - 86_400_000, current.to + 86_400_000,
        dayKey(current.from), dayKey(current.to), ...scope.binds, ...(server ? [server] : []), ...modelScope.binds,
        dayKey(current.from), dayKey(current.to), ...history.binds, ...(server ? [server] : []), limit, offset) as Row[]
      if (calls.some(row => row.key == null)) incompatible('tool or skill')
      return calls.map((row): ToolRow | SkillRow => skill ? {
        key: row.key, name: row.name ?? row.key, scope: row.scope, requests: row.count, loaded: row.succeeded,
        failedOrDenied: row.failed, userCommand: row.commands ?? 0, agentTool: row.agent_tools ?? 0,
      } : {
        key: row.key, name: row.name ?? row.key, kind: row.tool_kind, serverName: row.server, calls: row.count, succeeded: row.succeeded,
        failed: row.failed, rejected: row.rejected, cancelled: row.cancelled, unfinished: row.unfinished, medianMs: null,
      })
    })
  }

  function drills(input: UsageQuery & { target: DrillTarget; cursor?: string }) {
    const context = queries.context(input)
    const { db, query, current } = context
    const labelRows = (rows: DrillRow[]) => {
      const ids = [...new Set(rows.flatMap(row => row.activityId ? [row.activityId] : []))]
      const names = selectedActivityNames(query)
      const activities = ids.length ? db.prepare(`SELECT ${titledActivitySelect} FROM p_activity a ${names.sql}
        WHERE a.activity_id IN (SELECT value FROM json_each(?))`).all(...names.binds, JSON.stringify(ids)) as Row[] : []
      const labels = new Map(activities.map(row => [row.activity_id, row]))
      return rows.map(record => {
        const activity = labels.get(record.activityId)
        if (activity) record.activityLabel = activityRow(activity).label
        return { record, targets: activity ? activityTitleTargets([activity]) : [] }
      })
    }
    if (input.target?.by === 'input') {
      const result = sourceRequests(db, query, current, input.target, input.cursor)
      return { ...result, titleTargets: labelRows(result.rows).flatMap(item => item.targets) }
    }
    const key = usageId(input.target?.key)
    const by = input.target.by
    const filter = 'day' in input.target ? usageId(input.target.day) : by === 'mcp' ? usageId(input.target.server) : null
    const page = listPage(db, query, current, ['drills', by, key, filter], input.cursor)
    const result = page((limit, offset) => labelRows(drillRecords(input, context, key, [limit, offset])))
    return { ...result, rows: result.rows.map(item => item.record), titleTargets: result.rows.flatMap(item => item.targets) }
  }

  function drillRecords(input: UsageQuery & { target: DrillTarget }, { db, query, current }: ReturnType<typeof queries.context>, key: string, pagination: number[]): DrillRow[] {
    const by = input.target.by
    const bounds = [dayKey(current.from), dayKey(current.to)] as const
    if (by === 'app' || by === 'source') {
      const day = usageId(input.target.day)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid usage day')
      if (day < bounds[0] || day >= bounds[1]) return []
      const source = key === 'other' ? "a.work_kind NOT IN ('space_chat','human_chat','automation','team')" : 'a.work_kind = ?'
      const group = by === 'app' ? 'app.key = ?' : source
      const scope = usageScope(query, { alias: 'a', workspaceAlias: 'd' })
      const modelScope = activityModelScope(query, 'a.activity_id')
      const models = modelFilter(query, 'm')
      const spaces = workspaceFilter(query, 'm')
      // Collapse workspace rows before joining models so each contributes its work time only once.
      const rows = db.prepare(`WITH work AS (
        SELECT d.activity_id, MAX(d.occurred_at) AS occurred_at, SUM(d.work_ms) AS day_work_ms
        FROM p_activity_day d JOIN p_activity a ON a.activity_id = d.activity_id LEFT JOIN dim app ON app.id = a.app_dim
        WHERE d.day = ? AND ${group}${scope.suffix}${modelScope.suffix} GROUP BY d.activity_id
      ) SELECT ${activitySelect}, w.occurred_at, w.day_work_ms, SUM(m.total) AS day_tokens, SUM(m.estimated) AS day_estimated
        FROM work w JOIN p_activity a ON a.activity_id = w.activity_id ${activityNames}
        LEFT JOIN p_activity_tokens m ON m.activity_id = w.activity_id AND m.day = ? AND m.complete + m.partial > 0${spaces.suffix}${models.suffix}
        GROUP BY w.activity_id ORDER BY day_tokens DESC, w.occurred_at DESC, a.activity_id LIMIT ? OFFSET ?`)
        .all(day, ...(by === 'source' && key === 'other' ? [] : [key]), ...scope.binds, ...modelScope.binds, day, ...spaces.binds, ...models.binds, ...pagination) as Row[]
      return rows.map((row): DrillRow => ({ activityId: row.activity_id, occurredAt: row.occurred_at,
        activityLabel: activityRow(row).label, label: row.app_name ?? row.team_name ?? row.workspace_name ?? row.work_kind, outcome: row.status,
        durationMs: row.day_work_ms, tokens: row.day_tokens, estimated: row.day_estimated ?? 0 }))
    }
    if (!['model', 'tool', 'mcp', 'skill'].includes(by)) throw new Error('Invalid usage facts target')
    if (by === 'model') {
      if (query.models?.length && !query.models.includes(key)) return []
      const scope = usageScope(query, { alias: 'p' })
      // Only the ordered outer scan needs the model/time index. Restrict every other lookup
      // to a single attempt, whose representative may fall outside the selected dates.
      const rows = db.prepare(`WITH selected AS NOT MATERIALIZED (
          SELECT p.* FROM p_model p WHERE p.counted = 1 AND p.day >= ? AND p.day < ?${scope.suffix}
        ), representatives AS MATERIALIZED (
          SELECT p.* FROM selected p WHERE p.model_dim = (SELECT id FROM dim WHERE kind = 'model' AND key = ?)
            AND p.ended_at >= ? AND p.ended_at < ? AND (p.attempt_tokens IS NOT NULL OR NOT EXISTS (
              SELECT 1 FROM selected later WHERE later.request_id = p.request_id AND later.attempt = p.attempt
                AND later.model_dim = p.model_dim AND later.dispatch > p.dispatch))
          ORDER BY p.ended_at DESC, p.seq DESC LIMIT ? OFFSET ?
        ) SELECT r.activity_id, r.request_id, r.attempt, r.ended_at, MIN(s.started_at) AS attempt_started_at, r.outcome,
          SUM(s.tokens) FILTER (WHERE s.coverage <> 'none') AS attempt_tokens,
          SUM(s.estimated) FILTER (WHERE s.coverage <> 'none') AS attempt_estimated
          FROM representatives r CROSS JOIN selected s ON s.request_id = r.request_id AND s.attempt = r.attempt
            AND s.dispatch <= r.dispatch AND s.model_dim = r.model_dim
          GROUP BY r.seq ORDER BY r.ended_at DESC, r.seq DESC`)
        .all(...bounds, ...scope.binds, key, current.from - 86_400_000, current.to + 86_400_000, ...pagination) as Row[]
      return rows.map((row): DrillRow => ({ activityId: row.activity_id, occurredAt: row.ended_at,
        requestId: row.request_id, attempt: row.attempt, label: key, outcome: row.outcome, durationMs: row.attempt_started_at === null ? null : Math.max(0, row.ended_at - row.attempt_started_at),
        tokens: row.attempt_tokens, estimated: row.attempt_estimated ?? 0 }))
    }
    const factScope = usageScope(query, { alias: 'f' })
    const activityScope = producingModelScope(query, 'f')
    const server = by === 'mcp' ? usageId(input.target.server) : undefined
    const toolPredicate = by === 'skill' ? '' : `AND json_extract(f.payload, '$.excludedFromTotal') = 0
      AND json_extract(f.payload, '$.toolKind') = '${by === 'mcp' ? 'mcp' : 'builtin'}'
      ${server ? "AND json_extract(f.payload, '$.mcpServer.key') = ?" : ''}`
    const records = db.prepare(`SELECT f.activity_id, f.occurred_at, f.v, f.payload, NULL AS tokens,
        CASE WHEN EXISTS (SELECT 1 FROM p_model m WHERE m.activity_id = f.activity_id AND m.request_id = f.request_id AND m.attempt = f.attempt)
          THEN f.request_id END AS request_id, f.attempt FROM fact f WHERE f.kind = ? AND f.kind IN ${detailKinds}
        AND f.occurred_at >= ? AND f.occurred_at < ? AND f.day >= ? AND f.day < ?${factScope.suffix}${activityScope.suffix}
        ${toolPredicate} AND json_extract(f.payload, ?) = ? ORDER BY f.occurred_at DESC, f.seq DESC LIMIT ? OFFSET ?`)
        .all(by === 'skill' ? 'skill_load' : 'tool_call', current.from - 86_400_000, current.to + 86_400_000, ...bounds,
          ...factScope.binds, ...activityScope.binds, ...(server ? [server] : []), by === 'skill' ? '$.skill.key' : '$.tool.key', key, ...pagination)
    return (records as Row[]).map((row): DrillRow => {
      requireVersion(row.v)
      const data = JSON.parse(row.payload)
      const label = by === 'skill' ? data.skill?.name : data.tool?.name
      return { activityId: row.activity_id, ...(row.request_id && { requestId: row.request_id, attempt: row.attempt }),
        occurredAt: row.occurred_at, label: readText(label ?? key), outcome: readText(data.outcome),
        durationMs: data.startedAt == null ? null : Math.max(0, readNumber(data.endedAt) - readNumber(data.startedAt)), tokens: row.tokens }
    })
  }

  function sources(input: UsageQuery & { cursor?: string }) {
    const { db, query, current } = queries.context(input)
    return sourceBreakdown(db, query, current, input.cursor)
  }

  return { detail, messages, tools, drills, sources }
}
