import { useId, useLayoutEffect, useRef } from 'react'
import { nativeChatAppId } from '../../../shared/apps/im-keys'
import { useAppStore } from '../../stores/app.store'
import { useAppsStore } from '../../stores/apps.store'
import { useAppsPageStore } from '../../stores/apps-page.store'
import { navigateToAppChat, navigateToConversation } from '../../utils/conversation-navigation'
import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import type { ActivityDetail, DrillTarget, UsageQuery } from '../../../shared/types/usage'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { formatInteger, formatTokens, formatUsageTime, formatWorkTime, UNKNOWN_USAGE, usageComponentRows } from '../../lib/usage-format'
import { LineChanges, UsageReadError, UsageSkeleton, UsageStatusBadge, UsageTokenValue, usageButton, usageLink } from './UsageParts'
import { activityLabel, retryLabel, skillScopeLabel, statusLabel, toolLabel } from './usage-labels'
import { useUsagePage, useUsageQuery } from './useUsageQuery'

function UsageDialog({ title, subtitle, headerEnd, drawer = false, children, close }: { title: string; subtitle?: string; headerEnd?: ReactNode; drawer?: boolean; children: ReactNode; close: () => void }) {
  const { t } = useTranslation()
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
  return <dialog ref={ref} data-usage-dialog="" aria-labelledby={id} onCancel={event => { event.preventDefault(); event.stopPropagation(); close() }} onClose={event => { if (!event.currentTarget.open) close() }} onClick={event => { if (event.target === event.currentTarget) close() }} className={`fixed inset-x-0 bottom-0 top-auto m-0 max-h-[90dvh] w-full max-w-none overflow-y-auto rounded-t-2xl border border-border bg-card text-foreground shadow-pop backdrop:bg-background/70 ${drawer ? 'sm:inset-y-0 sm:left-auto sm:right-0 sm:m-0 sm:h-full sm:max-h-none sm:w-[420px] sm:rounded-none' : 'sm:inset-0 sm:!m-auto sm:max-h-[85dvh] sm:max-w-[640px] sm:rounded-2xl'}`}>
    <div className="min-h-full" onClick={event => event.stopPropagation()}>
      <header className="sticky top-0 z-10 bg-card px-4 pb-2 pt-2 sm:px-6 sm:pt-4">
        <div className="mx-auto mb-2 h-1 w-8 rounded-full bg-border sm:hidden" aria-hidden="true" />
        <div className="flex items-center gap-2">
          <h2 id={id} className="min-w-0 flex-1 break-words text-base font-semibold">{title}</h2>
          {headerEnd}
          <button type="button" autoFocus onClick={close} aria-label={t('Close')} className={usageButton}><X size={17} aria-hidden="true" /></button>
        </div>
        {subtitle && <p className="text-xs text-muted-foreground">{subtitle}</p>}
      </header>
      <div className="space-y-5 px-4 pb-6 pt-2 sm:px-6">{children}</div>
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

function ActivityBody({ detail }: { detail: ActivityDetail }) {
  const { t } = useTranslation()
  const { split, tokens, attempts, files, decisions, reconciliation } = detail
  const segments = split ? [
    { label: t('Model'), value: split.modelMs, color: 'bg-primary' },
    { label: t('Tools'), value: split.toolMs, color: 'bg-primary/70' },
    { label: t('Waiting'), value: split.waitMs, color: 'bg-primary/45' },
    { label: t('Other'), value: split.otherMs, color: 'bg-primary/25' },
  ] : []
  const waitParts = split ? [
    { name: t('Decision'), ms: split.wait.decisionMs }, { name: t('Queue'), ms: split.wait.queueMs },
    { name: t('Waiting for your answer'), ms: split.wait.askUserMs }, { name: t('Waiting for details'), ms: split.wait.elicitationMs },
  ].filter(part => part.ms > 0) : []
  const components = usageComponentRows(tokens)
  const toolGroups = new Map<string, ActivityDetail['tools']>()
  for (const record of detail.tools) {
    const key = JSON.stringify([record.name, record.serverName])
    const group = toolGroups.get(key)
    if (group) group.push(record)
    else toolGroups.set(key, [record])
  }
  const retries = attempts.filter(attempt => attempt.attempt > 1).length
  const calls = attempts.length
  const heading = 'mb-2 text-sm font-medium'
  return <>
    {split && <section>
      <h3 className={heading}>{t('Duration split')}</h3>
      {split.elapsedMs > 0 && <div aria-hidden="true" className="flex h-2 overflow-hidden rounded-full bg-secondary">{segments.filter(segment => segment.value > 0).map(segment => <span key={segment.label} className={`min-w-[2px] ${segment.color}`} style={{ flex: segment.value }} />)}</div>}
      <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">{segments.map(({ label, value }) => <span key={label}>{label} {formatWorkTime(value)}</span>)}</p>
      {waitParts.length > 0 && <p className="mt-1 text-xs text-muted-foreground">{waitParts.map(part => `${part.name} ${formatWorkTime(part.ms)}`).join(' · ')}</p>}
    </section>}
    <section>
      <div className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h3 className="text-sm font-medium">{t('Tokens')}</h3><strong className="text-lg"><UsageTokenValue value={tokens.coverage === 'none' ? null : tokens.total} /></strong>
        {tokens.estimated > 0 && <p className="text-xs text-muted-foreground">{t('Including {{n}} estimated', { n: formatTokens(tokens.estimated) })}</p>}
        {tokens.coverage === 'partial' && <p className="text-xs text-muted-foreground">{t('Partly not reported')}</p>}
      </div>
      <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">{components.map(component => <div key={component.label} className="rounded-md bg-secondary/60 p-2">
        <dt className="text-muted-foreground">{component.label}</dt><dd><UsageTokenValue value={component.value} /></dd>
        {component.reasoning != null && <dd className="text-muted-foreground">{t('of which reasoning {{n}}', { n: formatTokens(component.reasoning) })}</dd>}
      </div>)}</dl>
    </section>
    <section>
      <h3 className={heading}>{retries ? t('{{n}} model calls ({{k}} retries)', { n: formatInteger(calls), k: formatInteger(retries) }) : t('{{n}} model calls', { n: formatInteger(calls) })}</h3>
      <ul className="divide-y divide-border-faint">{attempts.map((attempt, index) => {
        const retried = attempt.attempt > 1
        const reason = retryLabel(attempt.retryReason, t)
        return <li key={index} className={`space-y-1.5 py-2.5 text-xs ${retried ? 'pl-3' : ''}`}>
          <div className="flex items-baseline gap-2">
            {retried && <span aria-hidden="true">↳</span>}
            <span className="min-w-0 flex-1 break-words font-medium">{attempt.model || t('Unknown model')}{attempt.account && ` · ${attempt.account}`}</span>
            <span className="text-muted-foreground">{statusLabel(attempt.outcome, t)}</span>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-muted-foreground tabular-nums sm:flex sm:flex-wrap sm:gap-x-4">
            <span>{attempt.startedAt == null ? UNKNOWN_USAGE : formatUsageTime(attempt.startedAt)}</span>
            <span>{t('First response {{time}}', { time: formatWorkTime(attempt.firstTokenMs) })}</span>
            <span>{t('Duration')} <span className="text-foreground">{formatWorkTime(attempt.durationMs)}</span></span>
            <span>{t('Tokens')} <span className="text-foreground"><UsageTokenValue value={attempt.coverage === 'none' ? null : attempt.total} /></span></span>
          </div>
          {(reason || attempt.accountSwitches > 0 || attempt.estimated > 0 || attempt.coverage === 'partial') && <p className="w-full text-xs text-muted-foreground">{[reason, attempt.accountSwitches > 0 ? t('Switched account {{n}} time(s)', { n: formatInteger(attempt.accountSwitches) }) : null, attempt.estimated > 0 ? t('Estimated') : null, attempt.coverage === 'partial' ? t('Partly not reported') : null].filter(Boolean).join(' · ')}</p>}
        </li>
      })}</ul>
    </section>
    <section>
      <h3 className={heading}>{detail.row.toolCalls > 0 ? t('Tools · {{n}} calls', { n: formatInteger(detail.row.toolCalls) }) : t('No tool calls')}</h3>
      <ul className="divide-y divide-border-faint">{[...toolGroups].map(([key, records]) => {
        const first = records[0]
        const outcomes = new Map<string, number>()
        for (const item of records) {
          const outcome = item.errorClass === 'timeout' ? 'timeout' : item.outcome
          if (outcome !== 'succeeded') outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1)
        }
        return <li key={key}><details className="py-1 text-xs">
          <summary className="min-h-7 cursor-pointer rounded-sm py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{toolLabel(first.name, first.serverName, t)}{first.serverName && ` · ${first.serverName}`} ×{formatInteger(records.length)}{[...outcomes].map(([outcome, count]) => ` · ${formatInteger(count)} ${statusLabel(outcome, t)}`).join('')}</summary>
          <ul className="space-y-1 py-1 pl-4 text-muted-foreground">{records.map((item, index) => <li key={index}>{formatUsageTime(item.requestedAt)} · {statusLabel(item.errorClass === 'timeout' ? 'timeout' : item.outcome, t)} · {formatWorkTime(item.toolMs)}</li>)}</ul>
        </details></li>
      })}</ul>
    </section>
    {detail.skills.length > 0 && <section>
      <h3 className={heading}>{t('Skills')}</h3>
      <ul className="space-y-1 text-xs">{detail.skills.map((skill, index) => <li key={index} className="break-words">{skill.name}{skill.scope && ` · ${skillScopeLabel(skill.scope, t)}`} · {skill.entryMode === 'user_command' ? t('User command') : t('AI call')} · {statusLabel(skill.outcome, t)}</li>)}</ul>
    </section>}
    <section className="space-y-2 text-sm">
      <p><strong className="font-medium">{t('File changes')}</strong> · {files == null ? t("This source doesn't report file changes") : files.files === 0 ? t('None') : <><LineChanges lines={files} /> · {t('{{n}} files', { n: formatInteger(files.files) })}</>}</p>
      <p><strong className="font-medium">{t('Decisions')}</strong> · {formatInteger(decisions)}</p>
      {reconciliation && <p className="text-xs text-muted-foreground">{t('The engine reported {{n}} more in total than the per-call records', { n: formatTokens(reconciliation.reportedCumulative - reconciliation.detailSum) })}</p>}
      {detail.truncated && <p className="text-xs text-muted-foreground">{t('Only the first records are shown here.')}</p>}
      {detail.link && !detail.row.label.appDeleted && !detail.row.label.teamDeleted && !detail.row.label.workspaceDeleted && <OriginalActivity link={detail.link} />}
    </section>
  </>
}

export function UsageActivityDetail({ activityId, close }: { activityId: string; close: () => void }) {
  const { t } = useTranslation()
  const result = useUsageQuery('Read activity detail', activityId, () => api.usageGetActivityDetail({ activityId }))
  const row = result.data?.row
  const elapsed = result.data?.split?.elapsedMs
  const subtitle = row ? [formatUsageTime(row.startedAt), row.endedAt != null ? formatUsageTime(row.endedAt) : null,
    elapsed != null ? row.endedAt == null && row.status === 'running' ? t('Running · {{duration}} so far', { duration: formatWorkTime(elapsed) }) : t('Total {{duration}}', { duration: formatWorkTime(elapsed) }) : null,
    row.status === 'running' && elapsed != null ? t('As of {{time}}', { time: formatUsageTime(row.startedAt + elapsed) }) : null].filter(Boolean).join(' · ') : undefined
  return <UsageDialog close={close} title={row ? activityLabel(row.label, t) : t('Activity details')} subtitle={subtitle} headerEnd={row && <UsageStatusBadge status={row.status} />}>
    {result.failed && <UsageReadError retry={result.reload} />}
    {result.loading && !result.data && <UsageSkeleton />}
    {result.data === null && !result.loading && <p className="text-sm text-muted-foreground">{t('This activity is no longer available.')}</p>}
    {result.data && <ActivityBody detail={result.data} />}
  </UsageDialog>
}

export function UsageDrilldown({ query, target, title, close, onActivity }: { query: UsageQuery; target: DrillTarget; title: string; close: () => void; onActivity: (id: string) => void }) {
  const { t } = useTranslation()
  const result = useUsagePage('Read usage records', JSON.stringify([query, target]), cursor => api.usageGetFactList({ ...query, target, cursor }))
  return <UsageDialog title={title} close={close} drawer={target.by !== 'tool' && target.by !== 'mcp'}>
    {result.failed && <UsageReadError retry={result.reload} />}
    {result.loading && !result.page && <UsageSkeleton />}
    {!result.loading && !result.failed && result.page?.rows.length === 0 && <p className="text-sm text-muted-foreground">{t('Nothing matches in this period')}</p>}
    <ul className="divide-y divide-border-faint">{result.page?.rows.map((row, index) => {
      const content = <><span className="block break-words font-medium">{row.activityLabel ? activityLabel(row.activityLabel, t) : row.label}</span><span className="mt-0.5 block text-xs text-muted-foreground">{[formatUsageTime(row.occurredAt), statusLabel(row.outcome, t), formatWorkTime(row.durationMs), row.tokens == null ? null : formatTokens(row.tokens)].filter(Boolean).join(' · ')}</span></>
      return <li key={index}>{row.activityId ? <button type="button" disabled={result.stale} onClick={() => onActivity(row.activityId!)} className={`${usageButton} block w-full px-1 text-left`}>{content}</button> : <div className="px-1 py-1.5 text-sm">{content}</div>}</li>
    })}</ul>
    {result.page?.nextCursor && <button type="button" disabled={result.loading || result.moreLoading || result.failed} onClick={() => void result.morePage()} className={usageButton}>{result.moreFailed ? t('Retry') : t('Load more')}</button>}
  </UsageDialog>
}
