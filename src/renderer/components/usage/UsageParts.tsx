import type { ReactNode } from 'react'
import { BarChart3, Info } from 'lucide-react'
import type { ActivityStatus, UsageQuery, UsageStatus, UsageSummary } from '../../../shared/types/usage'
import { useTranslation } from '../../i18n'
import { formatInteger, formatTokenChange, formatTokens, formatWorkTime, UNKNOWN_USAGE } from '../../lib/usage-format'
import { relativePeriodLabel, statusLabel } from './usage-labels'

export const usageButton = 'rounded-md px-2 py-1.5 text-sm hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-40'
export const usageLink = 'text-primary hover:underline underline-offset-2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'
export const usageSelect = 'max-w-full min-h-8 rounded-lg border border-border-soft bg-input px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'

export function UsageSkeleton({ cards = false }: { cards?: boolean }) {
  return cards ? <div aria-hidden="true" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
    {[0, 1, 2, 3].map(index => <div key={index} className="h-28 rounded-xl border border-border-faint bg-card p-4 motion-safe:animate-pulse"><div className="mb-3 h-3 w-16 rounded bg-muted"/><div className="h-7 w-20 max-w-full rounded bg-muted" /></div>)}
  </div> : <div aria-hidden="true" className="space-y-2 motion-safe:animate-pulse"><div className="h-8 w-24 rounded bg-muted"/><div className="h-2 w-full rounded bg-muted" /></div>
}

export function UsageReadError({ retry }: { retry: () => void }) {
  const { t } = useTranslation()
  return <p role="status" className="text-xs text-destructive">{t("Couldn't read usage right now")} · <button type="button" onClick={retry} className="underline underline-offset-2">{t('Retry')}</button></p>
}

export function PreviousUsage({ query, period, label }: { query: UsageQuery; period?: string; label?: string }) {
  const { t } = useTranslation()
  const time = period ?? relativePeriodLabel(query, t)
  const sources = { all: t('All'), chat: t('Chat'), automation: t('Independent runs'), team: t('Teams'), other: t('Other') }
  const scope = [time, sources[query.source ?? 'all'], query.workspaceIds?.length && t('Workspace'),
    query.appIds?.length && t('People'), query.teamIds?.length && t('Teams'), query.models?.join(', '), label]
  return <p className="break-words py-1 text-xs text-muted-foreground">{t('Previous results: {{scope}}', { scope: scope.filter(Boolean).join(' · ') })}</p>
}

export function UsageStatusNotice({ status }: { status: UsageStatus | undefined }) {
  const { t } = useTranslation()
  if (!status) return null
  if (status.recording === 'disabled_newer_db') return <p role="status" className="rounded-lg bg-secondary px-3 py-2 text-xs text-muted-foreground">{t('This Halo version is older than your usage data. Recording is paused until you update.')}</p>
  if (!status.rebuilding) return null
  return <p role="status" className="rounded-lg bg-primary/10 px-3 py-2 text-xs text-primary">{t('Rebuilding statistics {{progress}}% — figures may be incomplete', { progress: formatInteger(status.rebuilding.progress * 100) })}</p>
}

export function EmptyUsage() {
  const { t } = useTranslation()
  return <section className="py-12 text-center">
    <BarChart3 aria-hidden="true" size={48} className="mx-auto mb-3 rounded-xl bg-secondary p-3 text-muted-foreground" />
    <h2 className="text-sm font-medium">{t('No usage recorded yet')}</h2>
    <p className="mt-1 text-sm text-muted-foreground">{t('After you chat with AI or run a digital human, usage shows up here.')}</p>
  </section>
}

export function UsageTokenValue({ value }: { value: number | null | undefined }) {
  const { t } = useTranslation()
  return <span className="tabular-nums" title={value == null ? t('Not provided by the model service') : formatInteger(value)}>{formatTokens(value)}</span>
}

const statusTones: Partial<Record<ActivityStatus | 'rejected', string>> = {
  succeeded: 'bg-halo-success/10 text-halo-success', failed: 'bg-destructive/10 text-destructive',
  running: 'bg-primary/10 text-primary', awaiting: 'bg-halo-warning/10 text-halo-warning',
}

export function UsageStatusBadge({ status }: { status: ActivityStatus | 'rejected' }) {
  const { t } = useTranslation()
  return <span className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] ${statusTones[status] ?? 'bg-secondary text-muted-foreground'}`}>
    {status === 'running' && <span aria-hidden="true" className="size-1.5 rounded-full bg-current motion-safe:animate-pulse" />}
    {statusLabel(status, t)}
  </span>
}

export function LineChanges({ lines }: { lines: { added: number; removed: number } | null }) {
  const { t } = useTranslation()
  return lines ? <span className="inline-flex flex-wrap gap-x-1.5 tabular-nums"><span className="text-halo-success">+{formatInteger(lines.added)}</span><span className="text-destructive">−{formatInteger(lines.removed)}</span></span>
    : <span title={t("This source doesn't report file changes")}>{UNKNOWN_USAGE}</span>
}

function Metric({ title, value, children }: { title: string; value: ReactNode; children?: ReactNode }) {
  return <div className="min-w-0 rounded-xl border border-border-faint bg-card p-3 sm:p-4">
    <dt className="text-xs text-muted-foreground">{title}</dt>
    <dd className="mt-1 break-words text-xl font-semibold tabular-nums sm:text-2xl">{value}</dd>
    <dd className="mt-1 space-y-1 text-xs text-muted-foreground">{children}</dd>
  </div>
}

export function UsageMetrics({ summary, period, offset, onFailed }: {
  summary: UsageSummary; period: 'week' | 'month' | 'year'; offset: number; onFailed?: () => void
}) {
  const { t } = useTranslation()
  return <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
    <Metric title={t('Tokens')} value={<UsageTokenValue value={summary.tokens.coverage === 'none' ? null : summary.tokens.total} />}>
      <p>{formatTokenChange(summary.tokens, summary.previousTokens, period, offset)}</p>
      {summary.tokens.estimated > 0 && <p>{t('Including {{n}} estimated', { n: formatTokens(summary.tokens.estimated) })}</p>}
    </Metric>
    <Metric title={t('Total work time')} value={formatWorkTime(summary.workMs)}>
      <p className="inline-flex items-center gap-1" title={t("When several pieces of work run at once, each is timed and the times are added, so this isn't elapsed time.")}><Info size={12} aria-hidden="true" className="shrink-0" />{t('Parallel work adds up')}</p>
    </Metric>
    <Metric title={t('Activities')} value={formatInteger(summary.activities.started)}>
      {summary.activities.failed > 0 ? <button type="button" disabled={!onFailed} onClick={onFailed} className="rounded-sm text-destructive hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{t('{{n}} failed', { n: formatInteger(summary.activities.failed) })} ›</button> : <p>{t('No failures')}</p>}
    </Metric>
    <Metric title={t('Lines changed')} value={<LineChanges lines={summary.lines} />}>
      {summary.lines && <p>{t('{{n}} files', { n: formatInteger(summary.lines.files) })}</p>}
      {summary.lines?.coverage === 'partial' && <p>{t("Some sources don't report file changes")}</p>}
    </Metric>
  </dl>
}
