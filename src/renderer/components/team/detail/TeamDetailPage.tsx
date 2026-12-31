import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, BarChart3, ChevronRight, Loader2, MessageSquare, MoreHorizontal, Pause, Play, Settings, UserPlus } from 'lucide-react'
import type { TeamConversation, TeamDetail } from '../../../../shared/apps/team-types'
import type { TeamTaskViewMemory } from '../../../services/canvas-lifecycle'
import { useTranslation } from '../../../i18n'
import { useAppsStore } from '../../../stores/apps.store'
import { useAppsPageStore } from '../../../stores/apps-page.store'
import { usePeopleViewStore, type TeamPanel } from '../../../stores/people-view.store'
import { useTeamStore, useTeamView } from '../../../stores/team.store'
import { openUsageDashboard } from '../../../stores/usage.store'
import { useElementWidth } from '../../../hooks/useElementWidth'
import { returnToConversation } from '../../../utils/people-navigation'
import { localTeamSpace, openTeamConversation } from '../../../utils/team-conversation-navigation'
import { AutomationAvatar } from '../../apps/AutomationAvatar'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/Popover'
import { Tooltip } from '../../ui/Tooltip'
import { SettingsTab } from '../SettingsTab'
import type { OpenOutput } from '../TeamArtifacts'
import { TeamAvatar } from '../../apps/TeamAvatar'
import { TeamInviteDialog } from '../TeamInviteDialog'
import { ownedTaskMembers } from '../workbench/members'
import { DockedPanel } from './DockedPanel'
import { MemberFace } from './member-ui'
import { MemberPanel } from './MemberPanel'
import { MembersPage } from './MembersPage'
import { OutputsPanel } from './OutputsPanel'
import { doneThisMonth, liveTaskCount, memberState, type TaskStateKey } from './status'
import { StateIcon } from './task-ui'
import { TaskPanel, type TaskPanelReveal } from './TaskPanel'
import { TeamChecksButton } from './TeamChecks'
import { NO_TASK_FILTERS, TaskList, type TaskFilters } from './TaskList'

/** A page that takes the task list's place, with its own way back. */
type SubPage = 'settings' | 'members'

const DOCK_WIDTH = 1040
const COMPACT_WIDTH = 560
const WIDE_CONTENT = 860
/** Header, task list and the members page share this cap (1120px of content inside sm:px-10) so the actions line up with the list's right edge; the split view stays uncapped. */
const PAGE_MAX = 'max-w-[1200px]'
const STACK_FACES = 5
// Same button family as the digital human header (AutomationHeader): blue primary, outlined secondary, square-cornered icon buttons.
const ICON_ACTION = 'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'
const SECONDARY_ACTION = 'inline-flex h-9 min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-border-soft px-2.5 text-xs text-foreground transition-colors hover:bg-secondary sm:px-3 disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'
const PRIMARY_ACTION = 'inline-flex h-9 min-w-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-primary bg-primary text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2'

/** `openFile` opens outputs there (the canvas) instead of in the system application. */
export function TeamDetailPage({ detail, onBack, openFile }: { detail: TeamDetail; onBack?: () => void; openFile?: OpenOutput }) {
  const { t } = useTranslation()
  // While this page is up, a "who is working" pulse re-reads the team-wide roster it lists.
  const rosterTeamId = detail.team.id
  useEffect(() => useTeamStore.getState().holdTeamRoster(rosterTeamId), [rosterTeamId])
  const conversations = useTeamView(view => view.conversations)
  const loading = useTeamView(view => view.isLoadingConversations)
  const error = useTeamView(view => view.conversationsError)
  const navigationTarget = usePeopleViewStore(state => state.teamTarget)
  const returnConversation = usePeopleViewStore(state => state.returnConversation)
  const apps = useAppsStore(state => state.apps)
  const [rootRef, width] = useElementWidth<HTMLDivElement>()
  const [page, setPage] = useState<SubPage | null>(null)
  const [panel, setPanel] = useState<TeamPanel | null>(null)
  const [filters, setFilters] = useState<TaskFilters>(NO_TASK_FILTERS)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [condensed, setCondensed] = useState(false)
  const [reveal, setReveal] = useState<TaskPanelReveal | undefined>()
  const [pausing, setPausing] = useState(false)
  const [starting, setStarting] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const revealSeq = useRef(0)
  const memories = useRef(new Map<string, TeamTaskViewMemory>())
  const mainRef = useRef<HTMLElement | null>(null)
  const titleRef = useRef<HTMLHeadingElement | null>(null)
  const closeRef = useRef<() => void>(() => undefined)
  const [measureMain, mainWidth] = useElementWidth<HTMLElement>()
  const attachMain = useCallback((node: HTMLElement | null) => { mainRef.current = node; measureMain(node) }, [measureMain])
  // The folded header overhangs its 48px sticky slot; the list's search bar pins just under it. Its height goes
  // straight to a CSS variable on the scroller, observed rather than read, so neither a render nor a forced layout.
  const teamBarObserver = useRef<ResizeObserver | null>(null)
  const measureTeamBar = useCallback((node: HTMLDivElement | null) => {
    teamBarObserver.current?.disconnect()
    teamBarObserver.current = null
    if (!node) return
    const observer = new ResizeObserver(([entry]) => {
      const height = entry.borderBoxSize?.[0]?.blockSize ?? node.offsetHeight
      node.closest('main')?.style.setProperty('--team-bar-h', `${Math.ceil(height)}px`)
    })
    observer.observe(node)
    teamBarObserver.current = observer
  }, [])

  const team = detail.team
  const taskSpaceId = localTeamSpace(detail) ?? team.owningSpaceId
  const tasks = useMemo(() => conversations
    .filter(task => task.kind !== 'member')
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.epochId.localeCompare(b.epochId)), [conversations])
  const ownedIds = useMemo(() => ownedTaskMembers(detail, apps).map(member => member.appId), [detail, apps])
  const roster = useMemo(() => [...detail.roster].sort((a, b) => Number(b.isLead) - Number(a.isLead)), [detail.roster])
  const mark = useMemo(() => ({ teamId: team.id, members: detail.roster.length }), [team.id, detail.roster.length])
  const docked = width >= DOCK_WIDTH
  const compact = width > 0 && width < COMPACT_WIDTH
  const wide = mainWidth >= WIDE_CONTENT
  // A joined team is run from its owner's machine: invite and run stay visible but locked, so the page reads the same on both sides.
  const joined = !!team.hostNodeId
  const hostOwner = joined ? detail.members.find(member => member.ownerNodeId === team.hostNodeId && member.ownerDisplayName?.trim())?.ownerDisplayName?.trim() : undefined

  const panelTask = panel?.kind === 'task' ? tasks.find(task => task.epochId === panel.epochId) : undefined
  const panelMember = panel?.kind === 'member' ? detail.roster.find(member => member.appId === panel.appId) : undefined
  const outputsOpen = panel?.kind === 'outputs'
  const panelOpen = !!panelTask || !!panelMember || outputsOpen

  const showPage = (next: SubPage | null) => {
    setPage(next)
    setPanel(null)
    setCondensed(false)
    mainRef.current?.scrollTo({ top: 0 })
  }
  const openTask = (epochId: string, next?: Omit<TaskPanelReveal, 'seq'>) => {
    // Opening a task starts at its overview with the exchanges folded; an open record only survives a re-dock.
    const memory = memoryFor(epochId)
    delete memory.memberAppId
    delete memory.allMembers
    if (memory.open?.exchanges) memory.open = { ...memory.open, exchanges: false }
    // A task opened from the members page opens beside it; settings give way to the list.
    if (page === 'settings') showPage(null)
    setPanel({ kind: 'task', epochId })
    setReveal(next ? { ...next, seq: ++revealSeq.current } : undefined)
  }
  const openMembers = () => showPage('members')
  const openMember = (appId: string) => setPanel({ kind: 'member', appId })
  const openOutputs = () => setPanel({ kind: 'outputs' })
  const closePanel = () => setPanel(null)
  closeRef.current = closePanel
  const onScroll = (top: number) => {
    const title = titleRef.current
    setCondensed(!!title && top + 48 >= title.offsetTop + title.offsetHeight)
  }
  const memoryFor = (epochId: string) => {
    let memory = memories.current.get(epochId)
    if (!memory) memories.current.set(epochId, memory = {})
    return memory
  }

  useEffect(() => {
    if (!navigationTarget || navigationTarget.teamId !== team.id || loading) return
    if (navigationTarget.restore) {
      setFilters(navigationTarget.restore.filters)
      setPanel(navigationTarget.restore.panel)
    } else if (navigationTarget.epochId) {
      const { entryId, decision } = navigationTarget
      openTask(navigationTarget.epochId, entryId ? (decision ? { decisionId: entryId } : { activityId: entryId }) : undefined)
    } else if (navigationTarget.appId && detail.roster.some(member => member.appId === navigationTarget.appId)) {
      openMembers()
      openMember(navigationTarget.appId)
    }
    usePeopleViewStore.setState({ teamTarget: null })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigationTarget, team.id, loading, detail.roster])

  const startTask = () => {
    if (taskSpaceId) openTeamConversation(taskSpaceId, { teamId: team.id, epochId: null, teamName: team.name })
  }
  const openProfile = (appId: string) => {
    usePeopleViewStore.setState({ returnTeam: { teamId: team.id, appId }, returnPerson: null })
    useAppsPageStore.getState().openActivityThread(appId)
    useAppsPageStore.getState().setCurrentTab('my-digital-humans')
  }
  const openUsage = () => openUsageDashboard({ teamIds: [team.id] }, team.name, {
    teamId: team.id, restore: { panel, filters },
  })
  const showRun = joined || !!team.goal.trim()
  // Only a run toward the team goal is paused here (`currentEpochId` names runs, not conversations).
  const stoppable = !joined && !!team.currentEpochId
  // A disabled button gets no hover, so the reason lives on a wrapper tooltip instead of `title`.
  const ownerOnly = (button: ReactNode, hint: string) => joined ? <Tooltip label={hint} side="bottom">{button}</Tooltip> : button
  const run = async () => {
    if (starting) return
    setStarting(true)
    try {
      const started = await useTeamStore.getState().runTeam(team.id)
      if (started) openTask(started.epochId)
    } finally { setStarting(false) }
  }
  const pause = async () => {
    if (pausing) return
    setPausing(true)
    try { await useTeamStore.getState().pauseTeam(team.id) } finally { setPausing(false) }
  }

  // Leads the row like "Chat" on a digital human's header: same icon, same place.
  const startButton = <button onClick={startTask} disabled={!taskSpaceId} className={`${PRIMARY_ACTION} ${compact ? 'px-2' : 'px-3.5'}`}>
    <MessageSquare size={14} aria-hidden="true" className="shrink-0" /><span className="truncate">{t('Start task')}</span>
  </button>
  const actions = <div className={`flex items-center whitespace-nowrap ${compact ? 'min-w-0 gap-1' : 'shrink-0 gap-2'}`}>
    {startButton}
    {ownerOnly(<button onClick={() => setInviteOpen(true)} disabled={joined} aria-label={compact ? t('Invite') : undefined} title={joined ? undefined : t('Invite members')} className={SECONDARY_ACTION}>
      <UserPlus size={14} aria-hidden="true" />{!compact && t('Invite')}
    </button>, hostOwner ? t('Only {{owner}}, the team owner, can invite members', { owner: hostOwner }) : t('Only the team owner can invite members'))}
    {stoppable
      ? <button onClick={() => void pause()} disabled={pausing} aria-label={compact ? t('Pause run') : undefined} title={t('Pauses the run toward the team goal. Tasks started in conversations keep going; to stop one, open it and choose End task.')} className={SECONDARY_ACTION}>
        {pausing ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}{!compact && t('Pause run')}
      </button>
      : showRun && ownerOnly(<button onClick={() => void run()} disabled={joined || starting} aria-label={compact ? t('Run') : undefined} title={joined ? undefined : t('Run toward the team goal now')} className={SECONDARY_ACTION}>
        {starting ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}{!compact && t('Run')}
      </button>, hostOwner ? t('Only {{owner}}, the team owner, can run the team', { owner: hostOwner }) : t('Only the team owner can run the team'))}
    <button onClick={openUsage} title={t('Usage')} aria-label={t('Usage')} className={compact ? ICON_ACTION : SECONDARY_ACTION}>
      <BarChart3 size={14} aria-hidden="true" />{!compact && t('Usage')}
    </button>
    <button onClick={() => showPage('settings')} aria-label={t('Team settings')} title={t('Team settings')} className={ICON_ACTION}><Settings size={16} aria-hidden="true" /></button>
  </div>
  const menuItem = (onClick: () => void, icon: ReactNode, label: ReactNode, disabled = false) => <button onClick={() => { setMoreOpen(false); onClick() }} disabled={disabled}
    className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[13px] hover:bg-surface-hover disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
    <span className="flex w-4 shrink-0 justify-center text-subtle-foreground">{icon}</span><span className="min-w-0 flex-1 truncate">{label}</span>
  </button>
  // Beside an open panel, the panel's own action leads; the team's wait behind one menu.
  const panelActions = <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
    <Popover open={moreOpen} onOpenChange={setMoreOpen}>
      <PopoverTrigger title={t('More')} className={`${ICON_ACTION} cursor-pointer`}><MoreHorizontal size={16} aria-hidden="true" /></PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="w-44 p-1">
        {menuItem(startTask, <MessageSquare size={14} />, t('Start task'), !taskSpaceId)}
        {menuItem(() => setInviteOpen(true), <UserPlus size={14} />, t('Invite'), joined)}
        {stoppable
          ? menuItem(() => void pause(), pausing ? <Loader2 size={14} className="animate-spin" /> : <Pause size={13} />, t('Pause run'), pausing)
          : showRun && menuItem(() => void run(), starting ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />, t('Run'), joined || starting)}
        {menuItem(openUsage, <BarChart3 size={14} />, t('Usage'))}
        {menuItem(() => showPage('settings'), <Settings size={14} />, t('Team settings'))}
        {joined && <p className="px-2.5 pb-1.5 pt-1 text-xs leading-5 text-subtle-foreground">{hostOwner ? t('Only {{owner}}, the team owner, can invite members or run the team', { owner: hostOwner }) : t('Only the team owner can invite members or run the team')}</p>}
      </PopoverContent>
    </Popover>
  </div>
  const renderPanel = (isDocked: boolean) => panelTask
    ? <TaskPanel key={panelTask.epochId} detail={detail} task={panelTask} taskSpaceId={taskSpaceId} docked={isDocked} memory={memoryFor(panelTask.epochId)} reveal={reveal}
      onRevealHandled={seq => setReveal(current => current?.seq === seq ? undefined : current)} onClose={closePanel} openFile={openFile} />
    : panelMember
      ? <MemberPanel key={panelMember.appId} detail={detail} member={panelMember} tasks={tasks} taskSpaceId={taskSpaceId} docked={isDocked} owned={ownedIds.includes(panelMember.appId)}
        onOpenTask={epochId => openTask(epochId)} onOpenProfile={() => openProfile(panelMember.appId)} onClose={closePanel} />
      : outputsOpen
        ? <OutputsPanel detail={detail} tasks={tasks} docked={isDocked} onOpenTask={id => openTask(id)} onClose={closePanel} openFile={openFile} />
        : null
  const panelLabel = panelMember ? t('Member details') : outputsOpen ? t('Outputs') : t('Task details')
  const backButton = 'shrink-0 rounded-full p-1.5 text-subtle-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'

  // Side by side, the team collapses to one bar over both columns so the list and the panel each scroll on their own.
  const split = panelOpen && docked && !page
  // Opening a task reads as a step into the team, so the arrow first steps back out to the full list;
  // from there it goes back to where the page was opened from: the homepage conversation, or the team list.
  const origin = !onBack && returnConversation?.teamId === team.id ? returnConversation : null
  const backLabel = split ? t('Back to task list') : origin ? t('Back to conversation') : t('Back to teams')
  const goBack = () => split ? closePanel() : onBack ? onBack() : origin ? returnToConversation(origin) : useTeamStore.getState().selectTeam(null)
  const back = <button onClick={goBack} aria-label={backLabel} title={split ? `${backLabel} · Esc` : backLabel} className={backButton}><ArrowLeft size={18} /></button>
  const pulse = (!loading || tasks.length > 0) && <TeamPulse detail={detail} tasks={tasks} outputsOpen={outputsOpen} onOpenOutputs={outputsOpen ? closePanel : openOutputs} onOpenTask={id => openTask(id)} className="min-w-0 overflow-hidden whitespace-nowrap" />
  useEffect(() => {
    if (mainRef.current) onScroll(mainRef.current.scrollTop)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [split])
  // Esc folds the panel away like its Collapse button, unless a menu or dialog over the page, or a field being
  // typed in, wants the key. Captured, so the canvas holding this page does not collapse on the same press.
  useEffect(() => {
    if (!panelOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      if (!mainRef.current?.getClientRects().length) return
      if ((event.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"]')) return
      const overlays = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')
      if (Array.from(overlays).some(node => node.getClientRects().length > 0)) return
      event.preventDefault()
      closeRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [panelOpen])

  // The collapsed header, the same whether scrolled past the title or sitting over the list and a panel.
  const teamBar = (className: string, tools: ReactNode, ref?: (node: HTMLDivElement | null) => void) => <div ref={ref} className={`flex items-center gap-2.5 border-b border-border-soft bg-background px-3 py-2.5 sm:px-4 ${compact ? 'flex-wrap gap-y-1' : ''} ${className}`}>
    {back}
    <button onClick={openMembers} aria-label={t('View team members')} title={t('View team members')} className="shrink-0 rounded-full p-0.5 transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
      <TeamAvatar mark={mark} size={36} />
    </button>
    <div className="min-w-0 flex-1 text-left">
      {/* Where the team stands follows its name, read as one line; at the far end it sat apart from
          the name, out of line with the bar's actions and crowding the menu beside it. */}
      <div className="flex min-w-0 items-center gap-2">
        <p className="max-w-[60%] shrink-0 truncate text-[15px] font-semibold leading-6">{team.name}</p>
        {pulse}
      </div>
      {team.goal.trim() && <TeamGoal goal={team.goal} />}
    </div>
    {compact ? <div className="flex w-full min-w-0 justify-end">{tools}</div> : tools}
  </div>

  return <div ref={rootRef} className="relative flex h-full min-h-0 flex-col bg-background">
    {split && teamBar('shrink-0', panelActions)}
    <div className="relative flex min-h-0 flex-1">
      <main ref={attachMain} onScroll={event => onScroll(event.currentTarget.scrollTop)} className="relative min-w-0 flex-1 overflow-y-auto">
        {page
          ? <>
            <div className={`sticky top-0 z-20 flex h-12 items-center gap-2 bg-background px-3 sm:px-4 ${condensed ? 'shadow-[0_1px_0_hsl(var(--border)/0.5)]' : ''}`}>
              <button onClick={() => showPage(null)} className="inline-flex h-8 min-w-0 items-center gap-1.5 rounded-md px-2 text-[13px] text-subtle-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                <ArrowLeft size={16} className="shrink-0" aria-hidden="true" /><span className="truncate">{team.name}</span>
              </button>
            </div>
            <div className={`mx-auto w-full ${PAGE_MAX} px-6 pb-16 pt-2 sm:px-10`}>
              {page === 'settings'
                ? <>
                  <h1 ref={titleRef} className="mb-5 text-[22px] font-semibold leading-8 tracking-tight">{t('Team settings')}</h1>
                  <SettingsTab detail={detail} openMemberId={null} onOpenMemberChange={appId => { if (appId) openMember(appId) }} layout="page" />
                </>
                : <>
                  <h1 ref={titleRef} className="mb-4 flex items-baseline gap-2 text-[22px] font-semibold leading-8 tracking-tight">
                    {t('Members')}<span className="text-[15px] font-normal tabular-nums text-faint-foreground">{detail.roster.length}</span>
                  </h1>
                  <MembersPage detail={detail} tasks={tasks} selectedId={panelMember?.appId ?? null} onOpenMember={openMember} />
                </>}
            </div>
          </>
          : <>
            {!split && <>
              <div className="sticky top-0 z-20 h-12">
                <div className={`flex h-12 items-center justify-between gap-2 bg-background px-3 transition-[visibility] duration-200 sm:px-4 ${condensed ? 'invisible' : ''}`}>
                  {back}
                  {!wide && actions}
                </div>
                {teamBar(`absolute inset-x-0 top-0 transition-[opacity,transform,visibility] duration-200 ${condensed ? 'visible translate-y-0 opacity-100' : 'invisible -translate-y-1 opacity-0'}`, actions, measureTeamBar)}
              </div>

              <section className={`mx-auto flex w-full ${PAGE_MAX} flex-col items-center px-6 pb-1 pt-3 text-center sm:px-10`}>
                <MemberStrip detail={detail} roster={roster} onClick={openMembers} />
                <div className={`mt-3 items-center gap-3 ${wide ? 'grid w-full grid-cols-[1fr_auto_1fr]' : 'flex max-w-full justify-center'}`}>
                  {wide && <span aria-hidden="true" />}
                  <div className="flex min-w-0 items-center justify-center gap-2">
                    <h1 ref={titleRef} className="min-w-0 truncate text-[22px] font-semibold leading-8 tracking-tight sm:text-[24px]">{team.name}</h1>
                  </div>
                  {wide && <div className={`justify-self-end ${condensed ? 'invisible' : ''}`}>{actions}</div>}
                </div>
                {pulse && <div className="mt-1 max-w-full">{pulse}</div>}
                {team.goal.trim() && <p title={team.goal} className="mt-1.5 line-clamp-2 max-w-full whitespace-pre-wrap break-words text-sm leading-6 text-subtle-foreground">{team.goal}</p>}
              </section>
            </>}

            <div className={split ? 'px-5 pb-16 pt-4 sm:px-6' : `mx-auto w-full ${PAGE_MAX} px-6 pb-16 pt-8 sm:px-10`}>
              {/* The open row clicked again folds its panel away. */}
              <TaskList wide={wide} compact={split} detail={detail} tasks={tasks} filters={filters} onFilters={setFilters} selectedId={panelTask?.epochId ?? null} loading={loading} error={error}
                onOpenTask={id => panelTask?.epochId === id ? closePanel() : openTask(id)} onStartTask={taskSpaceId ? startTask : undefined} />
            </div>
          </>}
      </main>

      {panelOpen && docked && <DockedPanel label={panelLabel} containerWidth={width}>
        {renderPanel(true)}
      </DockedPanel>}
    </div>
    {panelOpen && !docked && <section aria-label={panelLabel} className="absolute inset-0 z-30 bg-background">
      {renderPanel(false)}
    </section>}
    {inviteOpen && <TeamInviteDialog teamId={team.id} onClose={() => setInviteOpen(false)} />}
  </div>
}

/**
 * The goal in the collapsed header: one quiet line under the name, labelled, cut to fit.
 * This bar is the folded header (beside a task panel, or scrolled past the title), so the goal
 * stays folded with it and never opens in place; the whole text is on hover and on the team's home.
 */
function TeamGoal({ goal }: { goal: string }) {
  const { t } = useTranslation()
  return <p title={goal} className="mt-px flex min-w-0 gap-2 text-[12px] leading-5 text-faint-foreground">
    <span className="shrink-0 text-subtle-foreground">{t('Goal')}</span>
    <span className="min-w-0 flex-1 truncate">{goal}</span>
  </p>
}

/** Where the team stands in one line: its most pressing state (a failure, a decision for the user, live tasks), then what it finished this month. */
function TeamPulse({ detail, tasks, outputsOpen, onOpenOutputs, onOpenTask, className }: {
  detail: TeamDetail; tasks: readonly TeamConversation[]; outputsOpen: boolean; onOpenOutputs: () => void; onOpenTask: (epochId: string) => void; className?: string
}) {
  const { t } = useTranslation()
  const status = detail.team.status
  const live = liveTaskCount(detail, tasks)
  const [key, tone, text]: [TaskStateKey, string, string] = status === 'error' ? ['error', 'text-destructive', t('Needs attention')]
    : status === 'waiting_user' && detail.pendingEscalations?.length ? ['waiting_user', 'text-halo-warning', t('Waiting for you')]
      : live ? ['running', 'text-primary', t('{{count}} tasks running', { count: live })]
        : ['idle', 'text-subtle-foreground', t('Idle')]
  const done = doneThisMonth(detail, tasks)
  const outputs = done.reduce((sum, task) => sum + (task.artifactCount ?? 0), 0)
  return <p className={`flex items-center gap-1.5 text-[13px] text-subtle-foreground ${className ?? ''}`}>
    <StateIcon state={key} />
    <span className={tone}>{text}</span>
    {!!detail.checks?.length && <><span aria-hidden="true">·</span><TeamChecksButton detail={detail} onOpenTask={onOpenTask} /></>}
    {done.length > 0 && <span>· {t('{{count}} completed this month', { count: done.length })}</span>}
    {outputs > 0 && <>
      <span aria-hidden="true">·</span>
      <button onClick={onOpenOutputs} aria-expanded={outputsOpen} title={t('View the team outputs')}
        className={`-mx-1.5 inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${outputsOpen ? 'bg-secondary text-foreground' : ''}`}>
        {t('{{count}} outputs', { count: outputs })}<ChevronRight size={13} aria-hidden="true" className="text-faint-foreground" />
      </button>
    </>}
  </p>
}

/** Who is on the team at a glance, and how many of them are busy; a member on several tasks counts once. Opens the members page. */
function MemberStrip({ detail, roster, onClick }: { detail: TeamDetail; roster: TeamDetail['roster']; onClick: () => void }) {
  const { t } = useTranslation()
  if (!roster.length) return null
  const veiled = roster.length > STACK_FACES
  const shown = roster.slice(0, STACK_FACES)
  const rest = roster.length - STACK_FACES + 1
  const working = roster.filter(member => memberState(detail, member) === 'working').length
  return <button onClick={onClick} aria-label={t('View team members')} className="inline-flex items-center gap-2.5 rounded-full py-1 pl-1 pr-3 transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
    <span className="flex -space-x-2">
      {shown.map((member, index) => <span key={member.appId} className="relative rounded-full ring-2 ring-background">
        {veiled && index === shown.length - 1
          ? <span className="relative flex overflow-hidden rounded-full">
            <AutomationAvatar name={member.memberName} size={28} />
            <span className="absolute inset-0 flex items-center justify-center bg-foreground/40 text-[10px] font-semibold tabular-nums text-background">+{rest > 99 ? 99 : rest}</span>
          </span>
          : <MemberFace name={member.memberName} state={memberState(detail, member)} size={28} />}
      </span>)}
    </span>
    <span className="text-[13px] text-subtle-foreground">
      {t('{{count}} members', { count: roster.length })}
      {working > 0 && <> · <span className="text-primary">{t('{{count}} working', { count: working })}</span></>}
    </span>
  </button>
}
