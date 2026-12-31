import { ArrowUpRight } from 'lucide-react'
import type { TeamConversation, TeamDetail, TeamPendingEscalation } from '../../../../shared/apps/team-types'
import { useTranslation } from '../../../i18n'
import { formatTimeAgo } from '../../../utils/format-time'
import { markdownPreview } from '../../../utils/markdown-preview'
import { replyToDecision } from '../team-page-host'
import { toneSurface } from '../workbench/task-brief'
import { ATTENTION_ACTION, AttentionDot, plainLine } from './AttentionCard'
import { PILL_PRIMARY, StateIcon } from './task-ui'

export function DecisionCard({ detail, decision, task, taskSpaceId, cell }: {
  detail: TeamDetail
  decision: TeamPendingEscalation
  task: TeamConversation
  taskSpaceId: string | null
  cell?: boolean
}) {
  const { t } = useTranslation()
  const time = decision.entry?.ts ? formatTimeAgo(decision.entry.ts, t) : null
  const action = <button onClick={() => replyToDecision(detail, taskSpaceId, decision, task)} className={cell ? ATTENTION_ACTION : PILL_PRIMARY}>
    {task.kind === 'im' || (!taskSpaceId && task.kind !== 'collab') ? t('Go to reply') : t('Reply in conversation')}<ArrowUpRight size={11} aria-hidden="true" />
  </button>
  if (cell) return <p className="flex min-w-0 items-baseline gap-1.5 text-[12.5px]">
    <span title={markdownPreview(decision.question)} className="min-w-0 truncate text-subtle-foreground">{plainLine(decision.question)}</span>
    <span className="flex shrink-0 items-baseline gap-1.5 text-[12px] text-faint-foreground">
      <AttentionDot />
      {time && <><span>{time}</span><AttentionDot /></>}
      {action}
    </span>
  </p>
  return <div className={`rounded-[15px] border ${toneSurface('attention')} p-3.5`}>
    <p className="flex items-start gap-2 text-[14.5px] leading-6"><StateIcon state="waiting_user" className="mt-[3px]" /><span className="line-clamp-3 min-w-0 whitespace-pre-wrap break-words">{decision.question}</span></p>
    <p className="mt-0.5 truncate pl-[26px] text-[12.5px] text-faint-foreground">{[decision.memberName, time && t('Asked {{time}}', { time })].filter(Boolean).join(' · ')}</p>
    <div className="mt-3 pl-[26px]">{action}</div>
  </div>
}
