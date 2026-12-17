import { useEffect, useRef, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import type { SourceGroup, UsageStatus, UsageSummary } from '../../../shared/types/usage'
import { api } from '../../api'
import { getAuthToken, getRemoteServerUrl, isElectron } from '../../api/transport'
import { useConfirmDialog } from '../../hooks/useConfirmDialog'
import { useTranslation } from '../../i18n'
import { formatTokenChange, formatTokens, formatUsageDate } from '../../lib/usage-format'
import { formatFileSize } from '../../lib/utils'
import { retainUsageChanges, usageRevision } from '../../lib/usage-changes'
import { useNotificationStore } from '../../stores/notification.store'
import { openUsageDashboard, usageQuery } from '../../stores/usage.store'
import { UsageReadError, UsageSkeleton, UsageStatusNotice, UsageTokenValue, usageLink } from '../usage/UsageParts'
import { dimensionLabel, sourceLabel } from '../usage/usage-labels'
import { useUsageQuery, useUsageRevision } from '../usage/useUsageQuery'

type Snapshot = { summary: UsageSummary; status: UsageStatus }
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
  return Promise.all([api.usageGetSummary(usageQuery()), api.usageGetStatus()]).then(([summary, status]) => {
    if (!summary.success || !summary.data || !status.success || !status.data) return { success: false }
    const snapshot = { summary: summary.data, status: status.data }
    if (revision === usageRevision() && !status.data.rebuilding && status.data.recording !== 'error') {
      clearCache()
      const release = retainUsageChanges(clearCache)
      const expiry = setTimeout(clearCache, 30_000)
      cache = { server, token, expires: Date.now() + 30_000, snapshot, release: () => { clearTimeout(expiry); release() } }
    }
    return { success: true, data: snapshot }
  })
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
  const snapshot = useUsageQuery('Read settings card', `week:${generation}`, () => downloadSnapshot(refresh > 0), { enabled: visible && !clearing, revision: revision + refresh })
  const { summary, status } = !snapshot.stale && snapshot.data && snapshot.data !== cleared ? snapshot.data : { summary: undefined, status: undefined }
  const started = summary?.recordingStartedAt ?? status?.recordingStartedAt ?? null
  const hasRecords = started !== null
  const segments = summary?.bySource.filter(source => source.tokens > 0) ?? []
  const total = segments.reduce((sum, source) => sum + source.tokens, 0)
  const failed = snapshot.failed || status?.recording === 'error'
  const canRead = hasRecords && !status?.rebuilding && status?.recording !== 'disabled_newer_db' && status?.recording !== 'error'
  const hasContent = summary || cleared

  const clear = async () => {
    if (clearPending.current) return
    clearPending.current = true
    try {
      if (!await showConfirm({
        title: t('Clear all usage records?'),
        message: t("This deletes all AI usage statistics recorded on this computer and can't be undone. Conversations, digital humans and files are not affected."),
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
      {hasRecords && <button type="button" className={`inline-flex min-h-8 items-center gap-1 text-sm ${usageLink}`} onClick={() => openUsageDashboard()}>{t('View full statistics')}<ArrowRight size={14} aria-hidden="true" /></button>}
    </header>
    <UsageStatusNotice status={status} />
    {!hasContent || (failed && !hasRecords) ? <UsageSkeleton /> : !hasRecords ? (!status?.rebuilding && status?.recording !== 'disabled_newer_db' && <p className="text-sm text-muted-foreground">{t("No usage recorded yet. After you chat with AI or run a digital human, this week's usage shows up here.")}</p>) : summary && <div className="space-y-3">
      <div>
        <p className="text-xs text-muted-foreground">{t('Tokens used this week')}</p>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <strong className="text-3xl font-semibold"><UsageTokenValue value={summary.tokens.coverage === 'none' ? null : summary.tokens.total} /></strong>
          <span className="text-xs text-muted-foreground">{formatTokenChange(summary.tokens, summary.previousTokens, 'week', 0)}</span>
        </div>
        {summary.tokens.estimated > 0 && <p className="text-xs text-muted-foreground">{t('Including {{n}} estimated', { n: formatTokens(summary.tokens.estimated) })}</p>}
      </div>
      {total > 0 && <>
        <div aria-hidden="true" className="flex h-2 overflow-hidden rounded-full">{segments.map(({ group, tokens }) => <div key={group} className={sourceTones[group]} style={{ flex: tokens }} />)}</div>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">{segments.map(({ group, tokens }) => <li key={group} className="flex items-center gap-1.5"><span aria-hidden="true" className={`size-2 rounded-full ${sourceTones[group]}`} />{sourceLabel(group, t)} {Math.round(100 * tokens / total)}%</li>)}</ul>
      </>}
      {summary.topApp && <p className="break-words text-xs text-muted-foreground">{t('Most used digital human: {{name}} · {{tokens}}', { name: dimensionLabel('app', summary.topApp.appId, summary.topApp.name, summary.topApp.deleted, t), tokens: formatTokens(summary.topApp.tokens) })}</p>}
    </div>}
    {failed && <div className="mt-3"><UsageReadError retry={() => setRefresh(value => value + 1)} /></div>}
    {hasRecords && <footer className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border-faint pt-3 text-xs text-muted-foreground">
      <span>{t('Recording since {{date}}', { date: formatUsageDate(started, true) })}</span>
      {status?.dbBytes != null && <span>{t('Using {{size}}', { size: formatFileSize(status.dbBytes) })}</span>}
      {isElectron() && canRead && <button type="button" onClick={() => void clear()} disabled={clearing} className="min-h-7 rounded-sm underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">{t('Clear usage records')}</button>}
    </footer>}
    {clearError && <p role="alert" className="mt-1 text-xs text-destructive">{t("Couldn't clear usage records. Try again.")}</p>}
    {DialogComponent}
  </section>
}
