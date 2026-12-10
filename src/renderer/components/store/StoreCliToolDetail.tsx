/**
 * One command-line tool of the store, laid out like the store's other details:
 * what it is and the one action it offers — install, update, or none when it
 * is current, revoked or does not run here. Installing asks nothing first: an
 * earlier version stays installed.
 */

import { useEffect } from 'react'
import { Check, Download, Loader2 } from 'lucide-react'
import { useAppsPageStore } from '../../stores/apps-page.store'
import { useCliToolsStore } from '../../stores/cli-tools.store'
import { useCliToolInstall } from '../../hooks/useCliToolInstall'
import { useFollowCliToolChanges } from '../../hooks/useFollowCliToolChanges'
import { PreparationBadge, PreparationNotice } from '../cli-tools/CliToolPreparation'
import { useTranslation } from '../../i18n'
import { authLabel, installTarget, sideEffectsLabel, toolDescription } from '../../services/cli-tools-labels'
import { CliToolIcon } from '../apps/CliToolIcon'
import { BackToStore } from './BackToStore'

export function StoreCliToolDetail({ toolId }: { toolId: string }) {
  const { t } = useTranslation()
  const select = useAppsPageStore(s => s.setStoreCliSelectedId)
  const tool = useCliToolsStore(s => s.catalog?.find(item => item.id === toolId))
  const catalogRead = useCliToolsStore(s => s.catalog !== null)
  const local = useCliToolsStore(s => s.overview?.tools.find(item => item.id === toolId))
  const loadCatalog = useCliToolsStore(s => s.loadCatalog)
  const loadOverview = useCliToolsStore(s => s.load)
  const setCatalogTool = useCliToolsStore(s => s.setCatalogTool)
  const preparing = useCliToolsStore(s => s.catalogPreparing)
  useFollowCliToolChanges()
  const { busyId, result, install } = useCliToolInstall(updated => {
    setCatalogTool(updated)
    void loadOverview()
  })
  useEffect(() => { if (!catalogRead) void loadCatalog() }, [catalogRead, loadCatalog])
  const back = () => select(null)

  if (!tool) {
    return (
      <div className="flex-1 flex flex-col overflow-hidden bg-background">
        <div className="w-full max-w-[880px] mx-auto px-4 sm:px-6 pt-5"><BackToStore onClick={back} /></div>
        <div className="flex-1 flex items-center justify-center">
          {catalogRead
            ? <p className="text-sm text-muted-foreground">{t('This tool is no longer in the store.')}</p>
            : <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />}
        </div>
      </div>
    )
  }

  const target = installTarget(tool)
  const current = tool.installed?.current ?? null
  const shown = target ?? tool.versions[0]
  const busy = busyId === tool.id
  const description = local ? toolDescription(local) : undefined
  const heading = 'text-xs font-semibold uppercase tracking-wide text-muted-foreground'
  const quiet = 'flex items-center gap-1.5 px-4 py-2 text-sm font-medium bg-background border border-border-soft text-muted-foreground rounded-lg cursor-default'

  const step = preparing?.[tool.id]
  const action = step ? (
    <PreparationBadge step={step} className="px-4 py-2 text-sm" />
  ) : tool.revoked ? (
    <button type="button" disabled className={quiet}>{t('Revoked')}</button>
  ) : !target ? (
    <button type="button" disabled className={quiet}>{t('Not available for this device')}</button>
  ) : current === target.version ? (
    <button type="button" disabled className={quiet}><Check className="w-4 h-4" />{t('Installed')}</button>
  ) : (
    <button type="button" disabled={busyId !== null || preparing !== null} onClick={() => void install({ id: tool.id, name: tool.displayName }, target.version)}
      className={`flex items-center gap-1.5 px-4 py-2 text-sm rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${current
        ? 'bg-halo-success text-white hover:bg-halo-success/90'
        : 'bg-primary text-primary-foreground hover:bg-primary/90'}`}>
      {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
      {current ? t('Update to v{{version}}', { version: target.version }) : t('Install')}
    </button>
  )

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-background" data-testid={`store-cli-tool-detail-${tool.id}`}>
      <div className="flex-shrink-0 w-full max-w-[880px] mx-auto px-4 sm:px-6 pt-5 pb-[18px] border-b border-border-soft">
        <BackToStore onClick={back} />
        <div className="flex items-start gap-4 mt-3.5">
          <CliToolIcon size="lg" />
          <div className="min-w-0 flex-1">
            <h1 className="text-[19px] font-bold text-foreground break-words" title={tool.id}>{tool.displayName}</h1>
            <div className="flex items-center gap-1.5 mt-2 flex-wrap text-xs text-muted-foreground">
              {!!shown?.commands.length && <><span className="font-mono">{shown.commands.join(' · ')}</span><span aria-hidden="true">·</span></>}
              {shown && <span>v{shown.version}</span>}
            </div>
          </div>
          <div className="flex-shrink-0 self-end flex flex-wrap justify-end items-center gap-3">{action}</div>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-[880px] mx-auto px-4 sm:px-6 pt-[22px] pb-8 space-y-6">
          {preparing && <PreparationNotice />}
          {result && (
            <p role={result.ok ? 'status' : 'alert'} className={`text-sm ${result.ok ? 'text-halo-success' : 'text-halo-error'}`}>{result.text}</p>
          )}
          {tool.revoked && <p className="text-sm text-destructive">{t('Revoked by your administrator. It can no longer be run.')}</p>}
          {!tool.revoked && !target && <p className="text-sm text-halo-warning">{t('This version does not run on this computer.')}</p>}
          {current && current !== target?.version && !tool.revoked && (
            <p className="text-xs text-muted-foreground">{t('Installed {{version}}', { version: current })}</p>
          )}

          {description && (
            <div className="space-y-2">
              <h2 className={heading}>{t('Description')}</h2>
              <p className="text-sm text-foreground whitespace-pre-wrap">{description}</p>
            </div>
          )}

          {!!shown?.commands.length && (
            <div className="space-y-2">
              <h2 className={heading}>{t('Commands')}</h2>
              <div className="space-y-1 rounded-lg bg-secondary p-3 font-mono text-xs text-foreground">
                {shown.commands.map(command => <div key={command}>{command}</div>)}
              </div>
              <p className="text-xs text-muted-foreground">{t('The AI runs these commands directly when a task needs them.')}</p>
            </div>
          )}

          {shown && (
            <div className="space-y-2">
              <h2 className={heading}>{t('Technical details')}</h2>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
                <dt className="text-muted-foreground">{t('Tool ID')}</dt><dd className="min-w-0 break-all font-mono">{tool.id}</dd>
                <dt className="text-muted-foreground">{t('Side effects')}</dt><dd>{sideEffectsLabel(t, shown.sideEffects) ?? t('Not declared')}</dd>
                <dt className="text-muted-foreground">{t('Sign-in')}</dt><dd>{authLabel(t, shown.auth) ?? t('Not declared')}</dd>
              </dl>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
