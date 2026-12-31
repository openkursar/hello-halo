import type { ActivityDetail, DrillRow } from '../../../shared/types/usage'
import { useTranslation } from '../../i18n'
import { formatInteger, formatUsageTime, formatWorkTime } from '../../lib/usage-format'
import { skillScopeLabel, statusLabel, toolLabel } from './usage-labels'
import { ActivityStatus } from './UsageActivitySummary'

export type ActionFocus = Pick<DrillRow, 'label' | 'outcome' | 'occurredAt' | 'durationMs' | 'requestId' | 'attempt'> & {
  by: 'tool' | 'mcp' | 'skill'; title: string; server?: string
}

function actionMatches(tool: ActivityDetail['tools'][number], action: ActionFocus) {
  return action.by !== 'skill' && action.requestId != null && tool.requestId === action.requestId &&
    tool.attempt === action.attempt && tool.name === action.label && tool.serverName === (action.server ?? null) &&
    tool.outcome === action.outcome && tool.toolMs === action.durationMs
}

export function SelectedAction({ action, detail }: { action: ActionFocus; detail: ActivityDetail }) {
  const { t } = useTranslation()
  // The drill row has no tool call ID. Never pick a result from several indistinguishable calls.
  const matches = detail.tools.filter(tool => actionMatches(tool, action))
  const tool = matches.length === 1 && !detail.previousCursor && !detail.nextCursor ? matches[0] : undefined
  return <section aria-label={action.by === 'skill' ? t('Selected skill load') : t('Selected tool call')} className="space-y-1.5 break-words pt-4 tabular-nums">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <h3 className="min-w-0 text-base font-semibold">{action.title}</h3>
      <ActivityStatus status={tool?.errorClass === 'timeout' ? 'timeout' : action.outcome} />
    </div>
    <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
      <span>{formatUsageTime(action.occurredAt, true)}</span>
      {action.durationMs != null && <span>{formatWorkTime(action.durationMs)}</span>}
      {tool?.produced != null && <span>{t('Result ≈ {{n}} tokens', { n: formatInteger(tool.produced) })}</span>}
    </p>
    <p className="text-xs text-muted-foreground">{!action.requestId ? t('No originating request was recorded.')
      : action.by === 'skill' ? t('Skill load and originating request')
        : !matches.length ? t('No linked tool calls on this page.') : t('Results can contribute to later requests, not this one.')}</p>
  </section>
}

export function UsageActivityActions({ detail, requestId, executionId, action }: {
  detail: ActivityDetail; requestId?: string; executionId?: string; action?: ActionFocus
}) {
  const { t } = useTranslation()
  const toolGroups = new Map<string, ActivityDetail['tools']>()
  for (const record of detail.tools) {
    const key = JSON.stringify([record.name, record.serverName])
    const group = toolGroups.get(key)
    if (group) group.push(record)
    else toolGroups.set(key, [record])
  }
  const heading = 'mb-1 text-sm font-medium'
  return <>
    {toolGroups.size > 0 && <section>
      <h3 className={heading}>{requestId ? t('Tool call details for this request') : executionId || detail.archived ? t('Recorded tools') : t('Tools · {{n}} calls', { n: formatInteger(detail.row.toolCalls) })}</h3>
      <ul className="divide-y divide-border-faint">{[...toolGroups].map(([key, records]) => {
        const first = records[0]
        const outcomes = new Map<string, number>()
        for (const item of records) {
          const outcome = item.errorClass === 'timeout' ? 'timeout' : item.outcome
          if (outcome !== 'succeeded') outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1)
        }
        const related = action && records.some(item => actionMatches(item, action))
        return <li key={key}><details open={related && (records.length > 1 || Boolean(detail.nextCursor || detail.previousCursor))} className="break-words py-1 text-xs">
          <summary className="min-h-8 cursor-pointer rounded-sm py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{toolLabel(first.name, first.serverName, t)}{first.serverName && ` · ${first.serverName}`} ×{formatInteger(records.length)}{[...outcomes].map(([outcome, count]) => ` · ${formatInteger(count)} ${statusLabel(outcome, t)}`).join('')}</summary>
          <ul className="space-y-1 py-1 pl-4 text-muted-foreground">{records.map((item, index) => <li key={index}>{formatUsageTime(item.requestedAt, true)} · {statusLabel(item.errorClass === 'timeout' ? 'timeout' : item.outcome, t)} · {formatWorkTime(item.toolMs)}{item.produced != null && <> · {t('Result ≈ {{n}} tokens', { n: formatInteger(item.produced) })}</>}</li>)}</ul>
        </details></li>
      })}</ul>
    </section>}
    {detail.skills.length > 0 && <section>
      <h3 className={heading}>{t('Skills')}</h3>
      <ul className="space-y-1 text-xs">{detail.skills.map((skill, index) => <li key={index} className="break-words">{skill.name}{skill.scope && ` · ${skillScopeLabel(skill.scope, t)}`} · {skill.entryMode === 'user_command' ? t('User command') : t('AI call')} · {statusLabel(skill.outcome, t)}</li>)}</ul>
    </section>}
  </>
}
