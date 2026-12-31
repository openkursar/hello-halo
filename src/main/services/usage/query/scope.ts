import type { TokenCoverage, UsageQuery, UsageTotal } from '../../../../shared/types/usage'

// SQLite only considers fact_kind_time when the query repeats its exact partial-index predicate.
export const detailKinds = "('model_attempt','model_dispatch','tool_call','skill_load')"

type Measures = { total?: number; estimated?: number; complete?: number; partial?: number; missing?: number }

export function coverage(row: Measures): TokenCoverage {
  return row.partial || (row.complete && row.missing) ? 'partial' : row.complete ? 'complete' : 'none'
}

export function totals(row: Measures): UsageTotal {
  return { total: row.total ?? 0, estimated: row.estimated ?? 0, coverage: coverage(row) }
}

export function usageScope(query: UsageQuery, { models = false, alias = '', workspaceAlias = '' } = {}) {
  const prefix = alias ? `${alias}.` : ''
  const clauses: string[] = []
  const binds: string[] = []
  switch (query.source) {
    case 'chat': clauses.push(`${prefix}work_kind IN ('space_chat', 'human_chat')`); break
    case 'other': clauses.push(`${prefix}work_kind NOT IN ('space_chat','human_chat','automation','team')`); break
    case 'space_chat': case 'human_chat': case 'team': case 'automation':
      clauses.push(`${prefix}work_kind = ?`); binds.push(query.source); break
  }
  for (const [kind, ids] of [['app', query.appIds], ['team', query.teamIds], ['workspace', query.workspaceIds], ['model', models ? query.models : undefined]] as const) {
    if (!ids?.length) continue
    if (kind === 'app') clauses.push(`${prefix}app_dim <> 0`)
    const column = kind === 'workspace' && workspaceAlias ? `${workspaceAlias}.workspace_dim` : `${prefix}${kind}_dim`
    clauses.push(`${column} IN (SELECT id FROM dim WHERE kind = '${kind}' AND key IN (${ids.map(() => '?').join(',')}))`)
    binds.push(...ids)
  }
  return { suffix: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', binds }
}

export function workspaceFilter(query: UsageQuery, alias = '') {
  const { period, offset, timezone, workspaceIds } = query
  return usageScope({ period, offset, timezone, workspaceIds }, { alias })
}

export function modelFilter(query: UsageQuery, alias = '') {
  const { period, offset, timezone, models } = query
  return usageScope({ period, offset, timezone, models }, { models: true, alias })
}
