import type { UsageComponent, UsageComponents, UsagePeriod, UsageRange, UsageTotal } from '../../shared/types/usage'
import type { TokenUsage } from '../types'
import i18n, { getCurrentLanguage } from '../i18n'

const t = i18n.t.bind(i18n)

export const UNKNOWN_USAGE = '—'

function reportedValue(component: UsageComponent): number | null {
  return component.quality === 'reported' || component.quality === 'estimated' ? component.value : null
}

export function usageComponentRows(components?: UsageComponents, legacy?: TokenUsage) {
  const value = (key: 'input' | 'output' | 'cacheRead' | 'cacheCreation', fallback?: number) =>
    components ? reportedValue(components[key]) : fallback
  const input = value('input', legacy?.inputTokens)
  const cacheRead = value('cacheRead', legacy?.cacheReadTokens)
  // Only the calls with a known split had their reads subtracted from input.
  const inclusive = components?.inputInclusive
  const unsplit = inclusive && cacheRead == null
  const displayedInput = inclusive && input != null ? input + (cacheRead ?? 0) : input
  const separate = components && !inclusive && !components.unsplittable
  const inputLabel = unsplit ? t('Input (incl. cache)') : separate ? t('Uncached input') : t('Input')
  const cacheLabel = inclusive ? t('Of which cache read (partially known)')
    : components?.cacheReadPartial ? t('Cache read (partially known)') : t('Cache read')
  return [
    { label: inputLabel, value: displayedInput },
    ...(unsplit ? [] : [{ label: cacheLabel, value: cacheRead }]),
    { label: t('Cache write'), value: value('cacheCreation', legacy?.cacheCreationTokens) },
    { label: t('Output'), value: value('output', legacy?.outputTokens), reasoning: components && reportedValue(components.reasoning) },
  ]
}

export function formatModelCalls(attempts: number, retries: number): string {
  const n = formatInteger(attempts)
  if (retries === 1) return t('{{n}} model calls (1 retry)', { n })
  if (retries > 1) return t('{{n}} model calls ({{k}} retries)', { n, k: formatInteger(retries) })
  return attempts === 1 ? t('1 model call') : t('{{n}} model calls', { n })
}

export function formatTokens(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return UNKNOWN_USAGE
  const count = Math.abs(value)
  if (count < 1_000) return String(Math.round(value))
  if (count < 10_000) return `${(value / 1_000).toFixed(1)}K`
  if (count < 999_500) return `${Math.round(value / 1_000)}K`
  if (count < 1_000_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  return `${(value / 1_000_000_000).toFixed(1)}B`
}

export function formatInteger(value: number): string {
  return value.toLocaleString(getCurrentLanguage(), { maximumFractionDigits: 0 })
}

export function tokenShareFormatter(total: number) {
  const percent = new Intl.NumberFormat(getCurrentLanguage(), { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 })
  return (value: number) => {
    if (!total) return UNKNOWN_USAGE
    const share = value / total
    if (share > 0 && share < 0.001) return `<${percent.format(0.001)}`
    if (share < 1 && share > 0.999) return `>${percent.format(0.999)}`
    return percent.format(share)
  }
}

export function formatWorkTime(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return UNKNOWN_USAGE
  if (ms === 0) return t('0s')
  if (ms < 9_950) {
    const seconds = (ms / 1_000).toLocaleString(getCurrentLanguage(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })
    return t('{{seconds}}s', { seconds })
  }
  const seconds = Math.round(ms / 1_000)
  if (seconds < 60) return t('{{seconds}}s', { seconds: formatInteger(seconds) })
  if (seconds < 3_600) return t('{{minutes}}m {{seconds}}s', { minutes: formatInteger(Math.floor(seconds / 60)), seconds: formatInteger(seconds % 60) })
  return t('{{hours}}h {{minutes}}m', { hours: formatInteger(Math.floor(seconds / 3_600)), minutes: formatInteger(Math.floor(seconds / 60) % 60) })
}

export function formatUsageDate(at: number, withYear = false, timeZone?: string): string {
  const year = withYear || new Date(at).getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined
  return new Intl.DateTimeFormat(getCurrentLanguage(), { month: 'short', day: 'numeric', year, timeZone }).format(at)
}

export function formatUsageTime(at: number, precise = false): string {
  const date = new Date(at)
  const now = new Date()
  const time = new Intl.DateTimeFormat(getCurrentLanguage(), { hour: '2-digit', minute: '2-digit', second: precise ? '2-digit' : undefined }).format(date)
  if (date.toDateString() === now.toDateString()) return t('Today {{time}}', { time })
  return t('{{date}}, {{time}}', { date: formatUsageDate(at), time })
}

export function formatUsageDay(day: string, period?: UsagePeriod): string {
  const timestamp = Date.parse(`${day.length === 7 ? `${day}-01` : day.slice(0, 10)}T00:00:00Z`)
  if (!Number.isFinite(timestamp)) return UNKNOWN_USAGE
  if (period === 'year') return new Intl.DateTimeFormat(getCurrentLanguage(), { month: 'short', timeZone: 'UTC' }).format(timestamp)
  return formatUsageDate(timestamp, false, 'UTC')
}

export function formatUsagePeriod(range: UsageRange, period: UsagePeriod): string {
  // Period bounds encode local calendar dates at UTC midnight, not event instants.
  if (period === 'week') return `${formatUsageDate(range.from, false, 'UTC')} – ${formatUsageDate(range.to - 1, false, 'UTC')}`
  return new Intl.DateTimeFormat(getCurrentLanguage(), { year: 'numeric', month: period === 'month' ? 'long' : undefined, timeZone: 'UTC' }).format(range.from)
}

export function formatUsageRatio(value: number, total: number, format = formatInteger): string {
  if (!total) return UNKNOWN_USAGE
  const percentage = new Intl.NumberFormat(getCurrentLanguage(), { style: 'percent', maximumFractionDigits: 0 }).format(value / total)
  return t('{{value}}/{{total}} ({{percentage}})', { value: format(value), total: format(total), percentage })
}

export function formatTokenChange(current: UsageTotal, previous: number | null, period: UsagePeriod, offset: number): string {
  if (previous == null || current.coverage === 'none') return ''
  if (previous === 0 && current.total > 0) return t('Previous period was 0')
  const change = previous === 0 ? 0 : (current.total - previous) / previous
  if (Math.round(change * 100) === 0) return t('Same as last period')
  const pct = new Intl.NumberFormat(getCurrentLanguage(), { style: 'percent', signDisplay: 'exceptZero', maximumFractionDigits: 0 }).format(change)
  if (period === 'week') return offset === 0 ? t('vs. same point last week {{pct}}', { pct }) : t('vs. last week {{pct}}', { pct })
  if (period === 'month') return offset === 0 ? t('vs. same point last month {{pct}}', { pct }) : t('vs. last month {{pct}}', { pct })
  return offset === 0 ? t('vs. same point last year {{pct}}', { pct }) : t('vs. last year {{pct}}', { pct })
}
