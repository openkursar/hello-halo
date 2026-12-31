import { totalRunTokens, type ActivityEntry, type RunTokenUsage } from '../../../shared/apps/app-types'

export function hasRunUsage(entry: ActivityEntry): boolean {
  const { source, missingConnections, upgrade, teamContext } = entry.content
  if (!entry.runId || missingConnections || upgrade || teamContext || entry.type === 'run_skipped') return false
  if (source && source.kind !== 'unknown') return source.kind === 'automation'
  return !!entry.content.tokenUsage || (entry.type === 'run_complete' || entry.type === 'run_error') && !!entry.sessionKey
}

// Older result frames filled missing fields with zero. A zero-only summary is not a measured zero.
export function entryTokenSummary(usage?: RunTokenUsage): RunTokenUsage | undefined {
  if (!usage) return undefined
  const parts = [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheCreationTokens]
  if (!parts.every(value => Number.isSafeInteger(value) && value >= 0)) return undefined
  const total = totalRunTokens(usage)
  return total > 0 && Number.isSafeInteger(total) ? usage : undefined
}

type Translate = (key: string, options?: Record<string, unknown>) => string

export function formatTokenCount(tokens: number): string {
  if (tokens < 1000) return tokens.toString()
  if (tokens < 10_000) return `${(tokens / 1000).toFixed(1)}K`
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}K`
  return `${(tokens / 1_000_000).toFixed(1)}M`
}

export function runTokenTotal(usage: RunTokenUsage): string {
  return formatTokenCount(totalRunTokens(usage))
}

export function runTokenBreakdown(usage: RunTokenUsage, t: Translate): string {
  return [
    t('Input: {{tokens}}', { tokens: formatTokenCount(usage.inputTokens) }),
    t('Output: {{tokens}}', { tokens: formatTokenCount(usage.outputTokens) }),
    t('Cache read: {{tokens}}', { tokens: formatTokenCount(usage.cacheReadTokens) }),
    t('Cache write: {{tokens}}', { tokens: formatTokenCount(usage.cacheCreationTokens) }),
  ].join('\n')
}
