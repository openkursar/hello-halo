import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { backFromUsageOverlay } from './usage-overlay'
import { dimensionLabel } from './usage-labels'
import { isRemoteClient } from '../../api/transport'
import { AlertTriangle, ArrowRight } from 'lucide-react'
import type { ActivityStatusFilter, DrillTarget, UsageQuery, UsageSummary } from '../../../shared/types/usage'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { formatInteger, formatTokens, formatUsageDate, formatUsageDay, formatUsagePeriod, formatUsageTime } from '../../lib/usage-format'
import { useUsageStore, type UsagePosition, type UsageTab, type UsageTeamLabel } from '../../stores/usage.store'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/Popover'
import { UsageActivities } from './UsageActivities'
import { UsageBreakdowns, UsageTools } from './UsageBreakdowns'
import { UsageActivityDetail, UsageDrilldown } from './UsageDetails'
import { type ChangeQuery, hasUsageFilters, UsagePeriodFilters, UsageScopeFilters } from './UsageFilters'
import { EmptyUsage, PreviousUsage, UsageMetrics, UsageReadError, UsageSkeleton, UsageStatusNotice, usageLink } from './UsageParts'
import { useUsageQuery, useUsageRevision } from './useUsageQuery'

function Coverage({ summary, localOnly }: { summary: UsageSummary; localOnly: boolean }) {
  const { t } = useTranslation()
  const firstGap = summary.gaps[0]
  const firstDay = firstGap ? new Date(firstGap.from).toDateString() : undefined
  const truncated = summary.gapCount > summary.gaps.length
  const oneDay = firstGap && !truncated && summary.gaps.every(gap => new Date(gap.from).toDateString() === firstDay && new Date(gap.to - 1).toDateString() === firstDay)
  const gapLabel = (reason: string) => {
    switch (reason) {
      case 'unclean_shutdown': case 'crash': return t("App didn't exit normally")
      case 'queue_full': case 'queue_overflow': return t('Recording queue was full')
      case 'db_reset': case 'database_reset': return t('Database was reset')
      default: return t('Unrecognized source')
    }
  }
  return <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground">
    {summary.recordingStartedAt != null && <span>{t('Recording since {{date}}', { date: formatUsageDate(summary.recordingStartedAt, true) })}</span>}
    {summary.tokens.estimated > 0 && <span>· {t('Partly estimated')}</span>}
    {summary.tokens.coverage === 'partial' && <span>· {t("Some model services didn't report usage")}</span>}
    {localOnly && <span>· {t('Only work run on this computer')}</span>}
    {firstGap && <Popover>
      <PopoverTrigger className={`${usageLink} text-xs`}>{oneDay
        ? summary.gaps.length === 1 ? t('{{date}}: one recording gap', { date: formatUsageDate(firstGap.from) }) : t('{{date}}: {{n}} recording gaps', { date: formatUsageDate(firstGap.from), n: formatInteger(summary.gaps.length) })
        : summary.gapCount === 1 ? t('One recording gap in this period') : t('{{n}} recording gaps in this period', { n: formatInteger(summary.gapCount) })} ›</PopoverTrigger>
      <PopoverContent className="max-h-[60dvh] w-72 max-w-[calc(100vw-1rem)] overflow-y-auto p-3">
        <h3 className="text-xs font-semibold">{t('Recording gaps')}</h3>
        {truncated && <p className="text-xs text-muted-foreground">{t('Showing {{shown}} of {{total}} gaps', { shown: formatInteger(summary.gaps.length), total: formatInteger(summary.gapCount) })}</p>}
        <ul className="divide-y divide-border-faint text-xs">{summary.gaps.map((gap, index) => <li key={index} className="space-y-0.5 py-2"><p>{formatUsageTime(gap.from)} – {formatUsageTime(gap.to)}</p><p className="text-muted-foreground">{gapLabel(gap.reason)}</p></li>)}</ul>
      </PopoverContent>
    </Popover>}
  </div>
}

type Drill = { target: DrillTarget; title: string }

function UsageAnomalies({ query, revision, onDrill, onPerson }: { query: UsageQuery; revision: number; onDrill: (value: Drill) => void; onPerson: (id: string, status?: ActivityStatusFilter) => void }) {
  const { t } = useTranslation()
  const result = useUsageQuery('Read usage anomalies', JSON.stringify(query), () => api.usageGetAnomalies(query), { revision, context: query })
  if (!result.data?.length && !result.failed) return null
  return <div className="space-y-2">
    {result.failed && <UsageReadError retry={result.reload} />}
    {result.stale && result.context && !!result.data?.length && <PreviousUsage query={result.context} />}
    {result.data?.slice(0, 3).map((row, index) => {
      const surge = row.type === 'token_surge'
      const date = surge ? formatUsageDay(row.day) : undefined
      const deleted = !!(surge ? row.target.deleted : row.deleted)
      const name = surge ? dimensionLabel(row.target.by, row.target.key, row.target.name, deleted, t) : dimensionLabel('app', row.appId, row.name, deleted, t)
      const heading = surge ? t('{{name}} used notably more on {{date}}', { name, date }) : t('{{name}} failed {{n}} runs in a row', { name, n: formatInteger(row.count) })
      return <article key={index} className={`flex gap-2 rounded-xl border border-halo-warning/30 bg-halo-warning/5 px-4 py-3 ${result.stale ? 'opacity-60' : ''}`}>
        <AlertTriangle size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-halo-warning" />
        <div className="min-w-0 text-sm"><h3 className="break-words font-medium">{heading}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{surge ? t('{{value}} that day — more than twice what it used on 95% of days in the last 28, and over 10K more.', { value: formatTokens(row.value) }) : t('Most recent: {{time}}.', { time: formatUsageTime(row.lastAt) })}</p>
          {!deleted && <button type="button" disabled={result.stale} className={`${usageLink} mt-1 inline-flex items-center gap-1 text-xs disabled:opacity-50`} onClick={() => surge ? onDrill({ target: { by: row.target.by, key: row.target.key, day: row.day }, title: heading }) : onPerson(row.appId, 'failed')}>
            {surge ? t("See that day's work") : t('See run records')}<ArrowRight size={13} aria-hidden="true" />
          </button>}
        </div>
      </article>
    })}
  </div>
}

type Workspace = {
  tab: UsageTab; setTab: (tab: UsageTab) => void
  onPerson: (id: string, status: ActivityStatusFilter, position: UsagePosition) => void
  onExportReady: (query: UsageQuery | null) => void
}

type DashboardProps = {
  query: UsageQuery; setQuery: (query: UsageQuery, team?: UsageTeamLabel) => void; person?: { initialStatus: ActivityStatusFilter; openFull: () => void }; workspace?: Workspace
}

export function UsageDashboard(props: DashboardProps) {
  const { revision, generation } = useUsageRevision()
  return <DashboardResults key={generation} {...props} revision={revision} />
}

function DashboardResults({ query, setQuery, person, workspace, revision }: DashboardProps & { revision: number }) {
  const { t } = useTranslation()
  const [position] = useState<UsagePosition>(() => (workspace && useUsageStore.getState().position) ?? { status: 'all', breakdown: {}, activities: {}, tools: {} })
  const summary = useUsageQuery('Read usage summary', JSON.stringify(query), () => api.usageGetSummary(query), { revision, context: query })
  const status = useUsageQuery('Read recording status', 'recording', api.usageGetStatus, { revision })
  const [activityStatus, setActivityStatus] = useState<ActivityStatusFilter>(person?.initialStatus ?? position.status)
  const onPerson = (id: string, status: ActivityStatusFilter = 'all') => workspace?.onPerson(id, status, { ...position, status: activityStatus })
  const [activity, setActivity] = useState<string | null>(null)
  const [drill, setDrill] = useState<Drill | null>(null)
  const overlayKey = useId()
  const hasOverlay = Boolean(activity || drill)
  useEffect(() => {
    if (!hasOverlay || !isRemoteClient()) return
    const addEntry = () => history.pushState({ ...history.state, haloUsageOverlay: overlayKey }, '')
    addEntry()
    const back = () => {
      if (history.state?.haloUsageOverlay === overlayKey) return
      if (backFromUsageOverlay() > 1) addEntry()
    }
    window.addEventListener('popstate', back)
    return () => {
      window.removeEventListener('popstate', back)
      if (history.state?.haloUsageOverlay === overlayKey) history.back()
    }
  }, [hasOverlay, overlayKey])
  const activityAnchor = useRef<HTMLElement>(null)
  const onChange: ChangeQuery = (patch, team) => setQuery({ ...query, ...patch }, team)
  const clear = () => onChange({ source: undefined, workspaceIds: undefined, teamIds: undefined, models: undefined, ...(!person ? { appIds: undefined } : {}) })
  const filterActive = hasUsageFilters(query, !!person)
  const failed = summary.failed || status.failed || status.data?.recording === 'error'
  const canExport = !failed && !summary.stale && status.data?.recording === 'on' && !status.data.rebuilding
  const onExportReady = workspace?.onExportReady
  useLayoutEffect(() => { onExportReady?.(canExport ? query : null) }, [canExport, query, onExportReady])
  const displayed = summary.context ?? query
  const freshEmpty = summary.data && summary.data.recordingStartedAt === null && !failed && !status.data?.rebuilding && status.data?.recording !== 'disabled_newer_db'
  const showSections = summary.data && !freshEmpty
  return <div className="space-y-5">
    <div className="flex flex-wrap items-center gap-2">
      <UsagePeriodFilters query={query} summary={summary.loading || summary.stale ? undefined : summary.data} onChange={onChange} person={!!person} />
      {!person && <UsageScopeFilters query={query} onChange={onChange} onClear={clear} />}
    </div>
    {failed && <UsageReadError retry={() => { summary.reload(); status.reload() }} />}
    <UsageStatusNotice status={status.data} />
    {!summary.data && <UsageSkeleton cards />}
    {freshEmpty && <EmptyUsage />}
    {showSections && <>
      {summary.stale && <PreviousUsage query={displayed} period={formatUsagePeriod(summary.data!.range, displayed.period)} />}
      <div className={`space-y-3 ${summary.stale ? 'opacity-60' : ''}`} aria-busy={summary.loading}>
        {!person && <Coverage summary={summary.data!} localOnly={!!displayed.teamIds?.length} />}
        <UsageMetrics summary={summary.data!} period={displayed.period} offset={displayed.offset} onFailed={summary.stale ? undefined : () => {
          setActivityStatus('failed')
          activityAnchor.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
        }} />
        {person && <p className="text-sm text-muted-foreground">{summary.data!.decisions ? t('You were asked to decide {{n}} times', { n: formatInteger(summary.data!.decisions) }) : t('No decisions needed from you this period')}</p>}
      </div>
      {person && <section><h2 className="mb-2 text-base font-medium">{t('Tools & skills')}</h2><UsageTools query={query} revision={revision} onDrill={(target, title) => setDrill({ target, title })} /></section>}
      {workspace && <>
        <UsageAnomalies query={query} revision={revision} onDrill={setDrill} onPerson={onPerson} />
        <UsageBreakdowns tab={workspace.tab} setTab={workspace.setTab} onPerson={onPerson} position={position} query={query} revision={revision} onChange={onChange} onDrill={(target, title) => setDrill({ target, title })} />
      </>}
      <UsageActivities bookmark={workspace && position.activities} query={query} revision={revision} status={activityStatus} onStatus={setActivityStatus} onActivity={setActivity} onClear={filterActive || activityStatus !== 'all' ? () => { clear(); setActivityStatus('all') } : undefined} anchor={activityAnchor} />
    </>}
    {person && <button type="button" onClick={person.openFull} className={`${usageLink} inline-flex items-center gap-1 text-sm`}>{t('View in full statistics')}<ArrowRight size={14} aria-hidden="true" /></button>}
    {drill && <UsageDrilldown query={query} {...drill} close={() => setDrill(null)} onActivity={setActivity} />}
    {activity && <UsageActivityDetail key={activity} activityId={activity} close={() => setActivity(null)} />}
  </div>
}
