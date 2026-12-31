import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, Download } from 'lucide-react'
import type { ActivityStatusFilter, UsageQuery } from '../../shared/types/usage'
import { api } from '../api'
import { isElectron } from '../api/transport'
import { Header } from '../components/layout/Header'
import { UsageDashboard } from '../components/usage/UsageDashboard'
import { usageButton } from '../components/usage/UsageParts'
import { dimensionLabel } from '../components/usage/usage-labels'
import { useTranslation } from '../i18n'
import { useNotificationStore } from '../stores/notification.store'
import { closeUsageDashboard, openPersonUsage, usageQuery, useUsageStore, type UsagePosition } from '../stores/usage.store'

export function UsagePage() {
  const { t } = useTranslation()
  const origin = useUsageStore(state => state.origin)
  const [fallbackQuery] = useState(usageQuery)
  const query = useUsageStore(state => state.query) ?? fallbackQuery
  const setQuery = useUsageStore(state => state.setQuery)
  const tab = useUsageStore(state => state.tab)
  const setTab = useUsageStore(state => state.setTab)
  const content = useRef<HTMLElement>(null)
  const restore = useRef(useUsageStore.getState().scrollTop)
  const [busy, setBusy] = useState(false)
  const [readyQuery, setReadyQuery] = useState<UsageQuery | null>(null)
  const [exportError, setExportError] = useState<'too-large' | 'failed' | 'unavailable' | null>(null)
  useLayoutEffect(() => { setExportError(null) }, [query])
  const exporting = useRef<string | null>(null)
  const cancelExport = () => {
    const id = exporting.current
    if (id) void api.usageCancelExport(id).then(result => {
      if (!result.success) console.warn('[Usage] Export cancellation rejected')
    }).catch(() => console.warn('[Usage] Export cancellation failed'))
    exporting.current = null
  }
  useLayoutEffect(() => cancelExport, [])
  useLayoutEffect(() => {
    const node = content.current
    const body = node?.firstElementChild
    if (!node || !body || restore.current <= 0) return
    const size = new ResizeObserver(() => {
      if (restore.current <= 0 || node.scrollHeight - node.clientHeight >= restore.current) {
        if (restore.current > 0) node.scrollTop = restore.current
        restore.current = 0
        size.disconnect()
      }
    })
    size.observe(body)
    return () => size.disconnect()
  }, [])
  const openPerson = (id: string, activityStatus: ActivityStatusFilter, position: UsagePosition) =>
    openPersonUsage(id, activityStatus, content.current?.scrollTop ?? 0, position)
  const exportCsv = async () => {
    if (exporting.current || readyQuery !== query) return
    const id = crypto.getRandomValues(new Uint32Array(4)).join('-')
    exporting.current = id
    setBusy(true)
    setExportError(null)
    try {
      const result = await api.usageExportCsv(query, id)
      if (exporting.current !== id) return
      if (!result.success || !result.data) {
        const matches = (code: string) => result.code === code || result.error?.endsWith(code)
        if (matches('USAGE_EXPORT_TOO_LARGE')) { setExportError('too-large'); return }
        if (['USAGE_LEDGER_REBUILDING', 'USAGE_LEDGER_NOT_WRITABLE', 'USAGE_LEDGER_CLEARING', 'USAGE_STORAGE_PAUSED'].some(matches)) {
          setExportError('unavailable')
          return
        }
        throw new Error('Export rejected')
      }
      if (result.data.handedOff) {
        useNotificationStore.getState().show({ title: t('Download requested'), variant: 'default', duration: 3000 })
        return
      }
      if (!result.data.saved) return
      useNotificationStore.getState().show({ title: t('Exported {{file}}', { file: result.data.fileName }), variant: 'success', duration: 3000 })
    } catch {
      if (exporting.current === id) {
        console.warn('[Usage] Export rejected or failed')
        setExportError('failed')
      }
    } finally {
      if (exporting.current === id) { setBusy(false); exporting.current = null }
    }
  }

  const teamCount = query.teamIds?.length ?? 0
  const teamId = teamCount === 1 ? query.teamIds?.[0] : undefined
  const team = useUsageStore(state => teamId ? state.teamLabels.get(teamId) : undefined)
  const teamName = team ? dimensionLabel('team', team.key, team.name, team.deleted, t) : t('Selected team')
  const title = isElectron()
    ? teamCount === 0 ? t('AI usage on this device')
      : teamCount === 1 ? t('{{team}} usage · This device only', { team: teamName }) : t('{{count}} teams · Usage on this device', { count: teamCount })
    : [teamCount === 1 ? teamName : teamCount > 1 ? t('{{count}} teams', { count: teamCount }) : null, t('AI usage on the computer running Halo')].filter(Boolean).join(' · ')
  const backLabel = origin?.view === 'settings' || !origin ? t('Settings') : origin.label || t('Back')
  return <>
    <Header left={<button type="button" title={backLabel} aria-label={backLabel} onClick={closeUsageDashboard} className={`${usageButton} flex min-w-0 items-center gap-1.5`}><ArrowLeft size={15} aria-hidden="true" /><span className="hidden max-w-36 truncate sm:inline">{backLabel}</span></button>}
      title={<h1 title={title} className="line-clamp-2 whitespace-normal break-words text-sm font-semibold leading-4 text-foreground sm:block sm:truncate">{title}</h1>}
    />
    <main ref={content} onKeyDown={() => { restore.current = 0 }} onPointerDown={() => { restore.current = 0 }} onWheel={() => { restore.current = 0 }} onTouchMove={() => { restore.current = 0 }} className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-4 py-4 sm:px-10 sm:py-5">
        {exportError && <p className="mb-2 text-xs text-destructive" role="alert">{exportError === 'too-large' ? t('Range too large — narrow the period or filters') : exportError === 'unavailable' ? t('Usage statistics are unavailable. Try exporting again later.') : t("Couldn't export usage. Try again.")}</p>}
        <UsageDashboard query={query} setQuery={setQuery} workspace={{
          tab, setTab, onPerson: openPerson, onExportReady: setReadyQuery,
          exportAction: <button type="button" disabled={!busy && readyQuery !== query}
            title={busy ? t('Cancel') : t('Export usage for the selected period and filters')}
            className={`${usageButton} ml-auto flex items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground hover:text-foreground`}
            onClick={() => { if (busy) { cancelExport(); setBusy(false) } else void exportCsv() }}>
            <Download size={14} aria-hidden="true" />{busy ? t('Cancel') : t('Export CSV')}
          </button>,
        }} />
      </div>
    </main>
  </>
}
