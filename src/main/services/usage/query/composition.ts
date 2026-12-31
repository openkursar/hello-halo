import type Database from 'better-sqlite3'
import type { UsageComponents, UsageQuery, UsageRange } from '../../../../shared/types/usage'
import { componentColumns, compositionColumns } from '../ledger/token-totals'
import { normalizeUsage } from '../metrics'
import { dayKey } from './period'
import { totals, usageScope } from './scope'

const columns = ['total', 'estimated', 'complete', 'partial', 'missing', ...compositionColumns]
  .map(name => `SUM(${name}) AS ${name}`).join(', ')

export function usageComposition(db: Database.Database, query: UsageQuery, range: UsageRange): UsageComponents | undefined {
  const scope = usageScope(query, { models: true })
  const row = db.prepare(`SELECT ${columns} FROM p_daily_tokens WHERE day >= ? AND day < ?${scope.suffix}`)
    .get(dayKey(range.from), dayKey(range.to), ...scope.binds) as Record<string, number>
  if (!row.observations || (row.unavailable && !row.cache_known)) return undefined

  const result = normalizeUsage()
  result.measured = totals(row)
  result.inputIncludesCacheRead = result.inputIncludesCacheCreation = undefined
  result.inputInclusive = Boolean(row.inclusive)
  if (row.cache_known > 0 && row.cache_known < row.observations) result.cacheReadPartial = true
  if (row.unsplittable || row.unavailable) result.unsplittable = true
  for (const [key, name, value] of componentColumns) {
    // Older archives contribute totals but no split. Only cache reads carry their own coverage label.
    if (row.unavailable && key !== 'cacheRead') continue
    if (row[`${name}_known`]) {
      result[key] = { value: row[value], quality: row[`${name}_estimated`] ? 'estimated' : 'reported' }
    } else if (row[`${name}_filled`]) result[key] = { value: 0, quality: 'zero_filled' }
  }
  return result
}
