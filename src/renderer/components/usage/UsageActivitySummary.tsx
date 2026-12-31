import { useId, useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import type { ActivityDetail } from '../../../shared/types/usage'
import { useTranslation } from '../../i18n'
import { formatInteger, formatUsageDay, formatWorkTime, tokenShareFormatter, UNKNOWN_USAGE } from '../../lib/usage-format'
import { tokenBreakdown } from './UsageParts'
import { activitySummaryLabels, statusLabel } from './usage-labels'
import type { ActivityTokens } from './UsageActivities'

export function ActivityStatus({ status }: { status: string }) {
  const { t } = useTranslation()
  const tone = status === 'succeeded' ? 'text-halo-success' : status === 'failed' ? 'text-destructive'
    : status === 'running' ? 'text-primary' : status === 'awaiting' ? 'text-halo-warning' : 'text-muted-foreground'
  return <span className={`inline-flex min-w-0 items-center gap-2 text-xs ${tone}`}>
    <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
    <span className="min-w-0 break-words">{statusLabel(status, t)}</span>
  </span>
}

function SummaryBreakdown({ parts, format }: {
  parts: { label: string; value: number | null | undefined; color?: string; reasoning?: number | null }[]
  format: (value: number) => string
}) {
  const { t } = useTranslation()
  return <>
    {parts[0]?.color && <div aria-hidden="true" className="mb-2.5 flex h-1.5 overflow-hidden rounded-full">
      {parts.map(({ label, color, value }) => value != null && value > 0 && <span key={label} className={color} style={{ flex: value }} />)}
    </div>}
    <dl className="space-y-1.5 text-[13px]">
      {parts.map(({ label, value, color, reasoning }) => <div key={label} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2">
        <dt className="flex items-center gap-2 text-muted-foreground">
          {color && <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${color}`} />}{label}
        </dt>
        <dd className="text-right font-medium">{value == null ? UNKNOWN_USAGE : format(value)}</dd>
        {reasoning != null && reasoning > 0 && <dd className="col-span-full text-right text-xs text-muted-foreground">{t('of which reasoning {{n}}', { n: formatInteger(reasoning) })}</dd>}
      </div>)}
    </dl>
  </>
}

function DurationSplit({ split }: { split: NonNullable<ActivityDetail['split']> }) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const segments = [
    { label: t('Model'), value: split.modelMs, color: 'bg-primary' },
    { label: t('Tools'), value: split.toolMs, color: 'bg-primary/50' },
    { label: t('Waiting'), value: split.waitMs, color: 'bg-halo-warning/70' },
    { label: t('Other'), value: split.otherMs, color: 'bg-muted-foreground/60' },
  ].filter(part => part.value > 0)
  if (!segments.length) return null
  const waiting = [
    { name: t('Decision'), ms: split.wait.decisionMs }, { name: t('Queue'), ms: split.wait.queueMs },
    { name: t('Waiting for your answer'), ms: split.wait.askUserMs }, { name: t('Waiting for details'), ms: split.wait.elicitationMs },
  ].filter(part => part.ms > 0)
  const multiple = segments.length > 1
  return <>
    {multiple && <button type="button" className="mt-1 flex min-h-9 w-full items-center justify-between rounded text-[13px] text-muted-foreground focus-visible:ring-2 focus-visible:ring-primary sm:hidden" aria-controls={id} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {t('Duration breakdown')}<ChevronDown size={16} aria-hidden="true" className={expanded ? 'rotate-180' : ''} />
    </button>}
    <div id={id} className={`${expanded || !multiple ? 'block' : 'hidden'} pt-2 text-xs sm:block sm:pt-3`}>
      {multiple ? <SummaryBreakdown parts={segments} format={formatWorkTime} />
        : <p className="text-muted-foreground">{segments[0].label} · {formatWorkTime(segments[0].value)}</p>}
      {waiting.length > 0 && <p className="mt-2 text-muted-foreground">{waiting.map(part => `${part.name} ${formatWorkTime(part.ms)}`).join(' · ')}</p>}
    </div>
  </>
}

export function UsageActivitySummary({ detail, knownTokens, bucket, children }: {
  detail: ActivityDetail; knownTokens?: ActivityTokens; bucket?: string; children?: ReactNode
}) {
  const { t } = useTranslation()
  const { tokens, split, archived, includingDelegates } = detail
  const { parts, canSplit } = tokenBreakdown(tokens, tokens)
  const read = tokens.cacheRead.value
  const share = !archived && canSplit && read != null && read > 0 ? tokenShareFormatter(tokens.total)(read) : null
  const { startedAt, endedAt, status, label } = detail.row
  const { tokens: tokenLabel, duration: durationLabel } = activitySummaryLabels(label.kind, Boolean(includingDelegates), t)
  const personal = label.feature === 'code_review' ? t('Of which, lead reviewer') : label.appName || label.appDeleted || label.kind === 'automation'
    ? t('Of which, this digital human') : tokenLabel
  const elapsed = split?.elapsedMs ?? (endedAt != null && endedAt >= startedAt ? endedAt - startedAt : null)
  const duration = status === 'running' && elapsed != null ? t('Running · {{duration}} so far', { duration: formatWorkTime(elapsed) }) : formatWorkTime(elapsed)
  return <section aria-label={t('Activity summary')} className="space-y-3 border-b border-border-soft py-4 tabular-nums sm:py-5">
    {includingDelegates && <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="text-sm font-medium">{includingDelegates.coverage === 'partial' ? t('Recorded total including collaborators') : t('Total including collaborators')}</h3>
      <strong className="break-words text-2xl font-semibold tracking-tight sm:text-[30px]">{includingDelegates.coverage === 'none' ? UNKNOWN_USAGE : formatInteger(includingDelegates.total)}</strong>
      <span className="text-sm text-muted-foreground">{t('tokens', { context: 'usage' })}</span>
      {includingDelegates.estimated > 0 && <span className="text-xs text-muted-foreground">{t('Including {{n}} estimated', { n: formatInteger(includingDelegates.estimated) })}</span>}
    </div>}
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,40%)] gap-x-3 break-words sm:grid-cols-2 sm:gap-x-6">
      <div className="flex min-w-0 flex-wrap content-start items-baseline gap-x-3 gap-y-1">
        <h3 className="w-full text-[13px] text-muted-foreground sm:text-sm">{includingDelegates ? personal : tokenLabel}</h3>
        <strong className={`min-w-0 font-semibold leading-tight tracking-tight ${tokens.total >= 10000000 ? 'text-xl sm:text-2xl' : 'text-2xl sm:text-[30px]'}`}>{tokens.coverage === 'none' ? UNKNOWN_USAGE : formatInteger(tokens.total)}</strong>
        {share && <span className="text-xs text-muted-foreground">{includingDelegates ? t('Cache reads: {{share}} of individual usage', { share }) : t('Cache reads: {{share}} of total', { share })}</span>}
        {tokens.estimated > 0 && <span className="text-xs text-muted-foreground">{t('Including {{n}} estimated', { n: formatInteger(tokens.estimated) })}</span>}
        {tokens.coverage === 'partial' && !archived && <span className="text-xs text-muted-foreground">{tokens.unsplittable ? t('Some token counts cannot be separated reliably.') : t('Incomplete usage record')}</span>}
      </div>
      <div className="flex min-w-0 flex-wrap content-start items-baseline justify-end gap-x-3 gap-y-1 text-right sm:justify-start sm:border-l sm:border-border-soft sm:pl-6 sm:text-left">
        <h3 className="w-full text-[13px] text-muted-foreground sm:text-sm">{durationLabel}</h3>
        <strong className={`min-w-0 font-semibold leading-tight tracking-tight ${status === 'running' ? 'text-lg' : 'text-2xl sm:text-[30px]'}`}>{duration}</strong>
        {elapsed != null && <span className="text-xs text-muted-foreground">{t('Includes waiting time')}</span>}
      </div>
      {!archived && <div className="col-span-full pt-3 sm:col-span-1">
        <SummaryBreakdown parts={parts} format={formatInteger} />
      </div>}
      {!archived && <div className="col-span-full sm:col-span-1 sm:border-l sm:border-border-soft sm:pl-6">
        {split && split.elapsedMs > 0 && <DurationSplit split={split} />}
      </div>}
    </div>
    {knownTokens && (bucket || knownTokens.tokens !== tokens.total || tokens.coverage === 'none') && <p className="text-xs text-muted-foreground">
      {bucket ? t('Selected activity on {{date}}: {{n}} tokens', { date: formatUsageDay(bucket, bucket.length === 7 ? 'year' : 'month'), n: formatInteger(knownTokens.tokens) })
        : t('Activity in the selected range: {{n}} tokens', { n: formatInteger(knownTokens.tokens) })}
      {!!knownTokens.estimated && <> · {t('Including {{n}} estimated', { n: formatInteger(knownTokens.estimated) })}</>}
    </p>}
    {archived && <p className="text-xs text-muted-foreground">{t('Older details have expired. Counts below cover only the remaining records.')}</p>}
    {children}
  </section>
}
