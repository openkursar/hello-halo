/**
 * Entry x capability matrix.
 *
 * Every place that starts an agent session assembles its own tool list and takes
 * the user's global AI settings from one shared builder. Each piece was once
 * forgotten by some entry (the run that shipped without Halo's documentation,
 * digital humans that ignored the user's disabled tools), because nothing
 * compared the entries with each other. This test does: it drives the REAL
 * entry points (space chat `sendMessage`, digital-human chat
 * `sendAppChatMessage`, automation `executeRun`) with the session layer faked,
 * and records what each one hands to it.
 *
 * The tables below record CURRENT behavior. A cell that looks wrong is listed
 * under SUSPICIOUS and left as it is: changing one is a product decision, made
 * by editing the table on purpose, not a side effect of a refactor.
 *
 * Adding a capability or a row: add the server id to the affected `EXPECTED_SERVERS`
 * rows (a server that appears in a row without being listed fails the row, so a
 * new one cannot slip in unclassified), and add a driver to `ROW_DRIVERS` for a
 * new entry.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { EngineId } from '../../../../src/shared/types/engine'

const authority = vi.hoisted(() => ({ current: null as ReturnType<typeof import('../../apps/runtime/fixtures/participant-service').createScopedParticipantService> | null }))
vi.mock('../../../../src/main/services/office-runtime/runtime', () => ({
  applyOfficeRuntimeEnv: vi.fn(),
  ensureOfficeRuntimeShim: () => null,
  getOfficeModulesDir: () => null,
  getOfficeFontsDir: () => null,
}))

vi.mock('../../../../src/main/apps/team', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../src/main/apps/team')>()
  const { createScopedParticipantService } = await import('../../apps/runtime/fixtures/participant-service')
  authority.current = createScopedParticipantService()
  return {
  ...actual, reportingTeamName: () => undefined, getTeamService: () => ({ participants: authority.current!.service, getCollabForConversation: () => null, getCollaborationScope: () => null }) }
})

// ============================================
// Shared, mutable test state
// ============================================

const state = vi.hoisted(() => ({
  config: {} as Record<string, any>,
  workDir: '',
  haloConfigDir: '',
  ccConfigDir: '',
  /** Options the session layer received, most recent last. */
  sessions: [] as Array<Record<string, any>>,
  engineId: 'anthropic' as EngineId,
  /** The model the user selected, as the captured credential carries it. */
  selectedModel: 'test-model',
  engine: { features: { permissionRules: true, hooks: true } } as unknown,
  teamContext: null as unknown,
  memoryEnabled: true,
  sent: [] as string[],
  disabledMcpTools: null as { exact: Record<string, string[]>; legacy: Record<string, string[]> } | null,
  onReported: undefined as (() => void) | undefined,
  appDisabledTools: undefined as string[] | undefined,
}))

const { createHaloAppsMcpServer } = vi.hoisted(() => ({
  createHaloAppsMcpServer: vi.fn(() => ({ _isMcpServer: true, name: 'halo-apps' })),
}))

// ============================================
// Engine and config
// ============================================

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  unstable_v2_createSession: vi.fn(),
  tool: vi.fn((opts: any) => ({ ...opts, _isTool: true })),
  createSdkMcpServer: vi.fn((opts: any) => ({ name: opts.name, version: opts.version, tools: opts.tools, _isMcpServer: true })),
}))

vi.mock('../../../../src/main/foundation/config.service', () => ({
  isProjectMcpEnabled: () => false,
  getConfig: () => state.config,
  saveConfig: vi.fn(),
  getHaloDir: () => '/tmp/halo-matrix',
  getTempSpacePath: () => '/tmp/halo-matrix/temp',
  onApiConfigChange: vi.fn(),
  onAgentConfigChange: vi.fn(),
  onNetworkConfigChange: vi.fn(),
  onAiSourcesConfigChange: vi.fn(),
  resolveClaudeConfigDir: () => (state.config.agent?.configDirMode === 'cc' ? state.ccConfigDir : state.haloConfigDir),
}))

vi.mock('../../../../src/main/services/agent/resolved-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/main/services/agent/resolved-sdk')>()),
  getDefaultEngine: () => state.engineId, getStartupEngine: () => 'anthropic',
  resolveDefaultEngine: async () => state.engineId, ensureEngineAvailable: async () => {},
  getActiveEngine: () => null,
  getEngineCapabilities: () => state.engine,
  createSession: vi.fn(async () => {
    async function* stream() {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'mcp__halo-report__report_to_user', input: {} }] },
      }
      state.onReported?.()
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'matrix-report', content: 'Report saved' }] } }
    }
    return { send: vi.fn((message: string) => state.sent.push(message)), close: vi.fn(), stream }
  }),
  query: vi.fn(),
}))

// Real option builder, faked credentials: what a session is built WITH is under test.
vi.mock('../../../../src/main/services/agent/sdk-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/main/services/agent/sdk-config')>()),
  resolveCredentialsForSdk: vi.fn(async () => ({
    displayModel: 'test-model',
    sdkModel: 'test-model',
    anthropicApiKey: 'key',
    anthropicBaseUrl: 'https://example.invalid',
    capabilities: {},
    apiCredentials: { provider: 'anthropic', baseUrl: 'https://example.invalid', apiKey: 'key', model: state.selectedModel },
  })),
}))

// ============================================
// Session layer: captures the final options of every session
// ============================================

vi.mock('../../../../src/main/services/agent/session-manager', () => ({
  getSessionEngineId: () => undefined, isSessionBusy: () => false,
  v2Sessions: new Map(),
  hasDispatchedTurn: () => false,
  closeV2Session: vi.fn(),
  getConsumerHandle: () => null,
  getRunningConsumerIds: () => [],
  markTurnDispatched: vi.fn(),
  updateConsumerDisplayModel: vi.fn(),
  hasPendingSessionInput: () => false,
  acquireV2Session: vi.fn(async (
    _spaceId: string, _conversationId: string, sdkOptions: Record<string, any>,
    _resume?: string, _workDir?: string, _consumer?: unknown, _kbIds?: unknown,
    buildMcpServers?: () => Record<string, unknown> | null,
  ) => {
    // What the real session manager does at creation.
    if (buildMcpServers) {
      const record = buildMcpServers()
      if (record && Object.keys(record).length > 0) {
        sdkOptions.mcpServers = record
        const { applyMcpToolChoices } = await import('../../../../src/main/services/agent/sdk-config')
        applyMcpToolChoices(sdkOptions, state.engineId, _spaceId)
      } else delete sdkOptions.mcpServers
    }
    state.sessions.push(sdkOptions)
    const session = { send: vi.fn((message: string) => state.sent.push(message)), setMaxThinkingTokens: vi.fn(), close: vi.fn() }
    return { session, isCurrent: true, isUsable: true, onRetired: () => () => {}, send: session.send, close: session.close, release: vi.fn() }
  }),
}))
vi.mock('../../../../src/main/services/agent/control', () => ({
  stopGeneration: vi.fn(async () => {}),
  getSessionState: () => ({ isActive: false, thoughts: [] }),
}))
vi.mock('../../../../src/main/services/agent/events', () => ({ emitHumanRequest: vi.fn(),
  emitAgentEvent: vi.fn(),
  onAgentEvent: () => ({ dispose: () => {} }),
}))
vi.mock('../../../../src/main/services/agent/live-turn', () => ({
  hasLiveTurn: () => false,
  sendIntoLiveTurn: () => false,
}))
vi.mock('../../../../src/main/services/agent/reasoning-effort', () => ({ applyReasoningEffort: () => 0, pickReasoningEffort: () => undefined }))
vi.mock('../../../../src/main/services/agent/message-utils', () => ({
  buildMessageContent: (text: string) => text,
  formatCanvasContext: () => '',
}))
vi.mock('../../../../src/main/services/agent/image-attachments', () => ({
  prepareNonVisionImageFallback: () => undefined,
  OCR_TOOLSET_ID: 'ocr',
}))
vi.mock('../../../../src/main/services/agent/helpers', () => ({
  getApiCredentials: vi.fn(async () => ({ provider: 'anthropic', model: state.selectedModel })),
  getApiCredentialsForSelection: vi.fn(async () => ({ provider: 'anthropic', model: state.selectedModel })),
  getWorkingDir: vi.fn(() => state.workDir),
  getHeadlessElectronPath: vi.fn(() => '/electron'),
  getDbMcpServers: vi.fn(() => null),
  getMcpServersForRequires: vi.fn(() => ({})),
  getDisabledMcpTools: vi.fn(() => state.disabledMcpTools),
}))
vi.mock('../../../../src/main/services/agent/permission-handler', async original => {
  const actual = await original<typeof import('../../../../src/main/services/agent/permission-handler')>()
  return { ...actual, createCanUseTool: vi.fn(actual.createCanUseTool) }
})
vi.mock('../../../../src/main/services/agent/knowledge-context', () => ({
  resolveConversationKnowledgeBases: vi.fn(() => []),
  resolveConversationKnowledgeBaseIds: vi.fn(() => []),
}))
vi.mock('../../../../src/main/services/agent/conversation-sink', () => ({ createConversationSink: vi.fn() }))
vi.mock('../../../../src/main/services/agent/goal', () => ({ prepareGoalInput: vi.fn(), setGoalForTurn: vi.fn() }))
vi.mock('../../../../src/main/services/agent/stream-processor', () => ({ flushToolStats: vi.fn() }))

// ============================================
// Toolset broker: real assembly, a fixed toolset catalog
// ============================================

vi.mock('../../../../src/main/services/agent/toolsets/registry', () => ({
  getAvailableToolsets: vi.fn(() => [{ id: 'ai-browser' }, { id: 'halo-team', contextManaged: true }]),
  getToolset: vi.fn((id: string) =>
    ['ai-browser', 'halo-team'].includes(id) ? { id, contextManaged: id === 'halo-team', createServer: () => ({ _isMcpServer: true, name: id }) } : undefined
  ),
}))
vi.mock('../../../../src/main/services/agent/toolsets/state', () => ({
  getExcludedToolsets: () => new Set(),
  getOpenToolsets: vi.fn(() => new Set<string>()),
  markOpen: vi.fn(),
  markClosed: vi.fn(),
}))
vi.mock('../../../../src/main/services/agent/toolsets/capability-index', () => ({ buildToolsetSection: vi.fn(() => '') }))
vi.mock('../../../../src/main/services/agent/toolsets/meta-server', () => ({
  createBrokerMetaServer: vi.fn(() => ({ _isMcpServer: true, name: 'capabilities' })),
  CAPABILITIES_SERVER_NAME: 'capabilities',
}))

// ============================================
// In-process servers and platform services
// ============================================

vi.mock('../../../../src/main/services/web-search', () => ({
  createWebSearchMcpServer: () => ({ _isMcpServer: true, name: 'web-search' }),
}))
vi.mock('../../../../src/main/services/official-docs-mcp', () => ({
  createOfficialDocsSession: () => ({ server: { _isMcpServer: true, name: 'halo-docs' }, guideConsulted: () => false }),
}))
const imageSource = vi.hoisted(() => vi.fn<[], { id: string } | undefined>())
vi.mock('../../../../src/main/services/ai-sources', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/main/services/ai-sources')>(), getImageSource: imageSource,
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
// Only the mount decision is under test here; the server's own tools are covered in
// tests/unit/services/conversation-interop.
vi.mock('../../../../src/main/services/conversation-interop', () => ({
  createConversationInteropMcpServer: vi.fn((_scope: { spaceId: string; conversationId: string }) => ({ _isMcpServer: true, name: 'halo-conversations' })),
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
vi.mock('../../../../src/main/services/ai-browser', () => ({
  createAIBrowserMcpServer: () => ({ _isMcpServer: true, name: 'ai-browser' }),
  createScopedBrowserContext: () => ({ destroy: vi.fn(), ownedViewCount: 0 }),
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
vi.mock('../../../../src/main/services/tlon', () => ({
  getKBChatContext: vi.fn(() => null),
  getKBReferencesForApp: vi.fn(() => []),
  getKnowledgeReadDirsForApp: vi.fn(() => []),
}))
vi.mock('../../../../src/main/services/health', () => ({
  onAgentError: vi.fn(),
  runPpidScanAndCleanup: vi.fn(async () => {}),
}))
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn(async () => {}), trackErrorSurface: vi.fn() },
}))
vi.mock('../../../../src/main/services/conversation.service', () => ({
  onConversationDeleted: vi.fn(),
  addMessage: vi.fn((_s: string, _c: string, msg: Record<string, unknown>) => ({ id: 'msg-1', timestamp: 't', ...msg })),
  updateMessageById: vi.fn(),
  getConversation: vi.fn(() => ({ id: 'conv-1', sessionId: undefined, messages: [] })),
  getConversationEngineState: () => ({}),
}))
vi.mock('../../../../src/main/services/space.service', async () => {
  const { resolveMemoryLayout } = await import('../../../../src/main/platform/memory/paths')
  return {
    hasSpace: () => true,
    getSpace: () => ({ id: 'space-1', path: state.workDir }),
    getSpaceDir: () => state.workDir,
    isSpaceMemoryEnabled: () => state.memoryEnabled,
    getSpaceMemoryLayout: () => resolveMemoryLayout({ type: 'user', spaceId: 'space-1', spacePath: state.workDir }, 'space'),
  }
})

// ============================================
// apps/runtime collaborators
// ============================================

vi.mock('../../../../src/main/apps/runtime/notify-tool', () => ({
  createNotifyToolServer: () => ({ _isMcpServer: true, name: 'halo-notify' }),
}))
vi.mock('../../../../src/main/apps/runtime/reminders/tool', () => ({
  createRemindersMcpServer: () => ({ _isMcpServer: true, name: 'halo-reminders' }),
}))
vi.mock('../../../../src/main/services/canvas-show', () => ({ createCanvasMcpServer: () => ({ _isMcpServer: true, name: 'canvas' }) }))
vi.mock('../../../../src/main/apps/runtime/notify-availability', () => ({
  resolveNotifyAvailability: () => ({
    channelsConfigured: false, imContactsAvailable: false,
    notifyBotAvailable: false, anyNotifyToolAvailable: false,
  }),
}))
vi.mock('../../../../src/main/apps/runtime/file-export-gate', () => ({ FileExportGate: vi.fn().mockImplementation(() => ({})) }))
vi.mock('../../../../src/main/apps/runtime/report-tool', () => ({
  createReportToolServer: (_store: unknown, context: { onReported?: () => void }) => {
    state.onReported = context.onReported
    return { _isMcpServer: true, name: 'halo-report' }
  },
}))
vi.mock('../../../../src/main/apps/runtime/im-session-registry', () => ({ getImSessionRegistry: () => null }))
vi.mock('../../../../src/main/apps/runtime/im-auto-sync', () => ({ autoSyncRunResult: vi.fn(async () => ({})) }))
vi.mock('../../../../src/main/apps/runtime/active-runs', () => ({
  registerActiveRun: vi.fn(), unregisterActiveRun: vi.fn(), notifyActiveRunReady: vi.fn(), listActiveRuns: vi.fn(() => []),
}))
vi.mock('../../../../src/main/apps/runtime/session-store', () => ({
  saveChatEngineRouting: (_space: string, _app: string, _run: string, engineId: string, state: any = {}) => state.sessionId || state.binding || state.routingEngine ? state : { routingEngine: engineId },
  loadChatEngineState: () => ({}), saveChatEngineBinding: vi.fn(() => true),
  resolveTranscriptPath: () => '', readChatHandoffHistory: () => ({ messages: [], truncated: false }),
  openSessionWriter: vi.fn(() => ({ writeTrigger: vi.fn(), writeEvent: vi.fn() })),
  loadChatSessionId: () => undefined,
  saveChatSessionId: vi.fn(),
  deleteChatSessionId: vi.fn(),
  copySessionJsonl: vi.fn(),
  readSessionMessages: () => [],
}))
vi.mock('../../../../src/main/apps/runtime/memory-control', () => ({
  appConsolidationInputs: vi.fn(() => ({ appName: 'Tester' })),
}))

const sink = vi.hoisted(() => ({
  writeUserMessage: vi.fn(),
  beginRound: vi.fn(() => ({
    done: Promise.resolve(), cancel: vi.fn(), noteAskedUser: vi.fn(),
    onProgress: undefined, onMessageAccepted: undefined, onReply: undefined,
  })),
  setTurnIdentity: vi.fn(),
  cancel: vi.fn(),
  setSpaceId: vi.fn(),
  announceLiveInputs: vi.fn(),
  prepareLiveInput: vi.fn(() => false),
  getTurnIdentity: vi.fn(),
  canObserveLiveTurn: vi.fn(() => false),
  observeLiveTurn: vi.fn(() => ({ done: Promise.resolve(), cancel: vi.fn() })),
  hasActiveRound: vi.fn(() => false),
  writePush: vi.fn(),
  writePreInitFailure: vi.fn(),
  noteAskedUser: vi.fn(),
  onTurnStart: vi.fn(),
  onRawMessage: vi.fn(),
  onTurnComplete: vi.fn(),
  onTurnError: vi.fn(),
  onConsumerStopped: vi.fn(),
  dispose: vi.fn(),
}))
vi.mock('../../../../src/main/apps/runtime/app-chat-sink', () => ({
  bindAppChatEngine: vi.fn(),
  getAppChatSink: () => sink,
  peekAppChatSink: () => undefined,
  hasActiveAppChatRound: () => false,
  getConversationsWithActiveRound: () => [],
  disposeAppChatSink: vi.fn(),
  onAppChatRoundChange: () => () => {},
}))

vi.mock('../../../../src/main/apps/runtime/team', async (importOriginal) => ({
  reportingTeamName: () => undefined,
  ...(await importOriginal<Record<string, unknown>>()),
  getActiveTeamRuntime: () => ({
    buildPromptContext: () => state.teamContext,
    getDelegatedPolicy: () => undefined,
    getTeamName: () => 'Test Team',
    noteEpochTurn: () => true,
    noteMemberStatusChanged: () => {},
    noteMemberTurnStarted: () => {},
    noteMemberTurnEnded: () => {},
    reconcileAwaitingDecision: () => {},
    recordToolAudit: () => {},
    maybeAutoNameConversation: () => {},
    bus: { drainMailbox: () => {} },
  }),
}))
vi.mock('../../../../src/main/apps/runtime/team/team-tools', () => ({
  createCoordinationMcpServer: (_resolve: unknown, operations?: { spawn?: unknown }) => ({
    _isMcpServer: true, name: 'halo-team', tools: operations?.spawn ? [{ name: 'spawn_agent' }] : [],
  }),
  createTeamMcpServer: () => ({ _isMcpServer: true, name: 'halo-team' }),
}))

const { app, environment } = vi.hoisted(() => {
  const app = {
    id: 'app-1',
    spaceId: 'space-1',
    status: 'active',
    permissions: { granted: [], denied: [] },
    userConfig: {},
    userOverrides: {},
    spec: {
      name: 'Tester',
      type: 'automation',
      system_prompt: 'You test things.',
      config_schema: [],
      permissions: [],
      requires: { mcps: [] as Array<{ id: string; enabled?: boolean }> },
    },
  }
  return {
    app,
    environment: { spaceId: 'space-1', spacePath: '', workDir: '', memoryDir: '/tmp/halo-matrix/memory' },
  }
})
vi.mock('../../../../src/main/apps/manager', () => ({
  // A run reads the installed record, so overrides live there, not only on the caller's copy.
  getAppManager: () => ({ getApp: () => ({ ...app, userOverrides: { disabledTools: state.appDisabledTools } }), getAppWorkDir: () => '/tmp/halo-matrix/app', listManagedToolSkillFolders: () => [] }),
}))
vi.mock('../../../../src/main/apps/runtime/execution-environment', () => ({
  resolveChatEnvironment: () => environment,
  resolveExecutionEnvironment: () => environment,
  validateExecutionEnvironment: vi.fn(environment => environment),
  validateEnvironmentConnections: vi.fn(() => ({ changed: false, changedSpecIds: [] })),
  missingConnections: vi.fn(() => []),
  legacySessionEnvironmentKey: (appId: string, runId: string) => `legacy:${appId}:${runId}`,
  appChatRunId: (conversationId: string, appId: string) => `run-${conversationId}-${appId}`,
}))
vi.mock('../../../../src/main/apps/runtime/index', async () => {
  const { generatePromptInstructions } = await import('../../../../src/main/platform/memory/prompt')
  return {
    getAppMemoryService: () => ({ getPromptInstructions: generatePromptInstructions, saveSessionSummary: vi.fn() }),
    getActivityStore: () => ({ getSessionEnvironment: vi.fn(), deleteSessionEnvironment: vi.fn(), pinSessionEnvironment: vi.fn() }),
  }
})
vi.mock('../../../../src/main/apps/runtime/turn/memory-lifecycle', () => ({
  prepareMemoryForTurn: vi.fn(async () => ({
    snapshot: {
      exists: false, totalLines: 0, sizeBytes: 0, nowBytes: 0, fullContent: null, headers: [], firstSection: null,
      layout: { file: '/m/memory.md', dataDir: '/m', topicsDir: '/m/topics', runDir: '/m/run', archiveDir: '/m/archive', snapshotsDir: '/m/.snapshots', consolidationDir: '/m/.c', stateFile: '/m/.state.json' },
      topics: { root: '/m/topics', children: [], topicCount: 0, totalBytes: 0, truncated: false },
      runTotalCount: 0, archiveCount: 0,
    },
    runTimestamp: '2026-08-30-1000',
  })),
  finalizeMemoryAfterTurn: vi.fn(async () => {}),
  requestAppMemoryConsolidation: vi.fn(),
  memoryPromptOptions: vi.fn(() => ({})),
  loadSpaceTopicsForTurn: vi.fn(async () => null),
  appMemoryGuard: vi.fn(() => ({ writable: [], readOnly: [], label: 'test' })),
  appMemorySettings: vi.fn(() => ({ enabled: state.memoryEnabled, autoConsolidate: true, cadence: 'diligent' })),
  appTurnFileAccess: vi.fn(() => ({
    cwd: '/tmp', memoryWritable: [], memoryReadable: [], attachedFiles: [],
    workspaceRoots: ['/tmp'], closed: [], hookGuarded: [], memorySystemPaths: [],
  })),
}))
vi.mock('../../../../src/main/services/memory-consolidation', () => ({ requestConsolidation: vi.fn() }))

// ============================================
// Imports (after all mocks)
// ============================================

import { sendMessage } from '../../../../src/main/services/agent/send-message'
import { sendAppChatMessage } from '../../../../src/main/apps/runtime/app-chat'
import { executeRun } from '../../../../src/main/apps/runtime/execute'
import { registerAppBridge } from '../../../../src/main/services/app-bridge'
import { createExecutionWorkHost } from '../../../../src/main/apps/runtime/team/execution-work'
import { getActiveTeamRuntime } from '../../../../src/main/apps/runtime/team'
import { createConversationInteropMcpServer } from '../../../../src/main/services/conversation-interop'
import { setConversationInteropFactory } from '../../../../src/main/services/agent/toolsets/broker'
import { setImPermissionContext, clearImPermissionContext } from '../../../../src/main/apps/runtime/im-permission-registry'
import { buildImSessionKey, buildTeamSessionKey } from '../../../../src/shared/apps/im-keys'
import { createSession } from '../../../../src/main/services/agent/resolved-sdk'
import { usesOnDemandToolLoading } from '../../../../src/main/services/agent/tool-discovery'
import { getDbMcpServers, getMcpServersForRequires } from '../../../../src/main/services/agent/helpers'
import { DEFAULT_DISABLED_TOOLS } from '../../../../src/shared/constants/disabled-tools'
import { generatePromptInstructions, MEMORY_FILE_FORMAT, TOPIC_FILE_FORMAT } from '../../../../src/main/platform/memory'
import { describeSelfInstance, formatInstanceTag } from '../../../../src/main/apps/runtime/live-instances'

// ============================================
// Row drivers: run the real entry, return the options it built the session with
// ============================================

interface Observed {
  /** Every in-process/external MCP server the session was started with. */
  servers: string[]
  imageServer: unknown
  maxTurns: number
  disallowedTools: string[]
  systemPrompt: string
  configDir: string
  /** Whether the session requests on-demand tool loading. */
  onDemandToolLoading: boolean
}

function observe(options: Record<string, any>): Observed {
  const prompt = options.systemPrompt
  return {
    servers: Object.keys(options.mcpServers ?? {}).sort(),
    imageServer: options.mcpServers?.['image-gen'],
    maxTurns: options.maxTurns,
    disallowedTools: options.disallowedTools ?? [],
    systemPrompt: typeof prompt === 'string' ? prompt : (prompt?.append ?? ''),
    configDir: options.env?.CLAUDE_CONFIG_DIR,
    onDemandToolLoading: usesOnDemandToolLoading(options.engineId, options),
  }
}

async function lastSession(run: () => Promise<unknown>): Promise<Observed> {
  state.sessions.length = 0
  await run()
  expect(state.sessions.length, 'the entry never started a session').toBeGreaterThan(0)
  return observe(state.sessions.at(-1)!)
}

const SPACE_ID = 'space-1'
const GUEST_KEY = () => buildImSessionKey(app.id, 'wecom-bot', 'direct', 'stranger')
const TEAM_KEY = () => buildTeamSessionKey(app.id, 'team-1', 'epoch-1')
// Its own epoch: a guest's turn marks its thread as coming from outside, which
// must not reach the plain team-member row.
const FRONTED_KEY = () => buildTeamSessionKey(app.id, 'team-1', 'epoch-im')

const chatTurn = (over: Record<string, unknown> = {}) => ({
  appId: app.id, spaceId: SPACE_ID, message: 'hello', ...over,
}) as Parameters<typeof sendAppChatMessage>[0]

function teamPromptContext(selfIsDisposable: boolean) {
  return {
    teamName: 'Team', goal: 'Goal', collabMode: 'free', escalationRouting: 'user',
    selfMemberName: 'tester', selfRole: 'QA', selfIsLead: false, selfIsDisposable, roster: [],
  }
}

const teamTurn = () => chatTurn({
  conversationId: TEAM_KEY(),
  teamContext: {
    teamId: 'team-1', epochId: 'epoch-1', kind: 'message', fromAppId: 'app-lead', wait: false, correlationId: 'c-1',
  },
})

const ROW_DRIVERS = {
  'space chat': () => lastSession(() => sendMessage({ spaceId: SPACE_ID, conversationId: 'conv-1', message: 'hello' })),
  'digital human chat (owner)': () => lastSession(() => {
    state.teamContext = null
    return sendAppChatMessage(chatTurn())
  }),
  'digital human chat (IM guest)': () => lastSession(() => {
    state.teamContext = null
    setImPermissionContext(GUEST_KEY(), { senderId: 'stranger', senderName: 'Stranger', isOwner: false, guestPolicy: {} })
    return sendAppChatMessage(chatTurn({
      conversationId: GUEST_KEY(),
      imSession: { channel: 'wecom-bot', chatType: 'direct', displayName: 'Stranger', sessionId: 'inst:stranger' },
    })).finally(() => clearImPermissionContext(GUEST_KEY()))
  }),
  'team member': () => lastSession(() => {
    state.teamContext = teamPromptContext(false)
    return sendAppChatMessage(teamTurn())
  }),
  'team member (disposable)': () => lastSession(() => {
    state.teamContext = teamPromptContext(true)
    return sendAppChatMessage(teamTurn())
  }),
  'team-fronted IM chat (guest)': () => lastSession(() => {
    state.teamContext = teamPromptContext(false)
    setImPermissionContext(FRONTED_KEY(), { senderId: 'stranger', senderName: 'Stranger', isOwner: false, guestPolicy: {} })
    return sendAppChatMessage(chatTurn({
      conversationId: FRONTED_KEY(),
      imSession: { channel: 'wecom-bot', chatType: 'group', displayName: 'Ops', sessionId: 'inst:ops' },
      teamContext: {
        teamId: 'team-1', epochId: 'epoch-im', kind: 'human_message', fromAppId: null, wait: false,
        correlationId: 'c-im', origin: 'guest',
      },
    })).finally(() => clearImPermissionContext(FRONTED_KEY()))
  }),
  'automation run': async () => {
    const store = {
      getRun: vi.fn(), pinRunEnvironment: vi.fn(), insertRun: vi.fn(), completeRun: vi.fn(),
      updateRunSessionId: vi.fn(), insertEntry: vi.fn(),
    } as any
    const memory = { getPromptInstructions: generatePromptInstructions, saveSessionSummary: vi.fn(async () => {}) } as any
    vi.mocked(createSession).mockClear()
    const result = await executeRun({
      app: { ...app, userOverrides: { disabledTools: state.appDisabledTools } } as any,
      trigger: { type: 'manual', description: 'run' } as any,
      store,
      memory,
    })
    const calls = vi.mocked(createSession).mock.calls
    expect(calls.length, `the run never created a session: ${JSON.stringify(result)}`).toBeGreaterThan(0)
    return observe(calls.at(-1)![0] as Record<string, any>)
  },
} satisfies Record<string, () => Promise<Observed>>

type Row = keyof typeof ROW_DRIVERS
const ROWS = Object.keys(ROW_DRIVERS) as Row[]

// ============================================
// Tables (current behavior)
// ============================================

/**
 * Servers each entry starts with, exactly. A row lists only what the
 * configuration in `beforeEach` produces: every built-in capability on its
 * default, digital humans enabled, no external MCP apps, no email channel.
 */
const EXPECTED_SERVERS: Record<Row, readonly string[]> = {
  // A conversation someone has on screen can bring its work in front of them.
  'space chat': ['canvas', 'capabilities', 'halo-apps', 'halo-conversations', 'halo-docs', 'halo-team', 'media', 'web-search'],
  // Operating Halo is no switch for a digital human: the owner's own turns and runs hold it.
  'digital human chat (owner)': [
    'ai-browser', 'canvas', 'halo-api-ref', 'halo-apps', 'halo-docs', 'halo-notify', 'halo-reminders', 'halo-team', 'media', 'ocr', 'web-search',
  ],
  // Only what the strict policy classes as safe survives the guest filter
  // (reminders included: a guest is offered no switch for them).
  'digital human chat (IM guest)': ['web-search'],
  'team member': [
    'ai-browser', 'halo-api-ref', 'halo-apps', 'halo-docs', 'halo-notify', 'halo-report',
    'halo-team', 'media', 'ocr', 'web-search',
  ],
  // Like halo-apps, operating Halo would create what outlives the team.
  'team member (disposable)': [
    'ai-browser', 'halo-docs', 'halo-notify', 'halo-report', 'halo-team', 'media', 'ocr', 'web-search',
  ],
  // The same guest filter, plus the team channel the member is reached on.
  'team-fronted IM chat (guest)': ['halo-report', 'halo-team', 'web-search'],
  'automation run': [
    'ai-browser', 'halo-api-ref', 'halo-docs', 'halo-notify', 'halo-report', 'halo-team', 'media', 'ocr', 'web-search',
  ],
}

/** Entries that never mount halo-apps, even when digital humans are enabled. */
const NO_HALO_APPS_BY_DESIGN: ReadonlySet<Row> = new Set<Row>([
  'automation run',
  'team member (disposable)',
  'digital human chat (IM guest)',
  'team-fronted IM chat (guest)',
])
const DIGITAL_HUMANS_LINE = 'Halo Digital Humans: Create and manage'

// ============================================
// Setup
// ============================================

beforeAll(() => {
  state.workDir = mkdtempSync(join(tmpdir(), 'halo-matrix-work-'))
  state.haloConfigDir = mkdtempSync(join(tmpdir(), 'halo-matrix-cfg-'))
  state.ccConfigDir = mkdtempSync(join(tmpdir(), 'halo-matrix-cc-'))
  environment.spacePath = state.workDir
  environment.workDir = state.workDir
  registerAppBridge({
    getAppManager: () => null,
    createHaloAppsMcpServer,
    onMcpAppsChange: () => () => {},
    executionWork: createExecutionWorkHost({ runtime: getActiveTeamRuntime }),
  })
  // Bootstrap wires this seam in the running app; without it space chat never mounts halo-conversations.
  setConversationInteropFactory(createConversationInteropMcpServer)
})

afterAll(() => {
  for (const dir of [state.workDir, state.haloConfigDir, state.ccConfigDir]) rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  authority.current!.reset()
  authority.current!.allow('team-1', 'epoch-1', 'app-1')
  authority.current!.allow('team-1', 'epoch-im', 'app-1')
  app.permissions = { granted: [], denied: [] } as any
  state.config = { agent: {}, notificationChannels: {} }
  state.engineId = 'anthropic'
  state.selectedModel = 'test-model'
  state.teamContext = null
  state.engine = { features: { permissionRules: true, hooks: true } }
  state.memoryEnabled = true
  state.sent.length = 0
  state.disabledMcpTools = null
  state.onReported = undefined
  state.appDisabledTools = undefined
})

// ============================================
// The matrix
// ============================================

describe('entry x capability: servers each entry starts with', () => {
  for (const row of ROWS) {
    it(row, async () => {
      const observed = await ROW_DRIVERS[row]()
      expect(observed.servers).toEqual([...EXPECTED_SERVERS[row]].sort())
    })
  }
})

describe('entry x local recordings', () => {
  it.each(ROWS)('%s: only an authorized reader can inspect media', async row => {
    state.engineId = 'halo'
    state.selectedModel = 'gpt-4o'
    expect((await ROW_DRIVERS[row]()).servers.includes('media')).toBe(!row.includes('guest'))
    state.config.agent.disabledTools = ['Read(//restricted/**)']
    expect((await ROW_DRIVERS[row]()).servers).not.toContain('media')
  })
})

describe('entry x configured image generation', () => {
  it.each(['space chat', 'digital human chat (owner)', 'automation run'] as const)('%s preserves an installed image-gen server', async row => {
    imageSource.mockReturnValue({ id: 'configured' })
    const installed = { type: 'stdio', command: 'image-service' }
    const servers = { 'image-gen': installed }
    if (row === 'automation run') vi.mocked(getMcpServersForRequires).mockReturnValueOnce(servers)
    else vi.mocked(getDbMcpServers).mockReturnValueOnce(servers)
    try {
      expect((await ROW_DRIVERS[row]()).imageServer).toBe(installed)
    } finally {
      imageSource.mockReset()
    }
  })

  it.each(['digital human chat (owner)', 'automation run'] as const)('%s does not replace a disabled dependency with the built-in', async row => {
    imageSource.mockReturnValue({ id: 'configured' })
    app.spec.requires.mcps.push({ id: 'image-gen', enabled: false })
    try {
      expect((await ROW_DRIVERS[row]()).servers).not.toContain('image-gen')
    } finally {
      app.spec.requires.mcps.pop()
      imageSource.mockReset()
    }
  })

  it.each(ROWS)('%s: only owner-authorized turns receive the tool', async row => {
    imageSource.mockReturnValue({ id: 'configured' })
    try {
      for (const engine of ['halo', 'anthropic'] as const) {
        state.engineId = engine
        const observed = await ROW_DRIVERS[row]()
        expect(observed.servers.includes('image-gen'), engine).toBe(!row.includes('guest'))
      }
    } finally {
      imageSource.mockReset()
    }
  })
})

describe('entry x tool loading', () => {
  it.each(ROWS)('%s: requests on-demand loading only for the Halo engine on a listed model', async row => {
    for (const [engineId, model, onDemand] of [
      ['halo', 'claude-sonnet-4-6', true], ['halo', 'glm-5.3-flash', false], ['anthropic', 'claude-sonnet-4-6', false],
    ] as const) {
      state.engineId = engineId
      state.selectedModel = model
      expect((await ROW_DRIVERS[row]()).onDemandToolLoading, `${engineId} ${model}`).toBe(onDemand)
    }
  })
})

describe('independent run delegation across engines', () => {
  for (const engine of ['halo', 'anthropic', 'codex', 'dsh'] as const) {
    it(`${engine}: mounts hosted collaboration without enabling native delegation`, async () => {
      state.engineId = engine
      const observed = await ROW_DRIVERS['automation run']()
      expect(observed.servers).toContain('halo-team')
      expect(observed.disallowedTools).toEqual(expect.arrayContaining(['Agent', 'Task']))
    })
    for (const scope of ['global', 'app'] as const) {
      it(`${engine}: ${scope} restriction preserves native delegation denies`, async () => {
        state.engineId = engine
        if (scope === 'global') state.config.agent = { disabledTools: ['Task', 'spawn_agent'] }
        else state.appDisabledTools = ['Task', 'spawn_agent']
        const observed = await ROW_DRIVERS['automation run']()
        expect(observed.disallowedTools).toEqual(expect.arrayContaining(['Agent', 'Task']))
        if (scope === 'global') expect(observed.disallowedTools).toContain('spawn_agent')
        const mounted = vi.mocked(createSession).mock.calls.at(-1)![0] as Record<string, any>
        const tools = mounted.mcpServers['halo-team'].tools as Array<{ name: string }>
        expect(tools.some(tool => tool.name === 'spawn_agent')).toBe(false)
      })
    }
  }
})

describe('entry x MCP tools turned off on a server card', () => {
  it.each(ROWS)('%s: leaves them out by the names the engine gives them', async row => {
    state.disabledMcpTools = { exact: { 'data-gateway': ['run.sql'] }, legacy: { 'data-gateway': ['drop_table'] } }

    const { disallowedTools } = await ROW_DRIVERS[row]()

    expect(disallowedTools).toEqual(expect.arrayContaining(['mcp__data-gateway__drop_table', 'mcp__data-gateway__run_sql']))
  })

  it('hands stored and newly selected names to separate scoped Halo rules', async () => {
    state.engineId = 'halo'
    state.disabledMcpTools = { exact: { 'data-gateway': ['run_sql'] }, legacy: { 'data-gateway': ['drop_table'] } }

    const { disallowedTools } = await ROW_DRIVERS['space chat']()

    expect(disallowedTools.some(tool => tool.startsWith('mcp__data-gateway__'))).toBe(false)
    expect(state.sessions.at(-1)?.disabledMcpTools).toEqual({ 'data-gateway': ['run_sql', 'drop_table'] })
    expect(state.sessions.at(-1)?.disabledMcpToolAliases).toEqual({ 'data-gateway': ['drop_table'] })
  })
})

describe('entry x memory harness', () => {
  it.each(ROWS)('%s: shared format reaches the final engine prompt without a retired tool or roster', async row => {
    const { systemPrompt, servers } = await ROW_DRIVERS[row]()
    if (row === 'team member (disposable)') {
      expect(systemPrompt).not.toContain(MEMORY_FILE_FORMAT)
      expect(state.sent.join('\n')).not.toContain('## Memory')
    } else {
      expect(systemPrompt).toContain(MEMORY_FILE_FORMAT)
      expect(systemPrompt).toContain(TOPIC_FILE_FORMAT)
      expect(systemPrompt).toContain('Your History author tag is')
    }
    expect(servers).not.toContain('halo-memory')
    expect(systemPrompt).not.toContain('memory_status')
    expect(state.sent.join('\n')).not.toMatch(/Running right now|No other instance|You are `(?:chat|im|team|manual)#/)
  })

  it.each(ROWS)('%s: disabled memory does not describe automatic memory maintenance', async row => {
    state.memoryEnabled = false
    const { systemPrompt, servers } = await ROW_DRIVERS[row]()
    expect(systemPrompt).not.toContain(MEMORY_FILE_FORMAT)
    expect(state.sent.join('\n')).not.toContain('## Memory')
    expect(servers).not.toContain('halo-memory')
  })

  it('signs IM guest entries with runtime-owned provenance', async () => {
    const observed = await ROW_DRIVERS['digital human chat (IM guest)']()
    setImPermissionContext(GUEST_KEY(), { senderId: 'stranger', senderName: 'Stranger', isOwner: false, guestPolicy: {} })
    try {
      const tag = formatInstanceTag(describeSelfInstance({ conversationId: GUEST_KEY() }))
      expect(tag).toMatch(/^im-guest#/)
      expect(observed.systemPrompt).toContain(`Your History author tag is \`${tag}\``)
    } finally {
      clearImPermissionContext(GUEST_KEY())
    }
  })
})

describe('entry x global setting: every entry follows the user\'s AI settings', () => {
  describe.each(ROWS)('%s', (row) => {
    it('maxTurns', async () => {
      state.config.agent = { maxTurns: 7 }
      expect((await ROW_DRIVERS[row]()).maxTurns).toBe(7)
    })

    // A policy adds to the session's disallowedTools and never replaces them,
    // so the user's list reaches guests and borrowed turns too. A guest is also
    // held to a whitelist, which may deny the default tools for its own reasons.
    const policyAddsToDisallowed = row === 'digital human chat (IM guest)' || row === 'team-fronted IM chat (guest)'

    it('disabledTools replaces the built-in default list', async () => {
      state.config.agent = { disabledTools: ['UserDisabledTool'] }
      const { disallowedTools } = await ROW_DRIVERS[row]()
      expect(disallowedTools).toContain('UserDisabledTool')
      if (policyAddsToDisallowed) return
      for (const tool of DEFAULT_DISABLED_TOOLS) expect(disallowedTools).not.toContain(tool)
    })

    it('never configured disabledTools means the built-in defaults', async () => {
      state.config.agent = {}
      const { disallowedTools } = await ROW_DRIVERS[row]()
      for (const tool of DEFAULT_DISABLED_TOOLS) expect(disallowedTools).toContain(tool)
    })

    it('legacy promptProfile cannot replace the shared Halo context', async () => {
      state.config.agent = { promptProfile: 'halo' }
      const halo = (await ROW_DRIVERS[row]()).systemPrompt
      state.config.agent = { promptProfile: 'official' }
      const official = (await ROW_DRIVERS[row]()).systemPrompt
      expect(official.split('\n\n---\n\n')[0]).toBe(halo.split('\n\n---\n\n')[0])
    })

    it('enableDigitalHumans: false removes halo-apps', async () => {
      state.config.agent = { enableDigitalHumans: false }
      expect((await ROW_DRIVERS[row]()).servers).not.toContain('halo-apps')
    })

    it('gates digital-human management by mounted servers without advertising it in the shared prompt', async () => {
      state.config.agent = { enableDigitalHumans: true }
      const on = await ROW_DRIVERS[row]()
      state.config.agent = { enableDigitalHumans: false }
      const off = await ROW_DRIVERS[row]()
      expect(on.servers.includes('halo-apps')).toBe(!NO_HALO_APPS_BY_DESIGN.has(row))
      expect(on.systemPrompt).not.toContain(DIGITAL_HUMANS_LINE)
      expect(off.servers).not.toContain('halo-apps')
      expect(off.systemPrompt).not.toContain(DIGITAL_HUMANS_LINE)
    })

    it('configDirMode decides the engine config directory', async () => {
      state.config.agent = { configDirMode: 'halo' }
      expect((await ROW_DRIVERS[row]()).configDir).toBe(state.haloConfigDir)
      state.config.agent = { configDirMode: 'cc' }
      expect((await ROW_DRIVERS[row]()).configDir).toBe(state.ccConfigDir)
    })
  })
})

describe('entry x conversation collaboration: halo-conversations', () => {
  const COLLAB = 'conversation-collab'
  const grant = (): void => { app.permissions = { granted: [COLLAB], denied: [] } as any }

  // Where the switch applies. Space chat has no switch: it is the user's own conversation
  // and follows the global setting only.
  const SWITCHED: readonly Row[] = ['digital human chat (owner)', 'automation run']
  // Someone else acting through the digital human, or a team channel: never, switch or not.
  const NEVER: readonly Row[] = [
    'digital human chat (IM guest)', 'team member', 'team member (disposable)', 'team-fronted IM chat (guest)',
  ]

  it('a scheduled run acts under its own sender key, never its digital human\'s default chat', async () => {
    grant()
    vi.mocked(createConversationInteropMcpServer).mockClear()
    await ROW_DRIVERS['automation run']()
    const scope = vi.mocked(createConversationInteropMcpServer).mock.calls.at(-1)![0] as { conversationId: string }
    expect(scope.conversationId).toMatch(/^app-run:app-1:/)
  })

  it.each(SWITCHED)('%s: off by default, mounted once the owner grants it', async (row) => {
    expect((await ROW_DRIVERS[row]()).servers).not.toContain('halo-conversations')
    grant()
    expect((await ROW_DRIVERS[row]()).servers).toContain('halo-conversations')
  })

  it.each(SWITCHED)('%s: an explicit denial wins over a grant', async (row) => {
    app.permissions = { granted: [COLLAB], denied: [COLLAB] } as any
    expect((await ROW_DRIVERS[row]()).servers).not.toContain('halo-conversations')
  })

  it.each(NEVER)('%s: never mounted, even when the owner granted it', async (row) => {
    grant()
    expect((await ROW_DRIVERS[row]()).servers).not.toContain('halo-conversations')
  })

  // Which of the owner's own DH sessions get it: the ones the conversation directory can route replies to.
  describe('digital human chat (owner) by session kind', () => {
    const serversAt = async (conversationId: string): Promise<string[]> => {
      grant()
      state.teamContext = null
      return (await lastSession(() => sendAppChatMessage(chatTurn({ conversationId })))).servers
    }

    it('default and local sessions mount it', async () => {
      expect(await serversAt(`app-chat:${app.id}`)).toContain('halo-conversations')
      expect(await serversAt(`app-chat:${app.id}:local:direct:abc`)).toContain('halo-conversations')
    })

    it('an IM or HTTP session of the owner does not, switch or not', async () => {
      expect(await serversAt(buildImSessionKey(app.id, 'wecom-bot', 'direct', 'owner-chat'))).not.toContain('halo-conversations')
      expect(await serversAt(buildImSessionKey(app.id, 'wecom-bot', 'group', 'owner-group'))).not.toContain('halo-conversations')
      expect(await serversAt(`app-chat:${app.id}:http:direct:s1`)).not.toContain('halo-conversations')
    })
  })

  it.each([...SWITCHED, 'space chat' as Row])('%s: the global master switch removes it', async (row) => {
    grant()
    state.config.agent = { enableConversationInterop: false }
    expect((await ROW_DRIVERS[row]()).servers).not.toContain('halo-conversations')
  })

  it.each([...SWITCHED, 'space chat' as Row])('%s: read-only mode keeps the server (its send tool is what goes)', async (row) => {
    grant()
    state.config.agent = { enableConversationSend: false }
    expect((await ROW_DRIVERS[row]()).servers).toContain('halo-conversations')
  })
})

/*
 * SUSPICIOUS cells — recorded above as they are today, NOT changed:
 *
 * - IM guest and `halo-apps`: app-chat mounts it for anyone who is not a
 *   disposable member; only the strict capability policy removes it for a
 *   guest. It is a policy outcome, not an entry decision.
 * - The system prompt names the halo config directory whatever `configDirMode`
 *   is; only the subprocess's CLAUDE_CONFIG_DIR follows it.
 */


describe('borrowed entry client discovery permissions', () => {
  it.each(['digital human chat (IM guest)', 'team-fronted IM chat (guest)'] as const)('%s captures the execution engine and model for its metadata gate', async row => {
    for (const [engineId, model, onDemand] of [
      ['halo', 'claude-sonnet-4-6', true], ['halo', 'glm-5.3-flash', false], ['anthropic', 'claude-sonnet-4-6', false],
    ] as const) {
      state.engineId = engineId
      state.selectedModel = model
      await ROW_DRIVERS[row]()
      const options = state.sessions.at(-1)!
      const control = { signal: new AbortController().signal }
      expect(await options.canUseTool('ToolSearch', { query: 'customer' }, control)).toMatchObject({ behavior: onDemand ? 'allow' : 'deny' })
      expect(await options.canUseTool('CallTool', { tool: 'Bash', arguments: '{}' }, control)).toMatchObject({ behavior: 'deny' })
    }
  })
})
