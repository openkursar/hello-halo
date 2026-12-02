/**
 * Command-line tools — the capability library's local view of the CLI tools
 * on this device, from every source: shipped with Halo, the enterprise
 * catalog, packages the user imported, and programs already on the computer.
 *
 * It works without a store: everything here reads the local tool store. Store
 * calls are "Update", shared with the store tab, and the catalog sync, which
 * installs only what the administrator delivers. A change takes effect at the
 * tool's next run; a command already running finishes on the version it
 * started with (see services/cli-tools/DESIGN.md).
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, FilePlus2, Loader2, PackagePlus, RefreshCw, ShieldOff, SquareTerminal } from 'lucide-react'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { useNotificationStore } from '../../stores/notification.store'
import { useStoreCapabilities } from '../../hooks/useStoreCapabilities'
import { useCliToolInstall, type CliToolInstallResult } from '../../hooks/useCliToolInstall'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { Disclosure } from '../ui/Disclosure'
import { CliImportDialog, CliExternalDialog } from './CliToolDialogs'
import {
  PreparationBadge, PreparationNotice, preparingTools, useCliToolsChangedReload, useRetryWhilePreparing,
} from './CliToolPreparation'
import { cliCatalogErrorText, cliToolsErrorText, skillSourceLabel, sourceLabel, statusClass, statusLabel } from '../../services/cli-tools-labels'
import type { RpcResponse } from '../../../shared/rpc/define'
import type { CliCatalogSyncResult } from '../../../shared/store/store-types'
import type {
  CliDeliveryFailureView, CliExternalPick, CliPackagePreviewView, CliToolPreparationStep, CliToolsErrorCode, CliToolsOverview, CliToolsResult,
  CliToolVersionView, CliToolView,
} from '../../../shared/types/cli-tools'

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
  if (r.updates) parts.push(t('{{count}} update(s) available to install', { count: r.updates }))
  return parts.length ? parts.join(' · ') : t('Command-line tools are up to date.')
}

type Pending =
  | { kind: 'remove-version'; tool: CliToolView; version: CliToolVersionView }
  | { kind: 'remove-tool'; tool: CliToolView }

export function CliToolsWall() {
  const { t } = useTranslation()
  const showToast = useNotificationStore(s => s.show)
  const { cliTools: hasCatalog } = useStoreCapabilities()
  const [overview, setOverview] = useState<CliToolsOverview | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [failedLoads, setFailedLoads] = useState(0)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<Pending | null>(null)
  const [preview, setPreview] = useState<CliPackagePreviewView | null>(null)
  const [externalPick, setExternalPick] = useState<CliExternalPick | null>(null)
  const { busyId: updatingId, result: updateResult, install } = useCliToolInstall()
  const latestLoad = useRef(0)

  // Only the latest answer is shown: a newer request or an action's own result supersedes one still in flight.
  const load = useCallback(async () => {
    const request = ++latestLoad.current
    try {
      const res = await api.cliToolsOverview()
      if (!res.success || !res.data) throw new Error(res.error)
      if (request !== latestLoad.current) return
      setOverview(res.data)
      setFailedLoads(0)
    } catch {
      if (request === latestLoad.current) setFailedLoads(n => n + 1)
    }
  }, [])

  useCliToolsChangedReload(load)
  useRetryWhilePreparing(failedLoads, !!overview?.preparation, load)

  useEffect(() => {
    void load()
    // Opening the page reads the catalog when it is due; reload only if it was read.
    void api.storeSyncCliCatalog().then(res => { if (res.success && res.data) void load() }, () => {})
  }, [load])

  const syncNow = async () => {
    setBusy(true)
    setSyncing(true)
    try {
      const res = await api.storeSyncCliCatalog({ force: true })
      if (res.success && res.data) {
        const r = res.data
        showToast({ title: syncSummary(t, r), variant: r.failed.length ? 'warning' : 'success', duration: 5000 })
      } else {
        showToast({ title: cliCatalogErrorText(t, res.code), variant: 'error', duration: 6000 })
      }
    } finally {
      setSyncing(false)
      setBusy(false)
      await load()
    }
  }

  const fail = useCallback((code: CliToolsErrorCode, message: string) => {
    showToast({ title: cliToolsErrorText(t, code, message), variant: 'error', duration: 6000 })
  }, [showToast, t])

  /** Run an action that answers the new overview; report a refusal. */
  const run = useCallback(async (action: () => Promise<CliToolsResult<CliToolsOverview>>, done?: string) => {
    setBusy(true)
    try {
      const res = await action()
      if (res.ok) {
        latestLoad.current++
        setOverview(res.data)
        if (done) showToast({ title: done, variant: 'success', duration: 4000 })
      } else {
        fail(res.code, res.message)
      }
      return res.ok
    } finally {
      setBusy(false)
    }
  }, [fail, showToast])

  const pickPackage = async () => {
    setBusy(true)
    try {
      const res = await call(api.cliToolsPickPackage())
      if (!res.ok) fail(res.code, res.message)
      else if (res.data) setPreview(res.data)
    } finally {
      setBusy(false)
    }
  }

  const pickExternal = async () => {
    setBusy(true)
    try {
      const res = await call(api.cliToolsPickExternal())
      if (!res.ok) fail(res.code, res.message)
      else if (res.data) setExternalPick(res.data)
    } finally {
      setBusy(false)
    }
  }

  const confirmPending = async () => {
    const p = pending
    setPending(null)
    if (!p) return
    if (p.kind === 'remove-version') {
      await run(() => call(api.cliToolsRemoveVersion({ id: p.tool.id, version: p.version.version })),
        p.version.inUse ? t('Removed. Its files are deleted once the command still using them finishes.') : t('Version removed.'))
    } else {
      await run(() => call(api.cliToolsRemoveTool({ id: p.tool.id })), t('{{name}} removed.', { name: p.tool.name }))
    }
  }

  const update = async (tool: CliToolView, version: string) => {
    if (await install({ id: tool.id, name: tool.name }, version)) await load()
  }

  if (!overview) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        {failedLoads > 0
          ? <p role="alert">{t('Failed to load command-line tools')} <button onClick={() => void load()} className="underline">{t('Retry')}</button></p>
          : <Loader2 className="h-5 w-5 animate-spin" aria-label={t('Loading…')} />}
      </div>
    )
  }

  // A failed delivery belongs on its tool's card; only a tool that is not here at all is named on the page.
  const notInstalledFailures = overview.deliveryFailures.filter(f => !overview.tools.some(tool => tool.id === f.id))
  // Changes wait until the bundled tools are set up; a tool installing for the first time is not listed yet.
  const preparing = preparingTools(overview.preparation)
  const locked = busy || preparing !== null
  const arriving = preparing ? Object.keys(preparing).filter(id => !overview.tools.some(tool => tool.id === id)).sort() : []

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 sm:px-10 pb-6">
      <div className="flex flex-col gap-3 pt-2 sm:flex-row sm:items-start sm:justify-between">
        <p className="max-w-2xl text-xs text-muted-foreground">
          {t('Command-line tools on this computer that the AI can run. A change applies to the next command; one already running finishes as it started.')}
        </p>
        <div className="flex flex-shrink-0 items-center gap-2">
          {hasCatalog && (
            <button disabled={locked || !overview.available} onClick={() => void syncNow()} title={t('Sync')} aria-label={t('Sync')}
              className="flex-shrink-0 rounded-lg p-2 text-muted-foreground transition-colors hover:bg-secondary/50 hover:text-foreground disabled:opacity-50">
              <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} />
            </button>
          )}
          <button disabled={locked || !overview.available} onClick={() => void pickPackage()}
            className="inline-flex min-h-9 flex-auto items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-[13px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 sm:flex-none">
            <PackagePlus className="hidden h-4 w-4 sm:block" />{t('Import package')}
          </button>
          <button disabled={locked || !overview.available} onClick={() => void pickExternal()}
            className="inline-flex min-h-9 flex-auto items-center justify-center gap-1.5 rounded-lg border border-border px-3 text-[13px] hover:bg-secondary disabled:opacity-50 sm:flex-none">
            <FilePlus2 className="hidden h-4 w-4 sm:block" />
            <span className="sm:hidden">{t('Add program')}</span>
            <span className="hidden sm:inline">{t('Add existing program')}</span>
          </button>
        </div>
      </div>

      {preparing && <PreparationNotice className="mt-3" />}
      {overview.signature === 'broken' && (
        <div role="note" className="mt-3 flex items-start gap-2 rounded-lg border border-border bg-secondary/50 px-3 py-2 text-xs text-muted-foreground">
          <ShieldOff className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span>{t('This build\'s signing keys cannot be used, so tools from the store cannot be installed.')}</span>
        </div>
      )}
      {notInstalledFailures.length > 0 && (
        <div role="status" className="mt-3 space-y-0.5 rounded-lg bg-halo-warning/10 px-3 py-2 text-xs text-halo-warning" data-testid="cli-delivery-failures">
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
      {overview.pendingCleanup > 0 && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {t('{{count}} removed version(s) are still used by a running command and will be deleted once it finishes, at the latest when Halo next starts.', { count: overview.pendingCleanup })}
        </p>
      )}

      {!overview.available ? (
        <p className="mt-6 text-sm text-muted-foreground">{t('Command-line tools are not available in this window.')}</p>
      ) : overview.tools.length === 0 && arriving.length === 0 ? (
        <div className="mt-10 flex flex-col items-center gap-2 text-center">
          <SquareTerminal className="h-8 w-8 text-muted-foreground" />
          <p className="text-sm font-medium">{t('No command-line tools yet')}</p>
          <p className="max-w-sm text-xs text-muted-foreground">{t('Import a command-line tool package, or add a program already on this computer.')}</p>
        </div>
      ) : (
        <ul className="mt-3 grid items-start gap-3 lg:grid-cols-2">
          {overview.tools.map(tool => (
            <CliToolCard key={tool.id} tool={tool} busy={locked || updatingId !== null}
              step={preparing?.[tool.id] ?? null}
              updating={updatingId === tool.id}
              updateResult={updateResult?.id === tool.id ? updateResult : null}
              deliveryFailures={overview.deliveryFailures.filter(f => f.id === tool.id)}
              onSetCurrent={version => void run(() => call(api.cliToolsSetCurrent({ id: tool.id, version })),
                t('{{name}} now uses {{version}}.', { name: tool.name, version }))}
              onToggle={() => void run(() => call(api.cliToolsSetDisabled({ id: tool.id, disabled: !tool.disabled })))}
              onReconfirm={() => void run(() => call(api.cliToolsReconfirmExternal({ id: tool.id })), t('Program re-confirmed.'))}
              onRemoveVersion={version => setPending({ kind: 'remove-version', tool, version })}
              onRemoveTool={() => setPending({ kind: 'remove-tool', tool })}
              onUpdate={version => void update(tool, version)}
            />
          ))}
          {arriving.map(id => (
            <li key={id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card p-4" data-testid={`cli-tool-${id}`}>
              <h3 className="truncate text-sm font-semibold">{id}</h3>
              <PreparationBadge step={preparing![id]} />
            </li>
          ))}
        </ul>
      )}

      {pending && (
        <ConfirmDialog
          variant="danger"
          title={pending.kind === 'remove-tool'
            ? t('Remove {{name}}?', { name: pending.tool.name })
            : t('Delete version {{version}}?', { version: pending.version.version })}
          message={pending.kind === 'remove-tool'
            ? t('All versions are removed. Files a running command still uses are deleted once it finishes. A program you added from this computer is not deleted.')
            : pending.version.source === 'external'
              ? t('Only the registration is removed. The program file on your computer is not deleted.')
              : t('Files a running command still uses are deleted once it finishes.')}
          confirmLabel={t('Delete')}
          cancelLabel={t('Cancel')}
          onConfirm={() => void confirmPending()}
          onCancel={() => setPending(null)}
        />
      )}
      {preview && (
        <CliImportDialog preview={preview} signatureUnchecked={overview.signature === 'off' && hasCatalog} publisherKeys={overview.signature !== 'off'}
          onClose={() => { void api.cliToolsCancelImport({ previewId: preview.previewId }); setPreview(null) }}
          onConfirm={async makeCurrent => {
            const ok = await run(() => call(api.cliToolsConfirmImport({ previewId: preview.previewId, makeCurrent })),
              t('{{name}} {{version}} imported.', { name: preview.name, version: preview.version }))
            setPreview(null)
            return ok
          }}
        />
      )}
      {externalPick && (
        <CliExternalDialog pick={externalPick}
          onClose={() => setExternalPick(null)}
          onSubmit={async input => {
            const res = await call(api.cliToolsRegisterExternal({ pickId: externalPick.pickId, ...input }))
            if (res.ok) {
              latestLoad.current++
              setOverview(res.data)
              setExternalPick(null)
              showToast({ title: t('Program added. The AI can run it as {{command}}.', { command: input.command }), variant: 'success', duration: 4000 })
              return null
            }
            if (res.code === 'EXPIRED') setExternalPick(null)
            return cliToolsErrorText(t, res.code, res.message)
          }}
        />
      )}
    </div>
  )
}

function CliToolCard({ tool, busy, step, updating, updateResult, deliveryFailures, onSetCurrent, onToggle, onReconfirm, onRemoveVersion, onRemoveTool, onUpdate }: {
  tool: CliToolView
  busy: boolean
  step: CliToolPreparationStep | null
  updating: boolean
  updateResult: CliToolInstallResult | null
  deliveryFailures: CliDeliveryFailureView[]
  onSetCurrent: (version: string) => void
  onToggle: () => void
  onReconfirm: () => void
  onRemoveVersion: (version: CliToolVersionView) => void
  onRemoveTool: () => void
  onUpdate: (version: string) => void
}) {
  const { t } = useTranslation()
  const currentView = tool.versions.find(v => v.current)
  const changed = currentView?.external?.changed
  const currentLabel = tool.current === null ? null : currentView?.source === 'external' ? t('Existing program') : tool.current
  return (
    <li className="rounded-xl border border-border bg-card p-4" data-testid={`cli-tool-${tool.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-semibold" title={tool.id}>{tool.name}</h3>
        </div>
        <span className="flex flex-wrap items-center gap-1.5">
          {tool.adminManaged && <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">{t('Delivered by your administrator')}</span>}
          {step
            ? <PreparationBadge step={step} />
            : <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusClass(tool.status)}`}>{statusLabel(t, tool.status)}</span>}
        </span>
      </div>
      {tool.description && <p className="mt-1.5 text-xs text-muted-foreground">{tool.description}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
        {tool.commands.map(c => <code key={c} className="rounded bg-secondary px-1.5 py-0.5 text-[11px]">{c}</code>)}
        {currentLabel && <span className="text-muted-foreground">{currentLabel}</span>}
      </div>

      {tool.status === 'revoked' && <p className="mt-2 text-xs text-halo-error">{t('Revoked by your administrator. It can no longer be run.')}</p>}
      {tool.status === 'delisted' && <p className="mt-2 text-xs text-halo-error">{t('No longer offered by the store. It can no longer be run; you can switch to a version from another source.')}</p>}
      {changed && (
        <div role="alert" className="mt-2 flex items-start gap-2 text-xs text-halo-warning">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="flex-1">{changed === 'missing'
            ? t('The program file is missing. It will not be run until you re-confirm.')
            : t('The program changed after you added it. It will not be run until you re-confirm.')}</span>
          <button disabled={busy} onClick={onReconfirm} className="flex-shrink-0 rounded-md border border-current px-2 py-0.5 font-medium disabled:opacity-50">{t('Re-confirm')}</button>
        </div>
      )}
      {tool.catalogUpdate && tool.status !== 'revoked' && (
        <div className="mt-2 flex items-center gap-2 text-xs">
          <span className="flex-1">{t('Update available: {{version}}', { version: tool.catalogUpdate })}</span>
          <button disabled={busy} onClick={() => onUpdate(tool.catalogUpdate!)} className="inline-flex flex-shrink-0 items-center gap-1 rounded-md bg-primary px-2.5 py-1 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
            {updating && <Loader2 className="h-3 w-3 animate-spin" />}{t('Update')}
          </button>
        </div>
      )}
      {deliveryFailures.map(f => (
        <p key={f.version} role="status" className="mt-2 text-xs text-halo-warning">
          {t('Version {{version}} from your administrator was not installed: {{reason}}', { version: f.version, reason: cliToolsErrorText(t, f.code, '') })}
        </p>
      ))}
      {updateResult && (
        <p role={updateResult.ok ? 'status' : 'alert'} className={`mt-2 text-xs ${updateResult.ok ? 'text-halo-success' : 'text-halo-error'}`}>{updateResult.text}</p>
      )}

      <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs">
        <button disabled={busy || tool.current === null} onClick={onToggle} className="text-foreground hover:underline disabled:opacity-50">
          {tool.disabled ? t('Enable') : t('Disable')}
        </button>
        {tool.adminManaged
          ? <span className="text-muted-foreground">{t('Can be disabled, not removed.')}</span>
          : tool.hasPreset
            ? <span className="text-muted-foreground">{t('Shipped with Halo: can be disabled, not removed.')}</span>
            : <button disabled={busy} onClick={onRemoveTool} className="text-halo-error hover:underline disabled:opacity-50">{t('Remove tool')}</button>}
      </div>

      <div className="mt-3 border-t border-border-faint pt-2.5">
        <Disclosure title={t('Details')} contentClassName="mt-2 space-y-3">
          {tool.skill && (
            <div className="text-xs" data-testid={`cli-tool-skill-${tool.id}`}>
              <p className="text-muted-foreground">{t('AI skill')}</p>
              <p className="mt-0.5 break-words">{tool.skill.description}</p>
              <p className="text-muted-foreground">{skillSourceLabel(t, tool.skill.source)}</p>
            </div>
          )}
          <div>
            <p className="mb-1 text-xs text-muted-foreground">{t('Installed versions. Switching applies to the next command.')}</p>
            <ul className="space-y-1">
              {tool.versions.map(v => (
                <li key={v.version} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1 text-xs">
                  <span className="font-mono">{v.source === 'external' ? t('Existing program') : v.version}</span>
                  {v.source !== 'external' && <span className="text-muted-foreground">{sourceLabel(t, v.source)}</span>}
                  {v.current && <span className="rounded bg-secondary px-1.5 text-[11px]">{t('Current')}</span>}
                  {v.withdrawn && <span className="rounded bg-halo-warning/10 px-1.5 text-[11px] text-halo-warning">{t('Withdrawn')}</span>}
                  {v.inUse && <span className="rounded bg-secondary px-1.5 text-[11px] text-muted-foreground">{t('In use by a running command')}</span>}
                  <span className="ml-auto flex gap-2">
                    {!v.current && !(v.external?.changed) && (
                      <button disabled={busy} onClick={() => onSetCurrent(v.version)} className="text-primary hover:underline disabled:opacity-50">{t('Set as current')}</button>
                    )}
                    {v.removable && (
                      <button disabled={busy} onClick={() => onRemoveVersion(v)} className="text-halo-error hover:underline disabled:opacity-50">{v.source === 'external' ? t('Remove registration') : t('Delete')}</button>
                    )}
                  </span>
                  {v.external && (
                    <div className="w-full text-[11px] text-muted-foreground">
                      <p className="break-all font-mono">{v.external.path}{v.external.interpreter === 'halo-node' ? ` · ${t('runs on Halo\'s Node.js')}` : ''}</p>
                      <p className="text-halo-warning">{t('Not managed by Halo; its dependencies may be updated outside Halo.')}</p>
                    </div>
                  )}
                  {v.withdrawn && <p className="w-full text-[11px] text-muted-foreground">{t('The store no longer offers this version. It still works; consider updating.')}</p>}
                </li>
              ))}
            </ul>
          </div>
        </Disclosure>
      </div>
    </li>
  )
}
