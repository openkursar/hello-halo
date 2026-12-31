import type { ReactNode } from 'react'
import type { ActivityRow } from '../../../shared/types/usage'
import { useTranslation } from '../../i18n'
import { formatInteger, formatUsageTime } from '../../lib/usage-format'
import { activityHeading } from './usage-labels'

export function UsageActivityLine({ label, fallback, at, clock, status, metrics, onOpen, disabled, precise, position }: {
  label?: ActivityRow['label']; fallback?: string; at: number; clock?: Intl.DateTimeFormat; status: ReactNode; metrics: ReactNode
  onOpen?: () => void; disabled?: boolean; precise?: boolean; position?: number
}) {
  const { t } = useTranslation()
  const heading = label ? activityHeading(label, t, true) : { title: fallback, context: undefined }
  const title = label?.turnPreview || heading.title
  const context = label?.turnPreview && title !== heading.title ? [heading.title, heading.context].filter(Boolean).join(' · ') : heading.context
  const layout = 'grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-md py-2.5 text-left text-xs sm:px-2'
  const content = <>
    <span className="line-clamp-2 min-w-0 break-words text-sm font-medium" title={title}>{title}</span>
    <span className="col-span-full row-start-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-muted-foreground">
      <span className="flex min-w-0 flex-[1_1_12rem] flex-wrap items-center gap-x-1.5 gap-y-0.5">
        {context && <span className="max-w-full truncate" title={context}>{context}</span>}
        <span className="tabular-nums">{clock ? clock.format(at) : formatUsageTime(at, precise)}{position != null && <> · {t('Row {{n}}', { n: formatInteger(position) })}</>}</span>
      </span>
      <span className="ml-auto shrink-0">{status}</span>
    </span>
    <span className="col-start-2 row-start-1 flex max-w-[47vw] flex-wrap items-baseline justify-end gap-x-2 text-right tabular-nums sm:max-w-none sm:gap-x-4">{metrics}</span>
  </>
  return <li>{onOpen ? <button type="button" disabled={disabled} onClick={onOpen} className={`${layout} hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary`}>{content}</button>
    : <div className={layout}>{content}</div>}</li>
}
