/** The centred time above the message that starts a stretch of conversation (see `transcript/time-label`). */

import { useTranslation, getCurrentLanguage } from '../../i18n'
import { formatTranscriptTime } from '../../utils/format-time'

export function TranscriptTimeLabel({ timestamp, className = '' }: { timestamp: string; className?: string }) {
  const { t } = useTranslation()
  return (
    <div className={`pb-3 text-center text-xs text-faint-foreground select-none ${className}`}>
      <time dateTime={timestamp}>{formatTranscriptTime(Date.parse(timestamp), t, Date.now(), getCurrentLanguage())}</time>
    </div>
  )
}
