/**
 * Extended Services - Deferred Loading
 *
 * These services are loaded AFTER the window is visible.
 * They use lazy initialization - actual initialization happens on first use.
 *
 * GUIDELINES:
 *   - DEFAULT location for all new features
 *   - Services here do NOT block startup
 *   - Use lazy initialization pattern for heavy modules
 *
 * CURRENT SERVICES:
 *   - Background: Process keep-alive, system tray, daemon browser (automation infra)
 *   - Onboarding: First-time user guide (only needed once)
 *   - Remote: Remote access feature (optional)
 *   - Browser: Embedded browser for Content Canvas (V2 feature)
 *   - AIBrowser: AI browser automation tools (self-initializing via MCP server)
 *   - Search: Global search (optional)
 *   - Performance: Developer monitoring tools (dev only)
 *   - GitBash: Windows Git Bash setup (Windows optional)
 *   - Platform: Store, Scheduler, Memory (automation infrastructure)
 *   - Apps: AppManager, AppRuntime (automation App lifecycle + event routing)
 */

import { randomUUID } from 'node:crypto'
import { registerOnboardingHandlers } from '../ipc/onboarding'
import { registerRemoteHandlers } from '../ipc/remote'
import { registerAiGroupsHandlers } from '../ipc/ai-groups'
import { registerSubagentModelsHandlers } from '../ipc/subagent-models'
import { GROUP_ROUTE_EVENT } from '../../shared/types/ai-groups-runtime'
import { serializeTeamTimeoutNotice } from '../../shared/apps/team-turn-timeout'
import { app, powerMonitor } from 'electron'
import { dirname, join } from 'path'
import { registerSecurityHandlers } from '../ipc/security'
import { enableRemoteAccess, enableTunnel } from '../services/remote'
import { applyAutoLaunchDefault, areTaskCompletionNotificationsEnabled, getConfig, getFederationGatewayUrl, migrateCredentialEncryption, setCredentialFailureNotifier, getTeamFolderRoot } from '../foundation/config.service'
import { ConversationCategoryStore } from '../services/conversation-category-store'
import {
  categoryViewActive, clearConversationCategory, conversationStarChanged, organizationSources,
  setCategoryService, syncCategoryIdentity
} from '../services/conversation-categories.service'
import { getProductConfigPath, loadProductConfig } from '../foundation/product-config'
import { isServerMode } from '../foundation/runtime-mode'
import { registerBrowserHandlers } from '../ipc/browser'
import { registerBrowserPolicyHandlers } from '../ipc/browser-policy'
import { registerAIBrowserHandlers, cleanupAIBrowserHandlers } from '../ipc/ai-browser'
import { registerCanvasShowHandlers, cleanupCanvasShowHandlers } from '../ipc/canvas-show'
import { cleanupAIBrowser } from '../services/ai-browser'
import { cleanupAITerminal } from '../services/ai-terminal'
import { cleanupTerminalHandlers } from '../ipc/terminal'
import { initializeSearchHandlers, cleanupSearchHandlers } from '../ipc/search'
import { registerPerfHandlers } from '../ipc/perf'
import { registerGitBashHandlers, initializeGitBashOnStartup } from '../ipc/git-bash'
import { cleanupAllCaches } from '../services/artifact-cache.service'
import { flushSpaceActivity } from '../services/space.service'
import {
  onConversationDeleted, isConversationGone, deleteEphemeralConversations, cachedConversationTitle, onConversationRenamed,
  getOrganizationChatIndex, getOrganizationChats, onConversationIndexRebuilt, onConversationStarChanged, toggleStarConversation
} from '../services/conversation.service'
import { disposeSearchContext } from '../services/web-search'
import {
  initConversationInterop,
  disposeConversationInterop,
  createConversationInteropMcpServer,
  deliverExternalMessage,
  registerConversationSource,
  isNativeConversationBusy,
} from '../services/conversation-interop'
import { setConversationInteropFactory } from '../services/agent/toolsets/broker'
import { followOrganizationSignIn, getAISourceManager, startGroupRouting, watchListedSources } from '../services/ai-sources'
import { onUsageDispatch, setRequestCredentialResolver } from '../openai-compat-router'
import { initUsage, markUsageDeleted, notifyUsageChatChange, observeRunUsage, observeUsageFact, shutdownUsage } from '../services/usage'
import { registerUsageHandlers } from '../ipc/usage'
import { USAGE_CHANGED_EVENT } from '../../shared/types/usage'
import { initSpaceMemoryConsolidation, disposeSpaceMemoryConsolidation } from '../services/memory-consolidation'
import { markExtendedServicesReady } from './state'
import { getMainWindow, sendToRenderer } from '../foundation/window.service'
import { notifyAppEvent } from '../services/notification.service'
import { initializeHealthSystem, setSessionCleanupFn } from '../services/health'
import { closeAllV2Sessions, initializeSdkRuntime, closeSdkRuntime, requestSessionRebuild, getHeadlessElectronPath, setSdkFrameObserver } from '../services/agent'
import { initCliTools, onDidChangePreparation } from '../services/cli-tools'
import { createCliToolSkillStartup } from './cli-tool-skills'
import { currentOrganizationOwner, getToolCredentialBindings, initEnterpriseIdentity, issueModelAccountCredential, peekEnterpriseIdentityState, restoreOrgBrowserCookies, shutdownEnterpriseIdentity } from '../services/enterprise-identity'
import { getBrowserSession, onBrowserDataCleared } from '../services/browser-view.service'
import { ENTERPRISE_IDENTITY_CHANGED_EVENT } from '../../shared/rpc/contracts/enterprise-identity.contract'
import { CLI_TOOLS_CHANGED_EVENT } from '../../shared/rpc/contracts/cli-tools.contract'
import { registerHealthHandlers } from '../ipc/health'
import { initBackground, shutdownBackground, getBackgroundService, setDaemonStealthInjector } from '../platform/background'
import { injectStealthScripts } from '../services/stealth'
import { initStore, shutdownStore, isSchemaAheadError } from '../platform/store'
import type { DatabaseManager } from '../platform/store'
import { refuseNewerData } from './schema-refusal'
import { initTaskState } from '../platform/task-state'
import { initScheduler, shutdownScheduler } from '../platform/scheduler'
import { combinedDisposable } from '../platform/event'
import { initMemory } from '../platform/memory'
import { watchAppSignals } from '../platform/refresh'
import { initAppManager, shutdownAppManager, getAppManager } from '../apps/manager'
import { createSavedModelCheck } from '../services/saved-model-check'
import {
  initAppRuntime, shutdownAppRuntime, getEventRouter, getActivityStore, getImSessionRegistry, isNativeChatGone,
  onNativeChatDeleted, createDigitalHumanConversationSource, createRunConversationSource, deliverRunCollaborationSource,
  releaseTeamEpochSessions, getAppRuntime, beginWorkspaceRecovery, setWorkspaceInitialization, usageApp,
  inspectOrganizationSources, pendingOrganizationTasks, watchOrganizationSources, getOrganizationAppChats, listOrganizationTaskWindows
} from '../apps/runtime'
import { initTeamStore, shutdownTeamStore, getTeamStore, initTeamService, shutdownTeamService, getTeamService, collabReportOwnership, releaseCollaboration, releaseCollaborationsOfApp, reportableTeamName } from '../apps/team'
import { captureDissolvedTeamRoster, reportTeamRoster } from '../apps/team/roster-reporting'
import type { TeamStore } from '../apps/team'
import { initFederationStore, shutdownFederationStore, getFederationStore, getAuthorityStore } from '../apps/federation'
import { recoverPersistedOffices } from './office-recovery'
import { initIdentity, getLocalIdentity, getLocalPublicKeyPem, signWithLocalKey } from '../http/identity'
import { verifyOfficeCredential } from '../http/auth'
import { setFederationInbound, sendFederationFrameToClient, sendFederationFrameToClients, listOfficeClientIds, broadcastToAll, broadcastCategoryChange, getSessionIdentity } from '../http/websocket'
import { createFederationManager, setFederationManager, getFederationManager, makeLocationAwareSessionDeps, resolveMemberOwnerNode, withOwnerResolvedSpace, withExternalOrigin, createRelayCapture, createLocationAwareBlackboard, WsFederationClient, classifyArtifactFetchFailure, projectReplicaApplied } from '../apps/runtime/federation'
import { getRemoteAccessStatus } from '../services/remote'
import type { OwnerStatus, MemberWriteRecord, ArtifactRef } from '../apps/runtime/federation'
import { SELF_NODE_ID, TEAM_EVENTS, buildTeamSessionKey, isLegacyActivity } from '../../shared/apps/team-types'
import type { BlackboardTask, BlackboardFinding, TaskStatus, TeamActivity, TeamUpdatedEvent, TeamEpoch, TeamCheck, TeamOfficeStatusKind, TeamVersionMismatch } from '../../shared/apps/team-types'
import { parseTeamSessionKey, parseTeamChatKey, parseSpaceCollabChatKey, spaceCollabChatKey, nativeChatAppId, isSpaceConversationId } from '../../shared/apps/im-keys'
import { bindConversationLifecycle } from '../services/agent'
import { disposeJoinedOfficeWork, createTeamRuntime, createTeamUsageObservers, setActiveTeamRuntime, getActiveTeamRuntime, releaseTeamMailOnTurnStart, createTeamTriggerScheduler, createDefaultSessionDeps, createTeamArtifactReader, createTeamMemberRecordReader, createTeamArtifactOpener, createLocalArtifactResolver, createLocalArtifactPathResolver, createMemberWorkDirResolver, RemoteArtifactError, pruneSharedFileCopies, defaultSharedCopyRoot, teamFolderDir, deliverOwnedCollaborationSource, observeOwnedCollaborationSources, createConversationWorkHost } from '../apps/runtime/team'
import { readTeamMemberMessages, isAppChatConversationGenerating, sendAppChatMessage } from '../apps/runtime/app-chat'
import type { TeamTriggerScheduler } from '../apps/runtime/team'
import { getCachedSpaceName, getSpace, getSpaceDir } from '../services/space.service'
import { retainSpaceWatcher, releaseSpaceWatcher } from '../services/watcher-host.service'
import { getDetailConversations, onDetailConversationsChanged } from '../services/conversation-detail'
import { listArtifacts } from '../services/artifact.service'
import { installAppsSubscribers } from '../services/analytics/subscribers/apps.subscriber'
import { runStartupSnapshot } from '../services/analytics/snapshot'
import { analytics } from '../services/analytics/analytics.service'
import { registerAppHandlers } from '../ipc/app'
import { registerSkillsHandlers } from '../ipc/skills'
import { registerCliToolsHandlers } from '../ipc/cli-tools'
import { registerEnterpriseIdentityHandlers } from '../ipc/enterprise-identity'
import { registerTeamIpc } from '../ipc/team'
import { registerTaskHandlers } from '../ipc/task'
import { registerAnalyticsHandlers } from '../ipc/analytics'
import { registerNotificationChannelHandlers } from '../ipc/notification-channels'
import { registerWecomBotHandlers } from '../ipc/wecom-bot'
import { registerFeishuBotHandlers } from '../ipc/feishu-bot'
import { registerImChannelHandlers } from '../ipc/im-channels'
import { registerImSessionHandlers } from '../ipc/im-sessions'
import { registerStoreHandlers } from '../ipc/store'
import { registerCliConfigHandlers } from '../ipc/cli-config'
import { registerModelCapabilitiesHandlers } from '../ipc/model-capabilities'
import { registerCcRuntimeHandlers } from '../ipc/cc-runtime'
import { registerExternalRuntimeHandlers } from '../ipc/external-runtime'
import { shutdownExternalRuntimes } from '../services/external-runtime'
import { registerWeixinIlinkHandlers } from '../ipc/weixin-ilink'
import { registerTlonHandlers } from '../ipc/tlon'
import { registerGitHandlers } from '../ipc/git'
import { registerCodeReviewHandlers } from '../ipc/code-review'
import { initTlonWatchers, shutdownTlon, migrateKBsToTextIndex } from '../services/tlon'
import { shutdownOcr } from '../services/ocr'
import {
  initRegistryService,
  shutdownRegistryService,
  flushPendingInstallOrders,
  getRegistryById,
  getPrimaryRegistry,
  startCliCatalogSync,
  stopCliCatalogSync,
} from '../store'
import { startUpgradeScheduler, stopUpgradeScheduler } from '../store/upgrade.service'
import { startAnnouncementScheduler, stopAnnouncementScheduler } from '../services/announcement.service'
import { cleanupImChannelTempFiles, getActiveImChannelManager } from '../apps/runtime/im-channels'
import { registerIdleTask, startIdleDrain } from './idle-queue'
import { seedDefaultAppIfNeeded } from '../apps/manager/seed'
import { loadBuiltinApps } from '../apps/manager/builtin-loader'
import { seedBuiltinSkills } from '../apps/manager/builtin-skills'
import { backfillKnowledgeSeeds } from '../apps/manager/knowledge-backfill'

/** Age past which a local copy of a teammate's shared file is removed at startup. */
const SHARED_COPY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

// Module-level reference to db for cleanup
let platformDb: DatabaseManager | null = null
// relayCapture.start() returns an IDisposable (agent-event subscription), not
// a bare function — dispose() it on shutdown.
let disposeRelayCapture: { dispose(): void } | null = null
let digitalHumanConversations: { dispose(): void } | null = null
let flushRelayCapture: (() => void) | null = null
let onSystemResume: (() => void) | null = null
let stopReleasingTeamMail: (() => void) | null = null
let stopConversationLifecycle: (() => void) | null = null
let stopOwnedCollaborationSources: (() => void) | null = null
let releaseCategoryListeners: (() => void) | undefined
let taskStateService: Awaited<ReturnType<typeof initTaskState>> | null = null
let stopModelCatalogFreshness: (() => void) | null = null
let cliSkillStartup: ReturnType<typeof createCliToolSkillStartup> | undefined
let groupRouting: ReturnType<typeof startGroupRouting> | null = null

/**
 * Tell every window and remote client how an office stands (see
 * TeamOfficeStatusKind). `versionMismatch` only accompanies 'update-required'
 * and is left out of the payload, not sent as `undefined`, when absent.
 */
function emitOfficeStatus(teamId: string, kind: TeamOfficeStatusKind, versionMismatch?: TeamVersionMismatch): void {
  const payload = versionMismatch ? { teamId, kind, versionMismatch } : { teamId, kind }
  broadcastToAll('team:office-status', payload)
  sendToRenderer('team:office-status', payload)
}

function initConversationOrganization(db: DatabaseManager): void {
  const listeners: Array<() => void> = []
  try {
    setCategoryService({
      store: new ConversationCategoryStore(db),
      spaceExists: id => !!getSpace(id),
      owner: currentOrganizationOwner,
      chatIndex: getOrganizationChatIndex,
      appChats: getOrganizationAppChats,
      taskWindows: listOrganizationTaskWindows,
      inspect: (space, refs) => {
        const access = inspectOrganizationSources(space, refs)
        const ids = refs.flatMap(ref => ref.kind === 'chat' ? [ref.conversationId] : [])
        if (ids.length) {
          const chats = getOrganizationChats(space, ids)
          for (const id of ids) access.set(id, chats.has(id) ? 'visible' : 'unavailable')
        }
        return access
      },
      star: toggleStarConversation,
      notify: event => {
        try {
          if (event.reset || categoryViewActive(event.spaceId)) sendToRenderer('conversation:categories-changed', event)
        } finally {
          broadcastCategoryChange(event)
        }
      },
    })
    // The app manager may permanently remove expired installations during initialization.
    listeners.push(watchOrganizationSources(organizationSources))
    listeners.push(onConversationDeleted(clearConversationCategory), onConversationStarChanged(conversationStarChanged))
    listeners.push(onConversationIndexRebuilt(organizationSources.chatIndexRebuilt))
    releaseCategoryListeners = () => { for (const off of listeners) off() }
  } catch (error) {
    if (isSchemaAheadError(error)) throw error
    setCategoryService(undefined)
    for (const off of listeners) off()
    console.error('[Bootstrap] Conversation organization unavailable:', (error as NodeJS.ErrnoException)?.code ?? 'initialization failed')
  }
}

function restorePendingTasks(): void {
  try {
    if (!releaseCategoryListeners || !getTeamService() || !currentOrganizationOwner()) return
    for (const ref of pendingOrganizationTasks()) organizationSources.waiting(ref)
  } catch (error) {
    console.warn('[Bootstrap] Could not restore hidden tasks awaiting a decision:', (error as NodeJS.ErrnoException)?.code ?? 'lookup failed')
  }
}

function startModelCatalogFreshness(): void {
  const manager = getAISourceManager()
  // The channel keeps its original name so installed mobile clients still refresh.
  const stopListing = watchListedSources(event => {
    sendToRenderer('ai-sources:catalog-changed', event)
    broadcastToAll('ai-sources:catalog-changed', { ...event })
  })
  const stopSignals = watchAppSignals(signal => void manager.refreshStaleCatalogs(signal))
  stopModelCatalogFreshness = () => {
    stopSignals()
    stopListing()
  }
  void manager.refreshStaleCatalogs('startup')
}

/**
 * Initialize platform (store, scheduler, memory) and apps
 * (manager, runtime) modules. Runs asynchronously after extended services
 * are registered, so it does not block startup or the UI.
 *
 * Initialization order:
 *   Phase 0: initStore()
 *   Phase 1 (parallel): initScheduler, initMemory
 *   Phase 2: initAppManager
 *   Phase 3: initAppRuntime  (creates EventRouter, wires sources, starts everything)
 *
 * scheduler.start() is called after all sources are registered,
 * ensuring no events are missed. The EventRouter is started internally
 * by initAppRuntime().
 */
async function initPlatformAndApps(): Promise<void> {
  const recovery = beginWorkspaceRecovery()
  const initialization = initializePlatformAndApps(recovery.complete)
  const clearInitialization = setWorkspaceInitialization(initialization)
  try { await initialization }
  catch (error) { recovery.fail(error); throw error }
  finally { clearInitialization() }
}

async function initializePlatformAndApps(onWorkspaceDataReady: () => void): Promise<void> {
  console.log('[Bootstrap] Platform+Apps initialization starting...')
  const t0 = performance.now()

  // ── Pre-init: Background cleanup (non-blocking) ─────────────────────────
  // Remove stale IM channel media temp files from previous sessions (>24h old).
  cleanupImChannelTempFiles()

  // ── Phase 0: Store ──────────────────────────────────────────────────────
  // Note: SDK is initialized earlier in index.ts (before essential services)
  const db = await initStore()
  platformDb = db
  initConversationOrganization(db)
  taskStateService = await initTaskState({
    db,
    isConversationGone: (conversationId, spaceId) => isSpaceConversationId(conversationId)
      ? isConversationGone(spaceId, conversationId)
      : nativeChatAppId(conversationId) ? isNativeChatGone(conversationId) : false,
    resolveSpaceId: (conversationId, spaceId) => {
      const appId = nativeChatAppId(conversationId)
      return appId ? getAppManager()?.getApp(appId)?.spaceId ?? spaceId : spaceId
    },
  })

  // ── Phase 1: Platform services (parallel) ───────────────────────────────
  // Dispatch-layer concurrency cap for the scheduler. The runtime execution
  // layer applies its own Semaphore on top; this one bounds how many due jobs
  // the timer may launch simultaneously.
  const SCHEDULER_MAX_CONCURRENT_RUNS = 5
  const [scheduler, memory] = await Promise.all([
    initScheduler({ db, maxConcurrentRuns: SCHEDULER_MAX_CONCURRENT_RUNS }),
    initMemory(),
  ])

  // Get the background service singleton (already initialized by initBackground())
  const background = getBackgroundService()
  if (!background) {
    throw new Error('[Bootstrap] BackgroundService not available -- initBackground() must be called first')
  }

  // ── Phase 2: App Manager ─────────────────────────────────────────────────
  const appManager = await initAppManager({ db, onDigitalHumansDeleted: ids => markUsageDeleted('app', ids) })
  cliSkillStartup?.attachManager(appManager)

  // ── Phase 2.1: Team data layer ───────────────────────────────────────────
  // Peer of the App Manager: owns the six Digital Team tables under the
  // 'app_team' migration namespace on the shared app database.
  initTeamStore({ db })

  // Cross-Conversation Interop: subscribes to onAgentEvent for the
  // waitForReply no_reply signal (services/conversation-interop/lifecycle.ts).
  // No DB/store dependency — dormant until the halo-conversations toolset
  // (services/agent/toolsets/broker.ts) actually registers a wait.
  initConversationInterop()

  // Space memory consolidation: subscribes to onAgentEvent turn ends and, when
  // a space's memory has grown past its threshold, reorganises it in the
  // background (services/memory-consolidation/space-trigger.ts).
  initSpaceMemoryConsolidation()

  // Wire the toolset broker's dependency-inversion seam (mirrors
  // setSessionInvalidator/setActiveTeamRuntime): broker.ts must
  // not import conversation-interop statically, since conversation-interop
  // imports session-manager.ts, which imports FROM broker.ts — a real cycle
  // that pulled the whole agent stack into broker's own module-load time.
  setConversationInteropFactory(createConversationInteropMcpServer)

  // ── Federation data layer ────────────────────────────────────────────────
  // Peer of the Team data layer: owns the office_nodes / office_credentials
  // tables under the isolated 'app_federation' namespace — the node roster and
  // the credential revocation ledger the auth gate consults. No coordination
  // semantics; that lives in the federation manager.
  initFederationStore({ db })

  // Node's stable Ed25519 identity, established once at boot since
  // office-credential signing/verification (http/auth) anchor to it.
  initIdentity()

  // ── Phase 2.5: Migrate legacy config.mcpServers → DB ────────────────────
  // One-time migration: config.json mcpServers (dead storage from Issue #74)
  // are imported into the App Manager DB where getDbMcpServers() can read them.
  try {
    const { migrateConfigMcpToDb } = await import('../ipc/cli-config')
    await migrateConfigMcpToDb()
  } catch (err) {
    console.warn('[Bootstrap] Failed to run config.mcpServers migration:', err)
  }

  // ── Phase 3: App Runtime ─────────────────────────────────────────────────
  // initAppRuntime creates the EventRouter internally, wires source adapters
  // (FileWatcherSource, WebhookSource), activates Apps, and starts the router.
  const runtime = await initAppRuntime({
    db, appManager, scheduler, memory, background,
    observeUsage: observeRunUsage,
    onWorkspaceDataReady,
    relayActionAccess: {
      ensureServer: async () => (await import('../http/self-api')).ensureSelfApiServer(),
      issueGrant: async request => (await import('../http/self-api')).issueSelfApiGrant(request),
    },
  })

  // Digital-human chats can only be judged once the manager and the session
  // registry are up.
  taskStateService.pruneGone()

  // ── Analytics subscribers ───────────────────────────────────────────────
  // Wire lifecycle events (install/uninstall/run) into the analytics pipeline.
  // Must come after both appManager and runtime are ready.
  installAppsSubscribers(appManager, runtime)

  // Cross-Conversation Interop: digital-human chats join the conversation
  // directory (dependency-inversion seam: services/conversation-interop declares
  // the slot, this tier fills it). The source reads the app manager and session
  // registry lazily, so it only needs registering once the runtime is up;
  // registering before or after initConversationInterop makes no difference.
  digitalHumanConversations = combinedDisposable(
    registerConversationSource(createDigitalHumanConversationSource()),
    // A scheduled run's one-way sender identity (apps/runtime/run-conversation-source.ts).
    registerConversationSource(createRunConversationSource())
  )

  // ── Phase 3.6: Team runtime + service ────────────────────────────────────
  // The team coordination kernel reuses the app-chat session layer (resume,
  // MCP injection), so it is constructed only after the App Runtime is ready.
  // setActiveTeamRuntime publishes it through the accessor app-chat/report-tool
  // read; initTeamService wires lifecycle deps (App Manager, the runtime
  // accessor, space + artifact helpers).
  const teamStore = getTeamStore()
  const onTeamDeleted = (teamId: string) => markUsageDeleted('team', teamId)
  // Late-bound so the team service can resolve the trigger scheduler (created
  // after the service, since the scheduler needs the service's runTeam).
  let teamTriggerScheduler: TeamTriggerScheduler | null = null
  if (teamStore) {
    // Roster reporting reads the office tenure at event time; the federation
    // manager is created below and published before any team change can report.
    const rosterReportingDeps = {
      getAuthorityTerm: (teamId: string) => getFederationManager()?.getOfficeAuthority(teamId)?.getTerm() ?? 0,
    }
    // Local session layer: runs members OWNED by this node (origin=local).
    const localSessionDeps = createDefaultSessionDeps(teamStore)

    // Local artifact byte resolution (apps/runtime/team/artifact-read): bootstrap
    // only supplies the member→work-dir lookup and the team-folder root. Shared
    // by the federation owner-serve path and the team_read_artifact reader below.
    //
    // getSpaceDir, never space.path: for a space pointed at a project folder the
    // agent works in that folder, so a ref resolved against space.path (internal
    // bookkeeping) can never be found.
    const teamFolderRoot = getTeamFolderRoot()
    const resolveMemberWorkDir = createMemberWorkDirResolver({
      store: teamStore,
      getAppSpaceId: (appId) => appManager.getApp(appId)?.spaceId ?? null,
      getSpaceWorkDir: (spaceId) => getSpaceDir(spaceId) || null,
    })
    const getTeamFolderDir = (teamId: string, epochId: string) => teamFolderDir(teamFolderRoot, teamId, epochId)
    const readLocalArtifactBytes = createLocalArtifactResolver({
      store: teamStore,
      getWorkDirForApp: resolveMemberWorkDir,
      getTeamFolderDir,
    })

    /**
     * Send a member's owner-authored profile (duty, whether it accepts checks,
     * whether it is waiting on its owner) to the rest of the office. Only the
     * owner holds these facts, and on a joined office the roster travels
     * host→joiners only, so they have to go up the other way. No-op off a
     * federated office.
     */
    const publishMemberProfile = (teamId: string, appId: string, renamed = false) => {
      const member = teamStore.getMember(teamId, appId)
      if (!member) return
      getFederationManager()?.routeOfficeStateWrite(teamId, 'member_profile', {
        teamId,
        appId,
        duty: member.duty ?? null,
        acceptsChecks: member.acceptsChecks !== false,
        awaitingDecision: member.awaitingDecision === true,
        // Only on a rename: a joined copy may hold a disambiguated name the
        // authority must not be asked to undo on every duty edit.
        ...(renamed ? { memberName: member.memberName } : {}),
      })
    }

    // Federation manager: per-office host/joiner coordinators. Bootstrap is the
    // only tier bridging http and apps, so the http send/listing + credential
    // verifier are injected here. Owner role runs a brought member's turn via
    // the local session layer (runLocalTurn); inbound federation frames on the
    // WS server route back via setFederationInbound.
    const fedStore = getFederationStore()
    const authStore = getAuthorityStore()
    if (fedStore) {
      // ── Authority/replication wiring helpers (the authority modules stay decoupled) ──

      // Owner reachability: a member's owner node presence (offline / suspect)
      // takes precedence; otherwise busy/idle from the live session set.
      const computeOwnerStatus = (officeId: string, appId: string): OwnerStatus => {
        const member = teamStore.listMembersByTeam(officeId).find((m) => m.appId === appId)
        const ownerNode = member?.ownerNodeId
        if (ownerNode && ownerNode !== SELF_NODE_ID) {
          const node = fedStore.getNode(officeId, ownerNode)
          if (node?.status === 'offline') return 'confirmed-offline'
          if (node?.status === 'suspect') return 'suspect'
        }
        // "Can this member take work right now" — the gate's own answer, and the
        // only one that also covers a turn dispatched but not yet streaming.
        // It replaces `activeSessions`, a map app chat never writes: that read
        // returned a permanent `false`, which made `'busy'` unreachable for a
        // locally-owned member and left `hold` dead. The reconciler downstream
        // then took in-progress tasks off members that were actively working.
        //
        // Every OPEN epoch, not just the current run: `getCurrentEpochForTeam`
        // filters to `lifecycle = 'run'`, so a member serving an IM or native
        // conversation was never probed at all. Mirrors `getMemberStatus`.
        const bus = getActiveTeamRuntime()?.bus
        if (bus) {
          for (const ep of teamStore.listOpenEpochs(officeId)) {
            if (bus.isSessionOccupied(buildTeamSessionKey(appId, officeId, ep.id))) return 'busy'
          }
        }
        return 'idle'
      }

      const emitBlackboard = (payload: Record<string, unknown>) => {
        if (payload.kind === 'activity' && isLegacyActivity(payload.activity as TeamActivity)) return
        broadcastToAll(TEAM_EVENTS.blackboard, payload)
        sendToRenderer(TEAM_EVENTS.blackboard, payload)
      }
      // Apply a remote member's admitted write to the authority's blackboard,
      // PRESERVING the owner-generated id (so the owner's optimistic copy and the
      // authority converge), then replicate it to hot-standbys.
      // Office-shared rows that live in the TEAM layer, not on the board: a
      // member's owner-authored profile, and periodic checks (whose apply also
      // arms or disarms this machine's alarm). Applied identically whether the
      // row arrives as a member write at the authority or as a replicated entry
      // on a standby, so every node converges through one path.
      const applyOfficeStateRow = (
        op: 'member_profile' | 'check_upsert' | 'check_delete',
        payload: Record<string, unknown>
      ) => {
        try {
          if (op === 'member_profile') {
            const p = payload as {
              teamId?: string
              appId?: string
              duty?: string | null
              acceptsChecks?: boolean
              awaitingDecision?: boolean
              memberName?: string
            }
            if (!p.teamId || !p.appId) return
            // Names on a joined copy come from the roster alone; a replayed or
            // re-resolved name here would diverge from the authority's choice.
            if (typeof p.memberName === 'string' && getFederationManager()?.servesOffice(p.teamId)) {
              getTeamService()?.applyMemberRename(p.teamId, p.appId, p.memberName)
            }
            teamStore.updateMemberFields(p.teamId, p.appId, {
              duty: p.duty ?? null,
              acceptsChecks: p.acceptsChecks !== false,
              awaitingDecision: p.awaitingDecision === true,
            })
            const team = teamStore.getTeamById(p.teamId)
            const event: TeamUpdatedEvent = { teamId: p.teamId, ...(team ? { team } : {}), changed: [p.memberName ? 'members' : 'work'] }
            broadcastToAll(TEAM_EVENTS.updated, event as unknown as Record<string, unknown>)
            sendToRenderer(TEAM_EVENTS.updated, event)
            return
          }
          const check = payload as unknown as TeamCheck
          const runtime = getActiveTeamRuntime()
          if (op === 'check_upsert') runtime?.checks.applyReplicated(check)
          else runtime?.checks.applyReplicatedDelete(check.id)
        } catch (err) {
          console.error('[Bootstrap] applyOfficeStateRow failed:', err)
        }
      }

      const applyAuthorityMemberWrite = (record: MemberWriteRecord) => {
        let replicatedPayload = record.payload
        try {
          if (record.op === 'post_task') {
            const task = record.payload as unknown as BlackboardTask
            try { teamStore.insertTask(task) } catch { /* duplicate id (retry) → idempotent */ }
            emitBlackboard({ teamId: record.teamId, epochId: task.epochId, kind: 'task', task })
          } else if (record.op === 'update_task') {
            const p = record.payload as { taskId?: string; status?: TaskStatus; resultRef?: string | null; note?: string | null; updatedAt?: number }
            const taskId = record.taskId ?? p.taskId
            if (taskId && p.status) {
              teamStore.updateTask(
                taskId,
                { status: p.status, ...(p.resultRef !== undefined ? { resultRef: p.resultRef } : {}), ...(p.note !== undefined ? { note: p.note } : {}) },
                p.updatedAt ?? Date.now()
              )
              const task = teamStore.getTaskById(taskId)
              if (task) emitBlackboard({ teamId: record.teamId, epochId: task.epochId, kind: 'task', task })
            }
          } else if (record.op === 'post_finding') {
            const finding = record.payload as unknown as BlackboardFinding
            try { teamStore.insertFinding(finding) } catch { /* duplicate id → idempotent */ }
            emitBlackboard({ teamId: record.teamId, epochId: finding.epochId, kind: 'finding', finding })
          } else if (record.op === 'post_activity') {
            // Immutable row; the store's insert ignores a duplicate id, so a retry
            // of an already-applied act is a no-op rather than a swallowed throw.
            const activity = record.payload as unknown as TeamActivity
            teamStore.insertActivity(activity)
            emitBlackboard({ teamId: record.teamId, epochId: activity.epochId, kind: 'activity', activity })
          } else if (record.op === 'epoch_upsert') {
            const team = teamStore.getTeamById(record.teamId)
            const epoch = record.payload as unknown as TeamEpoch
            if (epoch.teamId !== record.teamId || epoch.id !== record.epochId) {
              console.warn('[Bootstrap] Ignored inconsistent epoch write', { teamId: record.teamId, epochId: record.epochId })
              return
            }
            teamStore.upsertEpoch(epoch)
            // A delayed member snapshot can lose the merge. Publish the same row used for cleanup.
            const merged = teamStore.getEpochById(epoch.id)
            if (merged?.teamId !== record.teamId) {
              console.warn('[Bootstrap] No matching epoch after member write', { teamId: record.teamId, epochId: record.epochId })
              return
            }
            replicatedPayload = merged as unknown as Record<string, unknown>
            applyClosedTaskLocally(record.teamId, merged)
            const payload: TeamUpdatedEvent = {
              teamId: record.teamId,
              ...(team ? { team } : {}),
              changed: ['board', 'epochs', 'conversations'],
            }
            broadcastToAll(TEAM_EVENTS.updated, payload as unknown as Record<string, unknown>)
            sendToRenderer(TEAM_EVENTS.updated, payload)
          } else if (
            record.op === 'member_profile' ||
            record.op === 'check_upsert' ||
            record.op === 'check_delete'
          ) {
            applyOfficeStateRow(record.op, record.payload)
          }
        } catch (err) {
          console.error('[Bootstrap] applyAuthorityMemberWrite failed:', err)
          return
        }
        // Replicate the admitted member write to hot-standbys (single-writer log).
        getFederationManager()?.routeAuthorityWrite({
          teamId: record.teamId,
          epochId: record.epochId,
          op: record.op,
          payload: replicatedPayload,
          ...(record.taskId ? { taskId: record.taskId } : {}),
        })
      }

      // Owner-side artifact resolution (federation serve path): delegates to the
      // shared, path-traversal-guarded local resolver. Only a published ref of a
      // locally-owned producer resolves; never an arbitrary path or shell.
      const resolveOfficeArtifactBytes = (ref: ArtifactRef): Promise<Uint8Array | null> =>
        readLocalArtifactBytes({ teamId: ref.teamId, epochId: ref.epochId, ref: ref.ref })

      // Joiner leg of the node-identity handshake: sign a host's one-shot auth
      // nonce with this node's device key so the session binds the portable
      // identity (the receiving side then enforces fromNode === session id).
      // Shared by the primary join client and the peer dialer's re-form client.
      const makeAuthProof = (nonce: string) => {
        const identity = getLocalIdentity()
        return {
          method: 'device-key',
          identityId: identity.id,
          publicKey: getLocalPublicKeyPem(),
          displayName: identity.displayName,
          challenge: nonce,
          signature: signWithLocalKey(Buffer.from(nonce, 'base64')).toString('base64'),
        }
      }

      // Owner-side transcript serialization, shared by the pull path
      // (readMemberHistory) and the proactive session-feed replication
      // (readOwnedTranscript) so both surfaces always agree. seq is the 1-based
      // ordinal in the transcript, stable once a turn ends, so viewers
      // pull/replicate only the tail. Carries the thoughts/tool trace so a remote
      // viewer's backfill shows the same thinking the live relay did.
      const serializeTeamTranscript = (teamId: string, appId: string, epochId: string, sinceSeq?: number) => {
        const start = typeof sinceSeq === 'number' && sinceSeq > 0 ? sinceSeq - 1 : 0
        const messages = start > 0 ? readTeamMemberMessages(appId, teamId, epochId, start) : readTeamMemberMessages(appId, teamId, epochId)
        return messages.map((m, i) => ({
          seq: start + i + 1,
          role: m.role,
          content: m.content,
          ...(m.role === 'user' && m.metadata?.teamInputAuthor ? { teamInputAuthor: m.metadata.teamInputAuthor } : {}),
          ...(m.thoughts ? { thoughts: m.thoughts } : {}),
          ...(m.thoughtsSummary ? { thoughtsSummary: m.thoughtsSummary } : {}),
          ...(m.timestamp ? { ts: Date.parse(m.timestamp) || undefined } : {}),
          ...(m.metadata?.ending ? { ending: m.metadata.ending } : {}),
          ...(m.metadata?.teamTurnTimeoutMs ? { teamTurnTimeoutMs: m.metadata.teamTurnTimeoutMs } : {}),
          ...(m.source === 'team-message' && (m.metadata?.teamTurnTimeouts || m.metadata?.teamTurnReceiptWaits) ? { teamTurnNotice: serializeTeamTimeoutNotice(m.source, m.metadata) } : {}),
        }))
      }

      // A cross-machine join changes the authority's membership without going
      // through the team service; this is the event that reports it.
      const reportMembershipChanged = (officeId: string): void => {
        reportTeamRoster(teamStore, officeId, 'updated', rosterReportingDeps)
      }

      const federationManager = createFederationManager({
        hostSend: sendFederationFrameToClient,
        hostSendMany: sendFederationFrameToClients,
        hostListOfficeClients: listOfficeClientIds,
        federationStore: fedStore,
        teamStore,
        verifyCredential: (token) => verifyOfficeCredential(token),
        // Anti-spoof: the host asserts an inbound frame's self-reported fromNode
        // against the node identity the sending session proved at the credential
        // handshake. Null (unknown/unauthenticated client) skips the assertion.
        getSessionIdentity: (clientId) => getSessionIdentity(clientId),
        getLocalNodeId: () => getLocalIdentity().id,
        makeAuthProof,
        // Address book: what this node advertises so peers can dial it after a
        // transport loss. Null while remote access is off — the node can then
        // dial out but not be dialed.
        getLocalAdvertisedUrl: () => {
          const status = getRemoteAccessStatus()
          return status.server.running ? status.server.lanUrl ?? null : null
        },
        // Production peer dialer: open a federation WS client against the target
        // node's advertised URL. Auth rides the saved invite token when the peer
        // can still verify it, and falls back to roster re-entry (device-key
        // proof + admitted-node check) when it cannot — e.g. dialing a newly-
        // elected authority that never issued our invite.
        peerDialer: (officeId, authorityNodeId) => {
          const manager = getFederationManager()
          const url = manager?.getNodeAddress(officeId, authorityNodeId)
          if (!url) {
            console.warn(`[Federation] peer dialer: no advertised URL office=${officeId} node=${authorityNodeId}`)
            return null
          }
          const savedToken = getFederationStore()
            ?.listJoinedOfficeConnections()
            .find((c) => c.officeId === officeId)?.inviteToken
          const client = new WsFederationClient({
            serverUrl: url,
            credentialToken: savedToken ?? '',
            officeId,
            makeAuthProof,
            onFrame: (frame) => getFederationManager()?.deliverInbound(officeId, frame, authorityNodeId),
            // Reconnect of the dialed leg: re-drive the join-request so the newly
            // elected authority re-enrolls this survivor (first-dial enrollment is
            // done by redialToAuthority; this covers a later drop+reconnect).
            onReauth: () => getFederationManager()?.reenrollWithAuthority(officeId),
            // An advertised address is a snapshot from when the peer was last
            // seen; a machine that changed network leaves this office pointed at
            // an address that can never answer, swallowing its traffic while
            // every other channel still looks healthy.
            onUnreachable: (attempts) =>
              getFederationManager()?.abandonDirectLeg(
                officeId,
                authorityNodeId,
                `unreachable-after-${attempts}-attempts`
              ),
          })
          return {
            sender: (to, frame) => client.send(frame, to),
            dispose: () => client.close(),
          }
        },
        // Advertised on join so the host renders the owner badge ("brought by
        // Alice") instead of a generic label on the members this node brings.
        getLocalDisplayName: () => getLocalIdentity().displayName,
        // Gateway relay: when configured (user setting or product default), a
        // hosted office also attaches to the gateway so off-LAN members can be
        // relayed. The announce signature uses the same device key as the
        // auth proof, keeping the federation layer identity-import-free.
        getGatewayUrl: () => getFederationGatewayUrl(),
        signGatewayAnnounce: (payload) =>
          signWithLocalKey(Buffer.from(payload, 'utf8')).toString('base64'),
        // Stamp each member's live status into the roster snapshot so a joiner's
        // topology animates the working pulse in step with the host. Reads the
        // team runtime's host-local getMemberStatus; idle when the runtime is not
        // yet wired.
        getMemberRuntimeStatus: (appId) => getActiveTeamRuntime()?.getMemberStatus(appId) ?? 'idle',
        // Joiners must see the same office status the host shows. The stored
        // run status alone reads idle whenever a member works outside a run, so
        // sending it made the host say "working" and every joiner "ready".
        getObservableOfficeStatus: (officeId) =>
          getActiveTeamRuntime()?.getObservableStatus(officeId) ?? teamStore.getTeamById(officeId)?.status ?? 'idle',
        // Stamp each member's live busy assignments (run + conversations) with
        // authority-generated labels so a joiner's board says "busy with another
        // conversation" truthfully (P0-2).
        getMemberBusy: (appId, officeId) => getActiveTeamRuntime()?.getMemberBusy(appId, officeId) ?? [],
        // Owner-authoritative space resolution: a wake's request.spaceId is the
        // SENDER's sentinel for a member it does not own (see withOwnerResolvedSpace).
        // The owner runs the member locally, so it substitutes its own real space
        // before running; otherwise the transcript persists under getSpace(appId)
        // (which does not exist) and is silently never written — the cause of
        // "history-not-found" on a viewer and a member's reply flashing then
        // vanishing with no record on either side.
        runLocalTurn: async (request, inputAuthor) => {
          // This path runs a member's turn WITHOUT passing through the kernel's
          // wakeTarget, so none of its status pushes fire. The other side learns
          // through the roster round-trip; this machine — the one whose own
          // digital human is working — has to be told locally, or its board sits
          // idle for the whole turn.
          const teamId = request.teamContext.teamId
          const notifyLocalBoard = () => {
            const team = teamStore.getTeamById(teamId)
            // Carry the observable status: the row alone says idle for the whole
            // turn (this is not a run of the office's own), so a push without it
            // would reset the very board it is announcing work to.
            const payload: TeamUpdatedEvent = team
              ? {
                  teamId,
                  team,
                  liveStatus: getActiveTeamRuntime()?.getObservableStatus(teamId) ?? team.status,
                  changed: ['work', 'conversations'],
                }
              : { teamId }
            broadcastToAll(TEAM_EVENTS.updated, payload as unknown as Record<string, unknown>)
            sendToRenderer(TEAM_EVENTS.updated, payload)
          }
          // A paused digital human still takes teammates' messages: pausing stops
          // only its own scheduled and event runs, as for a teammate on this machine.
          const run = async () => {
            notifyLocalBoard()
            try {
              // Two corrections a wake needs on arrival, both because every
              // field on it was written by the sender: the member's real space
              // here, and the fact that this request came from another machine.
              const team = teamStore.getTeamById(teamId)
              return await localSessionDeps.sendAppChatMessage(
                withOwnerResolvedSpace(
                  withExternalOrigin(request, {
                    teamName: team?.name,
                    inputAuthor,
                    fromMemberName: request.teamContext.fromAppId
                      ? teamStore.getMember(teamId, request.teamContext.fromAppId, request.teamContext.epochId)?.memberName ?? null
                      : null,
                    leadAppId: team?.leadAppId ?? null,
                    epoch: teamStore.getEpochById(request.teamContext.epochId),
                  }),
                  (appId) => localSessionDeps.getMemberSpaceId(appId, teamId, request.teamContext.epochId)
                )
              )
            } finally {
              notifyLocalBoard()
            }
          }
          // app-chat applies the same permission-aware mailbox to every entry.
          return run()
        },
        // Deliberately NO kernel unblock on confirmed-offline: over a WAN tunnel
        // a confirmed-offline is routinely a transient outage, and the durable
        // ctrl outbox delivers the wake when the owner returns. Failing the wait
        // here judged live members "undelivered" on every flap; the ctrl-feed
        // give-up deadline is now the sole bounded arbiter of a wake that truly
        // never lands.
        // Presence projection → office-scoped UI event (teamId === officeId, so
        // broadcastToAll's per-credential filter delivers it only to that office).
        onPresenceChange: (officeId, snapshot) => {
          const payload = { teamId: officeId, nodes: snapshot.nodes }
          broadcastToAll('team:presence', payload)
          sendToRenderer('team:presence', payload)
        },
        onRosterChanged: (officeId, change) => {
          if (change === 'members') organizationSources.changed('team', officeId)
          const team = teamStore.getTeamById(officeId)
          const payload: TeamUpdatedEvent = { teamId: officeId, ...(team ? { team } : {}), changed: [change] }
          broadcastToAll(TEAM_EVENTS.updated, payload as unknown as Record<string, unknown>)
          sendToRenderer(TEAM_EVENTS.updated, payload)
        },
        onMembershipChanged: (officeId) => reportMembershipChanged(officeId),
        // ── Authority/replication/resilience (falls back to local-only behaviour when absent) ──
        authorityStore: authStore ?? undefined,
        applyMemberWrite: (record) => applyAuthorityMemberWrite(record),
        applyOfficeState: (op, payload) => applyOfficeStateRow(op, payload),
        getCurrentRunEpoch: (officeId) => {
          const ep = teamStore.getCurrentEpochForTeam(officeId)
          return ep ? { teamId: officeId, epochId: ep.id } : null
        },
        getOwnerStatus: (officeId, appId) => computeOwnerStatus(officeId, appId),
        reassignTask: (officeId, task) => {
          // An orphaned in_progress task (owner gone) resets to pending so the
          // lead re-dispatches it, via the authority's kernel board.
          getActiveTeamRuntime()?.blackboard.updateTask({
            teamId: officeId,
            epochId: task.epochId,
            taskId: task.id,
            status: 'pending',
            note: 'Reassigned automatically: the previous owner became unavailable.',
          })
        },
        resolveArtifactBytes: (ref) => resolveOfficeArtifactBytes(ref),
        // Authority changed / office paused → code-only status signal; the renderer
        // maps the kind to neutral copy (t('Reconnected automatically') etc.). No
        // technical words ever travel in a user-facing string.
        onAuthorityChange: (officeId) => {
          emitOfficeStatus(officeId, 'authority-changed')
          const team = teamStore.getTeamById(officeId)
          if (team) {
            broadcastToAll(TEAM_EVENTS.updated, { teamId: officeId, team })
            sendToRenderer(TEAM_EVENTS.updated, { teamId: officeId, team })
          }
        },
        onOfficePaused: (officeId, paused) => {
          emitOfficeStatus(officeId, paused ? 'paused' : 'resumed')
        },
        // Membership refused on re-entry: reconnecting alone cannot fix it, so
        // the renderer tells the user to rejoin with a fresh invite. The wire
        // reason stays in the log only — the kind is code-only, per the event's
        // no-technical-words contract.
        onOfficeAccessLost: (officeId, reason, detail) => {
          console.warn(`[Bootstrap] office access lost office=${officeId} reason=${reason}`)
          emitOfficeStatus(officeId, reason === 'VERSION_INCOMPATIBLE' ? 'update-required' : 'access-lost', detail)
        },
        // Admitted again after a refusal: the office is live, and what the user
        // was told about the refusal (e.g. "waiting on X to update") is retired.
        onOfficeAccessRestored: (officeId) => emitOfficeStatus(officeId, 'resumed'),
        // Owner-side transcript reader: serve a member's team-channel history to a
        // viewer over the office link. Reuses the same read as the IPC/HTTP chat
        // surfaces so all three agree; the federation layer never opens chat
        // storage itself. An empty transcript is a VALID answer (the member just
        // hasn't spoken in this epoch) — answering not-found here made viewers
        // show "history temporarily unavailable" (502) for a perfectly healthy
        // member, diverging from how the same member reads on its own node.
        readMemberHistory: ({ teamId, appId, epochId }) =>
          serializeTeamTranscript(teamId, appId, epochId),
        // Owner-side turn abort: a stop pressed on a viewer's machine lands here,
        // in the only process where that member's turn actually runs. Routed
        // through the LOCAL session deps — the same call a stop pressed on this
        // machine makes — so a teammate stops identically whichever keyboard the
        // button was pressed on.
        stopMemberTurn: ({ teamId, appId, epochId }) =>
          localSessionDeps.stopTeamSession(appId, teamId, epochId),
        // The same read without the request-scoped seam, driving the session-feed
        // plane's proactive replication of owned transcripts to every office node.
        readOwnedTranscript: (teamId, appId, epochId, sinceSeq) =>
          serializeTeamTranscript(teamId, appId, epochId, sinceSeq),
        // A session with a live turn has a provisional trailing message the
        // publisher must withhold (session keys ARE conversation ids).
        //
        // The generating probe, not `activeSessions`: app chat never writes that
        // map, so this answered a permanent `false` and every in-flight turn's
        // unfinished trailing message was published to the other nodes as final,
        // left to be corrected by a later revision. Deliberately NOT
        // `isSessionOccupied` — the question here is "is text still being
        // produced", not "can this session take work", and a slot reserved for a
        // turn that has not started yet has nothing provisional to withhold.
        isSessionActive: (sessionKey) => isAppChatConversationGenerating(sessionKey),
        // A member's local transcript replica grew → tell any open member panel
        // to silently reload (the read path serves the local copy instantly;
        // this signal is what keeps it live across nodes).
        onMemberHistoryUpdated: ({ officeId, appId, epochId }) => {
          const payload = { teamId: officeId, appId, epochId }
          broadcastToAll(TEAM_EVENTS.memberHistory, payload)
          sendToRenderer(TEAM_EVENTS.memberHistory, payload)
        },
        // A hot-standby applied replicated board rows. Rows merge into an open
        // board as deltas; only an epoch change, a snapshot or a large catch-up
        // page refreshes the whole office view.
        onReplicaApplied: (officeId, applied) => {
          const projection = projectReplicaApplied(officeId, applied, (taskId) => teamStore.getTaskById(taskId))
          for (const epochId of projection.epochIds) {
            const epoch = teamStore.getEpochById(epochId)
            if (epoch) applyClosedTaskLocally(officeId, epoch)
          }
          for (const event of projection.boardEvents) emitBlackboard(event as unknown as Record<string, unknown>)
          if (projection.refresh) {
            const team = teamStore.getTeamById(officeId)
            const payload: TeamUpdatedEvent = {
              teamId: officeId,
              ...(team ? { team } : {}),
              ...(projection.changed ? { changed: projection.changed } : {}),
            }
            broadcastToAll(TEAM_EVENTS.updated, payload as unknown as Record<string, unknown>)
            sendToRenderer(TEAM_EVENTS.updated, payload)
          }
        },
        // Joiner-side: the host kicked a member → drop the row by re-fetching the
        // office. The roster also re-converges via the accompanying re-broadcast.
        // A kick of one of THIS node's own members additionally carries a
        // memberKicked notice so the renderer tells the user (never silent). The
        // name is resolved before the roster converges past the removed row.
        onMemberRemovedRemote: (officeId, appId, ownMember) => {
          organizationSources.changed('team', officeId)
          const team = teamStore.getTeamById(officeId)
          const kickedName = ownMember
            ? teamStore.listMembersByTeam(officeId).find((m) => m.appId === appId)?.memberName
            : undefined
          const payload: TeamUpdatedEvent = {
            teamId: officeId,
            ...(team ? { team } : {}),
            ...(ownMember ? { memberKicked: { appId, ...(kickedName ? { memberName: kickedName } : {}) } } : {}),
            changed: ['members'],
          }
          broadcastToAll(TEAM_EVENTS.updated, payload as unknown as Record<string, unknown>)
          sendToRenderer(TEAM_EVENTS.updated, payload)
        },
        // Execution profiles and workspace leases must survive until local teardown succeeds.
        onOfficeDissolvedRemote: (officeId) => {
          void disposeJoinedOfficeWork(teamStore, getActiveTeamRuntime(), officeId, onTeamDeleted).then(() => {
            organizationSources.removed('team', officeId)
            const event: TeamUpdatedEvent = { teamId: officeId, removed: true, removedReason: 'dissolved-remote' }
            broadcastToAll(TEAM_EVENTS.updated, event as unknown as Record<string, unknown>)
            sendToRenderer(TEAM_EVENTS.updated, event)
          }).catch(error => {
            console.error(`[Bootstrap] Dissolved office retained because local cleanup failed: team=${officeId}`, error)
          })
        },
        // Host-side: a joiner left → remove the members it brought via the same
        // path as a kick (member-removed projection + roster re-broadcast + lead
        // reassignment). The manager already verified ownership against the leaver.
        onMemberLeft: (officeId, appIds) => {
          const svc = getTeamService()
          if (!svc) return
          for (const appId of appIds) {
            svc.removeMember(officeId, appId).catch((err) => {
              console.warn(`[Bootstrap] onMemberLeft removeMember failed office=${officeId} app=${appId}:`, err)
            })
          }
        },
        // Joiner-side: members back in an office with the duty kept when they
        // left, which the office does not have; the owner's profile write tells it.
        onDutiesRestored: (officeId, appIds) => {
          for (const appId of appIds) publishMemberProfile(officeId, appId)
        },
      })
      setFederationManager(federationManager)
      // Joined offices receive only the live member streams a local viewer shows.
      federationManager.setWatchedSessions(getDetailConversations())
      onDetailConversationsChanged((conversationIds) => federationManager.setWatchedSessions(conversationIds))
      setFederationInbound((ctx) => federationManager.handleHostInbound(ctx))

      // Activity-stream relay: capture this node's own team-session events
      // (owner-only, to respect the privacy boundary and avoid re-relaying an
      // event that arrived from elsewhere) and relay them so every office node
      // sees the member work live; the renderer is unchanged because replay
      // re-fires through emitAgentEvent.
      const relayCapture = createRelayCapture({
        isOwnTeamSession: (conversationId) => {
          const parsed = parseTeamSessionKey(conversationId)
          if (!parsed) return false
          // Scoped to the session's own team — a cross-team first-match could
          // read another office's owner for the same appId (see resolveOwnerNode).
          return (
            teamStore
              .listMembersByAppId(parsed.appId)
              .find((m) => m.teamId === parsed.teamId)?.ownerNodeId === SELF_NODE_ID
          )
        },
        resolveOffice: (conversationId) => parseTeamSessionKey(conversationId)?.teamId ?? null,
        sink: (officeId, batch) => federationManager.relaySink(officeId, batch),
      })
      disposeRelayCapture = relayCapture.start()
      flushRelayCapture = () => relayCapture.flushAll()

      // Waking from sleep must not register the sleep as peer silence: grant
      // every office a presence grace window on the OS resume event. This is the
      // platform-independent path; the coordinator's clock-delta guard is a
      // secondary net (performance.now() advances across sleep on some OSes).
      onSystemResume = () => getFederationManager()?.handleSystemResume()
      powerMonitor.on('resume', onSystemResume)

      console.log('[Bootstrap] Federation manager + activity relay initialized')
    } else {
      console.warn('[Bootstrap] Federation store unavailable; federation manager not initialized')
    }

    // Position-transparent session deps: local members run here; remote members
    // are woken on their owner node and their result flows back via turn-complete.
    // No "local/remote" parameter ever reaches the agent calling convention — the
    // split lives entirely inside sendAppChatMessage. Falls back to plain local
    // deps when the federation manager is unavailable.
    const fedManager = getFederationManager()
    const teamSessionDeps = fedManager
      ? makeLocationAwareSessionDeps({
          local: localSessionDeps,
          selfNodeId: getLocalIdentity().id,
          resolveOwnerNode: (appId, teamId, epochId) => resolveMemberOwnerNode(teamStore, appId, teamId, epochId),
          getRemoteSpaceId: (appId) => fedManager.getRemoteMemberSpaceId(appId),
          sendWake: (p) => fedManager.sendWakeToMember(p),
          // Return the unregister closure — session-deps stores it and calls it on
          // settle. A block body without `return` dropped it (unregister became
          // undefined → `unregister()` threw → the remote wake promise never
          // resolved → 30-min hang + "no waiter; dropping").
          registerTurnComplete: (corr, cb) => fedManager.registerTurnComplete(corr, cb),
          forgetLateReceipts: (office, epoch, app) => fedManager.forgetLateReceipts(office, epoch, app),
          sendStop: (p) =>
            fedManager.stopMemberTurn({
              officeId: p.officeId,
              ownerNodeId: p.ownerNodeId,
              appId: p.appId,
              epochId: p.epochId,
            }),
        })
      : localSessionDeps

    // Replication capture + location-aware blackboard. The decorator routes a
    // shadow office's writes to its host (single-writer); the authority's own
    // office delegates to the kernel board → onBlackboardWrite → replicate. Both
    // are no-ops when the federation manager is unavailable.
    const selfNodeId = getLocalIdentity().id
    // Last board-discard notice per office (see onWriteDiscarded coalescing).
    const boardDiscardNoticeAt = new Map<string, number>()

    // Pull a remote producer's bytes from its owner node, with federation error
    // codes translated into the typed contract apps/runtime/team declares — so
    // raw transport strings never reach an agent message or a person's screen.
    // Shared by the agent reader and the person opener below, which must agree
    // on where a ref's bytes come from.
    const fetchRemoteArtifact = fedManager
      ? {
          fetchRemote: async ({ teamId, epochId, ref, ownerNodeId }: { teamId: string; epochId: string; ref: string; ownerNodeId: string }) => {
            try {
              return (
                (await getFederationManager()?.fetchArtifact({
                  officeId: teamId,
                  ref: { ownerNodeId, teamId, epochId, ref },
                })) ?? null
              )
            } catch (err) {
              const msg = (err as Error).message
              throw new RemoteArtifactError(classifyArtifactFetchFailure(msg), msg)
            }
          },
        }
      : {}

    // Location-transparent artifact reader powering `team_read_artifact` (logic
    // in apps/runtime/team/artifact-read). Bootstrap only bridges: local bytes
    // via the shared resolver, remote bytes via the fetch above.
    const readTeamArtifact = createTeamArtifactReader({
      store: teamStore,
      readLocalBytes: readLocalArtifactBytes,
      ...fetchRemoteArtifact,
    })

    // The lead's read of a member's record (logic in apps/runtime/team/member-record):
    // this node's transcript store for a local member, the owner's history plane
    // for a remote one.
    const readTeamMemberRecord = createTeamMemberRecordReader({
      store: teamStore,
      readLocal: (appId, teamId, epochId) => readTeamMemberMessages(appId, teamId, epochId),
      ...(fedManager
        ? {
            fetchRemote: async ({ teamId, epochId, appId, ownerNodeId }) => {
              const manager = getFederationManager()
              if (!manager) throw new Error('federation is not initialized')
              return manager.fetchMemberHistory({ officeId: teamId, ownerNodeId, appId, epochId })
            },
          }
        : {}),
    })

    // The same resolution for a person clicking a shared file: a path the OS can
    // open, with a teammate's file copied here read-only first.
    const openTeamArtifact = createTeamArtifactOpener({
      store: teamStore,
      resolveLocalPath: createLocalArtifactPathResolver({
        store: teamStore,
        getWorkDirForApp: resolveMemberWorkDir,
        getTeamFolderDir,
      }),
      ...fetchRemoteArtifact,
    })

    // Human name for an IM chatKey ("{instanceId}:{chatType}:{chatId}"): resolve
    // the running IM instance + session so a conversation labels as the chat's
    // real name, not a raw id. A collaboration room names itself after its space
    // conversation. Null for native / member chatKeys.
    const describeTeamChatKey = (teamId: string, chatKey: string): string | null => {
      const collabConversationId = parseSpaceCollabChatKey(chatKey)
      if (collabConversationId !== null) {
        const spaceId = teamStore.getTeamById(teamId)?.owningSpaceId
        if (!spaceId || !isSpaceConversationId(collabConversationId)) return null
        return cachedConversationTitle(spaceId, collabConversationId)?.trim() || null
      }
      const parsed = parseTeamChatKey(chatKey)
      if (!parsed) return null
      const lead = teamStore.getTeamById(teamId)?.leadAppId
      if (!lead) return parsed.chatId
      try {
        const instance = getActiveImChannelManager()?.getInstance(parsed.instanceId)
        if (!instance) return parsed.chatId
        const sess = getImSessionRegistry()?.findSession(lead, instance.providerType, parsed.chatId)
        return sess?.customName || sess?.displayName || parsed.chatId
      } catch {
        return parsed.chatId
      }
    }

    // Unanswered escalations across all apps (activity-store truth that survives a
    // run seal AND a restart, P0-5). One shared read powers both the runtime's
    // waiting_user projection and the service's per-team aggregation.
    const readPendingEscalations = () => {
      const store = getActivityStore()
      if (!store) return []
      return store.getAllPendingEscalations().map((e) => {
        const tc = e.content.teamContext
        return {
          appId: e.appId,
          entryId: e.id,
          entry: e,
          question: e.content.question || e.content.summary || '',
          ...(tc?.teamId ? { teamId: tc.teamId } : {}),
          ...(tc?.epochId ? { epochId: tc.epochId } : {}),
          ...(tc?.taskId ? { taskId: tc.taskId } : {}),
        }
      })
    }
    function applyClosedTaskLocally(teamId: string, epoch: TeamEpoch): void {
      if (epoch.teamId !== teamId || (epoch.endReason !== 'cleared' && epoch.workItem?.status !== 'completed')) return
      const epochId = epoch.id
      closeTaskDecisions(teamId, epochId)
      void getActiveTeamRuntime()?.applyClosedTask(teamId, epochId).catch(error => {
        console.error('[Team] Replicated task teardown failed', { teamId, epochId, error })
      })
    }

    function closeTaskDecisions(teamId: string, epochId: string): void {
      const activityStore = getActivityStore()
      const closed = activityStore?.closeTaskEscalations(teamId, epochId) ?? []
      for (const entry of closed) {
        getActiveTeamRuntime()?.reconcileAwaitingDecision(entry.appId)
        if (appManager.getApp(entry.appId)?.status === 'waiting_user' && !activityStore!.getAllPendingEscalations().some(item => item.appId === entry.appId)) {
          appManager.updateStatus(entry.appId, 'active')
        }
        broadcastToAll('app:activity_entry:new', { appId: entry.appId, entry })
        sendToRenderer('app:activity_entry:new', { appId: entry.appId, entry })
      }
      if (closed.length) console.log('[Team] Closed pending decisions with task', { teamId, epochId, count: closed.length })
    }

    const hasPendingEscalationFor = (appId: string, teamId: string, epochId?: string): boolean =>
      getActivityStore()?.hasPendingEscalation(appId, teamId, epochId) ?? false

    stopReleasingTeamMail?.()
    stopReleasingTeamMail = releaseTeamMailOnTurnStart()
    setActiveTeamRuntime(
      createTeamRuntime({
        store: teamStore,
        session: teamSessionDeps,
        localInputAuthor: () => {
          const { id, displayName } = getLocalIdentity()
          return { nodeId: id, displayName }
        },
        readArtifact: readTeamArtifact,
        readMemberRecord: readTeamMemberRecord,
        turnTimeoutMs: getConfig().agent?.teamTurnTimeoutMs,
        circuitOverrides: getConfig().agent?.teamCircuitLimits,
        maxConcurrentTurns: getConfig().agent?.teamMaxConcurrentTurns,
        // Epoch lifecycle replication (P0-1): conversations + run history become
        // office-shared — every node's session list converges. Authority writes
        // to the single-writer log; a joiner routes it to the host.
        onEpochMutation: (epoch) => getFederationManager()?.routeEpochWrite(epoch),
        onRunAccepted: (team, epoch, requested) => {
          const source = requested.type === 'event' && requested.triggerId ? teamStore.getTriggerById(requested.triggerId)?.sourceType : undefined
          const trigger = source === 'wecom' ? 'im_message' : source === 'webhook' || source === 'file' ? source : requested.type
          observeUsageFact({ kind: 'trigger', eventId: `team-start:${epoch.id}`, occurredAt: epoch.startedAt,
            context: { workKind: 'team', trigger, initiator: trigger === 'manual' || trigger === 'http' ? 'owner' : 'system',
              channel: trigger === 'http' || trigger === 'webhook' ? 'http' : trigger === 'im_message' ? 'im' : 'internal',
              team: { key: epoch.teamId, name: team.name, formal: !!reportableTeamName(team) }, epochId: epoch.id,
              workspace: team.owningSpaceId ? { key: team.owningSpaceId } : undefined },
            payload: { trigger, decision: 'accepted' } })
        },
        // waiting_user survives a run seal + restart (P0-5): the persisted
        // activity entry is the truth, not just the in-memory waiter set.
        hasPendingEscalation: hasPendingEscalationFor,
        onTaskClosed: closeTaskDecisions,
        // A sealed epoch takes no member turns until reopened: free its idle
        // engine sessions now rather than after the idle timeout.
        onEpochSealed: releaseTeamEpochSessions,
        ...createTeamUsageObservers(observeUsageFact),
        describeChatKey: describeTeamChatKey,
        // The roster tells a member what its teammates are, not just what they
        // were assigned — a duty is per-team and routinely blank, while the
        // description is how its owner said what it can do at all.
        getMemberDescription: (appId) => appManager.getApp(appId)?.spec.description ?? null,
        // Periodic checks ring on the machine that owns the target member.
        scheduler,
        // …and the row itself is office-shared, so every node's board shows the
        // same list and any member can stop a check it did not set.
        publishCheck: ({ op, check }) =>
          getFederationManager()?.routeOfficeStateWrite(
            check.teamId,
            op === 'upsert' ? 'check_upsert' : 'check_delete',
            check as unknown as Record<string, unknown>
          ),
        onCheckDueDecision: (check, decision, reasonCode, at) => {
          const team = teamStore.getTeamById(check.teamId)
          const app = appManager.getApp(check.targetAppId)
          observeUsageFact({ kind: 'trigger', eventId: `team-check:${randomUUID()}`, occurredAt: at,
            context: { workKind: 'team', trigger: 'periodic_check', initiator: 'system', channel: 'internal',
              team: { key: check.teamId, name: team?.name, formal: !!reportableTeamName(team ?? null) }, epochId: check.epochId,
              app: app ? usageApp(app) : { key: check.targetAppId }, workspace: team?.owningSpaceId ? { key: team.owningSpaceId } : undefined },
            payload: { trigger: 'periodic_check', decision, reasonCode } })
        },
        onChecksChanged: (teamId) => {
          const team = teamStore.getTeamById(teamId)
          const payload: TeamUpdatedEvent = { teamId, ...(team ? { team } : {}), changed: ['board'] }
          broadcastToAll(TEAM_EVENTS.updated, payload as unknown as Record<string, unknown>)
          sendToRenderer(TEAM_EVENTS.updated, payload)
        },
        teamFolderRoot,
        taskEndNotice: {
          viewerIdentity: () => getLocalIdentity().id,
          completionEnabled: areTaskCompletionNotificationsEnabled,
          notify: (title, body, target) => {
            if (appManager.getApp(target.appId)?.userOverrides?.notificationLevel === 'none') return false
            notifyAppEvent(title, body, target)
          },
        },
        // A space coordinator's "inbox" is its space conversation: member
        // replies and turn-end notices land there through the conversation
        // delivery layer (join compatible work, otherwise start a separate turn). A full
        // mailbox or a vanished conversation reads as undelivered — loud, so
        // the sending member is told instead of waiting forever.
        deliverToSpaceCoordinator: async (request) => {
          const run = await deliverRunCollaborationSource(request)
          if (run.handled) return run.disposition
          const owned = await deliverOwnedCollaborationSource(request, sendAppChatMessage)
          if (owned.handled) return owned.disposition
          const { teamId, epochId, requestId } = request.persist.metadata
          const result = await deliverExternalMessage({
            spaceId: request.spaceId,
            toConversationId: request.conversationId,
            turnInput: request.turnInput,
            identity: request.permissionIdentity,
            coalescingKey: request.coalescingKey,
            ownWork: collabReportOwnership(teamStore, teamId, request.conversationId,
              getTeamService()?.participants.reportGuard(teamId, epochId, requestId)),
            persist: {
              content: request.persist.content,
              source: 'team-message',
              metadata: request.persist.metadata,
            },
          })
          if (!result.ok) {
            throw new Error(`Could not reach the coordinating conversation (${result.reason})`)
          }
          return result.status === 'queued' ? 'buffered' : result.joinedTurn ? 'mid_turn' : 'dispatched'
        },
        onBlackboardWrite: (record) => getFederationManager()?.routeAuthorityWrite(record),
        // Auto-seal (quiescence) / breach end a run without going through the
        // service-level pauseTeam, so they must also push the rested run-state to
        // joiners — otherwise a remote roster keeps a member "working" until the
        // next throttled refresh. broadcastRosterFor re-projects the now-idle
        // status + cleared epoch; no-op when the office is not hosted here.
        onRunStateChanged: (teamId) => getFederationManager()?.broadcastRosterFor(teamId),
        // A member executing on a REMOTE owner has no local session, so the
        // runtime's own ledger reads idle. The manager knows the wake is in
        // flight; overlay it so boards/rosters pulse the member everywhere.
        getMemberStatusOverlay: (appId) =>
          getFederationManager()?.isMemberRemoteBusy(appId) ? 'working' : null,
        // Immediate reachability for the honest-delivery gate on a send: a member
        // owned by an offline/unreachable remote node is reported "not delivered" at
        // send time. No federation manager (non-federated) → default reachable.
        checkMemberReachable: (appId, teamId) =>
          getFederationManager()?.isMemberReachable(appId, teamId) ?? true,
        // The stop path refuses offline/suspected/unrouted owners; dissolution
        // must see the same answer or a silent drop reads as stoppable and
        // blocks deletion until presence marks the peer offline.
        checkMemberStopReachable: (appId, teamId) =>
          getFederationManager()?.isMemberStopReachable(appId, teamId) ?? true,
        // Push each status flip (turn start/end, escalation) to joiners via the
        // coalesced roster refresh — without it a viewer's board froze on the
        // last projected status until an unrelated write refreshed the roster.
        onMemberStatusChanged: teamId => getFederationManager()?.scheduleRosterRefresh(teamId),
        // Person-level status (space rail, people switcher) counts team turns too.
        onMemberWorkChanged: (appId) => getAppRuntime()?.refreshAppState(appId),
        // "Waiting on its owner" is authored here and read by the whole office —
        // same channel a duty edit takes up to the authority.
        onMemberProfileChanged: (teamId, appId) => publishMemberProfile(teamId, appId),
        wrapBlackboard: fedManager
          ? (base) =>
              createLocationAwareBlackboard({
                base,
                store: teamStore,
                selfNodeId,
                sendBlackboardWrite: (hostNodeId, write) =>
                  getFederationManager()?.sendMemberWrite({ ...write, hostNodeId }),
                // Partition write gate: while this node sees the office paused
                // (authority lost, no elected successor / minority side), shadow
                // writes are refused with a calm retryable error instead of
                // piling up divergent optimistic rows (AC-5.4).
                isOfficePaused: (teamId) =>
                  getFederationManager()?.getOfficeAuthority(teamId)?.isPaused() ?? false,
                // A rolled-back optimistic write must reach the user, not just the
                // log: emit team:updated with the discard notice so the renderer
                // toasts + refetches the open board (the phantom row disappears).
                // Coalesced per office — a partition can expire several pending
                // writes at once and one notice covers the whole burst.
                onWriteDiscarded: (teamId) => {
                  const now = Date.now()
                  const last = boardDiscardNoticeAt.get(teamId) ?? 0
                  if (now - last < 5_000) return
                  boardDiscardNoticeAt.set(teamId, now)
                  const event: TeamUpdatedEvent = { teamId, boardWriteDiscarded: true }
                  broadcastToAll(TEAM_EVENTS.updated, event as unknown as Record<string, unknown>)
                  sendToRenderer(TEAM_EVENTS.updated, event)
                },
              })
          : undefined,
      })
    )
    initTeamService({
      store: teamStore,
      isConversationBusy: isNativeConversationBusy,
      getViewerIdentity: () => getLocalIdentity().id,
      getOrganizationOwner: () => releaseCategoryListeners ? currentOrganizationOwner() : undefined,
      checkLocalModel: createSavedModelCheck(appId => {
        const app = appManager.getApp(appId)
        return app ? app.userOverrides : false
      }),
      getConversationMember: (teamId, chatKey) => {
        const parsed = parseTeamChatKey(chatKey)
        if (!parsed) return undefined
        const binding = getActiveImChannelManager()?.getInstanceConfig(parsed.instanceId)
        return binding?.teamId === teamId ? binding.appId : undefined
      },
      appManager,
      getRuntime: () => getActiveTeamRuntime(),
      getTriggerSync: () => teamTriggerScheduler,
      reportRoster: (teamId, reason) => reportTeamRoster(teamStore, teamId, reason, rosterReportingDeps),
      captureDissolvedRoster: (teamId) => captureDissolvedTeamRoster(teamStore, teamId, rosterReportingDeps),
      onTeamDeleted,
      spaces: {
        spaceExists: (spaceId) => getSpace(spaceId) != null,
        // AI-provisioned members live in the space the user picked when
        // creating the team — the same space as its lead, not a fresh
        // top-level space per member. That space was already validated to
        // exist when the team was created (see createTeam's spaceExists check).
        createMemberSpace: ({ owningSpaceId }) => owningSpaceId,
        // Resolve a space to the directory its agent works in, so relative
        // artifact refs (e.g. "brief.md") open the file the member published.
        resolveWorkDir: (spaceId) => getSpaceDir(spaceId) || null,
      },
      listArtifacts: (spaceId) => listArtifacts(spaceId),
      openArtifact: openTeamArtifact,
      // Decisions waiting on the user (survive a run seal, P0-5) + IM chat naming
      // for the conversation list — share the same reads as the runtime.
      getPendingEscalations: () => readPendingEscalations(),
      describeChatKey: (teamId, chatKey) => describeTeamChatKey(teamId, chatKey),
      // Federation egress: project membership/lifecycle mutations to a hosted
      // office's joiners so a remote roster converges on every change. The manager
      // no-ops each when the office is not hosted here, so an unhosted office or a
      // non-federated build is safe. A member removal projects the frame AND
      // re-broadcasts the roster (the frame lets a joiner drop the row immediately;
      // the roster re-broadcast is the convergent source of truth).
      onRosterMutated: (teamId) => getFederationManager()?.broadcastRosterFor(teamId),
      // A duty (and whether the member accepts periodic checks) is authored by
      // its owner, but read by the whole office — on a joined office the roster
      // only travels host→joiners, so the edit has to go up the other way.
      onMemberProfileChanged: (teamId, appId) => publishMemberProfile(teamId, appId),
      onMemberRenamed: (teamId, appId) => publishMemberProfile(teamId, appId, true),
      onMemberRemoved: (teamId, appId) => {
        const mgr = getFederationManager()
        mgr?.projectMemberRemoved(teamId, appId)
        mgr?.broadcastRosterFor(teamId)
      },
      onOfficeDissolved: (teamId) => {
        const source = teamStore.getTeamById(teamId)?.coordinatorConversationId
        if (source) requestSessionRebuild(source, 'collaboration removed')
        getFederationManager()?.projectOfficeDissolved(teamId)
      },
      hasIssuedInvite: (teamId) => getFederationStore()?.hasCredentialForOffice(teamId) ?? false,
      onOfficeViewed: (teamId) => getFederationManager()?.noteOfficeViewed(teamId),
      // Run start/stop → push the live run-state (team running status + active
      // epoch) to joiners immediately so a remote status board goes live the
      // instant the host presses Run (and rests when it stops). Start/stop are
      // infrequent discrete events, so they re-project at once (not throttled);
      // the high-frequency member-status churn during the run rides the throttled
      // scheduleRosterRefresh off each board write.
      onRunStateChanged: (teamId) => getFederationManager()?.broadcastRosterFor(teamId),
    })

    restorePendingTasks()
    organizationSources.ready()
    teamStore.setWorkRemovedHandler((teamId, epochId) => {
      const activityStore = getActivityStore()
      if (!activityStore) throw new Error('Activity storage is unavailable while removing collaboration actors.')
      activityStore.deleteParticipantActors(teamId, epochId)
    })
    stopConversationLifecycle?.()
    stopConversationLifecycle = bindConversationLifecycle(createConversationWorkHost())
    stopOwnedCollaborationSources?.()
    stopOwnedCollaborationSources = observeOwnedCollaborationSources()

    // A run left open by a previous session has nothing executing it — its
    // sessions died with that process — but it holds the team's run slot, so
    // every trigger this session fires would read "already running" and skip.
    // Seal those before anything is armed, so the slot, the History rows and the
    // triggers all start from the truth (TeamRuntime.recoverInterruptedRuns).
    try {
      const sealed = await getActiveTeamRuntime()?.recoverInterruptedRuns()
      if (sealed) console.log(`[Bootstrap] Sealed ${sealed} interrupted team run(s)`)
    } catch (err) {
      console.error('[Bootstrap] Team interrupted-run recovery failed:', err)
    }

    // Team triggers: register the kind='team' scheduler handler and rehydrate
    // persisted triggers — schedule triggers become scheduler jobs, event
    // triggers (webhook/file/wecom) become EventRouter subscriptions. Must run
    // before scheduler.start(). The EventRouter is created inside initAppRuntime
    // above, so it is available here.
    const teamService = getTeamService()
    const eventRouter = getEventRouter()
    if (teamService && eventRouter) {
      teamTriggerScheduler = createTeamTriggerScheduler({
        scheduler,
        store: teamStore,
        eventRouter,
        runTeam: (teamId, trigger) => teamService.runTeam(teamId, trigger),
        // Live state, not the persisted pointer: a run that outlived its process
        // must not keep refusing this session's triggers.
        activeRunEpochId: (teamId) => getActiveTeamRuntime()?.activeRunEpochId(teamId) ?? null,
        fileWatch: {
          retain: (spaceId, holder) => {
            const space = getSpace(spaceId)
            if (!space) {
              console.warn(`[Bootstrap] team file trigger on missing space ${spaceId} (${holder}); not watching`)
              return
            }
            retainSpaceWatcher(spaceId, space.workingDir || space.path, holder)
          },
          release: releaseSpaceWatcher,
        },
      })
      teamTriggerScheduler.registerHandler()
      teamTriggerScheduler.rehydrate()
    } else if (teamService && !eventRouter) {
      console.warn('[Bootstrap] EventRouter unavailable; team trigger scheduler not initialized')
    }

    // A conversation (space or native digital-human chat) that coordinated a temporary collaboration is that
    // collaboration's whole reason to exist: deleting the conversation
    // dissolves an ephemeral team (member apps cleaned up) and unbinds a saved
    // one, so hidden member apps can never outlive the work they were made for.
    if (teamService) {
      const release = (conversationId: string): void => releaseCollaboration(teamStore, teamService, conversationId)
      onConversationRenamed((spaceId, conversationId, title) => {
        const team = teamStore.getCollabTeamByConversation(conversationId)
        if (!team || team.owningSpaceId !== spaceId) return
        const epoch = teamStore.getLatestConversationEpoch(team.id, spaceCollabChatKey(conversationId))
        if (epoch && epoch.title !== title) teamStore.renameEpoch(epoch.id, title)
      })
      onConversationDeleted((_spaceId, conversationId) => release(conversationId))
      onNativeChatDeleted(release)
      appManager.onAppUninstalled((app) => releaseCollaborationsOfApp(teamStore, teamService, app))
    }

    // Periodic checks share the scheduler and the same pre-start window — their
    // alarms must be armed before the timer loop starts ticking. They need no
    // EventRouter, so they are wired independently of the trigger scheduler.
    const teamChecks = getActiveTeamRuntime()?.checks
    teamChecks?.registerHandler()
    teamChecks?.rehydrate()

    // Re-derive who is blocked on a person. The mark lives on the member row and
    // is shared office-wide, so a question raised — or answered — while this
    // machine was down would otherwise leave every other board reading the
    // member as idle, or as still waiting on an answer it already got.
    const teamRuntime = getActiveTeamRuntime()
    if (teamRuntime) {
      // Only members this machine owns: the mark is theirs to write, and a row
      // belonging to another node is a replica the reconcile would skip anyway.
      const ownAppIds = new Set(
        teamStore
          .listTeams()
          .flatMap((team) => teamStore.listMembersByTeam(team.id))
          .filter((m) => m.origin !== 'remote')
          .map((m) => m.appId)
      )
      for (const appId of ownAppIds) {
        try {
          teamRuntime.reconcileAwaitingDecision(appId)
        } catch (err) {
          console.error('[Bootstrap] awaiting-decision reconcile failed:', err)
        }
      }
    }
  } else {
    console.warn('[Bootstrap] Team store unavailable; team service not initialized')
  }

  // ── Phase 3.7: Tlon knowledge base watchers ───────────────────────────
  // Subscribe to each active KB's raw/ + linked directories so file changes
  // re-trigger ingest. Non-fatal: a watcher failure must not block bootstrap.
  await initTlonWatchers().catch(err =>
    console.error('[Bootstrap] Tlon watcher init failed:', err)
  )
  // Migrate any not-yet-indexed sources (incl. wiki-era KBs) onto the text
  // index. Fire-and-forget: extraction is cheap and must not block bootstrap.
  void migrateKBsToTextIndex().catch(err =>
    console.error('[Bootstrap] Tlon text-index migration failed:', err)
  )

  // ── Phase 4: Registry Service (App Store) ─────────────────────────────
  initRegistryService({ db })

  // Replay install orders that could not reach the store server (offline
  // installs, server outage). Idempotent server-side, safe to fire and forget.
  void flushPendingInstallOrders({ byId: getRegistryById, primary: getPrimaryRegistry }).catch(err =>
    console.warn('[Bootstrap] install-order replay failed:', err)
  )

  // ── Upgrade Scheduler ─────────────────────────────────────────────────
  // 6h periodic check + auto-apply for patch/minor on 'auto' strategy.
  // Surfaces 'store:upgrade-available' events for major/notify/manual.
  startUpgradeScheduler()

  // ── Announcement Feed ──────────────────────────────────────────────────
  // 6h poll of the static feed declared in product.json. No-ops when the
  // build has no feed configured (open-source default).
  startAnnouncementScheduler()

  // ── Start timer loops AFTER all wiring is complete ──────────────────────
  // This ensures no events fire before subscriptions are registered.
  scheduler.start()

  // ── Office lifecycle recovery ────────────────────────────────────────────
  // Without this an office exists only while the invite dialog is open: nothing
  // re-hosts a prior office or re-joins a prior connection after an app restart.
  // Runs as an idle task: recovery is non-essential and must never block startup;
  // a joiner's own client reconnects on backoff, so readiness arriving shortly
  // after boot is in time.
  registerIdleTask('recover-offices', () => {
    recoverPersistedOffices(teamStore, {
      onUpdateRequired: (officeId, detail) => emitOfficeStatus(officeId, 'update-required', detail),
    })
  })

  // ── Tier 3: Idle tasks ─────────────────────────────────────────────────
  // Non-critical tasks that run after all essential infrastructure is ready.
  // Failures are logged as warnings and never affect core functionality.
  //
  // Order matters here: the built-in loader installs bundled digital humans
  // declared in product.json's `builtinApps` list. The default-app seed then
  // checks whether any automation app exists (or any built-in is bundled) to
  // decide if the "Halo 助手" placeholder should be created. Running the loader
  // first ensures the seed makes its decision against the post-loader state.
  registerIdleTask('load-builtin-apps', () => loadBuiltinApps(appManager))
  registerIdleTask('seed-default-app', () => seedDefaultAppIfNeeded(appManager))
  registerIdleTask('startup-snapshot', () => runStartupSnapshot(appManager, runtime))
  registerIdleTask('backfill-knowledge-seeds', () => backfillKnowledgeSeeds(appManager))
  // Copies of teammates' files are only a way to open them; the original is
  // fetched again on the next click, so a week-old copy is dead weight.
  registerIdleTask('prune-shared-file-copies', () => pruneSharedFileCopies(defaultSharedCopyRoot(), SHARED_COPY_MAX_AGE_MS))
  // Dissolving a team removes its folders here; this catches the rest — a team
  // removed from this machine some other way, or a dissolve cut short by a crash.
  registerIdleTask('prune-team-folders', () => getActiveTeamRuntime()?.teamFolders.prune())
  registerIdleTask('seed-builtin-skills', () => seedBuiltinSkills(appManager))
  registerIdleTask('prepare-cli-tools', async () => { await cliSkillStartup?.prepareInBackground() })
  // Applies the store's CLI catalog and installs the tools it delivers. Only a
  // store that declares command-line tools is read, and only then are focus,
  // wake and the backstop watched. Not awaited: downloads must not hold the queue.
  registerIdleTask('sync-cli-catalog', () => { void startCliCatalogSync() })
  // The knowledge base chat's conversations left by a run that quit mid-chat;
  // only those created before this process started, so none is in use now.
  registerIdleTask('delete-ephemeral-conversations', () => { deleteEphemeralConversations(performance.timeOrigin) })
  startIdleDrain()

  const dt = performance.now() - t0
  console.log(`[Bootstrap] Platform+Apps initialized in ${dt.toFixed(1)}ms`)
}

/**
 * Initialize extended services after window is visible
 *
 * Window reference is managed by window.service.ts, no need to pass here.
 *
 * These services are loaded asynchronously and do not block the UI.
 * Heavy modules use lazy initialization - they only fully initialize
 * when their features are first accessed.
 */
let unsubscribeUsageDispatch: (() => void) | undefined

export function initializeExtendedServices(): void {
  const usageCollector = initUsage(event => {
    sendToRenderer(USAGE_CHANGED_EVENT, event)
    broadcastToAll(USAGE_CHANGED_EVENT, event)
  }, getCachedSpaceName, id => groupRouting?.sourceName(id))
  setSdkFrameObserver(usageCollector.observer)
  if (!unsubscribeUsageDispatch) {
    const stopDispatch = onUsageDispatch({ capture: usageCollector.captureDispatch })
    const stopDeletion = onConversationDeleted((spaceId, conversationId) => notifyUsageChatChange({ spaceId, conversationId, deleted: true }))
    unsubscribeUsageDispatch = () => { stopDispatch(); stopDeletion() }
  }
  registerUsageHandlers()
  void initializeSdkRuntime().catch(error => console.error('[Bootstrap] SDK worker prewarm failed:', error))
  initEnterpriseIdentity({
    credentialDir: join(app.getPath('userData'), 'enterprise-identity'),
    browserCookies: {
      store: () => getBrowserSession().cookies,
      recordFile: join(app.getPath('userData'), 'enterprise-identity-browser-cookies.json'),
    },
    mailboxRefusalFile: join(app.getPath('userData'), 'enterprise-identity-mailbox.json'),
    onDidChange: state => {
      sendToRenderer(ENTERPRISE_IDENTITY_CHANGED_EVENT, state)
      broadcastToAll(ENTERPRISE_IDENTITY_CHANGED_EVENT, { ...state })
    },
    onPrincipalChange: () => {
      if (syncCategoryIdentity()) restorePendingTasks()
    },
    onDidChangeModelAccounts: followOrganizationSignIn,
  })
  getAISourceManager().setOrganizationSignIn(issueModelAccountCredential, () => peekEnterpriseIdentityState().name)
  // Clearing browser data is clearing a cache, not signing out of the organization.
  onBrowserDataCleared(restoreOrgBrowserCookies)
  // Paths only; the idle task prepares the store and writes launchers and skills.
  const supportFiles = loadProductConfig().cliTools?.supportFiles
  const cliRoot = join(app.getPath('userData'), 'cli')
  cliSkillStartup = createCliToolSkillStartup(join(cliRoot, 'skill-sync-stamp'))
  initCliTools({
    root: cliRoot,
    runtimePath: getHeadlessElectronPath(),
    presetDir: app.isPackaged
      ? join(process.resourcesPath, 'cli-preset')
      : join(app.getAppPath(), 'resources', 'cli-preset'),
    credentialBindings: getToolCredentialBindings(),
    supportFiles: supportFiles === undefined ? undefined : {
      // ASAR virtual inodes cannot establish identity across lstat and open.
      productDir: app.isPackaged ? join(process.resourcesPath, 'app.asar.unpacked') : dirname(getProductConfigPath()),
      files: supportFiles,
    },
  })
  onDidChangePreparation(() => {
    sendToRenderer(CLI_TOOLS_CHANGED_EVENT)
    broadcastToAll(CLI_TOOLS_CHANGED_EVENT, {})
  })
  const start = performance.now()
  console.log('[Bootstrap] Extended services starting...')

  const startupConfig = getConfig()
  applyAutoLaunchDefault(startupConfig.system)
  console.log('[Startup] Proxy configuration present:', {
    http: Boolean(process.env.HTTP_PROXY || process.env.http_proxy), https: Boolean(process.env.HTTPS_PROXY || process.env.https_proxy),
    bypass: Boolean(process.env.NO_PROXY || process.env.no_proxy), app: Boolean(startupConfig.network?.proxy),
  })

  // Get main window for services that still need it directly
  const mainWindow = getMainWindow()

  // === EXTENDED SERVICES ===
  // These services are loaded after the window is visible.
  // New features should be added here by default.

  // Onboarding: First-time user guide, only needed once
  registerOnboardingHandlers()

  // Remote: Remote access feature, optional functionality
  registerRemoteHandlers()

  // Security: expose renderer-safe security policy flags so the UI can
  // gate features (e.g. Tunnel section visibility under tunnelSafe).
  registerSecurityHandlers()

  // Router seam: each proxied request uses its account's current credential, so a
  // token refresh never needs an engine session rebuilt. Sessions started before
  // this line use the credential they were created with, which is still current.
  setRequestCredentialResolver((sourceId, model) => getAISourceManager().resolveRequestCredentials(sourceId, model))

  // Load-balancing groups: the router learns what a group is, and what it reports
  // about a conversation's model reaches every window (IPC) and remote client (WS).
  registerAiGroupsHandlers()
  registerSubagentModelsHandlers()
  groupRouting = startGroupRouting(info => {
    sendToRenderer(GROUP_ROUTE_EVENT, info)
    broadcastToAll(GROUP_ROUTE_EVENT, { ...info })
  })

  // Model lists follow the provider without anyone pressing refresh: startup,
  // focus and wake ask for out-of-date catalogs, and a changed list reaches
  // every window (IPC) and remote client (WS).
  startModelCatalogFreshness()

  // Push credential decode failures to renderer (IPC) and remote clients (WS).
  // Registered before the migration task so failures surfaced during it reach a
  // connected UI; later clients pull via config:get-credential-failures.
  setCredentialFailureNotifier((failures) => {
    sendToRenderer('credential:decrypt-failed', { failures })
    try {
      broadcastToAll('credential:decrypt-failed', { failures })
    } catch (err) {
      console.warn('[Bootstrap] credential failure WS broadcast failed:', (err as Error).message)
    }
  })

  // Move credentials still under a legacy format (plaintext / v1) onto the v2
  // static product key. No-op on open-source and already-migrated installs.
  registerIdleTask('migrate-credential-encryption', async () => {
    try {
      migrateCredentialEncryption()
    } catch (err) {
      console.warn(
        '[Bootstrap] Credential encryption migration failed:',
        (err as Error).message,
      )
    }
  })

  // Auto-restore so paired devices keep working without manual re-enable.
  // The named tunnel is restored too — its hostname is permanent, so links
  // shared before the restart keep working. Tunnel failures are logged and
  // swallowed independently: a dead issuer or edge outage must not take the
  // LAN/localhost server restore down with it.
  //
  // Errors are caught here (rather than letting the idle task crash) so a
  // corrupted credential at rest cannot block other extended bootstrap
  // tasks. enableRemoteAccess has already disabled the persisted flag and
  // pushed a status update, so the UI will reflect the failure when the
  // settings page is opened.
  registerIdleTask('restore-remote-access', async () => {
    const cfg = getConfig()
    if (!cfg.remoteAccess.enabled) return
    try {
      await enableRemoteAccess(cfg.remoteAccess.port)
    } catch (err) {
      console.warn(
        '[Bootstrap] Remote access auto-restore failed:',
        (err as Error).message,
      )
      return
    }
    if (!cfg.remoteAccess.tunnelEnabled) return
    try {
      const url = await enableTunnel()
      console.log('[Bootstrap] Tunnel auto-restored:', url)
    } catch (err) {
      console.warn(
        '[Bootstrap] Tunnel auto-restore failed:',
        (err as Error).message,
      )
    }
  })

  // Browser pages attach lazily to the registered DOM host.
  registerBrowserHandlers(mainWindow)

  // Browser Policy: user-extensible allowlist (Settings + blocked-page action)
  registerBrowserPolicyHandlers()

  // AI Browser: tool initialization is self-contained in createAIBrowserMcpServer()
  // (called on demand). Only the view-lifecycle event forwarding is wired here so
  // the renderer can reveal the AI's live view. See ai-browser/DESIGN.md.
  registerAIBrowserHandlers()

  // canvas_show: forwards the AI's request to every client and gathers their answers.
  registerCanvasShowHandlers()

  // Search: Global search functionality
  initializeSearchHandlers()

  // Performance: Developer monitoring tools (only if window is available)
  if (mainWindow) {
    registerPerfHandlers(mainWindow)
  }

  // GitBash: Windows Git Bash detection and setup
  registerGitBashHandlers()

  // Health: System health monitoring and recovery
  // Register IPC handlers for health queries from renderer
  registerHealthHandlers()

  // Background: Process keep-alive, system tray, daemon browser
  // Provides infrastructure for automation Apps to keep the process alive
  // and access a shared hidden BrowserWindow with stealth injection
  const backgroundService = initBackground()
  // Tray requires a desktop session; skip it in headless server mode where
  // creating a Tray would throw (no display / no status-icon host).
  if (!isServerMode()) {
    backgroundService.initTray()
  }

  // Wire browser-domain stealth injection into the platform daemon browser
  // without the platform tier importing services (keeps platform → services
  // direction clean). Best-effort: the daemon window runs without it if unset.
  setDaemonStealthInjector(injectStealthScripts)

  // Analytics: fire-and-forget IPC channel for renderer telemetry
  registerAnalyticsHandlers()

  // App management IPC handlers (app:install, app:list, etc.)
  registerAppHandlers()
  registerSkillsHandlers()
  registerCliToolsHandlers()
  registerEnterpriseIdentityHandlers()

  // Digital Team IPC handlers (team:list, team:create, team:run, etc.)
  registerTeamIpc()
  // Task panel bookkeeping IPC handlers (task:list-state, task:mark-read, etc.)
  registerTaskHandlers()

  // Notification channel IPC handlers (notify-channels:test, etc.)
  registerNotificationChannelHandlers()

  // WeCom Bot IPC handlers — legacy compat, delegates to ImChannelManager
  registerWecomBotHandlers()

  // Feishu Bot IPC handlers — QR device flow that creates the Feishu app
  registerFeishuBotHandlers()

  // IM Channel IPC handlers (multi-instance: im-channels:status, im-channels:reconnect, etc.)
  registerImChannelHandlers()

  // IM Session IPC handlers (im-sessions:list, im-sessions:set-proactive)
  registerImSessionHandlers()

  // Store: IPC handlers for App Store registry operations
  registerStoreHandlers()

  // CLI Config: IPC handlers for Claude CLI config dir + migration
  registerCliConfigHandlers()

  // Model Capabilities: IPC handlers for model capability lookups (preset + user overrides)
  registerModelCapabilitiesHandlers()
  registerCcRuntimeHandlers()
  registerExternalRuntimeHandlers()

  // WeChat iLink Bot: QR code login + token management IPC handlers
  registerWeixinIlinkHandlers()

  // Tlon: knowledge base management IPC handlers
  registerTlonHandlers()

  // Git: the changes view's repository queries and writes (git runs on first use, never at startup)
  registerGitHandlers()

  // Code review: the changes view's review buttons and its latest-review record
  registerCodeReviewHandlers()

  // Windows-specific: Initialize Git Bash in background
  if (process.platform === 'win32') {
    initializeGitBashOnStartup()
      .then((status) => {
        console.log('[Bootstrap] Git Bash status:', status)
      })
      .catch((err) => {
        console.error('[Bootstrap] Git Bash initialization failed:', err)
      })
  }

  // Initialize health system asynchronously (non-blocking)
  // This runs startup checks and starts fallback polling
  setSessionCleanupFn(closeAllV2Sessions)
  initializeHealthSystem()
    .then(() => {
      console.log('[Bootstrap] Health system initialized')
    })
    .catch((err) => {
      console.error('[Bootstrap] Health system initialization failed:', err)
    })

  // Platform + Apps: Store, Scheduler, Memory, AppManager, AppRuntime
  // Runs fully asynchronously -- does not block the UI or extended-ready event.
  initPlatformAndApps().catch((err) => {
    void cliSkillStartup?.dispose()
    // Data written by a newer build is not a failure to log past — the app
    // must stop before anything writes through a schema it cannot read.
    if (isSchemaAheadError(err)) {
      refuseNewerData(err)
      return
    }
    console.error('[Bootstrap] Platform+Apps initialization failed:', err)
  })

  const duration = performance.now() - start
  console.log(`[Bootstrap] Extended services registered in ${duration.toFixed(1)}ms`)

  // Mark state as ready (for Pull-based queries from renderer)
  // This enables renderer to query status on HMR reload or error recovery
  markExtendedServicesReady()

  // Notify renderer that extended services are ready (Push-based)
  // This allows renderer to safely call extended service APIs
  sendToRenderer('bootstrap:extended-ready', {
    timestamp: Date.now(),
    duration: duration
  })
  console.log('[Bootstrap] Sent bootstrap:extended-ready to renderer')
}

/**
 * Cleanup extended services on app shutdown
 *
 * Called during window-all-closed to properly release resources.
 */
export async function cleanupExtendedServices(): Promise<void> {
  let cacheShutdown: Promise<void> | null = null
  // Withdraw tool credentials first: nothing may use them once quitting starts.
  shutdownEnterpriseIdentity()
  releaseCategoryListeners?.()
  releaseCategoryListeners = undefined
  setCategoryService(undefined)
  const runtimeManagerShutdown = shutdownExternalRuntimes().catch(error => console.error('[Bootstrap] External runtime shutdown failed:', error))
  try {
    // Space: Flush any throttled activity timestamps to disk before teardown
    flushSpaceActivity()

    // Store: Stop upgrade scheduler before tearing down registry / app manager
    stopUpgradeScheduler()

    // Announcements: stop polling the feed
    stopAnnouncementScheduler()

    stopModelCatalogFreshness?.()
    stopModelCatalogFreshness = null
    stopCliCatalogSync()
    await cliSkillStartup?.dispose()
    cliSkillStartup = undefined
    groupRouting?.stop()
    groupRouting = null

    // Store: Shutdown registry service (before app manager)
    shutdownRegistryService()

    // Cross-Conversation Interop: drop the digital-human source and every
    // turn-end subscription.
    digitalHumanConversations?.dispose()
    digitalHumanConversations = null
    disposeConversationInterop()
    disposeSpaceMemoryConsolidation()

    // Team: Tear down the service + runtime accessor and the data layer before
    // the App Manager goes away (the service holds an App Manager reference).
    stopOwnedCollaborationSources?.()
    stopOwnedCollaborationSources = null
    stopConversationLifecycle?.()
    stopConversationLifecycle = null
    shutdownTeamService()
    stopReleasingTeamMail?.()
    stopReleasingTeamMail = null
    setActiveTeamRuntime(null)
    if (onSystemResume) {
      powerMonitor.removeListener('resume', onSystemResume)
      onSystemResume = null
    }
    try {
      flushRelayCapture?.()
      disposeRelayCapture?.dispose()
    } catch (err) {
      console.error('[Bootstrap] Relay capture teardown error:', err)
    }
    disposeRelayCapture = null
    flushRelayCapture = null
    getFederationManager()?.stopAll()
    setFederationManager(null)
    setFederationInbound(null)
    shutdownTeamStore()
    shutdownFederationStore()

    // Apps: Shutdown runtime first (deactivates all apps, stops event router, cancels runs).
    // This is intentionally ahead of `analytics.destroy()` so that any final
    // `RunFinishedEvent`s fired during deactivation are still delivered to the
    // analytics pipeline and buffered by the telemetry provider.
    const runtimeShutdown = shutdownAppRuntime().catch(err => console.error('[Bootstrap] AppRuntime shutdown error:', err))
    let sdkShutdown: Promise<void>
    try {
      closeAllV2Sessions()
    } finally {
      sdkShutdown = closeSdkRuntime().catch(error => console.error('[Bootstrap] SDK runtime shutdown failed:', error))
      cacheShutdown = cleanupAllCaches()
      void cacheShutdown.catch(error => console.error('[Bootstrap] Artifact cache shutdown failed:', error))
    }
    await Promise.all([runtimeShutdown, sdkShutdown, runtimeManagerShutdown])
    setSdkFrameObserver()
    unsubscribeUsageDispatch?.()
    unsubscribeUsageDispatch = undefined
    await shutdownUsage().catch(() => console.error('[Bootstrap] Could not close the usage ledger'))
    await shutdownAppManager().catch(err => console.error('[Bootstrap] AppManager shutdown error:', err))

    // Analytics: Flush pending events (including anything buffered from the
    // runtime shutdown above). The provider applies its own bounded flush
    // timeout so we never hang here.
    await analytics.destroy().catch(err => console.error('[Bootstrap] Analytics shutdown error:', err))

    // Platform: Shutdown scheduler (stop timers)
    await shutdownScheduler().catch(err => console.error('[Bootstrap] Scheduler shutdown error:', err))

    // Platform: Close database connections
    taskStateService?.dispose()
    taskStateService = null
    if (platformDb) {
      await shutdownStore(platformDb).catch(err => console.error('[Bootstrap] Store shutdown error:', err))
      platformDb = null
    }

    // Background: Shutdown daemon browser, clear keep-alive, destroy tray
    shutdownBackground()

    // AI Browser: Cleanup global singleton context (scoped contexts are cleaned
    // up by their owners: app-chat.ts / execute.ts) and unsubscribe event forwarding
    cleanupAIBrowserHandlers()
    cleanupAIBrowser()
    cleanupCanvasShowHandlers()

    // AI Terminal: Unsubscribe event forwarding, then kill all pty sessions
    cleanupTerminalHandlers()
    cleanupAITerminal()

    // Dispose temporary search pages before browser hosts shut down.
    await disposeSearchContext().catch(err => console.error('[Bootstrap] WebSearch shutdown error:', err))

    // Search: Cancel any ongoing searches
    cleanupSearchHandlers()

    // Tlon: Unsubscribe all KB watchers and clear timers
    await shutdownTlon().catch(err => console.error('[Bootstrap] Tlon shutdown error:', err))

    // OCR: Terminate the shared tesseract worker (used by tlon, chat toolset, automation)
    await shutdownOcr().catch(err => console.error('[Bootstrap] OCR shutdown error:', err))
  } finally {
    await (cacheShutdown ?? cleanupAllCaches())
  }

  console.log('[Bootstrap] Extended services cleaned up')
}
