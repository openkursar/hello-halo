/**
 * Unit tests for apps/runtime/execute (executeRun) — decision branches only.
 *
 * executeRun orchestrates a headless automation run end-to-end. The real agent
 * SDK, memory, prompt-building side effects, IM registry and file IO are all
 * mocked; a fake session drives the SDK stream so the tests exercise ONLY the
 * run-lifecycle decisions:
 *
 *   - non-automation app → RunExecutionError (guard)
 *   - a successful result completes the run with or without a report
 *   - a failed result or premature end of stream fails the run without replay
 *   - stop of a silent run → engine interrupted, then closed, so the run ends
 *   - stream throws → mapped to error outcome with errorMessage recorded
 *
 * We assert on the returned AppRunResult and on store.completeRun, which is the
 * observable contract of the branch decisions.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as engineSelection from '../../../../src/main/apps/runtime/engine-selection'
import { prepareSdkObservation, setSdkFrameObserver } from '../../../../src/main/services/agent/sdk-frame-observer'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import type { UsageFact } from '../../../../src/main/services/usage/facts'

const { track } = vi.hoisted(() => ({ track: vi.fn() }))
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track },
}))

// ── Agent SDK + electron-touching dependencies (mirrors runtime.test.ts) ──
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  unstable_v2_createSession: vi.fn(),
  tool: vi.fn((opts: any) => ({ ...opts, _isTool: true })),
  createSdkMcpServer: vi.fn((opts: any) => ({ ...opts, _isMcpServer: true })),
}))

vi.mock('../../../../src/main/services/agent/helpers', () => ({
  getApiCredentialsForSelection: vi.fn().mockResolvedValue({
    baseUrl: 'https://api.test.com',
    apiKey: 'test-key',
    model: 'test-model',
    provider: 'anthropic',
  }),
  getHeadlessElectronPath: vi.fn().mockReturnValue('/usr/bin/electron'),
  getWorkingDir: vi.fn().mockReturnValue('/tmp/test-work'),
  getMcpServersForRequires: vi.fn().mockReturnValue({}),
}))

vi.mock('../../../../src/main/services/agent/sdk-config', () => ({
  resolveCredentialsForSdk: vi.fn().mockResolvedValue({
    anthropicBaseUrl: 'https://api.test.com',
    anthropicApiKey: 'test-key',
    sdkModel: 'test-model',
    displayModel: 'Test Model',
  }),
  // Faithful stand-in for the real env builder's auth-channel rule; the real
  // invariants are pinned in tests/unit/services/agent/delegated-auth.test.ts.
  buildSdkEnv: vi.fn((params: {
    anthropicApiKey: string
    anthropicBaseUrl: string
    delegatedRoutingHeader?: string
  }) => ({
    ANTHROPIC_BASE_URL: params.anthropicBaseUrl,
    ...(params.delegatedRoutingHeader
      ? { ANTHROPIC_CUSTOM_HEADERS: params.delegatedRoutingHeader }
      : { ANTHROPIC_API_KEY: params.anthropicApiKey }),
  })),
  // Echoes back the caller's `mcpServers` (built by execute.ts from declared
  // requires + always-on built-ins) instead of a fixed `{}` — that merge is
  // exactly what the MCP-wiring tests below observe.
  buildUserSessionSdkOptions: vi.fn((opts: { mcpServers?: Record<string, unknown>; engineId?: string }) => ({
    engineId: opts.engineId,
    model: 'test-model',
    cwd: '/tmp/test',
    maxTurns: 999,
    systemPrompt: '',
    mcpServers: opts.mcpServers ?? {},
  })),
  captureToolsetExecutionOptions: vi.fn((_options: unknown, engineId: string, servers: object) => ({
    engineId, collaborationEnabled: true, mcpServerNames: Object.keys(servers),
  })),
}))

vi.mock('../../../../src/main/foundation/config.service', () => ({
  getConfig: vi.fn().mockReturnValue({ agent: {}, notificationChannels: {} }),
  onAgentConfigChange: vi.fn(),
  onNetworkConfigChange: vi.fn(),
  onAiSourcesConfigChange: vi.fn(),
  resolveClaudeConfigDir: vi.fn().mockReturnValue('/tmp/cc-config'),
}))

vi.mock('../../../../src/main/apps/manager', () => ({
  getAppManager: vi.fn(() => ({ getApp: vi.fn(), getAppWorkDir: () => '/tmp/app-1' })),
}))
vi.mock('../../../../src/main/apps/runtime/execution-environment', () => ({
  resolveExecutionEnvironment: vi.fn(() => ({
    spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1',
  })),
  validateExecutionEnvironment: vi.fn(environment => environment),
  validateEnvironmentConnections: vi.fn(() => ({ changed: false, changedSpecIds: [] })),
  missingConnections: vi.fn(() => []),
}))

vi.mock('../../../../src/main/services/space.service', () => ({
  getSpace: vi.fn().mockReturnValue({ id: 'space-1', path: '/tmp/space-1' }),
  getSpaceDir: vi.fn().mockReturnValue('/tmp/space-1'),
}))

// The budget is tested on its own (session-budget.test.ts); here only its call matters.
vi.mock('../../../../src/main/apps/runtime/session-budget', () => ({ admitTransientSession: vi.fn() }))
vi.mock('../../../../src/main/services/ai-browser', () => ({
  createAIBrowserMcpServer: vi.fn().mockReturnValue({ name: 'ai-browser', _isMcpServer: true }),
  createScopedBrowserContext: vi.fn(() => ({ destroy: vi.fn() })),
}))

vi.mock('../../../../src/main/services/ai-terminal', () => ({
  createTerminalMcpServer: vi.fn().mockReturnValue({ name: 'ai-terminal', _isMcpServer: true }),
  getGlobalTerminalContext: vi.fn(),
  isTerminalAvailable: vi.fn().mockReturnValue(false),
}))

vi.mock('../../../../src/main/services/web-search', () => ({
  createWebSearchMcpServer: vi.fn().mockReturnValue({ name: 'web-search', _isMcpServer: true }),
}))

vi.mock('../../../../src/main/services/ocr', () => ({
  createOcrMcpServer: vi.fn().mockReturnValue({ name: 'ocr', _isMcpServer: true }),
}))
vi.mock('../../../../src/main/services/official-docs-mcp', () => ({
  createOfficialDocsSession: vi.fn(() => ({
    server: { name: 'halo-docs', _isMcpServer: true },
    guideConsulted: () => false,
  })),
}))

vi.mock('../../../../src/main/apps/runtime/mail-accounts', () => ({
  organizationMailboxSignIn: () => undefined,
  calendarOffered: () => false,
  listMailAccounts: async () => [],
  mailAccountSource: () => ({ list: async () => [], setupHint: '' }),
}))
vi.mock('../../../../src/main/services/email-mcp', () => ({
  createEmailMcpServer: vi.fn().mockReturnValue(null),
}))

vi.mock('../../../../src/main/services/agent/session-manager', () => ({
  acquireV2Session: vi.fn(),
  createSessionState: vi.fn((spaceId: string, conversationId: string, abortController: AbortController) => ({
    spaceId, conversationId, abortController, thoughts: [],
  })),
  registerActiveSession: vi.fn(),
  unregisterActiveSession: vi.fn(),
  closeV2Session: vi.fn(),
  getRunningConsumerIds: () => [],
  isSessionBusy: () => false,
}))
vi.mock('../../../../src/main/apps/runtime/app-chat-sink', () => ({
  getConversationsWithActiveRound: () => [],
}))

// Keep the public surface limited to the runtime's references and session lifecycle.
vi.mock('../../../../src/main/services/agent', async () => ({
  ...(await import('../../../../src/main/services/agent/sdk-config')),
  ...(await import('../../../../src/main/services/agent/resolved-sdk')),
  ...(await vi.importActual('../../../../src/main/services/agent/engine-handoff')),
  ...(await vi.importActual('../../../../src/main/services/agent/sdk-frame-observer')),
  ...(await import('../../../../src/main/services/agent/execution')),
  ...(await vi.importActual('../../../../src/main/services/agent/working-dir')),
  waitForSessionCleanup: vi.fn((await vi.importActual<typeof import('../../../../src/main/services/agent/space-maintenance')>(
    '../../../../src/main/services/agent/space-maintenance',
  )).waitForSessionCleanup),
  ensureEngineAvailable: vi.fn(async () => {}),
  getLegacyEngine: () => 'halo',
  resolveHistoricalEngine: (engine: string) => engine,
  hasLiveTurn: () => false,
  resolveDefaultEngine: async () => 'halo',
  toEngineSystemPrompt: (prompt: string) => prompt,
  formatReferencesBlock: (await vi.importActual<typeof import('../../../../src/main/services/agent/references')>(
    '../../../../src/main/services/agent/references',
  )).formatReferencesBlock,
  explainEngineError: (await vi.importActual<typeof import('../../../../src/main/services/agent/local-connection')>(
    '../../../../src/main/services/agent/local-connection',
  )).explainEngineError,
  ...(await import('../../../../src/main/services/agent/session-manager')),
  getSessionEngineId: () => undefined,
  orgConversationKey: (spaceId: string, id: string) => `${spaceId}:${id}`,
  prepareOrgReminder: () => ({ context: '', delivered: () => undefined }),
}))

// Every run holds Operate Halo; its server is built by its own module and tested there.
vi.mock('../../../../src/main/services/api-ref', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/main/services/api-ref')>()),
  createApiRefMcpServer: () => ({ _isMcpServer: true, name: 'halo-api-ref' }),
}))

// The fake session used by createSession — swapped per test via nextSession.
let nextSession: FakeSession
vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({
  createSession: vi.fn(async () => nextSession),
  query: vi.fn(),
  getActiveEngine: () => null,
  getEngineCapabilities: () => ({ features: { interrupt: true } }),
}))

// The memory lifecycle is exercised by its own tests; here only its wiring.
vi.mock('../../../../src/main/apps/runtime/turn/memory-lifecycle', () => ({
  prepareMemoryForTurn: vi.fn().mockResolvedValue({
    snapshot: { exists: false, totalLines: 0, sizeBytes: 0, headers: [] },
    runTimestamp: '2026-08-30-1000',
  }),
  finalizeMemoryAfterTurn: vi.fn().mockResolvedValue(undefined),
  memoryPromptOptions: vi.fn().mockReturnValue({}),
  loadSpaceTopicsForTurn: vi.fn().mockResolvedValue(null),
  appMemoryGuard: vi.fn().mockReturnValue({ writable: [], readOnly: [], label: 'test' }),
  appMemorySettings: vi.fn().mockReturnValue({ enabled: true, autoConsolidate: true, cadence: 'diligent' }),
}))

vi.mock('../../../../src/main/apps/runtime/memory-control', () => ({
  appConsolidationInputs: vi.fn((app: { spec: { name: string } }) => ({ appName: app.spec.name })),
}))

// Captures the escalation callback so a test can raise one mid-stream, the way
// the real tool handler does from inside the turn.
let raiseEscalation: ((entryId: string) => void) | undefined
let reportContext: { canComplete?: () => boolean } | undefined
vi.mock('../../../../src/main/apps/runtime/report-tool', () => ({
  createReportToolServer: vi.fn((_store: unknown, _ctx: unknown, onEscalation?: (id: string) => void) => {
    reportContext = _ctx as { canComplete?: () => boolean }
    raiseEscalation = onEscalation
    return { name: 'halo-report', _isMcpServer: true }
  }),
}))

vi.mock('../../../../src/main/apps/runtime/notify-tool', () => ({
  createNotifyToolServer: vi.fn().mockReturnValue({ name: 'halo-notify', _isMcpServer: true }),
}))

// Stubbed so the real helper's transitive notify-channels → logging import
// (which needs a fuller config.service mock) stays out of this orchestration test.
vi.mock('../../../../src/main/apps/runtime/notify-availability', () => ({
  resolveNotifyAvailability: vi.fn().mockReturnValue({
    channelsConfigured: false,
    imContactsAvailable: false,
    notifyBotAvailable: false,
    anyNotifyToolAvailable: false,
  }),
}))

vi.mock('../../../../src/main/apps/runtime/file-export-gate', () => ({
  FileExportGate: vi.fn().mockImplementation(() => ({})),
}))

vi.mock('../../../../src/main/apps/runtime/im-session-registry', () => ({
  getImSessionRegistry: vi.fn().mockReturnValue(null),
}))

vi.mock('../../../../src/main/apps/runtime/im-auto-sync', () => ({
  autoSyncRunResult: vi.fn().mockResolvedValue({}),
}))

vi.mock('../../../../src/main/apps/runtime/session-store', () => ({
  saveChatEngineRouting: (_space: string, _app: string, _run: string, engineId: string, state: any = {}) => state.sessionId || state.binding || state.routingEngine ? state : { routingEngine: engineId },
  loadChatEngineState: vi.fn(() => ({})),
  saveChatEngineBinding: vi.fn(() => true),
  resolveTranscriptPath: () => undefined,
  readChatHandoffHistory: () => ({ messages: [], truncated: false }),
  openSessionWriter: vi.fn(() => ({
    writeTrigger: vi.fn(),
    writeEvent: vi.fn(),
  })),
}))

vi.mock('../../../../src/main/apps/runtime/active-runs', () => ({
  registerActiveRun: vi.fn(),
  unregisterActiveRun: vi.fn(),
  notifyActiveRunReady: vi.fn(),
  listActiveRuns: vi.fn(() => []),
}))

// Keep prompt building cheap and side-effect-free.
vi.mock('../../../../src/main/apps/runtime/prompt', () => ({
  buildAppSystemPrompt: vi.fn().mockReturnValue('SYSTEM PROMPT'),
  buildInitialMessage: vi.fn().mockReturnValue('INITIAL MESSAGE'),
  buildEscalationResumeMessage: vi.fn().mockReturnValue('ESCALATION RESUME'),
}))

import { autoSyncRunResult } from '../../../../src/main/apps/runtime/im-auto-sync'
import { executeRun } from '../../../../src/main/apps/runtime/execute'
import { registerAppBridge } from '../../../../src/main/services/app-bridge'
import type { ExecutionWorkHost } from '../../../../src/main/services/agent'
import { ENGINE_STOP_GRACE_MS } from '../../../../src/main/services/agent/execution'
import { finalizeMemoryAfterTurn, prepareMemoryForTurn, loadSpaceTopicsForTurn, appMemorySettings } from '../../../../src/main/apps/runtime/turn/memory-lifecycle'
import { generatePromptInstructions } from '../../../../src/main/platform/memory'
import { buildAppSystemPrompt, buildInitialMessage } from '../../../../src/main/apps/runtime/prompt'
import { RunExecutionError } from '../../../../src/main/apps/runtime/errors'
import { query as agentSdkQuery, createSession } from '../../../../src/main/services/agent/resolved-sdk'
import { getApiCredentialsForSelection, getMcpServersForRequires } from '../../../../src/main/services/agent/helpers'
import { resolveCredentialsForSdk, buildUserSessionSdkOptions } from '../../../../src/main/services/agent/sdk-config'
import {
  acquireV2Session,
  createSessionState,
  registerActiveSession,
  unregisterActiveSession,
  closeV2Session,
} from '../../../../src/main/services/agent/session-manager'
import { getAppManager } from '../../../../src/main/apps/manager'
import { missingConnections, resolveExecutionEnvironment, validateExecutionEnvironment, validateEnvironmentConnections } from '../../../../src/main/apps/runtime/execution-environment'
import { WORKSPACE_NOTICE_TEXT } from '../../../../src/shared/transcript'
import { WorkingDirectoryUnavailableError } from '../../../../src/main/services/agent'
import { openSessionWriter, loadChatEngineState, saveChatEngineBinding } from '../../../../src/main/apps/runtime/session-store'
import { ensureEngineAvailable, waitForSessionCleanup } from '../../../../src/main/services/agent'
import { createScopedBrowserContext } from '../../../../src/main/services/ai-browser'
import { registerActiveRun } from '../../../../src/main/apps/runtime/active-runs'

// ============================================
// Fakes
// ============================================

type SdkMessage = Record<string, unknown>

/** A fake V2 session whose stream() yields a scripted (or throwing) message list. */
class FakeSession {
  send = vi.fn()
  close = vi.fn()
  private readonly script: SdkMessage[]
  private readonly throwOnStream: Error | null
  private readonly onYield: ((message: SdkMessage) => void) | null
  streamCalls = 0
  /** Messages actually handed to the consumer — a cut turn leaves some unread. */
  yielded: SdkMessage[] = []

  constructor(opts: {
    script?: SdkMessage[]
    throwOnStream?: Error | null
    /** Runs after each message is yielded, for side effects a tool would have. */
    onYield?: (message: SdkMessage) => void
  } = {}) {
    this.script = opts.script ?? []
    this.throwOnStream = opts.throwOnStream ?? null
    this.onYield = opts.onYield ?? null
  }

  stream(): AsyncGenerator<SdkMessage> {
    this.streamCalls++
    const script = this.streamCalls === 1 ? this.script : []
    const throwOnStream = this.throwOnStream
    const onYield = this.onYield
    const yielded = this.yielded
    return (async function* () {
      if (throwOnStream) throw throwOnStream
      for (const m of script) {
        yielded.push(m)
        yield m
        onYield?.(m)
      }
    })()
  }
}

const closeManagedSession = vi.fn()
const releaseManagedSession = vi.fn()

function managedLease(session: FakeSession) {
  closeManagedSession.mockImplementation(() => session.close())
  return { session, isCurrent: true, isUsable: true, onRetired: () => () => {}, send: session.send, close: closeManagedSession, release: releaseManagedSession }
}

function makeApp(overrides: Record<string, unknown> = {}) {
  return {
    id: 'app-1',
    spaceId: 'space-1',
    spec: {
      type: 'automation',
      name: 'Test App',
      config_schema: [],
      permissions: [],
      requires: {},
    },
    permissions: { granted: [], denied: [] },
    userConfig: {},
    userOverrides: {},
    ...overrides,
  } as any
}

function makeStore() {
  return {
    getRun: vi.fn(),
    getEntry: vi.fn(),
    pinRunEnvironment: vi.fn(),
    replaceRunEnvironment: vi.fn(),
    insertRun: vi.fn(),
    completeRun: vi.fn(),
    wasRunStopped: vi.fn(() => false),
    updateRunSessionId: vi.fn(),
    insertEntry: vi.fn(),
  } as any
}

function makeMemory() {
  return {
    getPromptInstructions: vi.fn(generatePromptInstructions),
    saveSessionSummary: vi.fn().mockResolvedValue(undefined),
  } as any
}

function assistantReport(): SdkMessage {
  return {
    type: 'assistant',
    message: {
      content: [
        { type: 'text', text: 'All done.' },
        { type: 'tool_use', name: 'mcp__halo-report__report_to_user', input: {} },
      ],
    },
  }
}

function assistantCall(id: string, text = 'working', model?: string): SdkMessage {
  return {
    type: 'assistant',
    message: {
      id,
      ...(model ? { model } : {}),
      usage: { input_tokens: 10, output_tokens: 2 },
      content: [{ type: 'text', text }],
    },
  }
}

function assistantReportOn(id: string): SdkMessage {
  return {
    type: 'assistant',
    message: {
      id,
      content: [
        { type: 'text', text: 'All done.' },
        { type: 'tool_use', name: 'mcp__halo-report__report_to_user', input: {} },
      ],
    },
  }
}

const resultOk: SdkMessage = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'done',
  session_id: 's',
}

const resultError: SdkMessage = {
  type: 'result',
  subtype: 'error_during_execution',
  is_error: true,
  result: 'boom: detail',
  session_id: 's',
}

function systemInit(sessionId = 'cc-session-xyz'): SdkMessage {
  return { type: 'system', subtype: 'init', session_id: sessionId }
}

const replayStopped = 'Model stream interrupted after tool calls were committed; automatic replay was stopped. Completed tool results were preserved; the request was not replayed.'

const baseTrigger = {
  type: 'schedule' as const,
  description: 'scheduled tick',
}

// ============================================
// Tests
// ============================================

describe('executeRun — guards', () => {
  beforeEach(() => {
    nextSession = new FakeSession()
  })

  it('records an unusable pinned account as a run failure before any model call', async () => {
    vi.mocked(createSession).mockClear()
    vi.mocked(getApiCredentialsForSelection).mockRejectedValueOnce(new Error('OAuth token expired or invalid. Please login again.'))
    const store = makeStore()
    const overrides = { modelSourceId: 'signed-out', modelId: 'old-model' }
    const result = await executeRun({
      app: makeApp({ userOverrides: overrides }),
      trigger: baseTrigger, store, memory: makeMemory(),
    })
    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toContain('login again')
    expect(getApiCredentialsForSelection).toHaveBeenCalledWith(expect.objectContaining(overrides))
    expect(createSession).not.toHaveBeenCalled()
    expect(store.completeRun).toHaveBeenCalledWith(result.runId, expect.objectContaining({ status: 'error' }))
  })

  it('throws RunExecutionError for a non-automation app', async () => {
    const app = makeApp({ spec: { type: 'mcp', name: 'x' } })
    await expect(
      executeRun({ app, trigger: baseTrigger, store: makeStore(), memory: makeMemory() }),
    ).rejects.toBeInstanceOf(RunExecutionError)
  })
})

describe('executeRun — environment preparation', () => {
  beforeEach(() => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    vi.mocked(createSession).mockClear()
    vi.mocked(acquireV2Session).mockClear()
    vi.mocked(getApiCredentialsForSelection).mockClear()
    vi.mocked(finalizeMemoryAfterTurn).mockClear()
    vi.mocked(openSessionWriter).mockClear()
  })

  it('records a workspace resolution failure as a failed run and activity before any model or memory work', async () => {
    vi.mocked(resolveExecutionEnvironment).mockImplementationOnce(() => { throw new Error('Work space is unavailable for app app-1') })
    const store = makeStore()
    const onRunStarted = vi.fn()
    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory(), onRunStarted })

    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toBe('Work space is unavailable for app app-1')
    expect(store.insertRun).toHaveBeenCalledWith(expect.objectContaining({ runId: result.runId, status: 'running' }))
    expect(store.completeRun).toHaveBeenCalledWith(result.runId, expect.objectContaining({ status: 'error', errorMessage: result.errorMessage }))
    expect(store.insertEntry).toHaveBeenCalledWith(expect.objectContaining({
      runId: result.runId, type: 'run_error', content: expect.objectContaining({ error: result.errorMessage }),
    }))
    expect(store.insertRun.mock.invocationCallOrder[0]).toBeLessThan(store.completeRun.mock.invocationCallOrder[0])
    expect(onRunStarted).toHaveBeenCalledWith(expect.objectContaining({ runId: result.runId, isResuming: false }))
    expect(getApiCredentialsForSelection).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
    expect(acquireV2Session).not.toHaveBeenCalled()
    expect(openSessionWriter).not.toHaveBeenCalled()
    expect(finalizeMemoryAfterTurn).not.toHaveBeenCalled()
  })

  it('records a missing working directory without creating a replacement native session', async () => {
    vi.mocked(validateExecutionEnvironment).mockImplementationOnce(() => { throw new WorkingDirectoryUnavailableError('/missing-work', 'space-1') })
    const store = makeStore()
    const emitEntry = vi.fn()
    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory(), emitEntry })

    expect(result.outcome).toBe('error')
    expect(store.insertRun).toHaveBeenCalledWith(expect.objectContaining({ runId: result.runId, environment: expect.objectContaining({ spaceId: 'space-1' }) }))
    expect(store.completeRun).toHaveBeenCalledWith(result.runId, expect.objectContaining({ status: 'error' }))
    expect(emitEntry).toHaveBeenCalledWith(expect.objectContaining({ runId: result.runId, type: 'run_error', content: expect.objectContaining({ error: result.errorMessage }) }))
    expect(getApiCredentialsForSelection).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
    expect(acquireV2Session).not.toHaveBeenCalled()
    expect(openSessionWriter).not.toHaveBeenCalled()
  })

  it.each(['continue_followup', 'escalation_followup'] as const)('%s recovers through the current installed person while retaining the original run and native session', async type => {
    const current = makeApp({ spaceId: 'current-space' })
    const manager = { getApp: vi.fn(() => current), getAppWorkDir: vi.fn(() => '/current-memory') }
    vi.mocked(getAppManager).mockReturnValueOnce(manager as never)
    const previous = { spaceId: 'deleted-space', spacePath: '/deleted-storage', workDir: '/deleted-work', memoryDir: '/deleted-memory' }
    const recovered = { spaceId: 'current-space', spacePath: '/current-storage', workDir: '/current-work', memoryDir: '/current-memory' }
    vi.mocked(validateExecutionEnvironment).mockImplementationOnce((environment, recovery) => {
      expect(environment).toBe(previous)
      expect(recovery).toMatchObject({ app: current, manager })
      recovery?.onRecovered?.(recovered)
      return recovered
    })
    vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
    const store = makeStore()
    store.getRun.mockReturnValue({ environment: previous, sessionId: 'original-native' })
    const trigger = type === 'continue_followup'
      ? { type, description: 'Continue', continue: { sessionId: 'original-native' } }
      : { type, description: 'Answer', escalation: { sessionId: 'original-native', originalQuestion: 'Proceed?', userResponse: { ts: 1, text: 'yes' } } }
    const result = await executeRun({ app: makeApp({ spaceId: 'stale-default-space' }), trigger, store, memory: makeMemory(), existingRunId: 'original-run', existingSessionKey: 'original-thread' })

    expect(result.outcome).toBe('useful')
    expect(result.runId).toBe('original-run')
    expect(result.sessionKey).toBe('original-thread')
    expect(manager.getApp).toHaveBeenCalledWith('app-1')
    expect(store.replaceRunEnvironment).toHaveBeenCalledWith('original-run', recovered)
    expect(vi.mocked(acquireV2Session).mock.calls[0].slice(0, 5)).toEqual(['current-space', 'original-thread', expect.any(Object), 'original-native', '/current-work'])
    expect(openSessionWriter).toHaveBeenCalledWith('/current-storage', 'app-1', 'original-run')
    expect(store.insertRun).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
  })
})

describe('executeRun — environment changes', () => {
  beforeEach(() => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    vi.mocked(openSessionWriter).mockClear()
  })

  it.each(['changed', 'legacy pending'] as const)('continues without a transcript notice for a %s connection', async state => {
    const environment = {
      spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1',
      mcpBindings: { docs: state === 'changed' ? 'original' : 'current' },
      ...(state === 'legacy pending' ? { pendingConnectionNotice: true } : {}),
    }
    vi.mocked(resolveExecutionEnvironment).mockReturnValueOnce(environment)
    if (state === 'changed') {
      vi.mocked(validateEnvironmentConnections).mockImplementationOnce(current => {
        current.mcpBindings = { docs: 'current' }
        return { changed: true, changedSpecIds: ['docs'] }
      })
    }
    const writeTrigger = vi.fn()
    vi.mocked(openSessionWriter).mockReturnValueOnce({ writeTrigger, writeEvent: vi.fn() } as never)
    const store = makeStore()

    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory() })

    expect(result.outcome).toBe('useful')
    expect(writeTrigger.mock.calls.map(call => call[0])).toEqual(['INITIAL MESSAGE'])
    if (state === 'changed') {
      expect(store.replaceRunEnvironment.mock.calls).toEqual([[result.runId, { ...environment, mcpBindings: { docs: 'current' } }]])
    } else {
      expect(store.replaceRunEnvironment).not.toHaveBeenCalled()
    }
    expect(nextSession.send).toHaveBeenCalledWith('INITIAL MESSAGE')
  })

  it.each(['deleted', 'missing'] as const)('records a %s workspace notice once, tells the model and clears it after persistence', async kind => {
    const environment = { spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1', pendingWorkspaceNotice: { kind } }
    vi.mocked(resolveExecutionEnvironment).mockReturnValueOnce(environment)
    const writeTrigger = vi.fn((..._args: unknown[]) => ({ timestamp: '2026-11-17T00:00:00.000Z', inputId: 'workspace-notice' }))
    vi.mocked(openSessionWriter).mockReturnValueOnce({ writeTrigger, writeEvent: vi.fn() } as never)
    const saved: unknown[] = []
    const store = makeStore()
    store.replaceRunEnvironment.mockImplementation((_id: string, value: object) => saved.push({ ...value }))

    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory() })

    expect(result.outcome).toBe('useful')
    expect(writeTrigger.mock.calls[0]).toEqual([WORKSPACE_NOTICE_TEXT[kind], undefined, undefined, { source: 'workspace-notice' }])
    expect(writeTrigger.mock.calls[1][0]).toBe('INITIAL MESSAGE')
    expect(environment).not.toHaveProperty('pendingWorkspaceNotice')
    expect(saved.at(-1)).not.toHaveProperty('pendingWorkspaceNotice')
    const sent = String(nextSession.send.mock.calls[0][0])
    expect(sent.startsWith('[Workspace changed]\n')).toBe(true)
    expect(sent.endsWith('\n\nINITIAL MESSAGE')).toBe(true)
  })

  it('leaves workspace model context pending when a continued run sends a slash command', async () => {
    const environment = { spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1', pendingWorkspaceNotice: { kind: 'deleted' as const } }
    const store = makeStore()
    store.getRun.mockReturnValue({ environment })
    vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
    const writeTrigger = vi.fn(() => ({ timestamp: 'now', inputId: 'workspace-notice' }))
    vi.mocked(openSessionWriter).mockReturnValueOnce({ writeTrigger, writeEvent: vi.fn() } as never)
    await executeRun({ app: makeApp(), store, memory: makeMemory(), existingRunId: 'old-run', existingSessionKey: 'old-thread',
      trigger: { type: 'continue_followup', description: 'Continue', continue: { sessionId: 'original-native', userMessage: '/compact' } } })
    expect(nextSession.send).toHaveBeenCalledWith('/compact')
    expect(environment.pendingWorkspaceNotice).toEqual({ kind: 'deleted', recorded: true })
  })

})

describe('executeRun — per-person engines', () => {
  it.each(['halo', 'anthropic', 'codex', 'dsh'] as const)('uses %s for credentials, prompt and session creation', async engineId => {
    const prepare = vi.spyOn(engineSelection, 'prepareAppEngineSession')
    nextSession = new FakeSession({ script: [systemInit('engine-session'), assistantReport(), resultOk] })
    vi.mocked(createSession).mockClear()
    vi.mocked(resolveCredentialsForSdk).mockClear()
    vi.mocked(saveChatEngineBinding).mockClear()
    const result = await executeRun({ app: makeApp({ userOverrides: { engineId } }), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(result.outcome).toBe('useful')
    expect(resolveCredentialsForSdk).toHaveBeenCalledWith(expect.anything(), undefined, engineId)
    expect(vi.mocked(buildAppSystemPrompt).mock.calls.at(-1)?.[0]).not.toHaveProperty('engineId')
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ engineId }))
    expect(saveChatEngineBinding).toHaveBeenCalledWith('/tmp/space-1', 'app-1', result.runId, { version: 1, engineId, sessionId: 'engine-session' }, { routingEngine: engineId })
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ engineId, explicitEngine: true }))
    prepare.mockRestore()
  })

  it('fails an unavailable explicit engine before credentials or a replacement session', async () => {
    vi.mocked(createSession).mockClear()
    vi.mocked(getApiCredentialsForSelection).mockClear()
    vi.mocked(ensureEngineAvailable).mockRejectedValueOnce(new Error('Claude Code is unavailable'))
    const result = await executeRun({ app: makeApp({ userOverrides: { engineId: 'anthropic' } }), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toContain('Claude Code is unavailable')
    expect(createSession).not.toHaveBeenCalled()
    expect(getApiCredentialsForSelection).not.toHaveBeenCalled()
  })

  it('continues an existing task with its bound engine after the default changes', async () => {
    nextSession = new FakeSession({ script: [systemInit('saved-cc-session'), assistantReport(), resultOk] })
    vi.mocked(acquireV2Session).mockClear()
    vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
    vi.mocked(loadChatEngineState).mockReturnValueOnce({ sessionId: 'saved-cc-session', binding: { version: 1, engineId: 'anthropic', sessionId: 'saved-cc-session' } })
    const store = makeStore()
    store.getRun.mockReturnValue({ environment: { spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1' } })
    const result = await executeRun({ app: makeApp(), trigger: { type: 'continue_followup', description: 'Continue', continue: { sessionId: 'saved-cc-session' } }, existingRunId: 'old-run', existingSessionKey: 'old-thread', store, memory: makeMemory() })
    expect(result.outcome).toBe('useful')
    expect(vi.mocked(acquireV2Session).mock.calls[0].slice(0, 5)).toEqual(['space-1', 'old-thread', expect.objectContaining({ engineId: 'anthropic', strictNativeResume: true }), 'saved-cc-session', '/tmp/space-1'])
    expect(vi.mocked(acquireV2Session).mock.calls[0][9]).toMatchObject({ streamOwner: 'caller', recoverNativeSession: expect.any(Function) })
  })
})

describe('executeRun — browser pages', () => {
  it('opens the pages of a run started from the desktop where the user can watch them, under its run key', async () => {
    nextSession = new FakeSession({ script: [systemInit(), assistantReport(), resultOk] })
    vi.mocked(createScopedBrowserContext).mockClear()
    const result = await executeRun({
      app: makeApp(),
      trigger: { type: 'manual', description: 'run now', watchable: true },
      store: makeStore(),
      memory: makeMemory(),
    })
    expect(createScopedBrowserContext).toHaveBeenCalledWith({ liveView: { conversationId: `app-run:app-1:${result.runId}`, spaceId: 'space-1' } })
  })

  it('keeps the pages of every other run in the hidden host', async () => {
    nextSession = new FakeSession({ script: [systemInit(), assistantReport(), resultOk] })
    vi.mocked(createScopedBrowserContext).mockClear()
    await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(createScopedBrowserContext).toHaveBeenCalledWith(undefined)
  })
})

describe('executeRun — completion branches', () => {
  it('completes and syncs an ordinary answer without requesting a report', async () => {
    vi.mocked(autoSyncRunResult).mockClear()
    nextSession = new FakeSession({ script: [assistantCall('answer', 'All clear.'), resultOk] })
    const store = makeStore()
    const run = await executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory() })
    expect(nextSession.send).toHaveBeenCalledOnce()
    expect(run).toMatchObject({ outcome: 'useful', finalText: 'All clear.' })
    expect(store.completeRun).toHaveBeenCalledWith(run.runId, expect.objectContaining({ status: 'ok' }))
    expect(store.insertEntry).not.toHaveBeenCalled()
    expect(autoSyncRunResult).toHaveBeenCalledOnce()
    expect(autoSyncRunResult).toHaveBeenCalledWith(expect.objectContaining({ runId: run.runId, finalText: 'All clear.' }))
  })

  it('accepts a silent successful result without retrying or inventing activity', async () => {
    nextSession = new FakeSession({ script: [{ ...resultOk, result: '' }] })
    const store = makeStore()
    const run = await executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory() })
    expect(nextSession.send).toHaveBeenCalledOnce()
    expect(run.outcome).toBe('noop')
    expect(store.completeRun).toHaveBeenCalledWith(run.runId, expect.objectContaining({ status: 'ok' }))
    expect(store.insertEntry).not.toHaveBeenCalled()
  })

  it('completes ok/useful when the engine succeeds after report_to_user', async () => {
    nextSession = new FakeSession({ script: [systemInit(), assistantReport(), resultOk] })
    const store = makeStore()
    const result = await executeRun({
      app: makeApp(),
      trigger: baseTrigger,
      store,
      memory: makeMemory(),
    })

    expect(result.outcome).toBe('useful')
    expect(result.finalText).toContain('All done.')
    expect(store.completeRun).toHaveBeenCalledWith(
      result.runId,
      expect.objectContaining({ status: 'ok' }),
    )
    // CC session id captured from system init → persisted for resume.
    expect(store.updateRunSessionId).toHaveBeenCalledWith(result.runId, 'cc-session-xyz')
    expect(nextSession.close).toHaveBeenCalledTimes(1)
  })

  it('fails once on an explicit engine error without a report', async () => {
    vi.mocked(autoSyncRunResult).mockClear()
    nextSession = new FakeSession({
      script: [assistantCall('partial'), { type: 'result', is_error: true, result: 'model rate-limited' }],
    })
    const store = makeStore()
    const result = await executeRun({
      app: makeApp(),
      trigger: baseTrigger,
      store,
      memory: makeMemory(),
    })
    expect(result.outcome).toBe('error')
    expect(nextSession.send).toHaveBeenCalledOnce()
    expect(autoSyncRunResult).not.toHaveBeenCalled()
    // The SDK result text flows into both the DB completion and the returned
    // result, so downstream surfaces (updateLastRun, RunFinishedEvent) get it.
    expect(result.errorMessage).toBe('model rate-limited')
    expect(store.completeRun).toHaveBeenCalledWith(
      result.runId,
      expect.objectContaining({ status: 'error', errorMessage: 'model rate-limited' }),
    )
  })

  it('records a failed model request the engine told as an assistant message as the error, never as output', async () => {
    const reason = 'Anthropic API error (403): OAuth authentication is currently not allowed for this organization.'
    nextSession = new FakeSession({
      script: [
        assistantReport(),
        { type: 'assistant', error: 'authentication_failed', message: { model: '<synthetic>', content: [{ type: 'text', text: reason }] } },
        { type: 'result', subtype: 'error_during_execution', is_error: true, result: reason },
      ],
    })
    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toBe(reason)
    expect(result.finalText).toBe('All done.')
  })

  it('adds up what the model processed over the run, cache included, beside the input and output total', async () => {
    const usage = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
      type: 'result',
      usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite },
    })
    nextSession = new FakeSession()
    let cycle = 0
    Object.assign(nextSession, { hasPendingInput: () => cycle === 1 })
    vi.spyOn(nextSession, 'stream').mockImplementation(async function* () {
      cycle++
      // An accepted follow-up keeps the same execution open for a second turn.
      if (cycle === 1) yield usage(100, 50, 4000, 300)
      else { yield assistantReport(); yield usage(20, 30, 5000, 0) }
    })

    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })

    expect(result.outcome).toBe('useful')
    expect(result.tokenUsage).toEqual({ inputTokens: 120, outputTokens: 80, cacheReadTokens: 9000, cacheCreationTokens: 300 })
    // The stored figure keeps its meaning: input and output only.
    expect(result.tokensUsed).toBe(200)
  })

  it('explains a refused local connection in the run\'s error, with the program to allow', async () => {
    nextSession = new FakeSession({
      script: [assistantReport(), { type: 'result', is_error: true, result: 'API Error: Unable to connect to API (EACCES)' }],
    })

    const result = await executeRun({ app: makeApp({ userOverrides: { engineId: 'anthropic' } }), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })

    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toContain("Security software on this computer blocked Halo's internal connection")
    expect(result.errorMessage).toContain('allow this program to make local connections: /usr/bin/electron')
    expect(result.errorMessage).toContain('(engine error: API Error: Unable to connect to API (EACCES))')
  })

  it('leaves a failure entry with the reason when the engine fails after the run reported', async () => {
    vi.mocked(autoSyncRunResult).mockClear()
    nextSession = new FakeSession({
      script: [assistantReport(), { type: 'result', is_error: true, result: 'model rate-limited' }],
    })
    const emitEntry = vi.fn()

    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory(), emitEntry })

    expect(result.outcome).toBe('error')
    expect(nextSession.send).toHaveBeenCalledOnce()
    expect(autoSyncRunResult).not.toHaveBeenCalled()
    expect(emitEntry).toHaveBeenCalledOnce()
    expect(emitEntry).toHaveBeenCalledWith(expect.objectContaining({
      type: 'run_error',
      content: expect.objectContaining({
        summary: 'Run failed: model rate-limited',
        error: 'model rate-limited',
        status: 'error',
      }),
    }))
  })

  it('leaves a committed action stopped until the user explicitly continues the same run', async () => {
    nextSession = new FakeSession({ script: [systemInit('s'), { ...resultError, result: replayStopped }] })
    const store = makeStore()
    const app = makeApp()
    const run = await executeRun({ app, trigger: baseTrigger, store, memory: makeMemory() })
    expect(nextSession.send).toHaveBeenCalledOnce()
    expect(run).toMatchObject({ outcome: 'error', errorMessage: replayStopped })
    expect(store.updateRunSessionId).toHaveBeenCalledWith(run.runId, 's')

    nextSession = new FakeSession({ script: [systemInit('s'), assistantReport(), resultOk] })
    vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
    const resumed = await executeRun({
      app, store, memory: makeMemory(), existingRunId: run.runId, existingSessionKey: run.sessionKey,
      trigger: { type: 'continue_followup', description: 'Continue', continue: { sessionId: 's' } },
    })
    expect(nextSession.send.mock.calls).toEqual([['Continue.']])
    expect(resumed).toMatchObject({ runId: run.runId, outcome: 'useful' })
  })

  it('does not start a fresh turn when the engine exhausted recovery for a tool-use finish without a call', async () => {
    const reason = 'The model repeatedly returned no answer or tool call. Please try again or check the model server.'
    nextSession = new FakeSession({ script: [systemInit('s'), { ...resultError, result: reason, num_turns: 3 }] })
    const run = await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(nextSession.send).toHaveBeenCalledOnce()
    expect(run).toMatchObject({ outcome: 'error', errorMessage: reason })
  })

  it('accepts recovery from a tool error within the same turn', async () => {
    nextSession = new FakeSession({ script: [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'read', name: 'Read' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', is_error: true, content: 'File not found' }] } },
      assistantCall('answer', 'The file is missing.'),
      resultOk,
    ] })
    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(nextSession.send).toHaveBeenCalledOnce()
    expect(result.outcome).toBe('useful')
  })

  it('does not restart work after an engine integrity failure', async () => {
    const reason = 'The model response contained damaged stream data. Please retry.'
    nextSession = new FakeSession({ script: [{ ...resultError, result: reason }] })
    const emitEntry = vi.fn()
    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory(), emitEntry })
    expect(nextSession.send).toHaveBeenCalledOnce()
    expect(result).toMatchObject({ outcome: 'error', errorMessage: reason })
    expect(emitEntry).toHaveBeenCalledTimes(1)
    expect(emitEntry).toHaveBeenCalledWith(expect.objectContaining({
      type: 'run_error', content: expect.objectContaining({ status: 'error', error: reason }),
    }))
  })

  it.each([
    { kind: 'empty', script: [] },
    { kind: 'partial', script: [systemInit(), assistantCall('partial')] },
    { kind: 'reported', script: [assistantReport()] },
  ])('fails once when a $kind stream ends without a final result', async ({ script }) => {
    vi.mocked(autoSyncRunResult).mockClear()
    nextSession = new FakeSession({ script })
    const store = makeStore()
    const emitEntry = vi.fn()
    const result = await executeRun({
      app: makeApp(),
      trigger: baseTrigger,
      store,
      memory: makeMemory(),
      emitEntry,
    })

    expect(result.outcome).toBe('error')
    const reason = 'The engine stopped without a final result.'
    expect(result.errorMessage).toBe(reason)
    expect(nextSession.send).toHaveBeenCalledOnce()
    expect(nextSession.streamCalls).toBe(1)
    expect(autoSyncRunResult).not.toHaveBeenCalled()
    expect(store.completeRun).toHaveBeenCalledWith(result.runId, expect.objectContaining({ status: 'error', errorMessage: reason }))
    expect(emitEntry).toHaveBeenCalledOnce()
    expect(emitEntry).toHaveBeenCalledWith(expect.objectContaining({
      type: 'run_error', content: expect.objectContaining({ error: reason, summary: `Run failed: ${reason}` }),
    }))
  })
})

/** Registers a host for the work a run delegates; the run itself only ever sees its execution. */
function useWorkHost(host: ExecutionWorkHost | undefined) {
  registerAppBridge({
    getAppManager: () => null, createHaloAppsMcpServer: () => null, onMcpAppsChange: () => () => {},
    executionWork: host,
  })
}

describe('executeRun — collaborator failure cleanup', () => {
  afterEach(() => useWorkHost(undefined))

  it('stops descendants and includes their usage before publishing a parent execution error', async () => {
    let release!: () => void
    const stopped = new Promise<void>(resolve => { release = resolve })
    const close = vi.fn(async () => { await stopped })
    const tokens = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 11, cacheCreationTokens: 2 }
    useWorkHost({
      open: () => ({
        tools: { 'halo-team': { name: 'halo-team' } }, guidance: 'Delegate carefully.',
        hasPending: () => true, onChanged: () => ({ dispose() {} }),
        end: close, takeUsage: vi.fn().mockReturnValueOnce(tokens),
      }),
    })
    nextSession = new FakeSession({ throwOnStream: new Error('parent stream failed') })
    const store = makeStore()
    const finalize = vi.mocked(finalizeMemoryAfterTurn)
    finalize.mockClear()
    const pending = executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory() })
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(store.completeRun).not.toHaveBeenCalled()
    expect(finalize).not.toHaveBeenCalled()
    release()
    const result = await pending
    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toContain('parent stream failed')
    expect(result.tokensUsed).toBe(10)
    expect(result.tokenUsage).toEqual(tokens)
    expect(store.completeRun).toHaveBeenCalledWith(result.runId, expect.objectContaining({ tokensUsed: 10 }))
    expect(finalize).toHaveBeenCalled()
  })
})

describe('executeRun — work the run delegates', () => {
  afterEach(() => useWorkHost(undefined))

  function workHost(state: { pending: boolean; usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number } }) {
    const changed = new Set<() => void>()
    const requests: Parameters<ExecutionWorkHost['open']>[0][] = []
    const end = vi.fn(async () => {})
    useWorkHost({
      open: request => {
        requests.push(request)
        return {
          tools: { 'halo-team': { name: 'halo-team', _isMcpServer: true } }, guidance: 'Delegate carefully.',
          hasPending: () => state.pending,
          onChanged: listener => { changed.add(listener); return { dispose: () => { changed.delete(listener) } } },
          end, takeUsage: () => { const value = state.usage; state.usage = undefined; return value },
        }
      },
    })
    return { requests, end, settle: () => { state.pending = false; for (const listener of [...changed]) listener() } }
  }

  it('mounts what the execution offers and tells the model about it; a run without delegation gets neither', async () => {
    workHost({ pending: false })
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    const sdkOptions = vi.mocked(createSession).mock.calls.at(-1)![0] as { mcpServers: Record<string, unknown> }
    expect(sdkOptions.mcpServers).toHaveProperty('halo-team')
    expect(vi.mocked(buildAppSystemPrompt).mock.calls.at(-1)?.[0].collaborationGuide).toBe('Delegate carefully.')

    useWorkHost(undefined)
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(vi.mocked(createSession).mock.calls.at(-1)![0]).not.toHaveProperty('mcpServers.halo-team')
    expect(vi.mocked(buildAppSystemPrompt).mock.calls.at(-1)?.[0].collaborationGuide).toBeUndefined()
  })

  it('holds the run open while its work is unfinished and refuses a final report until it settles', async () => {
    const state = { pending: true }
    const host = workHost(state)
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    const store = makeStore()
    let done = false
    const running = executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory() }).then(result => { done = true; return result })
    await vi.waitFor(() => expect(nextSession.streamCalls).toBe(1))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(done).toBe(false)
    expect(store.completeRun).not.toHaveBeenCalled()
    expect(reportContext?.canComplete?.()).toBe(false)

    host.settle()
    const result = await running
    expect(reportContext?.canComplete?.()).toBe(true)
    expect(result.outcome).not.toBe('error')
    expect(host.end).toHaveBeenCalledOnce()
  })

  it('adds the work’s usage to the run’s exactly once, whether it ends cleanly or is stopped', async () => {
    const usage = { inputTokens: 40, outputTokens: 2, cacheReadTokens: 5, cacheCreationTokens: 1 }
    workHost({ pending: false, usage })
    nextSession = new FakeSession({
      script: [assistantReport(), { type: 'result', usage: { input_tokens: 10, output_tokens: 3 } }],
    })
    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(result.tokensUsed).toBe(55)
    expect(result.tokenUsage).toEqual({ inputTokens: 50, outputTokens: 5, cacheReadTokens: 5, cacheCreationTokens: 1 })
  })

  it('releases what it opened when the run fails before it has an engine session', async () => {
    const host = workHost({ pending: false })
    vi.mocked(buildUserSessionSdkOptions).mockImplementationOnce(() => { throw new Error('options unavailable') })
    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toContain('options unavailable')
    expect(host.requests).toHaveLength(1)
    expect(host.end).toHaveBeenCalledOnce()
  })

  it('stops what the run owns when it is stopped, and delegates with the run’s own principal and model', async () => {
    const host = workHost({ pending: true })
    nextSession = new FakeSession()
    vi.spyOn(nextSession, 'stream').mockImplementation(async function* () { yield systemInit() })
    const controller = new AbortController()
    const running = executeRun({ app: makeApp({ id: 'app-9' }), trigger: baseTrigger, store: makeStore(), memory: makeMemory(), abortSignal: controller.signal })
    await vi.waitFor(() => expect(nextSession.send).toHaveBeenCalled())
    controller.abort()
    await running
    expect(host.end).toHaveBeenCalledOnce()
    expect(host.requests[0].principal).toMatchObject({ appId: 'app-9', environment: { spaceId: 'space-1', workDir: '/tmp/space-1' } })
    expect(host.requests[0].modelSelection).toEqual({ modelSourceId: undefined, modelId: expect.any(String) })
  })
})

describe('executeRun — a run that asks the user', () => {
  /**
   * The run used to be asked, in the tool result, to stop after escalating —
   * and routinely kept working, acting on the very decision it had just said it
   * could not make alone. The stop is now the runtime's, and it lands only once
   * the question's tool call has its result: cutting earlier would leave a call
   * unanswered in the transcript the user's reply has to resume against.
   */
  it('does not bypass an earlier unanswered question when the latest parallel question was answered', async () => {
    const calls: SdkMessage = { type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'ask-1', name: 'mcp__halo-report__report_to_user' },
      { type: 'tool_use', id: 'ask-2', name: 'mcp__halo-report__report_to_user' },
    ] } }
    const toolResults: SdkMessage = { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'ask-1' }, { type: 'tool_result', tool_use_id: 'ask-2' },
    ] } }
    const unsafe: SdkMessage = { type: 'assistant', message: { content: [{ type: 'text', text: 'proceeding without the first answer' }] } }
    nextSession = new FakeSession({ script: [calls, toolResults, unsafe], onYield: message => {
      if (message === calls) { raiseEscalation?.('first-question'); raiseEscalation?.('latest-question') }
    } })
    const store = makeStore()
    store.getEntry.mockImplementation((id: string) => id === 'latest-question' ? { userResponse: { text: 'Approved' } } : {})
    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory() })
    expect(result).toMatchObject({ recordedStatus: 'waiting_user', outcome: 'useful' })
    expect(store.completeRun).toHaveBeenCalledWith(result.runId, expect.objectContaining({ status: result.recordedStatus }))
    expect(nextSession.yielded).not.toContain(unsafe)
  })

  it('reports accepted but unconsumed additions when an escalation safety cut ends the engine', async () => {
    const calls: SdkMessage = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'ask', name: 'mcp__halo-report__report_to_user' }] } }
    const result: SdkMessage = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ask' }] } }
    nextSession = new FakeSession({ script: [calls, result], onYield: message => { if (message === calls) raiseEscalation?.('new-question') } })
    Object.assign(nextSession, { hasPendingInput: () => true })
    const abandoned = vi.fn()
    const settle = vi.fn()
    await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory(), onPendingInputAbandoned: abandoned, observeUsage: () => settle })
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'awaiting', endedBy: 'internal_stop' }))
    expect(abandoned).toHaveBeenCalledOnce()
    expect(nextSession.streamCalls).toBe(1)
  })

  it('ends the run at the escalation instead of letting the model carry on', async () => {
    vi.mocked(autoSyncRunResult).mockClear()
    const askUser: SdkMessage = {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'call-1', name: 'mcp__halo-report__report_to_user' }] },
    }
    const askResult: SdkMessage = {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'call-1' }] },
    }
    const afterwards: SdkMessage = {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'carrying on anyway' }] },
    }

    raiseEscalation = undefined
    nextSession = new FakeSession({
      script: [systemInit(), askUser, askResult, afterwards],
      // The real tool handler fires this from inside the turn, between the
      // call and its result reaching the consumer.
      onYield: message => { if (message === askUser) raiseEscalation?.('entry-1') },
    })

    const store = makeStore()
    const result = await executeRun({
      app: makeApp(),
      trigger: baseTrigger,
      store,
      memory: makeMemory(),
    })

    expect(store.completeRun).toHaveBeenCalledWith(
      result.runId,
      expect.objectContaining({ status: 'waiting_user' }),
    )
    expect(result.outcome).toBe('useful')
    // Whatever the model said after asking is discarded, not reported.
    expect(nextSession.yielded).not.toContain(afterwards)
    expect(result.finalText ?? '').not.toContain('carrying on anyway')
    expect(autoSyncRunResult).not.toHaveBeenCalled()
    expect(nextSession.streamCalls).toBe(1)
  })
})

describe('executeRun — abort handling', () => {
  it('sends nothing when stopped before its first turn', async () => {
    const controller = new AbortController()
    controller.abort()
    const settled = vi.fn()
    const observeUsage = vi.fn(() => settled)
    nextSession = new FakeSession({ script: [] })
    const result = await executeRun({
      app: makeApp(),
      trigger: baseTrigger,
      store: makeStore(),
      memory: makeMemory(),
      abortSignal: controller.signal, observeUsage, usageStopReason: () => 'user_stop',
    })
    expect(observeUsage).toHaveBeenCalledWith(expect.objectContaining({ kind: 'execution_admitted', runId: result.runId, resumed: false }))
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'never_ran', endedBy: 'user_stop', reasonCode: 'stopped_before_send' }))

    expect(nextSession.send).not.toHaveBeenCalled()
    expect(nextSession.streamCalls).toBe(0)
    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toBe('This operation was aborted')
  })
})

/** An engine gone silent: nothing arrives until it is closed, and interrupting it does nothing. */
class SilentSession {
  send = vi.fn()
  interrupt = vi.fn(async () => {})
  close = vi.fn(() => this.end())
  private end!: () => void
  private readonly closed = new Promise<void>(resolve => { this.end = resolve })

  stream(): AsyncGenerator<SdkMessage> {
    const closed = this.closed
    return (async function* () {
      await closed
    })()
  }
}

describe('executeRun — stopping a run', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('ends a silent run: the engine is interrupted, then closed after the grace period', async () => {
    vi.mocked(autoSyncRunResult).mockClear()
    const session = new SilentSession()
    nextSession = session as unknown as FakeSession
    const controller = new AbortController()
    const emitEntry = vi.fn()
    const settled = vi.fn()
    const running = executeRun({
      app: makeApp(),
      trigger: baseTrigger,
      store: makeStore(),
      memory: makeMemory(),
      abortSignal: controller.signal,
      observeUsage: () => settled,
      usageStopReason: () => controller.signal.aborted ? 'user_stop' : undefined,
      emitEntry,
    })
    await vi.waitFor(() => expect(session.send).toHaveBeenCalled())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    controller.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(session.interrupt).toHaveBeenCalledTimes(1)
    expect(session.close).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(ENGINE_STOP_GRACE_MS)
    const result = await running

    expect(session.close).toHaveBeenCalled()
    expect(settled).toHaveBeenCalledTimes(1)
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'cancelled', endedBy: 'user_stop' }))
    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toBe('Stopped by user')
    expect(autoSyncRunResult).not.toHaveBeenCalled()
    const entry = emitEntry.mock.calls.at(-1)?.[0]
    expect(entry).toMatchObject({ type: 'run_error', content: { summary: 'Stopped by user', error: 'Stopped by user' } })
  })

  it('leaves the engine alone once the run has ended', async () => {
    nextSession = new FakeSession({ script: [systemInit(), assistantReport(), resultOk] })
    const interrupt = vi.fn()
    Object.assign(nextSession, { interrupt })
    const controller = new AbortController()
    const result = await executeRun({
      app: makeApp(),
      trigger: baseTrigger,
      store: makeStore(),
      memory: makeMemory(),
      abortSignal: controller.signal,
    })

    controller.abort()

    expect(result.outcome).toBe('useful')
    expect(interrupt).not.toHaveBeenCalled()
    // Closed once, by the run itself.
    expect(nextSession.close).toHaveBeenCalledTimes(1)
  })
})

describe('executeRun — tokens of a stopped or failed run', () => {
  const usageResult = (input: number, output: number, extra: SdkMessage = {}): SdkMessage => ({
    type: 'result',
    usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 },
    ...extra,
  })

  it.each([
    ['Operation was aborted', 'cancelled', 'user_stop'],
    ['Provider rejected the request', 'failed', 'error'],
  ])('counts the drained result and attributes its ending: %s', async (receipt, outcome, endedBy) => {
    const settle = vi.fn()
    let interrupted!: () => void
    const stopReached = new Promise<void>(resolve => { interrupted = resolve })
    nextSession = new FakeSession()
    Object.assign(nextSession, { interrupt: vi.fn(async () => interrupted()) })
    vi.spyOn(nextSession, 'stream').mockImplementation(async function* () {
      yield systemInit()
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Working on it' }] } }
      await stopReached
      yield { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }
      yield usageResult(300, 40, { subtype: 'error_during_execution', is_error: true, result: receipt, errors: [receipt] })
    })
    const store = makeStore()
    const controller = new AbortController()
    const running = executeRun({
      app: makeApp(), trigger: baseTrigger, store, memory: makeMemory(), abortSignal: controller.signal,
      observeUsage: () => settle, usageStopReason: () => controller.signal.aborted ? 'user_stop' : undefined,
    })
    await vi.waitFor(() => expect(nextSession.send).toHaveBeenCalled())

    controller.abort()
    const result = await running

    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ outcome, endedBy }))
    expect(result.tokensUsed).toBe(340)
    expect(result.tokenUsage).toEqual({ inputTokens: 300, outputTokens: 40, cacheReadTokens: 1000, cacheCreationTokens: 0 })
    expect(store.completeRun).toHaveBeenCalledWith(result.runId, expect.objectContaining({ tokensUsed: 340 }))
    // The stop ended it, not the model's error report.
    expect(result.errorMessage).toBe('Stopped by user')
  })

  it('keeps the tokens of the turns that finished when a later one fails with an exception', async () => {
    nextSession = new FakeSession()
    let cycle = 0
    Object.assign(nextSession, { hasPendingInput: () => cycle === 1 })
    vi.spyOn(nextSession, 'stream').mockImplementation(async function* () {
      cycle++
      if (cycle === 1) yield usageResult(100, 50)
      else throw new Error('transport exploded')
    })
    const store = makeStore()

    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory() })

    expect(result.outcome).toBe('error')
    expect(result.tokensUsed).toBe(150)
    expect(result.tokenUsage).toEqual({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheCreationTokens: 0 })
    expect(store.completeRun).toHaveBeenCalledWith(
      result.runId,
      expect.objectContaining({ status: 'error', tokensUsed: 150 }),
    )
  })
})

describe('executeRun — a declared connection is unusable', () => {
  it('does not start: no model call, a failed run whose entry names what to install or turn on', async () => {
    const missing = [{ id: 'docs', name: 'Team Docs', state: 'not_installed' as const }]
    vi.mocked(missingConnections).mockReturnValueOnce(missing)
    vi.mocked(createSession).mockClear()
    vi.mocked(getApiCredentialsForSelection).mockClear()
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    const store = makeStore()
    const emitEntry = vi.fn()

    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory(), emitEntry })

    expect(getApiCredentialsForSelection).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
    expect(nextSession.send).not.toHaveBeenCalled()
    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toContain('"Team Docs" (not installed)')
    expect(store.completeRun).toHaveBeenCalledWith(result.runId, expect.objectContaining({ status: 'error' }))
    const entry = emitEntry.mock.calls.at(-1)?.[0]
    expect(entry).toMatchObject({ type: 'run_error', content: { missingConnections: missing, status: 'error' } })
    expect(entry.content.error).toBeUndefined()
  })
})

describe('executeRun — stream failure mapping', () => {
  it('records an error outcome when the stream throws', async () => {
    nextSession = new FakeSession({ throwOnStream: new Error('transport exploded') })
    const store = makeStore()
    const emitEntry = vi.fn()
    const result = await executeRun({
      app: makeApp(),
      trigger: baseTrigger,
      store,
      memory: makeMemory(),
      emitEntry,
    })

    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toContain('transport exploded')
    expect(store.completeRun).toHaveBeenCalledWith(
      result.runId,
      expect.objectContaining({ status: 'error' }),
    )
    // Session still closed in finally.
    expect(nextSession.close).toHaveBeenCalledTimes(1)
  })
})

describe('executeRun — onRunStarted lifecycle hook', () => {
  it('fires onRunStarted once and swallows its errors', async () => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    const onRunStarted = vi.fn(() => {
      throw new Error('subscriber blew up')
    })
    await expect(
      executeRun({
        app: makeApp(),
        trigger: baseTrigger,
        store: makeStore(),
        memory: makeMemory(),
        onRunStarted,
      }),
    ).resolves.toBeDefined()
    expect(onRunStarted).toHaveBeenCalledTimes(1)
  })
})

describe('executeRun — MCP wiring', () => {
  beforeEach(() => {
    // File-wide default (see the sdk-config mock above); reasserted here so
    // this block's own override in the first test cannot leak into others.
    vi.mocked(getMcpServersForRequires).mockReturnValue({})
  })

  it('passes an app-declared MCP dependency through to the SDK session', async () => {
    const fakeMcpServer = { name: 'weather-mcp', _isMcpServer: true }
    vi.mocked(getMcpServersForRequires).mockReturnValue({ 'weather-mcp': fakeMcpServer })

    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    await executeRun({
      app: makeApp({
        spec: {
          type: 'automation',
          name: 'Test App',
          config_schema: [],
          permissions: [],
          requires: { mcps: ['weather-mcp'] },
        },
      }),
      trigger: baseTrigger,
      store: makeStore(),
      memory: makeMemory(),
    })

    expect(getMcpServersForRequires).toHaveBeenCalledWith(['weather-mcp'], 'space-1')
    const sdkOptions = vi.mocked(createSession).mock.calls[0][0] as { mcpServers: Record<string, unknown> }
    expect(sdkOptions.mcpServers).toEqual(expect.objectContaining({ 'weather-mcp': fakeMcpServer }))
  })

  it('still wires the built-in report and notification tools when the app declares no MCP requirement', async () => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    await executeRun({
      app: makeApp(),
      trigger: baseTrigger,
      store: makeStore(),
      memory: makeMemory(),
    })

    const sdkOptions = vi.mocked(createSession).mock.calls[0][0] as { mcpServers: Record<string, unknown> }
    expect(Object.keys(sdkOptions.mcpServers)).toEqual(
      expect.arrayContaining(['halo-report', 'halo-notify', 'web-search', 'ocr'])
    )
  })
})

describe('executeRun — web search switch', () => {
  it('runs without Halo web search and the engine\'s own search, but can still open a given page, when the owner switched it off', async () => {
    vi.mocked(createSession).mockClear()
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    await executeRun({
      app: makeApp({ permissions: { granted: [], denied: ['web-search'] } }),
      trigger: baseTrigger,
      store: makeStore(),
      memory: makeMemory(),
    })

    const sdkOptions = vi.mocked(createSession).mock.calls[0][0] as { mcpServers: Record<string, unknown>; disallowedTools?: string[] }
    expect(Object.keys(sdkOptions.mcpServers)).not.toContain('web-search')
    expect(Object.keys(sdkOptions.mcpServers)).toEqual(expect.arrayContaining(['halo-report', 'halo-notify', 'ocr']))
    expect(sdkOptions.disallowedTools).toEqual(expect.arrayContaining(['WebSearch']))
    expect(sdkOptions.disallowedTools).not.toContain('WebFetch')
  })

  it('keeps web search by default', async () => {
    vi.mocked(createSession).mockClear()
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })

    const sdkOptions = vi.mocked(createSession).mock.calls[0][0] as { mcpServers: Record<string, unknown>; disallowedTools?: string[] }
    expect(Object.keys(sdkOptions.mcpServers)).toContain('web-search')
    expect(sdkOptions.disallowedTools ?? []).not.toContain('WebFetch')
  })
})

describe('executeRun — thinking level', () => {
  async function runWith(userOverrides: Record<string, unknown>) {
    vi.mocked(createSession).mockClear()
    vi.mocked(resolveCredentialsForSdk).mockClear()
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    await executeRun({ app: makeApp({ userOverrides }), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    return {
      picked: vi.mocked(resolveCredentialsForSdk).mock.calls[0][1],
      options: vi.mocked(createSession).mock.calls[0][0] as Record<string, unknown>,
    }
  }

  it('runs at the digital human’s own level, as its chats do', async () => {
    const max = await runWith({ chatReasoningEffort: 'max' })
    expect(max.picked).toBe('max')
    expect(max.options).toMatchObject({ reasoningEffort: 'max', pickedReasoningEffort: 'max', effort: 'max' })

    // Off means a scheduled run does not think at all.
    const off = await runWith({ chatReasoningEffort: 'off' })
    expect(off.picked).toBe('off')
    expect(off.options.reasoningEffort).toBe('off')
    expect(off.options).not.toHaveProperty('effort')
    expect(off.options).not.toHaveProperty('maxThinkingTokens')
  })

  it('keeps the model’s configured effort when the digital human has no level of its own', async () => {
    const unset = await runWith({})

    expect(unset.picked).toBeUndefined()
    expect(unset.options).not.toHaveProperty('pickedReasoningEffort')
    expect(unset.options.reasoningEffort).not.toBe('off')
  })
})

describe('executeRun — memory', () => {
  beforeEach(() => {
    vi.mocked(prepareMemoryForTurn).mockClear()
    vi.mocked(loadSpaceTopicsForTurn).mockClear()
    vi.mocked(appMemorySettings).mockReturnValue({ enabled: true, autoConsolidate: true, cadence: 'diligent' })
  })

  it('opens a fresh run with one signed heading and puts paths and authorship in the standing prompt', async () => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    const memory = makeMemory()
    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory })
    const authorTag = `schedule#${result.runId.replace(/-/g, '').slice(0, 4)}`
    expect(prepareMemoryForTurn).toHaveBeenCalledTimes(1)
    expect(prepareMemoryForTurn).toHaveBeenCalledWith(expect.any(Object), { byLabel: authorTag })
    expect(memory.getPromptInstructions).toHaveBeenCalledWith('run', expect.objectContaining({ authorTag, layout: expect.any(Object) }))
    expect(vi.mocked(buildAppSystemPrompt).mock.calls.at(-1)?.[0].memoryInstructions).toContain(authorTag)
    expect(vi.mocked(buildInitialMessage).mock.calls.at(-1)?.[0]).not.toHaveProperty('liveInstances')
    expect(vi.mocked(buildUserSessionSdkOptions).mock.calls.at(-1)?.[0].mcpServers).not.toHaveProperty('halo-memory')
  })

  it.each(['continue_followup', 'escalation_followup'] as const)('%s keeps the original run author and does not insert another heading', async type => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
    const store = makeStore()
    store.getRun.mockReturnValue({
      triggerType: 'schedule', environment: { spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1' },
    })
    const memory = makeMemory()
    const trigger = type === 'continue_followup'
      ? { type, description: 'Continue', continue: { sessionId: 'saved-sdk-session', userMessage: 'continue' } }
      : { type, description: 'Answer', escalation: { sessionId: 'saved-sdk-session', originalQuestion: 'Proceed?', userResponse: { ts: 1, text: 'yes' } } }
    const result = await executeRun({ app: makeApp(), trigger, store, memory, existingRunId: 'a1b2c3d4-0000-0000-0000-000000000000', existingSessionKey: 'original-thread' })
    expect(result.outcome).toBe('useful')
    expect(memory.getPromptInstructions).toHaveBeenCalledWith('run', expect.objectContaining({ authorTag: 'schedule#a1b2' }))
    expect(prepareMemoryForTurn).not.toHaveBeenCalled()
    expect(loadSpaceTopicsForTurn).not.toHaveBeenCalled()
    expect(nextSession.send.mock.calls.at(-1)?.[0]).not.toContain('## Memory')
  })

  it('with memory off builds no instructions, heading or snapshot', async () => {
    vi.mocked(appMemorySettings).mockReturnValueOnce({ enabled: false, autoConsolidate: true, cadence: 'diligent' })
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    const memory = makeMemory()
    await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory })
    expect(memory.getPromptInstructions).not.toHaveBeenCalled()
    expect(prepareMemoryForTurn).not.toHaveBeenCalled()
    expect(vi.mocked(buildInitialMessage).mock.calls.at(-1)?.[0].memorySnapshot).toBeNull()
    expect(vi.mocked(buildUserSessionSdkOptions).mock.calls.at(-1)?.[0].mcpServers).not.toHaveProperty('halo-memory')
  })

  it('records the run and requests consolidation after it, but never consolidates on the error path', async () => {
    vi.mocked(finalizeMemoryAfterTurn).mockClear()
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(finalizeMemoryAfterTurn).toHaveBeenCalledTimes(1)
    const [, , , inputs, opts] = vi.mocked(finalizeMemoryAfterTurn).mock.calls[0]
    expect(inputs.appName).toBe('Test App')
    expect(opts).toBeUndefined()

    vi.mocked(finalizeMemoryAfterTurn).mockClear()
    nextSession = new FakeSession({ throwOnStream: new Error('boom') } as any)
    await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    const errorCall = vi.mocked(finalizeMemoryAfterTurn).mock.calls.at(-1)
    expect(errorCall?.[4]).toEqual({ saveSessionSummary: true, consolidate: false })
  })

  it('holds the run\'s file tools to its memory boundaries', async () => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    vi.mocked(buildUserSessionSdkOptions).mockClear()
    await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    const params = vi.mocked(buildUserSessionSdkOptions).mock.calls[0][0] as unknown as Record<string, unknown>
    expect(params.memoryGuard).toEqual({ writable: [], readOnly: [], label: 'test' })
  })
})

describe('executeRun — managed follow-up lifecycle', () => {
  beforeEach(() => {
    vi.mocked(createSessionState).mockClear()
    vi.mocked(registerActiveSession).mockClear()
    vi.mocked(unregisterActiveSession).mockClear()
    vi.mocked(closeV2Session).mockClear()
    closeManagedSession.mockClear()
    releaseManagedSession.mockClear()
  })

  it.each(['continue_followup', 'escalation_followup'] as const)(
    '%s stays active through streaming, then releases through the manager without requesting a report',
    async type => {
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      nextSession = new FakeSession()
      vi.spyOn(nextSession, 'stream').mockImplementation(async function* () {
        expect(registerActiveSession).toHaveBeenCalledTimes(1)
        expect(unregisterActiveSession).not.toHaveBeenCalled()
        expect(releaseManagedSession).not.toHaveBeenCalled()
        expect(nextSession.close).not.toHaveBeenCalled()
        await held
        yield assistantCall('answer', 'Continued.')
        yield resultOk
      })
      vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
      const store = makeStore()
      store.getRun.mockReturnValue({ environment: {
        spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1',
      } })
      const trigger = type === 'continue_followup'
        ? { type, description: 'Continue', continue: { sessionId: 'saved-session' } }
        : { type, description: 'Answer', escalation: {
            sessionId: 'saved-session', originalQuestion: 'Proceed?', userResponse: { ts: 1, text: 'yes' },
          } }
      const pending = executeRun({
        app: makeApp(), trigger, store, memory: makeMemory(),
        existingRunId: 'old-run', existingSessionKey: 'old-thread',
      })
      await vi.waitFor(() => expect(nextSession.send).toHaveBeenCalledTimes(1))
      expect(createSessionState).toHaveBeenCalledWith('space-1', 'old-thread', expect.any(AbortController))
      expect(registerActiveSession).toHaveBeenCalledWith('old-thread', expect.objectContaining({
        spaceId: 'space-1', conversationId: 'old-thread', abortController: expect.any(AbortController),
      }))
      expect(nextSession.close).not.toHaveBeenCalled()
      release()
      expect((await pending).outcome).toBe('useful')
      expect(nextSession.send).toHaveBeenCalledOnce()
      expect(closeManagedSession).toHaveBeenCalledTimes(1)
      expect(releaseManagedSession).toHaveBeenCalledTimes(1)
      expect(closeV2Session).not.toHaveBeenCalled()
      expect(unregisterActiveSession).toHaveBeenCalledTimes(1)
      expect(unregisterActiveSession).toHaveBeenCalledWith('old-thread')
      expect(nextSession.close).toHaveBeenCalledTimes(1)
      expect(closeManagedSession.mock.invocationCallOrder[0]).toBeLessThan(
        releaseManagedSession.mock.invocationCallOrder[0],
      )
      expect(releaseManagedSession.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(unregisterActiveSession).mock.invocationCallOrder[0],
      )
    },
  )

  it.each(['stream-error', 'abort'] as const)('releases an active follow-up after %s', async outcome => {
    const abort = new AbortController()
    nextSession = new FakeSession({
      throwOnStream: outcome === 'stream-error' ? new Error('stream failed') : undefined,
      script: [assistantReport(), resultOk],
      onYield: () => { if (outcome === 'abort') abort.abort() },
    })
    vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
    const store = makeStore()
    store.getRun.mockReturnValue({ environment: {
      spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1',
    } })
    await executeRun({
      app: makeApp(), trigger: { type: 'continue_followup', description: 'Continue', continue: { sessionId: 'saved-session' } },
      store, memory: makeMemory(), abortSignal: abort.signal,
      existingRunId: 'old-run', existingSessionKey: 'old-thread',
    })
    expect(registerActiveSession).toHaveBeenCalledTimes(1)
    expect(closeManagedSession).toHaveBeenCalledTimes(1)
    expect(releaseManagedSession).toHaveBeenCalledTimes(1)
    expect(closeV2Session).not.toHaveBeenCalled()
    expect(unregisterActiveSession).toHaveBeenCalledTimes(1)
    expect(unregisterActiveSession).toHaveBeenCalledWith('old-thread')
    expect(nextSession.close).toHaveBeenCalledTimes(1)
  })

  it('stops a continued run through its lease and records it as stopped', async () => {
    const session = new SilentSession()
    nextSession = session as unknown as FakeSession
    vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
    const store = makeStore()
    store.getRun.mockReturnValue({ environment: {
      spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1',
    } })
    const controller = new AbortController()
    const running = executeRun({
      app: makeApp(), trigger: { type: 'continue_followup', description: 'Continue', continue: { sessionId: 'saved-session' } },
      store, memory: makeMemory(), abortSignal: controller.signal,
      existingRunId: 'old-run', existingSessionKey: 'old-thread',
    })
    await vi.waitFor(() => expect(session.send).toHaveBeenCalled())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      controller.abort()
      await vi.advanceTimersByTimeAsync(ENGINE_STOP_GRACE_MS)
      const result = await running

      expect(session.interrupt).toHaveBeenCalledTimes(1)
      // Closed once, through the manager, never behind its back.
      expect(closeManagedSession).toHaveBeenCalledTimes(1)
      expect(session.close).toHaveBeenCalledTimes(1)
      expect(releaseManagedSession).toHaveBeenCalledTimes(1)
      expect(unregisterActiveSession).toHaveBeenCalledWith('old-thread')
      expect(result.errorMessage).toBe('Stopped by user')
      expect(store.completeRun).toHaveBeenCalledWith('old-run', expect.objectContaining({
        status: 'error', errorMessage: 'Stopped by user',
      }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps fresh transient runs outside the managed-session registry', async () => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(registerActiveSession).not.toHaveBeenCalled()
    expect(unregisterActiveSession).not.toHaveBeenCalled()
    expect(closeV2Session).not.toHaveBeenCalled()
    expect(closeManagedSession).not.toHaveBeenCalled()
    expect(releaseManagedSession).not.toHaveBeenCalled()
    expect(nextSession.close).toHaveBeenCalledTimes(1)
  })
})

describe('executeRun — maintenance cancellation during preparation', () => {
  it.each(['continue_followup', 'escalation_followup', 'schedule'] as const)('%s stops after delayed credentials without waiting on session creation behind maintenance', async type => {
    let credentials!: (value: Awaited<ReturnType<typeof getApiCredentialsForSelection>>) => void
    vi.mocked(getApiCredentialsForSelection).mockImplementationOnce(() => new Promise(resolve => { credentials = resolve }))
    vi.mocked(acquireV2Session).mockClear()
    vi.mocked(createSession).mockClear()
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    const controller = new AbortController()
    const store = makeStore()
    store.getRun.mockReturnValue({ environment: { spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1' } })
    const trigger = type === 'continue_followup'
      ? { type, description: 'Continue', continue: { sessionId: 'original-native' } }
      : type === 'escalation_followup'
        ? { type, description: 'Answer', escalation: { sessionId: 'original-native', originalQuestion: 'Proceed?', userResponse: { ts: 1, text: 'yes' } } }
        : baseTrigger
    const running = executeRun({ app: makeApp(), store, memory: makeMemory(), trigger, abortSignal: controller.signal, ...(type === 'schedule' ? {} : { existingRunId: 'original-run', existingSessionKey: 'original-thread' }) })
    await vi.waitFor(() => expect(credentials).toBeTypeOf('function'))
    controller.abort(new Error('Workspace maintenance stopped this work'))
    credentials({ provider: 'anthropic', model: 'test-model', apiKey: 'test-key', baseUrl: 'https://api.test.com' } as never)

    const result = await running

    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toBe('Workspace maintenance stopped this work')
    expect(acquireV2Session).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
    expect(nextSession.send).not.toHaveBeenCalled()
  })

  it.each(['continue_followup', 'escalation_followup'] as const)('%s forwards cancellation to an acquisition waiting on the space fence', async type => {
    const controller = new AbortController()
    vi.mocked(acquireV2Session).mockClear()
    vi.mocked(createSession).mockClear()
    vi.mocked(acquireV2Session).mockImplementationOnce((...args) => {
      const signal = args[9]?.maintenanceSignal
      expect(signal).toBe(controller.signal)
      return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }))
    })
    const store = makeStore()
    store.getRun.mockReturnValue({ environment: { spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1' } })
    const trigger = type === 'continue_followup'
      ? { type, description: 'Continue', continue: { sessionId: 'original-native' } }
      : { type, description: 'Answer', escalation: { sessionId: 'original-native', originalQuestion: 'Proceed?', userResponse: { ts: 1, text: 'yes' } } }
    const running = executeRun({ app: makeApp(), store, memory: makeMemory(), trigger, abortSignal: controller.signal, existingRunId: 'original-run', existingSessionKey: 'original-thread' })
    await vi.waitFor(() => expect(acquireV2Session).toHaveBeenCalledOnce())
    controller.abort(new Error('Workspace maintenance stopped this work'))

    expect((await running).errorMessage).toBe('Workspace maintenance stopped this work')
    expect(createSession).not.toHaveBeenCalled()
  })
})

describe('executeRun — owned engine cleanup', () => {
  it('does not settle a transient run until its closed engine has flushed', async () => {
    let flush!: () => void
    const flushed = new Promise<void>(resolve => { flush = resolve })
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    const session = nextSession
    const flushSession = vi.fn(() => flushed)
    Object.assign(session, { pid: process.pid, flush: flushSession })
    let settled = false
    const running = executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
      .then(result => { settled = true; return result })

    await vi.waitFor(() => expect(flushSession).toHaveBeenCalledOnce())
    expect(session.close).toHaveBeenCalledOnce()
    expect(settled).toBe(false)
    flush()

    expect((await running).outcome).toBe('useful')
    expect(session.close).toHaveBeenCalledOnce()
  })

  it('keeps a managed follow-up lease owned until flush and closes it only once', async () => {
    let flush!: () => void
    const flushed = new Promise<void>(resolve => { flush = resolve })
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    const flushSession = vi.fn(() => flushed)
    Object.assign(nextSession, { flush: flushSession })
    closeManagedSession.mockClear()
    releaseManagedSession.mockClear()
    vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
    const store = makeStore()
    store.getRun.mockReturnValue({ environment: { spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1' } })
    const running = executeRun({ app: makeApp(), store, memory: makeMemory(), existingRunId: 'original-run', existingSessionKey: 'original-thread', trigger: { type: 'continue_followup', description: 'Continue', continue: { sessionId: 'original-native' } } })

    await vi.waitFor(() => expect(flushSession).toHaveBeenCalledOnce())
    expect(closeManagedSession).toHaveBeenCalledOnce()
    expect(releaseManagedSession).not.toHaveBeenCalled()
    flush()

    expect((await running).outcome).toBe('useful')
    expect(closeManagedSession).toHaveBeenCalledOnce()
    expect(releaseManagedSession).toHaveBeenCalledOnce()
  })

  it('captures the child PID before close removes it and passes it to the cleanup wait', async () => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    Object.assign(nextSession, { pid: 34567 })
    nextSession.close.mockImplementation(() => { Object.assign(nextSession, { pid: null }) })
    vi.mocked(waitForSessionCleanup).mockResolvedValueOnce(undefined)
    vi.mocked(waitForSessionCleanup).mockClear()

    await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })

    expect(waitForSessionCleanup).toHaveBeenCalledWith(nextSession, 34567)
    expect(nextSession.close).toHaveBeenCalledOnce()
  })

  it('releases the owned follow-up lease even when persistence cleanup fails', async () => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    Object.assign(nextSession, { flush: vi.fn().mockRejectedValue(new Error('native persistence failed')) })
    closeManagedSession.mockClear()
    releaseManagedSession.mockClear()
    vi.mocked(unregisterActiveSession).mockClear()
    vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
    const store = makeStore()
    store.getRun.mockReturnValue({ environment: { spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1' } })
    const onCleanupFailure = vi.fn()

    await expect(executeRun({ app: makeApp(), store, memory: makeMemory(), existingRunId: 'original-run', existingSessionKey: 'original-thread', trigger: { type: 'continue_followup', description: 'Continue', continue: { sessionId: 'original-native' } }, onCleanupFailure })).rejects.toThrow('native persistence failed')

    expect(onCleanupFailure).toHaveBeenCalledOnce()
    expect(closeManagedSession).toHaveBeenCalledOnce()
    expect(releaseManagedSession).toHaveBeenCalledOnce()
    expect(unregisterActiveSession).toHaveBeenCalledWith('original-thread')
  })

  it('propagates failed flush and retains a retry that never closes the engine twice', async () => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    const flush = vi.fn().mockRejectedValueOnce(new Error('flush failed')).mockResolvedValue(undefined)
    Object.assign(nextSession, { flush })
    const onCleanupFailure = vi.fn()
    vi.mocked(createScopedBrowserContext).mockClear()

    await expect(executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory(), onCleanupFailure })).rejects.toThrow('flush failed')

    expect(onCleanupFailure).toHaveBeenCalledOnce()
    expect(nextSession.close).toHaveBeenCalledOnce()
    expect(vi.mocked(createScopedBrowserContext).mock.results[0].value.destroy).toHaveBeenCalledOnce()
    await onCleanupFailure.mock.calls[0][0]()
    expect(flush).toHaveBeenCalledTimes(2)
    expect(nextSession.close).toHaveBeenCalledOnce()
  })
})

describe('executeRun — original continuation context', () => {
  it('recovers a missing pinned environment from the current workspace while keeping the original task', async () => {
    vi.mocked(resolveExecutionEnvironment).mockClear()
    vi.mocked(createSession).mockClear()
    vi.mocked(acquireV2Session).mockClear()
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
    const store = makeStore()
    store.getRun.mockReturnValue({ runId: 'old-run', sessionKey: 'old-thread', sessionId: 'old-engine' })
    const result = await executeRun({
      app: makeApp({ spaceId: 'new-space' }), store, memory: makeMemory(),
      existingRunId: 'old-run', existingSessionKey: 'old-thread',
      trigger: { type: 'continue_followup', description: 'Continue', continue: { sessionId: 'old-engine' } },
    })
    expect(result.outcome).toBe('useful')
    expect(result.runId).toBe('old-run')
    expect(result.sessionKey).toBe('old-thread')
    expect(resolveExecutionEnvironment).toHaveBeenCalled()
    expect(store.replaceRunEnvironment).toHaveBeenCalledWith('old-run', expect.objectContaining({ spaceId: 'space-1' }))
    expect(vi.mocked(acquireV2Session).mock.calls[0].slice(0, 5)).toEqual(['space-1', 'old-thread', expect.any(Object), 'old-engine', '/tmp/space-1'])
    expect(store.insertRun).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
  })

  it('fails a continuation without an original engine session instead of starting fresh', async () => {
    vi.mocked(createSession).mockClear()
    vi.mocked(acquireV2Session).mockClear()
    const store = makeStore()
    store.getRun.mockReturnValue({ environment: { spaceId: 'space-1', spacePath: '/tmp/space-1', workDir: '/tmp/space-1', memoryDir: '/tmp/app-1' } })
    const result = await executeRun({
      app: makeApp(), store, memory: makeMemory(), existingRunId: 'old-run', existingSessionKey: 'old-thread',
      trigger: { type: 'continue_followup', description: 'Continue interrupted work', continue: {} },
    })
    expect(result.outcome).toBe('error')
    expect(result.errorMessage).toContain('original execution context is unavailable')
    expect(createSession).not.toHaveBeenCalled()
    expect(acquireV2Session).not.toHaveBeenCalled()
    expect(store.insertRun).not.toHaveBeenCalled()
  })

  it('restores the original engine session and storage despite a changed default space', async () => {
    vi.mocked(createSession).mockClear()
    vi.mocked(acquireV2Session).mockClear()
    vi.mocked(resolveExecutionEnvironment).mockClear()
    vi.mocked(openSessionWriter).mockClear()
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    vi.mocked(acquireV2Session).mockResolvedValueOnce(managedLease(nextSession))
    const store = makeStore()
    const directory = mkdtempSync(join(tmpdir(), 'halo-execute-context-'))
    const environment = { spaceId: 'old-space', spacePath: join(directory, 'storage'), workDir: join(directory, 'work'), memoryDir: join(directory, 'memory') }
    store.getRun.mockReturnValue({ runId: 'old-run', sessionKey: 'old-thread', sessionId: 'old-engine', environment })
    const result = await executeRun({
      app: makeApp({ spaceId: 'new-space' }), store, memory: makeMemory(),
      existingRunId: 'old-run', existingSessionKey: 'old-thread',
      trigger: { type: 'escalation_followup', description: 'Answer received', escalation: {
        sessionId: 'old-engine', originalQuestion: 'Proceed?', userResponse: { ts: 1, text: 'Approved' },
      } },
    })
    expect(result.outcome).toBe('useful')
    expect(result.runId).toBe('old-run')
    expect(result.sessionKey).toBe('old-thread')
    expect(vi.mocked(acquireV2Session).mock.calls[0].slice(0, 5)).toEqual(['old-space', 'old-thread', expect.any(Object), 'old-engine', environment.workDir])
    expect(createSession).not.toHaveBeenCalled()
    expect(resolveExecutionEnvironment).not.toHaveBeenCalled()
    expect(store.insertRun).not.toHaveBeenCalled()
    expect(openSessionWriter).toHaveBeenCalledWith(environment.spacePath, 'app-1', 'old-run')
    rmSync(directory, { recursive: true, force: true })
  })
})


describe('executeRun — live input continuations', () => {
  it.each(['authentication failure', 'second integrity failure', 'stream exception'])(
    'drains an accepted correction without losing the replay stop to a later %s', async failure => {
      const correction = 'Check the receipt before continuing.'
      let pending: string | undefined
      const consumed: string[] = []
      nextSession = Object.assign(new FakeSession(), {
        sendIntoLiveTurn: (text: string) => { pending = text; return true },
        hasPendingInput: () => pending !== undefined,
      })
      const streams = vi.spyOn(nextSession, 'stream')
        .mockImplementationOnce(async function* () {
          yield systemInit('s')
          yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'append', name: 'Append' }] } }
          vi.mocked(registerActiveRun).mock.calls.at(-1)![0].session.sendIntoLiveTurn!(correction)
          yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'append', content: 'Recorded' }] } }
          yield { ...resultError, result: replayStopped }
        })
        .mockImplementationOnce(async function* () {
          yield systemInit('s')
          if (pending) consumed.push(pending)
          pending = undefined
          if (failure === 'stream exception') throw new Error('Connection closed')
          const reason = failure === 'authentication failure'
            ? 'Anthropic API error (401): Unauthorized'
            : 'The model response contains invalid tool arguments. Please retry.'
          yield { ...resultError, result: reason }
        })
      const store = makeStore()
      const run = await executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory() })

      expect(consumed).toEqual([correction])
      expect(nextSession.send).toHaveBeenCalledOnce()
      expect(streams).toHaveBeenCalledTimes(2)
      expect(run).toMatchObject({ outcome: 'error', errorMessage: replayStopped })
      expect(store.completeRun).toHaveBeenCalledWith(run.runId, expect.objectContaining({ status: 'error', errorMessage: replayStopped }))
      expect(store.insertEntry).toHaveBeenCalledWith(expect.objectContaining({
        type: 'run_error', content: expect.objectContaining({ error: replayStopped }),
      }))
    },
  )

  it('does not let a previous result hide a broken stream while handling late input', async () => {
    vi.mocked(autoSyncRunResult).mockClear()
    let pending = true
    nextSession = Object.assign(new FakeSession(), { hasPendingInput: () => pending })
    vi.spyOn(nextSession, 'stream')
      .mockImplementationOnce(async function* () { yield assistantReport(); yield resultOk })
      .mockImplementationOnce(async function* () {
        pending = false
        yield assistantCall('partial', 'Rechecking')
      })
    const run = await executeRun({ app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory() })
    expect(nextSession.send).toHaveBeenCalledOnce()
    expect(run).toMatchObject({ outcome: 'error', errorMessage: 'The engine stopped without a final result.' })
    expect(autoSyncRunResult).not.toHaveBeenCalled()
  })

  it('consumes accepted final-reply input before closing the session or completing the run', async () => {
    let streams = 0
    const session = {
      send: vi.fn(), close: vi.fn(), hasPendingInput: () => streams < 2,
      stream: async function* () {
        streams += 1
        yield streams === 1 ? assistantReport() : { type: 'assistant', message: { content: [{ type: 'text', text: 'Handled the late input.' }] } }
        yield { type: 'result', usage: { input_tokens: 3, output_tokens: 2 } }
      },
    }
    nextSession = session as unknown as FakeSession
    const store = makeStore()
    const result = await executeRun({ app: makeApp(), trigger: baseTrigger, store, memory: makeMemory() })
    expect(streams).toBe(2)
    expect(session.send).toHaveBeenCalledTimes(1)
    expect(result.finalText).toContain('Handled the late input.')
    expect(result.outcome).toBe('useful')
    expect(session.close).toHaveBeenCalledTimes(1)
  })

  it('records original batched followups individually while sending one model input', async () => {
    nextSession = new FakeSession({ script: [assistantReport(), resultOk] })
    vi.mocked(openSessionWriter).mockClear()
    await executeRun({
      app: makeApp(), trigger: baseTrigger, store: makeStore(), memory: makeMemory(),
      recordedInputs: [{ text: 'first event' }, { text: 'second event' }],
    })
    const writer = vi.mocked(openSessionWriter).mock.results[0].value
    expect(vi.mocked(writer.writeTrigger).mock.calls.map((call: unknown[]) => call[0])).toEqual(['first event', 'second event'])
  })
})

describe('executeRun — observed headless sessions', () => {
  afterEach(() => setSdkFrameObserver())

  function observeSession(script: SdkMessage[], onInit?: (sessionKey: string) => void) {
    track.mockClear()
    const facts: UsageFact[] = []
    const collector = createUsageCollector(fact => facts.push(fact))
    setSdkFrameObserver(collector.observer)
    vi.mocked(createSession).mockImplementationOnce(async options => {
      const origin = 'http://127.0.0.1:1234'
      const { observation } = prepareSdkObservation({ ...options, env: { ANTHROPIC_BASE_URL: origin } }, options.engineId, 'session', origin)
      const session = new FakeSession({
        script,
        onYield(message) { if (message.type === 'system') onInit?.(observation!.key) },
      })
      return { usageKey: observation!.key, send: session.send, stream: () => observation!.stream(session.stream()), close: () => observation!.end('closed') }
    })
    return { collector, facts }
  }

  it.each(['anthropic', 'codex', 'dsh'] as const)('attributes routed %s calls without reconstructing them from assistant frames', async engine => {
    const { collector, facts } = observeSession([
      systemInit(), assistantCall('call-1'), assistantCall('call-2'), assistantReportOn('call-2'), resultOk,
    ], sessionKey => {
      const at = Date.now()
      collector.dispatch({
        sessionKey, requestId: 'request', attempt: 1, dispatch: 1, requestIdSource: 'router_minted',
        dispatchReason: 'initial', sourceId: null, groupId: null, providerType: 'openai', requestedModel: 'run-model', actualModel: null,
        startedAt: at, firstByteAt: null, endedAt: at, outcome: 'succeeded', httpStatus: 200, errorClass: null,
        usageWire: 'openai', usageRaw: { prompt_tokens: 23, completion_tokens: 9 }, estimator: null,
        usageEstimated: { input: false, output: false }, usageZeroFilled: { input: false, output: false, cacheRead: true, cacheCreation: true },
      })
    })
    const result = await executeRun({ app: makeApp({ userOverrides: { engineId: engine } }), trigger: baseTrigger,
      store: makeStore(), memory: makeMemory(), observeUsage: collector.observeRun })
    expect(result.outcome).toBe('useful')
    expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({ engineId: engine, includePartialMessages: false }))
    expect(facts.filter(fact => fact.kind === 'model_dispatch' || fact.kind === 'model_attempt')).toMatchObject([{
      kind: 'model_dispatch', activityId: `run:${result.runId}`,
      context: { workKind: 'automation', app: { key: 'app-1' }, runId: result.runId },
      payload: { engine, model: { key: 'run-model' }, usage: { input: { value: 23 }, output: { value: 9 } } },
    }])
    expect(track).not.toHaveBeenCalled()
  })

  it('records a failed run without inventing a model request', async () => {
    const { collector, facts } = observeSession([systemInit(), resultError])
    const result = await executeRun({ app: makeApp(), trigger: baseTrigger,
      store: makeStore(), memory: makeMemory(), observeUsage: collector.observeRun })
    expect(result.outcome).toBe('error')
    expect(facts.filter(fact => fact.kind === 'activity_ended')).toMatchObject([{
      activityId: `run:${result.runId}`, payload: { outcome: 'failed', endedBy: 'error' },
    }])
    expect(facts.some(fact => fact.kind === 'model_attempt' || fact.kind === 'model_dispatch')).toBe(false)
    expect(track).not.toHaveBeenCalled()
  })
})
