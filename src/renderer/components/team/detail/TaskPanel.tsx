import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, RefreshCw } from 'lucide-react'
import type { TeamConversation, TeamDetail } from '../../../../shared/apps/team-types'
import type { TeamTaskViewMemory } from '../../../services/canvas-lifecycle'
import { useTranslation } from '../../../i18n'
import { useCollabMemberViewStore } from '../../../stores/collab-member-view.store'
import { useTeamViewPrefsStore } from '../../../stores/team-view-prefs.store'
import { navigateToConversation } from '../../../utils/conversation-navigation'
import { openTeamConversation } from '../../../utils/team-conversation-navigation'
import type { OpenOutput } from '../TeamArtifacts'
import { KeepTeam } from '../TeamTaskOverview'
import { detailForTask } from '../workbench/members'
import type { TaskActivityKind } from '../workbench/model'
import { useTaskActivity } from '../workbench/useTaskActivity'
import { useTaskBoard } from '../workbench/useTaskBoard'
import { CollaborationRecord } from './CollaborationRecord'
import { useHeldDecisions } from './DecisionCard'
import { PanelBar, PanelClose } from './PanelBar'
import { useEndTask } from './useEndTask'
import { imChannelName, PANEL_ACTION, taskTitle } from './task-ui'
import { TaskBody, useTaskOverview } from './TaskBody'

export interface TaskPanelReveal {
  seq: number
  activityId?: string
  decisionId?: string
}

/**
 * Where a member of this task is talked to: the task's homepage conversation, on
 * that member — the same move as the progress beside a homepage chat. A temporary
 * team's member lives in the conversation that leads it. Null where Halo has no
 * conversation to turn to (an IM chat is answered in the IM app), so the member's
 * part is shown in the record instead.
 */
export function taskMemberDestination(detail: TeamDetail, task: TeamConversation, taskSpaceId: string | null): ((appId: string) => void) | null {
  if (task.kind === 'collab') {
    const source = task.sourceConversation
    if (!source) return null
    return appId => {
      useCollabMemberViewStore.getState().open(source.conversationId, appId)
      navigateToConversation(source.spaceId, source.conversationId)
    }
  }
  if (task.kind === 'im' || task.readonly || !taskSpaceId) return null
  return appId => {
    useTeamViewPrefsStore.getState().rememberTaskMember(detail.team.id, task.epochId, appId)
    openTeamConversation(taskSpaceId, { teamId: detail.team.id, epochId: task.epochId, teamName: detail.team.name, label: task.label, appId })
  }
}

/** One task, read like an AI client's answer: the lead's brief, the plan as steps, and what came out. */
export function TaskPanel({ detail: teamDetail, task, taskSpaceId, docked, memory, reveal, onRevealHandled, onClose, openFile }: {
  detail: TeamDetail
  task: TeamConversation
  taskSpaceId: string | null
  docked: boolean
  memory: TeamTaskViewMemory
  reveal?: TaskPanelReveal
  onRevealHandled: (seq: number) => void
  onClose: () => void
  /** Opens outputs there (the canvas) instead of in the system application. */
  openFile?: OpenOutput
}) {
  const { t } = useTranslation()
  const baseDetail = useMemo(() => detailForTask(teamDetail, task), [teamDetail, task])
  const boardState = useTaskBoard(baseDetail, task.epochId)
  // A temporary team's members join this one task, so only its board lists them.
  const detail = useMemo(() => detailForTask(teamDetail, task, boardState.board), [teamDetail, task, boardState.board])
  // The record, open on everyone (null member) or, where the task has no conversation to turn to, on one member.
  const [record, setRecord] = useState<{ member: string | null } | null>(memory.allMembers || memory.memberAppId ? { member: memory.memberAppId ?? null } : null)
  const [open, setOpen] = useState<Record<string, boolean>>(memory.open ?? {})
  const [focus, setFocus] = useState<{ seq: number; activityId: string } | null>(null)
  const [kind, setKind] = useState<TaskActivityKind | null>(null)
  const [stuck, setStuck] = useState(false)
  const titleRowRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    memory.open = open
    memory.memberAppId = record?.member ?? undefined
    memory.allMembers = record ? true : undefined
  }, [memory, open, record])
  const data = useTaskActivity(detail, task, boardState, true, openFile)
  const held = useHeldDecisions(data.pending)

  const talkTo = taskMemberDestination(detail, task, taskSpaceId)
  const openAll = () => {
    setRecord({ member: null })
    setFocus(null)
  }
  // A member opens where the task is talked about; with nowhere to talk, the record narrows to them.
  const openMember = (appId: string) => {
    if (talkTo) return talkTo(appId)
    setRecord({ member: appId })
    setFocus(null)
  }
  const closeRecord = () => setRecord(null)
  const showActivity = (activityId: string, seq: number) => {
    setRecord({ member: null })
    setFocus({ seq, activityId })
  }
  const handled = useRef(onRevealHandled)
  handled.current = onRevealHandled
  const pendingRef = useRef(data.pending)
  pendingRef.current = data.pending
  useEffect(() => {
    if (!reveal) return
    if (reveal.decisionId) {
      closeRecord()
      const decision = pendingRef.current.find(item => item.entryId === reveal.decisionId)
      if (decision) held.setAnswering(decision)
    } else if (reveal.activityId) showActivity(reveal.activityId, reveal.seq)
    handled.current(reveal.seq)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal])

  const overview = useTaskOverview(detail, task, data)

  const openConversation = () => {
    if (!taskSpaceId) return
    openTeamConversation(taskSpaceId, { teamId: detail.team.id, epochId: task.epochId, teamName: detail.team.name, label: task.label })
  }
  const endTask = useEndTask(detail, task, overview.stateKey)
  const actions = <div className="flex min-w-0 items-center gap-4">
    {task.kind === 'im'
      ? <p className="min-w-0 truncate text-right text-xs text-faint-foreground">{t('Reply in {{channel}}', { channel: imChannelName(task, t) })}</p>
      : <>
        {endTask.button}
        <button onClick={openConversation} disabled={!taskSpaceId} className={PANEL_ACTION}>{t('Open conversation')}<span aria-hidden="true">↗</span></button>
      </>}
    {docked && <PanelClose onClose={onClose} />}
  </div>
  const title = taskTitle(detail, task, t)

  if (record) return <CollaborationRecord detail={detail} task={task} data={data} member={record.member ? detail.roster.find(member => member.appId === record.member) : undefined}
    focus={focus} kind={kind} onKindChange={setKind} docked={docked} onOpenMember={talkTo ?? undefined} onEveryone={openAll} onBack={closeRecord} onClose={onClose} />

  // Docked, the action and the way out sit beside the title; once it scrolls away a slim bar keeps them in reach.
  const onScroll = (top: number) => {
    const row = titleRowRef.current
    setStuck(!!row && top >= row.offsetTop + row.offsetHeight)
  }

  return <div className="flex h-full min-h-0 flex-col">
    {!docked && <PanelBar docked={docked} onBack={onClose} onClose={onClose}>{actions}</PanelBar>}
    <div onScroll={docked ? event => onScroll(event.currentTarget.scrollTop) : undefined} className={`relative min-h-0 flex-1 overflow-y-auto ${docked && stuck ? '[--page-sticky-top:3rem]' : ''}`}>
      {docked && <div className="sticky top-0 z-10 h-0">
        <div className={`absolute inset-x-0 top-0 flex h-12 items-center gap-2 border-b border-border-soft bg-background pl-5 pr-3 transition-[opacity,visibility] duration-150 sm:pl-6 ${stuck ? 'visible opacity-100' : 'invisible opacity-0'}`}>
          <p title={title} className="min-w-0 flex-1 truncate text-[13.5px] font-medium">{title}</p>
          {actions}
        </div>
      </div>}
      <div className={`px-5 pb-12 sm:px-6 ${docked ? 'pt-4' : 'pt-1'}`}>
        {endTask.error}
        {data.failed && <div role="alert" className="mb-3 flex items-start gap-2 rounded-xl bg-destructive/5 p-3 text-xs text-destructive">
          <AlertCircle size={15} className="shrink-0" /><span className="flex-1">{t('Could not load conversation history.')}</span>
          <button onClick={data.retry} className="inline-flex shrink-0 items-center gap-1 rounded hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"><RefreshCw size={12} />{t('Retry')}</button>
        </div>}

        <div ref={titleRowRef} className="flex items-start gap-3">
          <h2 title={title} className="line-clamp-2 min-w-0 flex-1 break-words py-[3px] text-[18px] font-semibold leading-[1.45] tracking-[-0.01em]">{title}</h2>
          {detail.team.ephemeral && <KeepTeam team={detail.team} />}
          {docked && <div className="-mr-2 flex shrink-0 items-center">{actions}</div>}
        </div>
        <TaskBody detail={detail} task={task} taskSpaceId={taskSpaceId} data={data} overview={overview} held={held} open={open} setOpen={setOpen}
          onOpenMember={openMember} onOpenAll={openAll} onOpenExchange={id => showActivity(id, Date.now())} onContinue={task.kind === 'im' || !taskSpaceId ? undefined : openConversation} />
      </div>
    </div>
    {endTask.dialog}
  </div>
}
