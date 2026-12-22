import { Fragment, memo, type ReactNode } from 'react'
import { CheckCircle2, ChevronDown, ChevronRight, MinusCircle } from 'lucide-react'
import { TaskCheckPreview } from '../EpochChecksChip'
import type { TFunction } from 'i18next'
import type { RosterMember, TeamConversation, TeamDetail } from '../../../../shared/apps/team-types'
import { useTranslation } from '../../../i18n'
import { formatFullTime, formatListTime, formatRunStart } from '../../../utils/format-time'
import { getImChannelDisplay } from '../../apps/im-channel-labels'
import { failureCause } from '../workbench/progress'
import { failureCauseText, progressMemberName } from '../workbench/progress-labels'
import { plainLine } from './AttentionCard'
import { addressedMember } from './crew'
import { taskState, type TaskFact, type TaskStateKey } from './status'
import { describeRhythm } from '../check-format'

const STATE_DOT: Partial<Record<TaskStateKey, string>> = {
  running: 'bg-primary',
  waiting_user: 'bg-halo-warning',
  waiting_member: 'border-[1.5px] border-halo-warning',
  stalled: 'bg-halo-error',
  error: 'bg-halo-error',
  idle: 'bg-border',
}

export function stateLabel(key: TaskStateKey, t: TFunction): string {
  if (key === 'waiting_user') return t('Waiting for you')
  if (key === 'waiting_member') return t('Waiting for someone')
  if (key === 'error') return t('Errored')
  if (key === 'stalled') return t('Stopped partway')
  if (key === 'done') return t('Completed')
  if (key === 'idle') return t('Idle')
  return t('In progress')
}

/** Why stopped work stopped: the steps left and that nobody carries them on. */
export function stalledText(task: Pick<TeamConversation, 'subtasks'>, t: TFunction): string {
  const open = task.subtasks?.open ?? 0
  return open ? t('{{count}} subtasks left, no one is carrying them on', { count: open }) : t('No one is carrying it on')
}

export function factText(key: TaskStateKey, fact: TaskFact, roster: readonly RosterMember[], t: TFunction): string {
  if (fact.kind === 'decision') {
    if (fact.memberName && fact.question) return t('{{member}} asks: {{question}}', { member: fact.memberName, question: plainLine(fact.question) })
    return t('A decision is waiting for you')
  }
  if (fact.kind === 'error') {
    // Said as the task panel says it; an unrecognised engine error is quoted as it came.
    const failure = fact.failure
    const cause = failure ? failureCause(failure) : null
    const subject = !failure ? undefined
      : failure.senderAppId !== undefined ? t('Didn’t receive {{sender}}’s message', { sender: progressMemberName(roster, failure.senderAppId, t) })
        : cause ? failureCauseText(cause, t) : failure.reason
    if (subject) return fact.memberName ? t('{{member}} ran into a problem: {{subject}}', { member: fact.memberName, subject }) : subject
    return fact.memberName ? t('{{member}} ran into a problem', { member: fact.memberName }) : t('Errored')
  }
  if (fact.kind === 'waiting') {
    // Its group already says the work waits on someone; the row only names whom.
    if (fact.owner) return t('Waiting for {{owner}}', { owner: fact.owner })
    return fact.memberName ? t('{{member}} is waiting for a confirmation', { member: fact.memberName }) : t('Waiting for someone')
  }
  if (fact.kind === 'working') return fact.label ? t('{{member}} is working on {{task}}', { member: fact.memberName, task: fact.label }) : t('{{member}} is working', { member: fact.memberName })
  // A summary or question is the member's own Markdown; a one-line row shows what it reads as, not its marks.
  if (fact.kind === 'summary') return plainLine(fact.text)
  if (fact.kind === 'ended') return endedText(fact.by, fact.byMe, t)
  if (fact.kind === 'stalled') return t('No one is carrying it on')
  return stateLabel(key, t)
}

export function endedText(by: string | undefined, byMe: boolean | undefined, t: TFunction): string {
  if (byMe) return t('Ended by me')
  return by ? t('Ended by {{name}}', { name: by }) : t('Ended manually')
}

export type TaskSource = 'mine' | 'involved' | 'scheduled' | 'im' | 'others'

export function taskSource(task: TeamConversation): TaskSource {
  if (task.kind === 'im') return 'im'
  if (task.kind === 'run') return 'scheduled'
  if (task.createdByMe) return 'mine'
  if (task.involvedMe) return 'involved'
  return 'others'
}

/** "Involves me" also takes in the work I started; every other source matches its own tasks only. */
export function matchesSource(task: TeamConversation, source: TaskSource | 'all'): boolean {
  if (source === 'all') return true
  const own = taskSource(task)
  return own === source || (source === 'involved' && own === 'mine')
}

export function sourceLabel(source: TaskSource | 'all', t: TFunction): string {
  if (source === 'mine') return t('Started by me')
  if (source === 'involved') return t('Involves me')
  if (source === 'scheduled') return t('Automatic runs')
  if (source === 'im') return t('IM')
  if (source === 'others') return t('Other people')
  return t('All sources')
}

/** Where work nobody here started came from, or which member a direct question went to; null for conversations with the lead. */
export function taskOrigin(detail: TeamDetail, task: TeamConversation, t: TFunction): string | null {
  if (task.kind === 'im') return t('From {{channel}}', { channel: imChannelName(task, t) })
  const addressed = addressedMember(detail, task)
  if (addressed) {
    const member = progressMemberName(detail.roster, addressed, t)
    if (task.createdByMe) return t('I asked {{member}}', { member })
    if (task.startedBy) return t('{{name}} asked {{member}}', { name: task.startedBy, member })
    return t('Asked {{member}}', { member })
  }
  if (task.kind !== 'run') return null
  if (task.triggerType === 'schedule') return t('Run on schedule')
  if (task.triggerType === 'http') return t('Run by webhook')
  if (task.triggerType === 'event') return t('Run by event')
  return t('Run manually')
}

export function imChannelName(task: TeamConversation, t: TFunction): string {
  return task.channel ? t(getImChannelDisplay(task.channel).label) : t('IM')
}

// The app-wide button family (see AutomationHeader): blue primary, outlined secondary, rounded-lg.
export const PANEL_ACTION = 'inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border-soft px-3 text-xs text-foreground transition-colors hover:bg-secondary disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'
export const PILL_PRIMARY = 'inline-flex h-8 items-center gap-1 rounded-lg border border-primary bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2'
export const PILL_SECONDARY = 'inline-flex h-8 items-center rounded-lg border border-border-soft px-3 text-xs text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'
/** A secondary action on a tinted "needs you" card. */
export const PILL_ON_TINT = 'inline-flex h-8 items-center rounded-lg border border-border-soft bg-background px-3 text-xs text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'

/** A task's state at a glance: a check once done (a dash when a person ended it unfinished), else a static dot, so a long list never repaints on its own. */
export function StateIcon({ state, ended = false, className = '' }: { state: TaskStateKey; ended?: boolean; className?: string }) {
  return <span aria-hidden="true" className={`grid size-[18px] shrink-0 place-items-center ${className}`}>
    {state === 'done' && ended ? <MinusCircle size={13} data-done="" className="text-faint-foreground" />
      : state === 'done' ? <CheckCircle2 size={13} data-done="" className="text-halo-success" />
        : <i className={`size-2 rounded-full ${STATE_DOT[state]}`} />}
  </span>
}

/** A run carries the team's name as its label; it is named by what it settled on, else by the goal and its start, which tells such runs apart. */
export function taskTitle(detail: TeamDetail, task: TeamConversation, t: TFunction): string {
  if (task.kind === 'run' && task.label === detail.team.name) return task.summary || `${t('Work toward the team goal')} · ${formatRunStart(task.startedAt)}`
  return task.label || t('New task')
}

type TaskRowProps = {
  detail: TeamDetail; task: TeamConversation; selected?: boolean
  onOpen: (epochId: string) => void
}

/**
 * A row reads the team's roster, pending questions and name, never its activity
 * buffer, so a new exchange elsewhere in the team leaves it alone.
 */
function sameRow(previous: TaskRowProps, next: TaskRowProps): boolean {
  return previous.task === next.task && previous.selected === next.selected && previous.onOpen === next.onOpen
    && previous.detail.team === next.detail.team && previous.detail.roster === next.detail.roster
    && previous.detail.pendingEscalations === next.detail.pendingEscalations && previous.detail.checks === next.detail.checks
}

/**
 * One task in two lines: its name and when it last moved, then the one fact that
 * matters most. How far its subtasks got and what it produced are told inside the
 * task, not here: those counts are not what someone scans a list for.
 * Who is on it is told inside the task (its team scene), not here: a row of small
 * faces told little apart and crowded out the line above.
 * The name is shown as written: every project names its work its own way, so no
 * part of it is guessed at and drawn as a tag.
 */
export const TaskRow = memo(function TaskRow({ detail, task, selected = false, onOpen }: TaskRowProps) {
  const { t, i18n } = useTranslation()
  const state = taskState(detail, task)
  const title = taskTitle(detail, task, t)
  // Finished or quiet work says so by its icon and group; a summary already used as the title is not repeated.
  // Finished work shows no summary either: only tasks sealed by the retired `team_complete` carry one, so some
  // finished rows had a second line and others none, and those summaries read as delivery notes, not results.
  const fact = (state.fact.kind === 'none' && (state.key === 'done' || state.key === 'idle'))
    || (state.fact.kind === 'summary' && (state.key === 'done' || state.fact.text === title))
    ? '' : state.fact.kind === 'stalled' ? stalledText(task, t) : factText(state.key, state.fact, detail.roster, t)
  // A run someone started by hand says nothing its row needs.
  const origin = task.kind === 'run' && (task.triggerType ?? 'manual') === 'manual' ? null : taskOrigin(detail, task, t)
  const checks = task.checkCount ? (detail.checks ?? []).filter(check => check.epochId === task.epochId) : []
  // A periodic run refreshes the displayed time without moving the task in the list.
  const displayAt = checks.reduce((latest, check) => Math.max(latest, check.lastRunAt ?? latest), task.lastActivityAt)
  const time = formatListTime(displayAt, t, undefined, i18n.language)
  // Between its runs, a task kept going by a periodic check says so in place of an idle or
  // finished state: its last round's work being done does not finish the task while a check stands.
  const rowState = task.checkCount && state.key === 'done' ? 'idle' : state.key
  const scheduled = rowState === 'idle' && checks.length ? [t('Periodic check'), describeRhythm(checks[0].schedule, t, i18n.language), t('Runs so far: {{n}}', { n: checks.reduce((sum, check) => sum + check.runCount, 0) })].join(' · ') : ''
  const line = [origin, scheduled, fact].filter(Boolean).join(' · ')
  // A row's words stay grey whatever its state: its dot and group already say a failure or a question
  // for the person, so a long group does not read as a wall of red or orange.
  const tone = state.fact.kind === 'stalled' ? 'text-muted-foreground' : ''
  const parts = [origin, scheduled, fact && <span className={tone}>{fact}</span>].filter(Boolean)
  return <button onClick={() => onOpen(task.epochId)} aria-current={selected ? 'true' : undefined} title={[title, line, formatFullTime(displayAt, i18n.language)].filter(Boolean).join(' · ')}
    className={`task-row relative -mx-3 flex w-[calc(100%+24px)] items-start gap-3 rounded-[10px] px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${selected ? 'bg-secondary' : 'hover:bg-secondary/60'}`}>
    <span className="flex h-[22px] shrink-0 items-center">
      <StateIcon state={rowState === 'stalled' && task.recoveredFailureIds?.length ? 'idle' : rowState} ended={state.fact.kind === 'ended'} />
    </span>
    <span className="min-w-0 flex-1">
      <span className="flex h-[22px] min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-foreground">{title}</span>
        {!!task.checkCount && <TaskCheckPreview detail={detail} epochId={task.epochId} count={task.checkCount} />}
      </span>
      <span className="task-row-line block min-w-0 truncate text-xs text-subtle-foreground">
        {(!fact || state.fact.kind === 'summary') && <span className="sr-only">{stateLabel(rowState, t)} · </span>}
        {parts.map((part, index) => <Fragment key={index}>{index > 0 && ' · '}{part}</Fragment>)}
      </span>
    </span>
    {/* A column of its own, level with the title: the line under it stops short instead of running beneath the time. */}
    <span className="flex h-[22px] min-w-[4.5rem] shrink-0 items-center justify-end whitespace-nowrap text-xs tabular-nums text-subtle-foreground">{time}</span>
  </button>
}, sameRow)

/** The way into the collaboration record, counting the members' exchanges. */
export function CollaborationRecordLink({ count, onOpen, className = '' }: { count: number; onOpen: () => void; className?: string }) {
  const { t } = useTranslation()
  return <button type="button" onClick={onOpen} className={`inline-flex min-h-8 min-w-0 items-center gap-1 rounded text-[12.5px] text-subtle-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${className}`}>
    <span className="truncate">{count ? t('Collaboration record · {{count}} exchanges', { count }) : t('Collaboration record')}</span>
    <ChevronRight size={13} aria-hidden="true" className="shrink-0" />
  </button>
}

export function SectionHeading({ title, count, children }: { title: string; count?: number; children?: ReactNode }) {
  return <div className="mb-1.5 ml-0.5 flex items-baseline gap-1.5">
    <h3 className="text-[13px] font-medium text-foreground/85">{title}</h3>
    {count !== undefined && <span className="text-[13px] tabular-nums text-subtle-foreground">{count}</span>}
    {children && <div className="ml-auto self-center">{children}</div>}
  </div>
}

/** Expands a cut list; its label starts where the rows' titles start, past their icon column, or at the left edge (`flush`) under tiles. */
export function MoreToggle({ up = false, flush = false, onClick, children }: { up?: boolean; flush?: boolean; onClick: () => void; children: ReactNode }) {
  return <button type="button" aria-expanded={up} onClick={onClick} className={`${flush ? '-ml-1.5 mt-2' : 'ml-6 mt-1'} inline-flex items-center gap-0.5 rounded-md px-1.5 py-1 text-[12px] text-subtle-foreground transition-colors hover:bg-secondary/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary`}>
    {children}
    <ChevronDown size={12} aria-hidden="true" className={`transition-transform ${up ? 'rotate-180' : ''}`} />
  </button>
}
