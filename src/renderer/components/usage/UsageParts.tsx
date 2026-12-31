import type { ReactNode } from 'react'
import { BarChart3, Info } from 'lucide-react'
import { USAGE_RETENTION_GIB, type ActivityStatus, type UsageComponents, type UsageLineChanges, type UsageQuery, type UsageStatus, type UsageSummary, type UsageTotal } from '../../../shared/types/usage'
import { useTranslation } from '../../i18n'
import { formatInteger, formatTokenChange, formatTokens, formatUsageDate, formatWorkTime, tokenShareFormatter, usageComponentRows, UNKNOWN_USAGE } from '../../lib/usage-format'
import { isElectron } from '../../api/transport'
import { formatFileSize } from '../../lib/utils'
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
  const sources = { all: t('All'), chat: t('Chat'), space_chat: t('Space chat'), human_chat: t('Digital human chat'), automation: t('Independent runs'), team: t('Teams'), other: t('Other') }
  const scope = [time, sources[query.source ?? 'all'], query.workspaceIds?.length && t('Workspace'),
    query.appIds?.length && t('People'), query.teamIds?.length && t('Teams'), query.models?.join(', '), label]
  return <p className="break-words py-1 text-xs text-muted-foreground">{t('Previous results: {{scope}}', { scope: scope.filter(Boolean).join(' · ') })}</p>
}

export function UsageStatusNotice({ status }: { status: UsageStatus | undefined }) {
  const { t } = useTranslation()
  if (!status) return null
  const since = status.detailSince ?? status.storage?.detailSince
  const history = since != null && <p className="text-xs text-muted-foreground">{t('Some older usage records were removed. Statistics before {{date}} may be incomplete.', { date: formatUsageDate(since, true, 'UTC') })}</p>
  if (status.recording === 'disabled_newer_db') return <><p role="status" className="rounded-lg bg-secondary px-3 py-2 text-xs text-muted-foreground">
    {status.newerDatabase === 'incompatible' ? t('Update Halo to view your usage history and resume recording.')
      : t('You can view past usage. Update Halo to resume recording.')}
  </p>{history}</>
  const { storage } = status
  return <>
    {status.rebuilding && !storage?.paused && <p role="status" className="rounded-lg bg-primary/10 px-3 py-2 text-xs text-primary">
      {storage?.canRebuild === false ? t('Recording continues. Free up disk space to finish rebuilding statistics.')
        : t('Rebuilding statistics {{progress}}% — figures may be incomplete', { progress: formatInteger(status.rebuilding.progress * 100) })}
    </p>}
    {storage?.paused && <p role="status" className="rounded-lg bg-halo-warning/10 px-3 py-2 text-xs text-halo-warning">
      {storage.reason !== 'low_disk' ? t('Usage recording paused. Check storage on the computer running Halo.')
        : isElectron() ? t('Usage recording paused. Free up disk space until at least 1 GiB is available.')
          : t('Usage recording paused. Free up disk space on the computer running Halo until at least 1 GiB is available.')}
    </p>}
    {history}
    {!status.rebuilding && !storage?.paused && storage?.canExport === false && <p className="text-xs text-halo-warning">{t('Free up storage before exporting.')}</p>}
  </>
}

export function UsageRecordDetails({ status }: { status: UsageStatus }) {
  const { t } = useTranslation()
  const { storage, delivery } = status
  const used = storage?.usedBytes ?? status.dbBytes
  const sizes = [
    used != null && t('Files on disk: {{size}}', { size: formatFileSize(used) }),
    storage?.reusableBytes && t('{{size}} reusable', { size: formatFileSize(storage.reusableBytes) }),
    storage?.backupBytes && t('Backups: {{size}}', { size: formatFileSize(storage.backupBytes) }),
  ].filter(Boolean)
  return <>
    {sizes.length > 0 && <p>{sizes.join(' · ')}</p>}
    {storage && <p>{t('At {{limit}} GiB of usage data, Halo removes the oldest records first. The files can reuse that space without shrinking.', { limit: USAGE_RETENTION_GIB })}</p>}
    {delivery && (delivery.pending > 0 || (delivery.unverified ?? 0) > 0 || delivery.skipped > 0 || delivery.expired > 0 || delivery.restricted > 0 || delivery.invalid > 0 || delivery.capacity > 0 || delivery.late > 0) && <p>{[
      delivery.pending && t('{{n}} usage records awaiting upload', { n: formatInteger(delivery.pending) }),
      delivery.unverified && t('Upload status not yet verified: {{n}}', { n: formatInteger(delivery.unverified) }),
      delivery.oldestAt != null && t('Oldest: {{age}} ago', { age: formatWorkTime(Math.max(0, Date.now() - delivery.oldestAt)) }),
      delivery.expired && t('{{n}} records expired before upload', { n: formatInteger(delivery.expired) }),
      delivery.restricted && t('Upload restricted: {{n}}', { n: formatInteger(delivery.restricted) }),
      delivery.invalid && t('Invalid records: {{n}}', { n: formatInteger(delivery.invalid) }),
      delivery.capacity && t('Over capacity: {{n}}', { n: formatInteger(delivery.capacity) }),
      delivery.late && t('Late updates: {{n}}', { n: formatInteger(delivery.late) }),
      delivery.skipped && t('Skipped uploads: {{n}}', { n: formatInteger(delivery.skipped) }),
    ].filter(Boolean).join(' · ')}</p>}
  </>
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

export function LineChanges({ lines }: { lines: UsageLineChanges | null }) {
  const { t } = useTranslation()
  if (!lines) return <span title={t("This source doesn't report file changes")}>{UNKNOWN_USAGE}</span>
  if (lines.added == null || lines.removed == null) return <span className="text-muted-foreground">{t('Line counts unknown')}</span>
  return <span className="inline-flex flex-wrap gap-x-1.5 tabular-nums"><span className="text-halo-success">+{formatInteger(lines.added)}</span><span className="text-destructive">−{formatInteger(lines.removed)}</span></span>
}

const tokenColors = ['bg-halo-success', 'bg-primary', 'bg-muted-foreground', 'bg-halo-warning']

export function tokenBreakdown(tokens: UsageTotal, composition: UsageComponents) {
  const rows = usageComponentRows(composition)
  const canSplit = !composition.unsplittable && !composition.inputInclusive && !composition.cacheReadPartial &&
    tokens.total > 0 && tokens.coverage === 'complete' && rows.every(row => row.value != null) &&
    rows.reduce((sum, row) => sum + (row.value ?? 0), 0) === tokens.total
  return { canSplit, parts: rows.map((row, i) => ({ ...row, color: canSplit ? tokenColors[i] : undefined })) }
}

function TokenComposition({ summary }: { summary: UsageSummary }) {
  const { t } = useTranslation()
  const { tokens, composition } = summary
  if (tokens.coverage === 'none') return null
  if (!composition || composition.unsplittable) {
    const read = composition?.cacheRead
    return <div className="space-y-2 text-xs text-muted-foreground">
      <p>{t('Some token counts cannot be separated reliably.')}</p>
      {read && (read.quality === 'reported' || read.quality === 'estimated') && <dl className="flex flex-wrap items-baseline gap-x-2">
        <dt>{composition.cacheReadPartial ? t('Cache read (partially known)') : t('Cache read')}</dt>
        <dd className="text-sm font-medium text-foreground"><UsageTokenValue value={read.value} /></dd>
      </dl>}
    </div>
  }
  const { parts, canSplit } = tokenBreakdown(tokens, composition)
  const share = tokenShareFormatter(tokens.total)
  return <div className="space-y-3">
    {canSplit && <div aria-hidden="true" className="flex h-2 overflow-hidden rounded-full">{parts.map(({ label, value, color }) =>
      <span key={label} className={color} style={{ width: `${(value ?? 0) / tokens.total * 100}%` }} />)}</div>}
    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-flow-col sm:auto-cols-fr sm:grid-cols-none">{parts.map(({ label, value, color }) =>
      <div key={label} className="min-w-0">
        <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">{color && <span className={`size-2 shrink-0 rounded-full ${color}`} />}{label}</dt>
        <dd className="mt-1 flex flex-wrap items-baseline gap-x-2 text-sm font-medium"><UsageTokenValue value={value} />{canSplit && value != null && <span className="text-xs font-normal text-muted-foreground">{share(value)}</span>}</dd>
      </div>)}</dl>
  </div>
}

export function UsageMetrics({ summary, period, offset, models, onFailed }: {
  summary: UsageSummary; period: 'week' | 'month' | 'year'; offset: number; models?: string[]; onFailed?: () => void
}) {
  const { t } = useTranslation()
  const comparison = formatTokenChange(summary.tokens, summary.previousTokens, period, offset)
  return <div className="space-y-4 rounded-2xl bg-card p-4 tabular-nums sm:p-5">
    <dl className="flex flex-wrap items-end justify-between gap-x-5 gap-y-1">
      <div className="min-w-0"><dt className="break-words text-sm text-muted-foreground">{models?.length ? t('Tokens · {{models}}', { models: models.join(', ') }) : t('Tokens')}</dt>
        <dd className="mt-1 break-words text-[28px] font-semibold leading-tight tracking-tight sm:text-[34px]">{summary.tokens.coverage === 'none' ? UNKNOWN_USAGE : formatInteger(summary.tokens.total)}</dd>
      </div>
      <div className="text-xs leading-5 text-muted-foreground sm:text-right">
        {comparison && <><dt className="sr-only">{t('Comparison')}</dt><dd>{comparison}</dd></>}
        {summary.tokens.coverage === 'partial' && !summary.composition?.unsplittable && <dd>{t('Incomplete usage record')}</dd>}
        {summary.tokens.estimated > 0 && <dd>{t('Including {{n}} estimated', { n: formatTokens(summary.tokens.estimated) })}</dd>}
      </div>
    </dl>
    <TokenComposition summary={summary} />
    <dl className="flex flex-wrap items-start gap-x-6 gap-y-2 border-t border-border-soft pt-3 text-xs text-muted-foreground sm:gap-x-10">
      <div><dt title={t('Parallel work adds up')} className="inline-flex items-center gap-1">{models?.length ? t('Work time across matching activities') : t('Total work time')}<Info size={12} aria-hidden="true" /></dt><dd className="mt-1 text-sm font-medium text-foreground">{formatWorkTime(summary.workMs)}</dd></div>
      <div><dt>{t('Started in period')}</dt><dd className="mt-1 text-sm font-medium text-foreground">{formatInteger(summary.activities.started)}</dd></div>
      <div><dt>{t('Failed')}</dt><dd className="mt-1 text-sm font-medium">{summary.activities.failed ? <button type="button" disabled={!onFailed} onClick={onFailed} className="rounded-sm text-destructive hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{t('{{n}} failed', { n: formatInteger(summary.activities.failed) })} ›</button> : formatInteger(0)}</dd></div>
      {summary.lines && <div className="hidden sm:ml-auto sm:block"><dt>{t('{{n}} files', { n: formatInteger(summary.lines.files) })} · {t('Lines changed')}</dt><dd className="mt-1 text-sm"><LineChanges lines={summary.lines} /></dd></div>}
    </dl>
    {summary.lines?.coverage === 'partial' && <p className="hidden text-xs text-muted-foreground sm:block">{t("Some sources don't report file changes")}</p>}
  </div>
}
