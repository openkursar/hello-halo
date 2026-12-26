import { useState } from 'react'
import type { TeamConversation, TeamDetail, TeamPendingEscalation } from '../../../../shared/apps/team-types'
import { useTranslation } from '../../../i18n'
import { useTeamStore } from '../../../stores/team.store'
import { formatTimeAgo } from '../../../utils/format-time'
import { openTeamConversation } from '../../../utils/team-conversation-navigation'
import { EscalationCard } from '../../apps/EscalationCard'
import { markdownPreview } from '../../../utils/markdown-preview'
import { ArrowUpRight } from 'lucide-react'
import { ATTENTION_ACTION, AttentionDot, plainLine } from './AttentionCard'
import { toneSurface } from '../workbench/task-brief'
import { PILL_ON_TINT, PILL_PRIMARY, PILL_SECONDARY, StateIcon } from './task-ui'
import { replyTarget, useReplyGoesToConversation } from '../team-page-host'
import { useTeamViewPrefsStore } from '../../../stores/team-view-prefs.store'

/**
 * Where "Reply" goes for this decision: the task's homepage conversation, at the
 * question, when the task is one the homepage holds; null to answer it here.
 */
export function useReplyInConversation(detail: TeamDetail, taskSpaceId: string | null) {
  const goesToConversation = useReplyGoesToConversation()
  return (decision: TeamPendingEscalation, task?: TeamConversation): (() => void) | null => {
    const target = replyTarget(goesToConversation, detail, taskSpaceId, decision, task)
    // The conversation stays on the asking member afterwards, as picking them there would.
    return target ? () => {
      useTeamViewPrefsStore.getState().rememberTaskMember(target.target.teamId, target.target.epochId, target.target.appId)
      openTeamConversation(target.spaceId, { ...target.target, revealSeq: Date.now() })
    } : null
  }
}

/** Pending decisions plus the one being answered, which stays after it leaves the list so its receipt can be read. */
export function useHeldDecisions(pending: readonly TeamPendingEscalation[]) {
  const [answering, setAnswering] = useState<TeamPendingEscalation | null>(null)
  const decisions = answering && !pending.some(item => item.entryId === answering.entryId) ? [answering, ...pending] : [...pending]
  return { decisions, answeringId: answering?.entryId ?? null, setAnswering }
}

export type HeldDecisions = ReturnType<typeof useHeldDecisions>

/** A question a member is waiting on, answered in place. */
export function DecisionCard({ detail, decision, task, taskSpaceId, open, onOpen, onOpenTask, flat = false, embedded = false }: {
  detail: TeamDetail
  decision: TeamPendingEscalation
  task?: TeamConversation
  taskSpaceId: string | null
  open: boolean
  onOpen: (open: boolean) => void
  onOpenTask?: (epochId: string) => void
  /** Tint only, for a stack where a border on every card would be noise. */
  flat?: boolean
  /** Inside a brief, under the line naming who asks: no surface or dot of its own, indented past the face; `cell` sits in a column of its own, flush. */
  embedded?: boolean | 'cell'
}) {
  const { t } = useTranslation()
  const reply = () => {
    if (!taskSpaceId) return
    openTeamConversation(taskSpaceId, { teamId: detail.team.id, epochId: decision.epochId ?? null, teamName: detail.team.name, label: task?.label, appId: decision.appId, entryId: decision.entryId, decision: true })
  }
  const inConversation = useReplyInConversation(detail, taskSpaceId)(decision, task)
  const meta = [decision.memberName, onOpenTask ? task?.label : null, decision.entry?.ts ? t('Asked {{time}}', { time: formatTimeAgo(decision.entry.ts, t) }) : null].filter(Boolean).join(' · ')
  // In a table's note column the way to answer is a quiet link at the end of the "asked" line:
  // a solid button there was the loudest thing on the panel and doubled the row's height.
  if (embedded === 'cell') {
    // Same as every other line's way to deal with it; ↗ only where it leaves for the conversation, not where it opens in place.
    const action = inConversation
      ? <button onClick={inConversation} className={ATTENTION_ACTION}>{t('Reply in conversation')}<ArrowUpRight size={11} aria-hidden="true" /></button>
      : decision.entry
        ? <button onClick={() => onOpen(!open)} aria-expanded={open} className={ATTENTION_ACTION}>{open ? t('Collapse') : t('Reply')}</button>
        : <button onClick={reply} disabled={!taskSpaceId} className={ATTENTION_ACTION}>{t('Go to reply')}<ArrowUpRight size={11} aria-hidden="true" /></button>
    // One line: the question run together and cut, then when it was asked and the way to answer; the whole question on hover and on Reply.
    return <div>
      <p className="flex min-w-0 items-baseline gap-1.5 text-[12.5px]">
        <span title={markdownPreview(decision.question)} className="min-w-0 truncate text-subtle-foreground">{plainLine(decision.question)}</span>
        {/* Its parts dotted apart like every other line's: question · when asked · the way to answer. */}
        <span className="flex shrink-0 items-baseline gap-1.5 text-[12px] text-faint-foreground">
          <AttentionDot />
          {decision.entry?.ts && <><span>{formatTimeAgo(decision.entry.ts, t)}</span><AttentionDot /></>}
          {action}
        </span>
      </p>
      {open && decision.entry && <div className="mt-3"><EscalationCard entry={decision.entry} appId={decision.appId} onResolved={() => {
        void useTeamStore.getState().loadDetail(detail.team.id)
        void useTeamStore.getState().loadConversations(detail.team.id)
      }} /></div>}
    </div>
  }
  if (embedded) return <div className="mt-1 pl-6">
    <p title={decision.question} className="line-clamp-3 whitespace-pre-wrap break-words text-[13px] text-subtle-foreground">{decision.question}</p>
    {decision.entry?.ts && <p className="mt-0.5 text-[12px] text-faint-foreground">{t('Asked {{time}}', { time: formatTimeAgo(decision.entry.ts, t) })}</p>}
    {open && decision.entry && <div className="mt-3"><EscalationCard entry={decision.entry} appId={decision.appId} onResolved={() => {
      void useTeamStore.getState().loadDetail(detail.team.id)
      void useTeamStore.getState().loadConversations(detail.team.id)
    }} /></div>}
    <div className="mt-2.5 flex flex-wrap gap-2">
      {inConversation
        ? <button onClick={inConversation} className={PILL_PRIMARY}>{t('Reply in conversation')}<span aria-hidden="true">↗</span></button>
        : decision.entry
        ? <button onClick={() => onOpen(!open)} aria-expanded={open} className={open ? PILL_SECONDARY : PILL_PRIMARY}>{open ? t('Collapse') : t('Reply')}</button>
        : <button onClick={reply} disabled={!taskSpaceId} className={`${PILL_PRIMARY} disabled:opacity-50`}>{t('Go to reply')}<span aria-hidden="true">↗</span></button>}
    </div>
  </div>
  return <div className={`rounded-[15px] ${flat ? '' : 'border'} ${toneSurface('attention')} p-3.5`}>
    <p className="flex items-start gap-2 text-[14.5px] leading-6"><StateIcon state="waiting_user" className="mt-[3px]" /><span className="line-clamp-3 min-w-0 whitespace-pre-wrap break-words">{decision.question}</span></p>
    <p className="mt-0.5 truncate pl-[26px] text-[12.5px] text-faint-foreground">{meta}</p>
    {open && decision.entry && <div className="mt-3 pl-[26px]"><EscalationCard entry={decision.entry} appId={decision.appId} onResolved={() => {
      void useTeamStore.getState().loadDetail(detail.team.id)
      void useTeamStore.getState().loadConversations(detail.team.id)
    }} /></div>}
    <div className="mt-3 flex flex-wrap gap-2 pl-[26px]">
      {inConversation
        ? <button onClick={inConversation} className={PILL_PRIMARY}>{t('Reply in conversation')}<span aria-hidden="true">↗</span></button>
        : decision.entry
        ? <button onClick={() => onOpen(!open)} aria-expanded={open} className={open ? PILL_SECONDARY : PILL_PRIMARY}>{open ? t('Collapse') : t('Reply')}</button>
        : <button onClick={reply} disabled={!taskSpaceId} className={`${PILL_PRIMARY} disabled:opacity-50`}>{t('Go to reply')}<span aria-hidden="true">↗</span></button>}
      {task && onOpenTask && <button onClick={() => onOpenTask(task.epochId)} className={PILL_ON_TINT}>{t('View task')}</button>}
    </div>
  </div>
}
