import { useId } from 'react'
import type { ActivityStatusFilter, UsageQuery } from '../../../shared/types/usage'
import { useTranslation } from '../../i18n'
import { api } from '../../api'
import { formatUsageTime, formatWorkTime, UNKNOWN_USAGE } from '../../lib/usage-format'
import type { UsagePosition } from '../../stores/usage.store'
import { PreviousUsage, UsageReadError, UsageSkeleton, UsageStatusBadge, UsageTokenValue, usageButton, usageLink, usageSelect } from './UsageParts'
import { activityLabel, statusLabel } from './usage-labels'
import { useUsagePage } from './useUsageQuery'

const statuses: ActivityStatusFilter[] = ['all', 'succeeded', 'failed', 'cancelled', 'running', 'awaiting', 'skipped']

export function UsageActivities({ query, revision, status, onStatus, onActivity, onClear, anchor, bookmark }: {
  bookmark?: UsagePosition['activities']
  query: UsageQuery; revision: number; status: ActivityStatusFilter; onStatus: (status: ActivityStatusFilter) => void
  onActivity: (activityId: string) => void; onClear?: () => void; anchor: React.RefObject<HTMLElement>
}) {
  const { t } = useTranslation()
  const id = useId()
  const result = useUsagePage('Read recent activity', JSON.stringify([query, status]), cursor => api.usageGetActivities({ ...query, status, cursor }), { revision, context: { query, status }, bookmark })
  return <section ref={anchor} aria-labelledby={id} className="scroll-mt-4">
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <h2 id={id} className="text-base font-medium">{t('Recent activity')}</h2>
      <label className="flex items-center gap-2 text-xs text-muted-foreground">{t('Status')}
        <select className={`${usageSelect} text-foreground`} value={status} onChange={event => onStatus(event.target.value as ActivityStatusFilter)}>
          {statuses.map(item => <option key={item} value={item}>{item === 'all' ? t('All') : statusLabel(item, t)}</option>)}
        </select>
      </label>
    </div>
    {result.failed && <UsageReadError retry={result.reload} />}
    {result.stale && result.context && <PreviousUsage query={result.context.query} label={result.context.status === 'all' ? t('All statuses') : statusLabel(result.context.status, t)} />}
    <div className={result.stale && result.page ? 'opacity-60' : undefined} aria-busy={result.loading}>
      {!result.page && <UsageSkeleton />}
      {result.page?.rows.length === 0 && !result.loading && !result.failed && <p className="py-4 text-sm text-muted-foreground">{t('No matching activity in this period')}{onClear && <> · <button type="button" onClick={onClear} className={usageLink}>{t('Clear filters')}</button></>}</p>}
      {result.page && <ul className="divide-y divide-border-faint">
        {result.page.rows.map(row => {
          const isActivity = 'activityId' in row
          const rowClass = 'flex w-full items-center gap-1.5 rounded-sm py-2 text-left text-xs sm:gap-3 sm:px-2'
          const content = <>
            <span className="min-w-0 flex-1"><span className="block truncate text-sm">{activityLabel(row.label, t)}</span><span className="text-[11px] text-muted-foreground">{formatUsageTime(isActivity ? row.startedAt : row.observedAt)}</span></span>
            <UsageStatusBadge status={row.status} />
            <span className="min-w-8 whitespace-nowrap text-right sm:w-16">{isActivity ? <UsageTokenValue value={row.coverage === 'none' ? null : row.tokens} /> : UNKNOWN_USAGE}</span>
            <span className="min-w-8 whitespace-nowrap text-right tabular-nums text-muted-foreground sm:w-16">{isActivity ? formatWorkTime(row.workMs) : UNKNOWN_USAGE}</span>
          </>
          return isActivity ? <li key={`activity:${row.activityId}`}>
            <button type="button" disabled={result.stale} className={`${rowClass} hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary`} onClick={() => onActivity(row.activityId)}>{content}</button>
          </li> : <li key={row.rowKey}><div className={rowClass}>{content}</div></li>
        })}
      </ul>}
    </div>
    {result.page?.nextCursor && <button type="button" disabled={result.loading || result.moreLoading || result.failed} onClick={() => void result.morePage()} className={`${usageButton} mt-2`}>{result.moreFailed ? t('Retry') : t('Load more')}</button>}
  </section>
}
