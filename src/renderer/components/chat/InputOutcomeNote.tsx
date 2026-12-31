import type { LiveInputOutcome } from '../../../shared/types/agent-input'
import { useTranslation } from '../../i18n'

export function InputOutcomeNote({ outcome, subtle = false }: { outcome: LiveInputOutcome; subtle?: boolean }) {
  const { t } = useTranslation()
  if (outcome === 'stopped') {
    return <span className={`text-[11px] leading-4 ${subtle ? 'text-subtle-foreground' : 'text-muted-foreground'}`}>{t('Stopped, not handled')}</span>
  }
  return (
    <span role="status" className="text-xs text-halo-warning">
      {outcome === 'rejected'
        ? t('Not delivered. Please send this message again.')
        : t('Delivery unconfirmed. Check the reply before resending.')}
    </span>
  )
}
