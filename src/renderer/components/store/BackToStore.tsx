import { ArrowLeft } from 'lucide-react'
import { useTranslation } from '../../i18n'

/** Borderless muted back link at the top of a store detail, inside its centered column. */
export function BackToStore({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-1.5 text-[13px] text-muted-foreground hover:text-primary transition-colors"
    >
      <ArrowLeft className="w-3.5 h-3.5" />
      {t('Back to Store')}
    </button>
  )
}
