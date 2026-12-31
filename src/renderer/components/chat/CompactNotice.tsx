import { useTranslation } from '../../i18n'
import { formatTokens } from '../../lib/usage-format'
import type { CompactInfo } from '../../types'

interface CompactNoticeProps extends CompactInfo {
  className?: string
}

export function CompactNotice({ trigger, preTokens, className = '' }: CompactNoticeProps) {
  const { t } = useTranslation()
  const measured = trigger === 'auto' && Number.isFinite(preTokens) && preTokens > 0
  return (
    <div className={`my-4 flex justify-center ${className}`}>
      <div className="inline-flex items-center gap-2 rounded-full bg-secondary/50 px-4 py-2 text-xs text-muted-foreground">
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-halo-warning/60" />
        <span>{measured ? t('Context compressed · {{n}} tokens before compression', { n: formatTokens(preTokens) }) : t('Context compressed')}</span>
      </div>
    </div>
  )
}
