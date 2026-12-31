import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Info, Settings, Users, PanelLeft, UserPlus, Play, Pause, BookmarkPlus, Loader2, BarChart3 } from 'lucide-react'
import { type RosterMember, type TeamDetail } from '../../../shared/apps/team-types'
import { useTeamStore, useTeamView, useSelectTeamTask } from '../../stores/team.store'
import { openUsageDashboard } from '../../stores/usage.store'
import { useAppsPageStore } from '../../stores/apps-page.store'
import { usePeopleViewStore } from '../../stores/people-view.store'
import { useAppsStore } from '../../stores/apps.store'
import { useDefaultChatTarget, useTeamViewPrefsStore } from '../../stores/team-view-prefs.store'
import { useTranslation } from '../../i18n'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/Popover'
import { SettingsTab } from './SettingsTab'
import { TeamInviteDialog } from './TeamInviteDialog'
import { TaskSidebar } from './workbench/TaskSidebar'
import { TaskRoom } from './workbench/TaskRoom'
import { MemberRail } from './workbench/MemberRail'
import { TeamActivityDrawer } from './workbench/TeamActivityDrawer'
import { WorkbenchDrawer } from './workbench/WorkbenchDrawer'
import { useTaskBoard } from './workbench/useTaskBoard'
import { taskGroup, visibleTasks } from './workbench/model'
import { detailForTask, ownedTaskMembers } from './workbench/members'
import { LegacyTeamNotice } from './workbench/LegacyTeamNotice'
import { canvasLifecycle, type TeamTaskViewMemory } from '../../services/canvas-lifecycle'
import { navigateToConversation } from '../../utils/conversation-navigation'
import { openPersonTeam } from '../../utils/people-navigation'
import type { OpenOutput } from './TeamArtifacts'

const TeamCreateDialog = lazy(() => import('./TeamCreateDialog').then(module => ({ default: module.TeamCreateDialog })))
// The team page is a screen of its own; it loads when a team is first opened, not with the canvas.
const TeamDetailPage = lazy(() => import('./detail/TeamDetailPage').then(module => ({ default: module.TeamDetailPage })))
// A temporary team's progress page carries the task panel; it loads when one is opened.
const TeamTaskProgress = lazy(() => import('./TeamTaskProgress').then(module => ({ default: module.TeamTaskProgress })))

/**
 * A team opened on its own. A temporary collaboration is one task led from a
 * conversation, so it shows as that task's team progress (its members are talked
 * to in that conversation); every other team is its team page. Only a team left
 * over from the old space coordinator, waiting to be repaired, keeps the old
 * workbench, which carries its repair notice.
 *
 * `openFile` opens outputs there (the canvas) instead of in the system application.
 */
export function TeamView({ detail: teamDetail, onBack, spaceEntry = false, openFile }: { detail: TeamDetail; onBack?: () => void; spaceEntry?: boolean; openFile?: OpenOutput }) {
  if (teamDetail.legacyCoordinator) return <LegacyTeamView detail={teamDetail} onBack={onBack} spaceEntry={spaceEntry} />
  if (teamDetail.team.ephemeral) return <CollabTeamView detail={teamDetail} spaceEntry={spaceEntry} onBack={onBack ?? (() => useTeamStore.getState().selectTeam(null))} openFile={openFile} />
  return <Suspense fallback={<TeamPageLoading />}>
    <TeamDetailPage detail={teamDetail} onBack={onBack} openFile={openFile} />
  </Suspense>
}

const NO_REVEAL = () => {}

/** A temporary collaboration: the team progress of its one task, keep-as-team included. */
function CollabTeamView({ detail, spaceEntry, onBack, openFile }: { detail: TeamDetail; spaceEntry: boolean; onBack: () => void; openFile?: OpenOutput }) {
  const { t } = useTranslation()
  const conversations = useTeamView(view => view.conversations)
  const loading = useTeamView(view => view.isLoadingConversations)
  const memory = useRef<TeamTaskViewMemory>({}).current
  const task = conversations.find(item => item.kind === 'collab') ?? null
  return <div className="flex h-full min-h-0 flex-col">
    {!spaceEntry && <div className="flex shrink-0 items-center px-3 py-2">
      <button onClick={onBack} aria-label={t('Back to teams')} className="rounded-lg p-2 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"><ArrowLeft size={18} /></button>
    </div>}
    <div className="min-h-0 flex-1">
      {task ? <Suspense fallback={<TeamPageLoading />}><TeamTaskProgress inTeamDetails={!spaceEntry} spaceId={detail.team.owningSpaceId} epochId={task.epochId} teamDetail={detail} memory={memory} onRevealHandled={NO_REVEAL} openFile={openFile} /></Suspense>
        : loading ? <TeamPageLoading />
          : <p role="status" className="p-6 text-sm text-muted-foreground">{t('This collaboration’s conversation is unavailable.')}</p>}
    </div>
  </div>
}

function TeamPageLoading() {
  const { t } = useTranslation()
  return <div className="flex h-full items-center justify-center"><Loader2 className="animate-spin text-muted-foreground" aria-label={t('Loading team')} /></div>
}

function LegacyTeamView({ detail: teamDetail, onBack, spaceEntry = false }: { detail: TeamDetail; onBack?: () => void; spaceEntry?: boolean }) {
  const { t } = useTranslation()
  const navigationTarget = usePeopleViewStore(state => state.teamTarget)
  const [width, setWidth] = useState(() => window.innerWidth)
  const [taskQuery, setTaskQuery] = useState('')
  const [taskStatus, setTaskStatus] = useState('all')
  useEffect(() => {
    const resize = () => setWidth(window.innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const conversations = useTeamView(v => v.conversations)
  const tasksError = useTeamView(v => v.conversationsError)
  const loadingTasks = useTeamView(v => v.isLoadingConversations)
  const loadingDetail = useTeamView(v => v.isLoadingDetail)
  const selectedId = useTeamView(v => v.selectedConversationId)
  const select = useSelectTeamTask()
  const tasks = useMemo(() => visibleTasks(conversations), [conversations])
  // A space collaboration is coordinated from its space conversation, so there
  // the whole workbench is the single room that conversation coordinates: no
  // other task to pick, create or link to, and no persistent-team chrome
  // (settings, invite, run/pause). Keeping it as a team changes none of that
  // from the space; its full workbench lives on the Teams page.
  const isEphemeral = teamDetail.team.ephemeral === true
  const roomOnly = isEphemeral || (spaceEntry && !!teamDetail.team.coordinatorConversationId)
  const collabRoom = conversations.find(item => item.kind === 'collab') ?? null
  const task = roomOnly ? collabRoom : conversations.find(item => item.epochId === selectedId) ?? null
  const baseDetail = useMemo(() => detailForTask(teamDetail, task), [teamDetail, task])
  const taskBoard = useTaskBoard(baseDetail, task?.epochId ?? null)
  const detail = useMemo(() => detailForTask(teamDetail, task, taskBoard.board), [teamDetail, task, taskBoard.board])
  const [executionTarget, setExecutionTarget] = useState<string | undefined>()
  const [activityTarget, setActivityTarget] = useState<string | undefined>()
  const [decisionTarget, setDecisionTarget] = useState<string | undefined>()
  const [roomKey, setRoomKey] = useState(0)
  const [drawer, setDrawer] = useState<'activity' | 'members' | 'tasks' | 'settings' | null>(null)
  const [settingsMember, setSettingsMember] = useState<string | null>(null)
  const [invite, setInvite] = useState(false)
  const [runningAction, setRunningAction] = useState(false)
  const [saving, setSaving] = useState(false)
  const [creatingTeam, setCreatingTeam] = useState(false)
  const saveTeam = async () => {
    if (saving) return
    setSaving(true)
    try {
      await useTeamStore.getState().saveCollab(detail.team.id)
    } finally {
      setSaving(false)
    }
  }
  const setGroup = useTeamViewPrefsStore(s => s.setTaskGroup)
  const apps = useAppsStore(state => state.apps)
  const ownedMemberIds = useMemo(() => ownedTaskMembers(detail, apps).map(member => member.appId), [detail, apps])
  const defaultOwnedMemberId = useDefaultChatTarget(detail.team.id, ownedMemberIds)
  const rosterMemberIds = useMemo(() => detail.roster.map(member => member.appId), [detail.roster])
  const leadMemberId = detail.team.leadAppId && rosterMemberIds.includes(detail.team.leadAppId) ? detail.team.leadAppId : null
  const initialMemberId = defaultOwnedMemberId ?? leadMemberId ?? rosterMemberIds[0] ?? null
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(initialMemberId)
  const setDefaultMember = useTeamViewPrefsStore(state => state.setDefaultMember)
  useEffect(() => {
    if (selectedMemberId && rosterMemberIds.includes(selectedMemberId)) return
    if (task && !taskBoard.board && !taskBoard.failed) return
    setSelectedMemberId(initialMemberId)
  }, [initialMemberId, rosterMemberIds, selectedMemberId, task, taskBoard.board, taskBoard.failed])
  const onTask = useCallback((id: string, decisionEntry = false, memberId?: string) => {
    const prefs = useTeamViewPrefsStore.getState()
    if (selectedId && selectedMemberId) prefs.rememberTaskMember(detail.team.id, selectedId, selectedMemberId)
    const item = conversations.find(c => c.epochId === id)
    const targetDetail = detailForTask(teamDetail, item ?? null)
    const targetIds = targetDetail.roster.map(member => member.appId)
    const targetOwned = ownedTaskMembers(targetDetail, apps).map(member => member.appId)
    const rememberedMember = memberId ?? prefs.memberByTask[detail.team.id]?.[id]
    let nextMember: string | null = rememberedMember ?? item?.memberAppId ?? targetOwned[0] ?? targetIds[0] ?? null
    if (item) setGroup(detail.team.id, taskGroup(item), true)
    setDecisionTarget(undefined)
    if (decisionEntry) {
      const pending = (detail.pendingEscalations ?? []).filter(entry => entry.epochId === id)
        .sort((a, b) => (a.entry?.ts ?? 0) - (b.entry?.ts ?? 0))
      const decision = pending.find(entry => entry.appId === selectedMemberId) ?? pending[0]
      if (decision) {
        nextMember = decision.appId
        setDecisionTarget(decision.entryId)
      }
    }
    if (!nextMember || (!targetIds.includes(nextMember) && !rememberedMember && !decisionEntry)) nextMember = targetOwned[0] ?? targetIds[0] ?? null
    setSelectedMemberId(nextMember)
    if (nextMember) prefs.rememberTaskMember(detail.team.id, id, nextMember)
    if (nextMember && targetOwned.includes(nextMember)) setDefaultMember(detail.team.id, nextMember)
    select(id); setRoomKey(key => key + 1); setDrawer(null)
  }, [conversations, detail, teamDetail, apps, select, setGroup, selectedMemberId, setDefaultMember, selectedId])
  useEffect(() => {
    if (!navigationTarget || navigationTarget.teamId !== detail.team.id || loadingTasks) return
    if (navigationTarget.epochId) {
      onTask(navigationTarget.epochId, false, navigationTarget.appId)
      if (navigationTarget.entryId) {
        if (navigationTarget.decision) setDecisionTarget(navigationTarget.entryId)
        else { setActivityTarget(navigationTarget.entryId); setDrawer('activity') }
      }
    } else if (navigationTarget.appId && rosterMemberIds.includes(navigationTarget.appId)) {
      setSelectedMemberId(navigationTarget.appId)
    }
    usePeopleViewStore.setState({ teamTarget: null })
  }, [navigationTarget, detail.team.id, loadingTasks, onTask, rosterMemberIds])
  const onMember = (member: RosterMember) => {
    setSelectedMemberId(member.appId)
    if (selectedId) useTeamViewPrefsStore.getState().rememberTaskMember(detail.team.id, selectedId, member.appId)
    if (ownedMemberIds.includes(member.appId)) setDefaultMember(detail.team.id, member.appId)
    setDrawer(null)
  }
  const newTask = () => { setSelectedMemberId(ownedTaskMembers(detailForTask(teamDetail, null), apps)[0]?.appId ?? null); setRoomKey(key => key + 1); select(null); setDrawer(null) }
  // A collaboration's room cannot be archived or superseded — it is the team's
  // one conversation for as long as the team exists.
  const roomMissing = roomOnly ? !collabRoom : !!selectedId && !task
  const roomMissingLabel = loadingTasks ? t('Loading task…') : roomOnly ? t('This collaboration’s conversation is unavailable.') : t('This task is unavailable. Refresh the task list to try again.')
  // One room means nothing to list, search, filter or add — and its absence is
  // also what removes the way into a second conversation.
  const taskSidebar = roomOnly ? null : <TaskSidebar canCreate={!detail.legacyCoordinator} query={taskQuery} onQuery={setTaskQuery} status={taskStatus} onStatus={setTaskStatus} teamId={detail.team.id} roster={detail.roster} tasks={tasks} selectedId={selectedId} isOwner={!detail.team.hostNodeId} onSelect={id => onTask(id, conversations.some(item => item.epochId === id && item.waitingForMe))} onNew={newTask} />
  const members = <MemberRail detail={detail} selectedAppId={selectedMemberId ?? undefined} writableAppIds={ownedMemberIds} showSummary={width >= 640} onMember={onMember} onDetails={member => {
    if (teamDetail.members.some(entry => entry.appId === member.appId)) { setSettingsMember(member.appId); setDrawer('settings') }
    else { setExecutionTarget(member.appId); setActivityTarget(undefined); setDrawer('activity') }
  }} onTask={(id, memberId, decisionId) => { onTask(id, false, memberId); if (decisionId) setDecisionTarget(decisionId) }} />
  return <div className="flex h-full min-h-0 flex-col">
    <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
      <button onClick={() => onBack ? onBack() : useTeamStore.getState().selectTeam(null)} aria-label={t('Back to teams')} className="rounded-lg p-2 hover:bg-secondary"><ArrowLeft size={18} /></button>
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <h1 className="min-w-0 truncate text-sm font-medium">{detail.team.name}</h1>
        {!isEphemeral && detail.team.goal.trim() && <Popover>
          <PopoverTrigger title={t('View team goal')} className="shrink-0 rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
            <Info size={14} aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent align="start" sideOffset={6} className="max-h-[calc(100vh-1rem)] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto p-4">
            <h2 className="text-sm font-medium">{t('Team goal')}</h2>
            <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-muted-foreground">{detail.team.goal}</p>
          </PopoverContent>
        </Popover>}
      </div>
      {isEphemeral && <span className="hidden shrink-0 rounded-full border border-border px-2 py-0.5 text-[10px] text-muted-foreground sm:inline">{t('Temporary collaboration')}</span>}
      {isEphemeral && !detail.team.savedTeamId && <button disabled={saving} onClick={() => void saveTeam()} className="flex shrink-0 items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-xs text-primary hover:bg-secondary disabled:opacity-50"><BookmarkPlus size={13} aria-hidden="true" />{t('Keep this team')}</button>}
      {isEphemeral && detail.team.savedTeamId && <button onClick={() => openPersonTeam({ teamId: detail.team.savedTeamId! })} className="flex min-h-9 shrink-0 items-center gap-1 rounded-lg border border-border px-2.5 text-xs text-primary hover:bg-secondary"><BookmarkPlus size={13} aria-hidden="true" />{t('Open saved team')}</button>}
      {!isEphemeral && <button type="button" title={t('Usage')} aria-label={t('Usage')} onClick={() => openUsageDashboard({ teamIds: [detail.team.id] }, detail.team.name)} className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg bg-secondary px-2 text-xs hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"><BarChart3 size={14} aria-hidden="true" /><span className="hidden sm:inline">{t('Usage')}</span></button>}
      {taskSidebar && <button onClick={() => setDrawer('tasks')} aria-label={t('Tasks')} className="rounded-lg p-2 hover:bg-secondary lg:hidden"><PanelLeft size={17} /></button>}
      <button onClick={() => setDrawer('members')} aria-label={t('Members')} className="rounded-lg p-2 hover:bg-secondary xl:hidden"><Users size={17} /></button>
      {!roomOnly && <button onClick={() => { setSettingsMember(null); setDrawer('settings') }} aria-label={t('Team settings')} className="rounded-lg p-2 hover:bg-secondary"><Settings size={17} /></button>}
    </header>
    {detail.legacyCoordinator && <LegacyTeamNotice recovery={detail.legacyCoordinator} repairing={!!loadingDetail} onRetry={() => void useTeamStore.getState().loadDetail(detail.team.id)} onCreate={() => setCreatingTeam(true)} onReturn={detail.team.coordinatorConversationId ? () => navigateToConversation(detail.team.owningSpaceId, detail.team.coordinatorConversationId!) : undefined} />}
    {tasksError && <div role="alert" className="px-4 py-2 text-xs text-destructive">{tasksError} <button onClick={() => void useTeamStore.getState().loadConversations(detail.team.id)} className="underline">{t('Retry')}</button></div>}
    <div className="flex min-h-0 flex-1">
      {taskSidebar && width >= 1024 && <div className="w-64 shrink-0 border-r border-border">{taskSidebar}</div>}
      <main className="flex min-w-0 flex-1 flex-col">
        {roomMissing ? <p role="status" className="p-6 text-sm text-muted-foreground">{roomMissingLabel}</p> : detail.legacyCoordinator && !task ? null : <TaskRoom blocked={!!detail.legacyCoordinator} key={roomKey} detail={detail} selectedAppId={selectedMemberId} onSelectMember={onMember} decisionTarget={decisionTarget}
          onExecution={appId => { setExecutionTarget(appId); setActivityTarget(undefined); setDrawer('activity') }} task={task} tasks={tasks} onTask={onTask} onCreated={select} boardState={taskBoard} onActivity={id => { setExecutionTarget(undefined); setDecisionTarget(undefined); setActivityTarget(id); setDrawer('activity') }} />}

      </main>
      {width >= 1280 && <div className="w-48 shrink-0 border-l border-border">{members}</div>}
    </div>
    {drawer === 'activity' && task && <TeamActivityDrawer key={task.epochId} detail={detail} task={task} boardState={taskBoard} executionTarget={executionTarget} activityTarget={activityTarget} onClose={() => setDrawer(null)} onDecision={id => {
      setDrawer(null)
      const decision = detail.pendingEscalations?.find(entry => entry.entryId === id)
      if (decision && ownedMemberIds.includes(decision.appId)) setDefaultMember(detail.team.id, decision.appId)
      setDecisionTarget(id)
    }} />}
    {taskSidebar && drawer === 'tasks' && width < 1024 && <WorkbenchDrawer title={t('Tasks')} onClose={() => setDrawer(null)}>{taskSidebar}</WorkbenchDrawer>}
    {drawer === 'members' && width < 1280 && <WorkbenchDrawer title={t('Members')} onClose={() => setDrawer(null)}>{members}</WorkbenchDrawer>}
    {drawer === 'settings' && <WorkbenchDrawer title={settingsMember ? t('Member details') : t('Team settings')} onClose={() => setDrawer(null)}>
      {!detail.team.hostNodeId && !roomOnly && <div className="flex gap-2 border-b border-border p-3">
        <button onClick={() => { setDrawer(null); setInvite(true) }} className="flex items-center gap-1 rounded-lg border border-border px-3 py-2 text-xs"><UserPlus size={14} />{t('Invite')}</button>
        <button disabled={runningAction || !!detail.legacyCoordinator} onClick={async () => {
          setRunningAction(true)
          try {
            if (!detail.team.goal.trim()) newTask()
            else {
              const run = await useTeamStore.getState().runTeam(detail.team.id)
              if (run) onTask(run.epochId)
            }
          }
          finally { setRunningAction(false) }
        }} className="flex items-center gap-1 rounded-lg border border-border px-3 py-2 text-xs"><Play size={14} />{detail.team.goal.trim() ? t('Run') : t('Start task')}</button>
        {teamDetail.team.currentEpochId && <button disabled={runningAction} onClick={async () => {
          setRunningAction(true)
          try { await useTeamStore.getState().pauseTeam(detail.team.id) }
          finally { setRunningAction(false) }
        }} className="flex items-center gap-1 rounded-lg border border-border px-3 py-2 text-xs"><Pause size={14} />{t('Pause')}</button>}
      </div>}
      {settingsMember && ownedMemberIds.includes(settingsMember) && <button onClick={() => {
        usePeopleViewStore.setState({ returnTeam: { teamId: detail.team.id, epochId: selectedId ?? undefined, appId: selectedMemberId ?? undefined }, returnPerson: null })
        useAppsPageStore.getState().openActivityThread(settingsMember)
        useAppsPageStore.getState().setCurrentTab('my-digital-humans')
      }} className="m-3 min-h-10 rounded-lg border border-border px-3 text-sm text-primary">{t('Open digital human profile')}</button>}
      <SettingsTab detail={detailForTask(teamDetail, null)} openMemberId={settingsMember} onOpenMemberChange={setSettingsMember} />
    </WorkbenchDrawer>}
    {invite && <TeamInviteDialog teamId={detail.team.id} onClose={() => setInvite(false)} />}
    {creatingTeam && <Suspense fallback={null}><TeamCreateDialog onClose={() => setCreatingTeam(false)} onCreated={id => { setCreatingTeam(false); void canvasLifecycle.openTeam(id) }} /></Suspense>}
  </div>
}
