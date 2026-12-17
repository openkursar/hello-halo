import { useMemo, useRef, type ReactNode } from 'react'
import type { TFunction } from 'i18next'
import { ChevronRight, Loader2, MessageSquare, MessagesSquare } from 'lucide-react'
import type { BlackboardTask, RosterMember, TeamActivity, TeamDetail } from '../../../../shared/apps/team-types'
import { getCurrentLanguage, useTranslation } from '../../../i18n'
import { formatRunStart } from '../../../utils/format-time'
import { markdownPreview } from '../../../utils/markdown-preview'
import { AutomationAvatar } from '../../apps/AutomationAvatar'
import { FileIcon } from '../../icons/ToolIcons'
import { isDelegatedTask } from '../../../../shared/apps/team-delegations'
import { ActivityContent } from '../workbench/TaskActivityTimeline'
import type { MemberProgress, TaskProgress } from '../workbench/progress'
import { memberProgressText, progressMemberName } from '../workbench/progress-labels'
import { answeredDecisions, subtaskBoard, subtaskDurations, subtaskRecord, unionLength, type AnsweredDecision, type SubtaskDuration, type SubtaskRecord } from '../workbench/subtasks'
import { memberAnsweredText, memberAnswererName, memberWaitText } from '../workbench/task-brief'
import { formatSpan, taskTime } from '../workbench/time'
import type { TaskActivityData } from '../workbench/useTaskActivity'
import type { TaskStateKey } from './status'

/** `stalled`: taken up on the board, but the task is idle and nobody is on it. */
type StepState = 'done' | 'rejected' | 'waiting' | 'failed' | 'running' | 'stalled' | 'todo'

export interface Step { row: BlackboardTask; state: StepState }

/** A line on the timeline: a step, or a question someone had to answer. */
export type Entry = { key: string; at: number | null; state: StepState } & ({ step: Step; decision?: undefined } | { decision: AnsweredDecision; step?: undefined })

/** Questions this many in a row fold into one line until asked for. */
const RUN_FROM = 3

/** Plans this long fold their earlier done steps while work goes on. */
const FOLD_FROM = 10
const FOLD_KEY = 'steps:done'
/** Open-state key that collapses the whole timeline; absent means shown. */
export const STEPS_HIDDEN_KEY = 'steps:hidden'

/** A finished task's steps are history, folded until asked for; a running task's are its progress. */
export function stepsHidden(open: Readonly<Record<string, boolean>>, finished: boolean): boolean {
  return open[STEPS_HIDDEN_KEY] ?? finished
}
/** Marks the timeline's answered questions, so the brief can bring them into view. */
export const DECISION_ANCHOR = 'decision'

/** The lead's plan as a timeline: what is done, the questions it waited on, what is under way, and what comes next. Trouble is told by the brief card above, so here it is only a node and a word. */
export function TaskSteps({ detail, data, progress, stateKey, lastActs, open, onToggle, onOpenMember }: {
  detail: TeamDetail
  stateKey: TaskStateKey
  data: TaskActivityData
  progress: TaskProgress
  lastActs: ReadonlyMap<string, TeamActivity>
  open: Readonly<Record<string, boolean>>
  onToggle: (key: string) => void
  onOpenMember: (appId: string) => void
}) {
  const { t } = useTranslation()
  const listed = useMemo(() => {
    const board = subtaskBoard(data.tasks, progress.members, data.tasks.some(isDelegatedTask))
    const group = (id: string) => board.groups.find(item => item.id === id)?.tasks ?? []
    return [
      ...group('done').map(row => ({ row, state: row.status === 'rejected' ? 'rejected' : 'done' }) as Step),
      ...group('failed').map(row => ({ row, state: 'failed' }) as Step),
      ...group('waiting').map(row => ({ row, state: 'waiting' }) as Step),
      ...group('working').map(row => ({ row, state: stateKey === 'idle' || stateKey === 'stalled' ? 'stalled' : 'running' }) as Step),
      ...group('pending').map(row => ({ row, state: 'todo' }) as Step),
    ]
  }, [data.tasks, progress.members, stateKey])
  const durations = useMemo(() => subtaskDurations(data.tasks, data.activities), [data.tasks, data.activities])
  const records = useMemo(() => new Map(listed.map(step => [step.row.id, subtaskRecord(step.row, data.activities)])), [listed, data.activities])
  const steps = useMemo(() => settledByStart(listed, records), [listed, records])
  const decisions = useMemo(() => answeredDecisions(data.activities), [data.activities])
  const entries = useMemo(() => timeline(steps, records, decisions), [steps, records, decisions])
  const stateOf = useMemo(() => new Map(progress.members.map(row => [row.appId, row])), [progress.members])
  const hidden = stepsHidden(open, progress.finished)

  const settled = steps.filter(step => step.state === 'done' || step.state === 'rejected').length
  const foldable = !progress.finished && steps.length >= FOLD_FROM && settled > 2 ? settled - 1 : 0
  const shown = foldable && !open[FOLD_KEY] ? entries.slice(entries.findIndex(entry => entry.step === steps[foldable])) : entries

  const stepItem = (step: Step, at: number | null, next: StepState | undefined) => {
    const key = `step:${step.row.id}`
    const member = stateOf.get(step.row.assigneeAppId ?? '')
    return <StepItem key={key} step={step} next={next} at={at} detail={detail} member={member}
      took={durations.get(step.row.id)} latest={step.row.assigneeAppId ? lastActs.get(step.row.assigneeAppId)?.subject : undefined}
      record={records.get(step.row.id)!} data={data} open={!!open[key]} onToggle={() => onToggle(key)} onOpenMember={onOpenMember} />
  }

  const decisionItem = (entry: Entry, next: StepState | undefined) =>
    <DecisionItem key={entry.key} decision={entry.decision!} next={next} detail={detail} open={!!open[entry.key]} onToggle={() => onToggle(entry.key)} onOpenMember={onOpenMember} />

  const lines = timelineLines(shown, open).map(line => {
    if (line.kind === 'step') return stepItem(line.entry.step!, line.entry.at, line.next)
    if (line.kind === 'decision') return decisionItem(line.entry, line.next)
    return <DecisionRun key={line.key} decisions={line.decisions} next={line.next} detail={detail} open={line.open} onToggle={() => onToggle(line.key)} />
  })

  const counts = [
    steps.length ? t('Subtasks {{done}}/{{total}}', { done: settled, total: steps.length }) : null,
    decisions.length ? t('{{count}} confirmations', { count: decisions.length }) : null,
  ].filter(Boolean).join(' · ')

  return <section aria-label={t('Work process')}>
    <h3 className="mb-2 ml-0.5 text-[13px] font-medium leading-5 tabular-nums text-foreground/85">
      <button onClick={() => onToggle(STEPS_HIDDEN_KEY)} aria-expanded={!hidden} className="inline-flex items-center gap-1 rounded transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
        {t('Work process')}
        {counts && <span className="ml-1 font-normal text-faint-foreground">{counts}</span>}
        <ChevronRight size={13} aria-hidden="true" className={`text-faint-foreground transition-transform ${hidden ? '' : 'rotate-90'}`} />
      </button>
    </h3>
    {!hidden && !steps.length && !decisions.length && (!data.loaded && !data.failed
      ? <p role="status" className="flex items-center gap-2 text-xs text-faint-foreground"><Loader2 size={14} className="animate-spin" />{t('Loading conversation…')}</p>
      : <ol className="pl-3"><NoSteps detail={detail} settled={progress.finished || stateKey === 'idle' || stateKey === 'stalled'} onOpenMember={onOpenMember} /></ol>)}
    {!hidden && shown.length > 0 && <ol className="pl-3 [container-type:inline-size]">
      {foldable > 0 && <FoldItem count={foldable} open={!!open[FOLD_KEY]} onToggle={() => onToggle(FOLD_KEY)} />}
      {lines}
    </ol>}
  </section>
}

type Line =
  | { kind: 'step'; entry: Entry; next: StepState | undefined }
  | { kind: 'decision'; entry: Entry; next: StepState | undefined }
  | { kind: 'run'; key: string; decisions: AnsweredDecision[]; open: boolean; next: StepState | undefined }

/**
 * The timeline's lines, each with the state of the line after it: questions asked back
 * to back fold into one line from RUN_FROM, so the steps read as the main line; an
 * unfolded run lists its questions after it.
 */
export function timelineLines(entries: readonly Entry[], open: Readonly<Record<string, boolean>>): Line[] {
  const lines: Line[] = []
  for (let index = 0; index < entries.length;) {
    const entry = entries[index]
    if (!entry.decision) {
      lines.push({ kind: 'step', entry, next: entries[index + 1]?.state })
      index++
      continue
    }
    let end = index
    while (entries[end + 1]?.decision) end++
    const run = entries.slice(index, end + 1)
    const after = entries[end + 1]?.state
    const key = `decisions:${entry.decision.id}`
    const folds = run.length >= RUN_FROM
    if (folds) lines.push({ kind: 'run', key, decisions: run.map(item => item.decision!), open: !!open[key], next: open[key] ? 'done' : after })
    if (!folds || open[key]) run.forEach((item, at) => lines.push({ kind: 'decision', entry: item, next: run[at + 1]?.state ?? after }))
    index = end + 1
  }
  return lines
}

/** Answered questions go among the finished steps by when they were asked; later ones come before the work still open. */
function timeline(steps: readonly Step[], records: ReadonlyMap<string, SubtaskRecord>, decisions: readonly AnsweredDecision[]): Entry[] {
  const settled = steps.filter(step => step.state === 'done' || step.state === 'rejected').length
  const queue = [...decisions]
  const asked = (decision: AnsweredDecision): Entry => ({ key: `decision:${decision.id}`, at: decision.askedAt, state: 'done', decision })
  const entries: Entry[] = []
  steps.forEach((step, index) => {
    const at = stepStart(step, records.get(step.row.id)!)
    while (queue.length && (index >= settled || (at !== null && queue[0].askedAt < at))) entries.push(asked(queue.shift()!))
    entries.push({ key: `step:${step.row.id}`, at, state: step.state, step })
  })
  return [...entries, ...queue.map(asked)]
}

/** Finished steps (leading the list) in the order they were taken up, so their times read forward; the rest keep the board's order. */
export function settledByStart(steps: readonly Step[], records: ReadonlyMap<string, SubtaskRecord>): Step[] {
  const settled = steps.filter(step => step.state === 'done' || step.state === 'rejected')
  const start = new Map(settled.map(step => [step, stepStart(step, records.get(step.row.id)!) ?? 0]))
  return [...settled.sort((a, b) => start.get(a)! - start.get(b)!), ...steps.filter(step => !start.has(step))]
}

/** When the step was taken up, else posted; a step not started yet has no place on the clock. */
function stepStart(step: Step, record: SubtaskRecord): number | null {
  if (step.state === 'todo') return null
  return taskTime(record.updates.find(update => update.status === 'in_progress')?.createdAt) ?? step.row.createdAt
}

function FoldItem({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
  const { t } = useTranslation()
  return <li className="relative grid grid-cols-[9px_1fr] gap-x-2.5">
    <span aria-hidden="true" className={`absolute bottom-[-11px] left-[4px] top-[25px] w-0 border-l ${LINE_WALKED}`} />
    <span className="flex self-start justify-center pt-[15px]"><StepNode state="done" /></span>
    <div className="min-w-0 pb-1">
      <button onClick={onToggle} aria-expanded={open} className="flex items-center gap-1 rounded-[10px] px-2.5 py-2 text-[13px] text-subtle-foreground transition-colors hover:bg-secondary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
        {t('{{count}} steps done', { count })}
        <ChevronRight size={14} aria-hidden="true" className={`text-faint-foreground transition-transform ${open ? 'rotate-90' : ''}`} />
      </button>
    </div>
  </li>
}

const LINE_WALKED = 'border-subtle-foreground/35'

/**
 * No plan to show: the timeline with a single hollow node, on the same axis and indent as
 * a step, saying who handled the work instead (or will list the steps here, while it goes on).
 */
function NoSteps({ detail, settled, onOpenMember }: { detail: TeamDetail; settled: boolean; onOpenMember: (appId: string) => void }) {
  const { t } = useTranslation()
  const lead = detail.team.leadAppId ?? detail.roster.find(member => member.isLead)?.appId ?? null
  const head = <span className="min-w-0 flex-1 leading-5">
    <span className="block text-[13.5px] text-subtle-foreground">{settled ? t('Not split into subtasks') : t('Not split into subtasks yet')}</span>
    {lead && <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12.5px] text-faint-foreground">
      <MemberTag roster={detail.roster} appId={lead} onOpen={onOpenMember} />
      <span className="min-w-0 truncate">{settled ? t('handled this task directly') : t('will list them here once split')}</span>
    </span>}
  </span>
  return <TimelineRow next={undefined} opens={false} expanded={false} onToggle={() => {}} head={head}
    node={<span aria-hidden="true" className={`block h-[9px] w-[9px] rounded-full border-[1.5px] bg-background ${settled ? 'border-faint-foreground/45' : 'border-primary/60'}`} />} />
}

/** A step unfolds in place into what it was asked, how it went and what it produced. */
function StepItem({ step, next, at, detail, member, took, latest, record, data, open, onToggle, onOpenMember }: {
  step: Step; next: StepState | undefined; at: number | null; detail: TeamDetail; member: MemberProgress | undefined
  took: SubtaskDuration | undefined; latest: string | undefined; record: SubtaskRecord; data: TaskActivityData; open: boolean; onToggle: () => void
  onOpenMember: (appId: string) => void
}) {
  const { t } = useTranslation()
  const { row, state } = step
  const trouble = state === 'waiting' || state === 'failed'
  const note = stepNote(step, member, latest, detail, t)
  const waited = state === 'done' && took && took.waited > 0 && row.assigneeAppId ? t('Of that, {{waits}}', { waits: memberWaitText(detail.roster, row.assigneeAppId, took.waited, t) }) : null
  const settled = state === 'done' || state === 'rejected' || state === 'failed'
  const result = settled ? row.note?.trim() || null : null
  const updates = result && record.updates.at(-1)?.status === row.status ? record.updates.slice(0, -1) : record.updates
  const opens = state !== 'todo' && !!(record.brief || updates.length || result || row.resultRef)
  const expanded = opens && open
  // Under the title: where a step in trouble stands, else what it did.
  const summary = trouble ? null : state === 'running' || state === 'stalled' ? note : result ? { text: headline(result, row.title), tone: '' } : null
  const span = state === 'done' && took !== undefined ? t('Took {{time}}', { time: formatSpan(took.ms, t) })
    : state === 'running' && at !== null && Date.now() > at ? t('{{time}} so far', { time: formatSpan(Date.now() - at, t) })
    // A dropped or unstarted step has no time worth counting, but a blank cell reads as missing: say where it stands.
    : state === 'rejected' ? t('Rejected') : state === 'todo' ? t('Not started yet') : null
  // The same columns as a question's line: who, what (title over how it went), how long, when.
  const head = <span className="step-ask step-row min-w-0 flex-1 text-[12px] leading-5 text-faint-foreground">
    <span className="step-ask-member flex h-5 min-w-0 items-center"><MemberTag roster={detail.roster} appId={row.assigneeAppId} onOpen={onOpenMember} /></span>
    <span className="step-row-main min-w-0">
      <span className={`line-clamp-2 break-words text-[13.5px] ${state === 'rejected' ? 'text-subtle-foreground line-through decoration-faint-foreground' : state === 'todo' ? 'text-subtle-foreground' : 'font-medium text-foreground'}`}>{row.title}</span>
      {trouble && note && <span title={note.full ?? note.text} className={`mt-0.5 block truncate text-[12.5px] ${note.tone}`}>{note.text}</span>}
      {!expanded && summary?.text && <span title={summary.full ?? summary.text} className="mt-0.5 block truncate text-[12.5px] text-subtle-foreground">{summary.text}</span>}
    </span>
    <span title={waited ?? span ?? undefined} className="step-ask-wait truncate text-right tabular-nums">{span}</span>
    <span className="whitespace-nowrap text-right tabular-nums">{at !== null && <AxisTime at={at} />}</span>
    <span className="flex h-5 items-center">{opens && <RowChevron open={expanded} />}</span>
  </span>

  // A waiting step is answered from "Needs attention" at the top, never from here too.
  return <TimelineRow next={next} node={<StepNode state={state} forMe={!!member?.decisionId} />} head={head} opens={opens} expanded={expanded} onToggle={onToggle}>
    <StepDetail brief={record.brief} updates={updates} result={result} resultRef={row.resultRef} data={data} />
  </TimelineRow>
}

/** The first line of a step's closing note that says more than its title, which is often that same line. */
function headline(note: string, title: string): string {
  const lines = markdownPreview(note).split('\n')
  return lines.find(line => line !== title.trim()) ?? ''
}

/**
 * A question someone had to answer before the work went on, as one quiet line in
 * columns: who asked, what, who replied, when it was asked, and how long it waited.
 * Lines in a run line up, so the waits read down the last column.
 */
function DecisionItem({ decision, next, detail, open, onToggle, onOpenMember }: {
  decision: AnsweredDecision; next: StepState | undefined; detail: TeamDetail; open: boolean; onToggle: () => void
  onOpenMember: (appId: string) => void
}) {
  const { t } = useTranslation()
  const { asked: askedWhom, replied } = memberAnsweredText(detail.roster, decision.appId, t)
  const question = markdownPreview(decision.ask.subject.trim() || decision.ask.body?.trim() || '').replace(/\n/g, ' ')
  const asked = decision.ask.body?.trim()
  const reply = decision.answer.body?.trim() || decision.answer.subject.trim()
  const waited = t('Waited {{time}}', { time: formatSpan(decision.answeredAt - decision.askedAt, t) })
  const head = <span className="step-ask min-w-0 flex-1 text-[12px] text-faint-foreground">
    <span className="step-ask-member flex min-w-0"><MemberTag roster={detail.roster} appId={decision.appId} onOpen={onOpenMember} /></span>
    <span title={`${askedWhom}: ${question}`} className="min-w-0 truncate text-subtle-foreground">{question}</span>
    <span title={replied} className="step-ask-whom min-w-0 truncate">{replied}</span>
    <span className="step-ask-wait truncate text-right tabular-nums">{waited}</span>
    <span className="step-ask-time whitespace-nowrap text-right tabular-nums"><AxisTime at={decision.askedAt} /></span>
    <RowChevron open={open} />
  </span>
  return <TimelineRow anchor={DECISION_ANCHOR} compact next={next} head={head}
    node={<span role="img" aria-label={t('Decision')} className="-mx-[2px] -mt-[2px] flex h-[13px] w-[13px] items-center justify-center bg-background text-faint-foreground"><MessageSquare size={10} strokeWidth={2.25} aria-hidden="true" /></span>} opens expanded={open} onToggle={onToggle}>
    <div className="step-detail">
      {asked && markdownPreview(asked).replace(/\n/g, ' ') !== question && <section>
        <p className={DETAIL_LABEL}>{t('Question')}</p>
        <ActivityContent content={asked} full quiet />
      </section>}
      <section className="step-detail-last">
        <p className={DETAIL_LABEL}>{t('Reply')} · <AxisTime at={decision.answeredAt} /></p>
        <ActivityContent content={reply} full quiet />
      </section>
    </div>
  </TimelineRow>
}

/**
 * Questions asked back to back, folded into one line on the same columns: how many, who
 * replied, when the first was asked, and how long the work waited on them in all. Unfolded,
 * each question follows as its own line.
 */
function DecisionRun({ decisions, next, detail, open, onToggle }: {
  decisions: readonly AnsweredDecision[]; next: StepState | undefined; detail: TeamDetail; open: boolean; onToggle: () => void
}) {
  const { t } = useTranslation()
  const names = [...new Set(decisions.map(decision => memberAnswererName(detail.roster, decision.appId, t)))]
  const replied = names.length === 1 && names[0] === t('You') ? t('You replied')
    : t('{{owner}} replied', { owner: new Intl.ListFormat(getCurrentLanguage(), { style: 'narrow', type: 'conjunction' }).format(names) })
  const waited = t('Waited {{time}} in all', { time: formatSpan(unionLength(decisions.map(decision => [decision.askedAt, decision.answeredAt])), t) })
  const count = t('{{count}} confirmations', { count: decisions.length })
  const head = <span className="step-ask min-w-0 flex-1 text-[12px] text-faint-foreground">
    <span className="step-ask-member min-w-0 truncate font-medium text-subtle-foreground">{count}</span>
    <span title={replied} className="step-row-main min-w-0 truncate">{replied}</span>
    <span title={waited} className="step-ask-wait truncate text-right tabular-nums">{waited}</span>
    <span className="whitespace-nowrap text-right tabular-nums"><AxisTime at={decisions[0].askedAt} /></span>
    <RowChevron open={open} />
  </span>
  return <TimelineRow anchor={DECISION_ANCHOR} compact next={next} head={head} pinned={false}
    node={<span role="img" aria-label={count} className="-mx-[2px] -mt-[2px] flex h-[13px] w-[13px] items-center justify-center bg-background text-faint-foreground"><MessagesSquare size={10} strokeWidth={2.25} aria-hidden="true" /></span>} opens expanded={open} onToggle={onToggle} />
}

/** A line's unfold mark: nearly every line has one, so it shows only on the line pointed at, focused or unfolded. */
function RowChevron({ open }: { open: boolean }) {
  return <ChevronRight size={14} aria-hidden="true" className={`text-faint-foreground transition-transform ${open ? 'rotate-90' : 'opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100'}`} />
}

/** Who a line belongs to; a member of this work leads to what it did here without unfolding the line. */
function MemberTag({ roster, appId, onOpen }: { roster: readonly RosterMember[]; appId: string | null; onOpen: (appId: string) => void }) {
  const { t } = useTranslation()
  const member = appId ? roster.find(row => row.appId === appId) : undefined
  if (!member) return <span className="shrink-0">{appId ? progressMemberName(roster, appId, t) : t('Unassigned')}</span>
  const name = progressMemberName(roster, member.appId, t)
  return <span title={t('View {{name}}’s work', { name })} onClick={event => { event.stopPropagation(); onOpen(member.appId) }}
    className="inline-flex min-w-0 max-w-[60%] shrink-0 cursor-pointer items-center gap-1 font-medium text-subtle-foreground hover:text-foreground hover:underline">
    <AutomationAvatar name={member.memberName} size={16} /><span className="truncate">{name}</span>
  </span>
}

/**
 * One line of the timeline: a node on the axis and a head that may unfold in place. `compact` is a quiet one-row line.
 * An unfolded head stays pinned while its detail scrolls by, unless `pinned` is off (its detail is the lines after it).
 */
function TimelineRow({ next, node, head, opens, expanded, onToggle, anchor, compact, pinned = expanded, children }: {
  next: StepState | undefined; node: ReactNode; head: ReactNode
  opens: boolean; expanded: boolean; onToggle: () => void; anchor?: string; compact?: boolean; pinned?: boolean; children?: ReactNode
}) {
  const headRef = useRef<HTMLDivElement>(null)
  // Collapsing from the pinned header would leave it far above; bring it back into view.
  const toggle = () => {
    onToggle()
    if (expanded) requestAnimationFrame(() => headRef.current?.scrollIntoView({ block: 'nearest' }))
  }
  const pin = pinned ? 'sticky top-[var(--page-sticky-top,0px)] z-[2]' : ''
  const line = `flex min-w-0 flex-1 items-center gap-2 rounded-[10px] px-2.5 text-left ${compact ? 'py-1' : 'py-2'}`
  return <li data-step-anchor={anchor} className="relative grid grid-cols-[9px_1fr] gap-x-2.5">
    {next && <span aria-hidden="true" className={`absolute bottom-[-11px] left-[4px] w-0 border-l ${compact ? 'top-[23px]' : 'top-[25px]'} ${next === 'todo' ? 'border-dashed border-faint-foreground/40' : LINE_WALKED}`} />}
    <span className={`flex self-start justify-center ${compact ? 'pt-[9px]' : 'pt-[15px]'} ${pin}`}>{node}</span>
    <div className="min-w-0 pb-1">
      <div ref={headRef} className={`flex scroll-mt-[var(--page-sticky-top,0px)] items-start gap-1.5 ${expanded ? `${pin} rounded-[10px] bg-background` : ''}`}>
        {opens
          ? <button onClick={toggle} aria-expanded={expanded} className={`group/row ${line} transition-colors hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${expanded ? 'bg-secondary/60' : ''}`}>{head}</button>
          : <div className={line}>{head}</div>}
      </div>
      {expanded && children}
    </div>
  </li>
}

const DETAIL_LABEL = 'text-[12px] font-medium leading-5 text-subtle-foreground'

function StepDetail({ brief, updates, result, resultRef, data }: {
  brief: TeamActivity | null; updates: TeamActivity[]; result: string | null; resultRef: string | null; data: TaskActivityData
}) {
  const { t } = useTranslation()
  const statusLabels: Record<string, string> = { pending: t('Reopened'), in_progress: t('Started'), blocked: t('Cannot continue'), done: t('Done'), rejected: t('Rejected') }
  const fileName = resultRef ? resultRef.split(/[\\/]/).pop() || resultRef : null
  const dot = fileName ? fileName.lastIndexOf('.') : -1
  const canOpen = !!resultRef && data.artifacts.has(resultRef)
  return <div className="step-detail">
    {brief && <section>
      <p className={DETAIL_LABEL}>{t('Assignment')}</p>
      <ActivityContent content={brief.body || brief.subject} full quiet />
    </section>}
    {updates.length > 0 && <section>
      <p className={DETAIL_LABEL}>{t('Progress')}</p>
      <ol className="mt-1 space-y-1">
        {updates.map((update, index) => <li key={update.id} className="flex gap-3 text-[12.5px] leading-5">
          <span className="shrink-0 whitespace-nowrap tabular-nums text-faint-foreground">{taskTime(update.createdAt) !== null && <AxisTime at={taskTime(update.createdAt)!} />}</span>
          <span className="min-w-0 break-words text-foreground/85">{[update.status && update.status !== updates[index - 1]?.status ? statusLabels[update.status] : null, update.subject.trim() || null].filter(Boolean).join(' · ')}</span>
        </li>)}
      </ol>
    </section>}
    {(result || fileName) && <section className="step-detail-last">
      <p className={DETAIL_LABEL}>{t('Result')}</p>
      {result && <ActivityContent content={result} full quiet />}
      {fileName && (canOpen
        ? <button onClick={() => data.artifacts.open(resultRef!)} title={fileName} className="mt-2 inline-flex max-w-full items-center gap-2 rounded-lg border border-border-soft bg-card px-2.5 py-1.5 text-left text-[12.5px] transition-colors hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
          <FileIcon extension={dot > 0 ? fileName.slice(dot + 1) : ''} size={16} className="shrink-0" /><span className="min-w-0 truncate">{fileName}</span>
        </button>
        : <p title={resultRef!} className="mt-2 flex min-w-0 items-center gap-2 text-[12.5px] text-subtle-foreground"><FileIcon extension={dot > 0 ? fileName.slice(dot + 1) : ''} size={16} className="shrink-0" /><span className="min-w-0 truncate">{fileName}</span></p>)}
    </section>}
  </div>
}

function stepNote(step: Step, member: MemberProgress | undefined, latest: string | undefined, detail: TeamDetail, t: TFunction): { text: string; full?: string; tone: string } | null {
  const { row, state } = step
  if (state === 'waiting') return { text: member?.decisionId ? t('Waiting on you') : member ? memberProgressText(member, detail.roster, t) : t('Waiting for someone'), full: member ? memberProgressText(member, detail.roster, t) : undefined, tone: 'text-halo-warning' }
  if (state === 'failed') {
    const reason = row.status === 'blocked' ? row.note?.trim() || t('Cannot continue') : member ? memberProgressText(member, detail.roster, t) : t('Errored')
    return { text: t('Errored'), full: reason, tone: 'text-destructive' }
  }
  if (state === 'running') {
    const text = row.note?.trim() || latest?.trim()
    return { text: text || t('Working…'), tone: '' }
  }
  if (state === 'stalled') return { text: t('Nobody is on it right now'), full: row.note?.trim() || undefined, tone: '' }
  return null
}

const NODE: Record<StepState, string> = {
  done: 'bg-halo-success',
  rejected: 'bg-faint-foreground/50',
  running: 'bg-primary',
  stalled: 'border-[1.5px] border-primary/60 bg-background',
  waiting: 'bg-halo-warning ring-[3px] ring-halo-warning/20',
  failed: 'bg-destructive ring-[3px] ring-destructive/20',
  todo: 'border-[1.5px] border-faint-foreground/60 bg-background',
}

/** A static dot: state is told by its colour and label, never by motion. `forMe` says whose answer a waiting step needs. */
function StepNode({ state, forMe = true }: { state: StepState; forMe?: boolean }) {
  const { t } = useTranslation()
  const label = { done: t('Completed'), rejected: t('Rejected'), running: t('In progress'), stalled: t('Unfinished'), waiting: forMe ? t('Waiting on you') : t('Waiting for someone'), failed: t('Errored'), todo: t('Not started yet') }[state]
  return <span role="img" aria-label={label} className={`relative block h-[9px] w-[9px] rounded-full ${NODE[state]}`} />
}

/** Clock time, with the date before it when it is not today. */
function AxisTime({ at }: { at: number }) {
  const date = new Date(at)
  return <time dateTime={date.toISOString()} title={date.toLocaleString()}>{formatRunStart(at)}</time>
}
