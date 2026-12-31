import { lazy, memo, Suspense, useEffect, useMemo, type ReactNode } from 'react'
import type { CollabMemberFocus } from '../../stores/collab-member-view.store'
import type { CollabSummary, TeamConversation, TeamDetail } from '../../../shared/apps/team-types'
import { useCollabSummary } from '../../hooks/useCollabSummary'
import { useCanvasActions } from '../../hooks/useCanvasLifecycle'
import { useTranslation } from '../../i18n'
import type { RevealTarget } from '../../services/canvas-lifecycle'
import { TeamViewContext, useTeamStore, useTeamView } from '../../stores/team.store'
import { detailForTask } from './workbench/members'
import { TaskMemberSelector } from './workbench/TaskMemberSelector'
import { useTaskBoard } from './workbench/useTaskBoard'
import { useTaskProgress } from './workbench/useTaskProgress'

// A member's whole room loads when one is first opened; the bar above every conversation does not carry it.
const TaskRoom = lazy(() => import('./workbench/TaskRoom').then(module => ({ default: module.TaskRoom })))

interface CollabWork { spaceId: string; collab: CollabSummary; teamDetail: TeamDetail; task: TeamConversation }

/**
 * The conversation bar of an ordinary conversation that started a temporary team.
 * The conversation itself leads the team, so the user keeps talking to it: an avatar
 * opens that member's work in place of the chat (`onOpenMember`), and questions are
 * answered in the team view. It subscribes to the collaboration itself, so a busy team
 * never re-renders the chat page.
 */
export const TeamCollabBar = memo(function TeamCollabBar({ spaceId, conversationId, onOpenMember }: { spaceId: string; conversationId?: string; onOpenMember: (appId: string, focus?: CollabMemberFocus) => void }) {
  const collab = useCollabSummary(conversationId)
  return <CollabScope spaceId={spaceId} collab={collab}>
    {work => <CollabMembers {...work} onOpenMember={onOpenMember} />}
  </CollabScope>
})

/**
 * One temporary member's work, shown where the conversation's chat was. It cannot be
 * messaged; `onSelect` switches member and `onReturn` goes back to the chat, which also
 * happens once the member or the team is gone.
 */
export function TeamCollabMemberView({ spaceId, conversationId, appId, focus, onSelect, onReturn }: {
  spaceId: string; conversationId: string; appId: string
  /** A question to bring into view on arrival. */
  focus?: CollabMemberFocus
  onSelect: (appId: string) => void; onReturn: () => void
}) {
  const collab = useCollabSummary(conversationId)
  useEffect(() => { if (collab === null || (collab && !collab.members.length)) onReturn() }, [collab, onReturn])
  return <div className="flex min-h-0 flex-1 flex-col">
    {collab === undefined && <MemberFallback onReturn={onReturn} />}
    <CollabScope spaceId={spaceId} collab={collab} onReturn={onReturn}>
      {work => <CollabMemberRoom {...work} appId={appId} focus={focus} onSelect={onSelect} onReturn={onReturn} />}
    </CollabScope>
  </div>
}

function MemberFallback({ onReturn, retry }: { onReturn: () => void; retry?: () => void }) {
  const { t } = useTranslation()
  return <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4">
    <p role={retry ? 'alert' : 'status'} className="text-sm text-muted-foreground">{retry ? t('This collaboration’s conversation is unavailable.') : t('Loading conversation…')}</p>
    <div className="flex flex-wrap justify-center gap-2 text-sm text-primary">
      {retry && <button type="button" className="rounded px-3 py-2 hover:bg-secondary" onClick={retry}>{t('Retry')}</button>}
      <button type="button" className="rounded px-3 py-2 hover:bg-secondary" onClick={onReturn}>{t('Back to main chat')}</button>
    </div>
  </div>
}

interface CollabRoomProps {
  spaceId: string
  collab: CollabSummary
  children: (work: CollabWork) => ReactNode
  onReturn?: () => void
}

function CollabScope({ collab, ...props }: Omit<CollabRoomProps, 'collab'> & { collab: CollabSummary | null | undefined }) {
  const teamId = collab?.members.length ? collab.teamId : undefined
  useEffect(() => teamId ? useTeamStore.getState().retainTeamView(teamId) : undefined, [teamId])
  if (!teamId || !collab) return null
  return <TeamViewContext.Provider key={teamId} value={teamId}>
    <CollabRoom {...props} collab={collab} />
  </TeamViewContext.Provider>
}

function CollabRoom({ spaceId, collab, children, onReturn }: CollabRoomProps) {
  const teamDetail = useTeamView(view => view.detail)
  const task = useTeamView(view => view.conversations).find(item => item.epochId === collab.epochId)
  if (!teamDetail || !task) return onReturn ? <UnavailableMember teamId={collab.teamId} missingTeam={!teamDetail} missingTask={!task} onReturn={onReturn} /> : null
  return <>{children({ spaceId, collab, teamDetail, task })}</>
}

function UnavailableMember({ teamId, missingTeam, missingTask, onReturn }: { teamId: string; missingTeam: boolean; missingTask: boolean; onReturn: () => void }) {
  const loading = useTeamView(view => (missingTeam && view.isLoadingDetail) || (missingTask && view.isLoadingConversations))
  const retry = () => {
    const store = useTeamStore.getState()
    if (missingTeam) void store.loadDetail(teamId)
    if (missingTask) void store.loadConversations(teamId)
  }
  return <MemberFallback onReturn={onReturn} retry={loading ? undefined : retry} />
}

/** Collaborators join this one task, so only its board lists them. */
function useCollabDetail(teamDetail: TeamDetail, task: TeamConversation) {
  const baseDetail = useMemo(() => detailForTask(teamDetail, task), [teamDetail, task])
  const boardState = useTaskBoard(baseDetail, task.epochId)
  const detail = useMemo(() => detailForTask(teamDetail, task, boardState.board), [teamDetail, task, boardState.board])
  return { detail, boardState }
}

function useOpenProgress(spaceId: string, collab: CollabSummary, task: TeamConversation) {
  const { t } = useTranslation()
  const { openTeamTask } = useCanvasActions()
  return (reveal?: RevealTarget) => void openTeamTask({ spaceId, teamId: collab.teamId, epochId: task.epochId }, t('Team progress'), reveal ? { reveal } : {})
}

function CollabMembers({ spaceId, collab, teamDetail, task, onOpenMember }: CollabWork & { onOpenMember: (appId: string, focus?: CollabMemberFocus) => void }) {
  const { detail, boardState } = useCollabDetail(teamDetail, task)
  const openProgress = useOpenProgress(spaceId, collab, task)
  const pending = useMemo(() => (detail.pendingEscalations ?? []).filter(item => item.epochId === task.epochId && item.entry), [detail.pendingEscalations, task.epochId])
  const progress = useTaskProgress({ detail, task, boardState, decisions: pending.map(item => item.entry!) })
  const memberIds = useMemo(() => detail.roster.map(member => member.appId), [detail.roster])
  if (!detail.roster.length) return null

  // A question is answered right here, in the asking member's room, at the question.
  const openRoom = (decisionId?: string) => {
    const decision = (decisionId ? pending.find(item => item.entryId === decisionId) : undefined) ?? pending[0]
    if (decision) onOpenMember(decision.appId, { entryId: decision.entryId, seq: Date.now() })
  }
  const working = new Set(detail.roster.filter(member => member.busy?.some(row => row.epochId === task.epochId)).map(member => member.appId))
  return <div className="min-w-0 pt-1">
    <TaskMemberSelector temporary roster={detail.roster} selectedAppId={null} ownedAppIds={memberIds}
      waitingAppIds={new Set(pending.map(item => item.appId))} workingAppIds={working}
      progress={progress && { progress, leadAppId: detail.team.leadAppId ?? null, outputCount: task.artifactCount ?? 0, onAnswer: openRoom }}
      onOverview={() => openProgress({ page: 'overview' })} onActivity={activityId => openProgress(activityId ? { activityId } : undefined)}
      onSelect={member => onOpenMember(member.appId)} onProfile={appId => openProgress({ profileAppId: appId })} />
  </div>
}

function CollabMemberRoom({ spaceId, collab, teamDetail, task, appId, focus, onSelect, onReturn }: CollabWork & { appId: string; focus?: CollabMemberFocus; onSelect: (appId: string) => void; onReturn: () => void }) {
  const { detail, boardState } = useCollabDetail(teamDetail, task)
  const openProgress = useOpenProgress(spaceId, collab, task)
  const gone = !!boardState.board && !detail.roster.some(member => member.appId === appId)
  useEffect(() => { if (gone) onReturn() }, [gone, onReturn])
  if (!boardState.board) return <MemberFallback onReturn={onReturn} retry={boardState.failed ? boardState.retry : undefined} />
  return <Suspense fallback={<MemberFallback onReturn={onReturn} />}><TaskRoom homepageConversation returnToMain={onReturn} detail={detail} task={task} selectedAppId={appId} boardState={boardState} tasks={[]}
    decisionTarget={focus?.entryId} decisionSeq={focus?.seq}
    onSelectMember={member => onSelect(member.appId)} onCreated={() => {}} onTask={() => {}}
    onOverview={() => openProgress({ page: 'overview' })} onActivity={activityId => openProgress(activityId ? { activityId } : undefined)} onExecution={memberAppId => openProgress({ memberAppId })}
    onProfile={profileAppId => openProgress({ profileAppId })} /></Suspense>
}
