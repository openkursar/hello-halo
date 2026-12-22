import { useMemo, useRef, useState, type Dispatch, type MouseEvent, type ReactNode, type SetStateAction } from 'react'
import { ArrowUpRight, Loader2, MinusCircle } from 'lucide-react'
import type { TeamActivity, TeamConversation, TeamDetail, TeamPendingEscalation } from '../../../../shared/apps/team-types'
import { parseSpaceCoordinatorAppId } from '../../../../shared/apps/team-types'
import { useTranslation } from '../../../i18n'
import { canCheckModel } from '../../../../shared/apps/team-failures'
import { useTaskModelCheck } from '../workbench/useTaskModelCheck'
import { formatTimeAgo } from '../../../utils/format-time'
import { formatRowTime } from '../../chat/conversation-row-format'
import { markdownPreview } from '../../../utils/markdown-preview'
import { FileIcon } from '../../icons/ToolIcons'
import { failureCause, taskProgress, type TaskProgress } from '../workbench/progress'
import { failureCauseText, failureFix, progressMemberName } from '../workbench/progress-labels'
import { openPersonModelSettings } from '../../../utils/people-navigation'
import { ATTENTION_ACTION, AttentionCard, type AttentionRow } from './AttentionCard'
import { subtaskBoard } from '../workbench/subtasks'
import { activeBriefHead, BriefCard, CompletedMark, FinishedBrief, finishedSummary, HeldFooter, useWaitText, WorkingFooter } from '../workbench/task-brief'
import { latestActs, newestOutputs, type TaskOutput } from '../workbench/task-record'
import { formatSpan, taskTime } from '../workbench/time'
import type { TaskActivityData } from '../workbench/useTaskActivity'
import { DecisionCard, type HeldDecisions } from './DecisionCard'
import { isLive, isQuiet, isTeamWork, taskState, type TaskStateKey } from './status'
import { endedText, MoreToggle, sourceLabel, taskOrigin, taskSource } from './task-ui'
import { DECISION_ANCHOR, STEPS_HIDDEN_KEY, stepsHidden, TaskSteps } from './TaskSteps'
import { TeamScene } from './TeamScene'
import { EpochChecksChip } from '../EpochChecksChip'

const OUTPUT_LIMIT = 6
const SECTION = 'mt-8'

export interface TaskOverview {
  progress: TaskProgress
  stateKey: TaskStateKey
  /** Each member's latest act in this task. */
  lastActs: ReadonlyMap<string, TeamActivity>
  /** Newest first. */
  outputs: readonly TaskOutput[]
}

/** What a task's body reads from its activity, wherever it is shown. */
export function useTaskOverview(detail: TeamDetail, task: TeamConversation, data: TaskActivityData): TaskOverview {
  const listedKey = taskState(detail, task).key
  const progress = useMemo(() => taskProgress({
    joined: detail.team.hostNodeId != null, epochId: task.epochId, roster: detail.roster, leadAppId: detail.team.leadAppId ?? null, activities: data.activities, tasks: data.tasks,
    decisions: data.pending.map(row => ({ id: row.entryId, appId: row.appId, question: row.question })),
    resolvedTurnIds: task.resolvedTurnIds, recoveredFailureIds: task.recoveredFailureIds, waitingAppIds: task.waitingMemberAppIds ?? [], participants: data.participants, completed: !!task.completed || task.finishedAt !== undefined || listedKey === 'done',
  }), [listedKey, task.epochId, task.resolvedTurnIds, task.recoveredFailureIds, task.waitingMemberAppIds, task.completed, task.finishedAt, detail.roster, detail.team.hostNodeId, detail.team.leadAppId, data.activities, data.tasks, data.pending, data.participants])
  const lastActs = useMemo(() => latestActs(data.activities), [data.activities])
  const outputs = useMemo(() => newestOutputs(data.artifacts.list, data.findings), [data.artifacts.list, data.findings])
  return { progress, stateKey: progress.finished ? 'done' : listedKey, lastActs, outputs }
}

/**
 * One task under its title, the same in the team page and in the canvas beside a chat:
 * status, the brief, questions answered in place, who is on it, the steps and what came out.
 */
export function TaskBody({ detail, task, taskSpaceId, data, overview, held, open, setOpen, onOpenMember, onOpenAll, onOpenExchange, onContinue }: {
  detail: TeamDetail
  task: TeamConversation
  taskSpaceId: string | null
  data: TaskActivityData
  overview: TaskOverview
  held: HeldDecisions
  open: Readonly<Record<string, boolean>>
  setOpen: Dispatch<SetStateAction<Record<string, boolean>>>
  /** Turns to a member: the task's conversation on that member, or its record where there is none. */
  onOpenMember: (appId: string) => void
  /** The collaboration record. */
  onOpenAll: () => void
  onOpenExchange: (activityId: string) => void
  /** Where a person writes to pick stopped work up again; absent where that conversation is already open. */
  onContinue?: () => void
}) {
  const { progress, stateKey, lastActs, outputs } = overview
  const { decisions, answeringId, setAnswering } = held
  const stepsRef = useRef<HTMLDivElement>(null)
  const showDecisions = () => {
    setOpen(current => ({ ...current, [STEPS_HIDDEN_KEY]: false }))
    requestAnimationFrame(() => stepsRef.current?.querySelector(`[data-step-anchor="${DECISION_ANCHOR}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }))
  }
  // A plain question has no steps or exchanges to show; empty sections would only suggest missing work.
  const plainChat = !isTeamWork(task) && !data.tasks.length && !data.activities.length && !data.reports.reports.length
  const linked = useLinkedHover()

  return <div ref={linked.ref} onMouseOver={linked.onMouseOver} onMouseLeave={linked.onMouseLeave}>
    <StatusLine detail={detail} task={task} stateKey={stateKey} data={data} onWaits={showDecisions} />

    {/* An open task's questions sit inside its brief, under the line naming who waits; a finished one has none to hold them. */}
    <div>
      <Brief detail={detail} task={task} data={data} progress={progress} stateKey={stateKey} onOpenMember={onOpenMember} onContinue={onContinue}
        decisions={decisions} renderDecision={decision => <DecisionCard embedded="cell" detail={detail} decision={decision} task={task} taskSpaceId={taskSpaceId}
          open={answeringId === decision.entryId} onOpen={value => setAnswering(value ? decision : null)} />} />

      {progress.finished && decisions.length > 0 && <div className="my-5 space-y-2.5">
        {decisions.map(decision => <div key={decision.entryId} data-decision-id={decision.entryId}>
          <DecisionCard detail={detail} decision={decision} task={task} taskSpaceId={taskSpaceId}
            open={answeringId === decision.entryId} onOpen={value => setAnswering(value ? decision : null)} />
        </div>)}
      </div>}
    </div>

    {/* Who is on it and who is free stays in view on every task, IM ones included, worked on
        or not: a question to the lead alone still shows the lead and the rest free, which is
        how a person reads that no teamwork happened. */}
    <TeamScene detail={detail} epochId={task.epochId} progress={progress} ended={!!task.endedManually} data={data} onOpenMember={onOpenMember} onOpenAll={onOpenAll} onOpenExchange={onOpenExchange} />

    {!plainChat && <div ref={stepsRef} className="mt-6">
      <TaskSteps detail={detail} data={data} progress={progress} stateKey={stateKey} lastActs={lastActs} open={open} onToggle={key => setOpen(current => ({ ...current, [key]: key === STEPS_HIDDEN_KEY ? !stepsHidden(current, progress.finished) : !current[key] }))} onOpenMember={onOpenMember} />
    </div>}

    <Outputs data={data} outputs={outputs} />
  </div>
}

/**
 * Pointing at a member in one place on the task (its line under "Needs attention", its
 * face on the scene) lights it in the other, so the two read as one fact. Done on the
 * DOM, never through state, so hovering never redraws the task.
 */
function useLinkedHover() {
  const ref = useRef<HTMLDivElement>(null)
  const current = useRef<string | null>(null)
  const set = (appId: string | null) => {
    const root = ref.current
    if (!root || current.current === appId) return
    current.current = appId
    root.querySelectorAll('[data-linked]').forEach(element => element.removeAttribute('data-linked'))
    if (appId) root.querySelectorAll(`[data-link-app="${CSS.escape(appId)}"]`).forEach(element => element.setAttribute('data-linked', ''))
  }
  return {
    ref,
    onMouseOver: (event: MouseEvent<HTMLDivElement>) => set((event.target as Element).closest('[data-link-app]')?.getAttribute('data-link-app') ?? null),
    onMouseLeave: () => set(null),
  }
}

function taskSpan(task: TeamConversation, finished: boolean, data: TaskActivityData): number | null {
  const started = taskTime(task.startedAt)
  const ended = !finished ? Date.now()
    : task.finishedAt ?? (task.completed ? taskTime(task.lastActivityAt) : data.tasks.length ? Math.max(...data.tasks.map(row => row.updatedAt)) : null)
  return started !== null && ended !== null && ended > started ? ended - started : null
}

/**
 * Where the work came from, and how long it has been going or took, with how much
 * of a finished task's time went on waiting for answers; work that is not running says
 * when it last moved instead.
 */
function StatusLine({ detail, task, stateKey, data, onWaits }: { detail: TeamDetail; task: TeamConversation; stateKey: TaskStateKey; data: TaskActivityData; onWaits: () => void }) {
  const { t } = useTranslation()
  const finished = stateKey === 'done'
  const ended = finished && !!task.endedManually
  const span = taskSpan(task, finished, data)
  const waits = useWaitText(detail.roster, data.activities, finished && !ended ? span : null)
  const lastActive = t('Last active {{time}}', { time: formatTimeAgo(task.lastActivityAt, t) })
  const time = isQuiet(stateKey) ? `${stateKey === 'stalled' ? t('Stopped partway') : t('Idle')} · ${lastActive}`
    : ended ? lastActive
    : stateKey !== 'running' && !finished ? lastActive
    : span === null ? null : finished ? t('Took {{time}}', { time: formatSpan(span, t) }) : t('Running for {{time}}', { time: formatSpan(span, t) })
  return <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[12.5px] text-subtle-foreground">
    {ended ? <><MinusCircle size={14} aria-hidden="true" className="shrink-0 text-faint-foreground" /><span className="shrink-0 text-subtle-foreground">{endedText(task.endedBy, task.endedByMe, t)}</span><span aria-hidden="true">·</span></>
      : finished && <><CompletedMark /><span className="shrink-0 text-subtle-foreground">{t('Completed')}</span><span aria-hidden="true">·</span></>}
    <span className="min-w-0 truncate">
      {[taskOrigin(detail, task, t) ?? sourceLabel(taskSource(task), t), time].filter(Boolean).join(' · ')}
      {waits && <> · <button onClick={onWaits} className="rounded underline decoration-faint-foreground/50 underline-offset-[3px] transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{waits}</button></>}
    </span>
    <EpochChecksChip detail={detail} epochId={task.epochId} placement="status" />
  </div>
}

function ModelCheckButton({ task }: { task: TeamConversation }) {
  const { t } = useTranslation()
  const { status, check } = useTaskModelCheck(task)
  return <button type="button" className={`${ATTENTION_ACTION} -my-1 -mr-1.5 max-w-full px-1.5 py-1 hover:bg-secondary/60`} disabled={status === 'checking'} onClick={check}>
    {status === 'checking' ? t('Testing...') : status === 'unavailable' ? t('Check failed — tap to retry')
      : status === 'checked' ? t('Check again') : t('Test connection')}
  </button>
}

/** Where the task stands right now; a finished task with nothing beyond its status line has none. */
function Brief({ detail, task, data, progress, stateKey, onOpenMember, onContinue, decisions, renderDecision }: {
  detail: TeamDetail; task: TeamConversation; data: TaskActivityData; progress: TaskProgress; stateKey: TaskStateKey
  onOpenMember: (appId: string) => void; onContinue?: () => void
  /** Questions waiting on the user (and the one being answered); each sits under the line naming who asks. */
  decisions: readonly TeamPendingEscalation[]
  renderDecision: (decision: TeamPendingEscalation) => ReactNode
}) {
  const { t } = useTranslation()
  const roster = detail.roster
  const card = 'my-5 text-[13.5px] leading-[1.7]'
  if (progress.finished) {
    const lead = roster.find(member => member.appId === detail.team.leadAppId) ?? roster.find(member => member.isLead)
    return <FinishedBrief summary={finishedSummary(task, lead, data.reports.finals)} tasks={data.tasks} lead={lead} onOpenLead={onOpenMember} className={card} />
  }

  const nameOf = (appId: string | null) => (appId ? progressMemberName(roster, appId, t) : t('Unassigned'))
  // The face and name turn to the member, as everywhere else on the task.
  const canOpen = (appId: string | null) => !!appId && roster.some(member => member.appId === appId)
  // Each trouble is one line of a small table: who, in what state, who has to act, and what it says.
  const rows: AttentionRow[] = []
  // A failure nobody in particular must fix (a timeout, a service hiccup, a lost message) is not
  // retried by the runtime: while the task runs its lead picks it up; once the task has stopped,
  // only the user can set it going again, so the line says so and offers the way back in.
  const live = isLive(stateKey)
  const leadId = detail.team.leadAppId ?? roster.find(member => member.isLead)?.appId ?? null
  const needsYou = t('Needs you to handle it')
  const resume = !live && onContinue ? <button onClick={onContinue} className={ATTENTION_ACTION}>{t('Continue in conversation')}<ArrowUpRight size={11} aria-hidden="true" /></button> : undefined
  const pickUp = (appId: string | null) => live && leadId && leadId !== appId ? t('Needs {{name}} to handle it', { name: nameOf(leadId) }) : needsYou
  const failed = progress.members.filter(row => row.state === 'failed')
  for (const row of failed) {
    const fix = failureFix(row, roster, t)
    const owner = roster.find(entry => entry.appId === row.appId)?.owner?.trim()
    const sender = row.senderAppId !== undefined
    const named = fix.changeModel || !!fix.text
    rows.push({
      key: `failed:${row.appId}`, appId: row.appId, name: nameOf(row.appId), kind: 'error',
      on: fix.changeModel ? needsYou
        : fix.text ? (owner ? t('Needs {{name}} to handle it', { name: owner }) : t('Needs its owner to handle it'))
          : sender && live ? t('Needs {{name}} to resend', { name: nameOf(row.senderAppId!) })
            : pickUp(row.appId),
      noteTitle: row.reason,
      note: sender ? t('Its message never arrived') : failureCauseText(failureCause(row), t),
      action: fix.changeModel ? <button onClick={() => openPersonModelSettings(row.appId)} className={ATTENTION_ACTION}>{t('Go handle it')}<ArrowUpRight size={11} aria-hidden="true" /></button>
        : named ? undefined : resume,
    })
  }
  const failedIds = new Set(failed.map(row => row.appId))
  for (const row of data.tasks) {
    if (row.status !== 'blocked' || failedIds.has(row.assigneeAppId ?? '')) continue
    rows.push({ key: `blocked:${row.id}`, appId: row.assigneeAppId, name: nameOf(row.assigneeAppId), kind: 'error', on: pickUp(row.assigneeAppId), note: row.note?.trim() || row.title, action: resume })
  }
  const errors = rows.length
  // A question for this user: what it asks and the way to answer sit in the line's last column.
  for (const decision of decisions) rows.push({
    key: `decision:${decision.entryId}`, appId: decision.appId, name: nameOf(decision.appId), kind: 'answer', on: t('Needs you to answer'),
    below: <div data-decision-id={decision.entryId}>{renderDecision(decision)}</div>,
  })
  // Only its owner can answer: nothing for this user to do, yet the work is held on it.
  const pendingIds = new Set(data.pending.map(decision => decision.appId))
  const held = progress.members
    .filter(row => row.state === 'waiting' && !row.decisionId && !pendingIds.has(row.appId))
    .map(row => ({ appId: row.appId, owner: roster.find(member => member.appId === row.appId)?.owner?.trim(), question: openQuestion(data.activities, row.appId) }))
  for (const { appId, owner, question } of held) rows.push({ key: `owner:${appId}`, appId, name: nameOf(appId), kind: 'confirm', on: owner ? t('Needs {{name}} to confirm', { name: owner }) : t('Needs its owner to confirm'), note: question?.text, noteTitle: question?.text, action: question && <span className="text-[12px] text-subtle-foreground">{formatTimeAgo(question.at, t)}</span> })
  // A lone hold, when nothing else needs the user, names its owner and wait in the heading.
  const single = held.length === 1 && !errors && !data.pending.length ? held[0] : null
  const heldTitle = !held.length ? null
    : !single?.owner ? t('Waiting for someone')
      : [t('Waiting for {{owner}} to confirm', { owner: single.owner }), single.question && t('Waited {{time}}', { time: formatSpan(Math.max(0, Date.now() - single.question.at), t) })].filter(Boolean).join(' · ')
  const stalled = !rows.length && stateKey === 'stalled'
  if (stalled) {
    const byMember = new Map<string | null, { connected: boolean; steps: string[] }>()
    if (task.recoveredFailureIds?.length) {
      const recovered = new Set(task.recoveredFailureIds)
      for (const activity of data.activities) {
        if (recovered.has(activity.id) && activity.actorAppId) {
          byMember.set(activity.actorAppId, { connected: true, steps: [] })
        }
      }
    }
    for (const step of data.tasks) {
      if (step.status !== 'pending' && step.status !== 'in_progress') continue
      const appId = step.assigneeAppId ?? null
      const member = byMember.get(appId)
      if (member) member.steps.push(step.title)
      else byMember.set(appId, { connected: false, steps: [step.title] })
    }
    if (!byMember.size) byMember.set(null, { connected: !!task.recoveredFailureIds?.length, steps: [] })
    for (const [appId, { connected, steps }] of byMember) {
      const note = connected ? t('Connection succeeded at the last check')
        : steps.length === 1 ? t('Stopped at “{{step}}”; no one has carried it on since.', { step: steps[0] })
          : steps.length > 1 ? t('{{count}} subtasks left; no one has carried it on since.', { count: steps.length })
            : t('Stopped partway; no one has carried it on since.')
      rows.push({ key: `stalled:${appId}`, appId, name: appId || steps.length ? nameOf(appId) : detail.team.name,
        kind: 'stalled', on: t('Needs you to continue'), note, action: resume })
    }
  }
  const { tone, title } = activeBriefHead(errors > 0, decisions.length > 0, stalled ? t('Stopped partway') : heldTitle, t)
  // Work whose member failed or waits is told above; the footer names only work that is moving.
  const working = isLive(stateKey) ? subtaskBoard(data.tasks, progress.members).groups.find(group => group.id === 'working')?.tasks ?? [] : []
  const footer = working.length > 0 ? <WorkingFooter working={working} roster={roster} onOpenMember={onOpenMember} />
    : single && canOpen(single.appId) && <HeldFooter name={nameOf(single.appId)} onOpen={() => onOpenMember(single.appId)} />
  if (rows.length) {
    const checkable = task.completed || task.finishedAt !== undefined ? [] : failed.filter(row =>
      row.activityId && !parseSpaceCoordinatorAppId(row.appId) && canCheckModel({ ...row, activityId: row.activityId }) &&
      detail.members.some(member => member.appId === row.appId && !('isTemporary' in member && member.isTemporary)))
    const check = checkable.length ? <ModelCheckButton key={task.epochId} task={task} /> : undefined
    const singleCheck = checkable.length === 1 && rows.find(row => row.key === `failed:${checkable[0].appId}`)
    if (singleCheck) singleCheck.trailing = check
    return <AttentionCard title={title} rows={rows} headerAction={singleCheck ? undefined : check} footer={footer || undefined} className={card} onOpenMember={appId => canOpen(appId) && onOpenMember(appId)} />
  }

  return <BriefCard tone={tone} title={title} className={card} footer={footer}>
    <p>{isQuiet(stateKey) ? t('Nothing is running right now.') : t('Going normally, nothing needs you.')}</p>
  </BriefCard>
}

/** Past two lines of the card nobody reads it; the rest is in the member's conversation. */
const QUESTION_CHARS = 300

/** The member's latest question still without an answer, as plain text, and when it was asked. */
function openQuestion(activities: readonly TeamActivity[], appId: string): { text: string; at: number } | null {
  const answered = new Set(activities.filter(row => row.kind === 'decision' && row.status === 'ok' && row.refId).map(row => row.refId))
  const asked = activities
    .filter(row => row.kind === 'decision' && row.status === 'escalation' && row.actorAppId === appId && row.refId && !answered.has(row.refId))
    .sort((a, b) => (taskTime(b.createdAt) ?? 0) - (taskTime(a.createdAt) ?? 0))[0]
  const text = asked ? markdownPreview(asked.subject.trim() || asked.body?.trim() || '').replace(/\s+/g, ' ').trim() : ''
  const at = asked ? taskTime(asked.createdAt) : null
  return !text || at === null ? null : { text: text.length > QUESTION_CHARS ? `${text.slice(0, QUESTION_CHARS)}…` : text, at }
}

/** Absent while nothing is listed: files written by commands are never listed, so "none" could not be claimed. */
function Outputs({ data, outputs }: { data: TaskActivityData; outputs: readonly TaskOutput[] }) {
  const { t } = useTranslation()
  const [all, setAll] = useState(false)
  if (!outputs.length && data.artifacts.status === 'ready') return null
  return <section className={SECTION} aria-label={t('Outputs')}>
    <h3 className="mb-2 ml-0.5 flex items-baseline gap-1.5 text-[13px] font-medium text-foreground/85">
      {t('Outputs')}{outputs.length > 0 && <span className="font-normal tabular-nums text-subtle-foreground">{outputs.length}</span>}
    </h3>
    {outputs.length > 0 && <div className="-mx-2">
      {(all ? outputs : outputs.slice(0, OUTPUT_LIMIT)).map(output => <OutputRow key={output.entry.path} output={output} onOpen={() => void data.artifacts.openEntry(output.entry)} />)}
    </div>}
    {outputs.length > OUTPUT_LIMIT && <MoreToggle up={all} flush onClick={() => setAll(value => !value)}>
      {all ? t('Show less') : t('Show {{count}} more', { count: outputs.length - OUTPUT_LIMIT })}
    </MoreToggle>}
    {data.artifacts.status === 'loading' && <p role="status" className="mt-1 flex items-center gap-2 text-xs text-subtle-foreground"><Loader2 size={14} className="animate-spin text-faint-foreground" />{t('Loading outputs…')}</p>}
    {data.artifacts.status === 'failed' && <p role="alert" className="mt-1 text-xs text-destructive">{t('Could not load outputs.')} <button className="underline" onClick={data.retry}>{t('Retry')}</button></p>}
  </section>
}

/** The day as the conversation list writes it (today, Yesterday, 11/16, 25/11/16), always with the time of day. */
function outputTime(at: number, t: (key: string) => string): string {
  const clock = new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  const day = formatRowTime(at, t)
  return day === clock ? clock : `${day} ${clock}`
}

/**
 * One output as a list row: the file, then who wrote it and when right beside
 * it, a size down so the name leads.
 */
function OutputRow({ output, onOpen }: { output: TaskOutput; onOpen: () => void }) {
  const { t } = useTranslation()
  const { entry, at } = output
  const by = entry.appId && parseSpaceCoordinatorAppId(entry.appId) ? t('Main chat') : entry.memberName
  // When, by day as the conversation list writes it plus the time of day (11/16 14:30), so files of one day tell apart too.
  const meta = [by, at !== null ? outputTime(at, t) : null].filter(Boolean).join(' · ')
  const full = at !== null ? new Date(at).toLocaleString(undefined, { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : null
  const dot = entry.name.lastIndexOf('.')
  return <button onClick={onOpen} title={[entry.name, by, full].filter(Boolean).join(' · ')}
    className="flex h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left transition-colors hover:bg-secondary/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
    <FileIcon extension={dot > 0 ? entry.name.slice(dot + 1) : ''} size={16} className="shrink-0" />
    <span className="min-w-0 truncate text-[13px]">{entry.name}</span>
    {meta && <span className="min-w-0 max-w-[45%] shrink-0 truncate text-[11px] tabular-nums text-subtle-foreground">{meta}</span>}
  </button>
}
