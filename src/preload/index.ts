import type { EngineId } from '../shared/types/engine'
/**		      	    				  	  	  	 		 		       	 	 	         	 	    					 
 * Preload Script - Exposes IPC to renderer
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { browserHostBridge } from './browser-host-bridge'
import type { BrowserHostBridge, BrowserPageGone, BrowserTabOpened } from '../shared/types/browser-host'
import type { RpcContract, RpcClient } from '../shared/rpc/define'
import type { CatalogModelCapability, ModelCapabilityOverride } from '../shared/types/model-capabilities'
import type { ReasoningEffortLevel } from '../shared/constants/reasoning-effort'
import type { AppChatInjectRequest, EscalationResponse } from '../shared/apps/app-types'
import type { UpdaterChannel, UpdaterStatusPayload } from '../shared/types/updater'
import type { GoalInput } from '../shared/types/goal'
import type { CanvasContext } from '../shared/types/canvas-context'
import type { ContentReference } from '../shared/types/content-reference'
import type { AgentInjectRequest, AgentInjectResult, AgentSendRequest } from '../shared/types/agent-send'
import type { Thought, TranscriptPage } from '../shared/types/transcript'
import type { ArtifactChangeBatchEvent, FileQueryResult, ResolvedArtifactPath } from '../shared/types/artifact'
import type { MemoryPressureEvent } from '../shared/types/memory-pressure'
import type { AIBrowserActiveView, AIBrowserConversationReleased, AIBrowserLivePage, AIBrowserOperating, AIBrowserPageOpened, AIBrowserStopResult, AIBrowserViewGone } from '../shared/types/ai-browser'
import type { CanvasShowReply, CanvasShowRequest } from '../shared/types/canvas-show'
import type { TerminalSnapshotEntry } from '../shared/types/terminal'
import type { MemorySettings, MemoryStatus } from '../shared/types/memory'
import type { SpaceDetailsRequestOptions } from '../shared/types/space'
import type { ModelCatalogChangedEvent } from '../shared/types/ai-sources'
import type { PickedLocalEntry } from '../shared/attached-paths'
import type { KBOptions as TlonKBOptions } from '../shared/types/tlon'
import type { ProxyRouteInfo } from '../shared/rpc/contracts/system.contract'
import type { ImChannelInstanceConfig, ImChannelInstancePatch } from '../shared/types/im-channel'
import { modelCapabilitiesRpc } from '../shared/rpc/contracts/model-capabilities.contract'
import { ccRuntimeRpc } from '../shared/rpc/contracts/cc-runtime.contract'
import { externalRuntimeRpc } from '../shared/rpc/contracts/external-runtime.contract'
import { onboardingRpc } from '../shared/rpc/contracts/onboarding.contract'
import { securityRpc } from '../shared/rpc/contracts/security.contract'
import { perfRpc } from '../shared/rpc/contracts/perf.contract'
import { notificationChannelsRpc } from '../shared/rpc/contracts/notification-channels.contract'
import { imSessionsRpc } from '../shared/rpc/contracts/im-sessions.contract'
import { cliConfigRpc } from '../shared/rpc/contracts/cli-config.contract'
import { imChannelsRpc } from '../shared/rpc/contracts/im-channels.contract'
import { weixinIlinkRpc } from '../shared/rpc/contracts/weixin-ilink.contract'
import { conversationRpc } from '../shared/rpc/contracts/conversation.contract'
import type { CategoryEvent } from '../shared/types/conversation-categories'
import { tlonRpc } from '../shared/rpc/contracts/tlon.contract'
import { spaceRpc } from '../shared/rpc/contracts/space.contract'
import { storeRpc } from '../shared/rpc/contracts/store.contract'
import { remoteRpc } from '../shared/rpc/contracts/remote.contract'
import { authRpc } from '../shared/rpc/contracts/auth.contract'
import { systemRpc } from '../shared/rpc/contracts/system.contract'
import { healthRpc } from '../shared/rpc/contracts/health.contract'
import { canvasPreviewRpc } from '../shared/rpc/contracts/canvas-preview.contract'
import { gitRpc } from '../shared/rpc/contracts/git.contract'
import { browserRpc } from '../shared/rpc/contracts/browser.contract'
import { codeReviewRpc } from '../shared/rpc/contracts/code-review.contract'
import { usageRpc } from '../shared/rpc/contracts/usage.contract'
import { USAGE_CHANGED_EVENT, type UsageChange } from '../shared/types/usage'
import { configRpc } from '../shared/rpc/contracts/config.contract'
import { aiGroupsRpc } from '../shared/rpc/contracts/ai-groups.contract'
import { subagentModelsRpc } from '../shared/rpc/contracts/subagent-models.contract'
import type { SubagentModelsChangedEvent } from '../shared/types/subagent-models'
import { GROUP_ROUTE_EVENT, type GroupRouteInfo } from '../shared/types/ai-groups-runtime'
import { agentRpc } from '../shared/rpc/contracts/agent.contract'
import { terminalRpc } from '../shared/rpc/contracts/terminal.contract'
import { artifactRpc } from '../shared/rpc/contracts/artifact.contract'
import { searchRpc } from '../shared/rpc/contracts/search.contract'
import { wecomBotRpc } from '../shared/rpc/contracts/wecom-bot.contract'
import { feishuBotRpc } from '../shared/rpc/contracts/feishu-bot.contract'
import { gitBashRpc } from '../shared/rpc/contracts/git-bash.contract'
import { appRpc } from '../shared/rpc/contracts/app.contract'
import { skillsRpc } from '../shared/rpc/contracts/skills.contract'
import { CLI_TOOLS_CHANGED_EVENT, cliToolsRpc } from '../shared/rpc/contracts/cli-tools.contract'
import { ENTERPRISE_IDENTITY_CHANGED_EVENT, enterpriseIdentityRpc } from '../shared/rpc/contracts/enterprise-identity.contract'
import type { OrgSignInState } from '../shared/types/enterprise-identity'
import { TEAM_IPC, TEAM_EVENTS } from '../shared/apps/team-types'
import type {
  CreateTeamInput,
  TeamListNativeTasksInput,
  TeamNativeTaskPage,
  UpdateTeamInput,
  TeamMemberInput,
  UpdateTeamMemberInput,
  TeamEdge,
  ProposedMember,
  TeamRunTrigger,
  TeamRunResult,
  EpochRoster,
  TeamTriggerInput,
} from '../shared/apps/team-types'
import { taskRpc } from '../shared/rpc/contracts/task.contract'
import type {
  HealthStatusResponse,
  HealthStateResponse,
  HealthRecoveryResponse,
  HealthReportResponse,
  HealthExportResponse,
  HealthCheckResponse,
  ImageAttachment
} from '../shared/types'
import type { NotifyChannelsProductConfig } from '../shared/types/notification-channels'
import type { StoreInstallProgress, StoreCapabilities, CategoryTaxonomy, DiscoverLayout, ResolvedDiscover, MyPublication, StoreCollection, StoreSignInStatus, SkillDepInspection, CliCatalog, CliCatalogTool, CliCatalogSyncResult } from '../shared/store/store-types'
import type { AppType, AppSpec } from '../shared/apps/spec-types'

type GitRpcClient = RpcClient<typeof gitRpc>
type CodeReviewRpcClient = RpcClient<typeof codeReviewRpc>
type AuthRpcClient = RpcClient<typeof authRpc>
type SkillsRpcClient = RpcClient<typeof skillsRpc>
type CliToolsRpcClient = RpcClient<typeof cliToolsRpc>
type EnterpriseIdentityRpcClient = RpcClient<typeof enterpriseIdentityRpc>

// Seed --display-scale before the renderer's first paint. The main process
// passes the persisted scale via additionalArguments at window creation;
// waiting for the async display:get-scale IPC instead would leave the native
// window-chrome inset compensation wrong for one visible frame.
{
  const arg = process.argv.find((a) => a.startsWith('--halo-display-scale='))
  const scale = arg ? Number(arg.slice(arg.indexOf('=') + 1)) : NaN
  if (Number.isFinite(scale) && scale > 0) {
    const seed = () => document.documentElement.style.setProperty('--display-scale', String(scale))
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', seed, { once: true })
    } else {
      seed()
    }
  }
}

// The theme saved in config, passed by the main process at window creation.
// index.html's anti-flash script boots the first frame in it; its own copy in
// localStorage can lag behind config, e.g. after a reinstall.
{
  const arg = process.argv.find((a) => a.startsWith('--halo-boot-theme='))
  const theme = arg?.slice(arg.indexOf('=') + 1)
  if (theme === 'light' || theme === 'dark' || theme === 'system') {
    contextBridge.exposeInMainWorld('haloBootTheme', theme)
  }
}

if (process.argv.includes('--halo-org-sign-in=1')) {
  contextBridge.exposeInMainWorld('haloOrgSignIn', true)
}

// The docs and feedback links this build declares in product.json, so even the
// crash screen can show them without waiting on IPC.
{
  const arg = process.argv.find((a) => a.startsWith('--halo-help-links='))
  if (arg) {
    try {
      const parsed = JSON.parse(decodeURIComponent(arg.slice(arg.indexOf('=') + 1))) as Record<string, unknown>
      const links: { docsUrl?: string; feedbackUrl?: string } = {}
      if (typeof parsed.docsUrl === 'string') links.docsUrl = parsed.docsUrl
      if (typeof parsed.feedbackUrl === 'string') links.feedbackUrl = parsed.feedbackUrl
      contextBridge.exposeInMainWorld('haloHelpLinks', links)
    } catch {
      // Malformed argument: keep the public defaults.
    }
  }
}

// Type definitions for exposed API
export interface HaloAPI extends BrowserHostBridge, RpcClient<typeof ccRuntimeRpc>, RpcClient<typeof externalRuntimeRpc>, RpcClient<typeof usageRpc> {
  onUsageChanged: (callback: (event: UsageChange) => void) => () => void
  // Generic Auth (provider-agnostic)
  authGetProviders: () => Promise<IpcResponse>
  authGetBuiltinProviders: () => Promise<IpcResponse>
  authStartLogin: AuthRpcClient['authStartLogin']
  authOpenLoginWindow: AuthRpcClient['authOpenLoginWindow']
  authCompleteLogin: AuthRpcClient['authCompleteLogin']
  authCancelLogin: AuthRpcClient['authCancelLogin']
  authRefreshToken: AuthRpcClient['authRefreshToken']
  authCheckToken: AuthRpcClient['authCheckToken']
  authLogout: AuthRpcClient['authLogout']
  authGetQuota: (sourceId: string) => Promise<IpcResponse>
  authDelegatedStatus: () => Promise<IpcResponse>
  authDelegatedActivate: () => Promise<IpcResponse>

  // Config
  getConfig: RpcClient<typeof configRpc>['getConfig']
  setConfig: (updates: Record<string, unknown>, snapshotEpoch?: number) => Promise<IpcResponse>
  getCredentialFailures: () => Promise<IpcResponse>
  getConfigReadFailure: () => Promise<IpcResponse>
  onCredentialDecryptFailed: (callback: (data: { failures: Array<{ path: string; label: string }> }) => void) => () => void
  validateApi: (apiKey: string, apiUrl: string, provider: string, model?: string) => Promise<IpcResponse>
  fetchModels: (apiKey: string, apiUrl: string, modelsPath?: string) => Promise<IpcResponse>
  refreshAISourcesConfig: () => Promise<IpcResponse>
  refreshStaleModelCatalogs: () => Promise<IpcResponse>
  onModelCatalogChanged: (callback: (data: ModelCatalogChangedEvent) => void) => () => void

  // CLI Config (Skills + MCP migration, config dir mode)
  cliConfigGetPaths: () => Promise<IpcResponse>
  cliConfigScanSkills: () => Promise<IpcResponse>
  cliConfigMigrateSkills: (actions: Array<{ name: string; action: 'skip' | 'overwrite' | 'rename' }>) => Promise<IpcResponse>
  cliConfigScanMcp: () => Promise<IpcResponse>
  cliConfigMigrateMcp: (actions: Array<{ name: string; action: 'skip' | 'overwrite' }>) => Promise<IpcResponse>
  cliConfigSetConfigDir: (mode: 'halo' | 'cc' | 'custom', customDir?: string) => Promise<IpcResponse>

  // AI Sources CRUD (atomic - backend reads from disk, never overwrites rotating tokens)
  aiSourcesSwitchSource: (sourceId: string) => Promise<IpcResponse>
  aiSourcesSetModel: (modelId: string) => Promise<IpcResponse>
  changeImageSettings: (change: import('../shared/image-sources').ImageSettingsChange) => Promise<IpcResponse>
  aiSourcesAddSource: (source: unknown) => Promise<IpcResponse>
  aiSourcesUpdateSource: (sourceId: string, updates: unknown) => Promise<IpcResponse>
  aiSourcesDeleteSource: (sourceId: string) => Promise<IpcResponse>
  aiSourcesConnectOrganizationAccount: (providerType: string) => Promise<IpcResponse>

  listSubagentModels: RpcClient<typeof subagentModelsRpc>['listSubagentModels']
  createSubagentModel: RpcClient<typeof subagentModelsRpc>['createSubagentModel']
  updateSubagentModel: RpcClient<typeof subagentModelsRpc>['updateSubagentModel']
  clearBuiltinSubagentModel: RpcClient<typeof subagentModelsRpc>['clearBuiltinSubagentModel']
  deleteSubagentModel: RpcClient<typeof subagentModelsRpc>['deleteSubagentModel']
  setSubagentModelSelectionMode: RpcClient<typeof subagentModelsRpc>['setSubagentModelSelectionMode']
  onSubagentModelsChanged: (callback: (data: SubagentModelsChangedEvent) => void) => () => void

  // Load-balancing groups
  aiGroupsCreate: RpcClient<typeof aiGroupsRpc>['aiGroupsCreate']
  aiGroupsUpdate: RpcClient<typeof aiGroupsRpc>['aiGroupsUpdate']
  aiGroupsDelete: RpcClient<typeof aiGroupsRpc>['aiGroupsDelete']
  aiGroupsHealth: RpcClient<typeof aiGroupsRpc>['aiGroupsHealth']
  aiGroupsReleaseRest: RpcClient<typeof aiGroupsRpc>['aiGroupsReleaseRest']
  aiGroupsRoutes: RpcClient<typeof aiGroupsRpc>['aiGroupsRoutes']
  onAIGroupRoute: (callback: (data: GroupRouteInfo) => void) => () => void

  // Space
  getHaloSpace: () => Promise<IpcResponse>
  listSpaces: () => Promise<IpcResponse>
  createSpace: (input: { name: string; icon: string; color?: string; customPath?: string }) => Promise<IpcResponse>
  deleteSpace: (spaceId: string) => Promise<IpcResponse>
  getSpace: (spaceId: string, options?: SpaceDetailsRequestOptions) => Promise<IpcResponse>
  openSpaceFolder: (spaceId: string) => Promise<IpcResponse>
  updateSpace: (spaceId: string, updates: { name?: string; icon?: string; color?: string }) => Promise<IpcResponse>
  setSpaceWorkingDir: (spaceId: string, workingDir: string) => Promise<IpcResponse>
  getDefaultSpacePath: () => Promise<IpcResponse>
  selectFolder: () => Promise<IpcResponse>
  updateSpacePreferences: (spaceId: string, preferences: {
    layout?: {
      artifactRailExpanded?: boolean
      chatWidth?: number
    }
    memory?: MemorySettings
  }) => Promise<IpcResponse>
  getSpacePreferences: (spaceId: string) => Promise<IpcResponse>
  getSpaceMemoryStatus: (spaceId: string) => Promise<IpcResponse<MemoryStatus>>
  consolidateSpaceMemory: (spaceId: string) => Promise<IpcResponse<{ started: boolean; reason?: string }>>
  reorderSpaces: (spaceIds: string[]) => Promise<IpcResponse>
  forgetSpace: (spaceId: string) => Promise<IpcResponse>

  // Conversation
  setCategoryViews: RpcClient<typeof conversationRpc>['setCategoryViews']
  getConversationCategories: RpcClient<typeof conversationRpc>['getConversationCategories']
  saveConversationCategories: RpcClient<typeof conversationRpc>['saveConversationCategories']
  onConversationCategoriesChanged: (callback: (event: CategoryEvent) => void) => () => void
  listConversations: (spaceId: string) => Promise<IpcResponse>
  createConversation: (spaceId: string, title?: string, reasoningEffort?: ReasoningEffortLevel, options?: { ephemeral?: boolean }) => Promise<IpcResponse>
  getConversation: (spaceId: string, conversationId: string, options?: { fromMessageId?: string }) => Promise<IpcResponse>
  updateConversation: (
    spaceId: string,
    conversationId: string,
    updates: Record<string, unknown>
  ) => Promise<IpcResponse>
  deleteConversation: (spaceId: string, conversationId: string) => Promise<IpcResponse>
  addMessage: (
    spaceId: string,
    conversationId: string,
    message: { role: string; content: string }
  ) => Promise<IpcResponse>
  updateLastMessage: (
    spaceId: string,
    conversationId: string,
    updates: Record<string, unknown>
  ) => Promise<IpcResponse>
  getMessageThoughts: (
    spaceId: string,
    conversationId: string,
    messageId: string
  ) => Promise<IpcResponse>
  toggleStarConversation: (
    spaceId: string,
    conversationId: string,
    starred: boolean
  ) => Promise<IpcResponse>

  // Agent
  sendMessage: (request: AgentSendRequest) => Promise<IpcResponse>
  stopGeneration: (conversationId?: string) => Promise<IpcResponse>
  approveTool: (conversationId: string) => Promise<IpcResponse>
  rejectTool: (conversationId: string) => Promise<IpcResponse>
  getSessionState: (conversationId: string) => Promise<IpcResponse>
  ensureSessionWarm: (spaceId: string, conversationId: string) => Promise<IpcResponse>
  testMcpConnections: () => Promise<{ success: boolean; servers: unknown[]; error?: string }>
  probeMcpApp: (appId: string) => Promise<{ success: boolean; result?: unknown; error?: string }>
  answerQuestion: (data: { conversationId: string; id: string; answers: Record<string, string> }) => Promise<IpcResponse>
  injectMessage: (data: AgentInjectRequest) => Promise<IpcResponse<AgentInjectResult>>
  getEngineCapabilities: (engineId?: EngineId) => Promise<IpcResponse>
  getEngineAvailability: () => Promise<IpcResponse>
  listToolsets: (data: { spaceId: string; conversationId: string }) => Promise<IpcResponse>
  openToolset: (data: { spaceId: string; conversationId: string; toolsetId: string }) => Promise<IpcResponse>
  closeToolset: (data: { spaceId: string; conversationId: string; toolsetId: string }) => Promise<IpcResponse>
  getGoal: (data: { spaceId: string; conversationId: string }) => Promise<IpcResponse>
  setGoal: (data: { spaceId: string; conversationId: string; goal: GoalInput | null }) => Promise<IpcResponse>

  // Terminal (derived from terminalRpc contract)
  listTerminals: () => Promise<IpcResponse<TerminalSnapshotEntry[]>>
  createTerminal: (data: { spaceId: string; shell?: string; cwd?: string; title?: string }) => Promise<IpcResponse>
  terminalInput: (data: { sessionId: string; data: string }) => Promise<IpcResponse>
  terminalResize: (data: { sessionId: string; cols: number; rows: number }) => Promise<IpcResponse>
  killTerminal: (data: { sessionId: string }) => Promise<IpcResponse>
  getTerminalReplay: (data: { sessionId: string }) => Promise<IpcResponse>
  terminalAttach: (data: { sessionId: string }) => Promise<IpcResponse>
  terminalDetach: (data: { sessionId: string }) => Promise<IpcResponse>
  terminalAck: (data: { sessionId: string; charCount: number }) => Promise<IpcResponse>
  onTerminalData: (callback: (data: unknown) => void) => () => void
  onTerminalLifecycle: (callback: (data: unknown) => void) => () => void

  // Event listeners
  onAgentMessage: (callback: (data: unknown) => void) => () => void
  onAgentInputArrived: (callback: (data: unknown) => void) => () => void
  onAgentInputStopped: (callback: (data: unknown) => void) => () => void
  onAgentToolCall: (callback: (data: unknown) => void) => () => void
  onAgentToolResult: (callback: (data: unknown) => void) => () => void
  onAgentError: (callback: (data: unknown) => void) => () => void
  onAgentComplete: (callback: (data: unknown) => void) => () => void
  onAgentThinking: (callback: (data: unknown) => void) => () => void
  onAgentThought: (callback: (data: unknown) => void) => () => void
  onAgentThoughtDelta: (callback: (data: unknown) => void) => () => void
  onAgentMcpStatus: (callback: (data: unknown) => void) => () => void
  onAgentCompact: (callback: (data: unknown) => void) => () => void
  onAgentAskQuestion: (callback: (data: unknown) => void) => () => void
  onAgentSessionInfo: (callback: (data: unknown) => void) => () => void
  onAgentTurnStart: (callback: (data: unknown) => void) => () => void
  onAgentGoalUpdated: (callback: (data: unknown) => void) => () => void
  onAgentApiRetry: (callback: (data: unknown) => void) => () => void
  onToolsetsChanged: (callback: (data: unknown) => void) => () => void
  onToolsetsRequested: (callback: (data: unknown) => void) => () => void

  // Tlon (knowledge base)
  tlonCreate: (input: { name: string; icon?: string; description?: string; linkedDirs?: Array<{ path: string; label: string }>; options?: TlonKBOptions }) => Promise<IpcResponse>
  tlonList: () => Promise<IpcResponse>
  tlonListForSpace: (spaceId: string) => Promise<IpcResponse>
  tlonGet: (kbId: string) => Promise<IpcResponse>
  tlonUpdate: (kbId: string, updates: { name?: string; icon?: string; description?: string; status?: string; options?: TlonKBOptions | null }) => Promise<IpcResponse>
  tlonSetGuestRead: (kbId: string, allow: boolean) => Promise<IpcResponse>
  tlonDelete: (kbId: string) => Promise<IpcResponse>
  tlonSetDefault: (kbId: string | null) => Promise<IpcResponse>
  tlonBindSpace: (kbId: string, spaceId: string) => Promise<IpcResponse>
  tlonUnbindSpace: (kbId: string, spaceId: string) => Promise<IpcResponse>
  tlonBindApp: (kbId: string, appId: string) => Promise<IpcResponse>
  tlonUnbindApp: (kbId: string, appId: string) => Promise<IpcResponse>
  tlonAddLinkedDir: (kbId: string, dir: { path: string; label: string }) => Promise<IpcResponse>
  tlonRemoveLinkedDir: (kbId: string, linkId: string, options?: { forget?: boolean }) => Promise<IpcResponse>
  tlonRetryLinkedDir: (kbId: string, linkId: string) => Promise<IpcResponse>
  tlonAddFiles: (kbId: string, filePaths: string[]) => Promise<IpcResponse>
  tlonListRaw: (kbId: string) => Promise<IpcResponse>
  tlonRemoveRaw: (kbId: string, relativePath: string) => Promise<IpcResponse>
  tlonReadIndex: (kbId: string) => Promise<IpcResponse>
  tlonResolveSources: (kbId: string, readPaths: string[]) => Promise<IpcResponse>
  tlonTriggerIngest: (kbId: string) => Promise<IpcResponse>
  tlonClearRelearn: (kbId: string) => Promise<IpcResponse>
  tlonGetIngestStatus: (kbId: string) => Promise<IpcResponse>
  tlonPickFiles: () => Promise<IpcResponse>
  tlonPickFolder: (options?: { title?: string; buttonLabel?: string }) => Promise<IpcResponse>
  onTlonStatsUpdated: (callback: (data: unknown) => void) => () => void
  onTlonIngestProgress: (callback: (data: unknown) => void) => () => void

  // Artifact
  listArtifacts: (spaceId: string, maxDepth?: number) => Promise<IpcResponse>
  queryArtifactFiles: (spaceId: string, query: string, limit: number) => Promise<IpcResponse<FileQueryResult>>
  /** Which mentioned paths are existing files or folders of the space; relative ones resolve against `baseDir`. */
  resolveArtifactPaths: (spaceId: string, paths: string[], baseDir?: string) => Promise<IpcResponse<ResolvedArtifactPath[]>>
  listArtifactsTree: (spaceId: string) => Promise<IpcResponse>
  loadArtifactChildren: (spaceId: string, dirPath: string) => Promise<IpcResponse>
  retainArtifactSpace: (spaceId: string, clientId: string) => Promise<IpcResponse>
  releaseArtifactSpace: (spaceId: string, clientId: string) => Promise<IpcResponse>
  onArtifactChangedBatch: (callback: (data: ArtifactChangeBatchEvent) => void) => () => void
  onArtifactTreeUpdate: (callback: (data: {
    spaceId: string
    updatedDirs: Array<{ dirPath: string; children: unknown[] }>
  }) => void) => () => void
  reconcileArtifacts: (spaceId: string) => Promise<IpcResponse>
  openArtifact: (filePath: string) => Promise<IpcResponse>
  showArtifactInFolder: (filePath: string) => Promise<IpcResponse>
  readArtifactContent: (filePath: string) => Promise<IpcResponse>
  /** Raw file bytes for the Canvas document viewers (a Buffer, cloned as a Uint8Array). */
  readArtifactBytes: (filePath: string) => Promise<IpcResponse<Uint8Array>>
  saveArtifactContent: (filePath: string, content: string) => Promise<IpcResponse>
  detectFileType: (filePath: string) => Promise<IpcResponse<{
    isText: boolean
    canViewInCanvas: boolean
    contentType: 'code' | 'markdown' | 'html' | 'image' | 'pdf' | 'text' | 'json' | 'csv' | 'xlsx' | 'docx' | 'pptx' | 'binary'
    language?: string
    mimeType: string
  }>>

  // File operations — create/move send (parentPath, name), backend constructs full path
  createArtifactFile: (spaceId: string, parentPath: string, name: string, content?: string) => Promise<IpcResponse>
  createArtifactFolder: (spaceId: string, parentPath: string, name: string) => Promise<IpcResponse>
  deleteArtifact: (spaceId: string, targetPath: string) => Promise<IpcResponse>
  renameArtifact: (spaceId: string, oldPath: string, newName: string) => Promise<IpcResponse>
  moveArtifact: (spaceId: string, oldPath: string, newParentPath: string) => Promise<IpcResponse>

  // Onboarding
  writeOnboardingArtifact: (spaceId: string, filename: string, content: string) => Promise<IpcResponse>
  saveOnboardingConversation: (spaceId: string, userPrompt: string, aiResponse: string) => Promise<IpcResponse>

  // Remote Access
  enableRemoteAccess: (port?: number) => Promise<IpcResponse>
  disableRemoteAccess: () => Promise<IpcResponse>
  enableTunnel: () => Promise<IpcResponse>
  disableTunnel: () => Promise<IpcResponse>
  getRemoteStatus: () => Promise<IpcResponse>
  getRemoteQRCode: (includeToken?: boolean) => Promise<IpcResponse>
  setRemotePassword: (password: string) => Promise<IpcResponse>
  regenerateRemotePassword: () => Promise<IpcResponse>
  resetTunnelAddress: () => Promise<IpcResponse>
  onRemoteStatusChange: (callback: (data: unknown) => void) => () => void

  // Security policy (renderer-safe slice — see ipc/security.ts)
  getSecurityPolicy: () => Promise<IpcResponse>

  // Browser policy (user-extensible allowlist — see ipc/browser-policy.ts)
  getBrowserPolicy: () => Promise<IpcResponse>
  addBrowserAllowlistEntry: (pattern: string) => Promise<IpcResponse>
  removeBrowserAllowlistEntry: (pattern: string) => Promise<IpcResponse>

  // System Settings
  getAutoLaunch: () => Promise<IpcResponse>
  setAutoLaunch: (enabled: boolean) => Promise<IpcResponse>
  getProxyRoute: () => Promise<IpcResponse<ProxyRouteInfo>>
  openLogFolder: () => Promise<IpcResponse>
  openCrashReportsFolder: () => Promise<IpcResponse<{ path: string; pending: number }>>
  relaunch: () => Promise<IpcResponse>
  /** Native picker for files/folders to attach to a chat message. */
  pickLocalEntries: () => Promise<IpcResponse<PickedLocalEntry[]>>
  /** Absolute path of a dropped or pasted File; empty when it has none. */
  getPathForFile: (file: File) => string

  // Window
  setTitleBarOverlay: (options: { color: string; symbolColor: string }) => Promise<IpcResponse>
  maximizeWindow: () => Promise<IpcResponse>
  unmaximizeWindow: () => Promise<IpcResponse>
  isWindowMaximized: () => Promise<IpcResponse<boolean>>
  toggleMaximizeWindow: () => Promise<IpcResponse<boolean>>
  onWindowMaximizeChange: (callback: (isMaximized: boolean) => void) => () => void

  // Search
  search: (
    query: string,
    scope: 'conversation' | 'space' | 'global',
    conversationId?: string,
    spaceId?: string
  ) => Promise<IpcResponse>
  cancelSearch: () => Promise<IpcResponse>
  onSearchProgress: (callback: (data: unknown) => void) => () => void
  onSearchCancelled: (callback: () => void) => () => void

  // Updater
  checkForUpdates: () => Promise<IpcResponse>
  installUpdate: () => Promise<IpcResponse>
  // Resolves the raw version string — this handler does not wrap in IpcResponse.
  getVersion: () => Promise<string>
  // Resolves the raw channel string — this handler does not wrap in IpcResponse.
  getUpdateChannel: () => Promise<UpdaterChannel>
  onUpdaterStatus: (callback: (data: UpdaterStatusPayload) => void) => () => void

  // Display scale (persistent UI zoom)
  getDisplayScale: () => Promise<IpcResponse>
  setDisplayScale: (factor: number) => Promise<IpcResponse>
  onDisplayScale: (callback: (factor: number) => void) => () => void

  // Browser (embedded browser for Content Canvas)
  clearBrowserData: RpcClient<typeof browserRpc>['clearBrowserData']
  getBrowserHomepage: () => Promise<IpcResponse>
  createBrowserView: (viewId: string, url?: string) => Promise<IpcResponse>
  onBrowserPageGone: (callback: (data: BrowserPageGone) => void) => () => void
  onBrowserTabOpened: (callback: (data: BrowserTabOpened) => void) => () => void
  destroyBrowserView: (viewId: string) => Promise<IpcResponse>
  showBrowserView: (viewId: string, bounds: { x: number; y: number; width: number; height: number }) => Promise<IpcResponse>
  hideBrowserView: (viewId: string) => Promise<IpcResponse>
  resizeBrowserView: (viewId: string, bounds: { x: number; y: number; width: number; height: number }) => Promise<IpcResponse>
  navigateBrowserView: (viewId: string, url: string) => Promise<IpcResponse>
  browserGoBack: (viewId: string) => Promise<IpcResponse>
  browserGoForward: (viewId: string) => Promise<IpcResponse>
  browserReload: (viewId: string) => Promise<IpcResponse>
  browserStop: (viewId: string) => Promise<IpcResponse>
  getBrowserState: (viewId: string) => Promise<IpcResponse>
  captureBrowserView: (viewId: string) => Promise<IpcResponse>
  executeBrowserJS: (viewId: string, code: string) => Promise<IpcResponse>
  setBrowserZoom: (viewId: string, level: number) => Promise<IpcResponse>
  toggleBrowserDevTools: (viewId: string) => Promise<IpcResponse>
  setBrowserDeviceMode: (viewId: string, mode: 'pc' | 'h5') => Promise<IpcResponse>
  showBrowserContextMenu: (options: { viewId: string; url?: string; zoomLevel: number }) => Promise<IpcResponse>
  onBrowserStateChange: (callback: (data: unknown) => void) => () => void
  onBrowserZoomChanged: (callback: (data: { viewId: string; zoomLevel: number }) => void) => () => void

  // Canvas Tab Menu
  showCanvasTabContextMenu: (options: {
    tabId: string
    tabIndex: number
    tabTitle: string
    tabPath?: string
    tabCount: number
    hasTabsToRight: boolean
  }) => Promise<IpcResponse>
  onCanvasTabAction: (callback: (data: {
    action: 'close' | 'closeOthers' | 'closeToRight' | 'copyPath' | 'refresh'
    tabId?: string
    tabIndex?: number
    tabPath?: string
  }) => void) => () => void
  // The AI asks to bring something in front of the user; this client answers what it did
  onCanvasShowRequest: (callback: (data: CanvasShowRequest) => void) => () => void
  replyCanvasShow: (reply: CanvasShowReply) => Promise<IpcResponse>

  // AI Browser
  onAIBrowserActiveViewChanged: (callback: (data: AIBrowserActiveView) => void) => () => void
  onAIBrowserPageOpened: (callback: (data: AIBrowserPageOpened) => void) => () => void
  onAIBrowserViewGone: (callback: (data: AIBrowserViewGone) => void) => () => void
  listAIBrowserLivePages: () => Promise<IpcResponse<AIBrowserLivePage[]>>
  onAIBrowserConversationReleased: (callback: (data: AIBrowserConversationReleased) => void) => () => void
  onAIBrowserOperating: (callback: (data: AIBrowserOperating) => void) => () => void
  stopAIBrowserPage: (viewId: string, conversationId: string) => Promise<IpcResponse<AIBrowserStopResult>>

  // Performance Monitoring (Developer Tools)
  perfStart: (config?: { sampleInterval?: number; maxSamples?: number }) => Promise<IpcResponse>
  perfStop: () => Promise<IpcResponse>
  perfGetState: () => Promise<IpcResponse>
  perfGetHistory: () => Promise<IpcResponse>
  perfClearHistory: () => Promise<IpcResponse>
  perfSetConfig: (config: { enabled?: boolean; sampleInterval?: number; warnOnThreshold?: boolean }) => Promise<IpcResponse>
  perfExport: () => Promise<IpcResponse<string>>
  perfReportRendererMetrics: (metrics: {
    fps: number
    frameTime: number
    renderCount: number
    domNodes: number
    eventListeners: number
    jsHeapUsed: number
    jsHeapLimit: number
    longTasks: number
  }) => void
  onPerfSnapshot: (callback: (data: unknown) => void) => () => void
  onPerfWarning: (callback: (data: unknown) => void) => () => void

  // Git Bash (Windows only)
  getGitBashStatus: () => Promise<IpcResponse<{
    found: boolean
    path: string | null
    source: 'system' | 'app-local' | 'env-var' | 'mock' | null
    mockMode?: boolean
  }>>
  installGitBash: (onProgress: (progress: {
    phase: 'downloading' | 'extracting' | 'configuring' | 'done' | 'error'
    progress: number
    message: string
    error?: string
  }) => void) => Promise<{ success: boolean; path?: string; error?: string }>
  openLoginWindow: (url: string, title?: string) => Promise<IpcResponse>
  openExternal: (url: string) => Promise<void>

  // Bootstrap lifecycle
  getBootstrapStatus: () => Promise<IpcResponse<{
    extendedReady: boolean
    extendedReadyAt: number
  }>>
  onBootstrapExtendedReady: (callback: (data: { timestamp: number; duration: number }) => void) => () => void

  // Health System
  getHealthStatus: () => Promise<IpcResponse<HealthStatusResponse>>
  getHealthState: () => Promise<IpcResponse<HealthStateResponse>>
  triggerHealthRecovery: (strategyId: string, userConsented: boolean) => Promise<IpcResponse<HealthRecoveryResponse>>
  generateHealthReport: () => Promise<IpcResponse<HealthReportResponse>>
  generateHealthReportText: () => Promise<IpcResponse<string>>
  exportHealthReport: (filePath?: string) => Promise<IpcResponse<HealthExportResponse>>
  runHealthCheck: () => Promise<IpcResponse<HealthCheckResponse>>
  getMemoryPressure: () => Promise<IpcResponse<MemoryPressureEvent>>
  onMemoryPressure: (callback: (data: MemoryPressureEvent) => void) => () => void
  setVisibleConversations: (conversationIds: string[]) => void

  // Notification Channels
  testNotificationChannel: (channelType: string) => Promise<IpcResponse>
  clearNotificationChannelCache: () => Promise<IpcResponse>
  notifyChannelsProductConfig: () => Promise<IpcResponse<NotifyChannelsProductConfig | null>>

  // WeCom Bot (企业微信智能机器人) — legacy compat
  getWecomBotStatus: () => Promise<IpcResponse>
  reconnectWecomBot: () => Promise<IpcResponse>

  // WeCom Bot — Scan-Auth (QR-code device flow)
  wecomBotScanAuthStart: () => Promise<IpcResponse<{ scode: string; authUrl: string }>>
  wecomBotScanAuthPoll: (scode: string) => Promise<IpcResponse<{ botId: string; secret: string }> & { kind?: string }>
  wecomBotScanAuthCancel: (scode: string) => Promise<IpcResponse>
  wecomBotScanAuthCreateAssistant: (input: { botIdPrefix: string }) => Promise<IpcResponse<{ appId: string; appName: string }>>

  // Feishu Bot (飞书机器人) — Scan-Auth (QR-code device flow that creates the app)
  feishuBotScanAuthStart: () => Promise<IpcResponse<{ deviceCode: string; authUrl: string; expiresInMs: number }>>
  feishuBotScanAuthPoll: (deviceCode: string) => Promise<IpcResponse<{ appId: string; appSecret: string; tenantBrand: 'feishu' | 'lark'; openId?: string }> & { kind?: string }>
  feishuBotScanAuthCancel: (deviceCode: string) => Promise<IpcResponse>
  feishuBotScanAuthCreateAssistant: (input: { appIdSuffix: string }) => Promise<IpcResponse<{ appId: string; appName: string }>>
  feishuBotReachability: (instanceId: string) => Promise<IpcResponse<{ state: string; connectedSinceMs: number | null; lastInboundAgoMs: number | null; inboundCount: number; lastError?: string }>>

  // IM Channels (multi-instance)
  imChannelsStatus: () => Promise<IpcResponse>
  imChannelsInstanceStatus: (instanceId: string) => Promise<IpcResponse>
  imChannelsReconnect: (instanceId: string) => Promise<IpcResponse>
  imChannelsReload: () => Promise<IpcResponse>
  imChannelsProviders: () => Promise<IpcResponse>
  imChannelsPermissionDefaults: () => Promise<IpcResponse>
  imChannelsSetInstanceApp: (instanceId: string, appId: string, expectedAppId?: string) => Promise<IpcResponse>
  imChannelsCreateInstance: (instance: unknown) => Promise<IpcResponse>
  imChannelsUnbindInstance: (instanceId: string) => Promise<IpcResponse>
  imChannelsUpdateInstance: (instanceId: string, patch: ImChannelInstancePatch) => Promise<IpcResponse<ImChannelInstanceConfig[]>>
  imChannelsAddInstance: (instance: ImChannelInstanceConfig) => Promise<IpcResponse<ImChannelInstanceConfig[]>>
  imChannelsRemoveInstance: (instanceId: string) => Promise<IpcResponse<ImChannelInstanceConfig[]>>

  // IM Sessions
  imSessionsList: (appId?: string) => Promise<IpcResponse>
  imSessionsSetProactive: (input: { appId: string; channel: string; chatId: string; proactive: boolean }) => Promise<IpcResponse>
  imSessionsRemove: (input: { appId: string; channel: string; chatId: string }) => Promise<IpcResponse>
  imSessionsSetCustomName: (input: { appId: string; channel: string; chatId: string; name: string }) => Promise<IpcResponse>
  imSessionsListLinked: (appId: string) => Promise<IpcResponse>
  imSessionsSetPushLink: (input: { appId: string; session: { appId: string; channel: string; chatId: string }; link: { autoSync: boolean } | null }) => Promise<IpcResponse>

  // WeChat Personal Bot via iLink API
  weixinIlinkRequestQrcode: () => Promise<IpcResponse<{ qrcode: string; qrcodeImgContent: string; baseUrl: string }>>
  weixinIlinkPollAuthStatus: (qrcode: string) => Promise<IpcResponse<{ status: 'wait' | 'scaned' | 'confirmed' | 'expired'; botToken?: string; accountId?: string; baseUrl?: string; userId?: string }>>
  weixinIlinkSaveToken: (instanceId: string, botToken: string, baseUrl?: string, accountId?: string) => Promise<IpcResponse>
  weixinIlinkDisconnect: (instanceId: string) => Promise<IpcResponse>

  // Apps Management
  appGetStudioSummary: (language?: string) => Promise<IpcResponse<import('../shared/apps/people-directory').StudioSummary>>
  appListPeople: (query?: import('../shared/apps/people-directory').PeopleDirectoryQuery) => Promise<IpcResponse<import('../shared/apps/people-directory').PeopleDirectoryPage>>
  appGetAllStates: () => Promise<IpcResponse<Record<string, import('../shared/apps/app-types').AutomationAppState>>>
  appGetActivityEntry: (input: { appId: string; entryId: string }) => Promise<IpcResponse<import('../shared/apps/app-types').ActivityEntry | null>>
  appGetPendingEntries: (input: { appId: string; options?: import('../shared/apps/app-types').PendingDecisionQuery }) => Promise<IpcResponse<import('../shared/apps/app-types').ActivityEntry[]>>
  appGetPendingInbox: (options?: import('../shared/apps/app-types').PendingDecisionQuery) => Promise<IpcResponse<import('../shared/apps/app-types').PendingDecisionInbox>>
  appRetryEscalationContinuation: (input: { appId: string; entryId: string }) => Promise<IpcResponse>
  appConfirmEscalationDeadline: (input: { appId: string; entryId: string; deadlineAt: number | null }) => Promise<IpcResponse>
  appDismissEscalation: (input: { appId: string; entryId: string }) => Promise<IpcResponse>
  appCloseRun: (input: { appId: string; runId: string }) => Promise<IpcResponse>
  appStopRun: (input: { appId: string; runId: string }) => Promise<IpcResponse>
  appGetCapabilityInventory: () => Promise<IpcResponse<import('../shared/apps/capability-inventory').CapabilityInventory>>
  appPreviewSpaceChange: (input: { appId: string; newSpaceId: string }) => Promise<IpcResponse<import('../shared/apps/app-environment').AppSpaceChangePreview>>
  appList: (filter?: { spaceId?: string; status?: string; type?: string }) => Promise<IpcResponse>
  appGet: (appId: string) => Promise<IpcResponse>
  appInstall: (input: { spaceId: string | null; spec: unknown; userConfig?: Record<string, unknown> }) => Promise<IpcResponse>
  appUninstall: (input: { appId: string; options?: { purge?: boolean } }) => Promise<IpcResponse>
  appReinstall: (input: { appId: string }) => Promise<IpcResponse>
  appDelete: (input: { appId: string }) => Promise<IpcResponse>
  appPause: (appId: string) => Promise<IpcResponse>
  appResume: (appId: string) => Promise<IpcResponse>
  appTrigger: (appId: string) => Promise<IpcResponse>
  appStartRun: (appId: string) => Promise<IpcResponse<import('../shared/apps/app-types').AppRunStartInfo>>
  appGetState: (appId: string) => Promise<IpcResponse>
  appGetActivity: (input: { appId: string; options?: { limit?: number; offset?: number; type?: string; since?: number; teamId?: string; epochId?: string } }) => Promise<IpcResponse>
  /** `since` (a cursor from an earlier update, or '' for everything) returns a `TranscriptUpdate` instead of the message list. */
  appGetSession: (input: { appId: string; runId: string; since?: string }) => Promise<IpcResponse>
  appRespondEscalation: (input: { appId: string; escalationId: string; response: EscalationResponse }) => Promise<IpcResponse>
  appGetRuns: (input: { appId: string; options?: { limit?: number; offset?: number } }) => Promise<IpcResponse<import('../shared/apps/app-types').AutomationRunWithSummary[]>>
  appGetRunStats: (input: { appId: string; window?: number }) => Promise<IpcResponse<import('../shared/apps/app-types').RunStats>>
  appGetOverview: (input?: { spaceId?: string }) => Promise<IpcResponse<import('../shared/apps/app-types').AppOverviewEntry[]>>
  appContinueRun: (input: { appId: string; runId: string }) => Promise<IpcResponse>
  appInjectRun: (input: { appId: string; runId: string; text: string; references?: ContentReference[] }) => Promise<IpcResponse>
  appUpdateConfig: (input: { appId: string; config: Record<string, unknown> }) => Promise<IpcResponse>
  appUpdateFrequency: (input: { appId: string; subscriptionId: string; frequency: string }) => Promise<IpcResponse>
  appUpdateOverrides: (input: { appId: string; overrides: Record<string, unknown> }) => Promise<IpcResponse>
  appRenameTag: (input: import('../shared/apps/app-tags').RenameTagInput) => Promise<IpcResponse<{ changed: number }>>
  appListTags: (type: import('../shared/apps/app-tags').TaggableAppType) => Promise<IpcResponse<import('../shared/apps/app-tags').TagCount[]>>
  appUpdateSpec: (input: { appId: string; specPatch: Record<string, unknown> }) => Promise<IpcResponse>
  appGetAuthorSpec: (appId: string) => Promise<IpcResponse<AppSpec | null>>
  appAdoptAuthorVersion: (input: { appId: string; entryId: string; fields: string[] }) => Promise<IpcResponse<import('../shared/apps/app-types').ActivityEntry>>
  appGrantPermission: (input: { appId: string; permission: string }) => Promise<IpcResponse>
  appRevokePermission: (input: { appId: string; permission: string }) => Promise<IpcResponse>
  appSetUpgradeStrategy: (input: { appId: string; strategy: 'auto' | 'notify' | 'manual' }) => Promise<IpcResponse>

  // Skill management
  skillsList: SkillsRpcClient['skillsList']
  skillsRead: SkillsRpcClient['skillsRead']
  skillsSave: SkillsRpcClient['skillsSave']
  skillsImport: SkillsRpcClient['skillsImport']
  skillsSetEnabled: SkillsRpcClient['skillsSetEnabled']
  skillsMovePreview: SkillsRpcClient['skillsMovePreview']
  skillsMove: SkillsRpcClient['skillsMove']
  skillsCopy: SkillsRpcClient['skillsCopy']
  skillsDelete: SkillsRpcClient['skillsDelete']
  skillsOpenFolder: SkillsRpcClient['skillsOpenFolder']
  skillsExport: SkillsRpcClient['skillsExport']
  skillsRestoreLegacy: SkillsRpcClient['skillsRestoreLegacy']
  skillsDeleteLegacy: SkillsRpcClient['skillsDeleteLegacy']

  // Local command-line tools
  cliToolsOverview: CliToolsRpcClient['cliToolsOverview']
  cliToolsGuide: CliToolsRpcClient['cliToolsGuide']
  cliToolsSetDisabled: CliToolsRpcClient['cliToolsSetDisabled']
  cliToolsRemoveTool: CliToolsRpcClient['cliToolsRemoveTool']
  cliToolsPickPackage: CliToolsRpcClient['cliToolsPickPackage']
  cliToolsConfirmImport: CliToolsRpcClient['cliToolsConfirmImport']
  cliToolsCancelImport: CliToolsRpcClient['cliToolsCancelImport']
  cliToolsPickExternal: CliToolsRpcClient['cliToolsPickExternal']
  cliToolsRegisterExternal: CliToolsRpcClient['cliToolsRegisterExternal']
  cliToolsReconfirmExternal: CliToolsRpcClient['cliToolsReconfirmExternal']
  onCliToolsChanged: (callback: () => void) => () => void

  // Enterprise identity (company sign-in for command-line tools)
  enterpriseIdentityState: EnterpriseIdentityRpcClient['enterpriseIdentityState']
  enterpriseIdentitySignIn: EnterpriseIdentityRpcClient['enterpriseIdentitySignIn']
  enterpriseIdentityFocusSignIn: EnterpriseIdentityRpcClient['enterpriseIdentityFocusSignIn']
  enterpriseIdentitySignOutForSwitch: EnterpriseIdentityRpcClient['enterpriseIdentitySignOutForSwitch']
  enterpriseIdentityRetry: EnterpriseIdentityRpcClient['enterpriseIdentityRetry']
  enterpriseIdentitySignOut: EnterpriseIdentityRpcClient['enterpriseIdentitySignOut']
  enterpriseIdentityMailboxSavePassword: EnterpriseIdentityRpcClient['enterpriseIdentityMailboxSavePassword']
  enterpriseIdentityMailboxForgetPassword: EnterpriseIdentityRpcClient['enterpriseIdentityMailboxForgetPassword']
  enterpriseIdentityMailboxReconnect: EnterpriseIdentityRpcClient['enterpriseIdentityMailboxReconnect']
  onEnterpriseIdentityChanged: (callback: (state: OrgSignInState) => void) => () => void

  // App Import / Export
  appExportSpec: (appId: string) => Promise<IpcResponse<{ yaml: string; filename: string }>>
  appImportSpec: (input: { spaceId: string; yamlContent: string; userConfig?: Record<string, unknown> }) => Promise<IpcResponse>
  appOpenSkillFolder: (appId: string) => Promise<IpcResponse>
  appDeriveSkillCommandName: (name: string) => Promise<IpcResponse<string>>
  appListAvailableSkills: (appId: string) => Promise<IpcResponse<import('../shared/apps/app-types').AvailableSkill[]>>
  appListAvailableSkillsForSpace: (spaceId: string) => Promise<IpcResponse<import('../shared/apps/app-types').AvailableSkill[]>>
  appListEffectiveMcpApps: (spaceId: string) => Promise<IpcResponse<import('../shared/apps/app-types').InstalledApp[]>>
  appGetDataPath: (appId: string) => Promise<IpcResponse<{ path: string }>>
  appOpenDataFolder: (appId: string) => Promise<IpcResponse>
  appClearMemory: (appId: string) => Promise<IpcResponse<{ filesRemoved: number }>>
  appGetMemoryStatus: (appId: string) => Promise<IpcResponse<MemoryStatus>>
  appConsolidateMemory: (appId: string) => Promise<IpcResponse<{ started: boolean; reason?: string }>>
  appReminderCounts: (appIds: string[]) => Promise<IpcResponse<import('../shared/apps/conversation-reminders').ReminderCounts[]>>
  appListReminders: (appId: string) => Promise<IpcResponse<import('../shared/apps/conversation-reminders').ConversationReminderView[]>>
  appCancelReminder: (input: { appId: string; reminderId: string }) => Promise<IpcResponse>
  appMoveSpace: (input: { appId: string; newSpaceId: string | null }) => Promise<IpcResponse>

  // App Chat
  // conversationId addresses a specific native/local session; omit for the app's
  // native default session.
  appChatSend: (request: { appId: string; spaceId: string; message: string; images?: ImageAttachment[]; thinkingEnabled?: boolean; reasoningEffort?: ReasoningEffortLevel; canvasContext?: CanvasContext; references?: ContentReference[]; conversationId?: string; teamContext?: unknown; trackInput?: boolean }) => Promise<IpcResponse<import('../shared/apps/app-types').AppChatSendReceipt>>
  appChatStop: (appId: string, conversationId?: string) => Promise<IpcResponse>
  // Add a message to the running turn; delivered:false when no turn was in flight
  appChatInject: (input: AppChatInjectRequest) => Promise<IpcResponse<import('../shared/apps/app-types').AppChatInjectResult>>
  // Take back a message waiting behind a turn that serves someone else (afterTurn above)
  appChatWithdraw: (input: import('../shared/apps/app-types').AppChatWithdrawRequest) => Promise<IpcResponse<import('../shared/apps/app-types').AppChatWithdrawResult>>
  appChatStatus: (appId: string, conversationId?: string) => Promise<IpcResponse<{ isGenerating: boolean; conversationId: string; servesOther?: 'colleague' | 'guest' }>>
  appChatMessages: (input: { appId: string; spaceId: string; conversationId?: string }) => Promise<IpcResponse<import('../shared/types/transcript').TranscriptMessage[]> & import('../shared/apps/app-types').AppChatEngineMetadata>
  // Paged read, newest page first; messages carry thoughts:null (see appChatMessageThoughts)
  appChatTranscript: (input: { appId: string; spaceId: string; conversationId?: string; before?: string; limit?: number; through?: string }) => Promise<IpcResponse<import('../shared/apps/app-types').AppChatTranscriptPage>>
  appChatMessageThoughts: (input: { appId: string; spaceId: string; conversationId?: string; messageId: string }) => Promise<IpcResponse<Thought[]>>
  /** `since` (a `thoughtsRevision` from an earlier read, or '' at first) returns only the thoughts changed since. */
  appChatSessionState: (appId: string, conversationId?: string, since?: string) => Promise<IpcResponse>
  appChatClear: (input: { appId: string; spaceId: string; conversationId?: string }) => Promise<IpcResponse>
  appChatRestart: (appId: string) => Promise<IpcResponse<{ sessionsClosed: number }>>
  appChatsClearable: (appId: string) => Promise<IpcResponse<{ total: number; im: number; teamIm: number }>>
  appChatsClearAll: (appId: string) => Promise<IpcResponse<{ cleared: number; failed: number }>>
  appImChatMessages: (input: { appId: string; spaceId: string; channel: string; chatType: 'direct' | 'group'; chatId: string }) => Promise<IpcResponse<import('../shared/types/transcript').TranscriptMessage[]> & import('../shared/apps/app-types').AppChatEngineMetadata>
  appImChatClear: (input: { appId: string; spaceId: string; channel: string; chatType: 'direct' | 'group'; chatId: string }) => Promise<IpcResponse>
  appImChatStop: (input: { appId: string; channel: string; chatType: 'direct' | 'group'; chatId: string }) => Promise<IpcResponse<{ stopped: boolean }>>

  // Native multi-session lifecycle. Listing/renaming reuse imSessionsList /
  // imSessionsSetCustomName (local sessions surface there with source==='local').
  appSessionCreate: (input: { appId: string }) => Promise<IpcResponse<{ conversationId: string; record: unknown }>>
  appSessionFork: (input: { appId: string; spaceId: string; sourceConversationId: string }) => Promise<IpcResponse<{ conversationId: string; record: unknown }>>
  appSessionDelete: (input: { appId: string; spaceId: string; conversationId: string }) => Promise<IpcResponse>

  // App Event Listeners
  onAppChatReceipt: (callback: (data: import('../shared/apps/app-types').AppChatInputReceipt) => void) => () => void
  onAppStatusChanged: (callback: (data: unknown) => void) => () => void
  onAppListChanged: (callback: (data: unknown) => void) => () => void
  onAppActivityEntry: (callback: (data: unknown) => void) => () => void
  onAppEscalationResolved: (callback: (data: unknown) => void) => () => void
  onAppEscalation: (callback: (data: unknown) => void) => () => void
  onAppNavigate: (callback: (data: unknown) => void) => () => void
  onImSessionUpdated: (callback: (data: unknown) => void) => () => void
  onImChannelInstanceUpdated: (callback: (data: unknown) => void) => () => void

  // Digital Team
  teamList: (spaceId?: string) => Promise<IpcResponse>
  teamGet: (teamId: string) => Promise<IpcResponse>
  teamCreate: (input: { input: CreateTeamInput; confirmedProposal?: ProposedMember[] }) => Promise<IpcResponse>
  teamUpdate: (input: { teamId: string; input: UpdateTeamInput }) => Promise<IpcResponse>
  teamDissolve: (teamId: string) => Promise<IpcResponse>
  teamCollabForConversation: (conversationId: string) => Promise<IpcResponse>
  teamSaveCollab: (input: { teamId: string; name?: string }) => Promise<IpcResponse>
  teamAddMember: (input: { teamId: string; member: TeamMemberInput }) => Promise<IpcResponse>
  teamUpdateMember: (input: { teamId: string; appId: string; input: UpdateTeamMemberInput }) => Promise<IpcResponse>
  teamCancelCheck: (input: { teamId: string; checkId: string }) => Promise<IpcResponse>
  teamRemoveMember: (input: { teamId: string; appId: string }) => Promise<IpcResponse>
  teamSetEdges: (input: { teamId: string; edges: TeamEdge[] }) => Promise<IpcResponse>
  teamProposeMembers: (input: { goal: string; owningSpaceId: string }) => Promise<IpcResponse>
  teamRun: (teamId: string, trigger?: TeamRunTrigger, instruction?: string) => Promise<IpcResponse<TeamRunResult>>
  teamPause: (teamId: string) => Promise<IpcResponse>
  teamGetDetail: (teamId: string) => Promise<IpcResponse>
  /** Triggers (team as a first-class triggerable entity). */
  teamListTriggers: (teamId: string) => Promise<IpcResponse>
  teamSetTrigger: (input: { teamId: string; trigger: TeamTriggerInput; triggerId?: string }) => Promise<IpcResponse>
  teamRemoveTrigger: (input: { teamId: string; triggerId: string }) => Promise<IpcResponse>
  teamListArtifacts: (teamId: string) => Promise<IpcResponse>
  /** Every file the team produced, newest first, one page at a time. */
  teamListOutputs: (input: { teamId: string; offset?: number; limit?: number } & import('../shared/apps/team-types').TeamOutputFilter) => Promise<IpcResponse<import('../shared/apps/team-types').TeamOutputPage>>
  /**
   * Resolve a shared file to a path this machine can open. Addressed by ref,
   * because a listing's path only resolves for a member running here.
   */
  teamOpenArtifact: (input: { teamId: string; epochId: string; ref: string }) => Promise<IpcResponse<import('../shared/apps/team-types').TeamArtifactOpenResult>>
  /** Load a member's team-channel chat history for one run (JSONL). */
  teamChatMessages: (input: { appId: string; spaceId: string; teamId: string; epochId: string; sinceSeq?: number }) => Promise<IpcResponse>
  /** Run history (epochs), newest first. */
  teamListEpochs: (teamId: string) => Promise<IpcResponse>
  teamIgnoreFailure: (input: import('../shared/apps/team-types').TeamIgnoreFailureInput) => Promise<IpcResponse>
  teamCheckModels: (input: import('../shared/apps/team-types').TeamModelCheckInput) => Promise<IpcResponse<boolean>>
  /** Tasks/findings/members snapshot for one past run. */
  teamEpochBoard: (input: { teamId: string; epochId: string }) => Promise<IpcResponse>
  teamEpochRoster: (input: { teamId: string; epochId: string }) => Promise<IpcResponse<EpochRoster | null>>
  /** Products produced during one specific run. */
  teamEpochArtifacts: (input: { teamId: string; epochId: string }) => Promise<IpcResponse>
  teamToolAudit: (input: { teamId: string; appId?: string; limit?: number }) => Promise<IpcResponse>
  /**
   * Remote office: mint an invite link (host). An optional scope narrows what the
   * joiner may see/contact/be-assigned (omitted = default-open). The scope shape is
   * inlined here because the canonical OfficeScope lives in main and preload must
   * not import across that boundary.
   */
  teamGenerateInvite: (input: {
    teamId: string
    ttlMs?: number
    scope?: {
      visibility: 'full' | 'assigned' | 'readonly'
      contactable: 'all' | 'lead-only'
      discoverable: boolean
      canReinvite: boolean
    }
  }) => Promise<IpcResponse>
  /** Remote office: revoke a previously issued invite. */
  teamRevokeInvite: (input: { jti: string }) => Promise<IpcResponse>
  /** Remote office: join an office hosted elsewhere, bringing local members (joiner). */
  teamJoinOffice: (input: { officeId: string; serverUrl: string; inviteToken: string; bringAppIds: string[] }) => Promise<IpcResponse>
  /** Remote office: leave a joined office, removing the local shadow (joiner); with `appIds`, take only those members out. */
  teamLeaveOffice: (input: { officeId: string; appIds?: string[] }) => Promise<IpcResponse>
  /** Send a message to a remote member via the office owner (team wake). */
  teamSendToMember: (input: { teamId: string; appId: string; epochId: string; message: string; images?: ImageAttachment[]; thinkingEnabled?: boolean; spaceId?: string; references?: ContentReference[] }) => Promise<IpcResponse>
  /** Stop a member's running turn, wherever that member runs. */
  teamStopMember: (input: { teamId: string; appId: string; epochId: string }) => Promise<IpcResponse>
  /** Conversations (office-shared session objects). */
  teamListNativeTasks: (input: TeamListNativeTasksInput) => Promise<IpcResponse<TeamNativeTaskPage>>
  teamListConversations: (teamId: string, query?: import('../shared/apps/team-types').TeamConversationQuery) => Promise<IpcResponse>
  teamOpenConversation: (input: { teamId: string; title?: string; memberAppId?: string }) => Promise<IpcResponse>
  teamRenameConversation: (input: { teamId: string; epochId: string; title: string | null }) => Promise<IpcResponse>
  teamArchiveConversation: (input: import('../shared/apps/team-types').TeamArchiveInput) => Promise<IpcResponse>
  /** One-shot pull of an invite link that arrived via halo:// before the renderer was up. */
  teamConsumePendingInvite: () => Promise<IpcResponse>

  // Digital Team Event Listeners
  onTeamUpdated: (callback: (data: unknown) => void) => () => void
  onTeamBlackboard: (callback: (data: unknown) => void) => () => void
  onTeamMessage: (callback: (data: unknown) => void) => () => void
  onTeamPresence: (callback: (data: unknown) => void) => () => void
  onTeamOfficeStatus: (callback: (data: unknown) => void) => () => void
  onTeamInviteLink: (callback: (data: unknown) => void) => () => void
  onTeamMemberHistory: (callback: (data: unknown) => void) => () => void
  // Task panel bookkeeping (completed-but-unseen conversations, post-view grace period)
  taskListState: () => Promise<IpcResponse<import('../main/platform/task-state').ConversationTaskState[]>>
  taskMarkUnseen: (conversationId: string, spaceId: string, title: string) => Promise<IpcResponse>
  taskMarkRead: (conversationId: string, spaceId: string, title: string, originalStatus: 'completed-unseen' | 'error') => Promise<IpcResponse>
  taskSetKept: (conversationId: string, kept: boolean) => Promise<IpcResponse>
  taskRemoveState: (conversationId: string) => Promise<IpcResponse>
  onTaskStateChanged: (callback: (data: unknown) => void) => () => void

  // Notification (in-app toast)
  onNotificationToast: (callback: (data: unknown) => void) => () => void

  // Store (App Registry)
  storeQuery: (params: { search?: string; type?: string; category?: string; page?: number; pageSize?: number; locale?: string }) => Promise<IpcResponse>
  storeListApps: (query: { search?: string; locale?: string; category?: string; type?: string; tags?: string[] }) => Promise<IpcResponse>
  storeGetAppDetail: (slug: string) => Promise<IpcResponse>
  storeGetAppDocument: (slug: string) => Promise<IpcResponse<{ content: string | null }>>
  storeInstall: (
    input: { slug: string; spaceId: string | null; userConfig?: Record<string, unknown> },
    onProgress?: (progress: StoreInstallProgress) => void,
  ) => Promise<IpcResponse>
  storeRefresh: () => Promise<IpcResponse>
  storeCheckUpdates: () => Promise<IpcResponse>
  storeGetRegistries: () => Promise<IpcResponse>
  storeAddRegistry: (input: { name: string; url: string; sourceType?: string; adapterConfig?: Record<string, unknown> }) => Promise<IpcResponse>
  storeRemoveRegistry: (registryId: string) => Promise<IpcResponse>
  storeToggleRegistry: (input: { registryId: string; enabled: boolean }) => Promise<IpcResponse>
  storeUpdateRegistryAdapterConfig: (input: { registryId: string; adapterConfig: Record<string, unknown> }) => Promise<IpcResponse>
  storeCheckUpdatesNow: () => Promise<IpcResponse>
  storeApplyUpgrade: (input: { appId: string; mode?: 'patch_minor' | 'major' | 'force' }) => Promise<IpcResponse>
  storePreviewUpgrade: (input: { appId: string }) => Promise<IpcResponse<import('../shared/apps/app-types').SpecUpgradeOutcome>>
  storePublish: (input: { appId: string; author?: string; version?: string; changelog?: string; category?: string; name?: string; description?: string; tags?: string[] }) => Promise<IpcResponse>
  storePublishPreview: (input: { appId: string; author?: string; name?: string }) => Promise<IpcResponse<{ slug: string; localVersion: string; storeVersion: string | null }>>
  storeInspectSkillDeps: (input: { appId: string }) => Promise<IpcResponse<SkillDepInspection[]>>
  storeInspectSkillDepsForSpec: (input: { spec: AppSpec }) => Promise<IpcResponse<SkillDepInspection[]>>
  storeFindAppByPublishSlug: (input: { slug: string; type?: AppType; author?: string }) => Promise<IpcResponse<{ appId: string | null }>>
  storeExportDhpkg: (input: { appId: string }) => Promise<IpcResponse<{ path: string }>>
  storeExportSkill: (input: { appId: string }) => Promise<IpcResponse<{ path: string }>>
  storeImportDhpkg: (input?: { filePath?: string; spaceId?: string | null }) => Promise<IpcResponse<{ appId: string }>>
  storeGetCapabilities: () => Promise<IpcResponse<StoreCapabilities>>
  storeGetCategoryTaxonomy: () => Promise<IpcResponse<CategoryTaxonomy>>
  storeGetDiscoverPage: (input?: { locale?: string; pageSize?: number }) => Promise<IpcResponse<ResolvedDiscover>>
  storeRevalidate: () => Promise<IpcResponse<{ changed: boolean }>>
  storeEnsureSignedIn: (input?: { force?: boolean }) => Promise<IpcResponse<boolean>>
  storeGetIdentity: () => Promise<IpcResponse<{ uid: string; name: string } | null>>
  storeGetSignInStatus: () => Promise<IpcResponse<StoreSignInStatus>>
  storeGetMyPublications: () => Promise<IpcResponse<MyPublication[]>>
  storeUnpublish: (input: { slug: string }) => Promise<IpcResponse<null>>
  storeGetCliCatalog: () => Promise<IpcResponse<CliCatalog>>
  storeInstallCliTool: (input: { id: string; version: string }) => Promise<IpcResponse<CliCatalogTool>>
  storeSyncCliCatalog: (input?: { force?: boolean }) => Promise<IpcResponse<CliCatalogSyncResult | null>>
  storeIgnoreVersion: (input: { appId: string; version: string }) => Promise<IpcResponse<null>>
  onStoreSyncStatusChanged: (callback: (data: { registryId: string; status: string; appCount: number; error?: string }) => void) => () => void
  onStoreUpgradeAvailable: (callback: (data: { appId: string; currentVersion: string; latestVersion: string; strategy: 'auto' | 'notify' | 'manual'; severity: 'patch' | 'minor' | 'major' }) => void) => () => void

  // Model Capabilities
  /** Resolve the final capability for a model (preset + catalog data merged with user overrides) */
  modelCapabilitiesResolve: (modelId: string, overrides?: Record<string, ModelCapabilityOverride>, catalogCapability?: CatalogModelCapability, catalogSupportsVision?: boolean) => Promise<IpcResponse>
  /** Get the raw preset for a model (no overrides applied), or null if not in preset */
  modelCapabilitiesGetPreset: (modelId: string) => Promise<IpcResponse>
  /** Get all preset model capabilities as a flat map */
  modelCapabilitiesAll: () => Promise<IpcResponse>

  // Canvas HTML preview origin
  openHtmlPreview: (filePath: string) => Promise<IpcResponse<{ url: string; host: string }>>
  closeHtmlPreview: (host: string) => Promise<IpcResponse<void>>

  // Git (changes view): repositories of a space, status, change lists, writes
  gitListRepositories: GitRpcClient['gitListRepositories']
  gitDiscoverRepository: GitRpcClient['gitDiscoverRepository']
  gitOpenRepository: GitRpcClient['gitOpenRepository']
  gitRemoveRepository: GitRpcClient['gitRemoveRepository']
  gitGetStatus: GitRpcClient['gitGetStatus']
  gitGetChanges: GitRpcClient['gitGetChanges']
  gitGetFileContents: GitRpcClient['gitGetFileContents']
  gitListRevisionOptions: GitRpcClient['gitListRevisionOptions']
  gitGetCommitGraph: GitRpcClient['gitGetCommitGraph']
  gitStage: GitRpcClient['gitStage']
  gitUnstage: GitRpcClient['gitUnstage']
  gitDiscard: GitRpcClient['gitDiscard']
  gitCommit: GitRpcClient['gitCommit']
  gitSync: GitRpcClient['gitSync']
  gitCreateSnapshot: GitRpcClient['gitCreateSnapshot']
  gitCountChangedSince: GitRpcClient['gitCountChangedSince']

  // Code review (changes view): start a review, the latest review of a repository
  codeReviewStart: CodeReviewRpcClient['codeReviewStart']
  codeReviewGetLatest: CodeReviewRpcClient['codeReviewGetLatest']
  codeReviewAvailability: CodeReviewRpcClient['codeReviewAvailability']

  // Telemetry (fire-and-forget — no response)
  trackEvent: (event: string, properties?: Record<string, unknown>) => void
}

interface IpcResponse<T = unknown> {
  success: boolean
  data?: T
  error?: string
  // Stable, machine-readable failure identifier. Present on a small set
  // of handlers that need the renderer to branch on specific failures
  // (e.g. TUNNEL_DISABLED_BY_POLICY, CREDENTIAL_RESTORE_FAILED) without
  // depending on the English `error` string.
  code?: string
  // True when `data` is a cached/possibly-incomplete copy served because the
  // live source was unreachable (currently: remote member history while the
  // owner is offline). The renderer surfaces an "offline" notice.
  stale?: boolean
}

// Type-safe event listener creator
// Accepts a typed callback and safely converts it to the IPC handler format
function createEventListener<T = unknown>(
  channel: string,
  callback: (data: T) => void
): () => void {
  console.log(`[Preload] Creating event listener for channel: ${channel}`)

  const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
    callback(data as T)
  }

  ipcRenderer.on(channel, handler)

  return () => {
    console.log(`[Preload] Removing event listener for channel: ${channel}`)
    ipcRenderer.removeListener(channel, handler)
  }
}

/**
 * Derive preload invokers from a typed RPC contract: each exposed method
 * becomes `(...args) => ipcRenderer.invoke(channel, ...args)`. The return is
 * typed as the matching subset of {@link HaloAPI} (the contract's keys are
 * `window.halo.*` method names), so spreading it into the `api` object stays
 * fully typed against the existing surface — the channel name and arg order
 * can never drift from the contract, and no per-channel casting is needed.
 *
 * Behaviour is identical to the hand-written `ipcRenderer.invoke(...)` wrapper
 * it replaces; the `HaloAPI[K]` result types continue to come from the
 * interface declaration.
 *
 * ⚠️ ONLY valid for IDENTITY-ARG channels — i.e. ones whose hand-written
 * wrapper was `(...args) => invoke('ch', ...args)` (positional args passed
 * through unchanged). bindRpc spreads positional args, so any channel whose
 * wrapper TRANSFORMED args — packing into an object `(viewId, url) =>
 * invoke('ch', { viewId, url })`, reordering, or setting up a per-call
 * progress listener — MUST stay hand-written (see `browser:*`, `store:install`,
 * `git-bash:install`). The `as HaloAPI[K]` cast cannot detect this mismatch,
 * and esbuild does not type-check — so a wrong migration compiles green but
 * breaks at runtime. Verify the original wrapper is identity-form before
 * converting a channel to a contract.
 */
function bindRpc<C extends RpcContract>(contract: C): { [K in keyof C & keyof HaloAPI]: HaloAPI[K] } {
  const out: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
  for (const name of Object.keys(contract)) {
    const { channel } = contract[name]
    out[name] = (...args: unknown[]) => ipcRenderer.invoke(channel, ...args)
  }
  return out as { [K in keyof C & keyof HaloAPI]: HaloAPI[K] }
}

// Expose API to renderer
const api: HaloAPI = {
  ...browserHostBridge,
  // Typed-RPC-derived bindings (see shared/rpc/contracts). Channel names and
  // argument shapes come from the contract — no manual sync needed.
  ...bindRpc(modelCapabilitiesRpc),
  ...bindRpc(ccRuntimeRpc),
  ...bindRpc(externalRuntimeRpc),

  // Generic Auth (provider-agnostic)
  ...bindRpc(authRpc),

  // Config + AI Sources CRUD (derived from configRpc contract)
  ...bindRpc(configRpc),
  ...bindRpc(aiGroupsRpc),
  ...bindRpc(subagentModelsRpc),
  onSubagentModelsChanged: (callback) => createEventListener('subagent-models:changed', callback),
  onAIGroupRoute: (callback) => createEventListener(GROUP_ROUTE_EVENT, callback),
  onCredentialDecryptFailed: (callback) => createEventListener('credential:decrypt-failed', callback),
  onModelCatalogChanged: (callback) => createEventListener('ai-sources:catalog-changed', callback),

  // CLI Config
  ...bindRpc(cliConfigRpc),

  // Space
  ...bindRpc(spaceRpc),

  // Conversation
  ...bindRpc(conversationRpc),
  onConversationCategoriesChanged: (callback) => createEventListener('conversation:categories-changed', callback),

  // Agent (derived from agentRpc contract)
  ...bindRpc(agentRpc),

  // Tlon (knowledge base, derived from tlonRpc contract)
  ...bindRpc(tlonRpc),
  onTlonStatsUpdated: (callback) => createEventListener('tlon:stats-updated', callback),
  onTlonIngestProgress: (callback) => createEventListener('tlon:ingest-progress', callback),

  // Event listeners
  onAgentMessage: (callback) => createEventListener('agent:message', callback),
  onAgentInputArrived: (callback) => createEventListener('agent:input-arrived', callback),
  onAgentInputStopped: (callback) => createEventListener('agent:input-stopped', callback),
  onAgentToolCall: (callback) => createEventListener('agent:tool-call', callback),
  onAgentToolResult: (callback) => createEventListener('agent:tool-result', callback),
  onAgentError: (callback) => createEventListener('agent:error', callback),
  onAgentComplete: (callback) => createEventListener('agent:complete', callback),
  onAgentThinking: (callback) => createEventListener('agent:thinking', callback),
  onAgentThought: (callback) => createEventListener('agent:thought', callback),
  onAgentThoughtDelta: (callback) => createEventListener('agent:thought-delta', callback),
  onAgentMcpStatus: (callback) => createEventListener('agent:mcp-status', callback),
  onAgentCompact: (callback) => createEventListener('agent:compact', callback),
  onAgentAskQuestion: (callback) => createEventListener('agent:ask-question', callback),
  onAgentSessionInfo: (callback) => createEventListener('agent:session-info', callback),
  onAgentTurnStart: (callback) => createEventListener('agent:turn-start', callback),
  onAgentGoalUpdated: (callback) => createEventListener('agent:goal-updated', callback),
  onAgentApiRetry: (callback) => createEventListener('agent:api-retry', callback),
  onToolsetsChanged: (callback) => createEventListener('toolsets:changed', callback),
  onToolsetsRequested: (callback) => createEventListener('toolsets:requested', callback),

  // Terminal (methods derived from terminalRpc contract; event listeners kept)
  ...bindRpc(terminalRpc),
  onTerminalData: (callback) => createEventListener('terminal:data', callback),
  onTerminalLifecycle: (callback) => createEventListener('terminal:lifecycle', callback),

  // Artifact (methods derived from artifactRpc contract; event listeners kept)
  ...bindRpc(artifactRpc),
  onArtifactChangedBatch: (callback) => createEventListener('artifact:changed-batch', callback),
  onArtifactTreeUpdate: (callback) => createEventListener('artifact:tree-update', callback),

  // Onboarding (derived from onboardingRpc contract)
  ...bindRpc(onboardingRpc),

  // Remote Access
  ...bindRpc(remoteRpc),
  onRemoteStatusChange: (callback) => createEventListener('remote:status-change', callback),

  // Security policy
  ...bindRpc(securityRpc),

  // Browser policy
  getBrowserPolicy: () => ipcRenderer.invoke('browser-policy:get'),
  addBrowserAllowlistEntry: (pattern) => ipcRenderer.invoke('browser-policy:add', { pattern }),
  removeBrowserAllowlistEntry: (pattern) => ipcRenderer.invoke('browser-policy:remove', { pattern }),

  // System Settings + Window controls (derived from systemRpc contract)
  ...bindRpc(systemRpc),
  onWindowMaximizeChange: (callback) => createEventListener('window:maximize-change', callback),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },

  // Search (methods derived from searchRpc contract; event listeners kept)
  ...bindRpc(searchRpc),
  onSearchProgress: (callback) => createEventListener('search:progress', callback),
  onSearchCancelled: (callback) => createEventListener('search:cancelled', callback),

  // Updater
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  getVersion: () => ipcRenderer.invoke('updater:get-version'),
  getUpdateChannel: () => ipcRenderer.invoke('updater:get-channel'),
  onUpdaterStatus: (callback) => createEventListener('updater:status', callback),

  // Browser (embedded browser for Content Canvas).
  // NOTE: these preload methods PACK positional args into the object shape the
  // main handlers destructure (e.g. (viewId, url) -> { viewId, url }), so they
  // are kept hand-written — bindRpc's positional passthrough would break them.
  getDisplayScale: () => ipcRenderer.invoke('display:get-scale'),
  setDisplayScale: (factor) => ipcRenderer.invoke('display:set-scale', factor),
  onDisplayScale: (callback) => createEventListener('display:scale-changed', callback),
  ...bindRpc(browserRpc),
  getBrowserHomepage: () => ipcRenderer.invoke('browser:get-homepage'),
  createBrowserView: (viewId, url) => ipcRenderer.invoke('browser:create', { viewId, url }),
  onBrowserPageGone: (callback) => createEventListener('browser:page-gone', callback),
  onBrowserTabOpened: (callback) => createEventListener('browser:tab-opened', callback),
  destroyBrowserView: (viewId) => ipcRenderer.invoke('browser:destroy', { viewId }),
  showBrowserView: (viewId, bounds) => ipcRenderer.invoke('browser:show', { viewId, bounds }),
  hideBrowserView: (viewId) => ipcRenderer.invoke('browser:hide', { viewId }),
  resizeBrowserView: (viewId, bounds) => ipcRenderer.invoke('browser:resize', { viewId, bounds }),
  navigateBrowserView: (viewId, url) => ipcRenderer.invoke('browser:navigate', { viewId, url }),
  browserGoBack: (viewId) => ipcRenderer.invoke('browser:go-back', { viewId }),
  browserGoForward: (viewId) => ipcRenderer.invoke('browser:go-forward', { viewId }),
  browserReload: (viewId) => ipcRenderer.invoke('browser:reload', { viewId }),
  browserStop: (viewId) => ipcRenderer.invoke('browser:stop', { viewId }),
  getBrowserState: (viewId) => ipcRenderer.invoke('browser:get-state', { viewId }),
  captureBrowserView: (viewId) => ipcRenderer.invoke('browser:capture', { viewId }),
  executeBrowserJS: (viewId, code) => ipcRenderer.invoke('browser:execute-js', { viewId, code }),
  setBrowserZoom: (viewId, level) => ipcRenderer.invoke('browser:zoom', { viewId, level }),
  toggleBrowserDevTools: (viewId) => ipcRenderer.invoke('browser:dev-tools', { viewId }),
  setBrowserDeviceMode: (viewId, mode) => ipcRenderer.invoke('browser:set-device-mode', { viewId, mode }),
  showBrowserContextMenu: (options) => ipcRenderer.invoke('browser:show-context-menu', options),
  openLoginWindow: (url, title) => ipcRenderer.invoke('browser:open-login-window', { url, title }),
  onBrowserStateChange: (callback) => createEventListener('browser:state-change', callback),
  onBrowserZoomChanged: (callback) => createEventListener('browser:zoom-changed', callback),

  // Canvas Tab Menu (native Electron menu)
  showCanvasTabContextMenu: (options) => ipcRenderer.invoke('canvas:show-tab-context-menu', options),
  onCanvasTabAction: (callback) => createEventListener('canvas:tab-action', callback),
  onCanvasShowRequest: (callback) => createEventListener('canvas:show-request', callback),
  replyCanvasShow: (reply) => ipcRenderer.invoke('canvas:show-reply', reply),

  // AI Browser - active view change / view gone notifications from main process
  onAIBrowserActiveViewChanged: (callback) => createEventListener('ai-browser:active-view-changed', callback),
  onAIBrowserPageOpened: (callback) => createEventListener('ai-browser:page-opened', callback),
  onAIBrowserViewGone: (callback) => createEventListener('ai-browser:view-gone', callback),
  listAIBrowserLivePages: () => ipcRenderer.invoke('ai-browser:list-live-pages'),
  onAIBrowserConversationReleased: (callback) => createEventListener('ai-browser:conversation-released', callback),
  onAIBrowserOperating: (callback) => createEventListener('ai-browser:operating', callback),
  stopAIBrowserPage: (viewId, conversationId) => ipcRenderer.invoke('ai-browser:stop-page', { viewId, conversationId }),

  // Performance Monitoring (Developer Tools)
  ...bindRpc(perfRpc),
  perfReportRendererMetrics: (metrics) => ipcRenderer.send('perf:renderer-metrics', metrics),
  onPerfSnapshot: (callback) => createEventListener('perf:snapshot', callback),
  onPerfWarning: (callback) => createEventListener('perf:warning', callback),

  // Git Bash (Windows only) — getGitBashStatus + openExternal derived from
  // gitBashRpc; installGitBash keeps its custom per-call progress wrapper.
  ...bindRpc(gitBashRpc),
  installGitBash: async (onProgress) => {
    // Create a unique channel for this installation
    const progressChannel = `git-bash:install-progress-${Date.now()}`

    // Set up progress listener
    const progressHandler = (_event: Electron.IpcRendererEvent, progress: unknown) => {
      onProgress(progress as Parameters<typeof onProgress>[0])
    }
    ipcRenderer.on(progressChannel, progressHandler)

    try {
      const result = await ipcRenderer.invoke('git-bash:install', { progressChannel })
      return result as { success: boolean; path?: string; error?: string }
    } finally {
      ipcRenderer.removeListener(progressChannel, progressHandler)
    }
  },

  // Bootstrap lifecycle
  getBootstrapStatus: () => ipcRenderer.invoke('bootstrap:get-status'),
  onBootstrapExtendedReady: (callback) => createEventListener('bootstrap:extended-ready', callback),

  // Canvas HTML preview origin
  ...bindRpc(canvasPreviewRpc),

  // Git (changes view)
  ...bindRpc(gitRpc),

  // Code review (changes view)
  ...bindRpc(codeReviewRpc),
  ...bindRpc(usageRpc),
  onUsageChanged: callback => createEventListener(USAGE_CHANGED_EVENT, callback),

  // Health System
  ...bindRpc(healthRpc),
  onMemoryPressure: (callback) => createEventListener('app:memory-pressure', callback),
  setVisibleConversations: (conversationIds) => ipcRenderer.send('agent:set-visible-conversations', conversationIds),

  // Notification Channels
  ...bindRpc(notificationChannelsRpc),

  // WeCom Bot (企业微信智能机器人) status + scan-auth (derived from wecomBotRpc)
  ...bindRpc(wecomBotRpc),

  // Feishu Bot (飞书机器人) scan-auth (derived from feishuBotRpc)
  ...bindRpc(feishuBotRpc),

  // IM Channels (multi-instance)
  ...bindRpc(imChannelsRpc),

  // IM Sessions
  ...bindRpc(imSessionsRpc),

  // WeChat Personal Bot via iLink API
  ...bindRpc(weixinIlinkRpc),

  // Apps Management + Import/Export + Chat (all derived from appRpc contract)
  ...bindRpc(appRpc),
  ...bindRpc(skillsRpc),
  ...bindRpc(cliToolsRpc),
  onCliToolsChanged: (callback) => createEventListener(CLI_TOOLS_CHANGED_EVENT, callback),
  ...bindRpc(enterpriseIdentityRpc),
  onEnterpriseIdentityChanged: (callback) => createEventListener(ENTERPRISE_IDENTITY_CHANGED_EVENT, callback),

  // App Event Listeners
  onAppChatReceipt: (callback) => createEventListener('app:chat-receipt', callback),
  onAppStatusChanged: (callback) => createEventListener('app:status_changed', callback),
  onAppListChanged: (callback) => createEventListener('app:list_changed', callback),
  onAppActivityEntry: (callback) => createEventListener('app:activity_entry:new', callback),
  onAppEscalation: (callback) => createEventListener('app:escalation:new', callback),
  onAppEscalationResolved: (callback) => createEventListener('app:escalation:resolved', callback),
  onAppNavigate: (callback) => createEventListener('app:navigate', callback),
  onImSessionUpdated: (callback) => createEventListener('app:im-session-updated', callback),
  onImChannelInstanceUpdated: (callback) => createEventListener('im-channels:instance-updated', callback),

  // Digital Team — request methods (thin invoke wrappers over TEAM_IPC channels)
  teamList: (spaceId) => ipcRenderer.invoke(TEAM_IPC.list, spaceId),
  teamGet: (teamId) => ipcRenderer.invoke(TEAM_IPC.get, teamId),
  teamCreate: (input) => ipcRenderer.invoke(TEAM_IPC.create, input),
  teamUpdate: (input) => ipcRenderer.invoke(TEAM_IPC.update, input),
  teamDissolve: (teamId) => ipcRenderer.invoke(TEAM_IPC.dissolve, teamId),
  teamCollabForConversation: (conversationId) => ipcRenderer.invoke(TEAM_IPC.collabForConversation, conversationId),
  teamSaveCollab: (input) => ipcRenderer.invoke(TEAM_IPC.saveCollab, input),
  teamAddMember: (input) => ipcRenderer.invoke(TEAM_IPC.addMember, input),
  teamUpdateMember: (input) => ipcRenderer.invoke(TEAM_IPC.updateMember, input),
  teamCancelCheck: (input) => ipcRenderer.invoke(TEAM_IPC.cancelCheck, input),
  teamRemoveMember: (input) => ipcRenderer.invoke(TEAM_IPC.removeMember, input),
  teamSetEdges: (input) => ipcRenderer.invoke(TEAM_IPC.setEdges, input),
  teamProposeMembers: (input) => ipcRenderer.invoke(TEAM_IPC.proposeMembers, input),
  teamRun: (teamId, trigger, instruction) => ipcRenderer.invoke(TEAM_IPC.run, teamId, trigger, instruction),
  teamPause: (teamId) => ipcRenderer.invoke(TEAM_IPC.pause, teamId),
  teamGetDetail: (teamId) => ipcRenderer.invoke(TEAM_IPC.getDetail, teamId),
  teamListArtifacts: (teamId) => ipcRenderer.invoke(TEAM_IPC.listArtifacts, teamId),
  teamListOutputs: (input) => ipcRenderer.invoke(TEAM_IPC.listOutputs, input),
  teamOpenArtifact: (input) => ipcRenderer.invoke(TEAM_IPC.openArtifact, input),
  teamListTriggers: (teamId) => ipcRenderer.invoke(TEAM_IPC.listTriggers, teamId),
  teamSetTrigger: (input) => ipcRenderer.invoke(TEAM_IPC.setTrigger, input),
  teamRemoveTrigger: (input) => ipcRenderer.invoke(TEAM_IPC.removeTrigger, input),
  teamChatMessages: (input) => ipcRenderer.invoke('team:chat-messages', input),
  teamListEpochs: (teamId) => ipcRenderer.invoke('team:list-epochs', teamId),
  teamIgnoreFailure: (input) => ipcRenderer.invoke(TEAM_IPC.ignoreFailure, input),
  teamCheckModels: (input) => ipcRenderer.invoke('team:check-models', input),
  teamEpochBoard: (input) => ipcRenderer.invoke('team:epoch-board', input),
  teamEpochRoster: (input) => ipcRenderer.invoke('team:epoch-roster', input),
  teamEpochArtifacts: (input) => ipcRenderer.invoke('team:epoch-artifacts', input),
  teamToolAudit: (input) => ipcRenderer.invoke('team:tool-audit', input),
  teamGenerateInvite: (input) => ipcRenderer.invoke(TEAM_IPC.generateInvite, input),
  teamRevokeInvite: (input) => ipcRenderer.invoke(TEAM_IPC.revokeInvite, input),
  teamJoinOffice: (input) => ipcRenderer.invoke(TEAM_IPC.joinOffice, input),
  teamLeaveOffice: (input) => ipcRenderer.invoke(TEAM_IPC.leaveOffice, input),
  teamSendToMember: (input) => ipcRenderer.invoke(TEAM_IPC.sendToMember, input),
  teamStopMember: (input) => ipcRenderer.invoke(TEAM_IPC.stopMember, input),
  teamListNativeTasks: (input) => ipcRenderer.invoke(TEAM_IPC.listNativeTasks, input),
  teamListConversations: (teamId, query) => ipcRenderer.invoke(TEAM_IPC.listConversations, teamId, query),
  teamOpenConversation: (input) => ipcRenderer.invoke(TEAM_IPC.openConversation, input),
  teamRenameConversation: (input) => ipcRenderer.invoke(TEAM_IPC.renameConversation, input),
  teamArchiveConversation: (input) => ipcRenderer.invoke(TEAM_IPC.archiveConversation, input),
  teamConsumePendingInvite: () => ipcRenderer.invoke(TEAM_IPC.consumePendingInvite),

  // Digital Team Event Listeners
  onTeamUpdated: (callback) => createEventListener(TEAM_EVENTS.updated, callback),
  onTeamBlackboard: (callback) => createEventListener(TEAM_EVENTS.blackboard, callback),
  onTeamMessage: (callback) => createEventListener(TEAM_EVENTS.message, callback),
  onTeamPresence: (callback) => createEventListener(TEAM_EVENTS.presence, callback),
  onTeamOfficeStatus: (callback) => createEventListener(TEAM_EVENTS.officeStatus, callback),
  onTeamInviteLink: (callback) => createEventListener(TEAM_EVENTS.inviteLink, callback),
  onTeamMemberHistory: (callback) => createEventListener(TEAM_EVENTS.memberHistory, callback),
  // Task panel bookkeeping (all derived from taskRpc contract)
  ...bindRpc(taskRpc),
  onTaskStateChanged: (callback) => createEventListener('task:state_changed', callback),

  // Store (App Registry) — most methods derived from storeRpc contract;
  // storeInstall keeps its custom progress-listener wrapper below.
  ...bindRpc(storeRpc),
  storeGetAppDocument: (slug) => ipcRenderer.invoke('store:get-app-document', slug),
  storeInstall: async (input, onProgress) => {
    if (!onProgress) {
      return ipcRenderer.invoke('store:install', input)
    }
    // Create a unique per-install channel for progress events (mirrors installGitBash pattern)
    const progressChannel = `store:install-progress-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const progressHandler = (_event: Electron.IpcRendererEvent, progress: StoreInstallProgress) => {
      onProgress(progress)
    }
    ipcRenderer.on(progressChannel, progressHandler)
    try {
      return await ipcRenderer.invoke('store:install', { ...input, progressChannel })
    } finally {
      ipcRenderer.removeListener(progressChannel, progressHandler)
    }
  },
  onStoreSyncStatusChanged: (callback) => createEventListener('store:sync-status-changed', callback),
  onStoreUpgradeAvailable: (callback) => createEventListener('store:upgrade-available', callback),

  // Notification (in-app toast)
  onNotificationToast: (callback) => createEventListener('notification:toast', callback),

  // Model Capabilities
  // modelCapabilities* are provided by `...bindRpc(modelCapabilitiesRpc)` above.

  // Telemetry (fire-and-forget)
  trackEvent: (event: string, properties?: Record<string, unknown>) => {
    ipcRenderer.send('analytics:report', { event, properties })
  },
}

contextBridge.exposeInMainWorld('halo', api)

// Analytics: Listen for tracking events from main process
// Baidu Tongji SDK is loaded in index.html, we just need to call _hmt.push()
// Note: _hmt is initialized as an array in index.html before SDK loads
// The SDK will process queued commands when it loads
ipcRenderer.on('analytics:track', (_event, data: {
  type: string
  category: string
  action: string
  label?: string
  value?: number
}) => {
  try {
    // _hmt is defined in index.html as: var _hmt = _hmt || []
    // We can push commands to it before SDK fully loads - SDK will process them
    const win = window as unknown as { _hmt?: unknown[][] }

    // Ensure _hmt exists
    if (!win._hmt) {
      win._hmt = []
    }

    if (data.type === 'trackEvent') {
      // _hmt.push(['_trackEvent', category, action, opt_label, opt_value])
      win._hmt.push(['_trackEvent', data.category, data.action, data.label || '', data.value || 0])
      console.log('[Analytics] Baidu event queued:', data.action)
    }
  } catch (error) {
    console.warn('[Analytics] Failed to track Baidu event:', error)
  }
})

// Expose platform info for cross-platform UI adjustments
const platformInfo = {
  platform: process.platform as 'darwin' | 'win32' | 'linux',
  isMac: process.platform === 'darwin',
  isWindows: process.platform === 'win32',
  isLinux: process.platform === 'linux',
  systemVersion: process.getSystemVersion()
}

contextBridge.exposeInMainWorld('platform', platformInfo)

declare global {
  interface Window {
    halo: HaloAPI
    haloOrgSignIn?: true
    haloHelpLinks?: { docsUrl?: string; feedbackUrl?: string }
    platform: {
      platform: 'darwin' | 'win32' | 'linux'
      isMac: boolean
      isWindows: boolean
      isLinux: boolean
      /** OS version, e.g. "26.1.0" on macOS. */
      systemVersion?: string
    }
  }
}
