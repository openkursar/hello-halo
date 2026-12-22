import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Popover, PopoverAnchor, PopoverContent } from '../ui/Popover'
import { Timer } from 'lucide-react'
import type { TeamCheckView, TeamDetail } from '../../../shared/apps/team-types'
import { useTranslation } from '../../i18n'
import { useTeamStore } from '../../stores/team.store'
import { formatStandingTime, STANDING_MARK, StandingWorkPopover, type StandingItem } from '../chat/StandingWork'
import { describeRhythm } from './check-format'

/**
 * The periodic checks standing in one conversation, as a small mark inside the member
 * rail beside the team progress. A check keeps firing long after it was set and long after
 * the message that set it has scrolled away, so this is where a person can always see that
 * it is still there, and open it to read what it asks, how often it has run, and stop it.
 *
 * Absent when the conversation has none. What each run said stays in the conversation as its own
 * quiet line (see CheckRunLine); this mark is only the live state.
 */
export function EpochChecksChip({ detail, epochId, placement = 'rail' }: { detail: TeamDetail; epochId: string; placement?: 'rail' | 'status' }) {
  const { t } = useTranslation()
  const checks = (detail.checks ?? []).filter(check => check.epochId === epochId)
  if (checks.length === 0) return null
  const unreachable = checks.some(check => !check.reachable)
  const status = placement === 'status'
  const label = t('Periodic checks: {{n}}', { n: checks.length })
  const mark = status ? 'cursor-pointer items-center gap-1 whitespace-nowrap rounded hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary' : STANDING_MARK
  return <>
    {status ? <span aria-hidden="true">·</span> : <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />}
    <ChecksPopover teamId={detail.team.id} checks={checks} side={status ? 'bottom' : 'top'} align="end" label={label}
      triggerClassName={open => `${mark} ${unreachable ? 'text-halo-warning' : 'text-subtle-foreground'} ${open ? 'bg-foreground/[0.07] text-foreground' : ''}`}>
      <Timer size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
      <span>{status ? label : checks.length}</span>
    </ChecksPopover>
  </>
}

/**
 * A team's checks in the standing-work panel. The member rail opens it on one conversation's
 * checks; the team page on all of them, with the way to each task.
 */
export function ChecksPopover({ teamId, checks, side, align, label, triggerClassName, onOpenTask, workLabel, children }: {
  teamId: string
  checks: readonly TeamCheckView[]
  side: 'top' | 'bottom'
  align: 'start' | 'center' | 'end'
  label: string
  triggerClassName: (open: boolean) => string
  /** Opens the task a check stands in; offered only where the panel spans several tasks. */
  onOpenTask?: (epochId: string) => void
  workLabel?: (epochId: string) => string | null
  children: ReactNode
}) {
  const { t } = useTranslation()
  const cancelCheck = useTeamStore(state => state.cancelCheck)
  const items = useCheckItems(checks, workLabel, onOpenTask)
  return <StandingWorkPopover title={t('Periodic checks')} subtitle={t('They run on their own in the background and use model allowance')}
    items={items} side={side} align={align} label={label} triggerClassName={triggerClassName}
    onStop={id => void cancelCheck(teamId, id)}
    stopTitle={t('Stop this periodic check?')} stopMessage={t('The instruction it was checking for is not saved anywhere else — stopping it cannot be undone.')}>
    {children}
  </StandingWorkPopover>
}

function useCheckItems(checks: readonly TeamCheckView[], workLabel?: (epochId: string) => string | null, onOpenTask?: (epochId: string) => void): StandingItem[] {
  const { t, i18n } = useTranslation()
  return checks.map(check => {
    const work = workLabel?.(check.epochId)
    return {
      id: check.id,
      meta: [check.createdByMemberName === check.targetMemberName ? check.targetMemberName : `${check.createdByMemberName} → ${check.targetMemberName}`, describeRhythm(check.schedule, t, i18n.language)].join(' · '),
      text: check.instruction,
      ...(!check.reachable ? {
        warning: check.targetOwner
          ? t('Not running: {{owner}}’s computer is offline', { owner: check.targetOwner })
          : t('Not running: its owner’s computer is offline'),
      } : {}),
      ...(onOpenTask && work ? { link: { label: t('In {{work}}', { work }), onOpen: () => onOpenTask(check.epochId) } } : {}),
      stats: [t('Runs so far: {{n}}', { n: check.runCount }), check.lastRunAt ? t('Latest run {{time}}', { time: formatStandingTime(check.lastRunAt) }) : t('Not run yet')].join(' · '),
    }
  })
}

export function TaskCheckPreview({ detail, epochId, count }: { detail: TeamDetail; epochId: string; count: number }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  const cancel = () => clearTimeout(timer.current)
  useEffect(() => cancel, [])
  const delay = (next: boolean) => {
    cancel()
    timer.current = setTimeout(() => setOpen(next), next ? 250 : 150)
  }
  const items = useCheckItems(open ? (detail.checks ?? []).filter(check => check.epochId === epochId) : [])
  const label = t('Periodic checks: {{n}}', { n: count })
  return <Popover open={open} onOpenChange={next => { cancel(); setOpen(next) }}>
    <PopoverAnchor>
      <span role="img" aria-label={label} title="" className="-mx-1 grid size-5 place-items-center text-faint-foreground hover:text-foreground"
        onPointerEnter={event => { if (event.pointerType === 'mouse') delay(true) }} onPointerLeave={() => delay(false)}>
        <Timer size={12} strokeWidth={1.8} aria-hidden="true" />
      </span>
    </PopoverAnchor>
    {open && items.length > 0 && <PopoverContent align="end" onPointerEnter={cancel} onPointerLeave={() => delay(false)} className="w-[min(23rem,calc(100vw-2rem))] overflow-hidden p-0">
      <div onClick={event => event.stopPropagation()} className="max-h-[min(24rem,60vh)] divide-y divide-border-faint overflow-y-auto text-left">
        <div className="px-4 py-2 text-sm font-medium">{label}</div>
        {items.map(item => <div key={item.id} className="px-4 py-3 text-xs text-subtle-foreground">
          <p>{item.meta}</p>
          <p className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground">{item.text}</p>
          {item.warning && <p className="mt-1.5 text-halo-warning">{item.warning}</p>}
          <p className="mt-2 tabular-nums">{item.stats}</p>
        </div>)}
      </div>
    </PopoverContent>}
  </Popover>
}
