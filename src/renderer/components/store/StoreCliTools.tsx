/**
 * Command-line tools — the store tab listing the tools the organization's
 * store offers, drawn like the store's other cards: a card to browse, and its
 * detail to install from.
 *
 * Nothing is downloaded until the user installs a version from a detail; the
 * main process verifies the package against the catalog before it can run.
 */

import { useEffect } from 'react'
import { AlertCircle, Check, Loader2 } from 'lucide-react'
import type { CliCatalogTool } from '../../../shared/store/store-types'
import type { CliToolPreparationStep } from '../../../shared/types/cli-tools'
import { useAppsPageStore } from '../../stores/apps-page.store'
import { useCliToolsStore } from '../../stores/cli-tools.store'
import { useFollowCliToolChanges } from '../../hooks/useFollowCliToolChanges'
import { PreparationBadge, PreparationNotice } from '../cli-tools/CliToolPreparation'
import { useTranslation } from '../../i18n'
import { authLabel, cliCatalogErrorText, installTarget, sideEffectsLabel, toolDescription } from '../../services/cli-tools-labels'
import { CliToolIcon } from '../apps/CliToolIcon'
import { StoreNotice } from './StoreNotice'

function matchesQuery(tool: CliCatalogTool, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  if (tool.displayName.toLowerCase().includes(q) || tool.id.toLowerCase().includes(q)) return true
  return tool.versions.some(version => version.commands.some(command => command.toLowerCase().includes(q)))
}

export function StoreCliTools({ reloadKey = 0 }: { reloadKey?: number }) {
  const { t } = useTranslation()
  const searchQuery = useAppsPageStore(s => s.storeSearchQuery)
  const open = useAppsPageStore(s => s.setStoreCliSelectedId)
  const catalog = useCliToolsStore(s => s.catalog)
  const catalogError = useCliToolsStore(s => s.catalogError)
  const loadCatalog = useCliToolsStore(s => s.loadCatalog)
  const installed = useCliToolsStore(s => s.overview?.tools)
  const loadOverview = useCliToolsStore(s => s.load)
  const preparing = useCliToolsStore(s => s.catalogPreparing)
  useFollowCliToolChanges()

  useEffect(() => {
    void loadCatalog()
    // What an installed tool does is known locally; the catalog carries no description.
    void loadOverview()
  }, [loadCatalog, loadOverview, reloadKey])

  if (!catalog) {
    return (
      <div className="w-full px-6 sm:px-10 pt-4 pb-6">
        {catalogError ? (
          <StoreNotice
            icon={<AlertCircle className="w-6 h-6 text-destructive" />}
            title={t('Failed to load command-line tools')}
            desc={cliCatalogErrorText(t, catalogError)}
            action={
              <button type="button" onClick={() => void loadCatalog()}
                className="px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 transition-colors">
                {t('Retry')}
              </button>
            }
          />
        ) : (
          <div className="flex justify-center py-16"><Loader2 className="w-6 h-6 animate-spin text-muted-foreground" /></div>
        )}
      </div>
    )
  }

  const shownTools = catalog.filter(tool => matchesQuery(tool, searchQuery))
  return (
    <div className="w-full px-6 sm:px-10 pt-4 pb-6">
      {catalogError && (
        <p role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {cliCatalogErrorText(t, catalogError)}
          <button type="button" onClick={() => void loadCatalog()} className="text-primary">{t('Retry')}</button>
        </p>
      )}
      {preparing && <PreparationNotice className="mb-3" />}
      {catalog.length === 0 ? (
        <div className="rounded-[10px] border border-border-soft bg-card py-12 text-center text-[13px] text-muted-foreground">
          {t('No command-line tools are available yet')}
        </div>
      ) : shownTools.length === 0 ? (
        <div className="rounded-[10px] border border-border-soft bg-card py-12 text-center text-[13px] text-muted-foreground">
          {t('No matching command-line tools')}
        </div>
      ) : (
        <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {shownTools.map(tool => {
            const local = installed?.find(item => item.id === tool.id)
            return (
              <li key={tool.id} className="flex">
                <CliToolCard tool={tool} description={local ? toolDescription(local) : undefined} step={preparing?.[tool.id] ?? null} onOpen={() => open(tool.id)} />
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

interface CliToolCardProps {
  tool: CliCatalogTool
  description?: string
  step: CliToolPreparationStep | null
  onOpen: () => void
}

function CliToolCard({ tool, description, step, onOpen }: CliToolCardProps) {
  const { t } = useTranslation()
  const target = installTarget(tool)
  const current = tool.installed?.current ?? null
  const shown = target ?? tool.versions[0]
  const facts = shown ? [sideEffectsLabel(t, shown.sideEffects), authLabel(t, shown.auth)].filter((fact): fact is string => fact !== null) : []
  const updateAvailable = !tool.revoked && !!target && !!current && current !== target.version

  return (
    <div role="button" tabIndex={0} onClick={onOpen} data-testid={`store-cli-tool-${tool.id}`}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen() } }}
      className="flex flex-col gap-2.5 w-full text-left p-4 rounded-[10px] border border-border-soft bg-card transition-all cursor-pointer hover:border-border hover:shadow-sm focus:outline-none focus:ring-1 focus:ring-primary">
      <div className="flex items-start gap-3">
        <CliToolIcon size="md" />
        <div className="flex-1 min-w-0">
          <span className="block text-sm font-semibold text-foreground truncate" title={tool.id}>{tool.displayName}</span>
          {!!shown?.commands.length && <p className="text-xs text-muted-foreground mt-[3px] truncate font-mono">{shown.commands.join(' · ')}</p>}
        </div>
        {shown && <span className="flex-shrink-0 text-[11px] text-muted-foreground/70">v{shown.version}</span>}
      </div>
      <p className="text-xs text-muted-foreground leading-relaxed line-clamp-2 min-h-[2.5rem]">{description}</p>
      {facts.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {facts.map(fact => (
            <span key={fact} className="text-[10.5px] leading-4 px-1.5 py-px rounded bg-muted/40 text-muted-foreground/70 whitespace-nowrap">{fact}</span>
          ))}
        </div>
      )}
      <div className="flex items-center gap-1.5 mt-auto text-xs text-muted-foreground">
        {tool.revoked
          ? <span className="text-destructive">{t('Revoked')}</span>
          : !target && <span className="text-halo-warning">{t('Not available for this device')}</span>}
        {step
          ? <PreparationBadge step={step} className="ml-auto" />
          : updateAvailable
          ? <span className="ml-auto flex-shrink-0 text-halo-success">{t('Update available')}</span>
          : current && (
            <span className="ml-auto flex items-center gap-0.5 flex-shrink-0 text-muted-foreground/60">
              <Check className="w-3 h-3" />{t('Installed')}
            </span>
          )}
      </div>
    </div>
  )
}
