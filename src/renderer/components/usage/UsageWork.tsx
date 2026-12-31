import { memo, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { UsageRange, WorkActivityPage, WorkQuery, WorkRow } from '../../../shared/types/usage'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { formatInteger, formatTokens, formatUsageTime, formatWorkTime, tokenShareFormatter } from '../../lib/usage-format'
import { ActivityList, type OpenActivity } from './UsageActivities'
import { UsageReadError, UsageSkeleton, usageButton } from './UsageParts'
import { activityHeading, usageQualityLabel } from './usage-labels'
import { useUsagePage } from '../../hooks/useUsageQuery'
import { currentUsageLabel, observeVisibleUsage, subscribeUsageChats, usageChatRevision } from '../../lib/usage-changes'

interface Props {
  query: WorkQuery
  onActivity: OpenActivity
}

function useWorkPage(query: WorkQuery) {
  const [revision, setRevision] = useState(0)
  const result = useUsagePage('Read work totals', JSON.stringify(query), cursor => api.usageGetWork({ ...query, cursor }), { revision })
  const range = useRef<UsageRange>()
  useLayoutEffect(() => { range.current = result.page?.range }, [result.page])
  const { timezone, models } = query
  useLayoutEffect(() => {
    const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
    let day = calendar.format(Date.now())
    return observeVisibleUsage(() => setRevision(value => value + 1), change => {
      // Model membership is lifetime-scoped. A new send can affect a past selection.
      if (!range.current || models?.length || !change.workDays) return true
      const today = calendar.format(change.at)
      if (day !== today) { day = today; return true }
      const { from, to } = range.current
      return change.workDays.some(value => {
        const at = Date.parse(value)
        return !Number.isFinite(at) || (from <= at && at < to)
      })
    })
  }, [timezone, models])
  return { result, revision }
}

type WorkTotals = Pick<WorkActivityPage, 'total' | 'workMs'>

const WorkActivities = memo(function WorkActivities({ row, query, revision, onActivity, partial, onTotals }: Props & {
  row: WorkRow; revision: number; partial: boolean; onTotals: (totals?: WorkTotals) => void
}) {
  const { t } = useTranslation()
  const [memberId, setMember] = useState<string>()
  const scope = { ...query, activityId: row.activityId, memberId }
  const result = useUsagePage('Read work activities', JSON.stringify(scope), cursor => api.usageGetWorkActivities({ ...scope, cursor }), { revision })
  const { page } = result
  const members = page?.contributors ?? []
  const time = query.metric === 'workMs'
  const total = page ? time ? page.workMs : page.total.total : 0
  const share = tokenShareFormatter(total)
  // The ranking can stay paged while its open work refreshes. Update only that row before paint.
  useLayoutEffect(() => {
    if (page) onTotals({ total: page.total, workMs: page.workMs })
    return () => onTotals()
  }, [page, onTotals])
  return <div className="mb-2 rounded-lg bg-secondary/40 px-2 py-2 sm:px-4" aria-busy={result.loading}>
    {result.failed && <UsageReadError retry={result.reload} />}
    {!page && !result.failed && <UsageSkeleton />}
    {(members.length > 1 || memberId) && <div className="mb-2 space-y-1 border-b border-border-soft pb-2">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        {t('Usage by member')}
        <button type="button" aria-pressed={!memberId} onClick={() => setMember(undefined)} className={`${usageButton} text-xs ${memberId ? 'text-primary' : ''}`}>{t('All members')}</button>
      </div>
      {!partial && !time && total > 0 && page?.total.coverage === 'partial' && <p className="text-xs text-muted-foreground">{t('Percentages are based on recorded tokens only.')}</p>}
      {members.map(member => {
        const note = !time && usageQualityLabel(member, t)
        const value = time ? member.workMs : member.coverage === 'none' ? null : member.total
        const selected = member.memberId === memberId
        const name = member.deleted ? t('Deleted digital human') : member.name || t('Unknown member')
        return <button key={member.memberId} type="button" aria-pressed={selected} onClick={() => setMember(selected ? undefined : member.memberId)}
          className={`grid min-h-9 w-full grid-cols-[minmax(0,1fr)_minmax(10%,30%)_auto] items-center gap-2 rounded-md px-2 text-left text-xs hover:bg-secondary ${selected ? 'bg-primary/10 font-medium text-primary' : ''}`}>
          <span className="break-words">{name}</span>
          <span aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-border-faint">{total > 0 && value != null && <span className="block h-full rounded-full bg-primary" style={{ width: `${100 * value / total}%` }} />}</span>
          <span className="min-w-24 text-right tabular-nums">{time ? formatWorkTime(value) : formatTokens(value)}{value != null && total > 0 && <span className="ml-2 text-muted-foreground">{share(value)}</span>}</span>
          {note && <span className="col-span-full -mt-1 text-[11px] text-muted-foreground">{note}</span>}
        </button>
      })}
      {page?.moreContributors && <p className="text-xs text-muted-foreground">{memberId ? t('Showing the top 20 members and your selection.') : t('Showing the top 20 members. All members are included in the activity list.')}</p>}
    </div>}
    {!result.stale && page && !page.rows.length && <p className="py-2 text-xs text-muted-foreground">{t('No matching activity in this period')}</p>}
    {!result.stale && page && <ActivityList rows={page.rows} withinWork onActivity={onActivity} />}
    {page && result.stale && !result.failed && <UsageSkeleton />}
    {!result.stale && page?.nextCursor && <button type="button" className={usageButton} disabled={result.loading || result.moreLoading || result.failed} onClick={() => void result.morePage()}>{result.moreFailed ? t('Retry') : t('Load more')}</button>}
  </div>
})

function WorkItem({ row, query, revision, onActivity, active, toggle, partial, share, t }: Props & {
  row: WorkRow; revision: number; active: boolean; toggle: () => void; partial: boolean; share?: string
  t: ReturnType<typeof useTranslation>['t']
}) {
  const panel = useId()
  const [details, setDetails] = useState<WorkTotals>()
  const totals = active ? details : undefined
  const usage = totals?.total ?? row
  const workMs = totals?.workMs ?? row.workMs
  const changed = usage.total !== row.total || usage.coverage !== row.coverage || usage.estimated !== row.estimated || workMs !== row.workMs
  const time = query.metric === 'workMs'
  const { title, context } = activityHeading(row.label, t, true)
  const tokens = formatTokens(usage.coverage === 'none' ? null : usage.total)
  const quality = usageQualityLabel(usage, t)
  const parts = [context, !time && quality, !changed && row.members > 1 && t('{{n}} members', { n: formatInteger(row.members) }),
    !changed && row.activities > 1 && t('{{n}} activities', { n: formatInteger(row.activities) })].filter(Boolean).join(' · ')
  return <li>
    <button type="button" aria-expanded={active} aria-controls={active ? panel : undefined} onClick={toggle}
      className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 rounded-lg py-3 text-left hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary sm:px-2">
      {active ? <ChevronDown size={15} className="text-primary" /> : <ChevronRight size={15} className="text-muted-foreground" />}
      <span className={`line-clamp-2 break-words text-sm font-medium ${active ? 'text-primary' : ''}`} title={title}>{title}</span>
      <span className="text-right text-sm font-medium tabular-nums">{time ? formatWorkTime(workMs) : <>{tokens} <span className="text-xs font-normal text-muted-foreground">{t('tokens', { context: 'usage' })}</span></>}
        {!changed && share && <span className="ml-2 inline-block min-w-12 text-xs font-normal text-muted-foreground">{share}</span>}
      </span>
      <span className="col-span-2 col-start-2 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
        {parts && <span className="min-w-0 break-words">{parts}</span>}
        {!changed && <span className="shrink-0">{parts && '· '}{formatUsageTime(row.lastAt)}</span>}
        <span className="ml-auto hidden sm:inline">{time ? [t('{{n}} tokens', { n: tokens }), quality].filter(Boolean).join(' · ') : formatWorkTime(workMs)}</span>
      </span>
    </button>
    {active && <div id={panel}><WorkActivities row={row} query={query} revision={revision} onActivity={onActivity} partial={partial} onTotals={setDetails} /></div>}
  </li>
}

export function UsageWork({ query, onActivity }: Props) {
  const { t } = useTranslation()
  const [opened, setOpened] = useState<string>()
  useSyncExternalStore(subscribeUsageChats, usageChatRevision)
  const { result, revision } = useWorkPage(query)
  const { page } = result
  const share = tokenShareFormatter(page?.total.total ?? 0)
  const partial = query.metric !== 'workMs' && page?.total.coverage === 'partial' && page.total.total > 0
  return <section aria-label={t('Usage by work')} aria-busy={result.loading}>
    {result.failed && <UsageReadError retry={result.reload} />}
    {!page && !result.failed && <UsageSkeleton />}
    {page && !result.stale && <>
      {!page.rows.length && <p className="py-4 text-sm text-muted-foreground">{t('No matching activity in this period')}</p>}
      {partial && <p className="text-xs text-muted-foreground">{t('Percentages are based on recorded tokens only.')}</p>}
      <ul className="divide-y divide-border-faint">{page.rows.map(row => <WorkItem key={row.workId} row={{ ...row, label: currentUsageLabel(row.label, result.chatRevision) }} query={query} t={t}
        revision={revision} onActivity={onActivity} active={opened === row.workId} partial={partial}
        toggle={() => setOpened(opened === row.workId ? undefined : row.workId)}
        share={query.metric !== 'workMs' && row.coverage !== 'none' && page.total.total > 0 ? share(row.total) : undefined} />)}</ul>
      {page.nextCursor && <button type="button" className={usageButton} disabled={result.loading || result.moreLoading || result.failed} onClick={() => void result.morePage()}>{result.moreFailed ? t('Retry') : t('Load more')}</button>}
    </>}
  </section>
}
