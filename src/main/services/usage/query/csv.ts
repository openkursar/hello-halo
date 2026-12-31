import type Database from 'better-sqlite3'
import type { UsageQuery } from '../../../../shared/types/usage'
import { detailKinds, workspaceFilter } from './scope'
import { dayKey, periodsFor, usageQuery } from './period'
import { activityModelScope, producingModelScope, usageScope } from './read'

const MAX_ROWS = 200_000
const columns = ['recordType', 'localTime', 'source', 'digitalHuman', 'team', 'workspace', 'model', 'status', 'totalTokens',
  'estimatedTokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'durationSec', 'retryReason', 'toolOrSkill', 'result',
  'utcTime', 'offsetMinutes', 'requestRef', 'attempt', 'dispatch', 'basis', 'estimatorVersion', 'coverage', 'category', 'sourceRef',
  'producedEstimate', 'inputEstimate', 'repeatedEstimate', 'firstEstimate', 'unknownEstimate', 'activityRef']

type Cell = string | number | null | undefined
export function csvCell(value: Cell): string {
  if (value == null) return ''
  let cell = String(value)
  if (typeof value === 'string' && /^(?:\s*[=+\-@]|[\t\r\n])/.test(cell)) cell = `'${cell}`
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell
}
const line = (...cells: Cell[]) => cells.map(csvCell).join(',')
const instant = (at: number | null, offset: number) => at == null ? '' : new Date(at + offset * 60_000).toISOString().slice(0, 19).replace('T', ' ')

export function planUsageCsv(input: UsageQuery, now = Date.now()) {
  const query = usageQuery(input)
  const { current } = periodsFor(query, now, null)
  const from = dayKey(current.from)
  const to = dayKey(current.to - 86_400_000)
  return { query, current, from, to, fileName: `halo-ai-usage-${from.replaceAll('-', '')}-${to.replaceAll('-', '')}.csv` }
}

export function* usageCsvLines(db: Database.Database, { query, current, from, to }: ReturnType<typeof planUsageCsv>) {
  const startMeta = db.prepare("SELECT value FROM meta WHERE key = 'recording_started_at'").pluck().get() as string | undefined
  const fmt = new Intl.DateTimeFormat('sv-SE', { timeZone: query.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'longOffset' })
  const exportedAt = fmt.format(Date.now()).replace('GMT', 'UTC')
  const retained = Number(db.prepare("SELECT value FROM meta WHERE key = 'detail_since'").pluck().get())
  const warning = retained && current.from < retained ? ` · partial export: records before ${dayKey(retained)} may be incomplete` : ''
  yield `\ufeff# Halo AI usage · ${from} – ${to} · exported ${exportedAt} · timezone ${query.timezone} · recording since ${startMeta == null ? '—' : dayKey(Number(startMeta))} · estimated tokens included and marked${warning}\r\n${columns.join(',')}\r\n`
  const names = `LEFT JOIN dim app ON app.id = f.app_dim LEFT JOIN dim team ON team.id = f.team_dim LEFT JOIN dim workspace ON workspace.id = f.workspace_dim`
  const labels = `CASE WHEN NOT app.deleted AND app.exportable THEN app.display_name END AS app_name,
    CASE WHEN NOT team.deleted THEN CASE WHEN team.exportable THEN team.display_name ELSE 'Team' END END AS team_name,
    CASE WHEN NOT workspace.deleted THEN workspace.display_name END AS workspace_name`
  const scope = usageScope(query, { alias: 'f' })
  const modelScope = usageScope({ ...query, source: undefined, appIds: undefined, teamIds: undefined, workspaceIds: undefined }, { models: true, alias: 'm' })
  const activityScope = activityModelScope(query, 'f.activity_id')
  const producer = producingModelScope(query, 'f')
  const detailModel = query.models?.length ? `AND ((m.seq IS NOT NULL${modelScope.suffix}) OR (m.seq IS NULL${producer.suffix}))` : ''
  function reference(prefix: string) {
    const ids = new Map<string, string>()
    return (id?: string | null) => {
      if (!id) return ''
      if (!ids.has(id)) ids.set(id, `${prefix}${ids.size + 1}`)
      return ids.get(id)!
    }
  }
  const requestRef = reference('R')
  const sourceRef = reference('S')
  const serverRef = reference('M')
  const toolRef = reference('T')
  function toolLabel(server: string | undefined, key: string) {
    if (!key.startsWith('mcp__')) return server ? `${serverRef(server)} · ${key}` : key
    const prefix = server && `mcp__${server}__`
    // A shortened or normalized qualifier can still contain part of a private server name.
    const name = prefix && key.startsWith(prefix) ? key.slice(prefix.length) : ''
    const label = name && !name.startsWith('mcp__') ? name : toolRef(JSON.stringify([server, key]))
    return server ? `${serverRef(server)} · ${label}` : label
  }
  const refs = reference('A')
  const start = dayKey(current.from)
  const end = dayKey(current.to)
  const live = `seq > CASE WHEN a.activity_id=(SELECT value FROM meta WHERE key='eviction_activity')
    THEN CAST((SELECT value FROM meta WHERE key='eviction_seq') AS INTEGER) ELSE 0 END`
  const spaces = workspaceFilter(query)
  const firstStart = spaces.suffix ? 's.occurred_at' : 'a.first_started_at'
  const accepted = spaces.suffix ? "json_extract(f.payload, '$.acceptedAt')" : 'a.accepted_at'
  const activity = db.prepare(`WITH scoped_days AS (
      SELECT activity_id, SUM(work_ms) AS work_ms FROM p_activity_day WHERE day >= ? AND day < ?${spaces.suffix} GROUP BY activity_id
    ) SELECT f.activity_id, f.work_kind, COALESCE(s.tz_offset_min, f.tz_offset_min) AS tz_offset_min,
      ${firstStart} AS first_started_at, ${accepted} AS accepted_at, a.status, days.work_ms, ${labels}
    FROM scoped_days days JOIN p_activity a ON a.activity_id = days.activity_id
    JOIN fact f ON f.seq = (SELECT seq FROM fact WHERE activity_id = a.activity_id AND ${live}
      AND kind IN ('activity_started','activity_resumed')${spaces.suffix} ORDER BY seq LIMIT 1)
    LEFT JOIN fact s ON s.seq = (SELECT seq FROM fact WHERE activity_id = a.activity_id AND ${live}
      AND kind = 'segment_started'${spaces.suffix} ORDER BY seq LIMIT 1)
    ${names} WHERE 1 = 1${scope.suffix}${activityScope.suffix}
    ORDER BY COALESCE(${firstStart}, ${accepted}), f.seq LIMIT ?`)
  let count = 0
  const checked = (row: string) => {
    if (++count > MAX_ROWS) throw new Error('USAGE_EXPORT_TOO_LARGE')
    return `${row}\r\n`
  }
  for (const row of activity.iterate(start, end, ...spaces.binds, ...spaces.binds, ...spaces.binds, ...scope.binds, ...activityScope.binds, MAX_ROWS + 1) as Iterable<Record<string, any>>) {
    yield checked(line('activity', instant(row.first_started_at ?? row.accepted_at, row.tz_offset_min), row.work_kind, row.app_name, row.team_name,
      row.workspace_name, null, row.status, null, null, null, null, null, null, row.work_ms / 1000, null, null, null,
      new Date(row.first_started_at ?? row.accepted_at).toISOString(), row.tz_offset_min, ...Array(13).fill(null), refs(row.activity_id)))
  }
  const detail = db.prepare(`WITH scoped_fact AS (
      SELECT raw.seq, raw.kind, raw.request_id, raw.attempt, raw.dispatch, raw.context, COALESCE(p.ended_at, raw.occurred_at) AS occurred_at, raw.tz_offset_min, raw.payload,
        COALESCE(p.activity_id, raw.activity_id) AS activity_id, COALESCE(p.work_kind, raw.work_kind) AS work_kind,
        COALESCE(p.app_dim, raw.app_dim) AS app_dim, COALESCE(p.team_dim, raw.team_dim) AS team_dim,
        COALESCE(p.workspace_dim, raw.workspace_dim) AS workspace_dim
      FROM fact raw LEFT JOIN p_model p ON p.seq = raw.seq
      WHERE raw.kind IN ${detailKinds} AND raw.occurred_at >= ? AND raw.occurred_at < ?
        AND COALESCE(p.day, raw.day) >= ? AND COALESCE(p.day, raw.day) < ?
        AND (p.counted = 1 OR raw.kind = 'skill_load' OR (raw.kind = 'tool_call' AND json_extract(raw.payload, '$.excludedFromTotal') = 0))
    ) SELECT f.*, m.tokens, m.estimated, m.coverage, d.key AS model, ${labels}, json_extract(sdk.payload, '$.retryReason') AS sdk_retry_reason
    FROM scoped_fact f LEFT JOIN p_model m ON m.seq = f.seq LEFT JOIN dim d ON d.id = m.model_dim ${names}
    LEFT JOIN p_model attempt ON m.dispatch > 0 AND attempt.request_id = m.request_id AND attempt.attempt = m.attempt AND attempt.dispatch = 0
    LEFT JOIN fact sdk ON sdk.seq = attempt.seq
    WHERE 1 = 1 ${scope.suffix} ${detailModel} ORDER BY f.occurred_at, f.seq LIMIT ?`)
  for (const row of detail.iterate(current.from - 86_400_000, current.to + 86_400_000, start, end, ...scope.binds,
    ...modelScope.binds, ...producer.binds, MAX_ROWS - count + 1) as Iterable<Record<string, any>>) {
    const data = JSON.parse(row.payload)
    const model = row.kind === 'model_attempt' || row.kind === 'model_dispatch'
    const value = (part: string) => data.usage?.[part]?.quality === 'zero_filled' ? null : data.usage?.[part]?.value
    const known = model && row.coverage !== 'none'
    const tool = row.kind === 'tool_call'
    const server = data.mcpServer?.key
    const toolName = data.tool?.key as string | undefined
    const label = toolName ? toolLabel(server, toolName) : data.skill?.name ?? data.skill?.key
    yield checked(line(model ? 'model_call' : row.kind, instant(row.occurred_at, row.tz_offset_min), row.work_kind,
      row.app_name, row.team_name, row.workspace_name, row.model, null, known ? row.tokens : null, known ? row.estimated : null,
      value('input'), value('output'), value('cacheRead'), value('cacheCreation'), data.startedAt == null ? null : Math.max(0, data.endedAt - data.startedAt) / 1000,
      row.sdk_retry_reason ?? data.retryReason, label,
      tool && data.outcome === 'unknown' ? 'unfinished' : data.outcome, new Date(row.occurred_at).toISOString(), row.tz_offset_min,
      requestRef(row.request_id), row.attempt, row.dispatch, null, null, row.coverage, null, sourceRef(data.sourceRef),
      data.resultTokens, null, null, null, null, refs(row.activity_id)))
  }
  const profiles = db.prepare(`SELECT f.*, d.key AS model, ${labels} FROM p_input_profile p JOIN fact f USING(seq)
    JOIN p_model m USING(seq) LEFT JOIN dim d ON d.id = m.model_dim ${names}
    WHERE f.day >= ? AND f.day < ?${scope.suffix}${modelScope.suffix} ORDER BY f.seq LIMIT ?`)
  for (const row of profiles.iterate(start, end, ...scope.binds, ...modelScope.binds, MAX_ROWS - count + 1) as Iterable<Record<string, any>>) {
    const profile = JSON.parse(row.payload).inputProfile
    const common = [instant(row.occurred_at, row.tz_offset_min), row.work_kind, row.app_name, row.team_name, row.workspace_name,
      row.model, ...Array(11).fill(null), new Date(row.occurred_at).toISOString(), row.tz_offset_min, requestRef(row.request_id),
      row.attempt, row.dispatch, profile.basis, profile.estimatorVersion, profile.coverage]
    for (const [category, tokens] of profile.categories) {
      yield checked(line('input_category', ...common, category, null, null, tokens, null, null, null, refs(row.activity_id)))
    }
    for (const [category, ref, tokens, repeated, first, unknown] of profile.sources) {
      yield checked(line('input_source', ...common, category, sourceRef(ref), null, tokens, repeated, first, unknown, refs(row.activity_id)))
    }
  }
}
