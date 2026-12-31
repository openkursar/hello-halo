import { USAGE_FILTER_LIMIT, type UsageQuery, type UsageRange } from '../../../../shared/types/usage'

const DAY = 86_400_000
const periods = new Set(['week', 'month', 'year'])
const sources = new Set(['all', 'chat', 'space_chat', 'human_chat', 'automation', 'team', 'other'])

export function usageId(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('Invalid usage identifier')
  return value
}

export function usageIds(ids: string[]) {
  if (!Array.isArray(ids) || ids.length > USAGE_FILTER_LIMIT) throw new Error('Too many usage filters')
  return Array.from(new Set(Array.from(ids, usageId)))
}

export function usageQuery(value: UsageQuery): UsageQuery {
  if (!value || !periods.has(value.period) || !Number.isInteger(value.offset) || value.offset > 0 || value.offset < -520 ||
      typeof value.timezone !== 'string' || value.timezone.length > 80 || (value.source !== undefined && !sources.has(value.source))) {
    throw new Error('Invalid usage filters')
  }
  new Intl.DateTimeFormat('en-US', { timeZone: value.timezone })
  const result: UsageQuery = { period: value.period, offset: value.offset, timezone: value.timezone, source: value.source }
  for (const key of ['workspaceIds', 'appIds', 'teamIds', 'models'] as const) {
    const ids = value[key]
    if (ids === undefined) continue
    result[key] = usageIds(ids)
  }
  return result
}

function calendarTime(at: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at)
  const get = (type: string) => Number(parts.find(part => part.type === type)?.value)
  return Date.UTC(get('year'), get('month') - 1, get('day'))
}

export function dayKey(at: number): string { return new Date(at).toISOString().slice(0, 10) }

export function periodsFor(query: UsageQuery, now: number, recordingStart: number | null): { current: UsageRange; previous: UsageRange | null } {
  const today = calendarTime(now, query.timezone)
  const local = new Date(today)
  function boundary(offset: number) {
    if (query.period === 'week') return today + (7 * offset - ((local.getUTCDay() + 6) % 7)) * DAY
    if (query.period === 'month') return Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + offset, 1)
    return Date.UTC(local.getUTCFullYear() + offset, 0, 1)
  }
  const from = boundary(query.offset)
  const to = boundary(query.offset + 1)
  const preceding = boundary(query.offset - 1)
  const previousEnd = query.offset === 0 ? Math.min(from, preceding + (today - from + DAY)) : from
  return { current: { from, to }, previous: recordingStart !== null && preceding >= calendarTime(recordingStart, query.timezone)
    ? { from: preceding, to: previousEnd } : null }
}
