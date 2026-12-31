import { useEffect, useRef, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import type { SourceGroup, UsageStatus, UsageSummary } from '../../../shared/types/usage'
import { api } from '../../api'
import { getAuthToken, getRemoteServerUrl, isElectron } from '../../api/transport'
import { useConfirmDialog } from '../../hooks/useConfirmDialog'
import { useTranslation } from '../../i18n'
import { formatTokenChange, formatTokens, formatUsageDate, tokenShareFormatter } from '../../lib/usage-format'
import { formatFileSize } from '../../lib/utils'
import { retainUsageChanges, subscribeUsageDelivery, usageRevision } from '../../lib/usage-changes'
import { useAppStore } from '../../stores/app.store'
import { useNotificationStore } from '../../stores/notification.store'
import type { HaloConfig } from '../../types'
import { Disclosure } from '../ui/Disclosure'
import { Switch, switchRowHover } from '../ui/Switch'
import { openUsageDashboard, usageQuery } from '../../stores/usage.store'
import { UsageReadError, UsageRecordDetails, UsageSkeleton, UsageStatusNotice, UsageTokenValue, usageLink } from '../usage/UsageParts'
import { dimensionLabel, sourceLabel } from '../usage/usage-labels'
import { useUsageQuery, useUsageRevision } from '../../hooks/useUsageQuery'

type Snapshot = { summary?: UsageSummary; status: UsageStatus; revision: number }
let cache: { server: string; token: string | null; expires: number; snapshot: Snapshot; release: () => void } | undefined

function clearCache() {
  cache?.release()
  cache = undefined
}
const sourceTones: Record<SourceGroup, string> = {
  space_chat: 'bg-primary', human_chat: 'bg-primary/70', automation: 'bg-primary/45',
  team: 'bg-primary/25', other: 'bg-muted-foreground/30',
}

function downloadSnapshot(force: boolean): Promise<{ success: boolean; data?: Snapshot }> {
  const server = isElectron() ? '' : getRemoteServerUrl()
  const token = isElectron() ? null : getAuthToken()
  if (!force && cache?.server === server && cache.token === token && cache.expires > Date.now()) {
    return Promise.resolve({ success: true, data: cache.snapshot })
  }
  const revision = usageRevision()
  return Promise.allSettled([api.usageGetSummary(usageQuery()), api.usageGetStatus()]).then(([read, state]) => {
    if (state.status !== 'fulfilled' || !state.value.success || !state.value.data) return { success: false }
    const status = state.value.data
    const summary = read.status === 'fulfilled' && read.value.success ? read.value.data : undefined
    if (!summary && status.newerDatabase !== 'incompatible') console.warn('[Usage] Settings summary unavailable; showing recording status')
    const snapshot = { summary, status, revision }
    if (summary && revision === usageRevision() && !status.rebuilding && !status.storage?.paused && status.recording !== 'error') {
      clearCache()
      const releaseChanges = retainUsageChanges(clearCache)
      const releaseDelivery = subscribeUsageDelivery(clearCache)
      const release = () => { releaseChanges(); releaseDelivery() }
      const expiry = setTimeout(clearCache, 30_000)
      cache = { server, token, expires: Date.now() + 30_000, snapshot, release: () => { clearTimeout(expiry); release() } }
    }
    return { success: true, data: snapshot }
  })
}

function InputProfileSetting() {
  const { t } = useTranslation()
  const usage = useAppStore(state => state.config?.usage)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const title = t('Record input composition')
  const save = async (checked: boolean) => {
    setBusy(true)
    setFailed(false)
    try {
      const result = await api.setConfig({ usage: { ...usage, inputProfile: checked } })
      if (!result.success || !result.data || (result.data as HaloConfig).usage?.inputProfile !== checked) {
        throw new Error('Input composition preference not applied')
      }
      useAppStore.getState().updateConfig({ usage: (result.data as HaloConfig).usage })
    } catch {
      console.warn('[Usage] Could not save input composition preference')
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return <div className="mt-4 border-t border-border-faint pt-3">
    <div className={`${switchRowHover} flex items-start justify-between gap-4 py-1`}>
      <div className="space-y-1">
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="text-xs leading-5 text-muted-foreground">{t('See how many tokens each AI request uses for messages, conversation history, system prompts and tool results. This breakdown stores estimates, not the content.')}</p>
        <p className="text-xs leading-5 text-muted-foreground">{t('Turn this off to save disk space. Halo still tracks total usage and keeps existing breakdowns, but cannot recover breakdowns for requests made while this is off.')}</p>
      </div>
      <Switch ariaLabel={title} checked={usage?.inputProfile === true} disabled={busy} onCheckedChange={save} />
    </div>
    {failed && <p role="alert" className="text-xs text-destructive">{t('Could not save this setting. Please try again.')}</p>}
  </div>
}

export function UsageSection() {
  const { t } = useTranslation()
  const section = useRef<HTMLElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const node = section.current
    if (!node) return
    if (!('IntersectionObserver' in window)) { setVisible(true); return }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting && entry.intersectionRatio >= 0.1), { threshold: 0.1 })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const { revision, generation } = useUsageRevision()
  const [clearing, setClearing] = useState(false)
  const clearPending = useRef(false)
  const [clearError, setClearError] = useState(false)
  const [cleared, setCleared] = useState<Snapshot | null>(null)
  const [refresh, setRefresh] = useState(0)
  const { showConfirm, DialogComponent } = useConfirmDialog()
  const enabled = visible && !clearing
  const snapshot = useUsageQuery('Read settings card', `week:${generation}`, () => downloadSnapshot(refresh > 0), { enabled, revision: revision + refresh })
  const current = !snapshot.stale && snapshot.data !== cleared ? snapshot.data : undefined
  const summary = current?.summary
  const [delivery, setDelivery] = useState(0)
  useEffect(() => {
    if (!enabled) { setDelivery(0); return }
    return subscribeUsageDelivery(() => setDelivery(usageRevision()))
  }, [enabled])
  // A normal refresh already includes status. Only request a newer receipt if that read predated it.
  const newerDelivery = !!current && current.revision < delivery
  const needsStatus = newerDelivery && snapshot.dataRevision === revision + refresh
  const latest = useUsageQuery('Read delivery status', `${generation}:${revision}:${refresh}`, api.usageGetStatus,
    { enabled: enabled && needsStatus, revision: delivery })
  const status = !newerDelivery ? current?.status : latest.dataRevision === delivery && latest.data
    ? latest.data : { ...current.status, delivery: undefined }
  const started = summary?.recordingStartedAt ?? status?.recordingStartedAt ?? null
  const hasRecords = started !== null
  const segments = summary?.bySource.filter(source => source.tokens > 0) ?? []
  const total = segments.reduce((sum, source) => sum + source.tokens, 0)
  const share = tokenShareFormatter(total)
  const incompatible = status?.newerDatabase === 'incompatible'
  const failed = snapshot.failed || (needsStatus && latest.failed) || status?.recording === 'error' || (!!status && !summary && !incompatible)
  const canClear = hasRecords && !status?.rebuilding && status?.recording !== 'disabled_newer_db' && status?.recording !== 'error'
  const hasContent = summary || cleared || incompatible

  const clear = async () => {
    if (clearPending.current) return
    clearPending.current = true
    try {
      if (!await showConfirm({
        title: t('Clear all usage records?'),
        message: [started != null && t('Recording since {{date}}', { date: formatUsageDate(started, true) }),
          status?.dbBytes != null && t('Using {{size}}', { size: formatFileSize(status.dbBytes) }),
          t('This permanently clears usage statistics on this computer through the end of this operation. It does not delete conversations, digital humans or files. Saved summaries may still appear. Data already sent cannot be recalled.')].filter(Boolean).join(' · '),
        confirmLabel: t('Clear'), cancelLabel: t('Cancel'), variant: 'danger',
      })) return
      setClearing(true)
      setClearError(false)
      const result = await api.usageClear()
      if (!result.success) throw new Error('Clear rejected')
      setCleared(snapshot.data ?? null)
      clearCache()
      setRefresh(value => value + 1)
      useNotificationStore.getState().show({ title: t('Usage records cleared'), variant: 'success', duration: 3000 })
    } catch {
      console.warn('[Usage] Clear rejected or failed')
      setClearError(true)
    } finally {
      clearPending.current = false
      setClearing(false)
    }
  }

  return <section ref={section} id="usage" className="rounded-xl border border-border-faint bg-card p-6" aria-labelledby="usage-settings-heading">
    <header className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <h2 id="usage-settings-heading" className="text-lg font-medium">{t('AI Usage')}</h2>
      {hasRecords && !incompatible && <button type="button" className={`inline-flex min-h-8 items-center gap-1 text-sm ${usageLink}`} onClick={() => openUsageDashboard()}>{t('View full statistics')}<ArrowRight size={14} aria-hidden="true" /></button>}
    </header>
    <div className="space-y-2 [&:not(:empty)]:mb-4"><UsageStatusNotice status={status} /></div>
    {!hasContent || (failed && !hasRecords) ? !failed && <UsageSkeleton /> : !hasRecords ? (!status?.rebuilding && status?.recording !== 'disabled_newer_db' && <p className="text-sm text-muted-foreground">{t("No usage recorded yet. After you chat with AI or run a digital human, this week's usage shows up here.")}</p>) : summary && <div className="space-y-3">
      <div>
        <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground"><p>{t('Tokens used this week')}</p><span>· {isElectron() ? t('This device only') : t('Computer running Halo')}</span></div>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <strong className="text-3xl font-semibold"><UsageTokenValue value={summary.tokens.coverage === 'none' ? null : summary.tokens.total} /></strong>
          <span className="text-xs text-muted-foreground">{formatTokenChange(summary.tokens, summary.previousTokens, 'week', 0)}</span>
        </div>
        {(summary.tokens.estimated > 0 || summary.tokens.coverage === 'partial') && <p className="text-xs text-muted-foreground">{[
          summary.tokens.estimated > 0 && t('Including {{n}} estimated', { n: formatTokens(summary.tokens.estimated) }),
          summary.tokens.coverage === 'partial' && t('Incomplete usage record'),
        ].filter(Boolean).join(' · ')}</p>}
      </div>
      {total > 0 && <>
        {segments.length > 1 && <div aria-hidden="true" className="flex h-2 overflow-hidden rounded-full">{segments.map(({ group, tokens }) => <div key={group} className={sourceTones[group]} style={{ flex: tokens }} />)}</div>}
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">{segments.map(({ group, tokens }) => <li key={group} className="flex items-center gap-1.5"><span aria-hidden="true" className={`size-2 rounded-full ${sourceTones[group]}`} />{sourceLabel(group, t)} {share(tokens)}</li>)}</ul>
      </>}
      {summary.topApp && <p className="break-words text-xs text-muted-foreground">{t('Most used digital human: {{name}} · {{tokens}}', { name: dimensionLabel('app', summary.topApp.appId, summary.topApp.name, summary.topApp.deleted, t), tokens: formatTokens(summary.topApp.tokens) })}</p>}
    </div>}
    {failed && <div className="mt-3"><UsageReadError retry={() => setRefresh(value => value + 1)} /></div>}
    {isElectron() && <InputProfileSetting />}
    {hasRecords && <footer className="mt-4 border-t border-border-faint pt-3 text-xs text-muted-foreground [&>button]:min-h-8">
      <Disclosure title={t('Usage records')} hint={t('Recording since {{date}}', { date: formatUsageDate(started, true) })} contentClassName="space-y-2 leading-5">
        <p>{t('Recording since {{date}}', { date: formatUsageDate(started, true) })}</p>
        {status && <UsageRecordDetails status={status} />}
        {isElectron() && canClear && <button type="button" onClick={() => void clear()} disabled={clearing} className="min-h-8 rounded-sm text-destructive underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">{t('Clear usage records')}</button>}
      </Disclosure>
    </footer>}
    {clearError && <p role="alert" className="mt-1 text-xs text-destructive">{t("Couldn't clear usage records. Try again.")}</p>}
    {DialogComponent}
  </section>
}
