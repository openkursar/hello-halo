/**
 * Apps Page
 *
 * Top-level page for the Apps system, reached from the NavRail — same tier
 * as the Knowledge Base and Store pages, and its header follows their shape
 * (title + global search; see TlonPage/StorePage for the pattern).
 * Layout: Header + tab bar + split pane (app list sidebar | detail area).
 *
 * Session Detail drill-down:
 * When viewing a run's execution trace, a breadcrumb bar replaces the
 * AutomationHeader. Clicking the app name in the breadcrumb returns to
 * the Activity Thread without losing left-sidebar selection.
 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { returnFromPersonUsage, useUsageStore } from '../stores/usage.store'
import { useAppStore } from '../stores/app.store'
import { useSpaceStore } from '../stores/space.store'
import { useAppsStore } from '../stores/apps.store'
import { useAppsPageStore, tabForAppType } from '../stores/apps-page.store'
import { useTeamStore } from '../stores/team.store'
import { useSearchStore } from '../stores/search.store'
import type { AppType } from '../../shared/apps/spec-types'
import type { SkillGroup, LegacySkill } from '../../shared/types/skills'
import { LegacySkillsDialog } from '../components/apps/LegacySkillsDialog'
import { Header } from '../components/layout/Header'
import { SearchIcon } from '../components/search/SearchIcon'
import { visibleDigitalHumans } from '../utils/people-model'
import { PeopleInbox } from '../components/apps/PeopleInbox'
import { PeopleDirectory } from '../components/apps/PeopleDirectory'
import { PeopleSwitcher } from '../components/apps/PeopleSwitcher'
import { CapabilitySwitcher } from '../components/apps/CapabilitySwitcher'
import { SkillDetailSwitcher } from '../components/apps/SkillDetailSwitcher'
import { PersonTeams } from '../components/apps/PersonTeams'
import { SkillCardWall } from '../components/apps/SkillCardWall'
import { McpCardWall } from '../components/apps/McpCardWall'
import { CliToolsWall } from '../components/apps/CliToolsWall'
import { CliToolDetail } from '../components/apps/CliToolDetail'
import { CliToolDetailSwitcher } from '../components/apps/CliToolDetailSwitcher'
import { useCliToolsStore } from '../stores/cli-tools.store'
import { usePeopleViewStore } from '../stores/people-view.store'
import { AutomationHeader } from '../components/apps/AutomationHeader'
import { AppBotSessionsView } from '../components/apps/AppBotSessionsView'
import { AppSessionsView } from '../components/apps/AppSessionsView'
import { LoginNoticeBar } from '../components/apps/LoginNoticeBar'
import { ActivityThread } from '../components/apps/ActivityThread'
import { SessionDetailView } from '../components/apps/SessionDetailView'
import { AppConfigPanel } from '../components/apps/AppConfigPanel'
import { McpStatusCard } from '../components/apps/McpStatusCard'
import { SkillInfoCard } from '../components/apps/SkillInfoCard'
import { EmptyState } from '../components/apps/EmptyState'
import { AppInstallDialog } from '../components/apps/AppInstallDialog'
import { ManualAddDialog } from '../components/apps/ManualAddDialog'
import { SkillInstallDialog } from '../components/apps/SkillInstallDialog'
import { UninstalledDetailView } from '../components/apps/UninstalledDetailView'
import { TeamTabContent } from '../components/team'
import { useTranslation, getCurrentLanguage } from '../i18n'
import { resolveSpecI18n } from '../utils/spec-i18n'
import { api } from '../api'
import { takeEntry, trackHome } from '../services/home-telemetry'
import { ArrowLeft, ChevronLeft, ChevronRight } from 'lucide-react'

const PersonUsagePanel = lazy(() => import('../components/usage/PersonUsagePanel').then(module => ({ default: module.PersonUsagePanel })))

export function AppsPage() {
  const { t } = useTranslation()
  const linkedPerson = useUsageStore(state => state.linkedPerson)
  const returnsToUsage = useAppStore(state => state.returnTo === 'usage')
  const { openSearch } = useSearchStore()
  const haloSpace = useSpaceStore(state => state.haloSpace)
  const spaces = useSpaceStore(state => state.spaces)
  const { apps, loadApps, updateAppOverrides } = useAppsStore()
  const {
    currentTab,
    setCurrentTab,
    selectedAppId,
    detailView,
    initialAppId,
    showInstallDialog,
    selectApp,
    clearSelection,
    openActivityThread,
    setInitialAppId,
    setShowInstallDialog,
    openMarketplaceFilteredBy,
    openMarketplaceCliTools,
  } = useAppsPageStore()


  /** When set, ManualAddDialog opens pre-targeted to that type (skips chooser) */
  const [manualAddType, setManualAddType] = useState<'mcp' | 'skill' | null>(null)
  const [showSkillInstallDialog, setShowSkillInstallDialog] = useState(false)
  const [skillInstallSpaceId, setSkillInstallSpaceId] = useState<string | null | undefined>(undefined)
  const [selectedSkill, setSelectedSkill] = useState<{ group: SkillGroup; spaceId: string | null } | null>(null)
  const [legacySkills, setLegacySkills] = useState<LegacySkill[] | null>(null)
  const [skillRevision, setSkillRevision] = useState(0)
  useEffect(() => { if (currentTab !== 'my-skills') setSelectedSkill(null) }, [currentTab])
  const [selectedCliTool, setSelectedCliTool] = useState<string | null>(null)
  // A tool removed while its detail is open (here or elsewhere) takes the page back to the wall.
  const cliToolGone = useCliToolsStore(state => selectedCliTool !== null && !!state.overview
    && !state.overview.preparation?.pending[selectedCliTool] && !state.overview.tools.some(tool => tool.id === selectedCliTool))
  useEffect(() => { if (currentTab !== 'my-cli' || cliToolGone) setSelectedCliTool(null) }, [currentTab, cliToolGone])

  /** Maps the current tab to the AppType filter used for visibility */
  const appTypeForCurrentTab = useMemo<AppType | null>(() => {
    if (currentTab === 'my-skills') return 'skill'
    if (currentTab === 'my-mcp') return 'mcp'
    if (currentTab === 'my-digital-humans') return 'automation'
    return null
  }, [currentTab])

  const selectedTeamId = useTeamStore(s => s.currentTeamId)
  const inTeamWorkbench = currentTab === 'team' && selectedTeamId !== null

  // How many teams have a decision waiting on the user — surfaced on the Teams
  // tab itself so it's visible without having to switch away and back.
  const waitingTeamsCount = useTeamStore(s => s.teams.filter(tm => !tm.ephemeral && tm.hasWaitingUser).length)

  /** Filter apps visible in the current tab (excludes store tab) */
  const appsForCurrentTab = useMemo(() => {
    if (!appTypeForCurrentTab) return []
    return appTypeForCurrentTab === 'automation' ? visibleDigitalHumans(apps) : apps.filter(app => app.spec.type === appTypeForCurrentTab)
  }, [apps, appTypeForCurrentTab])

  /**
   * Open the marketplace pre-filtered by the target type. Delegates to the
   * store action so the listing is always refetched — never silently stale.
   */
  const handleBrowseMarketplace = useCallback((type: AppType) => {
    void openMarketplaceFilteredBy(type)
  }, [openMarketplaceFilteredBy])

  useEffect(() => {
    trackHome('apps.view', { tab: useAppsPageStore.getState().currentTab, entry: takeEntry() })
  }, [])
  useEffect(() => { void useTeamStore.getState().loadTeams() }, [])
  useEffect(() => {
    if (currentTab === 'team' || currentTab === 'my-mcp' || detailView?.type === 'app-config') void loadApps()
  }, [currentTab, detailView?.type, loadApps])
  const [detailFailed, setDetailFailed] = useState(false)
  const [detailRevision, setDetailRevision] = useState(0)
  const targetAppId = initialAppId ?? selectedAppId
  useEffect(() => {
    if (!targetAppId || apps.some(app => app.id === targetAppId)) return
    let active = true
    setDetailFailed(false)
    void useAppsStore.getState().refreshApp(targetAppId).then(() => {
      if (active) { setDetailFailed(!useAppsStore.getState().apps.some(app => app.id === targetAppId)) }
    })
    return () => { active = false }
  }, [targetAppId, detailRevision])

  // Fetch available updates on mount and stay subscribed to push events so
  // the update badges on resource cards stay fresh without polling.
  const checkUpdatesAction = useAppsPageStore(s => s.checkUpdates)
  useEffect(() => {
    void checkUpdatesAction()
    const unsubscribe = api.onStoreUpgradeAvailable(() => {
      void checkUpdatesAction()
    })
    return () => {
      unsubscribe()
    }
  }, [checkUpdatesAction])

  // Build spaceId -> space name map for display
  // Always populate from both haloSpace and dedicated spaces
  const spaceMap = useMemo(() => {
    const map: Record<string, string> = {}
    if (haloSpace) map[haloSpace.id] = haloSpace.name
    for (const s of spaces) {
      map[s.id] = s.name
    }
    return map
  }, [spaces, haloSpace])

  // Auto-select initial app (from notification/badge navigation)
  useEffect(() => {
    if (initialAppId && apps.length > 0) {
      const app = apps.find(a => a.id === initialAppId)
      if (app) {
        // Switch to the correct tab for this app type (digital-humans / skills / mcp)
        const targetTab = tabForAppType(app.spec.type)
        if (currentTab !== targetTab) setCurrentTab(targetTab)
        selectApp(app.id, app.status === 'uninstalled' ? 'uninstalled' : app.spec.type)
        setInitialAppId(null)
      }
    }
  }, [apps, initialAppId, selectApp, setInitialAppId, currentTab, setCurrentTab])

  // Clear selection when switching between split-layout tabs
  const prevTabRef = useRef(currentTab)
  useEffect(() => {
    const prev = prevTabRef.current
    prevTabRef.current = currentTab
    if (prev !== currentTab) {
      // Preserve the selection when it already belongs to the new tab. This is
      // the case for programmatic cross-tab navigation (e.g. opening an MCP or
      // skill detail from a digital human's settings), which sets the tab and
      // the selection together — clearing here would wipe the just-opened
      // detail and auto-select the first app instead.
      const sel = apps.find(a => a.id === selectedAppId)
      const belongsToNewTab = sel ? tabForAppType(sel.spec.type) === currentTab : currentTab === 'my-digital-humans' && !!detailView
      if (!belongsToNewTab) clearSelection()
    }
  }, [currentTab, clearSelection, apps, selectedAppId])

  // Resolve the selected app (for breadcrumb and detail panel)
  const selectedApp = useMemo(
    () => apps.find(a => a.id === selectedAppId),
    [apps, selectedAppId]
  )

  // Browse tabs stay hidden while a resolved skill or app replaces the wall.
  const showsAppDetail = (currentTab === 'my-skills' && !!selectedSkill) || (currentTab === 'my-cli' && !!selectedCliTool) || (!!selectedAppId && (
    currentTab === 'my-digital-humans'
    || ((currentTab === 'my-skills' || currentTab === 'my-mcp') && !!selectedApp)
  ))

  // Switching people keeps the tab being viewed. The "return to requests /
  // team task" link belonged to the person the user arrived at, so it goes.
  const switchPerson = useCallback((appId: string) => {
    usePeopleViewStore.setState({ returnInbox: false, returnTeam: null })
    const page = useAppsPageStore.getState()
    switch (page.detailView?.type) {
      case 'app-config': page.openAppConfig(appId); break
      case 'app-teams': page.openAppTeams(appId); break
      case 'app-usage': page.openAppUsage(appId); break
      case 'app-sessions':
      case 'bot-sessions': page.openAppSessions(appId); break
      default: page.openActivityThread(appId)
    }
  }, [])

  // Locale-resolved display fields for breadcrumbs and login notice
  const resolvedSpec = useMemo(
    () => selectedApp ? resolveSpecI18n(selectedApp.spec, getCurrentLanguage()) : undefined,
    [selectedApp]
  )
  const selectedAppName = resolvedSpec?.name

  // Login notice bar: show when browser_login exists and not dismissed
  const showLoginNotice = useMemo(() => {
    if (!selectedApp || selectedApp.spec.type !== 'automation') return false
    const browserLogin = resolvedSpec?.browser_login
    if (!browserLogin || browserLogin.length === 0) return false
    return !selectedApp.userOverrides?.loginNoticeDismissed
  }, [selectedApp, resolvedSpec])

  const isSessionDetail = detailView?.type === 'session-detail'
  const isUninstalledDetail = detailView?.type === 'uninstalled-detail'
  // Bot sessions and run traces manage their own scrolling panes.
  const isFullBleedDetail = isSessionDetail || detailView?.type === 'bot-sessions' || detailView?.type === 'app-sessions'

  // Informational only: install/browse CTAs live on the surfaces that list
  // resources (the walls, the directory), so a detail pane never competes with
  // them. Reached when a selection has no detail view to render.
  const emptyStateVariant = currentTab === 'my-skills'
    ? 'skill' as const
    : currentTab === 'my-mcp'
      ? 'mcp' as const
      : 'automation' as const

  const renderDetail = () => {
    if (!detailView) {
      return (
        <EmptyState
          hasApps={appsForCurrentTab.length > 0}
          variant={emptyStateVariant}
        />
      )
    }

    switch (detailView.type) {
      case 'activity-thread':
        return <ActivityThread appId={detailView.appId} />
      case 'session-detail':
        return (
          <SessionDetailView
            appId={detailView.appId}
            runId={detailView.runId}
          />
        )
      case 'app-sessions':
        return (
          <AppSessionsView
            appId={detailView.appId}
            spaceId={selectedApp?.spaceId ?? null}
          />
        )
      case 'bot-sessions':
        return (
          <AppBotSessionsView
            appId={detailView.appId}
            spaceId={selectedApp?.spaceId ?? ''}
            instanceId={detailView.instanceId}
          />
        )
      case 'app-teams':
        return <PersonTeams appId={detailView.appId} />
      case 'app-usage':
        return <Suspense fallback={<p role="status" className="p-6 text-sm text-muted-foreground">{t('Loading…')}</p>}><PersonUsagePanel key={detailView.appId} appId={detailView.appId} /></Suspense>
      case 'app-config':
        return <AppConfigPanel appId={detailView.appId} spaceName={selectedApp?.spaceId ? spaceMap[selectedApp.spaceId] : t('Global')} />
      case 'mcp-status':
        return <McpStatusCard appId={detailView.appId} />
      case 'skill-info':
        return <SkillInfoCard appId={detailView.appId} spaceName={selectedApp?.spaceId ? spaceMap[selectedApp.spaceId] : t('Global')} />
      case 'uninstalled-detail':
        return <UninstalledDetailView appId={detailView.appId} spaceName={selectedApp?.spaceId ? spaceMap[selectedApp.spaceId] : t('Global')} />
      default:
        return (
          <EmptyState
            hasApps={appsForCurrentTab.length > 0}
            variant={emptyStateVariant}
          />
        )
    }
  }

  return (
    <div className="h-full flex flex-col bg-background">
      {/* Header — title + global search, same shape as TlonPage. Stays put in
          detail views too: it says which top-level section you are in, which a
          detail's own back link does not, and global search is useful from
          anywhere. */}
      <Header
        left={
          <>
            <span className="text-sm font-semibold text-foreground whitespace-nowrap">{t('Digital Humans · Extensions')}</span>
          </>
        }
        right={<SearchIcon onClick={() => openSearch('global')} />}
      />

      {/* Tab bar — kept provider-agnostic via TabButton sub-component. Hidden
          once something is opened (a person, a skill, an MCP server, a team):
          those screens navigate by their own back link, so browse-level tabs
          on top of them only offer a second, competing way out. */}
      {!inTeamWorkbench && !showsAppDetail && <div className="flex items-center gap-1 px-3 sm:px-4 py-2 border-b border-border-faint flex-shrink-0 overflow-x-auto">
        {/* The request inbox has no tab of its own: it is reached from the
            directory's "Needs you" group, so it highlights this tab. */}
        <TabButton
          active={currentTab === 'my-digital-humans' || currentTab === 'inbox'}
          label={t('My Digital Humans')}
          onClick={() => setCurrentTab('my-digital-humans')}
        />
        <TabButton
          active={currentTab === 'team'}
          label={t('Teams')}
          badge={waitingTeamsCount}
          onClick={() => setCurrentTab('team')}
        />
        <TabButton
          active={currentTab === 'my-skills' || currentTab === 'my-mcp' || currentTab === 'my-cli'}
          label={t('Capability library')}
          onClick={() => setCurrentTab('my-skills')}
        />
      </div>}

      {/* Content area */}
      {currentTab === 'team' ? (
        <TeamTabContent />
      ) : currentTab === 'inbox' ? (
        <PeopleInbox />
      ) : currentTab === 'my-digital-humans' ? (
        selectedAppId && !selectedApp ? <div className="flex-1 p-6"><button onClick={clearSelection} className="mb-5 min-h-9 text-sm text-primary">{t('All digital humans')}</button>{detailFailed ? <p role="alert" className="text-sm text-destructive">{t('Could not load this digital human.')} <button onClick={() => setDetailRevision(value => value + 1)} className="underline">{t('Retry')}</button></p> : <p role="status" className="text-sm text-muted-foreground">{t('Loading…')}</p>}</div> : selectedAppId && selectedApp ? <div className="flex min-h-0 flex-1">
          <div className="hidden md:flex"><PeopleSwitcher selectedAppId={selectedAppId} onSelect={switchPerson} /></div>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* A run's breadcrumb already leads back to its person. */}
            {!isSessionDetail && <div className="flex shrink-0 flex-wrap items-center gap-3 px-6 pt-3 text-sm sm:px-10">
              <button onClick={returnsToUsage && linkedPerson ? returnFromPersonUsage : clearSelection} className="inline-flex min-h-8 items-center gap-1.5 text-muted-foreground transition-colors ease-halo hover:text-primary"><ArrowLeft className="w-4 h-4" />{returnsToUsage && linkedPerson ? t('AI Usage') : t('All digital humans')}</button>
              <PersonReturnLink />
            </div>}
            {isSessionDetail ? <SessionBreadcrumb appName={selectedAppName ?? ''} runId={(detailView as { runId: string }).runId} onBack={() => openActivityThread(selectedApp.id)} /> : !isUninstalledDetail && <AutomationHeader appId={selectedAppId} spaceName={selectedApp.spaceId ? spaceMap[selectedApp.spaceId] : t('Global')} />}
            {showLoginNotice && resolvedSpec?.browser_login && detailView?.type === 'activity-thread' && <LoginNoticeBar browserLogin={resolvedSpec.browser_login} onDismiss={() => void updateAppOverrides(selectedAppId, { loginNoticeDismissed: true })} onOpenBrowser={(url, label) => api.openLoginWindow(url, label)} />}
            <div className={`min-h-0 flex-1 ${isFullBleedDetail ? 'overflow-hidden' : 'overflow-y-auto'}`}>{renderDetail()}</div>
          </div>
        </div> : <PeopleDirectory spaceMap={spaceMap} onCreate={() => setShowInstallDialog(true)} />
      ) : (currentTab === 'my-skills' || currentTab === 'my-mcp' || currentTab === 'my-cli') ? (
        selectedCliTool && currentTab === 'my-cli' ? (
          <div className="flex min-h-0 flex-1">
            <div className="hidden md:flex">
              <CliToolDetailSwitcher selectedId={selectedCliTool} onSelect={setSelectedCliTool} />
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div className="flex shrink-0 items-center gap-2 px-4 pt-3 text-sm sm:px-10">
                <button
                  onClick={() => setSelectedCliTool(null)}
                  className="inline-flex min-h-8 items-center gap-1.5 text-muted-foreground transition-colors hover:text-primary"
                >
                  <ArrowLeft className="h-4 w-4" />
                  {t('Back to capability library')}
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                <CliToolDetail toolId={selectedCliTool} />
              </div>
            </div>
          </div>
        ) : selectedSkill && currentTab === 'my-skills' ? (
          <div className="flex min-h-0 flex-1">
            <div className="hidden md:flex">
              <SkillDetailSwitcher
                spaceId={selectedSkill.spaceId}
                selectedGroup={selectedSkill.group}
                revision={skillRevision}
                onSelect={group => setSelectedSkill({ group, spaceId: selectedSkill.spaceId })}
              />
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div className="flex shrink-0 items-center gap-2 px-4 pt-3 text-sm sm:px-10">
                <button
                  onClick={() => setSelectedSkill(null)}
                  className="inline-flex min-h-8 items-center gap-1.5 text-muted-foreground transition-colors hover:text-primary"
                >
                  <ArrowLeft className="h-4 w-4" />
                  {t('Back to capability library')}
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                <SkillInfoCard
                  key={`${selectedSkill.spaceId}:${selectedSkill.group.name}`}
                  skillRef={{
                    spaceId: selectedSkill.spaceId,
                    id: selectedSkill.group.effectiveId ?? selectedSkill.group.copies[0].id,
                  }}
                  group={selectedSkill.group}
                  onChanged={() => setSkillRevision(value => value + 1)}
                  onDeleted={() => {
                    setSelectedSkill(null)
                    setSkillRevision(value => value + 1)
                  }}
                />
              </div>
            </div>
          </div>
        ) : selectedAppId && selectedApp ? (
          <div className="flex min-h-0 flex-1">
            <div className="hidden md:flex">
              <CapabilitySwitcher
                type={currentTab === 'my-skills' ? 'skill' : 'mcp'}
                selectedAppId={selectedAppId}
                onSelect={appId => useAppsPageStore.getState().selectApp(appId, currentTab === 'my-skills' ? 'skill' : 'mcp')}
              />
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div className="flex shrink-0 items-center gap-2 px-6 pt-3 text-sm sm:px-10">
                <button
                  onClick={clearSelection}
                  className="inline-flex min-h-8 items-center gap-1.5 text-muted-foreground transition-colors ease-halo hover:text-primary"
                >
                  <ArrowLeft className="w-4 h-4" />
                  {t('Back to capability library')}
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">{renderDetail()}</div>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* Segmented control, not a second tab row: this switches between
                two views of one library, while the row above navigates the
                page. Stacking two tab bars made them compete. */}
            <div className="px-6 sm:px-10 pt-4">
              {/* Equal-width segments: the 1fr tracks resolve to the widest
                  label, so switching doesn't shift the control; on a narrow
                  screen they shrink and a long label wraps instead. */}
              <div className="inline-grid max-w-full grid-cols-[repeat(3,minmax(0,1fr))] gap-1 rounded-lg bg-secondary p-0.5">
                {(['my-skills', 'my-mcp', 'my-cli'] as const).map(tab => (
                  <button
                    key={tab}
                    onClick={() => setCurrentTab(tab)}
                    aria-pressed={currentTab === tab}
                    className={`min-w-0 rounded-md px-2 py-1.5 text-[13px] leading-snug transition-colors ease-halo sm:px-3 ${
                      currentTab === tab
                        ? 'bg-background font-medium text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {tab === 'my-skills' ? t('Skills') : tab === 'my-mcp' ? t('MCP connections') : t('Command-line tools')}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex min-h-0 flex-1 flex-col pt-2 pb-3">
              {currentTab === 'my-skills' ? (
                <SkillCardWall
                  key={skillRevision}
                  spaceMap={spaceMap}
                  onBrowseStore={() => handleBrowseMarketplace('skill')}
                  onManualAdd={spaceId => { setSkillInstallSpaceId(spaceId); setShowSkillInstallDialog(true) }}
                  onOpen={(group, spaceId) => { clearSelection(); setSelectedSkill({ group, spaceId }) }}
                  onOpenLegacy={skill => setLegacySkills([skill])}
                />
              ) : currentTab === 'my-cli' ? (
                <CliToolsWall onOpen={setSelectedCliTool} onBrowseStore={openMarketplaceCliTools} />
              ) : (
                <McpCardWall
                  spaceMap={spaceMap}
                  onBrowseStore={() => handleBrowseMarketplace('mcp')}
                  onManualAdd={() => setManualAddType('mcp')}
                />
              )}
            </div>
          </div>
        )
      ) : null}

      {/* Install dialog */}
      {showInstallDialog && (
        <AppInstallDialog
          onClose={() => setShowInstallDialog(false)}
        />
      )}

      {/* Manual add dialog (MCP only — pre-typed by tab, no chooser step) */}
      {manualAddType && (
        <ManualAddDialog
          initialType={manualAddType}
          onClose={() => setManualAddType(null)}
          onSkillAdd={() => setShowSkillInstallDialog(true)}
        />
      )}

      {legacySkills && <LegacySkillsDialog skills={legacySkills} onClose={() => setLegacySkills(null)} onChanged={() => setSkillRevision(value => value + 1)} />}

      {/* Skill install dialog */}
      {showSkillInstallDialog && (
        <SkillInstallDialog
          initialSpaceId={skillInstallSpaceId}
          onInstalled={() => setSkillRevision(value => value + 1)}
          onClose={() => setShowSkillInstallDialog(false)}
        />
      )}

    </div>
  )
}

// ──────────────────────────────────────────────
// Tab button sub-component
// ──────────────────────────────────────────────

interface TabButtonProps {
  active: boolean
  label: string
  onClick: () => void
  /** Count shown as a small pill next to the label; hidden when 0 or omitted. */
  badge?: number
}

function TabButton({ active, label, onClick, badge }: TabButtonProps) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={`flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md transition-colors whitespace-nowrap ${
        active
          ? 'bg-secondary text-foreground font-medium'
          : 'text-muted-foreground hover:text-foreground hover:bg-secondary/50'
      }`}
    >
      {label}
      {!!badge && (
        <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-halo-warning px-1 text-[10px] font-medium text-background">
          {badge}
        </span>
      )}
    </button>
  )
}

// ──────────────────────────────────────────────
// Breadcrumb sub-component
// ──────────────────────────────────────────────

interface SessionBreadcrumbProps {
  appName: string
  runId?: string
  label?: string
  onBack: () => void
}

function SessionBreadcrumb({ appName, runId, label, onBack }: SessionBreadcrumbProps) {
  const { t } = useTranslation()
  // Show abbreviated run ID (first 8 chars)
  const shortRunId = runId ? (runId.length > 8 ? runId.slice(0, 8) : runId) : ''
  const displayLabel = label || (shortRunId ? `${t('Run')} ${shortRunId}` : '')

  return (
    <div className="flex items-center gap-1.5 px-6 py-2.5 border-b border-border bg-muted/30 flex-shrink-0 sm:px-10">
      <button
        onClick={onBack}
        className="flex items-center gap-1 text-sm text-primary hover:text-primary/80 transition-colors font-medium"
      >
        <ChevronLeft className="w-3.5 h-3.5" />
        {appName}
      </button>
      {displayLabel && (
        <>
          <ChevronRight className="w-3 h-3 text-muted-foreground/50" />
          <span className="text-sm text-muted-foreground">
            {displayLabel}
          </span>
        </>
      )}
    </div>
  )
}

function PersonReturnLink() {
  const { t } = useTranslation()
  const target = usePeopleViewStore(state => state.returnTeam)
  const inbox = usePeopleViewStore(state => state.returnInbox)
  if (inbox) return <button onClick={() => { usePeopleViewStore.setState({ returnInbox: false }); useAppsPageStore.getState().setCurrentTab('inbox') }} className="min-h-8 text-primary">{t('Return to requests')}</button>
  if (!target) return null
  return <button onClick={() => { usePeopleViewStore.setState({ teamTarget: target, returnTeam: null, returnPerson: null }); useTeamStore.getState().selectTeam(target.teamId); useAppsPageStore.getState().setCurrentTab('team') }} className="min-h-8 text-primary">{t('Return to team task')}</button>
}
