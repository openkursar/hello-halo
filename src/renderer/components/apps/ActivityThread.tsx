import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AlertCircle, ArrowUpRight, ChevronDown, Loader2 } from 'lucide-react'
import { useAppsStore } from '../../stores/apps.store'
import { useAppsPageStore } from '../../stores/apps-page.store'
import { usePeopleViewStore } from '../../stores/people-view.store'
import { useTranslation } from '../../i18n'
import { api } from '../../api'
import { ActivityEntryCard, QuietRunRow } from './ActivityEntryCard'
import { useActivityRuns } from './useActivityRuns'
import { ActivitySource } from './ActivitySource'
import { EscalationCard } from './EscalationCard'
import { BlockedCard } from './BlockedCard'
import { RunsSummaryBand } from './RunsSummaryBand'
import { activitySourceKind, isPendingDecision } from '../../utils/people-model'
import { PersonTeamWork } from './PersonTeamWork'
import { RunningSince } from './RunningSince'

export function ActivityThread({ appId }: { appId: string }) {
  const { t } = useTranslation()
  const entries = useAppsStore(state => state.activityEntries[appId]) ?? []
  const pending = useAppsStore(state => state.pendingEntries[appId]) ?? []
  const state = useAppsStore(store => store.appStates[appId])
  const pendingHasMore = useAppsStore(store => store.pendingHasMore[appId])
  const [pendingLoading, setPendingLoading] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [stopError, setStopError] = useState(false)
  const runHistory = useActivityRuns(appId)
  const moreEntries = useAppsStore(store => store.activityHasMore[appId])
  const failed = useAppsStore(store => store.activityErrors[appId])
  const focusEntry = usePeopleViewStore(view => view.focusEntry)
  const [focusError, setFocusError] = useState(false)
  const [source, setSource] = useState('all')
  const [initialLoading, setInitialLoading] = useState(true)
  const [historySnapshot, setHistorySnapshot] = useState<string[] | null>(null)
  // The entry a notification/task-panel click deep-linked to: pulled to the
  // front of the visible slice and scrolled into view below. The card itself
  // is always open now, so this no longer toggles anything.
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [pendingLimit, setPendingLimit] = useState(5)
  const [loading, setLoading] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const refresh = () => Promise.all([useAppsStore.getState().loadActivity(appId), useAppsStore.getState().loadPending(appId), useAppsStore.getState().loadAppState(appId)])
  useEffect(() => {
    let disposed = false
    setInitialLoading(true); setHistorySnapshot(null); setFocusedId(null); setPendingLimit(5)
    void refresh().finally(() => { if (!disposed) setInitialLoading(false) })
    const off = api.onAppEscalationResolved(event => {
      const payload = event as { appId?: string }
      if (payload.appId === appId) void refresh()
    })
    return () => { disposed = true; off() }
  }, [appId])
  useEffect(() => {
    if (!focusEntry || focusEntry.appId !== appId) return
    let disposed = false
    setFocusError(false)
    setHistorySnapshot(null); setSource('all')
    void api.appGetActivityEntry(appId, focusEntry.entryId).then(result => {
      if (disposed) return
      if (!result.success || !result.data) throw new Error(result.error ?? 'Requested record unavailable')
      useAppsStore.getState().handleNewActivityEntry(appId, result.data)
      setFocusedId(focusEntry.entryId)
      requestAnimationFrame(() => {
        const target = document.getElementById(`activity-${focusEntry.entryId}`)
        target?.scrollIntoView({ block: 'center' })
        target?.focus({ preventScroll: true })
        usePeopleViewStore.setState({ focusEntry: null })
      })
    }).catch(error => {
      if (!disposed) { console.warn('[ActivityThread] Requested activity unavailable', { appId, entryId: focusEntry.entryId, error }); setFocusError(true) }
    })
    return () => { disposed = true }
  }, [appId, focusEntry])
  useLayoutEffect(() => { if (scroll.current) scroll.current.scrollTop = usePeopleViewStore.getState().scrolls[`activity:${appId}`] ?? 0 }, [appId])
  const active = pending.filter(isPendingDecision)
  const visiblePending = active.slice(0, pendingLimit)
  const focusedPending = active.find(entry => entry.id === focusedId)
  if (focusedPending && !visiblePending.some(entry => entry.id === focusedPending.id)) visiblePending.unshift(focusedPending)
  const showRuns = source === 'all' || source === 'automation'
  const hasMore = moreEntries || (showRuns && runHistory.hasMore)
  const reported = new Set(entries.map(entry => entry.runId))
  const quiet = showRuns ? runHistory.runs.filter(run =>
    run.status === 'ok' && run.summary == null && !reported.has(run.runId)
  ) : []
  const timeline = [
    ...entries.filter(entry => !active.some(item => item.id === entry.id) && (source === 'all' || activitySourceKind(entry) === source))
      .map(entry => ({ id: entry.id, ts: entry.ts, entry })),
    ...quiet.map(run => ({ id: `run:${run.runId}`, ts: run.startedAt, run })),
  ].sort((a, b) => b.ts - a.ts)
  const visible = historySnapshot && new Set(historySnapshot)
  const history = visible ? timeline.filter(item => visible.has(item.id)) : timeline
  const newCount = timeline.length - history.length
  const busy = state?.status === 'running' || state?.status === 'queued'
  return <div ref={scroll} onScroll={event => { usePeopleViewStore.getState().saveScroll(`activity:${appId}`, event.currentTarget.scrollTop); if (event.currentTarget.scrollTop > 100) setHistorySnapshot(current => current ?? timeline.map(item => item.id)) }} className="h-full overflow-y-auto px-6 py-4 sm:px-10 sm:py-6">
    <div>
      <main className="min-w-0">
        <RunsSummaryBand appId={appId} runs={runHistory.runs.slice(0, 7)} />
        {focusError && <p role="alert" className="mb-4 text-sm text-halo-warning">{t('This activity is unavailable. Other work remains accessible.')}</p>}
        {initialLoading && <p role="status" className="mb-4 text-sm text-muted-foreground">{t('Loading work…')}</p>}
        {(failed || runHistory.failed) && <div role="alert" className="mb-5 rounded-lg border border-destructive/30 p-3 text-sm text-destructive">{t('Some work records could not be loaded.')} <button onClick={() => { void refresh(); void runHistory.reload() }} className="underline">{t('Retry')}</button></div>}
        <section className="mb-7" aria-label={t('Needs you')}><h2 className="mb-4 text-base font-medium">{t('Needs you')} <span className="ml-2 text-sm text-muted-foreground">{(state?.pendingDecisionCount ?? active.length) + (state?.blocked ? 1 : 0)}</span></h2>
          {state?.blocked && <div className="mb-3"><BlockedCard appId={appId} reason={state.blocked} message={state.lastError} onResumed={() => void refresh()} /></div>}
          {!active.length && !state?.blocked && !failed && !initialLoading && <p className="rounded-xl border border-dashed border-border-soft p-5 text-sm text-muted-foreground">{t('Nothing is waiting for you.')}</p>}
          {visiblePending.map(entry => <div key={entry.id} id={`activity-${entry.id}`} tabIndex={-1} className="mb-3 rounded-xl border border-border-soft border-l-[3px] border-l-halo-warning/60 p-4"><ActivitySource entry={entry} /><EscalationCard entry={entry} appId={appId} onResolved={() => { setFocusedId(null); setHistorySnapshot(null); void refresh() }} /></div>)}
          {(active.length > pendingLimit || pendingHasMore) && <button disabled={pendingLoading} onClick={async () => { if (active.length <= pendingLimit && pendingHasMore) { setPendingLoading(true); try { await useAppsStore.getState().loadMorePending(appId) } finally { setPendingLoading(false) } } setPendingLimit(value => value + 10) }} className="min-h-9 text-sm text-primary">{t('Show more requests')}</button>}
          {(state?.continuationCount ?? 0) > 0 && <p className="mt-3 flex items-start gap-2 text-xs text-primary"><AlertCircle size={14} className="shrink-0" />{t('{{count}} answered requests are waiting to continue', { count: state!.continuationCount })}</p>}
        </section>
        {busy && <section className="mb-7 rounded-xl border border-primary/25 bg-primary/5 p-4"><h2 className="flex items-center gap-2 text-sm font-medium"><Loader2 size={16} className="animate-spin" />{state?.status === 'queued' ? t('Independent execution queued') : t('Independent execution in progress')}</h2>{state?.status === 'running' && state.runningAtMs != null && <RunningSince startedAt={state.runningAtMs} />}{state?.nextRunAtMs ? <p className="mt-1 text-xs text-muted-foreground">{t('Scheduled runs that come due meanwhile are skipped.')}</p> : null}{state?.runningRunId && state.runningSessionKey && <button onClick={() => useAppsPageStore.getState().openSessionDetail(appId, state.runningRunId!, state.runningSessionKey!)} className="mt-3 flex min-h-8 items-center gap-1 text-xs text-primary">{t('View process')}<ArrowUpRight size={13} /></button>}{state?.runningRunId && state.status === 'running' && <button disabled={stopping} onClick={async () => { setStopping(true); setStopError(false); try { const result = await api.appStopRun(appId, state.runningRunId!); if (!result.success) throw new Error(result.error ?? 'Stop rejected'); await refresh() } catch (error) { console.warn('[ActivityThread] Could not stop current execution', { appId, runId: state.runningRunId, error }); setStopError(true) } finally { setStopping(false) } }} className="mt-2 min-h-8 text-xs text-muted-foreground disabled:opacity-50">{t('Stop this execution')}</button>}{stopError && <p role="alert" className="mt-2 text-xs text-destructive">{t('Could not stop this execution. Please try again.')}</p>}</section>}
        <PersonTeamWork appId={appId} />
        <section><div className="mb-5 flex flex-wrap items-center justify-between gap-3"><h2 className="text-base font-medium">{t('Recent activity')}</h2><div className="relative"><select aria-label={t('Activity source')} value={source} onChange={event => { setSource(event.target.value); setHistorySnapshot(null) }} className="min-h-9 appearance-none rounded-lg border border-border bg-background pl-3 pr-9 text-xs"><option value="all">{t('All sources')}</option><option value="team">{t('Teams')}</option><option value="automation">{t('Independent executions')}</option><option value="chat">{t('Conversations')}</option><option value="upgrade">{t('Version updates')}</option><option value="unknown">{t('Unknown source')}</option></select><ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" /></div></div>
          {newCount > 0 && <button onClick={() => setHistorySnapshot(null)} className="mb-4 min-h-9 rounded-lg border border-primary/20 px-3 text-xs text-primary">{t('Show {{count}} new updates', { count: newCount })}</button>}
          {!initialLoading && !runHistory.loading && !history.length && !failed && !runHistory.failed && <p className="py-5 text-sm text-muted-foreground">{t('No activity to display.')}</p>}
          {history.length > 0 && <div className="relative">
            <div className="timeline-rail absolute left-[9px] top-3 bottom-0 pointer-events-none" aria-hidden />
            {history.map((item, index) => 'run' in item
              ? <QuietRunRow key={item.id} run={item.run} />
              : <ActivityEntryCard key={item.id} entry={item.entry} appId={appId} isLast={index === history.length - 1 && !hasMore} />)}
          </div>}
          {hasMore && <button disabled={loading || runHistory.loading} onClick={async () => { setLoading(true); try { await Promise.all([useAppsStore.getState().loadMoreActivity(appId), showRuns && runHistory.loadMore()]); setHistorySnapshot(null) } finally { setLoading(false) } }} className="min-h-10 w-full rounded-lg border border-border text-sm disabled:opacity-50">{loading ? t('Loading…') : t('Load more activity')}</button>}
        </section>
      </main>
    </div>
  </div>
}
