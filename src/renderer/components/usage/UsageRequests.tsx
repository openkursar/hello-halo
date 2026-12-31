import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ActivityDetail } from '../../../shared/types/usage'
import { useTranslation } from '../../i18n'
import { formatInteger, formatUsageTime, formatWorkTime, UNKNOWN_USAGE, usageComponentRows } from '../../lib/usage-format'
import { Disclosure } from '../ui/Disclosure'
import { inputBasisLabel, inputFlagLabel, retryLabel, statusLabel, toolLabel } from './usage-labels'
import { ActivityStatus } from './UsageActivitySummary'
import { SelectedInputSource, selectedSource, UsageInputComposition, type InputFocus } from './UsageInputComposition'

type Attempt = ActivityDetail['attempts'][number]

function requestLabel(attempt: Attempt, showExecution: boolean, t: ReturnType<typeof useTranslation>['t']) {
  return [
    showExecution && attempt.executionNumber != null && t('Execution {{n}}', { n: formatInteger(attempt.executionNumber) }),
    attempt.requestNumber != null ? t('Request {{n}}', { n: formatInteger(attempt.requestNumber) }) : t('Observation order'),
    attempt.attempt > 1 && t('Retry {{n}}', { n: formatInteger(attempt.attempt - 1) }),
  ].filter(Boolean).join(' · ')
}

function RequestEvidence({ attempt }: { attempt: Attempt }) {
  const { t } = useTranslation()
  const { components, inputProfile, reportedInput, dispatchDetails } = attempt
  const total = inputProfile?.categories.length ? inputProfile.categories.reduce((sum, [, value]) => sum + value, 0) : null
  const difference = reportedInput == null || total == null || inputProfile?.coverage !== 'complete' ? null : total - reportedInput
  const compareSends = dispatchDetails.length > 1 || attempt.accountSwitches > 0 || attempt.attempt > 1 || dispatchDetails[0]?.dispatch > 1
  return <>
    <p>{[
      attempt.executionNumber != null && t('Execution {{n}}', { n: formatInteger(attempt.executionNumber) }),
      attempt.attempt > 1 && t('Retry {{n}}', { n: formatInteger(attempt.attempt - 1) }),
      attempt.model || t('Unknown model'), attempt.account, statusLabel(attempt.outcome, t),
    ].filter(Boolean).join(' · ')}</p>
    <p className="text-muted-foreground">{[
      attempt.startedAt == null ? t('Observation order') : formatUsageTime(attempt.startedAt, true),
      t('First response {{time}}', { time: formatWorkTime(attempt.firstTokenMs) }),
      t('Duration {{time}}', { time: formatWorkTime(attempt.durationMs) }),
      retryLabel(attempt.retryReason, t),
      attempt.accountSwitches > 0 && t('Switched account {{n}} time(s)', { n: formatInteger(attempt.accountSwitches) }),
    ].filter(Boolean).join(' · ')}</p>
    {components.unsettledEstimate && <p>{t('Not included in totals')} · {[
      components.unsettledEstimate.input != null && t('Estimated input: {{n}}', { n: formatInteger(components.unsettledEstimate.input) }),
      components.unsettledEstimate.output != null && t('Estimated output: {{n}}', { n: formatInteger(components.unsettledEstimate.output) }),
    ].filter(Boolean).join(' · ')}</p>}
    {reportedInput != null && <p>{t('Reported input including cache: {{n}}', { n: formatInteger(reportedInput) })}</p>}
    {inputProfile && <div className="space-y-1 text-muted-foreground">
      <p>{[inputBasisLabel(inputProfile.basis, t), t('Estimator v{{n}}', { n: inputProfile.estimatorVersion }),
        inputProfile.coverage === 'partial' && t('Partial estimate'), ...inputProfile.flags.map(flag => inputFlagLabel(flag, t)),
      ].filter(Boolean).join(' · ')}</p>
      {total != null && <p><span className="font-medium text-foreground">{t('≈ {{n}} tokens', { n: formatInteger(total) })}</span> · {t('Estimated locally. Not added to the total.')}</p>}
      {difference != null && <p>{difference === 0 ? t('Matches reported input')
        : difference < 0 ? t('{{n}} below reported input', { n: formatInteger(-difference) }) : t('{{n}} above reported input', { n: formatInteger(difference) })}</p>}
    </div>}
    {compareSends && dispatchDetails.length > 0 && <div>
      <h4 className="font-medium">{t('Actual sends')}</h4>
      {dispatchDetails.map(send => <p key={send.dispatch} className="mt-1 text-muted-foreground">{[
        t('Send {{n}}', { n: formatInteger(send.dispatch) }), send.model || t('Unknown model'), send.account, statusLabel(send.outcome, t), retryLabel(send.reason, t),
        send.coverage === 'none' ? UNKNOWN_USAGE : t('{{n}} tokens', { n: formatInteger(send.total) }),
        send.estimated > 0 && t('Including {{n}} estimated', { n: formatInteger(send.estimated) }),
        send.coverage === 'partial' && t('Incomplete usage record'),
      ].filter(Boolean).join(' · ')}</p>)}
    </div>}
  </>
}

function callNotes(attempt: Attempt, showModel: boolean, t: ReturnType<typeof useTranslation>['t']) {
  return [
    showModel && (attempt.model || t('Unknown model')), retryLabel(attempt.retryReason, t),
    attempt.accountSwitches > 0 && t('Switched account {{n}} time(s)', { n: formatInteger(attempt.accountSwitches) }),
    attempt.estimated > 0 && t('Including {{n}} estimated', { n: formatInteger(attempt.estimated) }),
    attempt.components.unsplittable ? t('Some token counts cannot be separated reliably.') : attempt.coverage === 'partial' && t('Incomplete usage record'),
  ].filter(Boolean).join(' · ')
}

function FocusedCall({ attempt, showExecution }: { attempt: Attempt; showExecution: boolean }) {
  const { t } = useTranslation()
  return <div className="mb-2 break-words tabular-nums">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
      <h3 className="font-semibold text-primary">{requestLabel(attempt, showExecution, t)}</h3>
      <ActivityStatus status={attempt.outcome} />
      <span className="text-xs text-muted-foreground">{formatWorkTime(attempt.durationMs)}</span>
      <strong className="ml-auto font-semibold">{attempt.coverage === 'none' ? UNKNOWN_USAGE : t('{{n}} tokens', { n: formatInteger(attempt.total) })}</strong>
    </div>
    <p className="mt-1 text-xs text-muted-foreground">{callNotes(attempt, true, t)}</p>
  </div>
}

function SelectedRequest({ attempt, merged, focused, showExecution, linkedTools, input }: {
  attempt: Attempt; merged: boolean; focused: boolean; showExecution: boolean; linkedTools: boolean; input?: InputFocus
}) {
  const { t } = useTranslation()
  const { inputProfile, tools } = attempt
  const source = input && selectedSource(inputProfile, input)
  return <section aria-label={t('Selected request')} className="min-w-0 tabular-nums">
    {input && <SelectedInputSource focus={input} source={source} />}
    {!merged && <div className="mb-3 border-b border-border-soft pb-3">
      {focused && <FocusedCall attempt={attempt} showExecution={showExecution} />}
      <dl aria-label={t('Token breakdown')} className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs text-muted-foreground sm:grid-flow-col sm:auto-cols-fr sm:grid-cols-none">
        {usageComponentRows(attempt.components).map(({ label, value, reasoning }) => <div key={label} className="min-w-0 break-words">
          <dt>{label}</dt>
          <dd className="mt-0.5 text-sm font-medium tabular-nums text-foreground">{value == null ? UNKNOWN_USAGE : formatInteger(value)}</dd>
          {reasoning != null && reasoning > 0 && <dd>{t('of which reasoning {{n}}', { n: formatInteger(reasoning) })}</dd>}
        </div>)}
      </dl>
    </div>}
    {inputProfile ? <UsageInputComposition profile={inputProfile} names={attempt.sourceNames} selected={source} />
      : <p className="pb-3 text-xs text-muted-foreground">{t('Input composition is unavailable for this attempt.')}</p>}
    {linkedTools && !!tools?.length && <div className="space-y-1 pb-4 text-xs">
      <h4 className="font-medium">{t('Tools called by this request')}</h4>
      <p className="break-words">{tools.map(tool => [toolLabel(tool.name, tool.serverName, t), tool.serverName].filter(Boolean).join(' · ')).join(', ')}</p>
      {attempt.moreTools && <p className="text-muted-foreground">{t('Only the first records are shown here.')}</p>}
      <p className="text-muted-foreground">{t('Results can contribute to later requests, not this one.')}</p>
    </div>}
    <div className="border-t border-border-soft pt-1 text-xs [&>button]:min-h-9 [&>button]:text-[13px] [&>button]:text-muted-foreground">
      <Disclosure title={t('Request and send details')} contentClassName="space-y-3 break-words">
        <RequestEvidence attempt={attempt} />
      </Disclosure>
    </div>
  </section>
}

const requestColumns = 'grid grid-cols-[minmax(0,1fr)_minmax(5.25rem,25%)_17%_23%] items-center gap-x-1 px-2 sm:grid-cols-[minmax(0,1fr)_21%_18%_22%] sm:gap-x-3 sm:px-3'

function RequestRow({ attempt, open, toggle, showModel, showExecution, children }: {
  attempt: Attempt; open: boolean; toggle: () => void; showModel: boolean; showExecution: boolean; children: ReactNode
}) {
  const { t } = useTranslation()
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (open) button.current?.scrollIntoView({ block: 'nearest' })
  }, [open])
  const label = requestLabel(attempt, showExecution, t)
  const model = attempt.model || t('Unknown model')
  const notes = callNotes(attempt, showModel, t)
  const duration = formatWorkTime(attempt.durationMs)
  const amount = attempt.coverage === 'none' ? UNKNOWN_USAGE : formatInteger(attempt.total)
  const tokens = attempt.coverage === 'none' ? UNKNOWN_USAGE : t('{{n}} tokens', { n: amount })
  return <li className={`rounded-r-lg border-l-2 ${open ? 'border-primary bg-primary/5' : 'border-transparent'}`}>
    <button ref={button} type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={toggle}
      aria-label={[label, !showModel && model, attempt.account, statusLabel(attempt.outcome, t), duration, tokens, notes].filter(Boolean).join(' · ')}
      className={`${requestColumns} min-h-11 w-full scroll-mb-[min(35vh,16rem)] rounded-r-lg py-2 text-left text-[13px] tabular-nums hover:bg-secondary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary sm:text-sm`}>
      <span className={`flex min-w-0 items-center gap-1 break-words sm:gap-2 ${open ? 'font-semibold text-primary' : 'font-medium'}`}>
        <ChevronRight size={15} aria-hidden="true" className={`shrink-0 ${open ? 'rotate-90' : 'text-muted-foreground'}`} />
        <span className="min-w-0">{label}</span>
      </span>
      <ActivityStatus status={attempt.outcome} />
      <span className="break-words text-right text-muted-foreground">{duration}</span>
      <span className="break-words text-right font-medium sm:text-[15px]">{amount}</span>
      {notes && <span className="col-span-full mt-1 break-words pl-5 text-xs text-muted-foreground sm:pl-6">{notes}</span>}
    </button>
    {open && <div id={id} className="px-3 pb-2 pt-1 sm:pl-9 sm:pr-3">{children}</div>}
  </li>
}

export function UsageRequests({ attempts, requestId, selectedAttempt, showModel, showExecution, merged, singleCall, input, linkedTools }: {
  attempts: Attempt[]; requestId?: string; selectedAttempt?: number; showModel: boolean; showExecution: boolean
  merged: boolean; singleCall: boolean; input?: InputFocus; linkedTools: boolean
}) {
  const { t } = useTranslation()
  const target = requestId ? attempts.findIndex(item =>
    item.requestId === requestId && (selectedAttempt == null || item.attempt === selectedAttempt)) : -1
  const [openIndex, setOpenIndex] = useState(target)
  if (!attempts.length || (requestId && target < 0)) return <>
    {input && <SelectedInputSource focus={input} />}
    <p className="mt-3 text-xs text-muted-foreground">{t('No model request details on this page.')}</p>
  </>
  const focused = (singleCall || !!requestId) && attempts.length === 1
  const details = (index: number) => <SelectedRequest attempt={attempts[index]} merged={merged} focused={focused}
    showExecution={showExecution} linkedTools={linkedTools} input={index === target ? input : undefined} />
  if (merged || focused) return <div className={input ? undefined : 'mt-3'}>{details(0)}</div>
  return <div className="-mx-2 mt-2 sm:-mx-3">
    <div aria-hidden="true" className={`${requestColumns} break-words border-l-2 border-transparent py-1.5 text-xs text-muted-foreground`}>
      <span className="pl-5 sm:pl-6">{t('Request')}</span><span>{t('Status')}</span>
      <span className="text-right">{t('Duration')}</span><span className="text-right">{t('Tokens')}</span>
    </div>
    <ul>
      {attempts.map((attempt, index) => <RequestRow key={JSON.stringify([attempt.executionId, attempt.requestId, attempt.attempt])}
        attempt={attempt} open={index === openIndex} toggle={() => setOpenIndex(index === openIndex ? -1 : index)} showModel={showModel} showExecution={showExecution}>
        {index === openIndex && details(index)}
      </RequestRow>)}
    </ul>
  </div>
}
