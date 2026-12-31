import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useUsagePage, useUsageQuery } from '../../hooks/useUsageQuery'
import { currentUsageLabel, subscribeUsageChats, subscribeUsageReset, usageChatRevision, usageGeneration } from '../../lib/usage-changes'
import { nativeChatAppId } from '../../../shared/apps/im-keys'
import { useAppStore } from '../../stores/app.store'
import { useAppsStore } from '../../stores/apps.store'
import { useAppsPageStore } from '../../stores/apps-page.store'
import { navigateToAppChat, navigateToConversation } from '../../utils/conversation-navigation'
import type { ReactNode } from 'react'
import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import type { ActivityDetail, DetailQuery, DrillTarget, UsageQuery } from '../../../shared/types/usage'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { formatInteger, formatModelCalls, formatTokens, formatUsageTime, formatWorkTime } from '../../lib/usage-format'
import { LineChanges, UsageReadError, UsageSkeleton, usageButton, usageLink, usageSelect } from './UsageParts'
import { activityHeading, inputSourceLabel } from './usage-labels'
import { SelectedAction, UsageActivityActions, type ActionFocus } from './UsageActivityActions'
import { SelectedInputSource, type InputFocus } from './UsageInputComposition'
import { UsageActivityLine } from './UsageActivityLine'
import { ActivityStatus, UsageActivitySummary } from './UsageActivitySummary'
import { UsageRequests } from './UsageRequests'
import type { ActivityTokens } from './UsageActivities'

type ActivityFocus = InputFocus | ActionFocus | { by: 'model'; title: string; tokens: number | null; estimated?: number }

export type ActivitySelection = Pick<DetailQuery, 'activityId' | 'requestId' | 'attempt'> & {
  knownTokens?: ActivityTokens; requestLabel?: string; bucket?: string; focus?: ActivityFocus
}

type DetailSelection = Omit<DetailQuery, 'activityId'> & { page: number; requestLabel?: string; focus?: ActivityFocus }

function UsageDialog({ title, subtitle, headerEnd, variant, children, close }: {
  title: string; subtitle?: string; headerEnd?: ReactNode; variant?: 'activity' | 'drawer'; children: ReactNode; close: () => void
}) {
  const { t } = useTranslation()
  const activity = variant === 'activity'
  const layout = variant === 'drawer' ? 'sm:inset-y-0 sm:left-auto sm:right-0 sm:m-0 sm:h-full sm:max-h-none sm:w-[420px] sm:rounded-none'
    : activity ? 'max-h-[95dvh] sm:inset-0 sm:!m-auto sm:max-h-[calc(100dvh-4rem)] sm:w-[calc(100%-3rem)] sm:max-w-[784px] sm:rounded-[20px]'
      : 'sm:inset-0 sm:!m-auto sm:max-h-[85dvh] sm:max-w-[640px] sm:rounded-2xl'
  const id = useId()
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog?.isConnected) return
    const trigger = document.activeElement
    dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [])
  return <dialog ref={ref} data-usage-dialog="" aria-labelledby={id} onCancel={event => { event.preventDefault(); event.stopPropagation(); close() }} onClose={event => { if (!event.currentTarget.open) close() }} onClick={event => { if (event.target === event.currentTarget) close() }} className={`fixed inset-x-0 bottom-0 top-auto m-0 w-full max-w-none overflow-y-auto overscroll-contain rounded-t-2xl bg-card text-foreground shadow-pop backdrop:bg-background/70 ${activity ? 'scroll-pt-24' : 'max-h-[90dvh] border border-border'} ${layout}`}>
    <div className={activity ? 'px-5 sm:px-8' : 'min-h-full'} onClick={event => event.stopPropagation()}>
      <header className={`sticky top-0 z-10 bg-card ${activity ? '-mx-5 border-b border-border-soft px-5 pb-3 pt-4 sm:-mx-8 sm:px-8' : 'px-4 pb-2 pt-2 sm:px-6 sm:pt-4'}`}>
        {!activity && <div className="mx-auto mb-2 h-1 w-8 rounded-full bg-border sm:hidden" aria-hidden="true" />}
        <div className="flex items-center gap-2">
          <h2 id={id} className={`min-w-0 break-words font-semibold ${activity ? 'line-clamp-2 text-[17px] sm:text-lg' : 'flex-1 text-base'}`} title={title}>{title}</h2>
          {headerEnd}
          <button type="button" autoFocus onClick={close} aria-label={t('Close')} className={`${usageButton} -mr-2 ml-auto shrink-0 text-muted-foreground`}><X size={18} aria-hidden="true" /></button>
        </div>
        {subtitle && <p className="mt-0.5 break-words text-[13px] text-muted-foreground">{subtitle}</p>}
      </header>
      <div className={activity ? 'space-y-5 pb-6' : 'space-y-5 px-4 pb-6 pt-2 sm:px-6'}>{children}</div>
    </div>
  </dialog>
}

function OriginalActivity({ link }: { link: NonNullable<ActivityDetail['link']> }) {
  const { t } = useTranslation()
  const target = link.target
  const appId = target && target.kind !== 'space' ? target.appId : null
  const app = useAppsStore(state => appId ? state.apps.find(item => item.id === appId) : undefined)
  if (!target) return null
  if (!link.exists) return <p className="text-xs text-muted-foreground">{t('The original record was deleted; only statistics remain')}</p>
  const appSpace = app?.spaceId
  if (target.kind === 'app-chat' && (!appSpace || nativeChatAppId(link.conversationId) !== target.appId)) return null
  return <button type="button" className={`${usageLink} text-xs`} onClick={() => {
    if (target.kind === 'space') navigateToConversation(target.spaceId, link.conversationId)
    else if (target.kind === 'app-chat' && appSpace) navigateToAppChat(appSpace, target.appId, link.conversationId)
    else if (target.kind === 'run') {
      const page = useAppsPageStore.getState()
      page.setCurrentTab('my-digital-humans')
      page.openSessionDetail(target.appId, target.runId)
      useAppStore.getState().navigate('apps')
    }
  }}>{target.kind === 'run' ? t('Open run details') : t('Open original conversation')} →</button>
}

function canMergeCall(detail: ActivityDetail, selection: DetailSelection) {
  const { attempts, counts, tokens } = detail
  const call = attempts[0]
  return !selection.requestId && !selection.executionId && !selection.cursor && !selection.focus &&
    !detail.archived && !detail.truncated && !detail.previousCursor && !detail.nextCursor && !detail.reconciliation && !detail.unlinkedAttempts &&
    counts.requests === 1 && counts.attempts === 1 && counts.retries === 0 && attempts.length === 1 && call.attempt === 1 &&
    call.total === tokens.total && call.coverage === tokens.coverage && call.estimated === tokens.estimated
}

function CallHeading({ detail, merged, model }: { detail: ActivityDetail; merged: boolean; model?: string }) {
  const { t } = useTranslation()
  const { requests, attempts: calls, retries, dispatches } = detail.counts
  const call = detail.attempts[0]
  const heading = formatModelCalls(calls, retries)
  return <div>
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="text-[15px] font-semibold sm:text-base">{heading}</h3>
      {detail.includingDelegates && <span className="text-xs text-muted-foreground">{detail.row.label.feature === 'code_review' ? t('Lead reviewer only') : t('Excluding collaborators')}</span>}
      {model && <span className="min-w-0 break-words text-sm text-muted-foreground">{model}</span>}
      {merged && call.accountSwitches > 0 && <span className="text-xs text-muted-foreground">{t('Switched account {{n}} time(s)', { n: formatInteger(call.accountSwitches) })}</span>}
      {merged && call.outcome !== detail.row.status && <ActivityStatus status={call.outcome} />}
      {merged && call.durationMs != null && <span className="ml-auto text-sm text-muted-foreground">{formatWorkTime(call.durationMs)}</span>}
    </div>
    {(requests !== calls || dispatches > 0 && dispatches !== calls) && <p className="mt-1 text-xs text-muted-foreground">{requests === 1 ? t('1 request') : t('{{n}} requests', { n: formatInteger(requests) })}
      {dispatches > 0 && <> · {t('{{n}} sends', { n: formatInteger(dispatches) })}</>}
    </p>}
    {!!detail.unlinkedAttempts && <p className="mt-1 text-xs text-halo-warning">{t('No matching send for {{n}} attempts. Usage may be incomplete.', { n: formatInteger(detail.unlinkedAttempts) })}</p>}
  </div>
}

function ActivityBody({ detail, selection, knownTokens, bucket, hideOriginal, paging }: {
  detail: ActivityDetail; selection: DetailSelection; knownTokens?: ActivityTokens; bucket?: string; hideOriginal?: boolean; paging: ReactNode
}) {
  const { requestId, attempt, executionId, focus } = selection
  const { t } = useTranslation()
  const { attempts, files, decisions, reconciliation, archived, row, link } = detail
  const action = focus && focus.by !== 'input' && focus.by !== 'model' ? focus : undefined
  const merged = canMergeCall(detail, selection)
  const model = attempts[0]?.model
  const singleModel = !requestId && !archived && !!model && attempts.length === detail.counts.attempts && attempts.every(item =>
    item.model === model && item.dispatchDetails.every(send => send.model === model))
  const showLink = !hideOriginal && link && !row.label.appDeleted && !row.label.teamDeleted && !row.label.workspaceDeleted
  const mergedModel = merged && attempts[0].dispatchDetails.some(send => send.model !== model) ? t('Multiple models') : model || t('Unknown model')
  const heading = <CallHeading detail={detail} merged={merged} model={merged ? mergedModel : singleModel ? model : undefined} />
  const summary = <UsageActivitySummary detail={detail} knownTokens={knownTokens} bucket={bucket}>
    {reconciliation && <p className="text-xs text-muted-foreground">{t('The engine reported {{n}} more in total than the per-call records', { n: formatTokens(reconciliation.reportedCumulative - reconciliation.detailSum) })}</p>}
    {!archived && detail.truncated && !detail.nextCursor && <p className="text-xs text-muted-foreground">{t('Some details are unavailable.')}</p>}
    {(files || decisions > 0 || showLink) && <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {files && <span><strong className="font-medium text-foreground">{t('File changes')}</strong> · {files.files === 0 ? t('None') : <><LineChanges lines={files} /> · {t('{{n}} files', { n: formatInteger(files.files) })}</>}</span>}
      {decisions > 0 && <span>{t('Decisions')} · {formatInteger(decisions)}</span>}
      {showLink && <div className="sm:ml-auto"><OriginalActivity link={link} /></div>}
    </div>}
    {requestId && heading}
    {requestId && paging}
  </UsageActivitySummary>
  const requests = <UsageRequests key={JSON.stringify([requestId, attempt, executionId, detail.previousCursor, detail.nextCursor])}
    attempts={attempts} requestId={requestId} selectedAttempt={attempt} showModel={!singleModel} showExecution={(detail.executions?.length ?? 0) > 1}
    merged={merged} singleCall={detail.counts.attempts === 1} input={focus?.by === 'input' ? focus : undefined} linkedTools={!merged && !requestId} />
  const actions = <UsageActivityActions detail={detail} requestId={requestId} executionId={executionId} action={action} />
  return <>
    {action && <SelectedAction action={action} detail={detail} />}
    {focus?.by === 'model' && <section className="flex flex-wrap items-baseline justify-between gap-2 break-words pt-4">
      <h3 className="min-w-0 font-semibold">{focus.title}</h3>
      <p className="text-sm">{focus.tokens == null ? t('No usage recorded') : t('This call in the selected period: {{n}} tokens', { n: formatInteger(focus.tokens) })}
        {!!focus.estimated && <span className="block text-xs text-muted-foreground">{t('Including {{n}} estimated', { n: formatInteger(focus.estimated) })}</span>}
      </p>
    </section>}
    {requestId ? <>
      {requests}
      {actions}
      {summary}
    </> : <>
      {summary}
      <section>
        {heading}
        {paging}
        {requests}
      </section>
      {actions}
    </>}
  </>
}

type ActivityDetailProps = ActivitySelection & { fallback?: ReactNode; hideOriginal?: boolean; close: () => void }

export function UsageActivityDetail(props: ActivityDetailProps) {
  const generation = useSyncExternalStore(subscribeUsageReset, usageGeneration, usageGeneration)
  const initial = useRef(generation)
  const retained = generation === initial.current
  return <ActivityDialog key={generation} {...props} knownTokens={retained ? props.knownTokens : undefined} focus={retained ? props.focus : undefined} />
}

function ActivityDialog({ activityId, requestId, attempt, requestLabel, focus, bucket, knownTokens, fallback, hideOriginal, close }: ActivityDetailProps) {
  const { t } = useTranslation()
  const [selection, setSelection] = useState<DetailSelection>({ page: 1, requestId, attempt, requestLabel, focus })
  const query: DetailQuery = { activityId, requestId: selection.requestId, attempt: selection.attempt, executionId: selection.executionId, cursor: selection.cursor }
  const result = useUsageQuery('Read activity detail', JSON.stringify(query), () => api.usageGetActivityDetail(query), { context: selection })
  const displayed = result.context ?? selection
  const { executionId } = displayed
  const { previousCursor: previous, nextCursor: next, executions, pageNumber: page = displayed.page, largestRequest, counts } = result.data ?? {}
  const canSelect = !displayed.requestId && executions && executions.length > 1
  const largest = !displayed.requestId && !executionId && counts && counts.attempts > 1 ? largestRequest : undefined
  const paging = (previous || next || canSelect || displayed.requestId || largest) && <div className="mt-2 flex flex-wrap items-center gap-2 text-xs" aria-busy={result.loading}>
    {displayed.requestId && <div className="flex w-full flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-muted-foreground">
      <span className="min-w-0 break-words">{displayed.requestLabel ?? t('Showing only the selected call')}</span>
      <button type="button" className={`${usageLink} min-h-8`} disabled={result.loading} onClick={() => setSelection({ page: 1 })}>{t('View all requests')}</button>
    </div>}
    {largest && <button type="button" disabled={result.loading} className={`${usageLink} min-h-8`} onClick={() => setSelection({
      page: 1, requestId: largest.requestId, attempt: largest.attempt, requestLabel: t('Showing only the highest-usage call'),
    })}>{t('Highest-usage call · {{n}} tokens', { n: formatInteger(largest.tokens) })}</button>}
    {canSelect && <select aria-label={t('Execution')} className={usageSelect} value={executionId ?? ''} disabled={result.loading}
      onChange={event => setSelection({ executionId: event.target.value || undefined, page: 1 })}>
      <option value="">{t('All executions')}</option>
      {executions.map(item => <option key={item.id} value={item.id}>{t('Execution {{n}}', { n: formatInteger(item.number) })}</option>)}
    </select>}
    {(previous || next) && <>
      <span aria-live="polite" className="mr-auto text-muted-foreground">{t('Details · Page {{n}}', { n: formatInteger(page) })}</span>
      <div className="ml-auto flex items-center gap-1">
        <button type="button" aria-label={t('Previous page')} className={usageButton} disabled={result.loading || !previous} onClick={() => previous && setSelection({ ...displayed, cursor: previous, page: page - 1 })}><ChevronLeft size={16} aria-hidden="true" className="sm:hidden" /><span className="hidden sm:inline">{t('Previous page')}</span></button>
        <button type="button" aria-label={t('Next page')} className={usageButton} disabled={result.loading || !next} onClick={() => next && setSelection({ ...displayed, cursor: next, page: page + 1 })}><ChevronRight size={16} aria-hidden="true" className="sm:hidden" /><span className="hidden sm:inline">{t('Next page')}</span></button>
      </div>
    </>}
    {result.failed && <UsageReadError retry={result.reload} />}
  </div>
  useSyncExternalStore(subscribeUsageChats, usageChatRevision)
  const row = result.data?.row
  const label = row && currentUsageLabel(row.label, result.chatRevision)
  const sampledAt = result.data?.split?.sampledAt
  const { title, context } = label ? activityHeading(label, t) : { title: t('Activity details'), context: undefined }
  const time = row && row.endedAt != null && Math.floor(row.startedAt / 60000) !== Math.floor(row.endedAt / 60000)
    ? `${formatUsageTime(row.startedAt)} – ${formatUsageTime(row.endedAt)}` : row && formatUsageTime(row.startedAt)
  const subtitle = row ? [context, time,
    row.status === 'running' && sampledAt != null ? t('As of {{time}}', { time: formatUsageTime(sampledAt) }) : null].filter(Boolean).join(' · ') : undefined
  return <UsageDialog variant="activity" close={close} title={title} subtitle={subtitle} headerEnd={row && <span className="ml-2 shrink-0 sm:ml-4"><ActivityStatus status={row.status} /></span>}>
    {result.data === undefined && knownTokens && <p className="text-sm">{t('{{n}} tokens', { n: formatInteger(knownTokens.tokens) })}
      {!!knownTokens.estimated && <> · {t('Including {{n}} estimated', { n: formatInteger(knownTokens.estimated) })}</>}
    </p>}
    {result.failed && (!result.data || !paging) && <UsageReadError retry={result.reload} />}
    {result.loading && !result.data && <UsageSkeleton />}
    {!result.data && !result.loading && displayed.focus?.by === 'input' && <SelectedInputSource focus={displayed.focus} />}
    {result.data === null && !result.loading && (fallback ?? <p className="text-sm text-muted-foreground">{t('This activity is no longer available.')}</p>)}
    {result.data && <ActivityBody detail={result.data} selection={displayed} knownTokens={knownTokens} bucket={bucket} hideOriginal={hideOriginal || label?.chatDeleted} paging={paging} />}
  </UsageDialog>
}

export function UsageDrilldown({ query, target, title, close, onActivity }: { query: UsageQuery; target: DrillTarget; title: string; close: () => void; onActivity: (detail: ActivitySelection) => void }) {
  const { t } = useTranslation()
  const result = useUsagePage('Read usage records', JSON.stringify([query, target]), cursor => api.usageGetFactList({ ...query, target, cursor }))
  useSyncExternalStore(subscribeUsageChats, usageChatRevision)
  const daily = 'day' in target
  const input = target.by === 'input'
  const subtitle = input ? t('Requests carrying this source · estimated tokens')
    : daily ? t('Work time and tokens on this day') : target.by === 'model' ? t('Requests to this model · tokens in the selected period')
      : target.by === 'skill' ? t('Skill loads and their originating requests') : t('Tool calls and their originating requests')
  return <UsageDialog title={title} close={close} subtitle={subtitle} variant={target.by !== 'tool' && target.by !== 'mcp' ? 'drawer' : undefined}>
    {result.failed && <UsageReadError retry={result.reload} />}
    {result.loading && !result.page && <UsageSkeleton />}
    {!result.loading && !result.failed && result.page?.rows.length === 0 && <p className="text-sm text-muted-foreground">{target.by === 'input' ? t('No request details remain for this source in the selected period.') : t('Nothing matches in this period')}</p>}
    <ul className="divide-y divide-border-faint">{result.page?.rows.map((row, index) => {
      const { activityId, requestId, attempt, tokens, durationMs } = row
      const open = activityId ? () => onActivity({ activityId, requestId, attempt: requestId ? attempt : undefined,
        ...(daily ? { bucket: target.day, knownTokens: tokens == null ? undefined : { tokens, estimated: row.estimated } }
          : { focus: input ? { ...target, title, tokens } : target.by === 'model' ? { by: 'model', title, tokens, estimated: row.estimated }
            : { by: target.by, title, server: target.server, label: row.label, requestId, attempt, durationMs, outcome: row.outcome, occurredAt: row.occurredAt } }),
      }) : undefined
      return <UsageActivityLine key={index} label={row.activityLabel && currentUsageLabel(row.activityLabel, result.chatRevision)} fallback={input ? inputSourceLabel(row.label, t) : row.label}
        at={row.occurredAt} precise status={<ActivityStatus status={row.outcome} />} onOpen={open} disabled={result.stale}
        metrics={<>
          {attempt != null && attempt > 1 && <span className="text-halo-warning">{t('Retry {{n}}', { n: formatInteger(attempt - 1) })}</span>}
          {tokens != null && <span className="min-w-0 break-words font-medium">{input ? t('≈ {{n}} tokens', { n: formatInteger(tokens) }) : t('{{n}} tokens', { n: formatTokens(tokens) })}
            {!!row.estimated && <span className="block text-[11px] font-normal text-muted-foreground">{t('Including {{n}} estimated', { n: formatTokens(row.estimated) })}</span>}
          </span>}
          {durationMs != null && <span className="text-muted-foreground">{daily ? t('Work: {{time}}', { time: formatWorkTime(durationMs) }) : formatWorkTime(durationMs)}</span>}
        </>} />
    })}</ul>
    {result.page?.nextCursor && <button type="button" disabled={result.loading || result.moreLoading || result.failed} onClick={() => void result.morePage()} className={usageButton}>{result.moreFailed ? t('Retry') : t('Load more')}</button>}
  </UsageDialog>
}
