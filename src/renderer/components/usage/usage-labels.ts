import type { ActivityRow, SourceChip, SourceGroup, UsageBreakdown, UsageQuery, UsageTrigger } from '../../../shared/types/usage'
import { formatInteger } from '../../lib/usage-format'

type Translate = (key: string, values?: { n: string }) => string

export function relativePeriodLabel({ period, offset }: UsageQuery, t: Translate): string {
  if (!offset) return period === 'week' ? t('This week') : period === 'month' ? t('This month') : t('This year')
  if (offset === -1) return period === 'week' ? t('Last week') : period === 'month' ? t('Last month') : t('Last year')
  const n = formatInteger(-offset)
  return period === 'week' ? t('{{n}} weeks ago', { n }) : period === 'month' ? t('{{n}} months ago', { n }) : t('{{n}} years ago', { n })
}

export function sourceLabel(source: SourceGroup, t: Translate): string {
  switch (source) {
    case 'space_chat': return t('Space chat')
    case 'human_chat': return t('Digital human chat')
    case 'automation': return t('Independent runs')
    case 'team': return t('Teams')
    default: return t('Other')
  }
}

export function sourceChipFor(key: string): SourceChip {
  switch (key) {
    case 'space_chat': case 'human_chat': return 'chat'
    case 'automation': case 'team': case 'other': return key
    default: return 'all'
  }
}

export function statusLabel(status: string, t: Translate): string {
  switch (status) {
    case 'succeeded': return t('Succeeded')
    case 'failed': return t('Failed')
    case 'cancelled': return t('Cancelled')
    case 'running': return t('Running')
    case 'awaiting': return t('Awaiting decision')
    case 'skipped': case 'never_ran': return t('Skipped')
    case 'rejected': return t('Rejected')
    case 'loaded': return t('Loaded')
    case 'denied': return t('Denied')
    case 'not_found': return t('Not found')
    case 'timeout': return t('Timed out')
    case 'unknown': return t('Ended unexpectedly')
    default: return t('Unfinished')
  }
}

export function triggerLabel(trigger: UsageTrigger, t: Translate): string {
  switch (trigger) {
    case 'schedule': return t('Scheduled run')
    case 'file': return t('File trigger')
    case 'manual': return t('Manual run')
    case 'im_message': return t('IM message')
    case 'reminder': return t('Reminder')
    case 'periodic_check': return t('Periodic check')
    case 'team_dispatch': return t('Team task')
    case 'event': return t('Event trigger')
    case 'webhook': case 'http': return t('Remote trigger')
    case 'escalation_followup': case 'continue_followup': return t('Follow-up')
    case 'system': return t('System task')
    default: return t('Chat')
  }
}

export function activityLabel(label: ActivityRow['label'], t: Translate): string {
  if (label.kind === 'space_chat') return [sourceLabel(label.kind, t), label.workspaceDeleted ? t('Deleted workspace') : label.workspaceName].filter(Boolean).join(' · ')
  if (label.kind === 'other') return label.trigger === 'system' ? t('Background work') : t('Other')
  const team = label.teamDeleted ? t('Deleted team') : label.teamName
  const app = label.appDeleted ? t('Deleted digital human') : label.appName
  return [team ?? app ?? sourceLabel(label.kind, t), triggerLabel(label.trigger, t)].join(' · ')
}

export function skillScopeLabel(scope: string, t: Translate): string {
  switch (scope) {
    case 'global': return t('Global')
    case 'space': return t('Workspace')
    case 'builtin': return t('Built-in')
    case 'plugin': return t('Plugin')
    default: return t('Unknown scope')
  }
}

export function dimensionLabel(by: UsageBreakdown, key: string, name: string, deleted: boolean, t: Translate): string {
  if (by === 'source') return sourceLabel(key as SourceGroup, t)
  switch (by) {
    case 'app': return deleted ? t('Deleted digital human') : name || t('Unknown digital human')
    case 'team': return deleted ? t('Deleted team') : name && name !== key ? name : t('Unknown team')
    case 'workspace': return deleted ? t('Deleted workspace') : name || t('Unknown workspace')
    default: return name || t('Unknown model')
  }
}

export function toolLabel(name: string, server: string | null, t: Translate): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  if (server || mcp) return (mcp?.[2] ?? name).replace(/[_-]+/g, ' ')
  switch (name) {
    case 'Read': return t('Read files')
    case 'Write': return t('Write files')
    case 'Edit': return t('Edit files')
    case 'Grep': return t('Search contents')
    case 'Glob': return t('Find files')
    case 'Bash': return t('Run commands')
    case 'WebSearch': return t('Web search')
    case 'WebFetch': return t('Fetch web page')
  }
  const normalized = name.replace(/[_-]+/g, ' ').trim()
  return normalized ? normalized[0].toUpperCase() + normalized.slice(1) : t('Tool')
}

export function retryLabel(reason: string | null, t: Translate): string | null {
  switch (reason) {
    case null: return null
    case 'overloaded': return t('Retried: service overloaded')
    case 'rate_limit': return t('Retried: rate limited')
    case 'transport_error': return t('Retried: connection error')
    case 'server_error': return t('Retried: server error')
    case 'stream_incomplete': case 'non_streaming_fallback': return t('Retried: output interrupted')
    case 'model_fallback': return t('Retried: switched model')
    case 'context_overflow': case 'reasoning_strip': return t('Retried: context too long')
    case 'empty_response': case 'unreadable_tool_call': case 'tool_call_format': return t('Retried: invalid reply')
    default: return t('Retried')
  }
}
