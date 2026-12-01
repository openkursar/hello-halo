import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { useAppStore } from '../../stores/app.store'
import type { EngineId } from '../../../shared/types/engine'
import { isInstallableEngine } from './engine-choices'

/** The way forward when the engine an engine picker shows cannot run. */
export function EngineSetupHint({ engineId, label }: { engineId: EngineId; label: string }) {
  const { t } = useTranslation()
  const openExternalRuntimeSettings = useAppStore(state => state.openExternalRuntimeSettings)
  if (!isInstallableEngine(engineId)) {
    return <p className="text-xs text-muted-foreground">{t('{{engine}} cannot run here. Choose another engine.', { engine: label })}</p>
  }
  if (api.isRemoteMode()) {
    return <p className="text-xs text-muted-foreground">{engineId === 'codex' ? t('Manage Codex in the desktop app hosting Halo.') : t('Manage Claude Code in the desktop app hosting Halo.')}</p>
  }
  return <button type="button" className="min-h-11 text-left text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 sm:min-h-0" onClick={() => openExternalRuntimeSettings(engineId)}>
    {engineId === 'codex' ? t('Install or connect Codex') : t('Install or connect Claude Code')}
  </button>
}
