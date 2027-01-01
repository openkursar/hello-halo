import { Loader2 } from 'lucide-react'
import type { CliToolPreparationStep, CliToolsOverview } from '../../../shared/types/cli-tools'
import { useTranslation } from '../../i18n'
import { useCliToolsStore } from '../../stores/cli-tools.store'
import { cliCatalogErrorText } from '../../services/cli-tools-labels'

export function ToolReadRetry({ catalog = false }: { catalog?: boolean }) {
  const { t } = useTranslation()
  const overviewFailed = useCliToolsStore(state => state.loadFailed)
  const catalogError = useCliToolsStore(state => catalog || state.catalogPreparation ? state.catalogError : null)
  const load = useCliToolsStore(state => state.load)
  const loadCatalog = useCliToolsStore(state => state.loadCatalog)
  if (!overviewFailed && !catalogError) return null
  return <p role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
    {catalogError ? cliCatalogErrorText(t, catalogError) : t('Failed to load command-line tools')}
    <button type="button" className="text-primary" onClick={() => {
      if (overviewFailed) void load(false, catalog ? 'store' : 'library')
      if (catalogError) void loadCatalog()
    }}>{t('Retry')}</button>
  </p>
}

export function arrivingTools(overview: CliToolsOverview | null) {
  const preparation = overview?.preparation
  if (!preparation) return []
  const installedIds = new Set(overview.tools.map(tool => tool.id))
  return Object.entries(preparation.pending)
    .filter(([id]) => !installedIds.has(id))
    .map(([id, step]) => ({ id, step, name: preparation.names?.[id] ?? id }))
}

export function PreparationNotice() {
  const { t } = useTranslation()
  return <p role="status" className="mb-3 flex items-center gap-2 text-xs text-muted-foreground" data-testid="cli-tools-preparing">
    <Loader2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0 animate-spin" />
    {t('Setting up the built-in command-line tools. This page updates when they are ready.')}
  </p>
}

export function PreparationBadge({ step }: { step: CliToolPreparationStep }) {
  const { t } = useTranslation()
  return <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
    {step === 'installing' && <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />}
    {step === 'installing' ? t('Installing') : t('Waiting to install')}
  </span>
}
