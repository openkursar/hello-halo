import type Database from 'better-sqlite3'
import type { UsageQuery } from '../../../../shared/types/usage'
import { dayKey, periodsFor, usageQuery } from './period'
import { activityModelScope, usageScope } from './read'

const MAX_ROWS = 200_000
const columns = ['recordType', 'localTime', 'source', 'digitalHuman', 'team', 'workspace', 'model', 'status', 'totalTokens',
  'estimatedTokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'durationSec', 'retryReason', 'toolOrSkill', 'result', 'activityRef']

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
  yield `\ufeff# Halo AI usage · ${from} – ${to} · exported ${exportedAt} · timezone ${query.timezone} · recording since ${startMeta == null ? '—' : dayKey(Number(startMeta))} · estimated tokens included and marked\r\n${columns.join(',')}\r\n`
  const names = `LEFT JOIN dim app ON app.id = f.app_dim LEFT JOIN dim team ON team.id = f.team_dim LEFT JOIN dim workspace ON workspace.id = f.workspace_dim`
  const labels = `CASE WHEN NOT app.deleted THEN app.display_name END AS app_name,
    CASE WHEN NOT team.deleted THEN team.display_name END AS team_name,
    CASE WHEN NOT workspace.deleted THEN workspace.display_name END AS workspace_name`
  const scope = usageScope(query, { alias: 'f' })
  const modelScope = usageScope({ ...query, source: undefined, appIds: undefined, teamIds: undefined, workspaceIds: undefined }, { models: true, alias: 'm' })
  const activityScope = activityModelScope(query, 'f.activity_id')
  const detailModel = query.models?.length ? `AND ((m.seq IS NOT NULL${modelScope.suffix}) OR (m.seq IS NULL${activityScope.suffix}))` : ''
  const idMap = new Map<string, string>()
  const refs = (id: string | null) => {
    if (!id) return ''
    let ref = idMap.get(id)
    if (!ref) { ref = `A${idMap.size + 1}`; idMap.set(id, ref) }
    return ref
  }
  const start = dayKey(current.from)
  const end = dayKey(current.to)
  const activity = db.prepare(`WITH scoped_days AS (
      SELECT activity_id, SUM(work_ms) AS work_ms FROM p_activity_day WHERE day >= ? AND day < ? GROUP BY activity_id
    ) SELECT f.activity_id, f.work_kind, COALESCE(s.tz_offset_min, f.tz_offset_min) AS tz_offset_min,
      a.first_started_at, a.accepted_at, a.status, days.work_ms, ${labels}
    FROM scoped_days days JOIN p_activity a ON a.activity_id = days.activity_id
    JOIN fact f ON f.seq = (SELECT seq FROM fact WHERE activity_id = a.activity_id AND kind IN ('activity_started','activity_resumed') ORDER BY seq LIMIT 1)
    LEFT JOIN fact s ON s.seq = (SELECT seq FROM fact WHERE activity_id = a.activity_id AND kind = 'segment_started' ORDER BY seq LIMIT 1)
    ${names} WHERE 1 = 1${scope.suffix}${activityScope.suffix}
    ORDER BY COALESCE(a.first_started_at, a.accepted_at), f.seq LIMIT ?`)
  let count = 0
  const checked = (row: string) => {
    if (++count > MAX_ROWS) throw new Error('USAGE_EXPORT_TOO_LARGE')
    return `${row}\r\n`
  }
  for (const row of activity.iterate(start, end, ...scope.binds, ...activityScope.binds, MAX_ROWS + 1) as Iterable<Record<string, any>>) {
    yield checked(line('activity', instant(row.first_started_at ?? row.accepted_at, row.tz_offset_min), row.work_kind, row.app_name, row.team_name,
      row.workspace_name, null, row.status, null, null, null, null, null, null, row.work_ms / 1000, null, null, null, refs(row.activity_id)))
  }
  const detail = db.prepare(`WITH scoped_fact AS (
      SELECT raw.seq, raw.kind, COALESCE(p.ended_at, raw.occurred_at) AS occurred_at, raw.tz_offset_min, raw.payload,
        COALESCE(p.activity_id, raw.activity_id) AS activity_id, COALESCE(p.work_kind, raw.work_kind) AS work_kind,
        COALESCE(p.app_dim, raw.app_dim) AS app_dim, COALESCE(p.team_dim, raw.team_dim) AS team_dim,
        COALESCE(p.workspace_dim, raw.workspace_dim) AS workspace_dim
      FROM fact raw LEFT JOIN p_model p ON p.seq = raw.seq
      WHERE raw.kind IN ('model_attempt','model_dispatch','tool_call','skill_load') AND raw.occurred_at >= ? AND raw.occurred_at < ?
        AND COALESCE(p.day, raw.day) >= ? AND COALESCE(p.day, raw.day) < ?
        AND (p.counted = 1 OR raw.kind = 'skill_load' OR (raw.kind = 'tool_call' AND json_extract(raw.payload, '$.excludedFromTotal') = 0))
    ) SELECT f.*, m.tokens, m.estimated, d.key AS model, ${labels}, json_extract(sdk.payload, '$.retryReason') AS sdk_retry_reason
    FROM scoped_fact f LEFT JOIN p_model m ON m.seq = f.seq LEFT JOIN dim d ON d.id = m.model_dim ${names}
    LEFT JOIN p_model attempt ON m.dispatch > 0 AND attempt.request_id = m.request_id AND attempt.attempt = m.attempt AND attempt.dispatch = 0
    LEFT JOIN fact sdk ON sdk.seq = attempt.seq
    WHERE 1 = 1 ${scope.suffix} ${detailModel} ORDER BY f.occurred_at, f.seq LIMIT ?`)
  for (const row of detail.iterate(current.from - 86_400_000, current.to + 86_400_000, start, end, ...scope.binds,
    ...modelScope.binds, ...activityScope.binds, MAX_ROWS - count + 1) as Iterable<Record<string, any>>) {
    const data = JSON.parse(row.payload)
    const model = row.kind === 'model_attempt' || row.kind === 'model_dispatch'
    const value = (part: string) => data.usage?.[part]?.quality === 'zero_filled' ? null : data.usage?.[part]?.value
    const known = model && ['input', 'output', 'cacheRead', 'cacheCreation'].some(part => value(part) != null)
    const tool = row.kind === 'tool_call'
    yield checked(line(model ? 'model_call' : row.kind, instant(model ? data.startedAt : row.occurred_at, row.tz_offset_min), row.work_kind,
      row.app_name, row.team_name, row.workspace_name, row.model, null, known ? row.tokens : null, known ? row.estimated : null,
      value('input'), value('output'), value('cacheRead'), value('cacheCreation'), data.startedAt == null ? null : Math.max(0, data.endedAt - data.startedAt) / 1000,
      row.sdk_retry_reason ?? data.retryReason, data.tool?.key ?? data.skill?.name ?? data.skill?.key,
      tool && data.outcome === 'unknown' ? 'unfinished' : data.outcome, refs(row.activity_id)))
  }
}
