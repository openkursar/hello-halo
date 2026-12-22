/**
 * Command-line tools — the capability library's wall of the tools on this
 * device, from every source: built in, delivered by the organization,
 * installed from the store, imported, or a program already on the computer.
 * It follows the skill and MCP walls: cards here, a tool's detail behind them.
 *
 * Opening the wall asks the store to sync if due. The overview itself is local.
 */

import { useEffect, useState } from 'react'
import { ChevronDown, FilePlus2, Loader2, PackagePlus, Plus, RefreshCw, Search, ShieldOff, SquareTerminal, Store } from 'lucide-react'
import { api } from '../../api'
import { isElectron } from '../../api/transport'
import { useTranslation } from '../../i18n'
import { useNotificationStore } from '../../stores/notification.store'
import { sameDeviceCheck, useCliToolsStore } from '../../stores/cli-tools.store'
import { useStoreCapabilities } from '../../hooks/useStoreCapabilities'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/Popover'
import { CliImportDialog, CliExternalDialog } from './CliToolDialogs'
import { useCliToolPreparationUpdates } from '../../hooks/useCliToolPreparationUpdates'
import { arrivingTools, PreparationBadge, PreparationNotice, ToolReadRetry } from './CliToolPreparation'
import { CliToolCard } from './CliToolCard'
import { cliCatalogErrorText, cliToolsErrorText, toolDescription } from '../../services/cli-tools-labels'
import type { RpcResponse } from '../../../shared/rpc/define'
import type { CliCatalogSyncResult } from '../../../shared/store/store-types'
import type { CliExternalPick, CliPackagePreviewView, CliToolsResult, CliToolView } from '../../../shared/types/cli-tools'

/** Flatten the transport envelope into the action's own result. */
async function call<T>(request: Promise<RpcResponse<CliToolsResult<T>>>): Promise<CliToolsResult<T>> {
  const res = await request
  if (res.success && res.data) return res.data
  return { ok: false, code: 'UNEXPECTED', message: res.error ?? '' }
}

type Translate = (key: string, options?: Record<string, unknown>) => string

/** One line summing up a catalog sync. */
function syncSummary(t: Translate, r: CliCatalogSyncResult): string {
  const parts: string[] = []
  if (r.installed.length) parts.push(t('{{count}} installed', { count: r.installed.length }))
  const updated = r.changed - r.installed.length
  if (updated > 0) parts.push(t('{{count}} updated', { count: updated }))
  if (r.failed.length) parts.push(t('{{count}} could not be installed', { count: r.failed.length }))
  return parts.length ? parts.join(' · ') : t('Command-line tools are up to date.')
}

/** A tool matches by its name, ID, commands or what it is for; `query` is trimmed and lowercased. */
function matchesQuery(tool: CliToolView, query: string): boolean {
  return [tool.name, tool.id, ...tool.commands, toolDescription(tool) ?? '']
    .some(text => text.toLowerCase().includes(query))
}

interface CliToolsWallProps {
  onOpen: (toolId: string) => void
  onBrowseStore: () => void
}

export function CliToolsWall({ onOpen, onBrowseStore }: CliToolsWallProps) {
  const { t } = useTranslation()
  const showToast = useNotificationStore(s => s.show)
  const { cliTools: hasCatalog } = useStoreCapabilities()
  useCliToolPreparationUpdates(false)
  const overview = useCliToolsStore(s => s.overview)
  const loadFailed = useCliToolsStore(s => s.loadFailed)
  const load = useCliToolsStore(s => s.load)
  const setOverview = useCliToolsStore(s => s.setOverview)
  const [syncing, setSyncing] = useState(false)
  const [picking, setPicking] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [preview, setPreview] = useState<CliPackagePreviewView | null>(null)
  const [externalPick, setExternalPick] = useState<CliExternalPick | null>(null)
  const [query, setQuery] = useState('')
  // Picking a file needs the native dialog of the desktop client.
  const canAdd = isElectron() && !!overview?.available

  useEffect(() => {
    void load()
    // Opening the wall reads the catalog when it is due; reload only if it was read.
    const sameDevice = sameDeviceCheck()
    void api.storeSyncCliCatalog().then(res => { if (res.success && res.data && sameDevice()) void load(res.data.changed > 0) }, () => {})
  }, [load])

  const syncNow = async () => {
    const sameDevice = sameDeviceCheck()
    setSyncing(true)
    let changed = false
    try {
      const res = await api.storeSyncCliCatalog({ force: true })
      if (!sameDevice()) return
      if (res.success && res.data) {
        changed = res.data.changed > 0
        showToast({ title: syncSummary(t, res.data), variant: res.data.failed.length ? 'warning' : 'success', duration: 5000 })
      } else {
        showToast({ title: cliCatalogErrorText(t, res.code), variant: 'error', duration: 6000 })
      }
    } finally {
      setSyncing(false)
      if (sameDevice()) await load(changed)
    }
  }

  const pick = async <T,>(request: () => Promise<RpcResponse<CliToolsResult<T | null>>>, take: (value: T) => void) => {
    setAddOpen(false)
    if (picking) return
    setPicking(true)
    try {
      const res = await call(request())
      if (!res.ok) showToast({ title: cliToolsErrorText(t, res.code, res.message), variant: 'error', duration: 6000 })
      else if (res.data) take(res.data)
    } finally {
      setPicking(false)
    }
  }

  const menuItem = 'flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-secondary'
  const addButtons = canAdd && <>
    <Popover open={addOpen} onOpenChange={setAddOpen}>
      <PopoverTrigger ariaLabel={t('Add')}
        className="cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-2.5 py-2 text-[13px] text-primary-foreground transition-colors hover:bg-primary/90 sm:px-3">
        {picking ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}{t('Add')}<ChevronDown className="h-3.5 w-3.5 opacity-80" />
      </PopoverTrigger>
      <PopoverContent align="end" className="min-w-[220px] py-1">
        <button type="button" className={menuItem} onClick={() => void pick(api.cliToolsPickPackage, setPreview)}>
          <PackagePlus className="h-3.5 w-3.5 text-muted-foreground" />{t('Import a tool package')}
        </button>
        <button type="button" className={menuItem} onClick={() => void pick(api.cliToolsPickExternal, setExternalPick)}>
          <FilePlus2 className="h-3.5 w-3.5 text-muted-foreground" />{t('Add a program on this computer')}
        </button>
      </PopoverContent>
    </Popover>
    {hasCatalog && (
      <button type="button" aria-label={t('Install from Marketplace')} onClick={onBrowseStore}
        className="flex shrink-0 items-center gap-1.5 rounded-lg border border-primary/20 bg-primary/10 px-2.5 py-2 text-[13px] text-accent-on-dark transition-colors hover:bg-primary/20 sm:px-3">
        <Store className="h-4 w-4" /><span className="sm:hidden">{t('Store')}</span><span className="hidden sm:inline">{t('Install from Marketplace')}</span>
      </button>
    )}
  </>

  if (!overview) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        {loadFailed
          ? <p role="alert">{t('Failed to load command-line tools')} <button type="button" onClick={() => void load()} className="text-primary">{t('Retry')}</button></p>
          : <Loader2 className="h-5 w-5 animate-spin" aria-label={t('Loading…')} />}
      </div>
    )
  }

  // A failed delivery belongs on its tool; only a tool that is not here at all is named on the wall.
  const notInstalledFailures = overview.deliveryFailures.filter(f => !overview.tools.some(tool => tool.id === f.id))
  const arriving = arrivingTools(overview)
  const empty = overview.available && overview.tools.length === 0 && !overview.preparation
  const q = query.trim().toLowerCase()
  const shownArriving = q ? arriving.filter(({ id, name }) => id.toLowerCase().includes(q) || name.toLowerCase().includes(q)) : arriving
  const shownTools = q ? overview.tools.filter(tool => matchesQuery(tool, q)) : overview.tools

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {(overview.tools.length > 0 || !!overview.preparation) && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-2.5 sm:px-10">
          <div className="relative min-w-[150px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input value={query} onChange={event => setQuery(event.target.value)} placeholder={t('Search command-line tools')} aria-label={t('Search command-line tools')}
              className="w-full rounded-lg border border-border-soft bg-card py-2 pl-9 pr-3 text-[13px] text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-primary" />
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {hasCatalog && (
              <button type="button" disabled={syncing || !!overview.preparation || !overview.available} onClick={() => void syncNow()} title={t('Refresh')} aria-label={t('Refresh')}
                className="rounded-md p-2 text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50">
                <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} />
              </button>
            )}
            {hasCatalog && canAdd && <div className="mx-2 hidden h-5 w-px shrink-0 bg-border sm:block" />}
            {addButtons}
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 sm:px-10">
        <ToolReadRetry />
        {overview.preparation && <PreparationNotice />}
        {overview.signature === 'broken' && (
          <div role="note" className="mb-4 flex items-start gap-2 rounded-lg border border-border-soft px-4 py-3 text-xs text-muted-foreground">
            <ShieldOff className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
            <span>{t('Command-line tools from the store cannot be installed because the signing keys cannot be used.')}</span>
          </div>
        )}
        {notInstalledFailures.length > 0 && (
          <div role="status" className="mb-4 space-y-0.5 text-xs text-halo-warning" data-testid="cli-delivery-failures">
            {notInstalledFailures.map(f => (
              <p key={`${f.id}@${f.version}`} title={f.id}>
                {t('{{name}} {{version}} from your administrator was not installed: {{reason}}', {
                  name: f.name ?? f.id,
                  version: f.version,
                  reason: cliToolsErrorText(t, f.code, ''),
                })}
              </p>
            ))}
          </div>
        )}

        {!overview.available ? (
          <p className="py-12 text-center text-sm text-muted-foreground">{t('Command-line tools are not available in this window.')}</p>
        ) : empty ? (
          <div className="flex h-full min-h-64 flex-col items-center justify-center gap-3 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-secondary"><SquareTerminal className="h-6 w-6 text-muted-foreground" /></div>
            <div>
              <p className="text-sm font-medium">{t('No command-line tools yet')}</p>
              <p className="mt-1 max-w-xs text-xs text-muted-foreground">{t('Import a command-line tool package, or add a program already on this computer.')}</p>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {addButtons}
              {hasCatalog && (
                <button type="button" disabled={syncing} onClick={() => void syncNow()}
                  className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border-soft px-2.5 py-2 text-[13px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-50 sm:px-3">
                  <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} />{t('Refresh')}
                </button>
              )}
            </div>
          </div>
        ) : q && shownTools.length === 0 && shownArriving.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-sm text-muted-foreground">{t('No matching command-line tools')}</p>
            <button type="button" onClick={() => setQuery('')} className="mt-2 text-xs text-primary hover:underline">{t('Clear search')}</button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
            {shownTools.map(tool => (
              <CliToolCard key={tool.id} tool={tool} onOpen={() => onOpen(tool.id)}
                deliveryFailed={overview.deliveryFailures.some(f => f.id === tool.id)} />
            ))}
            {shownArriving.map(({ id, step, name }) => (
              <button key={id} type="button" onClick={() => onOpen(id)} data-testid={`cli-tool-arriving-${id}`}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border-soft bg-card p-4 text-left hover:border-border hover:shadow-sm focus-visible:ring-2 focus-visible:ring-primary">
                <span className="truncate text-sm font-semibold" title={id}>{name}</span><PreparationBadge step={step} />
              </button>
            ))}
          </div>
        )}
      </div>

      {preview && (
        <CliImportDialog preview={preview} signatureUnchecked={overview.signature === 'off' && hasCatalog} publisherKeys={overview.signature !== 'off'}
          onClose={() => { void api.cliToolsCancelImport({ previewId: preview.previewId }); setPreview(null) }}
          onConfirm={async () => {
            const res = await call(api.cliToolsConfirmImport({ previewId: preview.previewId }))
            setPreview(null)
            if (!res.ok) {
              showToast({ title: cliToolsErrorText(t, res.code, res.message), variant: 'error', duration: 6000 })
              return false
            }
            setOverview(res.data)
            showToast({ title: t('{{name}} {{version}} imported.', { name: preview.name, version: preview.version }), variant: 'success', duration: 4000 })
            return true
          }}
        />
      )}
      {externalPick && (
        <CliExternalDialog pick={externalPick}
          onClose={() => setExternalPick(null)}
          onSubmit={async input => {
            const res = await call(api.cliToolsRegisterExternal({ pickId: externalPick.pickId, ...input }))
            if (res.ok) {
              setOverview(res.data)
              setExternalPick(null)
              showToast({ title: t('Program added. The AI can run it as {{command}}.', { command: input.command }), variant: 'success', duration: 4000 })
              return null
            }
            if (res.code === 'EXPIRED') {
              setExternalPick(null)
              showToast({ title: cliToolsErrorText(t, res.code, res.message), variant: 'error', duration: 6000 })
              return null
            }
            if (res.code === 'VERSION_CONFLICT') return t('This command name conflicts with an installed tool. Choose another name.')
            return cliToolsErrorText(t, res.code, res.message)
          }}
        />
      )}
    </div>
  )
}
