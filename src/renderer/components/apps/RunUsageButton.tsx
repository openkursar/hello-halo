import { lazy, Suspense, useState } from 'react'
import { ChartNoAxesColumn } from 'lucide-react'
import type { RunTokenUsage } from '../../../shared/apps/app-types'
import { api } from '../../api'
import { useSettledUsage } from '../../hooks/useSettledUsage'
import { useTranslation } from '../../i18n'
import { usageSummaryText } from '../../lib/usage-summary'
import { entryTokenSummary, runTokenBreakdown, runTokenTotal } from './run-tokens'

const UsageActivityDetail = lazy(() => import('../usage/UsageDetails').then(module => ({ default: module.UsageActivityDetail })))

interface RunUsageProps {
  runId: string
  summary?: RunTokenUsage
}

export function SessionUsage({ runId, summary, live }: RunUsageProps & { live: boolean }) {
  const { t, i18n } = useTranslation()
  const { data } = useSettledUsage('Read run usage', live ? null : runId, () => api.usageGetRunSummary({ runId }))
  const label = data && data.status !== 'running'
    ? usageSummaryText(data.own, data.includingDelegates, i18n.language, t, 'run') : ''
  return <RunUsageButton runId={runId} summary={live ? undefined : summary} sessionLabel={label} />
}

export function RunUsageButton({ runId, summary, sessionLabel }: RunUsageProps & { sessionLabel?: string }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const inSession = sessionLabel !== undefined
  const entry = entryTokenSummary(summary)
  const saved = entry && t('Entry summary: {{tokens}} tokens', { tokens: runTokenTotal(entry) })
  const breakdown = entry && runTokenBreakdown(entry, t)
  const label = sessionLabel || saved || t('View run usage')
  return <>
    <button type="button" aria-haspopup="dialog" aria-label={inSession ? undefined : t('View run usage')}
      title={sessionLabel ? t('View run usage') : breakdown} onClick={() => setOpen(true)}
      className="inline-flex min-h-7 min-w-0 max-w-full items-center gap-1 rounded-sm text-left text-xs tabular-nums text-muted-foreground transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <ChartNoAxesColumn size={13} className="shrink-0" aria-hidden />
      <span className="break-words">{label}</span>
    </button>
    {open && <Suspense fallback={<span role="status" className="text-xs text-muted-foreground">{t('Loading…')}</span>}>
      <UsageActivityDetail activityId={`run:${runId}`} close={() => setOpen(false)} hideOriginal={inSession}
        fallback={entry && <div className="space-y-2 pt-4 text-sm">
          <p>{t('No detailed usage was recorded for this run. Only the activity entry summary is available.')}</p>
          <p className="font-medium tabular-nums">{saved}</p>
          <p className="whitespace-pre-line tabular-nums text-muted-foreground">{breakdown}</p>
        </div>} />
    </Suspense>}
  </>
}
