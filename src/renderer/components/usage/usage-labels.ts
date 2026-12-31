import type { ActivityRow, SourceChip, SourceGroup, UsageBreakdown, UsageQuery, UsageTotal, UsageTrigger } from '../../../shared/types/usage'
import { formatInteger, formatTokens } from '../../lib/usage-format'

type Translate = (key: string, values?: { n: string }) => string

export function usageQualityLabel({ coverage, estimated }: Pick<UsageTotal, 'coverage' | 'estimated'>, t: Translate): string {
  if (coverage === 'none') return t('No usage recorded')
  return [estimated > 0 && t('Including {{n}} estimated', { n: formatTokens(estimated) }),
    coverage === 'partial' && t('Incomplete usage record')].filter(Boolean).join(' · ')
}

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
    case 'space_chat': case 'human_chat': case 'automation': case 'team': case 'other': return key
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
    case 'unknown': return t('Status unknown')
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
    case 'conversation_send': return t('Message from another conversation')
    case 'event': return t('Event trigger')
    case 'webhook': case 'http': return t('Remote trigger')
    case 'escalation_followup': case 'continue_followup': return t('Follow-up')
    case 'system': return t('System task')
    default: return t('Chat')
  }
}

export function activitySummaryLabels(kind: SourceGroup, ownOnly: boolean, t: Translate) {
  switch (kind) {
    case 'automation':
      return { tokens: ownOnly ? t('Own tokens this run') : t('Total tokens this run'), duration: t('Run duration') }
    case 'space_chat': case 'human_chat': case 'team':
      return { tokens: ownOnly ? t('Own tokens this turn') : t('Total tokens this turn'), duration: t('Turn duration') }
    default:
      return { tokens: ownOnly ? t('Own tokens') : t('Total tokens'), duration: t('Total duration') }
  }
}

function workLabel(label: ActivityRow['label'], t: Translate) {
  switch (label.feature) {
    case 'knowledge_ask': return t('Knowledge Q&A')
    case 'code_review': return t('Code review')
    case 'team_setup': return t('Team setup')
    case 'mcp_test': return t('MCP connection test')
    case 'api_test': return t('API connection test')
  }
  if (label.workKind === 'consolidation') return t('Organize memory')
  if (label.workKind === 'connection_test') return t('Connection test')
}

export function activityMember(label: ActivityRow['label'], t: Translate) {
  if (label.appDeleted) return t('Deleted digital human')
  const team = !label.teamDeleted && label.teamName
  const app = label.appName
  return team && app?.startsWith(`${team} `) ? app.slice(team.length + 1) : app
}

export function taskHeading(label: ActivityRow['label'], t: Translate) {
  if (label.teamDeleted) return { title: t('Deleted team'), context: undefined }
  const title = !label.appDeleted && !label.workspaceDeleted && label.title
  return { title: title || (label.taskRef ? t('Task {{n}}', { n: label.taskRef }) : t('Team task')), context: label.teamName }
}

export function activityHeading(label: ActivityRow['label'], t: Translate, memberFirst = false) {
  const title = !label.appDeleted && !label.teamDeleted && !label.workspaceDeleted && (label.chatDeleted ? t('deleted conversation') : label.title)
  const team = label.teamDeleted ? t('Deleted team') : label.teamName
  const app = label.appDeleted ? t('Deleted digital human') : label.appName
  const workspace = label.workspaceDeleted ? t('Deleted workspace') : label.workspaceName
  const member = activityMember(label, t)
  const owner = team && member && member !== team ? memberFirst ? `${member} · ${team}` : `${team} · ${member}` : app || team
  const work = workLabel(label, t)
  if (label.kind === 'space_chat') {
    const source = [work || sourceLabel(label.kind, t), workspace].filter(Boolean).join(' · ')
    return { title: title || source, context: title ? source : undefined }
  }
  if (label.kind === 'other' || work) {
    const action = work || (label.trigger === 'system' ? t('Background work') : t('Other'))
    return { title: title || action, context: [owner || workspace, title && action].filter(Boolean).join(' · ') }
  }
  if (title) return { title, context: owner || sourceLabel(label.kind, t) }
  const task = !label.teamDeleted && label.taskRef ? t('Task {{n}}', { n: label.taskRef }) : triggerLabel(label.trigger, t)
  return { title: member || team || sourceLabel(label.kind, t), context: team && member && member !== team ? `${team} · ${task}` : task }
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

export function inputCategoryLabel(category: string, t: Translate): string {
  switch (category) {
    case 'system': return t('System and role')
    case 'mcp_guide': return t('MCP instructions')
    case 'tool_definition': return t('Tool definitions')
    case 'mcp_definition': return t('MCP definitions')
    case 'skill_catalog': return t('Skill catalog')
    case 'skill_body': return t('Skill content')
    case 'skill_reminder': return t('Skill reminders')
    case 'memory': return t('Memory and project rules')
    case 'knowledge': return t('Knowledge')
    case 'attachment': return t('Attachments')
    case 'user': return t('User messages')
    case 'collaboration': return t('Team and conversation messages')
    case 'automation': return t('Automated tasks')
    case 'environment': return t('App environment')
    case 'history': return t('Conversation history')
    case 'protocol': return t('Protocol overhead')
    case 'mcp_directory': return t('MCP directory')
    case 'reminder': return t('System notices')
    case 'assistant': return t('Previous replies')
    case 'tool_input': return t('Previous tool calls')
    case 'thinking': return t('Previous reasoning')
    case 'summary': return t('Context summary')
    case 'tool_result': return t('Tool results')
    case 'mcp_result': return t('MCP results')
    case 'other': return t('Other overhead')
    case 'host': return t('App context')
    case 'unknown': return t('Source unavailable')
    default: return t('Unknown source')
  }
}

export function inputSourceLabel(name: string | undefined, t: Translate): string {
  switch (name) {
    case 'host:1': return t('Product and environment')
    case 'host:2': return t('Role and task')
    case 'host:3': return t('Memory')
    case 'host:4': return t('Knowledge')
    case 'host:5': return t('Canvas')
    case 'host:6': return t('Attachments and references')
    case 'host:7': return t('User input')
    case 'host:8': return t('Collaboration')
    case 'host:9': return t('Host context')
    case 'host:10': return t('Handoff history')
    case 'host:11': return t('Tool instructions')
    case 'host:12': return t('Team reports and status')
    case 'host:13': return t('Periodic checks')
    case 'host:14': return t('Task instructions')
    case 'host:15': return t('Environment and settings')
    case 'host:16': return t('Reminders')
    case 'host:17': return t('Channel context')
    case 'host:18': return t('Relayed messages')
    case 'host:19': return t('Decision context')
    default: return name || t('Unidentified source')
  }
}

export function inputBasisLabel(basis: string, t: Translate): string {
  switch (basis) {
    case 'anthropic': return t('Anthropic request')
    case 'openai': return t('OpenAI request')
    case 'custom': return t('Custom provider input')
    default: return t('Unknown request format')
  }
}

export function inputFlagLabel(flag: string, t: Translate): string | undefined {
  switch (flag) {
    case 'retry': return t('Retry')
    case 'media': return t('Media not estimated')
    case 'overflow': return t('Some sources grouped')
    case 'invalid_segments': return t('Invalid source information')
    case 'unclassified': return t('Some sources unidentified')
    case 'transformed': return t('Protocol conversion')
    case 'history': return t('Source details are missing for part of the history.')
  }
}

export function retryLabel(reason: string | null, t: Translate): string | null {
  switch (reason) {
    case null: case 'initial': case 'internal': return null
    case 'failover': return t('Switched route')
    case 'schema_inline_resend': return t('Resent with inline schema')
    case 'forced_stream_resend': return t('Resent as a stream')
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
