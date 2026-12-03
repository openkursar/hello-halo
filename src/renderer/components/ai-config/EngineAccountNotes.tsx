import { getCurrentLanguage, useTranslation } from '../../i18n'
import type { EngineId } from '../../../shared/types/engine'
import type { EngineSourceDescriptor, EngineSourceIssueCode } from '../../../shared/engine-source'
import { groupIncompatibleEngines } from './engine-choices'

/** Why an engine picker greys out engines the selected model account cannot serve. */
export function EngineAccountNotes({ engineIds, source, chosen, labels }: {
  engineIds: readonly EngineId[]
  source: EngineSourceDescriptor | null | undefined
  chosen: EngineId
  labels: Record<EngineId, string>
}) {
  const { t } = useTranslation()
  const groups = groupIncompatibleEngines(engineIds, source, chosen)
  if (groups.length === 0) return null
  const reason = (code: EngineSourceIssueCode, engines: string): string => {
    if (code === 'delegated-requires-cc') return t('This model account works only with Claude Code, so {{engines}} cannot be used.', { engines })
    if (code === 'codex-unsupported-group') return t('{{engines}} cannot use a load-balancing group. Choose a single model account to use it.', { engines })
    return t('{{engines}} needs an OpenAI-compatible model account (Chat Completions or Responses).', { engines })
  }
  const list = new Intl.ListFormat(getCurrentLanguage(), { style: 'long', type: 'conjunction' })
  return <>
    {groups.map(({ code, engineIds: blocked }) => (
      <p key={code} className="text-xs text-muted-foreground">{reason(code, list.format(blocked.map(engineId => labels[engineId])))}</p>
    ))}
  </>
}
