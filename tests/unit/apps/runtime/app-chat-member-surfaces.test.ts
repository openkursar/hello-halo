/**
 * Unit tests for the surfaces a digital-human turn mounts when the app running
 * it was built for a temporary collaboration.
 *
 * Such a member is deleted with the team, so anything whose only purpose is to
 * outlive the work is withheld: its memory (nothing will ever read the file) and
 * managing other digital humans (artifacts that would outlive their maker). The
 * team layer reports the fact (`TeamPromptContext.selfIsDisposable`); this test
 * pins what the turn does with it — the only place that can be wrong.
 *
 * The heavy module graph of app-chat.ts is stubbed (same scaffolding as
 * app-chat-trust-boundary.test.ts) so a turn runs without spawning a real CC
 * subprocess; the session layer is a fake whose send() settles the round.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi, type MockInstance } from 'vitest'
import type { ChatEngineState } from '../../../../src/main/apps/runtime/session-store'

// ============================================
// Mocks (must be declared before importing app-chat)
// ============================================

const MEMORY_INSTRUCTIONS = '## State | one-line shared-state summary'

const { getPromptInstructions, createHaloAppsMcpServer } = vi.hoisted(() => ({
  getPromptInstructions: vi.fn(),
  createHaloAppsMcpServer: vi.fn(() => ({ _isMcpServer: true, name: 'sentinel-halo-apps' })),
}))

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  unstable_v2_createSession: vi.fn(),
  tool: vi.fn((opts: any) => ({ ...opts, _isTool: true })),
  createSdkMcpServer: vi.fn((opts: any) => ({
    name: opts.name,
    version: opts.version,
    tools: opts.tools,
    _isMcpServer: true,
  })),
}))

const { consumers, v2Sessions, send } = vi.hoisted(() => ({
  consumers: new Map<string, unknown>(),
  v2Sessions: new Map<string, unknown>(),
  send: vi.fn(),
}))

vi.mock('../../../../src/main/services/agent/session-manager', () => ({
  hasDispatchedTurn: () => false,
  activeSessions: new Map(),
  hasPendingSessionInput: () => false,
  v2Sessions,
  closeV2Session: vi.fn(),
  acquireV2Session: vi.fn(async () => ({
    session: { send, setMaxThinkingTokens: vi.fn() },
    isCurrent: true,
    isUsable: true,
    onRetired: () => () => {},
    send,
    close: vi.fn(),
    release: vi.fn(),
  })),
  getConsumerHandle: (id: string) => consumers.get(id) ?? null,
  getRunningConsumerIds: () => Array.from(consumers.keys()),
  markTurnDispatched: vi.fn(),
  updateConsumerDisplayModel: vi.fn(),
}))

vi.mock('../../../../src/main/services/agent/control', () => ({
  emitUserStop: vi.fn(),
  stopGeneration: vi.fn(async () => {}),
  getSessionState: () => ({ isActive: false, thoughts: [] }),
}))

// The sink settles as soon as the message is handed to the session — this test
// asks what the turn was built with, not how the reply streams back.
const { sink, beginRound } = vi.hoisted(() => {
  const beginRound = vi.fn(() => ({
    done: Promise.resolve(),
    cancel: vi.fn(),
    noteAskedUser: vi.fn(),
    onProgress: undefined,
    onMessageAccepted: undefined,
    onReply: undefined,
  }))
  return {
    beginRound,
    sink: { writeUserMessage: vi.fn(), beginRound, setTurnIdentity: vi.fn() },
  }
})
vi.mock('../../../../src/main/apps/runtime/app-chat-sink', () => ({
  bindAppChatEngine: (sink: unknown) => sink,
  onAppChatRoundChange: () => () => {},
  getAppChatSink: () => sink,
  peekAppChatSink: () => undefined,
  hasActiveAppChatRound: () => false,
  getConversationsWithActiveRound: () => [],
  disposeAppChatSink: vi.fn(),
}))

// The team layer, reduced to the one fact app-chat reads from it.
const { buildPromptContext, getDelegatedPolicy } = vi.hoisted(() => ({
  buildPromptContext: vi.fn(),
  getDelegatedPolicy: vi.fn(() => undefined),
}))
// Partial: only the accessor is faked, so modules that merely read the runtime
// (live instances, the board) keep their real implementations.
const teamRuntimeReady = vi.hoisted(() => ({ current: true }))
const teamAuthority = vi.hoisted(() => ({ ready: true,
  current: null as ReturnType<typeof import('./fixtures/participant-service').createScopedParticipantService> | null,
  store: null as TeamStore | null,
  orchestration: null as ReturnType<typeof createOrchestration> | null,
  real: null as import('../../../../src/main/apps/team/participant-service').ParticipantService | null,
}))
const participantFixture = vi.hoisted(() => ({ current: null as import('../../../../src/main/apps/runtime/team/participant-execution').ResolvedParticipant | null }))
vi.mock('../../../../src/main/apps/runtime/team/participant-execution', () => ({
  resolveParticipantExecution: () => participantFixture.current,
}))
vi.mock('../../../../src/main/apps/team', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../src/main/apps/team')>()
  const { createScopedParticipantService } = await import('./fixtures/participant-service')
  teamAuthority.current = createScopedParticipantService()
  return { ...actual, getTeamStore: () => teamAuthority.store ?? (participantFixture.current ? { getTeamById: () => ({ ephemeral: true }) } : null),
    getTeamService: () => teamAuthority.ready
      ? { participants: teamAuthority.real ?? teamAuthority.current!.service, getCollaborationScope: () => null, getCollabForConversation: () => null } : null }
})
vi.mock('../../../../src/main/apps/runtime/team', async (importOriginal) => ({
  reportingTeamName: () => undefined,
  ...(await importOriginal<Record<string, unknown>>()),
  getActiveTeamRuntime: () => teamRuntimeReady.current ? ({
    buildPromptContext,
    getDelegatedPolicy,
    getTeamName: () => 'Test Team',
    noteEpochTurn: teamAuthority.orchestration?.noteEpochTurn ?? (() => true),
    noteMemberStatusChanged: () => {},
    noteMemberTurnStarted: () => {},
    noteMemberTurnEnded: () => {},
    reconcileAwaitingDecision: () => {},
    recordToolAudit: () => {},
    maybeAutoNameConversation: () => {},
    bus: { drainMailbox: () => {} },
  }) : null,
}))
vi.mock('../../../../src/main/apps/runtime/team/team-tools', () => ({
  createTeamMcpServer: () => ({ _isMcpServer: true, name: 'halo-team' }),
  createCoordinationMcpServer: (_resolve: unknown, options: unknown) => ({ _isMcpServer: true, name: 'halo-team', coordination: options }),
}))
// The base toolset reaches the digital-human tools through the app bridge.
vi.mock('../../../../src/main/services/app-bridge', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createHaloAppsMcpServer,
  getAppManager: () => ({ getApp: () => app, listEffectiveMcpApps, listManagedToolSkillFolders: () => [] }),
}))
const { buildUserSessionSdkOptions } = vi.hoisted(() => ({ buildUserSessionSdkOptions: vi.fn((_options: Record<string, unknown>) => ({})) }))
const { getEngineCapabilities } = vi.hoisted(() => ({ getEngineCapabilities: vi.fn((): unknown => null) }))
vi.mock('../../../../src/main/services/agent/resolved-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/main/services/agent/resolved-sdk')>()),
  getEngineCapabilities,
}))

vi.mock('../../../../src/main/services/agent/sdk-config', () => ({
  markMcpServerSettings: (server: unknown) => server,
  resolveCredentialsForSdk: vi.fn(async () => ({
    displayModel: 'test-model',
    sdkModel: 'test-model',
    anthropicApiKey: 'key',
    anthropicBaseUrl: 'https://example.invalid',
    capabilities: {},
  })),
  buildUserSessionSdkOptions,
  // The real merge: what is under test here is that app-chat goes through it.
  addSdkHooks: (options: Record<string, any>, hooks: Record<string, unknown[]>) => {
    const merged: Record<string, unknown[]> = { ...(options.hooks ?? {}) }
    for (const [event, list] of Object.entries(hooks)) merged[event] = [...(merged[event] ?? []), ...list]
    options.hooks = merged
  },
}))
vi.mock('../../../../src/main/services/agent/reasoning-effort', () => ({
  applyReasoningEffort: () => 0,
  pickReasoningEffort: () => undefined,
}))

vi.mock('../../../../src/main/services/agent/permission-handler', () => ({
  createCanUseTool: vi.fn(() => vi.fn()),
}))
const { buildMessageContent, modelAcceptsImages } = vi.hoisted(() => ({
  buildMessageContent: vi.fn((text: string, _images?: unknown[]) => text),
  modelAcceptsImages: vi.fn(() => false),
}))
vi.mock('../../../../src/main/services/agent/message-utils', () => ({
  buildMessageContent,
  formatCanvasContext: () => '',
}))
const { prepareNonVisionImageFallback } = vi.hoisted(() => ({ prepareNonVisionImageFallback: vi.fn((_params: unknown): any => undefined) }))
vi.mock('../../../../src/main/services/agent/image-attachments', () => ({ prepareNonVisionImageFallback, modelAcceptsImages }))
vi.mock('../../../../src/main/services/agent/helpers', () => ({
  getApiCredentials: vi.fn(async () => ({ provider: 'anthropic' })),
  getApiCredentialsForSelection: vi.fn(async () => ({ provider: 'anthropic' })),
  getWorkingDir: vi.fn(),
  getHeadlessElectronPath: vi.fn(() => '/electron'),
  getDbMcpServers: vi.fn(() => null),
}))
vi.mock('../../../../src/main/services/agent/events', () => ({ onAgentEvent: () => ({ dispose: () => {} }), emitAgentEvent: vi.fn(), emitHumanRequest: vi.fn() }))
// A borrowed turn lists the skills it could load; none here.
const { listLoadableSkillCopies } = vi.hoisted(() => ({ listLoadableSkillCopies: vi.fn((_spaceId: string): unknown[] => []) }))
vi.mock('../../../../src/main/apps/skill-discovery', () => ({ listLoadableSkillCopies }))
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn(async () => {}), trackErrorSurface: vi.fn() },
}))
vi.mock('../../../../src/main/services/ai-browser', () => ({
  createAIBrowserMcpServer: vi.fn(),
  createScopedBrowserContext: vi.fn(() => ({ destroy: vi.fn(), closePages: vi.fn(), ownedViewCount: 0, hasRevealedView: () => false })),
  AI_BROWSER_DESCRIPTION: 'Browse websites',
  AI_BROWSER_SYSTEM_PROMPT: 'AI browser instructions',
}))
vi.mock('../../../../src/main/services/ai-terminal', () => ({
  createTerminalMcpServer: vi.fn(),
  getGlobalTerminalContext: vi.fn(),
  isTerminalAvailable: () => false,
  AI_TERMINAL_DESCRIPTION: 'Run interactive terminals',
  AI_TERMINAL_SYSTEM_PROMPT: 'AI terminal instructions',
}))
vi.mock('../../../../src/main/services/web-search', () => ({
  createWebSearchMcpServer: () => ({ _isMcpServer: true, name: 'web-search' }),
}))
vi.mock('../../../../src/main/services/ocr', () => ({
  createOcrMcpServer: () => ({ _isMcpServer: true, name: 'ocr' }),
}))
vi.mock('../../../../src/main/services/api-ref', () => ({
  createApiRefMcpServer: () => ({ _isMcpServer: true, name: 'halo-api-ref' }),
  HALO_API_DESCRIPTION: 'Operate Halo',
  HALO_API_USAGE_GUIDE: 'Halo API usage',
  HALO_API_TOOLSET_ID: 'halo-api-ref',
}))
vi.mock('../../../../src/main/apps/runtime/mail-accounts', () => ({
  organizationMailboxSignIn: () => undefined,
  calendarOffered: () => false,
  listMailAccounts: async () => [],
  mailAccountSource: () => ({ list: async () => [], setupHint: '' }),
}))
vi.mock('../../../../src/main/services/email-mcp', () => ({
  createEmailMcpServer: () => ({ _isMcpServer: true, name: 'halo-email' }),
}))
vi.mock('../../../../src/main/services/official-docs-mcp', () => ({
  createOfficialDocsSession: () => ({
    server: { _isMcpServer: true, name: 'halo-docs' },
    guideConsulted: () => false,
  }),
}))
vi.mock('../../../../src/main/apps/runtime/notify-tool', () => ({
  createNotifyToolServer: () => ({ _isMcpServer: true, name: 'halo-notify' }),
}))
vi.mock('../../../../src/main/apps/runtime/reminders/tool', () => ({
  createRemindersMcpServer: () => ({ _isMcpServer: true, name: 'halo-reminders' }),
}))
vi.mock('../../../../src/main/services/canvas-show', () => ({ createCanvasMcpServer: () => ({}) }))
const { listStandingTeams } = vi.hoisted(() => ({
  listStandingTeams: vi.fn((_appId: string): Array<{ teamId: string; name: string; role: string; isLead: boolean; hostedElsewhere: boolean }> => []),
}))
vi.mock('../../../../src/main/apps/runtime/standing-teams', () => ({ listStandingTeams }))
vi.mock('../../../../src/main/apps/runtime/report-tool', () => ({
  createReportToolServer: () => ({ _isMcpServer: true, name: 'halo-report' }),
}))
const sessionRegistry = vi.hoisted(() => ({
  current: null as null | {
    register: ReturnType<typeof vi.fn>
    getPendingResume?: () => string | undefined
    getSessionRevision?: (appId: string, channel: string, chatId: string) => object | undefined
    getPushableSessions: () => []
  },
}))
const { loadChatSessionId, loadChatEngineState } = vi.hoisted(() => {
  const loadChatSessionId = vi.fn<[], string | undefined>()
  return { loadChatSessionId, loadChatEngineState: vi.fn<[string, string, string], ChatEngineState>(() => ({ sessionId: loadChatSessionId() })) }
})
vi.mock('../../../../src/main/apps/runtime/im-session-registry', () => ({
  getImSessionRegistry: () => sessionRegistry.current,
}))
const { prepareAppEngineSession } = vi.hoisted(() => ({
  prepareAppEngineSession: vi.fn((options: { state: { sessionId?: string }; legacySessionId?: string }): { resumeSessionId?: string; engineHandoffContent?: string } => ({ resumeSessionId: options.state.sessionId ?? options.legacySessionId })),
}))
vi.mock('../../../../src/main/apps/runtime/engine-selection', () => ({
  resolveAppSessionEngine: vi.fn(async (selection: { engineId?: string; checkPiWake?: () => void }) => {
    if (selection.engineId === 'pi') selection.checkPiWake?.()
    return selection.engineId ?? 'halo'
  }),
  prepareAppEngineSession,
}))

vi.mock('../../../../src/main/apps/runtime/session-store', () => ({
  saveChatEngineRouting: (_space: string, _app: string, _run: string, engineId: string, state: any = {}) => state.sessionId || state.binding || state.routingEngine ? state : { routingEngine: engineId },
  loadChatEngineState,
  saveChatEngineBinding: vi.fn(() => true),
  loadChatSessionId,
  saveChatSessionId: vi.fn(),
  deleteChatSessionId: vi.fn(),
  deleteTranscriptImages: vi.fn(),
  copySessionJsonl: vi.fn(),
  readSessionMessages: () => [],
}))
vi.mock('../../../../src/main/foundation/config.service', () => ({
  isProjectMcpEnabled: () => false,
  getConfig: () => ({}),
  getHaloDir: () => '/tmp/halo-test',
  getTempSpacePath: () => '/tmp/halo-test/temp',
  onApiConfigChange: vi.fn(),
  onAgentConfigChange: vi.fn(),
  onNetworkConfigChange: vi.fn(),
  onAiSourcesConfigChange: vi.fn(),
}))
vi.mock('../../../../src/main/services/space.service', () => ({
  getSpace: () => ({ id: 'space-1', path: '/tmp/halo-test/space' }),
  getSpaceDir: () => '/tmp/halo-test/space',
}))

const { app, environment, activityStore, listEffectiveMcpApps } = vi.hoisted(() => {
  const app = {
    id: 'app-member',
    spaceId: 'space-1',
    status: 'active',
    permissions: { granted: [], denied: [] },
    userConfig: {},
    userOverrides: undefined as { engineId?: string } | undefined,
    spec: {
      name: 'Tester',
      type: 'automation',
      system_prompt: 'You test things.',
      config_schema: [],
      permissions: [],
      requires: { mcps: [] },
    },
  }
  return {
    app,
    environment: {
      spaceId: 'space-1',
      spacePath: '/tmp/halo-test/space',
      workDir: '/tmp/halo-test/space',
      memoryDir: '/tmp/halo-test/memory',
      mcpBindings: {} as Record<string, string>,
    },
    listEffectiveMcpApps: vi.fn((): unknown[] => []),
    activityStore: { getSessionEnvironment: vi.fn(), deleteSessionEnvironment: vi.fn(), pinSessionEnvironment: vi.fn(), registerParticipantActor: vi.fn() },
  }
})
const toolSkills = vi.hoisted(() => ({ folders: {} as Record<string, string>, bound: [] as string[] }))
vi.mock('../../../../src/main/apps/manager', () => ({
  getAppManager: () => ({
    getApp: (id: string) => participantFixture.current?.app.id === id ? null : app, listEffectiveMcpApps,
    listManagedToolSkillFolders: (include?: (toolId: string) => boolean) =>
      Object.entries(toolSkills.folders).filter(([toolId]) => !include || include(toolId)).map(([, folder]) => folder),
  }),
}))
vi.mock('../../../../src/main/services/enterprise-identity', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getToolCredentialBindings: () => toolSkills.bound.map(toolId => ({ toolId })),
}))
vi.mock('../../../../src/main/apps/runtime/execution-environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/main/apps/runtime/execution-environment')>()),
  resolveChatEnvironment: () => environment,
  resolveChatRecordEnvironment: () => environment,
  validateExecutionEnvironment: vi.fn(),
  resolveExecutionEnvironment: () => environment,
  legacySessionEnvironmentKey: (appId: string, runId: string) => `legacy:${appId}:${runId}`,
}))
vi.mock('../../../../src/main/apps/runtime/index', () => ({
  getAppMemoryService: () => ({
    getPromptInstructions,
  }),
  getActivityStore: () => activityStore,
}))
vi.mock('../../../../src/main/apps/runtime/turn/memory-lifecycle', () => ({
  prepareMemoryForTurn: vi.fn(async () => ({
    snapshot: {
      exists: false, totalLines: 0, sizeBytes: 0, nowBytes: 0, fullContent: null, headers: [], firstSection: null,
      layout: { file: '/tmp/memory.md', dataDir: '/tmp/memory', topicsDir: '/tmp/memory/topics', runDir: '/tmp/memory/run', archiveDir: '/tmp/memory/archive', snapshotsDir: '/tmp/memory/.snapshots', consolidationDir: '/tmp/memory/.consolidation', stateFile: '/tmp/memory/.state.json' },
      topics: { root: '/tmp/memory/topics', children: [], topicCount: 0, totalBytes: 0, truncated: false },
      runTotalCount: 0, archiveCount: 0,
    },
  })),
  requestAppMemoryConsolidation: vi.fn(),
  memoryPromptOptions: vi.fn(() => ({})),
  loadSpaceTopicsForTurn: vi.fn(async () => null),
  appMemoryGuard: vi.fn(() => ({ writable: [], readOnly: [], label: 'test' })),
  appMemorySettings: vi.fn(() => ({ enabled: true, autoConsolidate: true, cadence: 'diligent' })),
  appTurnFileAccess: vi.fn(() => ({
    cwd: '/tmp', memoryWritable: [], memoryReadable: [], attachedFiles: [],
    workspaceRoots: ['/tmp'], closed: [], hookGuarded: [], memorySystemPaths: [],
  })),
}))

vi.mock('../../../../src/main/services/memory-consolidation', () => ({
  requestConsolidation: vi.fn(),
}))

// ============================================
// Imports (after all mocks)
// ============================================

import { resolveAppSessionEngine } from '../../../../src/main/apps/runtime/engine-selection'
import { sendAppChatMessage, remoteChatInputStatus, deleteNativeChatSession, onNativeChatDeleted } from '../../../../src/main/apps/runtime/app-chat'
import { hasChatBrowserContext, destroyAllChatBrowserContexts } from '../../../../src/main/apps/runtime/app-chat-browser'
import { createScopedBrowserContext } from '../../../../src/main/services/ai-browser'
import { acquireV2Session, updateConsumerDisplayModel } from '../../../../src/main/services/agent/session-manager'
import { getApiCredentialsForSelection, getDbMcpServers } from '../../../../src/main/services/agent/helpers'
import { resolveCredentialsForSdk } from '../../../../src/main/services/agent/sdk-config'
import { requestAppMemoryConsolidation, prepareMemoryForTurn, appMemorySettings, loadSpaceTopicsForTurn } from '../../../../src/main/apps/runtime/turn/memory-lifecycle'
import { generatePromptInstructions } from '../../../../src/main/platform/memory'
import { describeSelfInstance, formatInstanceTag } from '../../../../src/main/apps/runtime/live-instances'
import { setImPermissionContext, clearImPermissionContext, type ImPermissionContext } from '../../../../src/main/apps/runtime/im-permission-registry'
import { setActiveImChannelManager } from '../../../../src/main/apps/runtime/im-channels'
import * as inboundImages from '../../../../src/main/apps/runtime/im-channels/inbound-image'
import { buildTeamSessionKey } from '../../../../src/shared/apps/team-types'
import { fullCapabilityPolicy } from '../../../../src/shared/apps/capability-policy'
import { registerToolset } from '../../../../src/main/services/agent/toolsets'
import { buildLocalSessionKey, getAppChatConversationId } from '../../../../src/shared/apps/im-keys'
import * as conversationMcp from '../../../../src/main/apps/conversation-mcp'
import { registerExecutionHost } from './fixtures/execution-host'
import { getActiveTeamRuntime } from '../../../../src/main/apps/runtime/team'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMessageBus } from '@hello-halo/agent-sdk/collaboration'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import { TeamStore } from '../../../../src/main/apps/team/store'
import { MIGRATION_NAMESPACE, migrations } from '../../../../src/main/apps/team/migrations'
import { createParticipantService } from '../../../../src/main/apps/team/participant-service'
import { createWorkMembership } from '../../../../src/main/apps/runtime/team/membership'
import { createOrchestration } from '../../../../src/main/apps/runtime/team/orchestration'
import { resolveAppChatSendTarget } from '../../../../src/main/controllers/app-chat-target.controller'
import { appChatRunId } from '../../../../src/main/apps/runtime/execution-environment'
import type { TeamTriggerContext } from '../../../../src/shared/apps/team-types'

beforeEach(() => {
  registerExecutionHost(getActiveTeamRuntime as any)
  teamAuthority.ready = true
  teamAuthority.current!.reset()
  participantFixture.current = null
  for (const epochId of ['epoch-1', 'epoch-context-window', 'policy-snapshot', 'restricted-live-input', 'epoch-outside', 'external-authority-missing', 'external-authority-message']) {
    teamAuthority.current!.allow('team-1', epochId, 'app-member')
  }
  app.userOverrides = undefined
  getPromptInstructions.mockImplementation(generatePromptInstructions)
  send.mockClear()
  loadChatSessionId.mockReset()
  loadChatEngineState.mockReset().mockImplementation(() => ({ sessionId: loadChatSessionId() }))
  prepareAppEngineSession.mockReset().mockImplementation(options => ({ resumeSessionId: options.state.sessionId ?? options.legacySessionId }))
  environment.mcpBindings = {}
  listEffectiveMcpApps.mockReset().mockReturnValue([])
  vi.mocked(getDbMcpServers).mockReset().mockReturnValue(null)
  // A chat's browser context lives with its engine session, and the mocked
  // session above never retires; without this, a context from an earlier
  // test would be found held by a live session.
  destroyAllChatBrowserContexts('test-reset')
  getEngineCapabilities.mockReturnValue({ features: { permissionRules: true, hooks: true } })
  sessionRegistry.current = null
  vi.mocked(prepareMemoryForTurn).mockClear()
  vi.mocked(loadSpaceTopicsForTurn).mockClear()
  vi.mocked(appMemorySettings).mockReturnValue({ enabled: true, autoConsolidate: true, cadence: 'diligent' })
})

const TEAM_ID = 'team-1'
const EPOCH_ID = 'epoch-1'
const CONVERSATION = buildTeamSessionKey(app.id, TEAM_ID, EPOCH_ID)

/** The turn as the runtime dispatches it: a teammate's message to this member. */
function memberTurn(opts: { origin?: 'colleague' | 'guest' } = {}): Parameters<typeof sendAppChatMessage>[0] {
  return {
    appId: app.id,
    spaceId: 'space-1',
    message: 'reply "ok"',
    conversationId: CONVERSATION,
    teamContext: {
      teamId: TEAM_ID,
      epochId: EPOCH_ID,
      // How a teammate's message reaches a member (see TeamTriggerContext).
      kind: 'message',
      fromAppId: 'app-coordinator',
      wait: false,
      correlationId: 'corr-1',
      ...(opts.origin ? { origin: opts.origin } : {}),
    },
  }
}

/** What the turn handed the session layer, once it had assembled everything. */
function mountedSurfaces(): { mcpServers: Record<string, unknown>; systemPrompt: string } {
  const call = buildUserSessionSdkOptions.mock.calls.at(-1) as unknown as [{ mcpServers: Record<string, unknown> }]
  const options = buildUserSessionSdkOptions.mock.results.at(-1)!.value as { systemPrompt?: string | { append: string } }
  return {
    mcpServers: call[0].mcpServers,
    systemPrompt: typeof options.systemPrompt === 'string' ? options.systemPrompt : options.systemPrompt?.append ?? '',
  }
}

function disposableMemberContext(): void {
  buildPromptContext.mockReturnValue({
    teamName: 'Temporary work',
    goal: 'Answer a test message',
    collabMode: 'free',
    escalationRouting: 'user',
    selfMemberName: 'tester',
    selfRole: 'QA',
    selfIsLead: false,
    selfIsDisposable: true,
    roster: [],
  })
}

function keptMemberContext(): void {
  buildPromptContext.mockReturnValue({
    teamName: 'Standing team',
    goal: 'Keep the release green',
    collabMode: 'free',
    escalationRouting: 'user',
    selfMemberName: 'tester',
    selfRole: 'QA',
    selfIsLead: false,
    selfIsDisposable: false,
    roster: [],
  })
}

describe('source authority at dispatch', () => {
  it.each([true, false])('revalidates a source after engine acquisition (revoked=%s) before recording or sending it', async revoked => {
    keptMemberContext()
    beginRound.mockClear()
    sink.writeUserMessage.mockClear()
    let current = true, entered = false
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    const acquire = vi.mocked(acquireV2Session).getMockImplementation()!
    vi.mocked(acquireV2Session).mockImplementationOnce(async (...args) => {
      entered = true
      await ready
      return acquire(...args)
    })
    const onAdmitted = vi.fn()
    const running = sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId: getAppChatConversationId(app.id),
      message: 'Review this collaborator report before replying.', collaborationRequestId: 'original-request', canStart: () => current, onAdmitted,
      recorded: { content: 'Original collaborator report.', provenance: { source: 'team-message', metadata: { teamId: 'source-team', epochId: 'source-work' } } },
    })
    const settled = running.then(() => undefined, error => error)
    try {
      await vi.waitFor(() => expect(entered).toBe(true))
      expect(sink.writeUserMessage).not.toHaveBeenCalled()
      current = !revoked
    } finally { release() }
    expect(await settled).toBeUndefined()
    expect(onAdmitted).toHaveBeenCalledOnce()
    if (revoked) {
      expect(send).not.toHaveBeenCalled()
      expect(beginRound).not.toHaveBeenCalled()
      expect(sink.writeUserMessage).not.toHaveBeenCalled()
    } else {
      expect(send).toHaveBeenCalledOnce()
      expect(beginRound).toHaveBeenCalledOnce()
      expect(sink.writeUserMessage).toHaveBeenCalledWith('Original collaborator report.', undefined, undefined,
        expect.objectContaining({ source: 'team-message' }), undefined)
    }
  })

  it.each(['submission', 'dispatch'])('returns a failed receipt if collaboration becomes unavailable at %s', async stage => {
    keptMemberContext()
    sink.writeUserMessage.mockClear()
    const turn = memberTurn()
    const correlationId = `refused-${stage}`
    const acquire = vi.mocked(acquireV2Session).getMockImplementation()!
    if (stage === 'submission') teamAuthority.ready = false
    else vi.mocked(acquireV2Session).mockImplementationOnce(async (...args) => {
      const lease = await acquire(...args)
      teamAuthority.ready = false
      return lease
    })
    try {
      const sent = sendAppChatMessage({ ...turn, teamContext: { ...turn.teamContext!, kind: 'human_message', fromAppId: null, correlationId },
        humanInput: true, trackInput: true, clientChannel: 'remote_web' })
      if (stage === 'submission') await expect(sent).rejects.toThrow(/collaboration/i)
      else await sent
      expect(remoteChatInputStatus({ conversationId: CONVERSATION, correlationId })).toBe('failed')
      expect(sink.writeUserMessage).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    } finally { teamAuthority.ready = true }
  })

  it('refuses a team delivery while collaboration admission is unavailable', async () => {
    keptMemberContext()
    vi.mocked(acquireV2Session).mockClear()
    sink.writeUserMessage.mockClear()
    teamAuthority.ready = false
    try {
      await expect(sendAppChatMessage(memberTurn())).rejects.toThrow(/collaboration|Collaboration/)
      expect(acquireV2Session).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      expect(sink.writeUserMessage).not.toHaveBeenCalled()
    } finally { teamAuthority.ready = true }
  })
})

describe('a temporary collaboration member mounts no memory and no digital-human tools', () => {
  it('passes a digital human explicit engine choice to history preparation', async () => {
    app.userOverrides = { engineId: 'anthropic' }
    prepareAppEngineSession.mockClear()
    await sendAppChatMessage(memberTurn())
    expect(prepareAppEngineSession).toHaveBeenCalledWith(expect.objectContaining({ engineId: 'anthropic', explicitEngine: true }))
  })
  beforeEach(() => {
    buildUserSessionSdkOptions.mockClear()
    beginRound.mockClear()
    getPromptInstructions.mockClear()
    createHaloAppsMcpServer.mockClear()
    vi.mocked(requestAppMemoryConsolidation).mockClear()
    disposableMemberContext()
  })

  it('never asks the digital human for its memory instructions', async () => {
    await sendAppChatMessage(memberTurn())
    expect(getPromptInstructions).not.toHaveBeenCalled()
    expect(mountedSurfaces().systemPrompt).not.toContain(MEMORY_INSTRUCTIONS)
  })

  it('mounts neither the memory tool nor the digital-human tools', async () => {
    await sendAppChatMessage(memberTurn())
    const servers = mountedSurfaces().mcpServers
    expect(Object.keys(servers)).not.toContain('halo-memory')
    expect(Object.keys(servers)).not.toContain('halo-apps')
    // Not merely uninjected — never built, so nothing can leak one back in.
    expect(createHaloAppsMcpServer).not.toHaveBeenCalled()
  })

  it('opens the session with no memory block and does no memory housekeeping', async () => {
    await sendAppChatMessage(memberTurn())
    const sent = send.mock.calls.at(-1)![0] as string
    expect(sent).not.toContain('## Memory')
    expect(requestAppMemoryConsolidation).not.toHaveBeenCalled()
  })

  it('accepts the next teammate message without a paused inherited MCP and restores it when enabled again', async () => {
    const connection = {
      id: 'original-connection', specId: 'messages', status: 'active',
      spec: { type: 'mcp', mcp_server: { transport: 'http', url: 'https://example.invalid/mcp' } },
    }
    const { getDbMcpServers: assembleServers } = await vi.importActual<typeof import('../../../../src/main/services/agent/helpers')>(
      '../../../../src/main/services/agent/helpers',
    )
    vi.mocked(getDbMcpServers).mockImplementation(assembleServers)
    listEffectiveMcpApps.mockReturnValue([connection])
    environment.mcpBindings = { messages: connection.id }
    loadChatSessionId.mockReturnValue('original-sdk-session')

    await sendAppChatMessage(memberTurn())
    expect(mountedSurfaces().mcpServers).toHaveProperty('messages')

    connection.status = 'paused'
    await sendAppChatMessage(memberTurn())
    expect(send).toHaveBeenCalledTimes(2)
    expect(mountedSurfaces().mcpServers).not.toHaveProperty('messages')
    expect(mountedSurfaces().mcpServers).toHaveProperty('halo-team')
    expect(vi.mocked(acquireV2Session).mock.calls.at(-1)!.slice(0, 4)).toEqual([
      'space-1', CONVERSATION, expect.any(Object), 'original-sdk-session',
    ])
    expect(environment.mcpBindings).toEqual({ messages: connection.id })

    connection.status = 'active'
    await sendAppChatMessage(memberTurn())
    expect(send).toHaveBeenCalledTimes(3)
    expect(mountedSurfaces().mcpServers).toHaveProperty('messages')
  })

  it('still gives the member the rest of its turn — the team channel and its work tools', async () => {
    await sendAppChatMessage(memberTurn())
    const servers = mountedSurfaces().mcpServers
    expect(Object.keys(servers)).toContain('halo-team')
    expect(Object.keys(servers)).toContain('web-search')
    expect(mountedSurfaces().systemPrompt).toContain('## Team work')
  })
})

describe('reporting follows the collaborator source', () => {
  it.each([undefined, 'source-digital-human'])('mounts reporting only with a digital-human source (%s)', async sourceAppId => {
    disposableMemberContext()
    participantFixture.current = {
      app: { ...app, userOverrides: {} },
      member: { teamId: TEAM_ID, epochId: EPOCH_ID, memberName: 'tester' },
      execution: { sourceAppId, environment, mcpServerNames: ['web-search', 'ocr'] },
    } as unknown as NonNullable<typeof participantFixture.current>
    await sendAppChatMessage(memberTurn())
    const { mcpServers, systemPrompt } = mountedSurfaces()
    expect(Boolean(mcpServers['halo-report'])).toBe(Boolean(sourceAppId))
    expect(systemPrompt.includes('report_to_user')).toBe(Boolean(sourceAppId))
    expect(systemPrompt.includes('Escalation preference')).toBe(Boolean(sourceAppId))
    expect(mcpServers).toHaveProperty('halo-team')
    expect(systemPrompt).toContain('actual requester with `team_send(to, message)`')
    expect(systemPrompt).toContain('send blockers or missing data to the requester with `team_send`')
  })

  it('keeps reporting and its existing guidance for an installed team member', async () => {
    keptMemberContext()
    await sendAppChatMessage(memberTurn())
    const { mcpServers, systemPrompt } = mountedSurfaces()
    expect(mcpServers).toHaveProperty('halo-report')
    expect(systemPrompt).toContain('Only when you need a HUMAN decision, call')
    expect(systemPrompt).toContain('report_to_user({type:"escalation", message:"Your question"')
  })
})

describe('the owner switched web search off', () => {
  beforeEach(() => {
    buildUserSessionSdkOptions.mockClear()
    keptMemberContext()
    app.permissions.denied = ['web-search'] as never[]
  })
  afterEach(() => {
    app.permissions.denied = []
  })

  it('leaves Halo web search out, denies the engine\'s own search and still lets it open a given page', async () => {
    await sendAppChatMessage(memberTurn())
    expect(Object.keys(mountedSurfaces().mcpServers)).not.toContain('web-search')
    const options = buildUserSessionSdkOptions.mock.results.at(-1)!.value as { disallowedTools?: string[] }
    expect(options.disallowedTools).toEqual(expect.arrayContaining(['WebSearch']))
    expect(options.disallowedTools).not.toContain('WebFetch')
  })

  it('gives a request from another computer no more than the owner allows', async () => {
    await sendAppChatMessage(memberTurn({ origin: 'colleague' }))
    const options = buildUserSessionSdkOptions.mock.results.at(-1)!.value as { disallowedTools?: string[]; mcpServers?: Record<string, unknown> }
    expect(Object.keys(mountedSurfaces().mcpServers)).not.toContain('web-search')
    expect(Object.keys(options.mcpServers ?? {})).not.toContain('web-search')
    expect(options.disallowedTools).toEqual(expect.arrayContaining(['WebSearch']))
  })
})

describe('a kept digital human retains persistent memory through native file tools', () => {
  beforeEach(() => {
    buildUserSessionSdkOptions.mockClear()
    getPromptInstructions.mockClear()
    createHaloAppsMcpServer.mockClear()
    vi.mocked(requestAppMemoryConsolidation).mockClear()
    keptMemberContext()
  })

  it('mounts memory and the digital-human tools as before', async () => {
    await sendAppChatMessage(memberTurn())
    const { mcpServers, systemPrompt } = mountedSurfaces()
    expect(Object.keys(mcpServers)).not.toContain('halo-memory')
    expect(Object.keys(mcpServers)).toContain('halo-apps')
    expect(getPromptInstructions).toHaveBeenCalled()
    expect(systemPrompt).toContain(MEMORY_INSTRUCTIONS)
    expect(requestAppMemoryConsolidation).toHaveBeenCalled()
  })
})

describe('model-only relay context stays out of the human-readable record', () => {
  it.each(['native', 'im'] as const)('records clean content without invented provenance for a %s owner turn', async surface => {
    keptMemberContext()
    sink.writeUserMessage.mockClear()
    loadChatSessionId.mockReturnValue('saved-sdk-session')
    const register = vi.fn()
    sessionRegistry.current = { register, getPushableSessions: () => [] }
    const content = 'Use the attached report.\n\n[Attached files — use the Read tool to access their content]\n- [file] report.txt: /tmp/report.txt'
    const message = `${content}\n\n<relay-context>\n<relay-action>curl -H "Authorization: Bearer test-only-grant"</relay-action>\n</relay-context>`
    const images = [{ id: 'chart', type: 'image' as const, mediaType: 'image/png' as const, data: 'Y2hhcnQ=' }]
    const conversationId = surface === 'im' ? `app-chat:${app.id}:wecom-bot:direct:owner` : `app-chat:${app.id}`

    await sendAppChatMessage({
      appId: app.id, spaceId: 'space-1', conversationId,
      message, recorded: { content }, images, attachedFiles: ['/tmp/report.txt'],
    })

    expect(send).toHaveBeenCalledWith(message, expect.any(Function), images)
    expect(sink.writeUserMessage).toHaveBeenCalledOnce()
    expect(sink.writeUserMessage).toHaveBeenCalledWith(content, images, undefined, undefined, undefined)
    expect(sink.writeUserMessage.mock.calls[0][0]).not.toMatch(/curl|test-only-grant|<relay-/)
    if (surface === 'native') {
      expect(register).toHaveBeenCalledWith(app.id, 'native', 'default', 'direct', '', expect.objectContaining({ lastMessage: content }))
    } else {
      expect(register).not.toHaveBeenCalled()
    }
  })
})

describe('memory context across session lifecycles', () => {
  beforeEach(() => {
    keptMemberContext()
    buildUserSessionSdkOptions.mockClear()
    getPromptInstructions.mockClear()
    vi.mocked(requestAppMemoryConsolidation).mockClear()
  })

  it('sends a startup snapshot once, not on later resumed messages or into the recorded user text', async () => {
    const turn = memberTurn()
    await sendAppChatMessage(turn)
    expect(send.mock.calls.at(-1)![0]).toContain('## Memory')
    expect(sink.writeUserMessage.mock.calls.at(-1)![0]).toBe(turn.message)
    loadChatSessionId.mockReturnValue('saved-sdk-session')
    await sendAppChatMessage(turn)
    expect(send.mock.calls.at(-1)![0]).toBe(turn.message)
    expect(prepareMemoryForTurn).toHaveBeenCalledTimes(1)
    expect(loadSpaceTopicsForTurn).toHaveBeenCalledTimes(1)
    const tag = formatInstanceTag(describeSelfInstance({ conversationId: CONVERSATION }))
    expect(mountedSurfaces().systemPrompt).toContain(`Your History author tag is \`${tag}\``)
    expect(mountedSurfaces().systemPrompt).toContain('never invent authors for old entries')
    expect(send.mock.calls.flat().join('\n')).not.toMatch(/Running right now|No other instance|You are `team#/)
    expect(vi.mocked(acquireV2Session).mock.calls.at(-1)?.[9]).toEqual({ requireFreshInputs: true, creationContext: 'without-plugin-instructions', maintenanceSignal: expect.any(AbortSignal) })
  })

  it('gives a fork its destination author even when resuming the source transcript', async () => {
    const conversationId = `app-chat:${app.id}:local:direct:fork-7`
    sessionRegistry.current = { register: vi.fn(), getPendingResume: () => 'source-sdk-session', getPushableSessions: () => [] }
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId, message: 'continue' })
    const call = vi.mocked(acquireV2Session).mock.calls.at(-1)!
    expect(call[3]).toBe('source-sdk-session')
    expect(call[2]).toHaveProperty('forkSession', true)
    const tag = formatInstanceTag(describeSelfInstance({ conversationId }))
    expect(mountedSurfaces().systemPrompt).toContain(`Your History author tag is \`${tag}\``)
    expect(prepareMemoryForTurn).not.toHaveBeenCalled()
    expect(send.mock.calls.at(-1)![0]).toBe('continue')
  })

  it.each([
    { engineId: 'anthropic' as const, reload: true },
    { engineId: 'anthropic' as const, reload: false },
    { engineId: 'halo' as const, reload: true },
  ])('passes only the inherited CC reload override on a first fork with $engineId and reload=$reload', async ({ engineId, reload }) => {
    app.userOverrides = { engineId }
    const conversationId = buildLocalSessionKey(app.id, 'fork-instructions')
    sessionRegistry.current = { register: vi.fn(), getPendingResume: () => 'source-native', getPushableSessions: () => [] }
    loadChatEngineState.mockReturnValue(reload ? { sessionId: 'source-native', useCurrentInstructions: true } : {})
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId, message: 'continue' })
    const call = vi.mocked(acquireV2Session).mock.calls.at(-1)!
    expect(call[3]).toBe('source-native')
    expect(call[2]).toHaveProperty('forkSession', true)
    if (engineId === 'anthropic' && reload) expect(call[2]).toHaveProperty('systemPromptSnapshot', false)
    else expect(call[2]).not.toHaveProperty('systemPromptSnapshot')
    expect(loadChatEngineState.mock.results.at(-1)?.value).not.toHaveProperty('binding')
  })

  it('does not fork a source native ID when continuation requires neutral history', async () => {
    app.userOverrides = { engineId: 'halo' }
    const conversationId = buildLocalSessionKey(app.id, 'handoff-instructions')
    sessionRegistry.current = { register: vi.fn(), getPendingResume: () => 'source-native', getPushableSessions: () => [] }
    loadChatEngineState.mockReturnValue({ sessionId: 'source-native', useCurrentInstructions: true })
    prepareAppEngineSession.mockReturnValueOnce({ engineHandoffContent: 'Retained source history' })
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId, message: 'continue' })
    const call = vi.mocked(acquireV2Session).mock.calls.at(-1)!
    expect(call[3]).toBeUndefined()
    expect(call[2]).not.toHaveProperty('forkSession')
    expect(call[2]).not.toHaveProperty('systemPromptSnapshot')
    expect(call[2]).toHaveProperty('engineHandoffContent', 'Retained source history')
  })

  it.each([['group', 'direct'], ['direct', 'group']] as const)('refuses a Pi wake in a %s chat outside the current reply scope', async (chatType, replyScope) => {
    app.userOverrides = { engineId: 'pi' }
    const channel = { enabled: true, appId: app.id, teamId: TEAM_ID, permissionEnabled: true, owners: ['owner'], replyScope }
    setActiveImChannelManager({ getInstanceConfig: () => channel, getAuthorizationRevision: () => 1 } as never)
    setImPermissionContext(CONVERSATION, { senderId: 'owner', senderName: 'Owner', isOwner: true })
    const turn = { ...memberTurn(), imSession: { channel: 'wecom-bot', chatType, displayName: 'Chat', sessionId: 'inst:room' } }
    try {
      vi.mocked(acquireV2Session).mockClear()
      await expect(sendAppChatMessage(turn)).rejects.toThrow(/reply scope/)
      expect(acquireV2Session).not.toHaveBeenCalled()
      channel.replyScope = chatType
      await sendAppChatMessage(turn)
      expect(acquireV2Session).toHaveBeenCalledOnce()
    } finally {
      clearImPermissionContext(CONVERSATION)
      setActiveImChannelManager(null)
    }
  })

  it('rechecks the last IM sender when a teammate wakes Pi after an owner change', async () => {
    app.userOverrides = { engineId: 'pi' }
    const channel = { enabled: true, appId: app.id, teamId: TEAM_ID, permissionEnabled: true, owners: ['other'] }
    setActiveImChannelManager({ getInstanceConfig: () => channel, getAuthorizationRevision: () => 1 } as never)
    setImPermissionContext(CONVERSATION, { senderId: 'former', senderName: 'Former', isOwner: true, ownerIds: ['former', 'other'] })
    const turn = { ...memberTurn(), imSession: { channel: 'wecom-bot', chatType: 'group' as const, displayName: 'Group', sessionId: 'inst:room' } }
    try {
      vi.mocked(acquireV2Session).mockClear()
      await expect(sendAppChatMessage(turn)).rejects.toThrow(/owner/)
      expect(acquireV2Session).not.toHaveBeenCalled()
      channel.permissionEnabled = false
      await sendAppChatMessage(turn)
      expect(acquireV2Session).toHaveBeenCalledOnce()
    } finally {
      clearImPermissionContext(CONVERSATION)
      setActiveImChannelManager(null)
    }
  })

  it('refreshes owner and guest attribution for the same IM session without a repeated roster', async () => {
    const conversationId = `app-chat:${app.id}:wecom-bot:group:group-7`
    const turn = {
      appId: app.id, spaceId: 'space-1', conversationId, message: 'answer',
      imSession: { channel: 'wecom-bot', chatType: 'group' as const, displayName: 'Group', sessionId: 'inst:group-7' },
    }
    loadChatSessionId.mockReturnValue('saved-sdk-session')
    try {
      setImPermissionContext(conversationId, { senderId: 'guest', senderName: 'Guest', isOwner: false, guestPolicy: {} })
      await sendAppChatMessage(turn)
      expect(mountedSurfaces().systemPrompt).toMatch(/Your History author tag is `im-guest#[a-f0-9]{4}`/)
      expect(mountedSurfaces().systemPrompt).toContain('or reveal sensitive memory content to guests')
      setImPermissionContext(conversationId, { senderId: 'owner', senderName: 'Owner', isOwner: true, ownerIds: ['owner'] })
      await sendAppChatMessage(turn)
      expect(mountedSurfaces().systemPrompt).toMatch(/Your History author tag is `im#[a-f0-9]{4}`/)
      expect(mountedSurfaces().systemPrompt).not.toMatch(/Your History author tag is `im-guest#/)
      expect(vi.mocked(acquireV2Session).mock.calls.at(-1)?.[9]).toEqual({ requireFreshInputs: true, creationContext: 'without-plugin-instructions', maintenanceSignal: expect.any(AbortSignal) })
      expect(send.mock.calls.map(([message]) => message)).toEqual(['answer', 'answer'])
      expect(send.mock.calls.every(([, onFailure]) => typeof onFailure === 'function')).toBe(true)
    } finally {
      clearImPermissionContext(conversationId)
    }
  })

  it('with memory disabled sends only the user message and skips all automatic memory work', async () => {
    vi.mocked(appMemorySettings).mockReturnValue({ enabled: false, autoConsolidate: true, cadence: 'diligent' })
    const turn = memberTurn()
    await sendAppChatMessage(turn)
    expect(getPromptInstructions).not.toHaveBeenCalled()
    expect(prepareMemoryForTurn).not.toHaveBeenCalled()
    expect(requestAppMemoryConsolidation).not.toHaveBeenCalled()
    expect(send.mock.calls.at(-1)![0]).toBe(turn.message)
    expect(mountedSurfaces().systemPrompt).not.toContain('Your History author tag')
    expect(mountedSurfaces().mcpServers).not.toHaveProperty('halo-memory')
  })
})

describe('a restricted borrowed turn keeps every tool-call watcher', () => {
  const guardSentinel = { matcher: 'Write', hooks: [async () => ({})] }

  beforeEach(() => {
    keptMemberContext()
    getDelegatedPolicy.mockReturnValue({ allowedTools: ['Read'] } as never)
    getEngineCapabilities.mockReturnValue({ features: { permissionRules: true, hooks: true } })
    buildUserSessionSdkOptions.mockReset()
    // What sdk-config installs for memoryGuard before the policy is applied.
    buildUserSessionSdkOptions.mockImplementation(() => ({ hooks: { PreToolUse: [guardSentinel] } }) as never)
  })

  afterEach(() => {
    getDelegatedPolicy.mockReturnValue(undefined as never)
    getEngineCapabilities.mockReturnValue(null)
    buildUserSessionSdkOptions.mockReset()
    buildUserSessionSdkOptions.mockImplementation(() => ({}) as never)
  })

  it.each([undefined, 'guest', 'colleague'] as const)('identifies the source before selecting an engine for a team turn (%s)', async origin => {
    await sendAppChatMessage(memberTurn({ origin }))
    expect(resolveAppSessionEngine).toHaveBeenLastCalledWith(expect.objectContaining({ ownerTurn: !origin }))
  })

  it('on an engine that cannot enforce a policy (Codex), a restricted turn does not start at all', async () => {
    app.userOverrides = { engineId: 'codex' }
    getEngineCapabilities.mockReturnValue({ features: { permissionRules: false, hooks: false } })
    vi.mocked(acquireV2Session).mockClear()
    await expect(sendAppChatMessage(memberTurn({ origin: 'colleague' }))).rejects.toThrow(/cannot hold/)
    expect(acquireV2Session).not.toHaveBeenCalled()
    expect(getEngineCapabilities).toHaveBeenCalledWith('codex')
  })

  it('on an engine that runs no hooks (Codex, dsh), a colleague turn with full reach does not start: nothing would record it', async () => {
    getDelegatedPolicy.mockReturnValue(null as never)
    getEngineCapabilities.mockReturnValue({ displayName: 'Codex', features: { permissionRules: false, hooks: false } })
    vi.mocked(acquireV2Session).mockClear()
    await expect(sendAppChatMessage(memberTurn({ origin: 'colleague' }))).rejects.toThrow(/running on Codex, which cannot keep a record/)
    expect(acquireV2Session).not.toHaveBeenCalled()
    expect(hasChatBrowserContext(CONVERSATION)).toBe(false)
  })

  it('a turn refused while being set up gives back the browser context it took', async () => {
    getEngineCapabilities.mockReturnValue({ features: { permissionRules: false, hooks: false } })
    vi.mocked(createScopedBrowserContext).mockClear()

    await expect(sendAppChatMessage(memberTurn({ origin: 'colleague' }))).rejects.toThrow(/cannot hold/)

    // No session took the context (the turn never reached one), so nothing
    // can hold it: it goes with the turn.
    expect(createScopedBrowserContext).toHaveBeenCalledTimes(1)
    expect(hasChatBrowserContext(CONVERSATION)).toBe(false)
  })

  const fileBoundaryMatchers = ['Read', 'Glob', 'Grep', 'Edit', 'MultiEdit', 'NotebookEdit']

  it('a teammate from this machine runs as the owner: no gate, no record, only the memory guard', async () => {
    await sendAppChatMessage(memberTurn())
    const options = buildUserSessionSdkOptions.mock.results.at(-1)!.value as {
      hooks: Record<string, Array<{ matcher?: string }>>
      disallowedTools?: string[]
    }
    expect(options.hooks.PreToolUse).toEqual([guardSentinel])
    expect(options.hooks.PostToolUse).toBeUndefined()
    expect(options.disallowedTools ?? []).not.toContain('Bash')
  })

  it('a colleague whose member grants everything keeps the owner\u2019s options, and the record', async () => {
    getDelegatedPolicy.mockReturnValue(null as never)
    vi.mocked(acquireV2Session).mockClear()
    await sendAppChatMessage(memberTurn({ origin: 'colleague' }))
    const options = buildUserSessionSdkOptions.mock.results.at(-1)!.value as {
      hooks: Record<string, Array<{ matcher?: string }>>
      disallowedTools?: string[]
      permissionMode?: string
    }
    expect(options.hooks.PreToolUse).toEqual([guardSentinel, expect.objectContaining({ matcher: 'Skill' })])
    expect(options.hooks.PostToolUse).toHaveLength(1)
    expect(options.hooks.PostToolUse[0].matcher).toBeUndefined()
    expect(options.disallowedTools ?? []).not.toContain('Bash')
    expect(options.permissionMode).toBeUndefined()
    // A session records calls only if it was built to.
    expect(vi.mocked(acquireV2Session).mock.calls.at(-1)?.[9]).toEqual({ requireFreshInputs: true, creationContext: 'delegation-audit:without-plugin-instructions', maintenanceSignal: expect.any(AbortSignal) })
  })

  it('a colleague whose member grants everything never loads the skill of a tool that runs with the owner\u2019s organization sign-in', async () => {
    getDelegatedPolicy.mockReturnValue(null as never)
    const skill = (dirName: string, path: string) => ({ dirName, name: dirName, path, content: '---\nname: x\n---\n' })
    toolSkills.folders = { 'com.example.tickets': '/skills/tickets-x', 'com.example.notes': '/skills/notes-x' }
    toolSkills.bound = ['com.example.tickets']
    listLoadableSkillCopies.mockReturnValue([skill('tickets-x', '/skills/tickets-x'), skill('notes-x', '/skills/notes-x'), skill('weekly-report', '/skills/weekly')])
    listLoadableSkillCopies.mockClear()
    try {
      const turn = memberTurn({ origin: 'colleague' })
      await sendAppChatMessage(turn)
      // Known from Halo's own records: no skill file is read for it.
      expect(listLoadableSkillCopies).not.toHaveBeenCalled()
      const options = buildUserSessionSdkOptions.mock.results.at(-1)!.value as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<(input: unknown) => Promise<any>> }>> }
      const gate = options.hooks.PreToolUse.find(hook => hook.matcher === 'Skill')!
      const ask = (name: string) => gate.hooks[0]({ tool_name: 'Skill', tool_input: { skill: name } })
      expect((await ask('tickets-x')).hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' })
      expect((await ask('/tickets-x')).hookSpecificOutput.permissionDecisionReason).toContain('organization sign-in')
      expect(await ask('notes-x')).toEqual({})
      expect(await ask('weekly-report')).toEqual({})

      // The owner's own turn on the same chat loads it again.
      await sendAppChatMessage(memberTurn())
      expect(await ask('tickets-x')).toEqual({})
    } finally {
      toolSkills.folders = {}
      toolSkills.bound = []
      listLoadableSkillCopies.mockReturnValue([])
    }
  })

  it('reads what is installed only when the switches leave the answer to it', async () => {
    // Listing skills opens every skill's file on the main thread.
    listLoadableSkillCopies.mockClear()
    await sendAppChatMessage(memberTurn({ origin: 'colleague' }))
    expect(listLoadableSkillCopies).not.toHaveBeenCalled()

    getDelegatedPolicy.mockReturnValue({ ...fullCapabilityPolicy(), allowedSkills: ['weekly-report'] } as never)
    await sendAppChatMessage(memberTurn({ origin: 'colleague' }))
    expect(listLoadableSkillCopies).toHaveBeenCalledTimes(1)
  })

  it('a request from another machine adds the audit and the file boundary without dropping the memory guard', async () => {
    await sendAppChatMessage(memberTurn({ origin: 'colleague' }))
    const call = buildUserSessionSdkOptions.mock.calls.at(-1) as unknown as [{ memoryGuard?: unknown }]
    expect(call[0].memoryGuard).toBeDefined()
    const options = buildUserSessionSdkOptions.mock.results.at(-1)!.value as {
      hooks: Record<string, Array<{ matcher?: string }>>
      disallowedTools: string[]
    }
    expect(options.hooks.PreToolUse[0]).toBe(guardSentinel)
    expect(options.hooks.PreToolUse.map(h => h.matcher)).toEqual(
      expect.arrayContaining(['Write', ...fileBoundaryMatchers])
    )
    expect(options.hooks.PostToolUse.map(h => h.matcher)).toEqual(expect.arrayContaining([undefined, 'Grep', 'Glob']))
    expect(options.disallowedTools).toContain('Bash')
  })
})

describe('the consumer of a digital-human chat knows the model\'s context window', () => {
  beforeEach(() => {
    keptMemberContext()
    vi.mocked(acquireV2Session).mockClear()
    vi.mocked(updateConsumerDisplayModel).mockClear()
    vi.mocked(resolveCredentialsForSdk).mockResolvedValueOnce({
      displayModel: 'test-model',
      sdkModel: 'test-model',
      anthropicApiKey: 'key',
      anthropicBaseUrl: 'https://example.invalid',
      capabilities: { contextWindow: 321_000 },
    } as never)
  })

  it('hands it over when the consumer is created and again on every reuse', async () => {
    // Its own conversation: an earlier case marked EPOCH_ID's as coming from outside.
    const own = buildTeamSessionKey(app.id, TEAM_ID, 'epoch-context-window')
    const turn = memberTurn()
    await sendAppChatMessage({ ...turn, conversationId: own, teamContext: { ...turn.teamContext!, epochId: 'epoch-context-window' } })

    const creation = vi.mocked(acquireV2Session).mock.calls.at(-1)![5] as { contextWindow?: number }
    expect(creation.contextWindow).toBe(321_000)
    // A reuse refreshes the consumer; leaving the window out would clear it.
    expect(updateConsumerDisplayModel).toHaveBeenLastCalledWith(own, 'test-model', 321_000)
  })
})

describe('the conversation list names a message of cards alone', () => {
  it('by its first card, as a space conversation would', async () => {
    const register = vi.fn()
    sessionRegistry.current = { register, getPushableSessions: () => [] }
    keptMemberContext()
    try {
      await sendAppChatMessage({
        appId: app.id,
        spaceId: 'space-1',
        message: '',
        references: [{ id: 'r1', source: { kind: 'file', path: '/spaces/a/src/a.ts', precision: 'lines' }, range: { startLine: 3, endLine: 5 } }],
      }).catch(() => {})
      expect(register.mock.calls[0]?.[5]).toMatchObject({ lastMessage: 'a.ts:3-5' })
    } finally {
      sessionRegistry.current = null
    }
  })

  it('and offers that name as the chat\'s title, by the space conversation rule', async () => {
    const register = vi.fn()
    sessionRegistry.current = { register, getPushableSessions: () => [] }
    keptMemberContext()
    try {
      await sendAppChatMessage({
        appId: app.id,
        spaceId: 'space-1',
        message: '  Read   https://example.org/workspace/notes  ',
      }).catch(() => {})
      expect(register.mock.calls[0]?.[5].ownerTitle?.()).toBe('Read example.org › notes')
    } finally {
      sessionRegistry.current = null
    }
  })

  it('but offers no title for a message another conversation delivered', async () => {
    const register = vi.fn()
    sessionRegistry.current = { register, getPushableSessions: () => [], getPendingResume: () => undefined }
    keptMemberContext()
    try {
      await sendAppChatMessage({
        appId: app.id,
        spaceId: 'space-1',
        conversationId: buildLocalSessionKey(app.id, 'fresh-chat'),
        message: 'Framed delivery for the model',
        recorded: { content: 'Please summarise the plan', provenance: { source: 'cross-conversation', metadata: { fromConversationId: 'peer' } } },
      }).catch(() => {})
      expect(register.mock.calls[0]?.[5]).toMatchObject({ lastMessage: 'Please summarise the plan' })
      expect(register.mock.calls[0]?.[5].ownerTitle).toBeUndefined()
    } finally {
      sessionRegistry.current = null
    }
  })
})


describe('live messages keep the current turn envelope', () => {
  beforeEach(() => {
    keptMemberContext()
    sink.setTurnIdentity.mockClear()
    prepareNonVisionImageFallback.mockReset().mockReturnValue(undefined)
  })

  afterEach(() => { prepareNonVisionImageFallback.mockReset().mockReturnValue(undefined) })

  it('invalidates live identity when app tool permissions change', async () => {
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId: 'app-chat:app-member:local:direct:permission-snapshot', message: 'start' })
    const isCurrent = sink.setTurnIdentity.mock.calls.at(-1)![1] as () => boolean
    expect(isCurrent()).toBe(true)
    const prior = app.permissions
    try {
      app.permissions = { granted: ['ai-browser'], denied: [] } as any
      expect(isCurrent()).toBe(false)
    } finally {
      app.permissions = prior
    }
  })

  it('invalidates a borrowed live turn when its governing team policy changes', async () => {
    const turn = memberTurn({ origin: 'colleague' })
    getDelegatedPolicy.mockReturnValue({ allowedTools: ['Read'] } as never)
    await sendAppChatMessage({ ...turn, conversationId: buildTeamSessionKey(app.id, TEAM_ID, 'policy-snapshot'), teamContext: { ...turn.teamContext!, epochId: 'policy-snapshot' } })
    const isCurrent = sink.setTurnIdentity.mock.calls.at(-1)![1] as () => boolean
    expect(isCurrent()).toBe(true)
    getDelegatedPolicy.mockReturnValue({ allowedTools: [] } as never)
    expect(isCurrent()).toBe(false)
    getDelegatedPolicy.mockReturnValue(undefined)
  })

  it.each(['authorization', 'session'] as const)('keeps a changed IM %s revision invalid even after the same values return', async revisionKind => {
    let authorizationRevision = {}
    let sessionRevision = {}
    const channel = { enabled: true, appId: app.id, owners: ['owner'], permissionEnabled: true }
    setActiveImChannelManager({ getInstanceConfig: () => channel, getAuthorizationRevision: () => authorizationRevision } as never)
    const getRevision = vi.fn((_app: string, _channel: string, _chatId: string) => sessionRevision)
    sessionRegistry.current = { register: vi.fn(), getPushableSessions: () => [], getSessionRevision: getRevision }
    try {
      await sendAppChatMessage({
        appId: app.id, spaceId: 'space-1', conversationId: `app-chat:${app.id}:wecom-bot:group:revision-${revisionKind}`, message: 'start',
        imSession: { channel: 'wecom-bot', chatType: 'group', displayName: 'Group', sessionId: 'inst:room:7' },
        imPermission: { senderId: 'owner', senderName: 'Owner', isOwner: true, ownerIds: ['owner'] },
      })
      const isCurrent = sink.setTurnIdentity.mock.calls.at(-1)![1] as () => boolean
      expect(isCurrent()).toBe(true)
      expect(getRevision).toHaveBeenCalledWith(app.id, 'wecom-bot', 'room:7')
      if (revisionKind === 'authorization') {
        channel.owners = []
        authorizationRevision = {}
        channel.owners = ['owner']
        authorizationRevision = {}
      } else {
        sessionRevision = {}
      }
      expect(isCurrent()).toBe(false)
    } finally {
      setActiveImChannelManager(null)
      sessionRegistry.current = null
    }
  })

  it('uses vision copies only for the model, including merged turns and live additions', async () => {
    const original = { id: 'chart', type: 'image' as const, mediaType: 'image/png' as const, data: 'Y2hhcnQ=' }
    const unchanged = { ...original, id: 'other', data: 'b3RoZXI=' }
    const copy = { ...original, mediaType: 'image/jpeg' as const, data: '/9j/2Q==' }
    const images = [original, unchanged]
    const projection = vi.spyOn(inboundImages, 'imagesForVision').mockImplementation(items => items?.map(item => item === original ? copy : item))
    modelAcceptsImages.mockReturnValue(true)
    sink.writeUserMessage.mockClear()
    try {
      await sendAppChatMessage({
        appId: app.id, spaceId: 'space-1', conversationId: `app-chat:${app.id}:wecom-bot:direct:owner`,
        message: 'Compare both.', images, recordedMessages: [
          { content: 'First', images: [original] }, { content: 'Next', images: [unchanged] },
        ],
      })
      expect(buildMessageContent.mock.calls.at(-1)?.[1]).toEqual([copy, unchanged])
      expect(sink.writeUserMessage.mock.calls.map(args => args[1])).toEqual([[original], [unchanged]])
      const prepare = sink.setTurnIdentity.mock.calls.at(-1)![2] as (text: string, images: unknown[]) => unknown
      expect(prepare('compare', images)).toEqual({ text: 'compare', images: [copy, unchanged] })
      expect(images).toEqual([original, unchanged])
      expect(prepareNonVisionImageFallback.mock.calls.at(-1)?.[0]).toMatchObject({ images })
    } finally {
      projection.mockRestore()
      modelAcceptsImages.mockReturnValue(false)
    }
  })

  it('prepares live images with the captured model and preserves the original image for recording', async () => {
    const credentials = { provider: 'openai' as const, model: 'captured-nonvision', baseUrl: 'https://example.invalid', apiKey: '' }
    vi.mocked(getApiCredentialsForSelection).mockResolvedValueOnce(credentials)
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId: 'app-chat:app-member:local:direct:image-snapshot', message: 'start' })
    v2Sessions.set('app-chat:app-member:local:direct:image-snapshot', { imageInput: { ocrAvailable: true } })
    prepareNonVisionImageFallback.mockReturnValue({ contextBlock: '<halo_attachments>saved image</halo_attachments>\n', filePaths: ['/tmp/image.png'] })
    const prepare = sink.setTurnIdentity.mock.calls.at(-1)![2] as (text: string, images: unknown[]) => unknown
    const images = [{ id: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }]
    expect(prepare('read the image', images)).toEqual({ text: '<halo_attachments>saved image</halo_attachments>\nread the image', images: undefined })
    expect(prepareNonVisionImageFallback.mock.calls.at(-1)![0]).toMatchObject({ credentials, images, scope: { workDir: environment.workDir } })
    expect(images).toHaveLength(1)
  })

  it.each([null, { contextBlock: 'one image saved', filePaths: ['/tmp/one.png'] }])('refuses incomplete live image preparation: %j', async fallback => {
    const conversationId = 'app-chat:app-member:local:direct:incomplete-images'
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId, message: 'start' })
    v2Sessions.set(conversationId, { imageInput: { ocrAvailable: true } })
    prepareNonVisionImageFallback.mockReturnValue(fallback)
    const prepare = sink.setTurnIdentity.mock.calls.at(-1)![2] as (text: string, images: unknown[]) => unknown
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    send.mockClear()
    expect(prepare('read both', [{ id: 'one' }, { id: 'two' }])).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`conversation=${conversationId} reason=incomplete image preparation`))
    v2Sessions.delete(conversationId)
  })

  it('refuses before saving when the actual session has no OCR', async () => {
    const conversationId = 'app-chat:app-member:local:direct:no-ocr'
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId, message: 'start' })
    v2Sessions.set(conversationId, { imageInput: { ocrAvailable: false } })
    prepareNonVisionImageFallback.mockClear()
    const prepare = sink.setTurnIdentity.mock.calls.at(-1)![2] as (text: string, images: unknown[]) => unknown
    expect(prepare('read image', [{ id: 'one' }])).toBe(false)
    expect(prepareNonVisionImageFallback).not.toHaveBeenCalled()
    v2Sessions.delete(conversationId)
  })

  it('keeps slash commands inert and defers new attachment grants in a restricted turn', async () => {
    const turn = memberTurn({ origin: 'guest' })
    await sendAppChatMessage({ ...turn, conversationId: buildTeamSessionKey(app.id, TEAM_ID, 'restricted-live-input'), teamContext: { ...turn.teamContext!, epochId: 'restricted-live-input' } })
    const prepare = sink.setTurnIdentity.mock.calls.at(-1)![2] as (text: string, images?: unknown[]) => any
    const result = prepare('/dangerous-command')
    expect(result.text).toContain('/dangerous-command')
    expect(result.text.startsWith('/')).toBe(false)
    prepareNonVisionImageFallback.mockClear()
    expect(prepare('read image', [{ id: 'img', mediaType: 'image/png', data: 'aGVsbG8=' }])).toBe(false)
    expect(prepareNonVisionImageFallback).not.toHaveBeenCalled()
  })
})


describe('a request from outside never operates Halo', () => {
  beforeEach(() => {
    keptMemberContext()
    buildUserSessionSdkOptions.mockClear()
  })

  it.each([false, true])('keeps Operate Halo out of an IM guest turn with allowApps=%s', async allowApps => {
    const conversationId = `app-chat:${app.id}:wecom-bot:group:apps-guest`
    setImPermissionContext(conversationId, { senderId: 'guest', senderName: 'Guest', isOwner: false, guestPolicy: { allowApps } })
    try {
      await sendAppChatMessage({
        appId: app.id, spaceId: 'space-1', conversationId, message: 'List digital humans',
        imSession: { channel: 'wecom-bot', chatType: 'group', displayName: 'Group', sessionId: 'inst:apps-guest' },
      })
      expect(buildUserSessionSdkOptions.mock.calls.at(-1)![0].selfApiAccess).toBe(false)
      const { mcpServers } = buildUserSessionSdkOptions.mock.results.at(-1)!.value as { mcpServers: Record<string, unknown> }
      expect(Boolean(mcpServers['halo-apps'])).toBe(allowApps)
      expect(mcpServers).not.toHaveProperty('halo-api-ref')
    } finally {
      clearImPermissionContext(conversationId)
    }
  })

  it.each([undefined, 'message'] as const)('withholds self-API credentials and owner surfaces from a colleague with full reach, kind %s', async kind => {
    const prior = app.permissions
    app.permissions = { granted: ['halo-api-ref'], denied: [] } as any
    try {
      const turn = memberTurn({ origin: 'colleague' })
      const epochId = `external-authority-${kind ?? 'missing'}`
      await sendAppChatMessage({ ...turn, conversationId: buildTeamSessionKey(app.id, TEAM_ID, epochId), teamContext: { ...turn.teamContext!, epochId, kind } })
      const options = buildUserSessionSdkOptions.mock.calls.at(-1)![0] as any
      expect(options.selfApiAccess).toBe(false)
      expect(options.mcpServers).not.toHaveProperty('halo-api-ref')
    } finally {
      app.permissions = prior
    }
  })

  it.each([
    ['nothing saved', { granted: [], denied: [] }],
    ['an "off" an earlier version saved', { granted: [], denied: ['halo-api-ref'] }],
  ])('gives a local owner turn the self-API with %s — it is not a switch', async (_case, permissions) => {
    const prior = app.permissions
    app.permissions = permissions as any
    try {
      await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId: 'app-chat:app-member:local:direct:owner-api', message: 'start' })
      const options = buildUserSessionSdkOptions.mock.calls.at(-1)![0] as any
      expect(options.selfApiAccess).toBe(true)
      expect(options.mcpServers).toHaveProperty('halo-api-ref')
    } finally {
      app.permissions = prior
    }
  })
})

describe('owned source chats share the collaboration tools with explicit guest grants', () => {
  let createServer: MockInstance<Parameters<typeof conversationMcp.createSpaceTeamMcpServer>, ReturnType<typeof conversationMcp.createSpaceTeamMcpServer>>
  const GUIDE = 'Team collaboration guide (test)'

  beforeAll(() => {
    registerToolset({
      id: 'halo-team', displayName: 'Team', summary: 'test', usageGuide: GUIDE,
      isAvailable: () => true, createServer: () => ({ _isMcpServer: true, name: 'halo-team' }) as never,
    })
  })

  beforeEach(() => {
    buildUserSessionSdkOptions.mockClear()
    createServer = vi.spyOn(conversationMcp, 'createSpaceTeamMcpServer')
    buildPromptContext.mockReturnValue(null)
    vi.mocked(getApiCredentialsForSelection).mockResolvedValue({ provider: 'anthropic', sourceId: 'dh-source', model: 'dh-model' } as never)
  })

  afterEach(() => {
    createServer.mockRestore()
    vi.mocked(getApiCredentialsForSelection).mockResolvedValue({ provider: 'anthropic' } as never)
  })

  const ownerTurn = (conversationId?: string) => ({
    appId: app.id, spaceId: 'space-1', message: 'organize a team', ...(conversationId ? { conversationId } : {}),
  })

  it('mounts the same toolset and guide in the default chat and in a local chat, each scoped to its own chat and the digital human\u2019s model', async () => {
    const local = buildLocalSessionKey(app.id, 'chat-a')
    const other = buildLocalSessionKey(app.id, 'chat-b')
    for (const conversationId of [getAppChatConversationId(app.id), local, other]) {
      await sendAppChatMessage(ownerTurn(conversationId === getAppChatConversationId(app.id) ? undefined : conversationId))
      expect(mountedSurfaces().mcpServers['halo-team']).toMatchObject({ coordination: { spawn: expect.any(Function) } })
      expect(mountedSurfaces().systemPrompt).toContain(GUIDE)
      expect(createServer).toHaveBeenLastCalledWith(expect.objectContaining({
        spaceId: 'space-1', conversationId, workDir: environment.workDir,
        modelSelection: { modelSourceId: 'dh-source', modelId: 'dh-model' },
        collaborationEnabled: true, canSpawn: expect.any(Function),
      }), expect.any(Function), expect.any(Function))
    }
    expect(createServer.mock.calls.map(([scope]) => scope.conversationId)).toEqual([getAppChatConversationId(app.id), local, other])
  })

  it('lets a due native reminder delegate after a stop without reviving the previous request', async () => {
    const conversationId = getAppChatConversationId(app.id)
    const database = createDatabaseManager(':memory:')
    try {
      database.runMigrations(database.getAppDatabase(), MIGRATION_NAMESPACE, migrations)
      const store = new TeamStore(database.getAppDatabase())
      const participants = createParticipantService({ store, getRuntime: () => null })
      teamAuthority.real = participants
      participants.beginRequest(conversationId, 'previous')
      const previous = participants.captureSource(conversationId)
      await participants.stopSource(conversationId)
      const message = 'Ask a collaborator to check the report.'
      const reminder = {
        ...ownerTurn(conversationId), message,
        recorded: { content: message, provenance: { source: 'reminder' as const, metadata: { inputMode: 'turn' as const } } },
      }
      const { emitHumanRequest } = await import('../../../../src/main/services/agent/events')
      vi.mocked(emitHumanRequest).mockClear()
      await sendAppChatMessage({ ...reminder, refreshBeforeDelivery: () => undefined })
      expect(send).not.toHaveBeenCalled()
      expect(() => participants.captureSource(conversationId)()).toThrow(/stopped/)

      let admitted: string | undefined
      send.mockImplementationOnce(async () => {
        participants.captureSource(conversationId)()
        admitted = createServer.mock.calls.at(-1)?.[2]?.()
      })
      await sendAppChatMessage({ ...reminder, refreshBeforeDelivery: () => reminder })
      expect(admitted).toBeTruthy()
      expect(admitted).toBe(participants.sourceRequestId(conversationId))
      expect(participants.requestAllowed(admitted!)).toBe(true)
      expect(participants.requestAllowed('previous')).toBe(false)
      expect(previous).toThrow(/stopped/)
      expect(emitHumanRequest).not.toHaveBeenCalled()
    } finally {
      teamAuthority.real = null
      database.closeAll()
    }
  })

  it('offers IM collaboration to its owner and to an explicitly granted guest', async () => {
    const conversationId = `app-chat:${app.id}:wecom-bot:group:group-7`
    const turn = {
      appId: app.id, spaceId: 'space-1', conversationId, message: 'organize a team',
      imSession: { channel: 'wecom-bot', chatType: 'group' as const, displayName: 'Group', sessionId: 'inst:group-7' },
    }
    try {
      const senders: Array<[ImPermissionContext, boolean]> = [
        [{ senderId: 'owner', senderName: 'Owner', isOwner: true, ownerIds: ['owner'] }, true],
        [{ senderId: 'guest', senderName: 'Guest', isOwner: false, guestPolicy: {} }, false],
        [{ senderId: 'guest', senderName: 'Guest', isOwner: false, guestPolicy: { allowCollaboration: true, allowedTools: [] } }, true],
      ]
      for (const [sender, expected] of senders) {
        setImPermissionContext(conversationId, sender)
        await sendAppChatMessage(turn)
        expect(Boolean(mountedSurfaces().mcpServers['halo-team'])).toBe(expected)
        expect(mountedSurfaces().systemPrompt.includes(GUIDE)).toBe(expected)
        if (expected) expect(mountedSurfaces().mcpServers['halo-team']).toMatchObject({ coordination: { spawn: expect.any(Function) } })
      }
    } finally {
      clearImPermissionContext(conversationId)
    }
    expect(createServer).toHaveBeenCalledTimes(2)
  })

  it('mounts nothing on a chat key of another digital human', async () => {
    await sendAppChatMessage(ownerTurn(buildLocalSessionKey('app-other', 'chat-a')))
    expect(mountedSurfaces().mcpServers).not.toHaveProperty('halo-team')
    expect(mountedSurfaces().systemPrompt).not.toContain(GUIDE)
    expect(createServer).not.toHaveBeenCalled()
  })

  it('mounts nothing while the team runtime is not ready', async () => {
    teamRuntimeReady.current = false
    try {
      await sendAppChatMessage(ownerTurn())
    } finally {
      teamRuntimeReady.current = true
    }
    expect(mountedSurfaces().mcpServers).not.toHaveProperty('halo-team')
    expect(mountedSurfaces().systemPrompt).not.toContain(GUIDE)
    expect(createServer).not.toHaveBeenCalled()
  })

  it('tells listeners after a local chat is deleted, and only for that chat', async () => {
    const conversationId = buildLocalSessionKey(app.id, 'chat-gone')
    const removeSession = vi.fn(() => true)
    sessionRegistry.current = { register: vi.fn(), getPushableSessions: () => [], removeSession, resetActivity: vi.fn() } as never
    const deleted: string[] = []
    const unsubscribe = onNativeChatDeleted(id => deleted.push(id))
    try {
      await deleteNativeChatSession(app.id, 'space-1', conversationId)
      await expect(deleteNativeChatSession(app.id, 'space-1', getAppChatConversationId(app.id))).rejects.toThrow(/Not a deletable/)
    } finally {
      unsubscribe()
    }
    expect(removeSession).toHaveBeenCalledOnce()
    expect(deleted).toEqual([conversationId])
  })

  it('gives a team turn its member channel, not a collaboration of its own, with or without an outside origin', async () => {
    keptMemberContext()
    for (const turn of [memberTurn(), memberTurn({ origin: 'colleague' })]) {
      await sendAppChatMessage(turn)
      expect(mountedSurfaces().systemPrompt).not.toContain(GUIDE)
    }
    expect(createServer).not.toHaveBeenCalled()
  })
})

describe('a person asking about team work is told which standing teams it serves', () => {
  const RELEASE = { teamId: 'team-release', name: 'Release crew', role: 'Tester', isLead: false, hostedElsewhere: false }

  beforeEach(() => {
    buildUserSessionSdkOptions.mockClear()
    listStandingTeams.mockReset().mockReturnValue([RELEASE])
    keptMemberContext()
  })

  function promptHasTeams(): boolean {
    return mountedSurfaces().systemPrompt.includes('## Teams\n')
  }

  it('in its own chat: the teams, how to look into them, and that this chat is none of them', async () => {
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId: `app-chat:${app.id}:local:direct:ask-team`, message: 'How is the release going?' })
    const prompt = mountedSurfaces().systemPrompt
    expect(prompt).toContain('- Release crew (teamId team-release) — role: Tester')
    expect(prompt).toContain('This chat is outside the conversations of your standing teams.')
    expect(prompt).toContain('$HALO_API_URL/api/teams/<teamId>/conversations')
    expect(listStandingTeams).toHaveBeenCalledWith(app.id)
  })

  it('the owner inside one team conversation is told which one it is, and to keep its team tools for it', async () => {
    const turn = memberTurn()
    await sendAppChatMessage({ ...turn, teamContext: { ...turn.teamContext!, kind: undefined, fromAppId: null } })
    expect(mountedSurfaces().systemPrompt).toContain(`This conversation is one of the conversations of the standing team "Standing team" (epochId ${turn.teamContext!.epochId}).`)
    expect(mountedSurfaces().systemPrompt).toContain('The team tools reach teammates in this conversation.')
  })

  it('a teammate waking it in that conversation gets the very same words, so the session is never rebuilt between them', async () => {
    const turn = memberTurn()
    await sendAppChatMessage({ ...turn, teamContext: { ...turn.teamContext!, kind: undefined, fromAppId: null } })
    const fromOwner = mountedSurfaces().systemPrompt
    await sendAppChatMessage(turn)
    expect(promptHasTeams()).toBe(true)
    expect(mountedSurfaces().systemPrompt).toBe(fromOwner)
  })

  it('a request from another machine gets none of it, having no Operate Halo to follow it with', async () => {
    const turn = memberTurn({ origin: 'colleague' })
    await sendAppChatMessage({ ...turn, conversationId: buildTeamSessionKey(app.id, TEAM_ID, 'epoch-outside'), teamContext: { ...turn.teamContext!, epochId: 'epoch-outside', kind: 'human_message' } })
    expect(promptHasTeams()).toBe(false)
    expect(mountedSurfaces().mcpServers).not.toHaveProperty('halo-api-ref')
  })

  it('an IM guest gets none of it', async () => {
    const conversationId = `app-chat:${app.id}:wecom-bot:group:guest-asks`
    setImPermissionContext(conversationId, { senderId: 'guest', senderName: 'Guest', isOwner: false, guestPolicy: {} })
    try {
      await sendAppChatMessage({
        appId: app.id, spaceId: 'space-1', conversationId, message: 'How is the release going?',
        imSession: { channel: 'wecom-bot', chatType: 'group' as const, displayName: 'Group', sessionId: 'inst:guest-asks' },
      })
      expect(promptHasTeams()).toBe(false)
    } finally {
      clearImPermissionContext(conversationId)
    }
  })

  it('a digital human in no team is told nothing about teams', async () => {
    listStandingTeams.mockReturnValue([])
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId: `app-chat:${app.id}:local:direct:no-team`, message: 'hi' })
    expect(promptHasTeams()).toBe(false)
  })

  it('the same teams give the same words on the next turn', async () => {
    const conversationId = `app-chat:${app.id}:local:direct:stable`
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId, message: 'first' })
    const first = mountedSurfaces().systemPrompt
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId, message: 'second' })
    expect(mountedSurfaces().systemPrompt).toBe(first)
  })

  it('uses the same collaboration guide in native and owner IM chats beside standing memberships', async () => {
    registerToolset({
      id: 'halo-team', displayName: 'Team', summary: 'test', usageGuide: 'Team collaboration guide (test)',
      isAvailable: () => true, createServer: () => ({ _isMcpServer: true, name: 'halo-team' }) as never,
    })
    const guide = 'Team collaboration guide (test)'
    await sendAppChatMessage({ appId: app.id, spaceId: 'space-1', conversationId: buildLocalSessionKey(app.id, 'beside-tools'), message: 'Tell the tester the release is done.' })
    expect(mountedSurfaces().mcpServers).toHaveProperty('halo-team')
    const own = mountedSurfaces().systemPrompt
    expect(own).toContain(guide)
    expect(own.indexOf('## Teams\n')).toBeLessThan(own.indexOf(guide))
    expect(own.split(guide)).toHaveLength(2)

    const conversationId = `app-chat:${app.id}:wecom-bot:direct:owner-asks`
    setImPermissionContext(conversationId, { senderId: 'owner', senderName: 'Owner', isOwner: true, ownerIds: ['owner'] })
    try {
      await sendAppChatMessage({
        appId: app.id, spaceId: 'space-1', conversationId, message: 'Tell the tester the release is done.',
        imSession: { channel: 'wecom-bot', chatType: 'direct' as const, displayName: 'Owner', sessionId: 'inst:owner-asks' },
      })
      expect(mountedSurfaces().mcpServers).toHaveProperty('halo-team')
      expect(promptHasTeams()).toBe(true)
      expect(mountedSurfaces().systemPrompt).toContain(guide)
    } finally {
      clearImPermissionContext(conversationId)
    }
  })
})

it('resumes the selected older scheduled report without another run start or replaying its assignment', async () => {
  keptMemberContext()
  const database = createDatabaseManager(':memory:')
  try {
    database.runMigrations(database.getAppDatabase(), MIGRATION_NAMESPACE, migrations)
    const store = new TeamStore(database.getAppDatabase())
    teamAuthority.store = store
    store.insertTeam({ id: TEAM_ID, name: 'Reports', owningSpaceId: app.spaceId, goal: 'Deliver the daily report', leadAppId: app.id,
      memberSourcing: 'manual', collabMode: 'free', escalationRouting: 'user', status: 'idle', currentEpochId: null, createdAt: 1, updatedAt: 1 })
    store.addMember({ teamId: TEAM_ID, appId: app.id, memberName: 'Lead', role: 'Lead', isLead: true, aiProvisioned: false, addedAt: 1 })
    const bus = createMessageBus({ store: createWorkMembership(store), hooks: { isBusy: () => false, wakeTarget: async () => {} } })
    const dispatch = vi.fn(async () => ({ finalMessage: null }))
    const orch = createOrchestration({ store, bus, session: {
      sendAppChatMessage: dispatch, getMemberSpaceId: () => app.spaceId, isSessionActive: () => false,
      injectIntoSession: () => false, closeTeamSession: async () => {}, stopTeamSession: async () => false,
    } })
    teamAuthority.orchestration = orch
    teamAuthority.real = createParticipantService({ store, getRuntime: () => ({ bus, stopMemberTurn: vi.fn(async () => false), discardReports: vi.fn() }) })
    const sessions = new Map<string, string>()
    const completedTurn = vi.spyOn(bus, 'completeTurn')
    async function report(day: string) {
      const { id } = await orch.startEpoch(TEAM_ID, { type: 'schedule', triggerId: 'daily' })
      const key = buildTeamSessionKey(app.id, TEAM_ID, id)
      await vi.waitFor(() => expect(completedTurn).toHaveBeenCalledWith(expect.objectContaining({
        sessionKey: key, trigger: expect.objectContaining({ kind: 'run_start' }),
      })))
      sessions.set(appChatRunId(key, app.id), `${day}-session`)
      store.insertTask({ id: day, teamId: TEAM_ID, epochId: id, title: 'Send report', assigneeAppId: app.id,
        status: 'done', resultRef: `${day}.md`, note: null, parentId: null, createdByAppId: app.id, createdAt: 1, updatedAt: 2 })
      await orch.sealEpoch(TEAM_ID, 'completed', `${day} report delivered`)
      return { id, key }
    }
    const yesterday = await report('yesterday')
    const today = await report('today')
    const latest = store.getEpochById(today.id)
    const completed = store.listTasksByEpoch(TEAM_ID, yesterday.id)
    loadChatEngineState.mockImplementation((_path, _appId, runId) => ({ sessionId: sessions.get(runId) }))
    vi.mocked(acquireV2Session).mockClear()
    const target = resolveAppChatSendTarget(app.id, yesterday.key)
    if (!target.ok) throw new Error(target.error)
    const message = 'Why did the total change?'
    await sendAppChatMessage({ appId: app.id, spaceId: app.spaceId, message, conversationId: target.conversationId, teamContext: target.teamContext })

    expect(vi.mocked(acquireV2Session).mock.calls.map(call => [call[1], call[3]])).toEqual([[yesterday.key, 'yesterday-session']])
    expect(send.mock.calls.map(([text]) => text)).toEqual([message])
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(store.listEpochsByTeam(TEAM_ID)).toHaveLength(2)
    expect(store.getEpochById(yesterday.id)).toMatchObject({ endedAt: null, firstHumanTurnAt: expect.any(Number) })
    expect(store.getEpochById(today.id)).toEqual(latest)
    expect(store.listTasksByEpoch(TEAM_ID, yesterday.id)).toEqual(completed)
    await orch.sealEpoch(TEAM_ID, 'completed')
  } finally {
    teamAuthority.real = null
    teamAuthority.store = null
    teamAuthority.orchestration = null
    database.closeAll()
  }
})

describe('a lead that a person stopped', () => {
  const STOP_TEAM = 'stop-team'
  const STOP_WORK = 'stop-work'
  const leadKey = buildTeamSessionKey(app.id, STOP_TEAM, STOP_WORK)
  const lead = { teamId: STOP_TEAM, epochId: STOP_WORK, callerAppId: app.id }
  let directory: string
  let database: ReturnType<typeof createDatabaseManager>
  let participants: ReturnType<typeof createParticipantService>

  beforeEach(async () => {
    keptMemberContext()
    directory = await mkdtemp(join(tmpdir(), 'halo-stopped-lead-'))
    database = createDatabaseManager(join(directory, 'state.db'))
    database.runMigrations(database.getAppDatabase(), MIGRATION_NAMESPACE, migrations)
    const store = new TeamStore(database.getAppDatabase())
    store.insertTeam({ id: STOP_TEAM, name: 'Team', owningSpaceId: 'space-1', goal: '', leadAppId: app.id, memberSourcing: 'manual',
      collabMode: 'free', escalationRouting: 'user', status: 'idle', currentEpochId: null, createdAt: 1, updatedAt: 1 })
    store.insertEpoch({ id: STOP_WORK, teamId: STOP_TEAM, startedAt: 1, endedAt: null, endReason: null, summary: null, lifecycle: 'conversation' })
    for (const appId of [app.id, 'app-peer']) store.addMember({ teamId: STOP_TEAM, appId, memberName: appId, role: appId,
      isLead: appId === app.id, aiProvisioned: false, addedAt: 1 })
    const bus = createMessageBus({ store: createWorkMembership(store), hooks: { isBusy: () => false, wakeTarget: async () => {} } })
    participants = createParticipantService({ store, getRuntime: () => ({ bus, stopMemberTurn: vi.fn(async () => false), discardReports: vi.fn() }) })
    teamAuthority.real = participants
    participants.beginRequest(leadKey, 'person-request')
    await participants.stopSource(leadKey)
    expect(() => participants.capture(lead)).toThrow(/stopped/)
    send.mockClear()
  })

  afterEach(async () => {
    teamAuthority.real = null
    database.closeAll()
    await rm(directory, { recursive: true, force: true })
  })

  function wake(kind: TeamTriggerContext['kind']): Parameters<typeof sendAppChatMessage>[0] {
    return {
      appId: app.id, spaceId: 'space-1', message: 'Scheduled follow-up', conversationId: leadKey,
      teamContext: { teamId: STOP_TEAM, epochId: STOP_WORK, kind, fromAppId: null, wait: false, correlationId: `wake-${kind}` },
    }
  }

  it('runs a periodic check as new work that can message teammates', async () => {
    await sendAppChatMessage(wake('periodic_check'))
    expect(send).toHaveBeenCalledTimes(1)
    expect(() => participants.capture(lead)()).not.toThrow()
    expect(participants.requestAllowed(participants.continueTarget(lead, 'app-peer'))).toBe(true)
  })

  it('does not let a notice that a member’s turn ended wake it', async () => {
    const outcome = await sendAppChatMessage(wake('member_stopped')).then(() => 'ran', (error: Error) => error.message)
    expect(outcome).toMatch(/stopped/)
    expect(send).not.toHaveBeenCalled()
    expect(() => participants.capture(lead)).toThrow(/stopped/)
  })
})
