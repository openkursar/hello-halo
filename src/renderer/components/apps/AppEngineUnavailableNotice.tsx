import { useTranslation } from '../../i18n'
import type { EngineId } from '../../../shared/types/engine'
import { isInstallableEngine } from '../ai-config/engine-choices'
import { EngineSetupHint } from '../ai-config/EngineSetupHint'

/** A digital human runs unattended, so its settings say what a missing engine stops before the way forward. */
export function AppEngineUnavailableNotice({ engineId, label }: { engineId: EngineId; label: string }) {
  const { t } = useTranslation()
  return <div role="alert" className="space-y-1">
    <p className="text-xs text-destructive">{isInstallableEngine(engineId)
      ? t('{{engine}} is not set up yet, so this digital human cannot reply or run its tasks. Your choice is kept.', { engine: label })
      : t('This digital human cannot reply or run its tasks for now. Your choice is kept.')}</p>
    <EngineSetupHint engineId={engineId} label={label} />
  </div>
}
