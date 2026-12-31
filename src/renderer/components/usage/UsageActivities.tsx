import { Fragment, useId, useMemo, useState, useSyncExternalStore } from 'react'
import { currentUsageLabel, subscribeUsageChats, usageChatRevision } from '../../lib/usage-changes'
import { activityTime, RecentActivityGroup, useTimeline } from './RecentActivityGroup'
import type { ActivityQuery, ActivityStatusFilter, RecentActivityRow, UsageQuery } from '../../../shared/types/usage'
import { getCurrentLanguage, useTranslation } from '../../i18n'
import { api } from '../../api'
import { formatWorkTime, UNKNOWN_USAGE } from '../../lib/usage-format'
import type { UsagePosition } from '../../stores/usage.store'
import { PreviousUsage, UsageReadError, UsageSkeleton, UsageStatusBadge, UsageTokenValue, usageButton, usageLink, usageSelect } from './UsageParts'
import { UsageActivityLine } from './UsageActivityLine'
import { activityMember, statusLabel, triggerLabel, usageQualityLabel } from './usage-labels'
import { useUsagePage } from '../../hooks/useUsageQuery'

const statuses: ActivityStatusFilter[] = ['all', 'succeeded', 'failed', 'cancelled', 'running', 'awaiting', 'skipped']
export type ActivityTokens = { tokens: number; estimated?: number }
export type OpenActivity = (activityId: string, knownTokens?: ActivityTokens, bucket?: string) => void

export function ActivityList({ rows: source, onActivity, disabled, withinWork, timezone, more, readAt = 0 }: {
  rows: RecentActivityRow[]; onActivity: OpenActivity; disabled?: boolean; withinWork?: boolean; timezone?: string; more?: boolean; readAt?: number
}) {
  const revision = useSyncExternalStore(subscribeUsageChats, usageChatRevision)
  const rows = useMemo(() => revision ? source.map(row => {
    const label = currentUsageLabel(row.label, readAt)
    return label === row.label ? row : { ...row, label }
  }) : source, [source, revision, readAt])
  const clock = timezone ? new Intl.DateTimeFormat(getCurrentLanguage(), { timeZone: timezone, timeStyle: 'medium' }) : undefined
  const line = (row: RecentActivityRow, index: number, nested = false) => {
    const at = activityTime(row)
    const sameSecond = (other?: RecentActivityRow) => other && Math.floor(activityTime(other) / 1000) === Math.floor(at / 1000)
    const tied = sameSecond(rows[index - 1]) || sameSecond(rows[index + 1])
    return <ActivityItem key={'activityId' in row ? row.activityId : row.rowKey} row={row} at={at} position={tied ? index + 1 : undefined}
      onActivity={onActivity} disabled={disabled} withinWork={withinWork} nested={nested} clock={clock} />
  }
  const entries = useTimeline(rows, timezone)
  return <ul className="divide-y divide-border-faint">{entries.map(({ item, index, day, turns, groupKey }) =>
    <Fragment key={groupKey ?? ('activityId' in item ? item.activityId : item.rowKey)}>
      {day && <li role="presentation" className="pb-1 pt-4 text-xs font-medium text-muted-foreground sm:px-2">{day}</li>}
      {turns && timezone ? <RecentActivityGroup turns={turns} timezone={timezone} disabled={disabled} more={!!more && index + turns.length === rows.length}>
        {turns.map((turn, offset) => line(turn, index + offset, true))}
      </RecentActivityGroup> : line(item, index)}
    </Fragment>)}
  </ul>
}

function ActivityItem({ row, at, clock, position, onActivity, disabled, withinWork, nested }: {
  row: RecentActivityRow; at: number; clock?: Intl.DateTimeFormat; position?: number; onActivity: OpenActivity; disabled?: boolean; withinWork?: boolean; nested?: boolean
}) {
  const { t } = useTranslation()
  const activity = 'activityId' in row
  const tokens = activity && row.coverage !== 'none' ? row.tokens : undefined
  const quality = activity && usageQualityLabel(row, t)
  const label = withinWork ? { ...row.label, taskRef: undefined, title: undefined } : row.label
  const nestedTitle = nested && (label.teamTask ? activityMember(label, t) || t('Unknown member') : label.turnPreview || triggerLabel(label.trigger, t))
  return <UsageActivityLine label={nested ? undefined : label} fallback={nestedTitle || undefined} precise at={at} clock={clock} position={position}
    onOpen={activity ? () => onActivity(row.activityId, tokens == null ? undefined : { tokens, estimated: row.estimated }) : undefined} disabled={disabled}
    status={<UsageStatusBadge status={row.status} />}
    metrics={<>
      <span className="min-w-0 max-w-44 break-words font-medium sm:min-w-24">
        {activity ? <><UsageTokenValue value={tokens} /> <span className="text-muted-foreground">{t('tokens', { context: 'usage' })}</span></> : UNKNOWN_USAGE}
        {quality && <span className="block text-[11px] font-normal text-muted-foreground">{quality}</span>}
      </span>
      <span className="text-muted-foreground sm:min-w-20">{activity ? t('Work: {{time}}', { time: formatWorkTime(row.workMs) }) : UNKNOWN_USAGE}</span>
    </>} />
}

export function UsageActivities({ query, revision, status, onStatus, onActivity, onClear, anchor, bookmark, periodLabel }: {
  bookmark?: UsagePosition['activities']; periodLabel?: string
  query: UsageQuery; revision: number; status: ActivityStatusFilter; onStatus: (status: ActivityStatusFilter) => void
  onActivity: OpenActivity; onClear?: () => void; anchor: React.RefObject<HTMLElement>
}) {
  const { t } = useTranslation()
  const id = useId()
  const [sort, setSort] = useState<NonNullable<ActivityQuery['sort']>>(bookmark?.sort ?? 'recent')
  const sortLabels = { recent: t('Most recent'), tokens: t('Most tokens') }
  const result = useUsagePage('Read recent activity', JSON.stringify([query, status, sort]), cursor => api.usageGetActivities({ ...query, status, sort, cursor }), { revision, context: { query, status, sort }, bookmark })
  const previous = result.context
  return <section ref={anchor} aria-labelledby={id} className="scroll-mt-4">
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <h2 id={id} className="text-base font-medium">{periodLabel ? t('Recent activity · {{period}}', { period: periodLabel }) : t('Recent activity')}</h2>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label={t('Sort activity by')} className={usageSelect} value={sort} onChange={event => {
          const next = event.target.value === 'tokens' ? 'tokens' : 'recent'
          if (bookmark) bookmark.sort = next
          setSort(next)
        }}>
          <option value="recent">{sortLabels.recent}</option>
          <option value="tokens">{sortLabels.tokens}</option>
        </select>
        <label className="flex min-w-0 max-w-full items-center gap-2 text-xs text-muted-foreground"><span className="sr-only sm:not-sr-only">{t('Status')}</span>
          <select className={`${usageSelect} min-w-0 text-foreground`} value={status} onChange={event => onStatus(event.target.value as ActivityStatusFilter)}>
            {statuses.map(item => <option key={item} value={item}>{item === 'all' ? t('All') : statusLabel(item, t)}</option>)}
          </select>
        </label>
      </div>
    </div>
    {result.failed && <UsageReadError retry={result.reload} />}
    {result.stale && previous && <PreviousUsage query={previous.query} label={[previous.status === 'all' ? t('All statuses') : statusLabel(previous.status, t), sortLabels[previous.sort]].join(' · ')} />}
    <div className={result.stale && result.page ? 'opacity-60' : undefined} aria-busy={result.loading}>
      {!result.page && <UsageSkeleton />}
      {result.page?.rows.length === 0 && !result.loading && !result.failed && <p className="py-4 text-sm text-muted-foreground">{t('No matching activity in this period')}{onClear && <> · <button type="button" onClick={onClear} className={usageLink}>{t('Clear filters')}</button></>}</p>}
      {!!result.page?.rows.length && <>
        <p className="text-xs leading-5 text-muted-foreground">{t('Work time excludes waiting.')}</p>
        <ActivityList rows={result.page.rows} readAt={result.chatRevision} onActivity={onActivity} disabled={result.stale} more={!!result.page.nextCursor}
          timezone={previous?.sort === 'recent' && previous.status === 'all' ? previous.query.timezone : undefined} />
      </>}
    </div>
    {result.page?.nextCursor && <button type="button" disabled={result.loading || result.moreLoading || result.failed} onClick={() => void result.morePage()} className={`${usageButton} mt-2`}>{result.moreFailed ? t('Retry') : t('Load more')}</button>}
  </section>
}
