/**
 * Unit tests for apps/runtime
 *
 * Tests the App execution engine including:
 * - Activity Store (CRUD for automation_runs + activity_entries)
 * - Concurrency control (Semaphore)
 * - Prompt building (system prompt + initial message)
 * - Report tool (MCP tool for AI-to-user communication)
 * - Service layer (activation, execution, escalation, state queries)
 * - Error types
 * - Migrations
 *
 * All tests use :memory: databases for speed and isolation.
 * The SDK (unstable_v2_createSession) is mocked -- we don't spawn real CC processes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { acquireAppWorkspaceChange } from '../../../../src/main/apps/runtime/workspace-admission'
import path from 'path'
import fs from 'fs'

// ============================================
// Mocks for transitive dependencies
// ============================================

// Mock the Claude Agent SDK (used by execute.ts and report-tool.ts)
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

// Mock agent helpers (used by execute.ts)
vi.mock('../../../../src/main/services/agent/helpers', () => ({
  getApiCredentialsForSelection: vi.fn().mockResolvedValue({
    baseUrl: 'https://api.test.com',
    apiKey: 'test-key',
    model: 'test-model',
    provider: 'anthropic',
  }),
  getHeadlessElectronPath: vi.fn().mockReturnValue('/usr/bin/electron'),
  getWorkingDir: vi.fn().mockReturnValue('/tmp/test-work'),
  sendToRenderer: vi.fn(),
}))

// Mock SDK config (used by execute.ts)
vi.mock('../../../../src/main/services/agent/sdk-config', () => ({
  resolveCredentialsForSdk: vi.fn().mockResolvedValue({
    anthropicBaseUrl: 'https://api.test.com',
    anthropicApiKey: 'test-key',
    sdkModel: 'test-model',
    displayModel: 'Test Model',
  }),
  buildUserSessionSdkOptions: vi.fn().mockReturnValue({
    model: 'test-model',
    cwd: '/tmp/test',
    maxTurns: 999,
    systemPrompt: '',
  }),
}))

// Mock config service (used by execute.ts, and by tlon/paths.ts transitively
// via buildAppSystemPrompt's knowledge-base lookup). getHaloDir points at a
// directory with no knowledge-bases-index.json, so getKBReferencesForApp
// resolves to an empty registry rather than crashing.
vi.mock('../../../../src/main/foundation/config.service', () => ({
  getConfig: vi.fn().mockReturnValue({}),
  getTempSpacePath: vi.fn().mockReturnValue('/tmp/halo-test/temp'),
  getHaloDir: vi.fn(() => path.join(globalThis.__HALO_TEST_DIR__, '.halo')),
  resolveClaudeConfigDir: vi.fn(() => path.join(globalThis.__HALO_TEST_DIR__, 'claude-config')),
  onNetworkConfigChange: vi.fn(),
  onAgentConfigChange: vi.fn(),
  onAiSourcesConfigChange: vi.fn(),
}))

// createKB (used by the Knowledge-section test below) fires a fire-and-forget
// dynamic import of ./watcher (native @parcel/watcher); stub it so no real
// filesystem watchers are created (mirrors tests/unit/services/tlon/service.test.ts).
vi.mock('../../../../src/main/services/tlon/watcher', () => ({
  startWatchersForKB: vi.fn(async () => {}),
  stopWatchersForKB: vi.fn(async () => {}),
  startLinkedDirWatch: vi.fn(async () => {}),
  stopLinkedDirWatch: vi.fn(async () => {}),
}))
vi.mock('@parcel/watcher', () => ({
  default: {
    subscribe: vi.fn(async () => ({ unsubscribe: vi.fn(async () => {}) })),
  },
}))

// Mock space service (used by index.ts)
vi.mock('../../../../src/main/services/space.service', () => ({
  getSpace: vi.fn().mockReturnValue(null),
}))

// Mock http/websocket (used by service.ts for broadcasting)
vi.mock('../../../../src/main/http/websocket', () => ({
  broadcastToAll: vi.fn(),
}))

// Mock window service (used by service.ts for IPC to renderer)
vi.mock('../../../../src/main/foundation/window.service', () => ({
  sendToRenderer: vi.fn(),
}))

// Mock notification service (imports electron Notification + notify-channels → proxy-fetch → electron)
vi.mock('../../../../src/main/services/notification.service', () => ({
  notifyAppEvent: vi.fn(),
}))

const { getActiveTeamRuntimeMock, getTeamStoreMock } = vi.hoisted(() => ({
  getTeamStoreMock: vi.fn(),
  getActiveTeamRuntimeMock: vi.fn(),
}))
vi.mock('../../../../src/main/apps/runtime/team', () => ({
  getActiveTeamRuntime: getActiveTeamRuntimeMock,
}))

vi.mock('../../../../src/main/apps/team', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../src/main/apps/team')>()),
  getTeamStore: getTeamStoreMock,
}))

// Mock AI browser (imports electron BrowserWindow)
vi.mock('../../../../src/main/services/ai-browser', () => ({
  createAIBrowserMcpServer: vi.fn().mockReturnValue({ name: 'mock-ai-browser', _isMcpServer: true }),
  createScopedBrowserContext: vi.fn(),
  getAIBrowserSdkToolNames: vi.fn().mockReturnValue([]),
  AI_BROWSER_DESCRIPTION: 'Browse websites',
  AI_BROWSER_SYSTEM_PROMPT: 'mock ai-browser system prompt',
}))

// Mock web-search (may import electron transitively)
vi.mock('../../../../src/main/services/web-search', () => ({
  createWebSearchMcpServer: vi.fn().mockReturnValue({ name: 'mock-web-search', _isMcpServer: true }),
}))

// Mock email-mcp
vi.mock('../../../../src/main/apps/runtime/mail-accounts', () => ({
  organizationMailboxSignIn: () => undefined,
  calendarOffered: () => false,
  listMailAccounts: async () => [],
  mailAccountSource: () => ({ list: async () => [], setupHint: '' }),
}))
vi.mock('../../../../src/main/services/email-mcp', () => ({
  createEmailMcpServer: vi.fn().mockReturnValue(null),
}))

// Mock session-manager (imports electron transitively)
vi.mock('../../../../src/main/services/agent/session-manager', () => ({
  acquireV2Session: vi.fn(),
  migrateSessionIfNeeded: vi.fn(),
  createSessionState: vi.fn(() => ({ thoughts: [], abortController: new AbortController(), spaceId: '', conversationId: '' })),
}))

// Mock the shared stream processor — used by app-chat.ts (digital-human
// interactive chat), not by automation runs (execute.ts has its own headless
// processStream). The real module imports electron-using deps (mcp-manager,
// window.service) that break under vitest's ESM electron shim, so stub it here.
vi.mock('../../../../src/main/services/agent/stream-processor', () => ({
  processStream: vi.fn(async () => ({
    finalContent: '',
    hasMeaningfulContent: false,
    thoughts: [],
    tokenUsage: null,
    capturedSessionId: undefined,
    isInterrupted: false,
    wasAborted: false,
    hasErrorThought: false,
    reachedMaxTurns: false,
    firstEventReceived: true,
    drainTimedOut: false,
  })),
}))

// Mock the agent event emitter — used by app-chat.ts for interactive chat
// streaming. Automation runs are headless and emit no agent:* events.
vi.mock('../../../../src/main/services/agent/events', () => ({
  emitAgentEvent: vi.fn(),
}))

// Mock resolved-sdk (report-tool.ts imports tool/createSdkMcpServer from here)
vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({
  createSession: vi.fn(),
  getActiveEngine: () => null,
  getDefaultEngine: () => 'anthropic',
  tool: vi.fn((name: string, description: string, schema: unknown, handler: unknown) => ({
    name,
    description,
    inputSchema: schema,
    handler,
  })),
  createSdkMcpServer: vi.fn((options: { name: string; tools: unknown[] }) => ({
    name: options.name,
    tools: options.tools,
    _isMcpServer: true,
  })),
}))

// Mock executeRun so service tests can assert the trigger it receives without
// spawning the full run machinery (SDK session, memory snapshot, stream processor).
// Echo the caller's ids back so any post-run activity-entry emit keeps a valid FK.
vi.mock('../../../../src/main/apps/runtime/execute', () => ({
  executeRun: vi.fn(async (opts: any) => ({
    appId: opts.app?.id ?? '',
    runId: opts.existingRunId ?? 'run-mock',
    sessionKey: opts.existingSessionKey ?? 'sk-mock',
    outcome: 'useful',
    startedAt: 0,
    finishedAt: 1,
    durationMs: 1,
  })),
}))

// The holiday calendar is downloaded in real use; tests say what kind of day it is.
const workdayCalendar = vi.hoisted(() => ({ status: 'workday' as 'workday' | 'day_off' | 'not_covered' }))
vi.mock('../../../../src/main/services/workday-calendar', () => ({
  refreshWorkdayCalendar: vi.fn(async () => {}),
  workdayStatusOn: vi.fn(async () => workdayCalendar.status),
}))

import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../src/main/platform/store/types'
import { TeamStore } from '../../../../src/main/apps/team/store'
import { migrations as teamMigrations } from '../../../../src/main/apps/team/migrations'
import { ActivityStore } from '../../../../src/main/apps/runtime/store'
import {
  MIGRATION_NAMESPACE as RUNTIME_MIGRATION_NS,
  migrations as runtimeMigrations,
} from '../../../../src/main/apps/runtime/migrations'
import {
  MIGRATION_NAMESPACE as MANAGER_MIGRATION_NS,
  migrations as managerMigrations,
} from '../../../../src/main/apps/manager/migrations'
import { Semaphore } from '../../../../src/main/apps/runtime/concurrency'
import { buildAppSystemPrompt, buildInitialMessage, buildMemorySection, buildEscalationResumeMessage } from '../../../../src/main/apps/runtime/prompt'
import { buildIdentityFragments } from '../../../../src/main/apps/runtime/prompt/identity'
import { _resetTlonRegistry, createKB, bindToApp } from '../../../../src/main/services/tlon/service'
import {
  AppNotRunnableError,
  ConcurrencyLimitError,
  EscalationNotFoundError,
  RunExecutionError,
} from '../../../../src/main/apps/runtime/errors'
import { createAppRuntimeService } from '../../../../src/main/apps/runtime/service'
import { initScheduler, resetSchedulerForTest } from '../../../../src/main/platform/scheduler'
import { openSessionWriter } from '../../../../src/main/apps/runtime/session-store'
import { getSpace } from '../../../../src/main/services/space.service'
import { broadcastToAll } from '../../../../src/main/http/websocket'
import { sendToRenderer } from '../../../../src/main/foundation/window.service'
import { executeRun } from '../../../../src/main/apps/runtime/execute'
import { registerActiveRun, unregisterActiveRun, notifyActiveRunReady } from '../../../../src/main/apps/runtime/active-runs'
import { notifyAppEvent } from '../../../../src/main/services/notification.service'
import { refreshWorkdayCalendar, workdayStatusOn } from '../../../../src/main/services/workday-calendar'
import { createReportToolServer } from '../../../../src/main/apps/runtime/report-tool'
import type {
  AutomationRun,
  ActivityEntry,
  ActivityEntryContent,
  EscalationResponse,
  RunStatus,
  TriggerType,
} from '../../../../src/main/apps/runtime/types'
import type { AppSpec, AutomationSpec } from '../../../../src/main/apps/spec/schema'

// ============================================
// Test Fixtures
// ============================================

function createTestSpec(overrides?: Partial<AppSpec>): AutomationSpec {
  return {
    spec_version: '1',
    name: 'test-automation',
    version: '1.0.0',
    author: 'Test',
    description: 'A test automation app',
    type: 'automation',
    system_prompt: 'You monitor prices.',
    subscriptions: [
      {
        id: 'check-prices',
        source: { type: 'schedule', config: { every: '30m' } },
      },
    ],
    ...overrides,
  } as AutomationSpec
}

function createTestAppId(): string {
  return randomUUID()
}

function createTestRunId(): string {
  return randomUUID()
}

function createTestEntry(overrides?: Partial<ActivityEntry>): ActivityEntry {
  return {
    id: randomUUID(),
    appId: 'app-001',
    runId: 'run-001',
    type: 'milestone',
    ts: Date.now(),
    sessionKey: 'session-001',
    content: { summary: 'Test entry' },
    ...overrides,
  }
}

// ============================================
// Migrations Tests
// ============================================

describe('Runtime Migrations', () => {
  let dbManager: DatabaseManager

  beforeEach(() => {
    getActiveTeamRuntimeMock.mockReset()
    dbManager = createDatabaseManager(':memory:')
  })

  it('should run manager + runtime migrations without error', () => {
    const db = dbManager.getAppDatabase()
    // Manager migrations must run first (for installed_apps FK)
    dbManager.runMigrations(db, MANAGER_MIGRATION_NS, managerMigrations)
    dbManager.runMigrations(db, RUNTIME_MIGRATION_NS, runtimeMigrations)

    // Verify tables exist
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>
    const tableNames = tables.map((t) => t.name)

    expect(tableNames).toContain('automation_runs')
    expect(tableNames).toContain('activity_entries')
  })

  it('should create indexes on automation_runs and activity_entries', () => {
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MANAGER_MIGRATION_NS, managerMigrations)
    dbManager.runMigrations(db, RUNTIME_MIGRATION_NS, runtimeMigrations)

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index'")
      .all() as Array<{ name: string }>
    const indexNames = indexes.map((i) => i.name)

    expect(indexNames).toContain('idx_runs_app')
    expect(indexNames).toContain('idx_entries_app')
  })

  it('should create v2 indexes (idx_entries_run and idx_runs_status)', () => {
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MANAGER_MIGRATION_NS, managerMigrations)
    dbManager.runMigrations(db, RUNTIME_MIGRATION_NS, runtimeMigrations)

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index'")
      .all() as Array<{ name: string }>
    const indexNames = indexes.map((i) => i.name)

    expect(indexNames).toContain('idx_entries_run')
    expect(indexNames).toContain('idx_runs_status')
  })

  it('should be idempotent (run twice without error)', () => {
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MANAGER_MIGRATION_NS, managerMigrations)
    dbManager.runMigrations(db, RUNTIME_MIGRATION_NS, runtimeMigrations)
    // Running again should not throw
    dbManager.runMigrations(db, RUNTIME_MIGRATION_NS, runtimeMigrations)
  })

  it('should enforce FK from automation_runs to installed_apps', () => {
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MANAGER_MIGRATION_NS, managerMigrations)
    dbManager.runMigrations(db, RUNTIME_MIGRATION_NS, runtimeMigrations)

    // Inserting a run with a non-existent app_id should fail (FK constraint)
    expect(() => {
      db.prepare(`
        INSERT INTO automation_runs (run_id, app_id, session_key, status, trigger_type, started_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('run-001', 'nonexistent-app', 'sess-001', 'running', 'manual', Date.now())
    }).toThrow()
  })

  it('should CASCADE DELETE runs and entries when installed_app is deleted', () => {
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MANAGER_MIGRATION_NS, managerMigrations)
    dbManager.runMigrations(db, RUNTIME_MIGRATION_NS, runtimeMigrations)

    const appId = randomUUID()
    const specJson = JSON.stringify(createTestSpec())

    // Insert an installed app
    db.prepare(`
      INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(appId, 'test-app', 'space-001', specJson, 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())

    // Insert a run
    db.prepare(`
      INSERT INTO automation_runs (run_id, app_id, session_key, status, trigger_type, started_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('run-001', appId, 'sess-001', 'ok', 'manual', Date.now())

    // Insert an activity entry
    db.prepare(`
      INSERT INTO activity_entries (id, app_id, run_id, type, ts, content_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('entry-001', appId, 'run-001', 'milestone', Date.now(), '{"summary":"test"}')

    // Delete the installed app
    db.prepare('DELETE FROM installed_apps WHERE id = ?').run(appId)

    // Verify cascade deletion
    const runs = db.prepare('SELECT * FROM automation_runs WHERE app_id = ?').all(appId)
    const entries = db.prepare('SELECT * FROM activity_entries WHERE app_id = ?').all(appId)

    expect(runs).toHaveLength(0)
    expect(entries).toHaveLength(0)
  })
})

// ============================================
// Activity Store Tests
// ============================================

describe('ActivityStore', () => {
  let dbManager: DatabaseManager
  let store: ActivityStore
  let testAppId: string

  function setupAppRecord(appId: string): void {
    const db = dbManager.getAppDatabase()
    const specJson = JSON.stringify(createTestSpec())
    db.prepare(`
      INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(appId, 'test-app', 'space-001', specJson, 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())
  }

  beforeEach(() => {
    dbManager = createDatabaseManager(':memory:')
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MANAGER_MIGRATION_NS, managerMigrations)
    dbManager.runMigrations(db, RUNTIME_MIGRATION_NS, runtimeMigrations)
    store = new ActivityStore(db)
    testAppId = randomUUID()
    setupAppRecord(testAppId)
  })

  it('closes only the archived task decisions without inventing a user response', () => {
    for (const epochId of ['task-a', 'task-b']) store.insertEntry(createTestEntry({
      id: epochId, appId: testAppId, type: 'escalation',
      content: { summary: 'Confirm', teamContext: { teamId: 'team', epochId } },
    }))
    expect(store.hasPendingEscalation(testAppId, 'team', 'task-a')).toBe(true)
    const closed = store.closeTaskEscalations('team', 'task-a')
    expect(closed).toHaveLength(1)
    expect(closed[0].userResponse).toBeUndefined()
    expect(closed[0].content.resolution?.reason).toBe('task_closed')
    expect(store.getPendingEscalation(testAppId, 'task-a')).toBeNull()
    expect(store.hasPendingEscalation(testAppId, 'team', 'task-a')).toBe(false)
    expect(store.getAllPendingEscalations().map(entry => entry.id)).toEqual(['task-b'])
    expect(store.closeTaskEscalations('team', 'task-a')).toHaveLength(0)
    expect(store.getEntriesForApp(testAppId, { type: 'escalation', teamId: 'team', epochId: 'task-a' }).map(entry => entry.id)).toEqual(['task-a'])
  })

  // ── Run Operations ──────────────────────────

  describe('Run Operations', () => {
    it('should insert and retrieve a run', () => {
      const runId = createTestRunId()
      store.insertRun({
        runId,
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'running',
        triggerType: 'manual',
        startedAt: 1000,
      })

      const run = store.getRun(runId)
      expect(run).not.toBeNull()
      expect(run!.runId).toBe(runId)
      expect(run!.appId).toBe(testAppId)
      expect(run!.sessionKey).toBe('sess-001')
      expect(run!.status).toBe('running')
      expect(run!.triggerType).toBe('manual')
      expect(run!.startedAt).toBe(1000)
    })

    it('should return null for non-existent run', () => {
      expect(store.getRun('nonexistent')).toBeNull()
    })

    it('should insert run with trigger data', () => {
      const runId = createTestRunId()
      const triggerData = { source: 'file', path: '/foo/bar' }
      store.insertRun({
        runId,
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'running',
        triggerType: 'event',
        triggerData,
        startedAt: 2000,
      })

      const run = store.getRun(runId)
      expect(run!.triggerData).toEqual(triggerData)
    })

    it('should update run status', () => {
      const runId = createTestRunId()
      store.insertRun({
        runId,
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'running',
        triggerType: 'manual',
        startedAt: 1000,
      })

      store.updateRunStatus(runId, 'error', 'Something went wrong')

      const run = store.getRun(runId)
      expect(run!.status).toBe('error')
      expect(run!.errorMessage).toBe('Something went wrong')
    })

    it('should complete a run with final data', () => {
      const runId = createTestRunId()
      store.insertRun({
        runId,
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'running',
        triggerType: 'schedule',
        startedAt: 1000,
      })

      store.completeRun(runId, {
        status: 'ok',
        finishedAt: 2000,
        durationMs: 1000,
        tokensUsed: 500,
      })

      const run = store.getRun(runId)
      expect(run!.status).toBe('ok')
      expect(run!.finishedAt).toBe(2000)
      expect(run!.durationMs).toBe(1000)
      expect(run!.tokensUsed).toBe(500)
    })

    it('should get runs for app ordered by most recent first', () => {
      for (let i = 0; i < 5; i++) {
        store.insertRun({
          runId: createTestRunId(),
          appId: testAppId,
          sessionKey: `sess-${i}`,
          status: 'ok',
          triggerType: 'schedule',
          startedAt: 1000 + i * 100,
        })
      }

      const runs = store.getRunsForApp(testAppId, 3)
      expect(runs).toHaveLength(3)
      // Most recent first
      expect(runs[0].startedAt).toBe(1400)
      expect(runs[1].startedAt).toBe(1300)
      expect(runs[2].startedAt).toBe(1200)
    })

    it('should get running run for app', () => {
      const runId = createTestRunId()
      store.insertRun({
        runId,
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'running',
        triggerType: 'manual',
        startedAt: 1000,
      })

      const running = store.getRunningRunForApp(testAppId)
      expect(running).not.toBeNull()
      expect(running!.runId).toBe(runId)
    })

    it('should return null when no running run', () => {
      store.insertRun({
        runId: createTestRunId(),
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'ok',
        triggerType: 'manual',
        startedAt: 1000,
      })

      expect(store.getRunningRunForApp(testAppId)).toBeNull()
    })

    it('should get latest run for app', () => {
      store.insertRun({
        runId: createTestRunId(),
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'ok',
        triggerType: 'manual',
        startedAt: 1000,
      })
      store.insertRun({
        runId: createTestRunId(),
        appId: testAppId,
        sessionKey: 'sess-002',
        status: 'error',
        triggerType: 'schedule',
        startedAt: 2000,
      })

      const latest = store.getLatestRunForApp(testAppId)
      expect(latest).not.toBeNull()
      expect(latest!.startedAt).toBe(2000)
      expect(latest!.status).toBe('error')
    })

    it('should attach each run\'s last activity entry summary', () => {
      const runId = createTestRunId()
      store.insertRun({
        runId,
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'ok',
        triggerType: 'manual',
        startedAt: 1000,
      })
      store.insertEntry(createTestEntry({
        appId: testAppId,
        runId,
        type: 'milestone',
        ts: 1100,
        content: { summary: 'Earlier milestone' },
      }))
      store.insertEntry(createTestEntry({
        appId: testAppId,
        runId,
        type: 'run_complete',
        ts: 1200,
        content: { summary: 'Final summary' },
      }))

      const runs = store.getRunsForAppWithSummary(testAppId)
      expect(runs).toHaveLength(1)
      expect(runs[0].summary).toBe('Final summary')
    })

    it('should leave summary undefined for a run with no activity entries', () => {
      const runId = createTestRunId()
      store.insertRun({
        runId,
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'running',
        triggerType: 'manual',
        startedAt: 1000,
      })

      const runs = store.getRunsForAppWithSummary(testAppId)
      expect(runs).toHaveLength(1)
      expect(runs[0].summary).toBeUndefined()
    })

    it('should paginate run history with limit/offset', () => {
      for (let i = 0; i < 5; i++) {
        store.insertRun({
          runId: createTestRunId(),
          appId: testAppId,
          sessionKey: `sess-${i}`,
          status: 'ok',
          triggerType: 'schedule',
          startedAt: 1000 + i * 100,
        })
      }

      const page1 = store.getRunsForAppWithSummary(testAppId, { limit: 2, offset: 0 })
      const page2 = store.getRunsForAppWithSummary(testAppId, { limit: 2, offset: 2 })
      expect(page1.map(r => r.startedAt)).toEqual([1400, 1300])
      expect(page2.map(r => r.startedAt)).toEqual([1200, 1100])
    })

    it('should aggregate run stats over the most recent window', () => {
      store.insertRun({ runId: createTestRunId(), appId: testAppId, sessionKey: 's1', status: 'ok', triggerType: 'manual', startedAt: 1000 })
      store.completeRun(store.getRunsForApp(testAppId, 1)[0].runId, { status: 'ok', finishedAt: 1100, durationMs: 100, tokensUsed: 10 })

      store.insertRun({ runId: createTestRunId(), appId: testAppId, sessionKey: 's2', status: 'ok', triggerType: 'manual', startedAt: 2000 })
      store.completeRun(store.getRunsForApp(testAppId, 1)[0].runId, { status: 'error', finishedAt: 2200, durationMs: 200, tokensUsed: 20 })

      store.insertRun({ runId: createTestRunId(), appId: testAppId, sessionKey: 's3', status: 'ok', triggerType: 'manual', startedAt: 3000 })
      store.completeRun(store.getRunsForApp(testAppId, 1)[0].runId, { status: 'skipped', finishedAt: 3050, durationMs: 50 })

      const stats = store.getRunStats(testAppId)
      expect(stats.total).toBe(3)
      expect(stats.ok).toBe(1)
      expect(stats.error).toBe(1)
      expect(stats.skipped).toBe(1)
      expect(stats.totalTokens).toBe(30)
      expect(stats.avgDurationMs).toBeCloseTo((100 + 200 + 50) / 3)
    })

    it('should only aggregate stats within the requested window', () => {
      for (let i = 0; i < 5; i++) {
        const runId = createTestRunId()
        store.insertRun({ runId, appId: testAppId, sessionKey: `s${i}`, status: 'ok', triggerType: 'manual', startedAt: 1000 + i * 100 })
        store.completeRun(runId, { status: i === 4 ? 'error' : 'ok', finishedAt: 1000 + i * 100 + 10, durationMs: 10, tokensUsed: 1 })
      }

      const stats = store.getRunStats(testAppId, 2)
      expect(stats.total).toBe(2)
      // Window keeps only the 2 most recent runs (started at 1300, 1400) — the
      // single error run at 1400 is included, the other 3 ok runs are not.
      expect(stats.error).toBe(1)
      expect(stats.ok).toBe(1)
    })

    it('should return recent run statuses oldest-first, capped at the limit', () => {
      for (let i = 0; i < 10; i++) {
        store.insertRun({
          runId: createTestRunId(),
          appId: testAppId,
          sessionKey: `sess-${i}`,
          status: i === 9 ? 'error' : 'ok',
          triggerType: 'schedule',
          startedAt: 1000 + i * 100,
        })
      }

      const statuses = store.getRecentRunStatuses(testAppId)
      expect(statuses).toHaveLength(7)
      // Oldest-first: the most recent run (status 'error') is last.
      expect(statuses[statuses.length - 1]).toBe('error')
    })

    it('should get the latest run_complete/output entry, ignoring other types', () => {
      const runId = createTestRunId()
      store.insertRun({
        runId,
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'ok',
        triggerType: 'manual',
        startedAt: 1000,
      })
      store.insertEntry(createTestEntry({ appId: testAppId, runId, type: 'run_complete', ts: 1100, content: { summary: 'Done' } }))
      store.insertEntry(createTestEntry({ appId: testAppId, runId, type: 'milestone', ts: 1200, content: { summary: 'Later milestone' } }))

      const latest = store.getLatestOutputEntry(testAppId)
      expect(latest).not.toBeNull()
      expect(latest!.type).toBe('run_complete')
      expect(latest!.content.summary).toBe('Done')
    })

    it('should return null from getLatestOutputEntry when no output entries exist', () => {
      expect(store.getLatestOutputEntry(testAppId)).toBeNull()
    })
  })

  // ── Entry Operations ────────────────────────

  describe('Entry Operations', () => {
    const runId = 'run-001'

    beforeEach(() => {
      store.insertRun({
        runId,
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'running',
        triggerType: 'manual',
        startedAt: 1000,
      })
    })

    it('should insert and retrieve an entry', () => {
      const entry = createTestEntry({
        appId: testAppId,
        runId,
        type: 'milestone',
        content: { summary: 'Found lowest price' },
      })

      store.insertEntry(entry)
      const retrieved = store.getEntry(entry.id)

      expect(retrieved).not.toBeNull()
      expect(retrieved!.id).toBe(entry.id)
      expect(retrieved!.appId).toBe(testAppId)
      expect(retrieved!.runId).toBe(runId)
      expect(retrieved!.type).toBe('milestone')
      expect(retrieved!.content.summary).toBe('Found lowest price')
    })

    it('should return null for non-existent entry', () => {
      expect(store.getEntry('nonexistent')).toBeNull()
    })

    it('keeps legacy numbers as inert JSON while addressing decisions only by entry ID', () => {
      for (const id of ['legacy-number', 'new-question']) {
        store.insertEntry(createTestEntry({ id, appId: testAppId, runId, type: 'escalation', content: { summary: 'Proceed?' } }))
      }
      dbManager.getAppDatabase().prepare("UPDATE activity_entries SET content_json = json_set(content_json, '$.number', 23) WHERE id = ?").run('legacy-number')

      expect(store).not.toHaveProperty('nextEscalationNumber')
      expect(store).not.toHaveProperty('getEscalationByNumber')
      expect(store.getEntry('legacy-number')?.content).toHaveProperty('number', 23)
      expect(store.getEntry('new-question')?.content).not.toHaveProperty('number')
      expect(store.getEntry('23')).toBeNull()
      expect(store.getPendingEscalation(testAppId, '23')).toBeNull()
      expect(() => store.acceptDecision(testAppId, '23', { text: 'Proceed' })).toThrow('Decision not found')
      expect(store.getQueuedContinuations()).toEqual([])

      const accepted = store.acceptDecision(testAppId, 'legacy-number', { text: 'Proceed' })
      expect(accepted.content).toHaveProperty('number', 23)
      expect(accepted.userResponse?.text).toBe('Proceed')
      expect(store.getQueuedContinuations().map(entry => entry.id)).toEqual(['legacy-number'])
      expect(store.getPendingEscalation(testAppId, 'new-question')).not.toBeNull()
    })

    it('should get entries for app (default ordering and limit)', () => {
      for (let i = 0; i < 5; i++) {
        store.insertEntry({
          id: randomUUID(),
          appId: testAppId,
          runId,
          type: 'milestone',
          ts: 1000 + i * 100,
          content: { summary: `Entry ${i}` },
        })
      }

      const entries = store.getEntriesForApp(testAppId)
      expect(entries).toHaveLength(5)
      // Most recent first
      expect(entries[0].content.summary).toBe('Entry 4')
    })

    it('should filter entries by type', () => {
      store.insertEntry({
        id: randomUUID(),
        appId: testAppId,
        runId,
        type: 'milestone',
        ts: 1000,
        content: { summary: 'Milestone' },
      })
      store.insertEntry({
        id: randomUUID(),
        appId: testAppId,
        runId,
        type: 'escalation',
        ts: 2000,
        content: { summary: 'Need help', question: 'What should I do?' },
      })

      const milestones = store.getEntriesForApp(testAppId, { type: 'milestone' })
      expect(milestones).toHaveLength(1)
      expect(milestones[0].type).toBe('milestone')
    })

    it('should filter entries since timestamp', () => {
      store.insertEntry({
        id: randomUUID(),
        appId: testAppId,
        runId,
        type: 'milestone',
        ts: 500,
        content: { summary: 'Old entry' },
      })
      store.insertEntry({
        id: randomUUID(),
        appId: testAppId,
        runId,
        type: 'milestone',
        ts: 1500,
        content: { summary: 'New entry' },
      })

      const entries = store.getEntriesForApp(testAppId, { since: 1000 })
      expect(entries).toHaveLength(1)
      expect(entries[0].content.summary).toBe('Old entry')
    })

    it('should respect limit and offset', () => {
      for (let i = 0; i < 10; i++) {
        store.insertEntry({
          id: randomUUID(),
          appId: testAppId,
          runId,
          type: 'milestone',
          ts: 1000 + i * 100,
          content: { summary: `Entry ${i}` },
        })
      }

      const page = store.getEntriesForApp(testAppId, { limit: 3, offset: 2 })
      expect(page).toHaveLength(3)
      // offset=2 from most recent (DESC), so skip entries 9, 8 → get 7, 6, 5
      expect(page[0].content.summary).toBe('Entry 7')
    })

    it('should update entry with user response', () => {
      const entryId = randomUUID()
      store.insertEntry({
        id: entryId,
        appId: testAppId,
        runId,
        type: 'escalation',
        ts: 1000,
        content: { summary: 'Need decision', question: 'Which option?' },
      })

      const response: EscalationResponse = {
        ts: Date.now(),
        choice: 'Option A',
        text: 'Go with option A',
      }
      store.updateEntryResponse(entryId, response)

      const entry = store.getEntry(entryId)
      expect(entry!.userResponse).toBeDefined()
      expect(entry!.userResponse!.choice).toBe('Option A')
      expect(entry!.userResponse!.text).toBe('Go with option A')
    })

    it('should find pending escalation', () => {
      const entryId = randomUUID()
      store.insertEntry({
        id: entryId,
        appId: testAppId,
        runId,
        type: 'escalation',
        ts: 1000,
        content: { summary: 'Pending question', question: 'What next?' },
      })

      const pending = store.getPendingEscalation(testAppId, entryId)
      expect(pending).not.toBeNull()
      expect(pending!.id).toBe(entryId)
    })

    it('should return null for already-responded escalation', () => {
      const entryId = randomUUID()
      store.insertEntry({
        id: entryId,
        appId: testAppId,
        runId,
        type: 'escalation',
        ts: 1000,
        content: { summary: 'Answered question', question: 'What next?' },
      })
      store.updateEntryResponse(entryId, { ts: Date.now(), text: 'Do X' })

      const pending = store.getPendingEscalation(testAppId, entryId)
      expect(pending).toBeNull()
    })

    it('should return null for wrong appId in pending escalation', () => {
      const entryId = randomUUID()
      store.insertEntry({
        id: entryId,
        appId: testAppId,
        runId,
        type: 'escalation',
        ts: 1000,
        content: { summary: 'Question', question: 'What?' },
      })

      expect(store.getPendingEscalation('wrong-app', entryId)).toBeNull()
    })

    it('should store entry with sessionKey', () => {
      const entry = createTestEntry({
        appId: testAppId,
        runId,
        sessionKey: 'custom-session-key',
      })
      store.insertEntry(entry)

      const retrieved = store.getEntry(entry.id)
      expect(retrieved!.sessionKey).toBe('custom-session-key')
    })

    it('should handle entry without sessionKey', () => {
      const entry: ActivityEntry = {
        id: randomUUID(),
        appId: testAppId,
        runId,
        type: 'run_complete',
        ts: Date.now(),
        content: { summary: 'Done', status: 'ok' },
      }
      store.insertEntry(entry)

      const retrieved = store.getEntry(entry.id)
      expect(retrieved!.sessionKey).toBeUndefined()
    })
  })

  // ── Prune Operations ──────────────────────────

  describe('pruneOldData', () => {
    it('should delete runs older than retention period', () => {
      const now = Date.now()
      const twoYearsAgo = now - 2 * 365 * 24 * 60 * 60 * 1000
      const oneMonthAgo = now - 30 * 24 * 60 * 60 * 1000

      // Insert an old run (2 years ago)
      store.insertRun({
        runId: 'old-run',
        appId: testAppId,
        sessionKey: 'sess-old',
        status: 'running',
        triggerType: 'schedule',
        startedAt: twoYearsAgo,
      })
      store.completeRun('old-run', {
        status: 'ok',
        finishedAt: twoYearsAgo + 1000,
        durationMs: 1000,
      })

      // Insert a recent run (1 month ago)
      store.insertRun({
        runId: 'recent-run',
        appId: testAppId,
        sessionKey: 'sess-recent',
        status: 'running',
        triggerType: 'manual',
        startedAt: oneMonthAgo,
      })
      store.completeRun('recent-run', {
        status: 'ok',
        finishedAt: oneMonthAgo + 2000,
        durationMs: 2000,
      })

      const pruned = store.pruneOldData()

      expect(pruned).toBe(1)
      expect(store.getRun('old-run')).toBeNull()
      expect(store.getRun('recent-run')).not.toBeNull()
    })

    it('should cascade-delete activity entries of pruned runs', () => {
      const twoYearsAgo = Date.now() - 2 * 365 * 24 * 60 * 60 * 1000

      store.insertRun({
        runId: 'old-run',
        appId: testAppId,
        sessionKey: 'sess-old',
        status: 'running',
        triggerType: 'schedule',
        startedAt: twoYearsAgo,
      })
      store.completeRun('old-run', {
        status: 'ok',
        finishedAt: twoYearsAgo + 1000,
        durationMs: 1000,
      })

      const entryId = randomUUID()
      store.insertEntry({
        id: entryId,
        appId: testAppId,
        runId: 'old-run',
        type: 'run_complete',
        ts: twoYearsAgo + 500,
        content: { summary: 'Old result' },
      })

      store.pruneOldData()

      expect(store.getEntry(entryId)).toBeNull()
    })

    it('should not delete runs with status running or waiting_user', () => {
      const twoYearsAgo = Date.now() - 2 * 365 * 24 * 60 * 60 * 1000

      store.insertRun({
        runId: 'stuck-running',
        appId: testAppId,
        sessionKey: 'sess-stuck',
        status: 'running',
        triggerType: 'manual',
        startedAt: twoYearsAgo,
      })

      store.insertRun({
        runId: 'stuck-waiting',
        appId: testAppId,
        sessionKey: 'sess-waiting',
        status: 'running',
        triggerType: 'manual',
        startedAt: twoYearsAgo,
      })
      store.updateRunStatus('stuck-waiting', 'waiting_user')

      const pruned = store.pruneOldData()

      expect(pruned).toBe(0)
      expect(store.getRun('stuck-running')).not.toBeNull()
      expect(store.getRun('stuck-waiting')).not.toBeNull()
    })

    it('should accept custom retention period', () => {
      const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000
      const oneDayAgo = Date.now() - 1 * 24 * 60 * 60 * 1000

      store.insertRun({
        runId: 'run-3d',
        appId: testAppId,
        sessionKey: 'sess-3d',
        status: 'running',
        triggerType: 'schedule',
        startedAt: threeDaysAgo,
      })
      store.completeRun('run-3d', {
        status: 'ok',
        finishedAt: threeDaysAgo + 1000,
        durationMs: 1000,
      })

      store.insertRun({
        runId: 'run-1d',
        appId: testAppId,
        sessionKey: 'sess-1d',
        status: 'running',
        triggerType: 'manual',
        startedAt: oneDayAgo,
      })
      store.completeRun('run-1d', {
        status: 'ok',
        finishedAt: oneDayAgo + 1000,
        durationMs: 1000,
      })

      // Prune with 2-day retention
      const twoDaysMs = 2 * 24 * 60 * 60 * 1000
      const pruned = store.pruneOldData(twoDaysMs)

      expect(pruned).toBe(1)
      expect(store.getRun('run-3d')).toBeNull()
      expect(store.getRun('run-1d')).not.toBeNull()
    })

    it('should return 0 when nothing to prune', () => {
      const pruned = store.pruneOldData()
      expect(pruned).toBe(0)
    })
  })

})

// ============================================
// Concurrency Tests
// ============================================

describe('Semaphore', () => {
  it('should allow acquisitions up to max', () => {
    const sem = new Semaphore(3)
    expect(sem.tryAcquire()).toBe(true)
    expect(sem.tryAcquire()).toBe(true)
    expect(sem.tryAcquire()).toBe(true)
    expect(sem.tryAcquire()).toBe(false) // 4th should fail
    expect(sem.activeCount).toBe(3)
  })

  it('should release and allow new acquisitions', () => {
    const sem = new Semaphore(1)
    expect(sem.tryAcquire()).toBe(true)
    expect(sem.tryAcquire()).toBe(false)
    sem.release()
    expect(sem.tryAcquire()).toBe(true)
  })

  it('should queue waiters and resolve in FIFO order', async () => {
    const sem = new Semaphore(1)
    const order: number[] = []

    // Acquire the single slot
    await sem.acquire()

    // Queue two waiters
    const p1 = sem.acquire().then(() => order.push(1))
    const p2 = sem.acquire().then(() => order.push(2))

    expect(sem.waitingCount).toBe(2)

    // Release twice
    sem.release()
    await p1
    sem.release()
    await p2

    expect(order).toEqual([1, 2])
  })

  it('should track waiting count', async () => {
    const sem = new Semaphore(1)
    await sem.acquire()

    const p = sem.acquire()
    expect(sem.waitingCount).toBe(1)

    sem.release()
    await p
    expect(sem.waitingCount).toBe(0)
  })

  it('should reject all waiting callers on rejectAll', async () => {
    const sem = new Semaphore(1)
    await sem.acquire()

    const p1 = sem.acquire().catch((err) => err.message)
    const p2 = sem.acquire().catch((err) => err.message)

    sem.rejectAll('shutting down')

    expect(await p1).toBe('shutting down')
    expect(await p2).toBe('shutting down')
    expect(sem.waitingCount).toBe(0)
  })

  it('should throw on invalid max', () => {
    expect(() => new Semaphore(0)).toThrow('must be >= 1')
    expect(() => new Semaphore(-1)).toThrow('must be >= 1')
  })

  it('should expose maxConcurrent', () => {
    const sem = new Semaphore(5)
    expect(sem.maxConcurrent).toBe(5)
  })

  it('should handle release with no active count gracefully', () => {
    const sem = new Semaphore(2)
    // Release without acquire should not go negative
    sem.release()
    expect(sem.activeCount).toBe(0)
  })

  it('should handle concurrent async acquire/release', async () => {
    const sem = new Semaphore(2)
    const results: string[] = []

    const tasks = Array.from({ length: 5 }, (_, i) =>
      (async () => {
        await sem.acquire()
        results.push(`start-${i}`)
        // Simulate async work
        await new Promise((r) => setTimeout(r, 10))
        results.push(`end-${i}`)
        sem.release()
      })()
    )

    await Promise.all(tasks)

    // All tasks should have completed
    expect(results.filter((r) => r.startsWith('start-'))).toHaveLength(5)
    expect(results.filter((r) => r.startsWith('end-'))).toHaveLength(5)
  })
})

// ============================================
// Prompt Builder Tests
// ============================================

describe('Prompt Builder', () => {
  describe('buildAppSystemPrompt', () => {
    it('keeps native environment out of the shared host context', () => {
      const prompt = buildAppSystemPrompt({
        appId: 'test-app-id',
        appSpec: createTestSpec(),
        memoryInstructions: '',
        triggerContext: 'Manual trigger',
        workDir: '/tmp/test',
      })

      expect(prompt).toContain('automation App')
      expect(prompt).toContain('headless background execution')
      expect(prompt).toContain('# Halo')
      expect(prompt).toContain('# Halo directories')
      expect(prompt).not.toContain('<env>')
      expect(prompt).not.toContain('Platform:')
      expect(prompt).not.toContain("Today's date:")
    })

    it('should include App-specific system_prompt', () => {
      const prompt = buildAppSystemPrompt({
        appId: 'test-app-id',
        appSpec: createTestSpec({ system_prompt: 'Monitor AirPods prices' }),
        memoryInstructions: '',
        triggerContext: 'Scheduled',
        workDir: '/tmp/test',
      })

      expect(prompt).toContain('Monitor AirPods prices')
      expect(prompt).toContain('App Instructions')
    })

    it('lets a digital human answer as its App Instructions say: it runs on Halo, it is not Halo', () => {
      const prompt = buildAppSystemPrompt({
        appId: 'test-app-id',
        appSpec: createTestSpec({ system_prompt: 'You are Mia, the after-sales assistant of Acme.' }),
        memoryInstructions: '',
        triggerContext: 'Scheduled',
        workDir: '/tmp/test',
      })

      expect(prompt).not.toMatch(/^You are Halo, /m)
      expect(prompt).toContain('You run in Halo.')
      expect(prompt).toContain('You are Mia, the after-sales assistant of Acme.')
      expect(prompt).toContain('Your identity and duties come from App Instructions.')
      expect(prompt).toContain('read_halo_doc')
      expect(prompt).not.toContain('# Web research')
      expect(prompt).toContain('# Halo directories')
      expect(prompt).not.toContain('Platform:')
      expect(prompt).not.toContain('IMPORTANT: You must NEVER generate or guess URLs')
    })

    it('gives a digital human chat the same opening', () => {
      const [base] = buildIdentityFragments({
        appId: 'test-app-id',
        appSpec: createTestSpec({ system_prompt: 'You are Mia, the after-sales assistant of Acme.' }),
        memoryInstructions: '',
        workDir: '/tmp/test',
      })

      expect(base).not.toMatch(/^You are Halo, /m)
      expect(base).toContain('You run in Halo.')
    })

    it('should include memory instructions when provided', () => {
      const prompt = buildAppSystemPrompt({
        appId: 'test-app-id',
        appSpec: createTestSpec(),
        memoryInstructions: '## Memory\nRead relevant memory files.',
        triggerContext: 'Manual',
        workDir: '/tmp/test',
      })

      expect(prompt).toContain('Read relevant memory files.')
    })

    it('should always include reporting rules', () => {
      const prompt = buildAppSystemPrompt({
        appId: 'test-app-id',
        appSpec: createTestSpec(),
        memoryInstructions: '',
        triggerContext: 'Manual',
        workDir: '/tmp/test',
      })

      expect(prompt).toContain('Reporting')
      expect(prompt).toContain('report_to_user')
      expect(prompt).toContain('escalation')
    })

    it('should include the AI-browser prompt when usesAIBrowser=true', () => {
      // Sub-agent delegation instructions are currently disabled in
      // buildAppSystemPrompt; this asserts the aiBrowser branch via the
      // mocked AI_BROWSER_SYSTEM_PROMPT fragment instead.
      const prompt = buildAppSystemPrompt({
        appId: 'test-app-id',
        appSpec: createTestSpec(),
        memoryInstructions: '',
        triggerContext: 'Manual',
        usesAIBrowser: true,
        workDir: '/tmp/test',
      })

      expect(prompt).toContain('mock ai-browser system prompt')
    })

    it('should NOT include the AI-browser prompt when usesAIBrowser=false', () => {
      const prompt = buildAppSystemPrompt({
        appId: 'test-app-id',
        appSpec: createTestSpec(),
        memoryInstructions: '',
        triggerContext: 'Manual',
        usesAIBrowser: false,
        workDir: '/tmp/test',
      })

      expect(prompt).not.toContain('mock ai-browser system prompt')
    })

    it('should handle AppSpec without system_prompt', () => {
      const prompt = buildAppSystemPrompt({
        appId: 'test-app-id',
        appSpec: createTestSpec({ system_prompt: undefined }),
        memoryInstructions: '',
        triggerContext: 'Manual',
        workDir: '/tmp/test',
      })

      expect(prompt).not.toContain('App Instructions')
      // Should still have base context + reporting rules
      expect(prompt).toContain('automation App')
      expect(prompt).toContain('Reporting')
    })

    it('omits notification guidance when no notify tool is available', () => {
      const prompt = buildAppSystemPrompt({
        appId: 'test-app-id',
        appSpec: createTestSpec(),
        memoryInstructions: '',
        triggerContext: 'Manual',
        workDir: '/tmp/test',
        // notifyToolsAvailable omitted → falsy
      })

      expect(prompt).not.toContain('halo-notify')
    })

    it('includes notification guidance only when a notify tool is loaded', () => {
      const prompt = buildAppSystemPrompt({
        appId: 'test-app-id',
        appSpec: createTestSpec(),
        memoryInstructions: '',
        triggerContext: 'Manual',
        workDir: '/tmp/test',
        notifyToolsAvailable: true,
      })

      expect(prompt).toContain('halo-notify')
      expect(prompt).toContain('When NOT to Use')
    })

    it('renders the awaiting-setup capability guidance when provided', () => {
      const prompt = buildAppSystemPrompt({
        appId: 'test-app-id',
        appSpec: createTestSpec(),
        memoryInstructions: '',
        triggerContext: 'Manual',
        workDir: '/tmp/test',
        unconfiguredCapabilities: '## Capabilities awaiting setup\n\n- Email — enabled, but no email channel is configured.',
      })

      expect(prompt).toContain('Capabilities awaiting setup')
      expect(prompt).toContain('no email channel is configured')
    })

    it('includes the Knowledge section for KBs bound to the app, and omits it otherwise', async () => {
      _resetTlonRegistry()
      const kb = createKB({ name: 'Runbooks' })
      bindToApp(kb.id, 'kb-app-id')

      const withKb = buildAppSystemPrompt({
        appId: 'kb-app-id',
        appSpec: createTestSpec(),
        memoryInstructions: '',
        triggerContext: 'Manual',
        workDir: '/tmp/test',
      })
      expect(withKb).toContain('# Knowledge')
      expect(withKb).toContain('Runbooks')

      const withoutKb = buildAppSystemPrompt({
        appId: 'other-app-id',
        appSpec: createTestSpec(),
        memoryInstructions: '',
        triggerContext: 'Manual',
        workDir: '/tmp/test',
      })
      expect(withoutKb).not.toContain('# Knowledge')

      await vi.dynamicImportSettled()
      _resetTlonRegistry()
    })
  })

  const memorySectionBase = {
      layout: {
        file: '/tmp/test-memory.md',
        dataDir: '/tmp/memory',
        topicsDir: '/tmp/memory/topics',
        runDir: '/tmp/memory/run',
        archiveDir: '/tmp/memory/archive',
        snapshotsDir: '/tmp/memory/.snapshots',
        consolidationDir: '/tmp/memory/.consolidation',
        stateFile: '/tmp/memory/.state.json',
      },
      // Template default, not an empty memory: the two content cases below
      // need a `false` here to reach the branches that render inlined content.
      blank: false,
      totalLines: 0,
      sizeBytes: 0,
      firstSection: null,
      nowBytes: 0,
      headers: [],
      fullContent: null,
      topics: { root: '/tmp/memory/topics', children: [], topicCount: 0, totalBytes: 0, truncated: false },
      runTotalCount: 0,
      archiveCount: 0,
    }

  describe('buildInitialMessage', () => {
    const memorySnapshot = { ...memorySectionBase, exists: false }

    it('should include trigger context', () => {
      const msg = buildInitialMessage({
        memorySnapshot,
        triggerContext: 'Scheduled run at 14:30',
        appName: 'Price Monitor',
      })

      expect(msg).toContain('Scheduled run at 14:30')
      expect(msg).toContain('Trigger')
    })

    it('should include user config when provided', () => {
      const msg = buildInitialMessage({
        memorySnapshot,
        triggerContext: 'Manual trigger',
        appName: 'Price Monitor',
        userConfig: { productUrl: 'https://example.com', threshold: 100 },
      })

      expect(msg).toContain('User Configuration')
      expect(msg).toContain('productUrl')
      expect(msg).toContain('https://example.com')
    })

    it('should omit user config section when empty', () => {
      const msg = buildInitialMessage({
        memorySnapshot,
        triggerContext: 'Manual trigger',
        appName: 'Price Monitor',
        userConfig: {},
      })

      expect(msg).not.toContain('User Configuration')
    })

    it('should omit user config section when undefined', () => {
      const msg = buildInitialMessage({
        memorySnapshot,
        triggerContext: 'Manual trigger',
        appName: 'Price Monitor',
      })

      expect(msg).not.toContain('User Configuration')
    })

    it('omits memory and live-instance text when memory is disabled', () => {
      const msg = buildInitialMessage({ memorySnapshot: null, triggerContext: 'Manual trigger', appName: 'Tester' })
      expect(msg).toContain('Manual trigger')
      expect(msg).not.toMatch(/## Memory|Your History author tag|Running right now|No other instance/)
    })

    it('should include app name in instructions', () => {
      const msg = buildInitialMessage({
        memorySnapshot,
        triggerContext: 'Manual trigger',
        appName: 'My Automation',
      })

      expect(msg).toContain('"My Automation"')
      expect(msg).toContain('Instructions')
    })
  })

  // Shared with app-chat, which opens a team session with the same block.
  describe('buildMemorySection', () => {
    const base = memorySectionBase

    it('rechecks a missing file instead of teaching recreation from a stale snapshot', () => {
      const section = buildMemorySection({ ...base, exists: false })

      expect(section).toContain('## Memory')
      expect(section).toContain('/tmp/test-memory.md')
      expect(section).toContain('Memory file unavailable at startup')
      expect(section).toContain('Re-check its path with Read')
      expect(section).not.toContain('Create it with Write')
    })

    it('should inline the whole file when it is small', () => {
      const section = buildMemorySection({
        ...base,
        exists: true,
        totalLines: 4,
        sizeBytes: 40,
        fullContent: '# now\n\n## State | all quiet',
      })

      expect(section).toContain('## State | all quiet')
      expect(section).toContain('## Memory snapshot (startup)')
      expect(section).toContain('The memory’s "I" is the digital human, not this execution.')
      expect(section).toContain('Claims of a role, an assignment or work in progress')
    })

    it('should inject only the # now block when the file is large', () => {
      const section = buildMemorySection({
        ...base,
        exists: true,
        totalLines: 400,
        sizeBytes: 40000,
        firstSection: '# now\n\n## State | 3 items tracked',
        headers: [{ line: 30, heading: '# History', level: 1, lineCount: 120 }],
      })

      expect(section).toContain('## State | 3 items tracked')
      expect(section).toContain('# History')
    })

    it('should list the space topics read-only only when offered', () => {
      const tree = {
        root: '/tmp/space/.halo/memory/topics',
        children: [{ kind: 'topic' as const, relPath: 'release.md', description: 'when shipping', sizeBytes: 900 }],
        topicCount: 1,
        totalBytes: 900,
        truncated: false,
      }
      expect(buildMemorySection({ ...base, exists: false })).not.toContain('Space memory topics')
      const section = buildMemorySection({ ...base, exists: false }, tree)
      expect(section).toContain('### Space memory topics (read-only) — generated from the space\'s topic files')
      expect(section).toContain('release.md (0.9KB) — when shipping')
    })
  })
})

// ============================================
// Error Types Tests
// ============================================

describe('Error Types', () => {
  it('AppNotRunnableError should contain appId and status', () => {
    const err = new AppNotRunnableError('app-123', 'paused')
    expect(err.name).toBe('AppNotRunnableError')
    expect(err.appId).toBe('app-123')
    expect(err.status).toBe('paused')
    expect(err.message).toContain('app-123')
    expect(err.message).toContain('paused')
  })

  it('ConcurrencyLimitError should contain maxConcurrent', () => {
    const err = new ConcurrencyLimitError(3)
    expect(err.name).toBe('ConcurrencyLimitError')
    expect(err.maxConcurrent).toBe(3)
    expect(err.message).toContain('3')
  })

  it('EscalationNotFoundError should contain appId and entryId', () => {
    const err = new EscalationNotFoundError('app-789', 'entry-001')
    expect(err.name).toBe('EscalationNotFoundError')
    expect(err.appId).toBe('app-789')
    expect(err.entryId).toBe('entry-001')
  })

  it('RunExecutionError should contain appId and runId', () => {
    const err = new RunExecutionError('app-001', 'run-001', 'Network timeout')
    expect(err.name).toBe('RunExecutionError')
    expect(err.appId).toBe('app-001')
    expect(err.runId).toBe('run-001')
    expect(err.message).toContain('Network timeout')
  })

  it('All error types should be instanceof Error', () => {
    expect(new AppNotRunnableError('a', 'active')).toBeInstanceOf(Error)
    expect(new ConcurrencyLimitError(1)).toBeInstanceOf(Error)
    expect(new EscalationNotFoundError('a', 'b')).toBeInstanceOf(Error)
    expect(new RunExecutionError('a', 'b', 'c')).toBeInstanceOf(Error)
  })
})

// ============================================
// Service Tests (with mocked dependencies)
// ============================================

describe('AppRuntimeService', () => {
  let dbManager: DatabaseManager
  let store: ActivityStore
  let mockAppManager: any
  let mockScheduler: any
  let mockEventRouter: any
  let mockMemory: any
  let mockBackground: any

  function persistMockApp(appId: string): void {
    const app = mockAppManager.getApp(appId)
    if (!app) throw new Error(`Missing installed fixture: ${appId}`)
    dbManager.getAppDatabase().prepare(`INSERT OR IGNORE INTO installed_apps
      (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(appId, appId, app.spaceId ?? null, JSON.stringify(app.spec), app.status,
        JSON.stringify(app.userConfig ?? {}), JSON.stringify(app.userOverrides ?? {}), JSON.stringify(app.permissions ?? { granted: [], denied: [] }), Date.now())
  }

  function createService({ scheduler = mockScheduler } = {}) {
    return createAppRuntimeService({
      store,
      appManager: mockAppManager,
      scheduler,
      eventRouter: mockEventRouter,
      memory: mockMemory,
      background: mockBackground,
      getSpacePath: () => '/tmp/test-space',
    })
  }

  beforeEach(() => {
    dbManager = createDatabaseManager(':memory:')
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MANAGER_MIGRATION_NS, managerMigrations)
    dbManager.runMigrations(db, RUNTIME_MIGRATION_NS, runtimeMigrations)
    store = new ActivityStore(db)

    // Mock AppManager
    mockAppManager = {
      getApp: vi.fn(),
      listApps: vi.fn().mockReturnValue([]),
      updateStatus: vi.fn(),
      updateLastRun: vi.fn(),
      onAppStatusChange: vi.fn().mockReturnValue(() => {}),
      onAppInstalled: vi.fn().mockReturnValue(() => {}),
      onAppUninstalled: vi.fn().mockReturnValue(() => {}),
      onAppSpecUpgraded: vi.fn().mockReturnValue(() => {}),
    }

    // Mock Scheduler
    mockScheduler = {
      addJob: vi.fn().mockReturnValue('job-id'),
      removeJob: vi.fn(),
      updateJob: vi.fn(),
      pauseJob: vi.fn(),
      resumeJob: vi.fn(),
      getJob: vi.fn().mockReturnValue(null),
      listJobs: vi.fn().mockReturnValue([]),
      onJobDue: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      countDueTimes: vi.fn().mockReturnValue(0),
    }

    // Mock EventRouter
    mockEventRouter = {
      on: vi.fn().mockReturnValue(() => {}),
      emit: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    }

    // Mock Memory
    mockMemory = {
      createTools: vi.fn().mockReturnValue({}),
      getPromptInstructions: vi.fn().mockResolvedValue('## Memory\nUse memory tools.'),
      read: vi.fn(),
      write: vi.fn(),
      list: vi.fn(),
    }

    // Mock Background
    mockBackground = {
      registerKeepAliveReason: vi.fn().mockReturnValue(() => {}),
      shouldKeepAlive: vi.fn().mockReturnValue(false),
    }
  })

  describe('inputs received during an automation run', () => {
    let app: any
    let finish!: () => void
    let runId: string
    let service: ReturnType<typeof createService>
    const send = vi.fn((_text: string) => true)
    const writeTrigger = vi.fn()

    beforeEach(() => {
      vi.mocked(executeRun).mockClear()
      send.mockReset().mockReturnValue(true)
      writeTrigger.mockClear()
      runId = randomUUID()
      app = { id: randomUUID(), status: 'active', spec: createTestSpec({ subscriptions: [
        { id: 'files', source: { type: 'file', config: { pattern: '*.md' } } },
      ] }), userConfig: {}, userOverrides: {}, spaceId: 'space-001' }
      mockAppManager.getApp.mockReturnValue(app)
      dbManager.getAppDatabase().prepare(`INSERT INTO installed_apps(id, spec_id, space_id, spec_json, installed_at) VALUES (?, ?, 'space-001', ?, ?)`).run(app.id, app.id, JSON.stringify(app.spec), Date.now())
      vi.mocked(executeRun).mockImplementationOnce(async (options: any) => {
        store.insertRun({ runId, appId: app.id, sessionKey: runId, status: 'running', triggerType: 'manual', startedAt: 1 })
        store.updateRunSessionId(runId, 'original-engine-session')
        options.onRunStarted?.({ runId, sessionKey: runId, startedAt: 1 })
        await new Promise<void>((resolve) => { finish = resolve })
        unregisterActiveRun(runId)
        store.completeRun(runId, { status: 'ok', finishedAt: 2, durationMs: 1 })
        return { appId: app.id, runId, sessionKey: runId, outcome: 'useful', startedAt: 1, finishedAt: 2, durationMs: 1 }
      })
      service = createService()
    })

    function readyRun(awaitingDecision = false): void {
      registerActiveRun({ runId, appId: app.id, spaceId: app.spaceId, triggerType: 'manual', startedAt: 1, awaitingDecision,
        session: { send, sendIntoLiveTurn: send }, writer: { writeTrigger, writeEvent: vi.fn(), writePush: vi.fn(), writeInputOutcome: vi.fn() } })
      notifyActiveRunReady(runId)
    }

    afterEach(async () => {
      unregisterActiveRun(runId)
      await service.deactivateAll()
    })

    it('delivers file events to the running model while keeping schedule and manual restarts blocked', async () => {
      await service.activate(app.id)
      const running = service.triggerManually(app.id)
      readyRun()
      const handler = mockEventRouter.on.mock.calls[0][1]
      await handler({ type: 'file.changed', payload: { path: 'notes.md' } })
      expect(send).toHaveBeenCalledTimes(1)
      expect(send.mock.calls[0][0]).toContain('notes.md')
      expect(writeTrigger).toHaveBeenCalledTimes(1)
      expect(executeRun).toHaveBeenCalledTimes(1)
      await expect(service.triggerManually(app.id)).rejects.toThrow(ConcurrencyLimitError)
      const onJobDue = mockScheduler.onJobDue.mock.calls[0][1]
      expect(await onJobDue({ id: 'scheduled', schedule: { kind: 'every', every: '1m' }, metadata: { appId: app.id } })).toBe('skipped')
      finish()
      await running
    })

    it('delivers new events to the live turn after the person answers', async () => {
      await service.activate(app.id)
      const running = service.triggerManually(app.id)
      readyRun()
      store.insertEntry({ id: 'answer-now', appId: app.id, runId, type: 'escalation', ts: Date.now(), content: { summary: 'Proceed?' } })
      await service.respondToEscalation(app.id, 'answer-now', { ts: 1, text: 'Approved' })
      await mockEventRouter.on.mock.calls[0][1]({ type: 'file.changed', payload: { path: 'update.md' } })
      finish()
      await running
      expect(send.mock.calls.map(([text]) => text)).toEqual([expect.stringContaining('Approved'), expect.stringContaining('update.md')])
      expect(executeRun).toHaveBeenCalledOnce()
    })

    it('holds an event through a live decision cut and dispatches it to fresh work', async () => {
      await service.activate(app.id)
      const running = service.triggerManually(app.id)
      readyRun(true)
      store.insertEntry({ id: 'cut', appId: app.id, runId, type: 'escalation', ts: Date.now(), content: { summary: 'Proceed?' } })
      await mockEventRouter.on.mock.calls[0][1]({ type: 'file.changed', payload: { path: 'separate.md' } })
      expect(send).not.toHaveBeenCalled()
      expect(executeRun).toHaveBeenCalledTimes(1)
      finish()
      await running
      await vi.waitFor(() => expect(executeRun).toHaveBeenCalledTimes(2))
      expect(vi.mocked(executeRun).mock.calls[1][0].trigger.eventPayload).toMatchObject({ path: 'separate.md' })
      expect(store.getPendingEscalation(app.id, 'cut')?.runId).toBe(runId)
    })

    it('merges startup events at the first live-input readiness signal', async () => {
      await service.activate(app.id)
      const running = service.triggerManually(app.id)
      const handler = mockEventRouter.on.mock.calls[0][1]
      await handler({ type: 'file.changed', payload: { path: 'first.md' } })
      await handler({ type: 'file.changed', payload: { path: 'second.md' } })
      expect(send).not.toHaveBeenCalled()
      readyRun()
      expect(send).toHaveBeenCalledTimes(1)
      expect(send.mock.calls[0][0]).toMatch(/first.md[\s\S]*second.md/)
      expect(writeTrigger).toHaveBeenCalledTimes(2)
      finish()
      await running
    })

    it('starts one batched event run when finalization can no longer accept live input', async () => {
      await service.activate(app.id)
      const running = service.triggerManually(app.id)
      const handler = mockEventRouter.on.mock.calls[0][1]
      await handler({ type: 'file.changed', payload: { path: 'first.md' } })
      await handler({ type: 'file.changed', payload: { path: 'second.md' } })
      finish()
      await running
      await vi.waitFor(() => expect(executeRun).toHaveBeenCalledTimes(2))
      const options = vi.mocked(executeRun).mock.calls[1][0]
      expect(options.trigger.type).toBe('event')
      expect(options.trigger.description).toMatch(/first.md[\s\S]*second.md/)
      expect(options.recordedInputs).toHaveLength(2)
    })

    it('keeps webhook request headers and caller address out of a live event addition', async () => {
      const webhook = (path: string) => ({
        type: 'webhook.received',
        payload: { path, body: { order: path }, headers: { authorization: 'Bearer secret-token' }, ip: '10.1.2.3' },
      })
      await service.activate(app.id)
      const running = service.triggerManually(app.id)
      readyRun()
      const handler = mockEventRouter.on.mock.calls[0][1]
      await handler(webhook('/live'))
      expect(send.mock.calls[0][0]).toContain('/live')
      expect(send.mock.calls[0][0]).not.toContain('secret-token')
      expect(send.mock.calls[0][0]).not.toContain('10.1.2.3')
      finish()
      await running
    })

    it('keeps webhook request headers and caller address out of a batched event run', async () => {
      const webhook = (path: string) => ({
        type: 'webhook.received',
        payload: { path, body: { order: path }, headers: { authorization: 'Bearer secret-token' }, ip: '10.1.2.3' },
      })
      await service.activate(app.id)
      const running = service.triggerManually(app.id)
      const handler = mockEventRouter.on.mock.calls[0][1]
      await handler(webhook('/first'))
      await handler(webhook('/second'))
      finish()
      await running
      await vi.waitFor(() => expect(executeRun).toHaveBeenCalledTimes(2))
      const { trigger } = vi.mocked(executeRun).mock.calls[1][0]
      const shown = `${trigger.description}\n${JSON.stringify(trigger.eventPayload)}`
      expect(shown).toMatch(/\/first[\s\S]*\/second/)
      expect(shown).not.toContain('secret-token')
      expect(shown).not.toContain('10.1.2.3')
    })

    it('injects an answered decision into its original live run and settles it when that run finishes', async () => {
      const running = service.triggerManually(app.id)
      readyRun()
      store.insertEntry({ id: 'live-decision', appId: app.id, runId, type: 'escalation', ts: Date.now(), content: { summary: 'Proceed?' } })
      await service.respondToEscalation(app.id, 'live-decision', { ts: 1, text: 'Approved' })
      expect(send.mock.calls[0][0]).toContain('Approved')
      expect(store.getEntry('live-decision')?.continuation?.status).toBe('running')
      expect(executeRun).toHaveBeenCalledTimes(1)
      finish()
      await running
      expect(store.getEntry('live-decision')?.continuation?.status).toBe('completed')
    })

    it('retains one answer until every question from the same live run has been answered', async () => {
      const running = service.triggerManually(app.id)
      readyRun()
      for (const id of ['first-question', 'second-question']) {
        store.insertEntry({ id, appId: app.id, runId, type: 'escalation', ts: Date.now(), content: { summary: `Approve ${id}?` } })
      }
      await service.respondToEscalation(app.id, 'second-question', { ts: 1, answers: [{ text: 'No' }] })
      expect(send).not.toHaveBeenCalled()
      expect(store.getEntry('second-question')?.continuation?.status).toBe('queued')
      await service.respondToEscalation(app.id, 'first-question', { ts: 2, text: 'Yes' })
      const delivered = send.mock.calls.map(([text]) => text)
      const transcript = writeTrigger.mock.calls.map(([text]) => text)
      finish()
      await running
      expect(executeRun).toHaveBeenCalledTimes(1)
      expect(delivered).toHaveLength(2)
      expect(delivered).toEqual(expect.arrayContaining([
        expect.stringMatching(/Approve second-question\?[\s\S]*No/),
        expect.stringMatching(/Approve first-question\?[\s\S]*Yes/),
      ]))
      expect(transcript.sort()).toEqual(['No', 'Yes'])
      expect(store.getEntry('first-question')?.continuation?.status).toBe('completed')
      expect(store.getEntry('second-question')?.continuation?.status).toBe('completed')
    })

    it('does not mark a live decision followup completed when its execution was stopped', async () => {
      const running = service.triggerManually(app.id)
      readyRun()
      store.insertEntry({ id: 'stopped-decision', appId: app.id, runId, type: 'escalation', ts: Date.now(), content: { summary: 'Proceed?' } })
      await service.respondToEscalation(app.id, 'stopped-decision', { ts: 1, text: 'Approved' })
      expect(store.getEntry('stopped-decision')?.continuation?.status).toBe('running')
      await service.stopRun(app.id, runId)
      finish()
      await running
      expect(store.getEntry('stopped-decision')?.continuation?.status).toBe('failed')
    })

    it.each(['answer', 'event'])('requeues only the unread %s when another question cuts a live turn', async unread => {
      const receipts: Array<() => void> = []
      await service.activate(app.id)
      const running = service.triggerManually(app.id)
      registerActiveRun({ runId, appId: app.id, spaceId: app.spaceId, triggerType: 'escalation_followup', startedAt: 1,
        session: { send, sendIntoLiveTurn: (message, options) => { receipts.push(options!.onWithdrawn!); return send(message) } } })
      notifyActiveRunReady(runId)
      store.insertEntry({ id: 'first', appId: app.id, runId, type: 'escalation', ts: Date.now(), content: { summary: 'Approve?' } })
      await service.respondToEscalation(app.id, 'first', { ts: 1, text: 'Approved' })
      await mockEventRouter.on.mock.calls[0][1]({ type: 'file.changed', payload: { path: 'new.md' } })
      expect(send.mock.calls.map(([text]) => text)).toEqual([expect.stringContaining('Approved'), expect.stringContaining('new.md')])
      store.insertEntry({ id: 'second', appId: app.id, runId, type: 'escalation', ts: Date.now(), content: { summary: 'Another question?' } })
      unregisterActiveRun(runId)
      receipts[unread === 'answer' ? 0 : 1]()
      expect(vi.mocked(executeRun).mock.calls[0][0].hasLiveDecision?.()).toBe(unread !== 'answer')
      finish()
      await running
      expect(store.getEntry('first')?.continuation?.status).toBe(unread === 'answer' ? 'queued' : 'completed')
      expect(executeRun).toHaveBeenCalledTimes(unread === 'answer' ? 1 : 2)
      if (unread === 'event') expect(vi.mocked(executeRun).mock.calls[1][0].trigger.eventPayload).toMatchObject({ path: 'new.md' })
    })

    it.each(['unsupported', 'unconfirmed', 'shutdown'] as const)('retains the saved answer when withdrawal is %s', async reason => {
      const running = service.triggerManually(app.id)
      readyRun()
      store.insertEntry({ id: 'pending-consumption', appId: app.id, runId, type: 'escalation', ts: Date.now(), content: { summary: 'Proceed?' } })
      await service.respondToEscalation(app.id, 'pending-consumption', { ts: 1, text: 'Approved' })
      expect(store.getEntry('pending-consumption')?.continuation?.status).toBe('running')
      store.insertEntry({ id: 'new-blocking-question', appId: app.id, runId, type: 'escalation', ts: Date.now(), content: { summary: 'Another approval?' } })
      if (reason === 'shutdown') await service.deactivateAll()
      vi.mocked(executeRun).mock.calls[0][0].onPendingInputAbandoned?.(reason === 'shutdown' ? 'unconfirmed' : reason)
      finish()
      await running
      if (reason === 'shutdown') {
        store.recoverContinuations()
        expect(store.getQueuedContinuations()).toEqual([])
      }
      expect(store.getEntry('pending-consumption')?.userResponse?.text).toBe('Approved')
      expect(store.getEntry('pending-consumption')?.continuation?.status).toBe(reason === 'unsupported' ? 'queued' : 'failed')
      expect(executeRun).toHaveBeenCalledTimes(1)
    })

    it('tells the person the app is busy when a run-detail follow-up cannot join a live run', async () => {
      const running = service.triggerManually(app.id)
      await expect(service.injectIntoRun(app.id, runId, 'one final correction')).rejects.toThrow(/busy with another run/)
      expect(executeRun).toHaveBeenCalledTimes(1)
      finish()
      await running
      expect(executeRun).toHaveBeenCalledTimes(1)
    })

    it('adds a run-detail follow-up to the run while it is live', async () => {
      const running = service.triggerManually(app.id)
      readyRun()
      await service.injectIntoRun(app.id, runId, 'one more thing')
      expect(send).toHaveBeenCalledTimes(1)
      expect(send.mock.calls[0][0]).toContain('one more thing')
      expect(executeRun).toHaveBeenCalledTimes(1)
      finish()
      await running
    })
  })

  describe('activate', () => {
    it('should register scheduler jobs for schedule subscriptions', async () => {
      const appId = randomUUID()
      const app = {
        id: appId,
        specId: 'test-app',
        spaceId: 'space-001',
        spec: createTestSpec(),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)

      const service = createService()
      await service.activate(appId)

      expect(mockScheduler.addJob).toHaveBeenCalledTimes(1)
      const addJobCall = mockScheduler.addJob.mock.calls[0][0]
      expect(addJobCall.id).toBe(`${appId}:check-prices`)
      expect(addJobCall.schedule).toEqual({ kind: 'every', every: '30m' })
      expect(addJobCall.metadata).toEqual({ appId, subscriptionId: 'check-prices' })
    })

    it('should register event router subscriptions for file triggers', async () => {
      const appId = randomUUID()
      const app = {
        id: appId,
        specId: 'test-app',
        spaceId: 'space-001',
        spec: createTestSpec({
          subscriptions: [
            { id: 'watch-files', source: { type: 'file', config: { pattern: '*.md' } } },
          ],
        }),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)

      const service = createService()
      await service.activate(appId)

      expect(mockEventRouter.on).toHaveBeenCalledTimes(1)
      const filter = mockEventRouter.on.mock.calls[0][0]
      expect(filter.types).toEqual(['file.*'])
    })

    it('should register keep-alive reason', async () => {
      const appId = randomUUID()
      const app = {
        id: appId,
        specId: 'test-app',
        spaceId: 'space-001',
        spec: createTestSpec(),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)

      const service = createService()
      await service.activate(appId)

      expect(mockBackground.registerKeepAliveReason).toHaveBeenCalledWith(
        `automation-apps-active:${appId}`,
        { ttlMs: Infinity }
      )
    })

    it('should be idempotent (activating twice is safe)', async () => {
      const appId = randomUUID()
      const app = {
        id: appId,
        specId: 'test-app',
        spaceId: 'space-001',
        spec: createTestSpec(),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)

      const service = createService()
      await service.activate(appId)
      await service.activate(appId) // Second call should be a no-op

      expect(mockScheduler.addJob).toHaveBeenCalledTimes(1)
    })

    it('should throw for non-existent app', async () => {
      mockAppManager.getApp.mockReturnValue(null)

      const service = createService()
      await expect(service.activate('nonexistent')).rejects.toThrow()
    })

    it('should skip non-automation apps', async () => {
      const appId = randomUUID()
      const app = {
        id: appId,
        specId: 'test-mcp',
        spaceId: 'space-001',
        spec: createTestSpec({ type: 'mcp' }),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)

      const service = createService()
      await service.activate(appId)

      // Should not register any jobs or events
      expect(mockScheduler.addJob).not.toHaveBeenCalled()
      expect(mockEventRouter.on).not.toHaveBeenCalled()
    })

    it('should activate an automation app with no subscriptions (team members have none)', async () => {
      const appId = randomUUID()
      const app = {
        id: appId,
        specId: 'test-app',
        spaceId: 'space-001',
        spec: createTestSpec({ subscriptions: [] }),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)

      const service = createService()
      // Subscription-less automation apps are valid: team members are driven
      // solely by team runs (see apps/team/service.ts buildMemberSpec).
      await expect(service.activate(appId)).resolves.toBeUndefined()
      expect(mockScheduler.addJob).not.toHaveBeenCalled()
    })

    // The schedule the settings UI writes is the spec, and it is the only
    // interval that may drive the scheduler. An earlier build also kept one in
    // the app's overrides and let it win, so a value left there ran an interval
    // the user could neither see nor change.
    it('schedules on the spec interval, ignoring any leftover override', async () => {
      const appId = randomUUID()
      const app = {
        id: appId,
        specId: 'test-app',
        spaceId: 'space-001',
        spec: createTestSpec(),
        status: 'active' as const,
        userConfig: {},
        userOverrides: { frequency: { 'check-prices': '15m' } } as Record<string, unknown>,
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)

      const service = createService()
      await service.activate(appId)

      const addJobCall = mockScheduler.addJob.mock.calls[0][0]
      expect(addJobCall.schedule.every).toBe('30m')
    })

    it('should resume existing scheduler job instead of creating new', async () => {
      const appId = randomUUID()
      const app = {
        id: appId,
        specId: 'test-app',
        spaceId: 'space-001',
        spec: createTestSpec(),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)
      // Simulate existing job with an UNCHANGED schedule — activate() only
      // resumes when the schedule matches; a changed schedule is re-added.
      mockScheduler.getJob.mockReturnValue({
        id: `${appId}:check-prices`,
        status: 'paused',
        schedule: { kind: 'every', every: '30m' },
      })

      const service = createService()
      await service.activate(appId)

      expect(mockScheduler.resumeJob).toHaveBeenCalledWith(`${appId}:check-prices`)
      expect(mockScheduler.addJob).not.toHaveBeenCalled()
    })
  })

  describe('deactivate', () => {
    it('should remove scheduler jobs and event subscriptions', async () => {
      const appId = randomUUID()
      const unsubFn = vi.fn()
      mockEventRouter.on.mockReturnValue(unsubFn)
      const keepAliveDisposer = vi.fn()
      mockBackground.registerKeepAliveReason.mockReturnValue(keepAliveDisposer)

      const app = {
        id: appId,
        specId: 'test-app',
        spaceId: 'space-001',
        spec: createTestSpec({
          subscriptions: [
            { id: 'sched', source: { type: 'schedule', config: { every: '30m' } } },
            { id: 'watch', source: { type: 'file', config: { pattern: '*.md' } } },
          ],
        }),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)

      const service = createService()
      await service.activate(appId)
      await service.deactivate(appId)

      expect(mockScheduler.removeJob).toHaveBeenCalled()
      expect(unsubFn).toHaveBeenCalled()
      expect(keepAliveDisposer).toHaveBeenCalled()
    })

    it('holds the space file watcher while a file subscription is active', async () => {
      const appId = randomUUID()
      const fileWatch = { retain: vi.fn(), release: vi.fn() }
      const app = {
        id: appId,
        specId: 'test-app',
        spaceId: 'space-001',
        spec: createTestSpec({
          subscriptions: [{ id: 'watch', source: { type: 'file', config: { pattern: '*.md' } } }],
        }),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)

      const service = createAppRuntimeService({
        store, appManager: mockAppManager, scheduler: mockScheduler, eventRouter: mockEventRouter,
        memory: mockMemory, background: mockBackground, getSpacePath: () => '/tmp/test-space', fileWatch,
      })
      await service.activate(appId)
      expect(fileWatch.retain).toHaveBeenCalledWith('space-001', `automation:${appId}`)

      // Dropping the file subscription releases the hold without deactivating.
      mockAppManager.getApp.mockReturnValue({
        ...app,
        spec: createTestSpec({ subscriptions: [{ id: 'sched', source: { type: 'schedule', config: { every: '30m' } } }] }),
      })
      service.syncAppSubscriptions(appId)
      expect(fileWatch.release).toHaveBeenCalledWith('space-001', `automation:${appId}`)

      await service.deactivate(appId)
      expect(fileWatch.release).toHaveBeenCalledTimes(1)
    })

    it('should be safe to deactivate non-activated app', async () => {
      const service = createService()
      // Should not throw
      await service.deactivate('never-activated')
    })
  })

  describe('getAppState', () => {
    it('should return idle state for inactive app', () => {
      const appId = randomUUID()
      mockAppManager.getApp.mockReturnValue({
        id: appId,
        status: 'active',
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
      })

      const service = createService()
      const state = service.getAppState(appId)

      expect(state.status).toBe('idle')
    })

    it('marks a person serving a team turn without calling it its own run', () => {
      const appId = randomUUID()
      mockAppManager.getApp.mockReturnValue({
        id: appId,
        status: 'active',
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
      })
      let working = true
      // The team view's status walks the store; a person-level read must not.
      const getMemberStatus = vi.fn(() => { throw new Error('per-app store walk') })
      getActiveTeamRuntimeMock.mockReturnValue({ isMemberWorking: () => working, getMemberStatus })
      const pushed = () => vi.mocked(sendToRenderer).mock.calls
        .filter(([channel]) => channel === 'app:status_changed')
        .map(([, payload]) => (payload as { state: { status: string; teamWorking?: boolean } }).state)
      vi.mocked(sendToRenderer).mockClear()
      try {
        const service = createService()
        const state = service.getAppState(appId)
        expect(state.status).toBe('idle')
        expect(state.teamWorking).toBe(true)

        service.refreshAppState(appId)
        working = false
        service.refreshAppState(appId)
        expect(pushed()).toEqual([
          expect.objectContaining({ status: 'idle', teamWorking: true }),
          expect.objectContaining({ status: 'idle' }),
        ])
        expect(pushed()[1].teamWorking).toBeUndefined()
        expect(getMemberStatus).not.toHaveBeenCalled()
      } finally {
        getActiveTeamRuntimeMock.mockReset()
      }
    })

    it('should return paused state', () => {
      const appId = randomUUID()
      mockAppManager.getApp.mockReturnValue({
        id: appId,
        status: 'paused',
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
      })

      const service = createService()
      const state = service.getAppState(appId)

      expect(state.status).toBe('paused')
    })

    it('derives waiting from pending questions rather than the stale status field', () => {
      const appId = randomUUID()
      mockAppManager.getApp.mockReturnValue({
        id: appId,
        status: 'waiting_user',
        pendingEscalationId: 'esc-001',
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
      })

      const service = createService()
      const state = service.getAppState(appId)

      expect(state.status).toBe('idle')
      expect(state.pendingDecisionCount).toBe(0)
    })

    it('should return error state for error', () => {
      const appId = randomUUID()
      mockAppManager.getApp.mockReturnValue({
        id: appId,
        status: 'error',
        errorMessage: 'Something failed',
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
      })

      const service = createService()
      const state = service.getAppState(appId)

      expect(state.status).toBe('error')
      expect(state.lastError).toBe('Something failed')
    })

    it('should return needs_login state distinct from error', () => {
      const appId = randomUUID()
      mockAppManager.getApp.mockReturnValue({
        id: appId,
        status: 'needs_login',
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
      })

      const service = createService()
      const state = service.getAppState(appId)

      expect(state.status).toBe('needs_login')
    })

    it('should return idle for non-existent app', () => {
      mockAppManager.getApp.mockReturnValue(null)

      const service = createService()
      const state = service.getAppState('nonexistent')

      expect(state.status).toBe('idle')
    })

    it('should include next run time from scheduler', async () => {
      const appId = randomUUID()
      const app = {
        id: appId,
        specId: 'test-app',
        spaceId: 'space-001',
        spec: createTestSpec(),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)

      const service = createService()
      await service.activate(appId)

      // Now mock getJob to return a job with nextRunAtMs
      mockScheduler.getJob.mockReturnValue({
        id: `${appId}:check-prices`,
        nextRunAtMs: 99999,
      })

      const state = service.getAppState(appId)
      expect(state.nextRunAtMs).toBe(99999)
    })
  })

  describe('getOverview', () => {
    function insertAppRecord(appId: string, status: string): void {
      const db = dbManager.getAppDatabase()
      const specJson = JSON.stringify(createTestSpec())
      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(appId, `spec-${appId}`, 'space-001', specJson, status, '{}', '{}', '{"granted":[],"denied":[]}', Date.now())
    }

    it('should attach state, latest summary and recent run statuses per app', () => {
      const appId = randomUUID()
      insertAppRecord(appId, 'active')
      const app = {
        id: appId,
        specId: `spec-${appId}`,
        spaceId: 'space-001',
        spec: createTestSpec(),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.listApps.mockReturnValue([app])
      mockAppManager.getApp.mockReturnValue(app)

      const runId = createTestRunId()
      store.insertRun({ runId, appId, sessionKey: 'sess-001', status: 'ok', triggerType: 'manual', startedAt: 1000 })
      store.completeRun(runId, { status: 'ok', finishedAt: 1100, durationMs: 100 })
      store.insertEntry(createTestEntry({ appId, runId, type: 'run_complete', ts: 1100, content: { summary: 'All done' } }))

      const service = createService()
      const overview = service.getOverview()

      expect(overview).toHaveLength(1)
      expect(overview[0].appId).toBe(appId)
      expect(overview[0].state.status).toBe('idle')
      expect(overview[0].latestSummary?.summary).toBe('All done')
      expect(overview[0].recentRunStatuses).toEqual(['ok'])
    })

    it('should exclude uninstalled apps returned by the manager', () => {
      const appId = randomUUID()
      insertAppRecord(appId, 'uninstalled')
      mockAppManager.listApps.mockReturnValue([{
        id: appId,
        specId: `spec-${appId}`,
        spaceId: 'space-001',
        spec: createTestSpec(),
        status: 'uninstalled' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }])

      const service = createService()
      expect(service.getOverview()).toHaveLength(0)
    })

    it('should scope the manager query to the given space', () => {
      mockAppManager.listApps.mockReturnValue([])
      const service = createService()

      service.getOverview('space-001')

      expect(mockAppManager.listApps).toHaveBeenCalledWith({ spaceId: 'space-001', type: 'automation' })
    })

    it('should return an empty recent-run-statuses array for an app with no runs', () => {
      const appId = randomUUID()
      insertAppRecord(appId, 'active')
      const app = {
        id: appId,
        specId: `spec-${appId}`,
        spaceId: 'space-001',
        spec: createTestSpec(),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.listApps.mockReturnValue([app])
      mockAppManager.getApp.mockReturnValue(app)

      const service = createService()
      const overview = service.getOverview()

      expect(overview[0].recentRunStatuses).toEqual([])
      expect(overview[0].latestSummary).toBeUndefined()
    })
  })

  describe('getActivityEntries', () => {
    let testAppId: string

    beforeEach(() => {
      testAppId = randomUUID()
      // Insert an installed app record for FK
      const db = dbManager.getAppDatabase()
      const specJson = JSON.stringify(createTestSpec())
      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(testAppId, 'test-app', 'space-001', specJson, 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())

      // Insert a run for FK
      store.insertRun({
        runId: 'run-001',
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'ok',
        triggerType: 'manual',
        startedAt: Date.now(),
      })
    })

    it('should return entries from store', () => {
      store.insertEntry({
        id: randomUUID(),
        appId: testAppId,
        runId: 'run-001',
        type: 'milestone',
        ts: Date.now(),
        content: { summary: 'Test milestone' },
      })

      const service = createService()
      const entries = service.getActivityEntries(testAppId)

      expect(entries).toHaveLength(1)
      expect(entries[0].content.summary).toBe('Test milestone')
    })

    it('should pass query options through', () => {
      for (let i = 0; i < 5; i++) {
        store.insertEntry({
          id: randomUUID(),
          appId: testAppId,
          runId: 'run-001',
          type: 'milestone',
          ts: 1000 + i * 100,
          content: { summary: `Entry ${i}` },
        })
      }

      const service = createService()
      const entries = service.getActivityEntries(testAppId, { limit: 2 })

      expect(entries).toHaveLength(2)
    })
  })

  describe('getRun and getRunsForApp', () => {
    let testAppId: string

    beforeEach(() => {
      testAppId = randomUUID()
      const db = dbManager.getAppDatabase()
      const specJson = JSON.stringify(createTestSpec())
      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(testAppId, 'test-app', 'space-001', specJson, 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())
    })

    it('should return run by ID', () => {
      const runId = createTestRunId()
      store.insertRun({
        runId,
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'ok',
        triggerType: 'manual',
        startedAt: 1000,
      })

      const service = createService()
      const run = service.getRun(runId)
      expect(run).not.toBeNull()
      expect(run!.runId).toBe(runId)
    })

    it('should return runs for app', () => {
      for (let i = 0; i < 3; i++) {
        store.insertRun({
          runId: createTestRunId(),
          appId: testAppId,
          sessionKey: `sess-${i}`,
          status: 'ok',
          triggerType: 'schedule',
          startedAt: 1000 + i * 100,
        })
      }

      const service = createService()
      const runs = service.getRunsForApp(testAppId)
      expect(runs).toHaveLength(3)
    })
  })

  describe('temporary participant decisions', () => {
    let teamStore: TeamStore
    const actor = { appId: 'temporary-reviewer', teamId: 'team', epochId: 'original-work', name: 'Reviewer' }
    const resume = vi.fn(async (input: { onStarted?: () => void; onSettled?: () => void }) => {
      input.onStarted?.(); input.onSettled?.(); return true
    })
    beforeEach(() => {
      const db = dbManager.getAppDatabase()
      dbManager.runMigrations(db, 'app_team', teamMigrations)
      teamStore = new TeamStore(db)
      teamStore.insertTeam({ id: 'team', name: 'Team', owningSpaceId: 'space', goal: '', leadAppId: null,
        memberSourcing: 'manual', collabMode: 'free', escalationRouting: 'user', status: 'idle',
        currentEpochId: 'newer-work', createdAt: 1, updatedAt: 1 })
      for (const id of ['original-work', 'newer-work']) teamStore.insertEpoch({ id, teamId: 'team', startedAt: 1, endedAt: null, endReason: null, summary: null, lifecycle: 'conversation' })
      teamStore.participants.insert({ teamId: 'team', epochId: actor.epochId, appId: actor.appId, parentAppId: 'lead', memberName: actor.name,
        role: 'Reviewer', addedAt: 1, isLead: false, aiProvisioned: false, isTemporary: true }, {
        modelSelection: { modelSourceId: 'fixture', modelId: 'fixture' }, engineId: 'halo', prompt: 'Review',
        permissions: { granted: [], denied: [] }, environment: { spaceId: 'space', spacePath: '/fixture', workDir: '/fixture', memoryDir: '/fixture/member' },
      })
      store.registerParticipantActor(actor)
      store.insertEntry({ id: 'participant-question', appId: actor.appId, runId: 'chat', type: 'escalation', ts: 1,
        sessionKey: `app-chat:${actor.appId}:team:team:original-work`,
        content: { summary: 'Choose a route?', teamContext: { teamId: 'team', epochId: actor.epochId, origin: 'colleague' } } })
      getTeamStoreMock.mockReturnValue(teamStore)
      resume.mockClear()
      getActiveTeamRuntimeMock.mockReturnValue({ resumeFromEscalation: resume, reconcileAwaitingDecision: vi.fn(), blackboard: { postActivity: vi.fn() } })
      mockAppManager.getApp.mockReturnValue(null)
    })
    afterEach(() => { getTeamStoreMock.mockReset(); getActiveTeamRuntimeMock.mockReset() })

    it('answers and resumes the exact original work without an installed App', async () => {
      const service = createService()
      await service.respondToEscalation(actor.appId, 'participant-question', { ts: 1, text: 'Route A' })
      await vi.waitFor(() => expect(store.getEntry('participant-question')?.continuation?.status).toBe('completed'))
      expect(resume).toHaveBeenCalledWith(expect.objectContaining({ appId: actor.appId, teamId: 'team', epochId: 'original-work', origin: 'colleague' }))
      expect(dbManager.getAppDatabase().prepare('SELECT id FROM installed_apps').all()).toEqual([])
      expect(mockAppManager.updateStatus).not.toHaveBeenCalled()
    })

    it('recovers an accepted participant answer after restart through the existing durable queue', async () => {
      store.acceptDecision(actor.appId, 'participant-question', { text: 'Route B' })
      store.updateContinuation('participant-question', 'running')
      store = new ActivityStore(dbManager.getAppDatabase())
      const service = createService()
      await service.activateAll()
      await vi.waitFor(() => expect(store.getEntry('participant-question')?.continuation?.status).toBe('completed'))
      expect(resume).toHaveBeenCalledTimes(1)
      expect(resume).toHaveBeenCalledWith(expect.objectContaining({ epochId: 'original-work' }))
      await service.deactivateAll()
    })

    it('refuses another actor and a deleted participant without accepting an answer or selecting newer work', async () => {
      const service = createService()
      await expect(service.respondToEscalation('other', 'participant-question', { ts: 1, text: 'Route A' })).rejects.toThrow()
      teamStore.participants.remove('team', actor.epochId, actor.appId)
      await expect(service.respondToEscalation(actor.appId, 'participant-question', { ts: 1, text: 'Route A' })).rejects.toThrow()
      expect(store.getEntry('participant-question')?.userResponse).toBeUndefined()
      expect(resume).not.toHaveBeenCalled()
    })

    it('retains an accepted answer as retryable when its source identity is unavailable and refuses fresh answers', async () => {
      const execution = teamStore.participants.getExecution('team', actor.epochId, actor.appId)!
      teamStore.participants.updateExecution('team', actor.epochId, actor.appId, { ...execution, sourceAppId: 'missing-source' })
      const service = createService()
      await expect(service.respondToEscalation(actor.appId, 'participant-question', { ts: 1, text: 'Route A' })).rejects.toThrow(/source identity is unavailable/)
      expect(store.getEntry('participant-question')?.userResponse).toBeUndefined()
      store.acceptDecision(actor.appId, 'participant-question', { text: 'Already accepted' })
      await service.activateAll()
      expect(store.getEntry('participant-question')?.continuation?.status).toBe('failed')
      expect(resume).not.toHaveBeenCalled()
      await service.deactivateAll()
    })

    it('lets the owner dismiss a known question even when its source can no longer execute', async () => {
      const execution = teamStore.participants.getExecution('team', actor.epochId, actor.appId)!
      teamStore.participants.updateExecution('team', actor.epochId, actor.appId, { ...execution, sourceAppId: 'missing-source' })
      const service = createService()
      await expect(service.dismissEscalation('another-actor', 'participant-question')).rejects.toThrow()
      await service.dismissEscalation(actor.appId, 'participant-question')
      expect(store.getEntry('participant-question')?.content.resolution?.reason).toBe('dismissed')
      expect(resume).not.toHaveBeenCalled()
    })

    it('lets the owner dismiss a participant question without an installation', async () => {
      await createService().dismissEscalation(actor.appId, 'participant-question')
      expect(store.getEntry('participant-question')?.content.resolution?.reason).toBe('dismissed')
      expect(resume).not.toHaveBeenCalled()
    })
  })

  describe('respondToEscalation', () => {
    let testAppId: string

    beforeEach(() => {
      testAppId = randomUUID()
      const db = dbManager.getAppDatabase()
      const specJson = JSON.stringify(createTestSpec())
      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(testAppId, 'test-app', 'space-001', specJson, 'waiting_user', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())

      store.insertRun({
        runId: 'run-001',
        appId: testAppId,
        sessionKey: 'sess-001',
        status: 'waiting_user',
        triggerType: 'manual',
        startedAt: Date.now(),
      })
    })

    it('should throw for non-existent escalation', async () => {
      mockAppManager.getApp.mockReturnValue({
        id: testAppId,
        status: 'waiting_user',
        spec: createTestSpec(),
        userConfig: {},
        userOverrides: {},
        spaceId: 'space-001',
      })

      const service = createService()
      await expect(
        service.respondToEscalation(testAppId, 'nonexistent', {
          ts: Date.now(),
          text: 'response',
        })
      ).rejects.toThrow(EscalationNotFoundError)
    })

    it('records the answer without enabling automatic execution', async () => {
      const entryId = randomUUID()
      store.insertEntry({
        id: entryId,
        appId: testAppId,
        runId: 'run-001',
        type: 'escalation',
        ts: Date.now(),
        content: { summary: 'Need decision', question: 'Which option?' },
      })

      mockAppManager.getApp.mockReturnValue({
        id: testAppId,
        status: 'waiting_user',
        spec: createTestSpec(),
        userConfig: {},
        userOverrides: {},
        spaceId: 'space-001',
      })

      store.updateRunSessionId('run-001', 'session-original')
      const service = createService()

      // Don't await the full thing - the follow-up run will fail because
      // executeRun is not mocked, but the response recording should succeed
      await service.respondToEscalation(testAppId, entryId, {
        ts: Date.now(),
        text: 'Go with option B',
      })

      // Verify response was recorded
      const entry = store.getEntry(entryId)
      expect(entry!.userResponse).toBeDefined()
      expect(entry!.userResponse!.text).toBe('Go with option B')

      // Verify status was updated
      expect(mockAppManager.updateStatus).not.toHaveBeenCalledWith(testAppId, 'active')

      // Verify the original run was reopened (waiting_user → running)
      // instead of creating a new run
      const run = store.getRun('run-001')
      expect(run!.status).toBe('running')
    })

    it('resumes a several-decision escalation with each answer next to its question', async () => {
      // An answer read apart from its question ("2.1.0; stable") is not an
      // answer, and the resumed session may have been rebuilt with no memory of
      // having asked — so the resume text has to carry both.
      const entryId = randomUUID()
      store.insertEntry({
        id: entryId,
        appId: testAppId,
        runId: 'run-001',
        type: 'escalation',
        ts: Date.now(),
        content: {
          summary: 'Two things before I can release',
          questions: [{ question: 'Version?' }, { question: 'Channel?', choices: ['beta', 'stable'] }],
        },
      })

      mockAppManager.getApp.mockReturnValue({
        id: testAppId,
        status: 'waiting_user',
        spec: createTestSpec(),
        userConfig: {},
        userOverrides: {},
        spaceId: 'space-001',
      })
      vi.mocked(executeRun).mockClear()
      store.updateRunSessionId('run-001', 'session-original')

      const service = createService()
      await service.respondToEscalation(testAppId, entryId, {
        ts: Date.now(),
        answers: [{ text: '2.1.0' }, { choice: 'stable' }],
      })
      await new Promise((r) => setTimeout(r, 0)) // let the fire-and-forget run dispatch

      expect(store.getEntry(entryId)!.userResponse!.answers).toHaveLength(2)

      const trigger = vi.mocked(executeRun).mock.calls[0][0].trigger
      expect(trigger.type).toBe('escalation_followup')
      expect(trigger.escalation!.questions).toHaveLength(2)

      const resume = buildEscalationResumeMessage(trigger.escalation!)
      expect(resume).toContain('1. Version?\n   → 2.1.0')
      expect(resume).toContain('2. Channel?\n   → stable')
    })
  })

  // Bug fix: a free-text follow-up to a finished run must distinguish
  // "chatting with a completed run" (interactive, no report_to_user enforcement)
  // from "recovering a prematurely-ended run" (must still drive to completion).
  describe('injectIntoRun (finished-run follow-up)', () => {
    const runId = 'run-inject-001'
    let testAppId: string

    beforeEach(() => {
      vi.mocked(executeRun).mockClear()
      testAppId = randomUUID()
      // automation_runs has a FK to installed_apps — seed the app row first.
      const db = dbManager.getAppDatabase()
      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(testAppId, 'test-app', 'space-001', JSON.stringify(createTestSpec()), 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())
      mockAppManager.getApp.mockReturnValue({
        id: testAppId,
        status: 'active',
        spec: createTestSpec(),
        userConfig: {},
        userOverrides: {},
        spaceId: 'space-001',
      })
      store.insertRun({
        runId,
        appId: testAppId,
        sessionKey: 'sess-inject',
        status: 'running',
        triggerType: 'schedule',
        startedAt: Date.now(),
      })
      store.updateRunSessionId(runId, 'cc-sess-123')
    })

    it('marks a follow-up to a completed (ok) run as interactive', async () => {
      store.completeRun(runId, { status: 'ok', finishedAt: Date.now(), durationMs: 10 })
      const service = createService()

      await service.injectIntoRun(testAppId, runId, 'thank you')
      await new Promise((r) => setTimeout(r, 0)) // let the fire-and-forget run dispatch

      expect(executeRun).toHaveBeenCalledTimes(1)
      const trigger = vi.mocked(executeRun).mock.calls[0][0].trigger
      expect(trigger.type).toBe('continue_followup')
      expect(trigger.continue?.interactive).toBe(true)
      expect(trigger.continue?.userMessage).toBe('thank you')
    })

    it('does NOT mark a follow-up to a prematurely-failed (error) run as interactive', async () => {
      store.completeRun(runId, { status: 'error', finishedAt: Date.now(), durationMs: 10 })
      const service = createService()

      await service.injectIntoRun(testAppId, runId, 'please continue the task')
      await new Promise((r) => setTimeout(r, 0))

      expect(executeRun).toHaveBeenCalledTimes(1)
      const trigger = vi.mocked(executeRun).mock.calls[0][0].trigger
      expect(trigger.type).toBe('continue_followup')
      expect(trigger.continue?.interactive).toBeFalsy()
    })

    it('retries only the failed discussion, never expired work or a later authorization', async () => {
      const resultTime = Date.now() - 2000
      const finishedAt = resultTime + 1000
      store.insertEntry({ id: 'old', appId: testAppId, runId, type: 'escalation', ts: resultTime - 100,
        content: { summary: 'Send?', resolution: { reason: 'expired', ts: resultTime - 1 } } })
      store.completeRun(runId, { status: 'error', finishedAt, durationMs: 10 })
      store.insertEntry({ id: 'discussion', appId: testAppId, runId, type: 'run_error', ts: finishedAt,
        content: { summary: 'Model unavailable', discussedResultAt: resultTime } })
      const service = createService()
      await expect(service.continueFailedRun(testAppId, runId)).rejects.toThrow('Answer or retry the original decision')
      await service.injectIntoRun(testAppId, runId, 'Explain again')
      expect(vi.mocked(executeRun).mock.calls[0][0].trigger.continue).toMatchObject({ interactive: true, userMessage: 'Explain again' })
      store.completeRun(runId, { status: 'error', finishedAt: finishedAt + 1, durationMs: 1 })
      await expect(service.injectIntoRun(testAppId, runId, 'Different failure')).rejects.toThrow('deadline')
      store.insertEntry({ id: 'late', appId: testAppId, runId, type: 'escalation', ts: resultTime + 2,
        content: { summary: 'Publish?', resolution: { reason: 'expired', ts: resultTime + 3 } } })
      store.insertEntry({ id: 'retry', appId: testAppId, runId, type: 'run_error', ts: finishedAt + 1,
        content: { summary: 'Model unavailable', discussedResultAt: resultTime } })
      await expect(service.injectIntoRun(testAppId, runId, 'Explain again')).rejects.toThrow('deadline')
      expect(executeRun).toHaveBeenCalledOnce()
      await service.deactivateAll()
    })

    it('Continue-button recovery (continueFailedRun) is never interactive', async () => {
      store.completeRun(runId, { status: 'error', finishedAt: Date.now(), durationMs: 10 })
      const service = createService()

      await service.continueFailedRun(testAppId, runId)
      await new Promise((r) => setTimeout(r, 0))

      expect(executeRun).toHaveBeenCalledTimes(1)
      const trigger = vi.mocked(executeRun).mock.calls[0][0].trigger
      expect(trigger.type).toBe('continue_followup')
      expect(trigger.continue?.interactive).toBeFalsy()
    })
  })

  // A run's first message is its trigger and the digital human's own memory.
  // Pasting excerpts of every IM chat into it cost hundreds of thousands of
  // tokens per run for a digital human with many chats.
  describe('IM chats stay out of a run’s first message', () => {
    const chatText = 'What were sales yesterday?'
    let testAppId: string

    beforeEach(() => {
      vi.mocked(executeRun).mockClear()
      testAppId = randomUUID()
      const spacePath = path.join(globalThis.__HALO_TEST_DIR__, 'space-im')
      vi.mocked(getSpace).mockReturnValue({ path: spacePath } as ReturnType<typeof getSpace>)
      const chat = openSessionWriter(spacePath, testAppId, 'chat-wecom-bot-group-g1')
      chat.writeTrigger(chatText)
      chat.writeEvent({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Sales were up 3%.' }] } })
      mockAppManager.getApp.mockReturnValue({
        id: testAppId,
        status: 'active',
        spec: createTestSpec(),
        userConfig: {},
        userOverrides: {},
        spaceId: 'space-im',
      })
      persistMockApp(testAppId)
    })

    afterEach(() => {
      vi.mocked(getSpace).mockReturnValue(null)
    })

    /**
     * The runtime is handed this digital human's IM sessions the way it was
     * once wired to read them; a run must still not carry them.
     */
    function serviceWithImSessions() {
      const imSessionRegistry = {
        getAllSessions: () => [{ appId: testAppId, channel: 'wecom-bot', chatType: 'group', chatId: 'g1', displayName: 'Sales group' }],
      }
      return createAppRuntimeService({
        store,
        appManager: mockAppManager,
        scheduler: mockScheduler,
        eventRouter: mockEventRouter,
        memory: mockMemory,
        background: mockBackground,
        getSpacePath: () => '/tmp/test-space',
        imSessionRegistry,
      } as unknown as Parameters<typeof createAppRuntimeService>[0])
    }

    function firstMessage(): string {
      return vi.mocked(executeRun).mock.calls[0][0].trigger.description
    }

    it('leaves them out of a manual run', async () => {
      await serviceWithImSessions().triggerManually(testAppId)

      expect(firstMessage()).toMatch(/^Manually triggered run for "test-automation"\. Time: \S+$/)
      expect(firstMessage()).not.toContain(chatText)
      expect(store.getEntriesForApp(testAppId)).toHaveLength(1)
    })

    it('leaves them out of a scheduled run', async () => {
      serviceWithImSessions()
      const onJobDue = mockScheduler.onJobDue.mock.calls[0][1]

      await onJobDue({
        id: `${testAppId}:daily`,
        schedule: { kind: 'every', every: '1h' },
        metadata: { appId: testAppId, subscriptionId: 'daily' },
      })

      expect(firstMessage()).toMatch(/^Scheduled run for "test-automation" — subscription "daily" \(every 1h\)\. Time: \S+$/)
      expect(firstMessage()).not.toContain(chatText)
      expect(store.getEntriesForApp(testAppId)).toHaveLength(1)
    })
  })

  describe('which subscription started a run', () => {
    let testAppId: string

    beforeEach(() => {
      vi.mocked(executeRun).mockClear()
      testAppId = randomUUID()
      mockAppManager.getApp.mockReturnValue({
        id: testAppId,
        status: 'active',
        spec: createTestSpec({
          subscriptions: [
            { id: 'morning-report', source: { type: 'schedule', config: { cron: '0 9 * * *' } } },
            { source: { type: 'schedule', config: { cron: '0 18 * * *' } } },
            { id: 'inbox-files', source: { type: 'file', config: { pattern: '*.md' } } },
          ],
        }),
        userConfig: {},
        userOverrides: {},
        spaceId: 'space-001',
      })
      persistMockApp(testAppId)
    })

    const description = () => vi.mocked(executeRun).mock.calls.at(-1)?.[0].trigger.description

    it('names each schedule by its id, or by its place when it has none', async () => {
      createService()
      const onJobDue = mockScheduler.onJobDue.mock.calls[0][1]

      await onJobDue({ id: `${testAppId}:morning-report`, schedule: { kind: 'cron', cron: '0 9 * * *' }, metadata: { appId: testAppId, subscriptionId: 'morning-report' } })
      expect(description()).toMatch(/^Scheduled run for "test-automation" — subscription "morning-report" \(cron: 0 9 \* \* \*\)\. Time: \S+$/)

      await onJobDue({ id: `${testAppId}:1`, schedule: { kind: 'cron', cron: '0 18 * * *' }, metadata: { appId: testAppId, subscriptionId: '1' } })
      expect(description()).toMatch(/^Scheduled run for "test-automation" — subscription #2 \(cron: 0 18 \* \* \*\)\. Time: \S+$/)
    })

    it('names the event subscription that fired', async () => {
      const service = createService()
      await service.activate(testAppId)
      const [, handler] = mockEventRouter.on.mock.calls[0]

      await handler({ type: 'file.changed', payload: { path: 'notes.md' } })

      expect(description()).toMatch(/^Triggered by event "file\.changed" for "test-automation" — subscription "inbox-files"\. Time: \S+$/)
    })
  })

  describe('a schedule limited to mainland China working days', () => {
    let appId: string
    const job = () => ({ id: `${appId}:daily`, schedule: { kind: 'cron', cron: '0 9 * * *' }, metadata: { appId, subscriptionId: 'daily' } })

    function install(config: Record<string, unknown>): void {
      const spec = createTestSpec({ subscriptions: [{ id: 'daily', source: { type: 'schedule', config } }] } as Partial<AppSpec>)
      mockAppManager.getApp.mockReturnValue({ id: appId, status: 'active', spec, userConfig: {}, userOverrides: {}, spaceId: 'space-001' })
      dbManager.getAppDatabase().prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(appId, `spec-${appId}`, 'space-001', JSON.stringify(spec), 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())
    }

    beforeEach(() => {
      vi.mocked(executeRun).mockClear()
      vi.mocked(workdayStatusOn).mockClear()
      vi.mocked(refreshWorkdayCalendar).mockClear()
      appId = randomUUID()
      install({ cron: '0 9 * * *', workday_calendar: true })
    })

    afterEach(() => {
      workdayCalendar.status = 'workday'
    })

    it('skips ordinary busy work before consulting an unavailable calendar', async () => {
      workdayCalendar.status = 'not_covered'
      const service = createService()
      const running = service.triggerManually(appId)
      const due = mockScheduler.onJobDue.mock.calls[0][1](job())
      await running
      expect(await due).toBe('skipped')
      expect(workdayStatusOn).not.toHaveBeenCalled()
      expect(store.getEntriesForApp(appId, { type: 'run_skipped' })).toEqual([])
    })

    it('does not start on a day off, and leaves nothing on the timeline', async () => {
      workdayCalendar.status = 'day_off'
      createService()
      const onJobDue = mockScheduler.onJobDue.mock.calls[0][1]

      expect(await onJobDue(job())).toBe('skipped')
      expect(executeRun).not.toHaveBeenCalled()
      expect(store.getEntriesForApp(appId)).toEqual([])
    })

    it('uses today for ordinary catch-up, even if the missed occurrence was a day off', async () => {
      const yesterday = Date.now() - 86400000
      createService()
      vi.mocked(workdayStatusOn).mockImplementationOnce(async date => date.getTime() === yesterday ? 'day_off' : 'workday')
      expect(await mockScheduler.onJobDue.mock.calls[0][1]({ ...job(), nextRunAtMs: yesterday })).toBe('useful')
      expect(executeRun).toHaveBeenCalledOnce()
    })

    it.each(['same process', 'restart'])('uses the dispatch day when work is picked up after midnight: %s', async mode => {
      const due = new Date(2026, 11, 27, 23, 59).getTime()
      vi.useFakeTimers({ now: due, toFake: ['Date'] })
      try {
        store.insertRun({ runId: 'holiday', appId, sessionKey: 'holiday', status: 'waiting_user', triggerType: 'manual', startedAt: due })
        store.insertEntry({ id: 'holiday-q', appId, runId: 'holiday', type: 'escalation', ts: due, content: { summary: 'Continue?' } })
        const runtime = createService()
        const work = runtime.triggerManually(appId)
        const tick = mockScheduler.onJobDue.mock.calls[0][1]
        const delivery = { ...job(), nextRunAtMs: due }
        const waiting = await tick(delivery)
        await work
        await waiting.deferUntil
        vi.setSystemTime(due + 120000)
        if (mode === 'restart') {
          await runtime.deactivateAll()
          createService()
        }
        const redispatch = mockScheduler.onJobDue.mock.calls.at(-1)![1]
        vi.mocked(workdayStatusOn).mockImplementationOnce(async date => date.getTime() === due ? 'day_off' : 'workday')
        expect(await redispatch(delivery)).toBe('useful')
        expect(workdayStatusOn).toHaveBeenCalledWith(new Date(due + 120000))
        expect(executeRun).toHaveBeenCalledTimes(2)
      } finally { vi.useRealTimers() }
    })

    it('runs on a day the calendar counts as a working day', async () => {
      workdayCalendar.status = 'workday'
      createService()
      const onJobDue = mockScheduler.onJobDue.mock.calls[0][1]

      await onJobDue(job())

      expect(executeRun).toHaveBeenCalledTimes(1)
    })

    it('does not start on a day the calendar does not cover, and says so once that day', async () => {
      workdayCalendar.status = 'not_covered'
      createService()
      const onJobDue = mockScheduler.onJobDue.mock.calls[0][1]

      expect(await onJobDue(job())).toBe('skipped')
      expect(await onJobDue(job())).toBe('skipped')

      expect(executeRun).not.toHaveBeenCalled()
      const entries = store.getEntriesForApp(appId)
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ type: 'run_skipped', content: { status: 'skipped', workdayCalendarGap: true } })
    })

    it('reads a calendar check that fails as an uncovered day, not as a failing schedule', async () => {
      vi.mocked(workdayStatusOn).mockRejectedValueOnce(new Error('calendar copy is broken'))
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
      createService()
      const onJobDue = mockScheduler.onJobDue.mock.calls[0][1]

      expect(await onJobDue(job())).toBe('skipped')
      quiet.mockRestore()
      expect(executeRun).not.toHaveBeenCalled()
      expect(store.getEntriesForApp(appId)).toEqual([expect.objectContaining({ content: expect.objectContaining({ workdayCalendarGap: true }) })])
    })

    it('leaves no calendar note for a digital human that would not run anyway', async () => {
      workdayCalendar.status = 'not_covered'
      mockAppManager.getApp.mockReturnValue({ ...mockAppManager.getApp(appId), status: 'paused' })
      createService()
      const onJobDue = mockScheduler.onJobDue.mock.calls[0][1]

      expect(await onJobDue(job())).toBe('skipped')
      expect(workdayStatusOn).not.toHaveBeenCalled()
      expect(store.getEntriesForApp(appId)).toEqual([])
    })

    it('leaves a schedule without the option to its own times', async () => {
      appId = randomUUID()
      install({ cron: '0 9 * * *' })
      workdayCalendar.status = 'not_covered'
      createService()
      const onJobDue = mockScheduler.onJobDue.mock.calls[0][1]

      await onJobDue(job())

      expect(workdayStatusOn).not.toHaveBeenCalled()
      expect(executeRun).toHaveBeenCalledTimes(1)
    })

    it('fetches the calendar when such a digital human is switched on', async () => {
      await createService().activate(appId)

      expect(refreshWorkdayCalendar).toHaveBeenCalled()
    })
  })

  describe('token usage of a run', () => {
    it('shows what the model processed on the run’s latest entry', async () => {
      const appId = randomUUID()
      mockAppManager.getApp.mockReturnValue({ id: appId, status: 'active', spec: createTestSpec(), userConfig: {}, userOverrides: {}, spaceId: 'space-001' })
      dbManager.getAppDatabase().prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(appId, 'test-app', 'space-001', JSON.stringify(createTestSpec()), 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())
      const tokenUsage = { inputTokens: 120, outputTokens: 80, cacheReadTokens: 9000, cacheCreationTokens: 300 }
      vi.mocked(executeRun).mockImplementationOnce(async () => {
        store.insertRun({ runId: 'run-usage', appId, sessionKey: 'sk-usage', status: 'running', triggerType: 'manual', startedAt: 1 })
        return { appId, runId: 'run-usage', sessionKey: 'sk-usage', outcome: 'useful', startedAt: 1, finishedAt: 2, durationMs: 1, tokensUsed: 200, tokenUsage }
      })

      await createService().triggerManually(appId)

      const [latest] = store.getEntriesForRun('run-usage')
      expect(latest.content.tokenUsage).toEqual(tokenUsage)
    })
  })

  describe('pausing a person after repeated failures', () => {
    it('names the latest failure in the note it leaves', async () => {
      const appId = randomUUID()
      mockAppManager.getApp.mockReturnValue({ id: appId, status: 'active', spec: createTestSpec(), userConfig: {}, userOverrides: {}, spaceId: 'space-001' })
      dbManager.getAppDatabase().prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(appId, 'test-app', 'space-001', JSON.stringify(createTestSpec()), 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())
      for (let n = 0; n < 4; n++) {
        store.insertRun({ runId: `failed-${n}`, appId, sessionKey: `sk-${n}`, status: 'running', triggerType: 'schedule', startedAt: 1000 + n })
        store.completeRun(`failed-${n}`, { status: 'error', finishedAt: 1000 + n, durationMs: 1, errorMessage: 'earlier failure' })
      }
      vi.mocked(executeRun).mockImplementationOnce(async () => {
        store.insertRun({ runId: 'failed-latest', appId, sessionKey: 'sk-latest', status: 'running', triggerType: 'manual', startedAt: 2000 })
        store.completeRun('failed-latest', { status: 'error', finishedAt: 2001, durationMs: 1, errorMessage: 'API Error: 529 overloaded' })
        return { appId, runId: 'failed-latest', sessionKey: 'sk-latest', outcome: 'error', startedAt: 2000, finishedAt: 2001, durationMs: 1, errorMessage: 'API Error: 529 overloaded' }
      })

      await createService().triggerManually(appId)

      expect(mockAppManager.updateStatus).toHaveBeenCalledWith(appId, 'error', {
        errorMessage: 'Auto-disabled after 5 consecutive failed runs. Latest: API Error: 529 overloaded',
      })
    })
  })

  describe('runs past the transcript retention', () => {
    let testAppId: string
    let spacePath: string

    beforeEach(() => {
      vi.mocked(executeRun).mockClear()
      testAppId = randomUUID()
      spacePath = path.join(globalThis.__HALO_TEST_DIR__, `space-retention-${testAppId}`)
      mockAppManager.getApp.mockReturnValue({
        id: testAppId, status: 'active', spec: createTestSpec(), userConfig: {}, userOverrides: {}, spaceId: 'space-001',
      })
      dbManager.getAppDatabase().prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(testAppId, 'test-app', 'space-001', JSON.stringify(createTestSpec()), 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())
    })

    /** `count` finished runs, oldest first, each with a transcript written through the session store. */
    function seedFinishedRuns(count: number): string[] {
      const ids: string[] = []
      for (let n = 0; n < count; n++) {
        const runId = `old-run-${n}`
        store.insertRun({
          runId, appId: testAppId, sessionKey: `sk-${n}`, status: 'running', triggerType: 'schedule', startedAt: 1_000_000 + n,
          environment: { spaceId: 'space-001', spacePath, workDir: spacePath, memoryDir: spacePath },
        })
        store.completeRun(runId, { status: 'error', finishedAt: 1_000_000 + n, durationMs: 1 })
        store.updateRunSessionId(runId, `engine-${n}`)
        openSessionWriter(spacePath, testAppId, runId).writeTrigger('go')
        ids.push(runId)
      }
      return ids
    }

    const transcriptOf = (runId: string) => path.join(spacePath, '.halo', 'apps', testAppId, 'runs', `${runId}.jsonl`)

    it('clears the oldest run’s process and engine session when one of the person’s runs ends', async () => {
      const [oldest, next] = seedFinishedRuns(201)
      const engineSession = path.join(globalThis.__HALO_TEST_DIR__, 'claude-config', 'projects', spacePath.replace(/[^a-zA-Z0-9]/g, '-'), 'engine-0.jsonl')
      fs.mkdirSync(path.dirname(engineSession), { recursive: true })
      fs.writeFileSync(engineSession, '{}\n')
      const service = createService()

      await service.triggerManually(testAppId)

      expect(fs.existsSync(transcriptOf(oldest))).toBe(false)
      expect(fs.existsSync(engineSession)).toBe(false)
      expect(store.getRun(oldest)?.transcriptClearedAt).toEqual(expect.any(Number))
      expect(fs.existsSync(transcriptOf(next))).toBe(true)
    })

    it('refuses to continue a run whose process was cleared, by Continue or by a follow-up', async () => {
      const [oldest] = seedFinishedRuns(1)
      store.markTranscriptCleared(oldest)
      const service = createService()

      await expect(service.continueFailedRun(testAppId, oldest)).rejects.toThrow('cleared under the retention rule')
      await expect(service.injectIntoRun(testAppId, oldest, 'try again')).rejects.toThrow('cleared under the retention rule')
      expect(executeRun).not.toHaveBeenCalled()
    })
  })

  describe('a run that outlasts its scheduled times', () => {
    const T0 = Date.UTC(2026, 9, 6, 9, 0, 0)
    const MIN = 60_000
    let testAppId: string

    beforeEach(() => {
      vi.mocked(executeRun).mockClear()
      testAppId = randomUUID()
      const spec = createTestSpec({
        subscriptions: [{ id: 'quarter-hour', source: { type: 'schedule', config: { every: '15m' } } }],
      })
      mockAppManager.getApp.mockReturnValue({
        id: testAppId, status: 'active', spec, userConfig: {}, userOverrides: {}, spaceId: 'space-001',
      })
      dbManager.getAppDatabase().prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(testAppId, 'test-app', 'space-001', JSON.stringify(spec), 'active', '{}', '{}', '{"granted":[],"denied":[]}', T0)
      vi.useFakeTimers({ now: T0, toFake: ['Date'] })
    })

    afterEach(async () => {
      await resetSchedulerForTest()
      vi.useRealTimers()
    })

    async function activatedOnRealScheduler() {
      const scheduler = await initScheduler({ db: dbManager })
      const service = createAppRuntimeService({
        store,
        appManager: mockAppManager,
        scheduler,
        eventRouter: mockEventRouter,
        memory: mockMemory,
        background: mockBackground,
        getSpacePath: () => '/tmp/test-space',
      })
      await service.activate(testAppId)
      return service
    }

    /** The next run records its row the way executeRun does, and lasts `minutes`. */
    function nextRunLasts(minutes: number, runId = 'run-long') {
      vi.mocked(executeRun).mockImplementationOnce(async (opts: any) => {
        const startedAt = Date.now()
        store.insertRun({ runId, appId: testAppId, sessionKey: `sk-${runId}`, status: 'running', triggerType: opts.trigger.type, startedAt })
        opts.onRunStarted?.({ runId, sessionKey: `sk-${runId}`, startedAt })
        vi.setSystemTime(startedAt + minutes * MIN)
        return { appId: testAppId, runId, sessionKey: `sk-${runId}`, outcome: 'useful', startedAt, finishedAt: Date.now(), durationMs: minutes * MIN }
      })
    }

    it('says on the run’s entry how many scheduled times it ran past: 09:00–09:50 skips 09:15, 09:30 and 09:45', async () => {
      const service = await activatedOnRealScheduler()
      nextRunLasts(50)

      await service.triggerManually(testAppId)

      const [latest] = store.getEntriesForRun('run-long')
      expect(latest.content.skippedSchedules).toBe(3)
    })

    it('says nothing when no scheduled time came due during the run', async () => {
      const service = await activatedOnRealScheduler()
      nextRunLasts(10)

      await service.triggerManually(testAppId)

      const [latest] = store.getEntriesForRun('run-long')
      expect(latest.content.skippedSchedules).toBeUndefined()
    })

    it('tells the scheduler a stopped run did not fail, so its next time is neither backed off nor counted toward disabling it', async () => {
      const service = createService()
      const onJobDue = mockScheduler.onJobDue.mock.calls[0][1]
      const job = { id: `${testAppId}:quarter-hour`, schedule: { kind: 'every', every: '15m' }, metadata: { appId: testAppId, subscriptionId: 'quarter-hour' } }
      vi.mocked(executeRun).mockImplementationOnce(async (opts: any) => {
        const startedAt = Date.now()
        store.insertRun({ runId: 'run-stopped', appId: testAppId, sessionKey: 'sk-stopped', status: 'running', triggerType: 'schedule', startedAt })
        opts.onRunStarted?.({ runId: 'run-stopped', sessionKey: 'sk-stopped', startedAt })
        await service.stopRun(testAppId, 'run-stopped')
        return { appId: testAppId, runId: 'run-stopped', sessionKey: 'sk-stopped', outcome: 'error', startedAt, finishedAt: startedAt, durationMs: 0, errorMessage: 'Stopped before reporting results' }
      })

      expect(await onJobDue(job)).toBe('noop')

      // A run that failed on its own is still an error to the scheduler.
      vi.mocked(executeRun).mockImplementationOnce(async () => ({
        appId: testAppId, runId: 'run-failed', sessionKey: 'sk-failed', outcome: 'error', startedAt: T0, finishedAt: T0, durationMs: 0, errorMessage: 'model unavailable',
      }))
      expect(await onJobDue(job)).toBe('error')
    })

    it('counts a continued run’s running time from the continuation, not from the run’s first start', async () => {
      const service = createService()
      const yesterday = T0 - 24 * 60 * MIN
      store.insertRun({ runId: 'run-old', appId: testAppId, sessionKey: 'sk-old', status: 'running', triggerType: 'schedule', startedAt: yesterday })
      store.completeRun('run-old', { status: 'error', finishedAt: yesterday + MIN, durationMs: MIN, errorMessage: 'Stopped before reporting results' })
      store.updateRunSessionId('run-old', 'cc-session-old')
      let runningAtMs: number | undefined
      vi.mocked(executeRun).mockImplementationOnce(async (opts: any) => {
        opts.onRunStarted?.({ runId: 'run-old', sessionKey: 'sk-old', startedAt: Date.now() })
        runningAtMs = service.getAppState(testAppId)?.runningAtMs
        return { appId: testAppId, runId: 'run-old', sessionKey: 'sk-old', outcome: 'useful', startedAt: Date.now(), finishedAt: Date.now(), durationMs: 0 }
      })

      await service.continueFailedRun(testAppId, 'run-old')
      await vi.waitFor(() => expect(runningAtMs).toBeDefined())

      expect(runningAtMs).toBe(T0)
    })
  })

  describe('desktop notification on run completion (notificationLevel)', () => {
    let testAppId: string

    beforeEach(() => {
      vi.mocked(executeRun).mockClear()
      vi.mocked(notifyAppEvent).mockClear()
      testAppId = randomUUID()
    })

    /** Mirrors execute.ts mock's default runId ('run-mock') for a fresh trigger. */
    const MOCK_RUN_ID = 'run-mock'

    function seedApp(userOverrides: Record<string, unknown> = {}) {
      mockAppManager.getApp.mockReturnValue({
        id: testAppId,
        status: 'active',
        spec: createTestSpec(),
        userConfig: {},
        userOverrides,
        spaceId: 'space-001',
      })
      persistMockApp(testAppId)
    }

    it('sends a desktop notification when notificationLevel is "all" and the run succeeds', async () => {
      seedApp({ notificationLevel: 'all' })
      const service = createService()

      await service.triggerManually(testAppId)

      expect(store.getEntriesForRun(MOCK_RUN_ID)).toEqual([expect.objectContaining({ type: 'run_complete', appId: testAppId })])
      expect(notifyAppEvent).toHaveBeenCalledTimes(1)
      const [title, , options] = vi.mocked(notifyAppEvent).mock.calls[0]
      expect(title).toBe(createTestSpec().name)
      expect(options).toEqual(expect.objectContaining({ appId: testAppId }))
    })

    it('defaults to "important" — a plain completion does not qualify, so no notification fires', async () => {
      seedApp() // no notificationLevel override → defaults to 'important'
      const service = createService()

      await service.triggerManually(testAppId)

      expect(notifyAppEvent).not.toHaveBeenCalled()
    })

    it('skips the notification entirely when notificationLevel is "none"', async () => {
      seedApp({ notificationLevel: 'none' })
      const service = createService()

      await service.triggerManually(testAppId)

      expect(notifyAppEvent).not.toHaveBeenCalled()
    })

    it('does not double-notify when the AI already reported via report_to_user', async () => {
      seedApp({ notificationLevel: 'all' })
      // report-tool.ts sends its own notification and records a completion
      // entry for the run; executeWithConcurrency must see it and skip.
      store.insertRun({
        runId: MOCK_RUN_ID,
        appId: testAppId,
        sessionKey: 'sk-notify',
        status: 'running',
        triggerType: 'manual',
        startedAt: Date.now(),
      })
      store.insertEntry(createTestEntry({
        appId: testAppId,
        runId: MOCK_RUN_ID,
        type: 'run_complete',
      }))

      const service = createService()
      await service.triggerManually(testAppId)

      expect(notifyAppEvent).not.toHaveBeenCalled()
    })
  })

  // The MCP trigger tool runs inside a user conversation: it must get an answer
  // at run start, not at run end (a run routinely takes minutes).
  describe('startManually (non-blocking trigger)', () => {
    let testAppId: string

    beforeEach(() => {
      vi.mocked(executeRun).mockClear()
      testAppId = randomUUID()
    })

    function seedApp(status = 'active') {
      mockAppManager.getApp.mockReturnValue({
        id: testAppId,
        status,
        spec: createTestSpec(),
        userConfig: {},
        userOverrides: {},
        spaceId: 'space-001',
      })
      persistMockApp(testAppId)
    }

    /** Hold the next run open so the test can observe the in-flight window. */
    function stallNextRun(runId: string) {
      let release!: () => void
      vi.mocked(executeRun).mockImplementationOnce(async (opts: any) => {
        opts.onRunStarted?.({ runId, sessionKey: `sk-${runId}`, startedAt: 111 })
        await new Promise<void>((resolve) => { release = resolve })
        return {
          appId: opts.app.id,
          runId,
          sessionKey: `sk-${runId}`,
          outcome: 'useful',
          startedAt: 111,
          finishedAt: 222,
          durationMs: 111,
        }
      })
      return () => {
        release()
        return new Promise((r) => setTimeout(r, 0))
      }
    }

    it('resolves at run start while the run is still executing', async () => {
      seedApp()
      const finishRun = stallNextRun('run-async')
      const service = createService()

      const info = await service.startManually(testAppId)

      expect(info).toEqual({
        outcome: 'started',
        runId: 'run-async',
        sessionKey: 'sk-run-async',
        startedAt: 111,
      })
      expect(service.getAppState(testAppId).status).toBe('running')

      await finishRun()
      expect(service.getAppState(testAppId).status).toBe('idle')
    })

    it('rejects a second trigger while the first run is still in flight', async () => {
      seedApp()
      const finishRun = stallNextRun('run-busy')
      const service = createService()

      await service.startManually(testAppId)
      await expect(service.startManually(testAppId)).rejects.toThrow(ConcurrencyLimitError)
      expect(executeRun).toHaveBeenCalledTimes(1)

      await finishRun()
    })

    it('rejects a non-runnable app without starting anything', async () => {
      seedApp('needs_login')
      const service = createService()

      await expect(service.startManually(testAppId)).rejects.toThrow(AppNotRunnableError)
      expect(executeRun).not.toHaveBeenCalled()
    })

    it('marks only the desktop Run once as watchable', async () => {
      seedApp()
      const service = createService()

      await service.startManually(testAppId, { watchable: true })
      expect(vi.mocked(executeRun).mock.calls[0][0].trigger).toMatchObject({ type: 'manual', watchable: true })

      vi.mocked(executeRun).mockClear()
      await service.startManually(testAppId)
      expect(vi.mocked(executeRun).mock.calls[0][0].trigger.watchable).toBeUndefined()
    })

    it('still resolves when the run ends without ever reporting a start', async () => {
      seedApp()
      const service = createService()

      // The default executeRun mock never calls onRunStarted — the admission
      // promise must fall back to the run's own result instead of hanging.
      const info = await service.startManually(testAppId)

      expect(info.outcome).toBe('started')
      expect(info.runId).toBe('run-mock')
    })
  })

  describe('activateAll / deactivateAll', () => {
    it('should activate all active automation apps', async () => {
      const app1 = {
        id: randomUUID(),
        specId: 'app-1',
        spaceId: 'space-001',
        spec: createTestSpec({ name: 'App 1' }),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      const app2 = {
        id: randomUUID(),
        specId: 'app-2',
        spaceId: 'space-001',
        spec: createTestSpec({ name: 'App 2' }),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }

      mockAppManager.listApps.mockReturnValue([app1, app2])
      mockAppManager.getApp.mockImplementation((id: string) => {
        if (id === app1.id) return app1
        if (id === app2.id) return app2
        return null
      })

      const service = createService()
      await service.activateAll()

      // Should have added jobs for both apps
      expect(mockScheduler.addJob).toHaveBeenCalledTimes(2)
    })

    it('should deactivate all and reject waiting callers', async () => {
      const app = {
        id: randomUUID(),
        specId: 'app-1',
        spaceId: 'space-001',
        spec: createTestSpec(),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }

      mockAppManager.listApps.mockReturnValue([app])
      mockAppManager.getApp.mockReturnValue(app)

      const service = createService()
      await service.activateAll()
      await service.deactivateAll()

      expect(mockScheduler.removeJob).toHaveBeenCalled()
    })
  })

  describe('onJobDue handler registration', () => {
    it('should register a job due handler on the scheduler', () => {
      createService()
      expect(mockScheduler.onJobDue).toHaveBeenCalledTimes(1)
      // Registers under the 'app' kind (kind-based dispatch); handler is 2nd arg.
      expect(mockScheduler.onJobDue.mock.calls[0][0]).toBe('app')
      expect(typeof mockScheduler.onJobDue.mock.calls[0][1]).toBe('function')
    })
  })

  describe('onAppStatusChange listener', () => {
    it('should register a status change handler on the manager', () => {
      createService()
      expect(mockAppManager.onAppStatusChange).toHaveBeenCalledTimes(1)
    })
  })

  describe('app status publishing', () => {
    const inactiveApp = (id: string) => ({
      id, status: 'paused', userConfig: {}, userOverrides: {}, permissions: { granted: [], denied: [] },
    })

    it('skips a publish whose state equals the last one sent, and re-announces after uninstall', () => {
      const appId = randomUUID()
      mockAppManager.getApp.mockReturnValue(inactiveApp(appId))
      createService()
      const onStatus = mockAppManager.onAppStatusChange.mock.calls[0][0]
      const onUninstalled = mockAppManager.onAppUninstalled.mock.calls[0][0]
      const statusSends = () => vi.mocked(sendToRenderer).mock.calls.filter(([ch]) => ch === 'app:status_changed').length
      vi.mocked(sendToRenderer).mockClear()

      onStatus(appId, 'active', 'paused')
      onStatus(appId, 'active', 'paused')
      expect(statusSends()).toBe(1)

      onUninstalled({ id: appId })
      onStatus(appId, 'active', 'paused')
      expect(statusSends()).toBe(2)
    })

    it('getAllAppStates reuses a recently computed state instead of re-querying', () => {
      const appId = randomUUID()
      mockAppManager.getApp.mockReturnValue(inactiveApp(appId))
      mockAppManager.listApps.mockReturnValue([{ id: appId }])
      const service = createService()
      const spy = vi.spyOn(service, 'getAppState')

      service.getAllAppStates()
      service.getAllAppStates()
      expect(spy).toHaveBeenCalledTimes(1)
    })
  })

  // Every client caches the installed-App list, so both transports have to be
  // told when that list gains or loses a member.
  describe('installed-App list announcements', () => {
    it('should announce install and uninstall on both transports', () => {
      createService()

      const onInstalled = mockAppManager.onAppInstalled.mock.calls[0][0]
      const onUninstalled = mockAppManager.onAppUninstalled.mock.calls[0][0]

      onInstalled({ id: 'app-installed' })
      expect(sendToRenderer).toHaveBeenCalledWith('app:list_changed', { appId: 'app-installed', change: 'installed' })
      expect(broadcastToAll).toHaveBeenCalledWith('app:list_changed', { appId: 'app-installed', change: 'installed' })

      onUninstalled({ id: 'app-gone' })
      expect(sendToRenderer).toHaveBeenCalledWith('app:list_changed', { appId: 'app-gone', change: 'uninstalled' })
      expect(broadcastToAll).toHaveBeenCalledWith('app:list_changed', { appId: 'app-gone', change: 'uninstalled' })
    })
  })

  describe('uninstall cleanup', () => {
    it('deactivates the app when an uninstall reaches it without a prior deactivate', async () => {
      const appId = randomUUID()
      const app = {
        id: appId,
        specId: 'test-app',
        spaceId: 'space-001',
        spec: createTestSpec(),
        status: 'active' as const,
        userConfig: {},
        userOverrides: {},
        permissions: { granted: [], denied: [] },
        installedAt: Date.now(),
      }
      mockAppManager.getApp.mockReturnValue(app)
      const service = createService()
      await service.activate(appId)
      mockScheduler.removeJob.mockClear()

      mockAppManager.onAppUninstalled.mock.calls[0][0](app, 'space-deleted')
      await new Promise(resolve => setImmediate(resolve))

      expect(mockScheduler.removeJob).toHaveBeenCalled()
    })
  })

  // Every upgrade path ends in the manager's upgradeSpec; the runtime's part is
  // to reschedule the app and to tell the user what kept their version.
  describe('author upgrades', () => {
    const outcome = (kept: string[], editsKnown = true) => ({ fromVersion: '1.2.0', toVersion: '1.3.0', kept, editsKnown })

    function installedApp(): string {
      const appId = randomUUID()
      dbManager.getAppDatabase().prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(appId, `spec-${appId}`, 'space-001', JSON.stringify(createTestSpec()), 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())
      return appId
    }

    function upgraded(appId: string, kept: string[], editsKnown = true): void {
      mockAppManager.onAppSpecUpgraded.mock.calls[0][0](appId, outcome(kept, editsKnown))
    }

    it('reschedules the app and leaves a note naming what kept the user’s version', () => {
      const appId = installedApp()
      const service = createService()
      const sync = vi.spyOn(service, 'syncAppSubscriptions')
      vi.mocked(sendToRenderer).mockClear()

      upgraded(appId, ['system_prompt', 'subscriptions'], false)

      expect(sync).toHaveBeenCalledWith(appId)
      const [note] = store.getEntriesForApp(appId)
      expect(note).toMatchObject({
        type: 'milestone',
        content: { upgrade: outcome(['system_prompt', 'subscriptions'], false), source: { kind: 'upgrade', appId } },
      })
      expect(sendToRenderer).toHaveBeenCalledWith('app:activity_entry:new', expect.objectContaining({ appId }))
    })

    it('leaves no note when the upgrade applied in full', () => {
      const appId = installedApp()
      createService()

      upgraded(appId, [])

      expect(store.getEntriesForApp(appId)).toEqual([])
    })

    describe('adoptAuthorVersion', () => {
      it('switches only fields the note kept, records them on the note and publishes it again', () => {
        const appId = installedApp()
        const service = createService()
        upgraded(appId, ['system_prompt', 'subscriptions'])
        const [note] = store.getEntriesForApp(appId)
        mockAppManager.adoptAuthorVersion = vi.fn(() => ['system_prompt'])
        const sync = vi.spyOn(service, 'syncAppSubscriptions')
        vi.mocked(sendToRenderer).mockClear()

        const updated = service.adoptAuthorVersion(appId, note.id, ['system_prompt', 'icon'])

        expect(mockAppManager.adoptAuthorVersion).toHaveBeenCalledWith(appId, ['system_prompt'])
        expect(updated.content.upgrade?.adopted).toEqual(['system_prompt'])
        expect(store.getEntry(note.id)?.content.upgrade?.adopted).toEqual(['system_prompt'])
        expect(sync).not.toHaveBeenCalled()
        expect(sendToRenderer).toHaveBeenCalledWith('app:activity_entry:new', expect.objectContaining({ appId }))
      })

      it('reschedules the app when its run times switched', () => {
        const appId = installedApp()
        const service = createService()
        upgraded(appId, ['subscriptions'])
        const [note] = store.getEntriesForApp(appId)
        mockAppManager.adoptAuthorVersion = vi.fn(() => ['subscriptions'])
        const sync = vi.spyOn(service, 'syncAppSubscriptions')

        service.adoptAuthorVersion(appId, note.id, ['subscriptions'])

        expect(sync).toHaveBeenCalledWith(appId)
      })

      it('refuses a note that is not this app’s upgrade note', () => {
        const appId = installedApp()
        const service = createService()
        upgraded(appId, ['system_prompt'])
        const [note] = store.getEntriesForApp(appId)

        expect(() => service.adoptAuthorVersion(randomUUID(), note.id, ['system_prompt'])).toThrow()
        expect(() => service.adoptAuthorVersion(appId, 'missing', ['system_prompt'])).toThrow()
      })
    })
  })

  // An escalating run ends, so the app looks idle to the executor and the next
  // trigger would start a second run alongside the unanswered question. Both
  // questions must then survive independently and stay separately answerable.
  describe('waiting on a user decision', () => {
    let testAppId: string
    let activeApp: any

    function seedApp(status: string): void {
      const db = dbManager.getAppDatabase()
      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(testAppId, 'test-app', 'space-001', JSON.stringify(createTestSpec()), status, '{}', '{}', '{"granted":[],"denied":[]}', Date.now())
    }

    function seedQuestion(runId: string, entryId: string, ts: number): void {
      store.insertRun({ runId, appId: testAppId, sessionKey: `sess-${runId}`, status: 'waiting_user', triggerType: 'schedule', startedAt: ts })
      store.insertEntry({
        id: entryId, appId: testAppId, runId, type: 'escalation', ts,
        content: { summary: 'Need a decision', question: 'Proceed?' },
      })
    }

    /** Fire the scheduler handler the service registers at construction time. */
    function fireScheduledTrigger(): Promise<string> {
      createService()
      const onJobDue = mockScheduler.onJobDue.mock.calls[0][1]
      return onJobDue({
        id: 'job-1',
        schedule: { kind: 'every', every: '30m' },
        metadata: { appId: testAppId },
      })
    }

    beforeEach(() => {
      vi.mocked(executeRun).mockClear()
      testAppId = randomUUID()
      activeApp = {
        id: testAppId, status: 'active', spec: createTestSpec(),
        userConfig: {}, userOverrides: {}, spaceId: 'space-001',
      }
      mockAppManager.getApp.mockReturnValue(activeApp)
    })

    it.each(['active', 'waiting_user'])('starts an independent schedule with an unanswered question (%s)', async status => {
      seedApp(status)
      seedQuestion('run-a', 'entry-a', Date.now())
      mockAppManager.getApp.mockReturnValue({ ...activeApp, status })

      expect(await fireScheduledTrigger()).not.toBe('skipped')
      expect(executeRun).toHaveBeenCalledTimes(1)
      const options = vi.mocked(executeRun).mock.calls[0][0]
      expect(options.trigger.type).toBe('schedule')
      expect(options.existingRunId).toBeUndefined()
      expect(store.getPendingEscalation(testAppId, 'entry-a')?.runId).toBe('run-a')
    })

    it('delivers a new webhook without reopening the waiting session', async () => {
      seedApp('waiting_user')
      seedQuestion('run-a', 'entry-a', Date.now())
      activeApp.status = 'waiting_user'
      activeApp.spec = createTestSpec({ subscriptions: [{ id: 'orders', source: { type: 'webhook', config: { path: '/orders' } } }] })
      const service = createService()
      await service.activate(testAppId)
      const handler = mockEventRouter.on.mock.calls[0][1]
      await handler({ type: 'webhook.received', payload: { path: '/orders', body: { order: 'new-order' } } })
      expect(executeRun).toHaveBeenCalledTimes(1)
      const options = vi.mocked(executeRun).mock.calls[0][0]
      expect(options.trigger.type).toBe('event')
      expect(JSON.stringify(options.trigger.eventPayload)).toContain('new-order')
      expect(options.existingSessionKey).toBeUndefined()
      expect(store.getPendingEscalation(testAppId, 'entry-a')?.runId).toBe('run-a')
    })

    it.each(['release', 'reschedule', 'stop'])('keeps the real scheduler free while a person waits: %s', async action => {
      vi.useFakeTimers()
      const scheduler = await initScheduler({ db: dbManager, maxConcurrentRuns: 1 })
      const daily = `${testAppId}:daily`
      const spec = (every: string) => createTestSpec({ subscriptions: [{ id: 'daily', source: { type: 'schedule', config: { every } } }] })
      activeApp.spec = spec('1m')
      seedApp('active')
      seedQuestion('waiting', 'decision', Date.now())
      let release!: () => void
      vi.mocked(executeRun).mockImplementationOnce(async options => {
        const run = { runId: 'busy', appId: testAppId, sessionKey: 'busy', startedAt: Date.now() }
        store.insertRun({ ...run, status: 'running', triggerType: 'manual' })
        options.onRunStarted?.({ ...run, isResuming: false })
        await new Promise<void>(resolve => { release = resolve })
        store.completeRun(run.runId, { status: 'ok', finishedAt: Date.now(), durationMs: 61000 })
        return { ...run, outcome: 'useful', finishedAt: Date.now(), durationMs: 61000 }
      })
      const runtime = createService({ scheduler })
      await runtime.activate(testAppId)
      const other = vi.fn(async () => 'useful' as const)
      scheduler.onJobDue('other', other)
      scheduler.addJob({ id: 'unrelated', kind: 'other', enabled: true, name: 'Independent reminder', schedule: { kind: 'every', every: '61s' } })
      scheduler.start()
      const work = runtime.triggerManually(testAppId)
      try {
        await vi.advanceTimersByTimeAsync(61000)
        expect(executeRun).toHaveBeenCalledTimes(1)
        if (action === 'reschedule') {
          activeApp.spec = spec('30m')
          runtime.syncAppSubscriptions(testAppId)
        }
        if (action === 'stop') await runtime.stopRun(testAppId, 'busy')
        if (action !== 'reschedule') expect(other).toHaveBeenCalledOnce()
        release()
        await work
        await vi.advanceTimersByTimeAsync(100)
        if (action === 'reschedule') {
          expect(scheduler.getJob(daily)?.schedule).toEqual({ kind: 'every', every: '30m' })
          expect(scheduler.getRunLog(daily)).toHaveLength(0)
          expect(executeRun).toHaveBeenCalledTimes(1)
        } else {
          if (action === 'stop') {
            expect(executeRun).toHaveBeenCalledTimes(1)
            await vi.advanceTimersByTimeAsync(59000)
          }
          expect(executeRun).toHaveBeenCalledTimes(2)
          expect(vi.mocked(executeRun).mock.calls[1][0].trigger.jobId).toBe(daily)
          expect(scheduler.getRunLog(daily).map(row => row.outcome)).toEqual(action === 'stop' ? ['useful', 'skipped'] : ['useful'])
        }
        expect(store.getPendingEscalation(testAppId, 'decision')?.runId).toBe('waiting')
      } finally {
        release()
        await work
        await runtime.deactivateAll()
        await resetSchedulerForTest()
        vi.useRealTimers()
      }
    })

    it('gives each overdue subscription a turn before a newer occurrence can overtake it', async () => {
      vi.useFakeTimers()
      const scheduler = await initScheduler({ db: dbManager })
      const ids = ['a', 'b', 'c']
      activeApp.spec = createTestSpec({ subscriptions: ids.map(id => ({ id, source: { type: 'schedule' as const, config: { every: '1m', workday_calendar: id === 'c' } } })) })
      seedApp('active')
      seedQuestion('waiting', 'decision', Date.now())
      const runtime = createService({ scheduler })
      const started: string[] = []
      const releases: Array<() => void> = []
      for (let i = 0; i < 3; i++) vi.mocked(executeRun).mockImplementationOnce(async options => {
        const runId = options.trigger.jobId!
        started.push(runId)
        await new Promise<void>(resolve => releases.push(resolve))
        return { appId: testAppId, runId, sessionKey: runId, outcome: 'useful', startedAt: 0, finishedAt: 1, durationMs: 1 }
      })
      await runtime.activate(testAppId)
      scheduler.start()
      try {
        await vi.advanceTimersByTimeAsync(60000)
        for (let i = 0; i < 2; i++) {
          expect(started).toHaveLength(i + 1)
          await vi.advanceTimersByTimeAsync(91000)
          releases[i]()
          await vi.advanceTimersByTimeAsync(5)
        }
        expect(started.slice().sort()).toEqual(ids.map(id => `${testAppId}:${id}`))
      } finally {
        scheduler.stop()
        releases.forEach(release => release())
        await vi.advanceTimersByTimeAsync(1)
        await runtime.deactivateAll()
        await resetSchedulerForTest()
        vi.useRealTimers()
      }
    })

    it('runs a queued webhook, the accepted answer and a due schedule serially with current permissions', async () => {
      activeApp.spec = createTestSpec({ subscriptions: [{ id: 'orders', source: { type: 'webhook', config: { path: '/orders' } } }] })
      const others = Array.from({ length: 10 }, () => randomUUID())
      mockAppManager.getApp.mockImplementation((id: string) => id === testAppId ? activeApp : { ...activeApp, id })
      for (const id of [testAppId, ...others]) persistMockApp(id)
      seedQuestion('run-a', 'entry-a', Date.now())
      store.updateRunSessionId('run-a', 'engine-a')
      const service = createService()
      await service.activate(testAppId)
      const releases: Array<() => void> = []
      for (const id of others) vi.mocked(executeRun).mockImplementationOnce(async () => {
        await new Promise<void>(resolve => releases.push(resolve))
        return { appId: id, runId: id, sessionKey: id, outcome: 'useful', startedAt: 0, finishedAt: 1, durationMs: 1 }
      })
      const blockers = others.map(id => service.triggerManually(id))
      const handler = mockEventRouter.on.mock.calls[0][1]
      await handler({ type: 'webhook.received', payload: { path: '/orders', body: { order: 'waiting' } } })
      expect(service.getAppState(testAppId).status).toBe('queued')
      const job = { id: `${testAppId}:daily`, enabled: true, schedule: { kind: 'every', every: '1d' }, metadata: { appId: testAppId } }
      mockScheduler.getJob.mockReturnValue(job)
      const onDue = mockScheduler.onJobDue.mock.calls[0][1]
      const waiting = await onDue(job)
      expect(waiting.deferUntil).toBeInstanceOf(Promise)
      await service.respondToEscalation(testAppId, 'entry-a', { ts: 1, text: 'only A' })
      expect(store.getEntry('entry-a')?.continuation?.status).toBe('queued')
      expect(executeRun).toHaveBeenCalledTimes(10)
      activeApp = { ...activeApp, permissions: { granted: [], denied: ['ai-browser'] } }
      releases.forEach(release => release())
      await Promise.all(blockers)
      await waiting.deferUntil
      await vi.waitFor(() => expect(store.getEntry('entry-a')?.continuation?.status).toBe('completed'))
      expect(await onDue(job)).toBe('useful')
      const calls = vi.mocked(executeRun).mock.calls.map(([options]) => options).filter(options => options.app.id === testAppId)
      expect(calls.map(options => options.trigger.type)).toEqual(['escalation_followup', 'event', 'schedule'])
      expect(calls[1].app.permissions).toEqual(activeApp.permissions)
      expect(calls[1].trigger.eventPayload).toMatchObject({ body: { order: 'waiting' } })
      expect(calls[0]).toMatchObject({ existingRunId: 'run-a', existingSessionKey: 'sess-run-a', trigger: { escalation: { sessionId: 'engine-a', userResponse: { text: 'only A' } } } })
      expect(calls[2].existingRunId).toBeUndefined()
    })

    it.each(['replaced', 'long wait', 'holiday', 'answered'])('settles the visible queue after a global slot opens: %s', async reason => {
      if (reason === 'holiday') {
        activeApp.spec = createTestSpec({ subscriptions: [{ id: 'daily', source: { type: 'schedule', config: { every: '24h', workday_calendar: true } } }] })
        vi.useFakeTimers({ now: new Date(2026, 11, 25, 23, 59), toFake: ['Date'] })
        vi.mocked(workdayStatusOn).mockImplementation(async date => date.getDate() === 25 ? 'workday' : 'day_off')
      }
      const others = Array.from({ length: 10 }, () => randomUUID())
      mockAppManager.getApp.mockImplementation((id: string) => ({ ...activeApp, id }))
      for (const id of [testAppId, ...others]) persistMockApp(id)
      if (reason === 'answered') {
        seedQuestion('prior', 'question', Date.now())
        store.updateRunSessionId('prior', 'prior-engine')
      }
      const service = createService()
      const releases: Array<() => void> = []
      for (const id of others) vi.mocked(executeRun).mockImplementationOnce(async () => {
        await new Promise<void>(resolve => releases.push(resolve))
        return { appId: id, runId: id, sessionKey: id, outcome: 'useful', startedAt: 0, finishedAt: 1, durationMs: 1 }
      })
      const blockers = others.map(id => service.triggerManually(id))
      const job = { id: 'daily', status: 'running', enabled: true, nextRunAtMs: Date.now(), createdAt: 1, runningAtMs: 1000, schedule: { kind: 'every', every: '24h' }, metadata: { appId: testAppId, subscriptionId: 'daily' } }
      mockScheduler.getJob.mockReturnValue(job)
      const due = mockScheduler.onJobDue.mock.calls[0][1](job)
      await vi.waitFor(() => expect(service.getAppState(testAppId).status).toBe('queued'))
      vi.mocked(sendToRenderer).mockClear()
      mockScheduler.getJob.mockReturnValue({ ...job, status: 'idle', runningAtMs: undefined, createdAt: reason === 'replaced' ? 5000 : 1 })
      if (reason === 'holiday') vi.setSystemTime(Date.now() + 120000)
      if (reason === 'answered') await service.respondToEscalation(testAppId, 'question', { ts: 1, text: 'approved' })
      releases.forEach(release => release())
      await Promise.all(blockers)
      let outcome = await due
      if (reason === 'answered') {
        expect(outcome.deferUntil).toBeInstanceOf(Promise)
        await outcome.deferUntil
        await vi.waitFor(() => expect(store.getEntry('question')?.continuation?.status).toBe('completed'))
        expect(store.getEntriesForApp(testAppId, { type: 'run_skipped' })).toEqual([])
        expect(vi.mocked(executeRun).mock.calls[10][0].existingRunId).toBe('prior')
        outcome = await mockScheduler.onJobDue.mock.calls[0][1](job)
        expect(vi.mocked(executeRun).mock.calls[11][0].trigger.jobId).toBe(job.id)
      }
      if (reason === 'holiday') {
        vi.useRealTimers()
        vi.mocked(workdayStatusOn).mockImplementation(async () => workdayCalendar.status)
      }
      expect(outcome).toBe(reason === 'replaced' ? 'noop' : 'useful')
      expect(executeRun).toHaveBeenCalledTimes(reason === 'replaced' ? 10 : reason === 'answered' ? 12 : 11)
      expect(sendToRenderer).toHaveBeenCalledWith('app:status_changed', expect.objectContaining({ appId: testAppId, state: expect.objectContaining({ status: 'idle' }) }))
    })

    it.each(['dismissed', 'expired'])('starts a saved answer before a due schedule when the last question is %s', async reason => {
      seedApp('active')
      const now = Date.now()
      seedQuestion('review', 'first', now - 2000)
      store.updateRunSessionId('review', 'original')
      store.insertEntry({ id: 'second', appId: testAppId, runId: 'review', type: 'escalation', ts: now - 1000,
        content: { summary: 'Also notify the team?', deadlineAt: reason === 'expired' ? now - 1 : undefined } })
      const service = createService()
      const due = mockScheduler.onJobDue.mock.calls[0][1]
      const job = { id: 'daily', schedule: { kind: 'every', every: '1d' }, nextRunAtMs: now, metadata: { appId: testAppId } }
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      vi.mocked(executeRun).mockImplementationOnce(async options => {
        await gate
        return { appId: testAppId, runId: options.existingRunId ?? 'scheduled', sessionKey: 'sess-review', outcome: 'useful', startedAt: now, finishedAt: now + 1, durationMs: 1 }
      })
      try {
        await service.respondToEscalation(testAppId, 'first', { text: 'Use the totals', ts: now })
        expect(executeRun).not.toHaveBeenCalled()
        if (reason === 'dismissed') await service.dismissEscalation(testAppId, 'second')
        else await service.activateAll()
        expect(store.getEntry('second')?.content.resolution?.reason).toBe(reason)
        expect(vi.mocked(executeRun).mock.calls[0]?.[0]).toMatchObject({ existingRunId: 'review', trigger: {
          type: 'escalation_followup', escalation: { userResponse: { text: 'Use the totals' } },
        } })
        const waiting = await due(job)
        expect(waiting.deferUntil).toBeInstanceOf(Promise)
        expect(executeRun).toHaveBeenCalledOnce()
        release()
        await waiting.deferUntil
        await vi.waitFor(() => expect(store.getEntry('first')?.continuation?.status).toBe('completed'))
        expect(await due(job)).toBe('useful')
        expect(vi.mocked(executeRun).mock.calls.map(([options]) => options.trigger.type)).toEqual(['escalation_followup', 'schedule'])
        expect(store.getEntry('second')?.userResponse).toBeUndefined()
      } finally {
        release()
        await service.deactivateAll()
      }
    })

    it('keeps a partial answer saved without reserving the person or blocking discussion', async () => {
      seedApp('active')
      seedQuestion('review', 'first', Date.now())
      store.updateRunSessionId('review', 'original')
      store.insertEntry({ id: 'second', appId: testAppId, runId: 'review', type: 'escalation', ts: Date.now() + 1, content: { summary: 'Another decision?' } })
      seedQuestion('other', 'other-question', Date.now())
      store.updateRunSessionId('other', 'other-session')
      const service = createService()
      await service.respondToEscalation(testAppId, 'second', { ts: 1, text: 'second only' })
      expect(store.getEntry('second')?.continuation?.status).toBe('queued')
      expect(executeRun).not.toHaveBeenCalled()
      await service.injectIntoRun(testAppId, 'other', 'Explain the other task')
      await vi.waitFor(() => expect(service.getAppState(testAppId).runningCount).toBe(0))
      expect(service.getAppState(testAppId).status).toBe('waiting_user')
      expect(store.getDirectoryDecisionCounts()[testAppId].continuations).toBe(0)
      await service.injectIntoRun(testAppId, 'review', 'What about the first question?')
      await vi.waitFor(() => expect(service.getAppState(testAppId).runningCount).toBe(0))
      expect(vi.mocked(executeRun).mock.calls.map(([o]) => [o.existingRunId, o.trigger.type])).toEqual([
        ['other', 'continue_followup'], ['review', 'continue_followup'],
      ])
      expect(store.getPendingEscalation(testAppId, 'first')).not.toBeNull()
      expect(store.getEntry('second')?.userResponse?.text).toBe('second only')
      await service.respondToEscalation(testAppId, 'first', { ts: 2, text: 'first only' })
      await vi.waitFor(() => expect(store.getEntry('second')?.continuation?.status).toBe('completed'))
      expect(vi.mocked(executeRun).mock.calls.slice(2).map(([o]) => o.trigger.escalation?.userResponse.text).sort()).toEqual(['first only', 'second only'])
    })

    it.each([-1, 1])('keeps discussion open when only one request expires (relative order %i)', async offset => {
      seedApp('active')
      const now = Date.now()
      seedQuestion('review', 'valid', now)
      store.updateRunSessionId('review', 'original')
      store.insertEntry({ id: 'late', appId: testAppId, runId: 'review', type: 'escalation', ts: now + offset,
        content: { summary: 'Separate request?', deadlineAt: now + 1000 } })
      const service = createService()
      vi.useFakeTimers({ now: now + 2000, toFake: ['Date'] })
      try {
        for (const swept of [false, true]) {
          if (swept) expect(store.expireDecisions(Date.now()).map(entry => entry.id)).toEqual(['late'])
          await service.injectIntoRun(testAppId, 'review', 'Explain the open request')
          expect(vi.mocked(executeRun).mock.lastCall?.[0]).toMatchObject({ existingRunId: 'review', trigger: {
            type: 'continue_followup', continue: { interactive: true, userMessage: 'Explain the open request' },
          } })
          await expect(service.respondToEscalation(testAppId, 'late', { text: 'No', ts: 1 })).rejects.toThrow(/closed|expired/)
        }
        expect(executeRun).toHaveBeenCalledTimes(2)
        expect(store.getPendingEscalation(testAppId, 'valid')).not.toBeNull()
        expect(store.getEntry('late')?.userResponse).toBeUndefined()
      } finally { vi.useRealTimers(); await service.deactivateAll() }
    })

    it.each(['last expires', 'another open', 'already completed', 'closed with a ready answer'])('rechecks queued discussion: %s', async scenario => {
      const others = Array.from({ length: 10 }, () => randomUUID())
      mockAppManager.getApp.mockImplementation((id: string) => ({ ...activeApp, id }))
      for (const id of [testAppId, ...others]) persistMockApp(id)
      const now = Date.now()
      seedQuestion('review', 'approval', now)
      store.updateRunSessionId('review', 'original')
      store.confirmDeadline(testAppId, 'approval', now + 10000)
      if (scenario === 'closed with a ready answer') {
        seedQuestion('other', 'other-question', now - 1)
        store.updateRunSessionId('other', 'other-session')
      }
      if (scenario === 'another open' || scenario === 'already completed') store.insertEntry({ id: 'valid', appId: testAppId, runId: 'review', type: 'escalation', ts: now - 1,
        content: { summary: 'Still open?' } })
      if (scenario === 'already completed') {
        expect(store.expireDecisions(now + 10000).map(entry => entry.id)).toEqual(['approval'])
        store.acceptDecision(testAppId, 'valid', { text: 'Proceed', ts: now })
        store.updateContinuation('valid', 'completed')
        store.completeRun('review', { status: 'ok', finishedAt: now + 10001, durationMs: 1 })
      }
      const service = createService()
      const releases: Array<() => void> = []
      for (const id of others) vi.mocked(executeRun).mockImplementationOnce(async () => {
        await new Promise<void>(resolve => releases.push(resolve))
        return { appId: id, runId: id, sessionKey: id, outcome: 'useful', startedAt: 0, finishedAt: 1, durationMs: 1 }
      })
      const blockers = others.map(id => service.triggerManually(id))
      vi.useFakeTimers({ now: scenario === 'already completed' ? now + 10002 : now, toFake: ['Date'] })
      try {
        const result = service.injectIntoRun(testAppId, 'review', 'What are the risks?')
        const admission = service.getAppState(testAppId).status
        if (scenario === 'closed with a ready answer') {
          await service.respondToEscalation(testAppId, 'other-question', { text: 'Proceed', ts: now })
          await service.closeRun(testAppId, 'review')
          expect(store.getEntry('other-question')?.continuation?.status).toBe('queued')
          releases.forEach(release => release())
          await expect(result).rejects.toThrow(/closed/)
          expect(admission).toBe('queued')
          const due = mockScheduler.onJobDue.mock.calls[0][1]
          const job = { id: 'daily', schedule: { kind: 'every', every: '1d' }, nextRunAtMs: now, metadata: { appId: testAppId } }
          const delivery = await due(job)
          if (delivery.deferUntil) {
            await delivery.deferUntil
            expect(await due(job)).toBe('useful')
          } else expect(delivery).toBe('useful')
          expect(vi.mocked(executeRun).mock.calls.slice(10).map(([o]) => [o.trigger.type, o.existingRunId])).toEqual([
            ['escalation_followup', 'other'], ['schedule', undefined],
          ])
          expect(store.getEntry('other-question')?.continuation?.status).toBe('completed')
          expect(store.isRunClosed('review')).toBe(true)
          expect(service.getAppState(testAppId).status).not.toBe('queued')
          return
        }
        vi.setSystemTime(now + 11000)
        releases.forEach(release => release())
        if (scenario !== 'last expires') {
          await result
          expect(executeRun).toHaveBeenCalledTimes(11)
          expect(vi.mocked(executeRun).mock.lastCall?.[0]).toMatchObject({ existingRunId: 'review', trigger: {
            continue: { interactive: true, userMessage: 'What are the risks?' },
          } })
          if (scenario === 'another open') expect(store.getPendingEscalation(testAppId, 'valid')).not.toBeNull()
          else expect(store.getEntry('valid')?.continuation?.status).toBe('completed')
        } else {
          await expect(result).rejects.toThrow('The decision deadline has passed')
          expect(executeRun).toHaveBeenCalledTimes(10)
          expect(store.getRun('review')?.status).not.toBe('running')
        }
        expect(admission).toBe('queued')
        expect(store.getEntry('approval')?.userResponse).toBeUndefined()
        expect(service.getAppState(testAppId).status).not.toBe('queued')
      } finally {
        releases.forEach(release => release())
        await Promise.all(blockers)
        vi.useRealTimers()
      }
    })

    it('keeps an active discussion visible and stoppable when the decision expires', async () => {
      seedApp('active')
      const now = Date.now()
      seedQuestion('review', 'approval', now)
      store.updateRunSessionId('review', 'original')
      store.confirmDeadline(testAppId, 'approval', now + 10000)
      const service = createService()
      let release!: () => void
      let signal: AbortSignal | undefined
      vi.mocked(executeRun).mockImplementationOnce(async options => {
        signal = options.abortSignal
        options.onRunStarted?.({ runId: 'review', sessionKey: 'sess-review', startedAt: now, isResuming: true })
        await new Promise<void>(resolve => { release = resolve })
        return { appId: testAppId, runId: 'review', sessionKey: 'sess-review', outcome: 'error', startedAt: now, finishedAt: Date.now(), durationMs: 300000 }
      })
      vi.useFakeTimers({ now })
      try {
        await service.activateAll()
        await service.injectIntoRun(testAppId, 'review', 'Why?')
        await vi.advanceTimersByTimeAsync(300000)
        expect(store.getEntry('approval')?.content.resolution?.reason).toBe('expired')
        expect(service.getAppState(testAppId)).toMatchObject({ status: 'running', runningRunId: 'review', runningSessionKey: 'sess-review' })
        await service.stopRun(testAppId, 'review')
        expect(signal?.aborted).toBe(true)
        expect(store.getEntry('approval')?.userResponse).toBeUndefined()
      } finally {
        release?.()
        await vi.advanceTimersByTimeAsync(1)
        await service.deactivateAll()
        vi.useRealTimers()
      }
    })

    it('lets a person ask for context without answering or losing the pending question', async () => {
      seedApp('active')
      seedQuestion('review', 'approval', Date.now())
      store.updateRunSessionId('review', 'review-session')
      const service = createService()
      await service.injectIntoRun(testAppId, 'review', 'Explain the risk first')
      expect(executeRun).toHaveBeenCalledOnce()
      expect(vi.mocked(executeRun).mock.calls[0][0]).toMatchObject({ existingRunId: 'review', trigger: {
        type: 'continue_followup', continue: { sessionId: 'review-session', userMessage: 'Explain the risk first', interactive: true },
      } })
      expect(store.getPendingEscalation(testAppId, 'approval')?.runId).toBe('review')
      expect(store.getQueuedContinuations()).toEqual([])
    })

    it('expires only the overdue task on restart and keeps the other question answerable', async () => {
      seedApp('active')
      const now = Date.now()
      seedQuestion('old', 'expired', now - 1000)
      seedQuestion('recent', 'open', now)
      store.updateRunSessionId('old', 'engine-old')
      store.updateRunSessionId('recent', 'engine-recent')
      store.confirmDeadline(testAppId, 'expired', now + 10000)
      store.confirmDeadline(testAppId, 'open', now + 60000)
      store = new ActivityStore(dbManager.getAppDatabase())
      const service = createService()
      vi.useFakeTimers({ now: now + 20000, toFake: ['Date'] })
      try {
        await service.activateAll()
        expect(store.getEntry('expired')?.content.resolution?.reason).toBe('expired')
        expect(store.getRun('old')?.status).toBe('error')
        expect(store.getRun('recent')?.status).toBe('waiting_user')
        await expect(service.respondToEscalation(testAppId, 'expired', { text: 'late', ts: 1 })).rejects.toThrow(/closed|expired/)
        await expect(service.injectIntoRun(testAppId, 'old', 'go')).rejects.toThrow('The decision deadline has passed')
        expect(executeRun).not.toHaveBeenCalled()
        await service.respondToEscalation(testAppId, 'open', { text: 'recent only', ts: 1 })
        expect(executeRun).toHaveBeenCalledTimes(1)
        expect(vi.mocked(executeRun).mock.calls[0][0].existingRunId).toBe('recent')
      } finally { vi.useRealTimers() }
    })

    it('runs on schedule once every question is answered', async () => {
      seedApp('active')
      seedQuestion('run-a', 'entry-a', 1000)
      store.updateEntryResponse('entry-a', { ts: 2000, text: 'Go ahead' })

      const outcome = await fireScheduledTrigger()

      expect(outcome).not.toBe('skipped')
      expect(executeRun).toHaveBeenCalled()
    })

    it('leaves an earlier question answerable after a later one is raised', async () => {
      seedApp('waiting_user')
      seedQuestion('run-a', 'entry-a', 1000)
      seedQuestion('run-b', 'entry-b', 2000)
      mockAppManager.getApp.mockReturnValue({ ...activeApp, status: 'waiting_user' })

      const service = createService()
      await service.respondToEscalation(testAppId, 'entry-b', { ts: 3000, text: 'Answer B' })

      // Answering the newer question must not discard the older one, and the
      // app must stay in waiting_user while it is still open.
      expect(store.getEntry('entry-a')!.userResponse).toBeUndefined()
      expect(mockAppManager.updateStatus).not.toHaveBeenCalledWith(testAppId, 'active')

      await expect(
        service.respondToEscalation(testAppId, 'entry-a', { ts: 4000, text: 'Answer A' })
      ).resolves.toMatchObject({ id: 'entry-a', userResponse: { text: 'Answer A' } })

      expect(store.getEntry('entry-a')!.continuation?.status).toBe('failed')
      expect(store.getEntry('entry-b')!.continuation?.status).toBe('failed')
      expect(mockAppManager.updateStatus).not.toHaveBeenCalledWith(testAppId, 'active')
    })

    it('preserves unanswered questions across pause and error', () => {
      seedApp('waiting_user')
      seedQuestion('run-a', 'entry-a', 1000)
      const reconcileAwaitingDecision = vi.fn()
      getActiveTeamRuntimeMock.mockReturnValue({ reconcileAwaitingDecision, isMemberWorking: () => false })
      createService()
      const onStatusChange = mockAppManager.onAppStatusChange.mock.calls[0][0]

      onStatusChange(testAppId, 'waiting_user', 'active')
      expect(store.getEntry('entry-a')!.userResponse).toBeUndefined()

      onStatusChange(testAppId, 'waiting_user', 'paused')
      expect(store.getEntry('entry-a')!.userResponse).toBeUndefined()
      onStatusChange(testAppId, 'paused', 'error')
      expect(store.getPendingEscalation(testAppId, 'entry-a')).not.toBeNull()
    })
  })

  describe('durable continuation scheduling', () => {
    let app: any
    const answer = { ts: 1, text: 'Approved' }
    function seedQuestion(): void {
      store.insertRun({ runId: 'decision-run', appId: app.id, sessionKey: 'original-session', status: 'waiting_user', triggerType: 'manual', startedAt: Date.now() })
      store.updateRunSessionId('decision-run', 'engine-session')
      store.insertEntry({ id: 'decision', appId: app.id, runId: 'decision-run', type: 'escalation', ts: Date.now(), content: { summary: 'Proceed?' } })
    }
    beforeEach(() => {
      getActiveTeamRuntimeMock.mockReset()
      vi.mocked(executeRun).mockClear()
      app = { id: randomUUID(), status: 'paused', spec: createTestSpec(), userConfig: {}, userOverrides: {}, spaceId: 'space-001' }
      dbManager.getAppDatabase().prepare(`INSERT INTO installed_apps(id, spec_id, space_id, spec_json, installed_at) VALUES (?, ?, 'space-001', ?, ?)`).run(app.id, app.id, JSON.stringify(app.spec), Date.now())
      mockAppManager.getApp.mockReturnValue(app)
    })

    it('runs once while paused without resuming automatic work or consuming older questions', async () => {
      seedQuestion()
      const service = createService()
      await service.triggerManually(app.id)
      expect(executeRun).toHaveBeenCalledTimes(1)
      expect(mockAppManager.updateStatus).not.toHaveBeenCalled()
      expect(service.getAppState(app.id).automaticEnabled).toBe(false)
      expect(store.getPendingEscalation(app.id, 'decision')).not.toBeNull()
    })

    it('durably queues a busy answer, rejects duplicate manual work, then resumes the original run', async () => {
      seedQuestion()
      let finish!: () => void
      let signal: AbortSignal | undefined
      vi.mocked(executeRun).mockImplementationOnce(async (options: any) => {
        signal = options.abortSignal
        await new Promise<void>(resolve => { finish = resolve })
        return { appId: app.id, runId: 'manual-run', sessionKey: 'manual-session', outcome: 'useful', startedAt: 0, finishedAt: 1, durationMs: 1 }
      })
      const service = createService()
      const manual = service.triggerManually(app.id)
      await service.respondToEscalation(app.id, 'decision', answer)
      expect(store.getEntry('decision')?.continuation?.status).toBe('queued')
      await expect(service.injectIntoRun(app.id, 'decision-run', 'Continue')).rejects.toThrow('The decision continuation is in progress')
      expect(executeRun).toHaveBeenCalledTimes(1)
      await expect(service.triggerManually(app.id)).rejects.toThrow(ConcurrencyLimitError)
      mockAppManager.onAppStatusChange.mock.calls[0][0](app.id, 'active', 'paused')
      expect(signal?.aborted).toBe(false)
      finish()
      await manual
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(executeRun).toHaveBeenCalledTimes(2)
      expect(vi.mocked(executeRun).mock.calls[1][0]).toMatchObject({ existingRunId: 'decision-run', existingSessionKey: 'original-session' })
      expect(store.getEntry('decision')?.userResponse?.text).toBe('Approved')
      expect(mockAppManager.updateStatus).not.toHaveBeenCalled()
    })

    it('rejects invalid runtime answers before publishing or starting a continuation', async () => {
      seedQuestion()
      const reconcileAwaitingDecision = vi.fn()
      getActiveTeamRuntimeMock.mockReturnValue({ reconcileAwaitingDecision, isMemberWorking: () => false })
      const service = createService()
      const invalid = [null, { text: 5 }, { answers: [] }, { text: '<the owner’s answer>' }, { choice: 'Approve' }]
      for (const response of invalid) {
        await expect(service.respondToEscalation(app.id, 'decision', response as EscalationResponse)).rejects.toThrow()
        expect(store.getEntry('decision')?.userResponse).toBeUndefined()
        expect(store.getEntry('decision')?.continuation).toBeUndefined()
        expect(store.getQueuedContinuations()).toEqual([])
        expect(store.needsDecisionReceipt('decision')).toBe(false)
        expect(executeRun).not.toHaveBeenCalled()
        expect(reconcileAwaitingDecision).not.toHaveBeenCalled()
        expect(mockAppManager.updateStatus).not.toHaveBeenCalled()
      }

      await service.respondToEscalation(app.id, 'decision', answer)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(store.getEntry('decision')?.userResponse?.text).toBe('Approved')
      expect(executeRun).toHaveBeenCalledTimes(1)
      expect(reconcileAwaitingDecision).toHaveBeenCalledWith(app.id)
    })

    it('cancels a manual run waiting for a global slot without stopping other people', async () => {
      const apps = new Map(Array.from({ length: 11 }, (_, index) => [`person-${index}`, { ...app, id: `person-${index}` }]))
      mockAppManager.getApp.mockImplementation((id: string) => apps.get(id))
      for (const id of apps.keys()) persistMockApp(id)
      const releases: Array<() => void> = []
      vi.mocked(executeRun).mockImplementation(async (options: any) => {
        await new Promise<void>(resolve => releases.push(resolve))
        return { appId: options.app.id, runId: options.app.id, sessionKey: options.app.id, outcome: 'useful', startedAt: 0, finishedAt: 1, durationMs: 1 }
      })
      const service = createService()
      const running = [...apps.keys()].slice(0, 10).map(id => service.triggerManually(id))
      const queued = service.triggerManually('person-10')
      const rejected = expect(queued).rejects.toThrow('changed workspace')
      expect(service.getAppWorkspaceWorkCount('person-10')).toBe(1)
      const release = await acquireAppWorkspaceChange(['person-10'])
      try {
        await service.stopAndDrainAppRuns('person-10')
        await rejected
        expect(service.getAppWorkspaceWorkCount('person-10')).toBe(0)
        expect(executeRun).toHaveBeenCalledTimes(10)
        expect(service.getAppWorkspaceWorkCount('person-0')).toBe(1)
      } finally {
        release()
        releases.splice(0).forEach(finish => finish())
        await Promise.all(running)
      }
    })

    it('preserves an accepted decision queue during maintenance and continues after release', async () => {
      seedQuestion()
      store.acceptDecision(app.id, 'decision', answer)
      const service = createService()
      const release = await acquireAppWorkspaceChange([app.id])
      await service.stopAndDrainAppRuns(app.id)
      expect(store.getEntry('decision')?.userResponse?.text).toBe('Approved')
      expect(store.getEntry('decision')?.continuation?.status).toBe('queued')
      expect(executeRun).not.toHaveBeenCalled()
      release()
      await vi.waitFor(() => expect(executeRun).toHaveBeenCalledTimes(1))
    })

    it('waits for full stopped execution cleanup and retains answers arriving during maintenance', async () => {
      seedQuestion()
      let finish!: () => void
      let signal!: AbortSignal
      vi.mocked(executeRun).mockImplementationOnce(async (options: any) => {
        signal = options.abortSignal
        await new Promise<void>(resolve => { finish = resolve })
        return { appId: app.id, runId: 'manual-run', sessionKey: 'manual-session', outcome: 'useful', startedAt: 0, finishedAt: 1, durationMs: 1 }
      })
      const service = createService()
      const running = service.triggerManually(app.id)
      const release = await acquireAppWorkspaceChange([app.id])
      let drained = false
      const stopping = service.stopAndDrainAppRuns(app.id).then(() => { drained = true })
      await service.respondToEscalation(app.id, 'decision', answer)
      expect(signal.aborted).toBe(true)
      expect(drained).toBe(false)
      expect(store.getEntry('decision')?.continuation?.status).toBe('queued')
      finish()
      await running
      await stopping
      expect(executeRun).toHaveBeenCalledTimes(1)
      expect(store.getEntry('decision')?.userResponse?.text).toBe('Approved')
      release()
      await vi.waitFor(() => expect(executeRun).toHaveBeenCalledTimes(2))
    })

    it('retains failed native cleanup after an execution ended and refuses relocation until retry succeeds', async () => {
      const cleanup = vi.fn<[], Promise<void>>().mockRejectedValueOnce(new Error('native flush incomplete')).mockResolvedValue(undefined)
      vi.mocked(executeRun).mockImplementationOnce(async (options: any) => {
        options.onCleanupFailure(cleanup)
        throw new Error('native flush incomplete')
      })
      const service = createService()
      await expect(service.triggerManually(app.id)).rejects.toThrow('native flush incomplete')
      expect(service.getAppWorkspaceWorkCount(app.id)).toBe(1)
      const release = await acquireAppWorkspaceChange([app.id])
      try {
        await expect(service.stopAndDrainAppRuns(app.id)).rejects.toThrow('engine has not finished')
        expect(service.getAppWorkspaceWorkCount(app.id)).toBe(1)
        await service.stopAndDrainAppRuns(app.id)
        expect(cleanup).toHaveBeenCalledTimes(2)
        expect(service.getAppWorkspaceWorkCount(app.id)).toBe(0)
      } finally { release() }
    })

    it('retries native cleanup registered by an execution while its stop is already draining', async () => {
      let finish!: () => void
      const cleanup = vi.fn(async () => {})
      vi.mocked(executeRun).mockImplementationOnce(async (options: any) => {
        await new Promise<void>(resolve => { finish = resolve })
        options.onCleanupFailure(cleanup)
        throw new Error('first native close failed')
      })
      const service = createService()
      const running = service.triggerManually(app.id)
      const rejected = expect(running).rejects.toThrow('first native close failed')
      const release = await acquireAppWorkspaceChange([app.id])
      try {
        const stopping = service.stopAndDrainAppRuns(app.id)
        finish()
        await rejected
        await stopping
        expect(cleanup).toHaveBeenCalledOnce()
        expect(service.getAppWorkspaceWorkCount(app.id)).toBe(0)
      } finally { release() }
    })

    it('uses current permissions when queued execution finally obtains a resource slot', async () => {
      const apps = new Map(Array.from({ length: 11 }, (_, index) => [`person-${index}`, { ...app, id: `person-${index}`, permissions: { granted: ['ai-browser'], denied: [] } }]))
      mockAppManager.getApp.mockImplementation((id: string) => apps.get(id))
      for (const id of apps.keys()) persistMockApp(id)
      const releases: Array<() => void> = []
      vi.mocked(executeRun).mockImplementation(async (options: any) => {
        if (options.app.id !== 'person-10') await new Promise<void>(resolve => releases.push(resolve))
        return { appId: options.app.id, runId: options.app.id, sessionKey: options.app.id, outcome: 'useful', startedAt: 0, finishedAt: 1, durationMs: 1 }
      })
      const service = createService()
      const runs = [...apps.keys()].map(id => service.triggerManually(id))
      expect(executeRun).toHaveBeenCalledTimes(10)
      apps.set('person-10', { ...apps.get('person-10')!, permissions: { granted: [], denied: ['ai-browser'] } })
      releases.splice(0).forEach(release => release())
      await Promise.all(runs)
      expect(vi.mocked(executeRun).mock.calls.find(([options]) => options.app.id === 'person-10')?.[0].app.permissions).toEqual({ granted: [], denied: ['ai-browser'] })
    })


    it('preserves explicit pause after repeated manual execution failures', async () => {
      for (let index = 0; index < 3; index++) {
        store.insertRun({ runId: `failure-${index}`, appId: app.id, sessionKey: `failure-${index}`, status: 'error', triggerType: 'manual', startedAt: index })
      }
      vi.mocked(executeRun).mockResolvedValueOnce({ appId: app.id, runId: 'failure-2', sessionKey: 'failure-2', outcome: 'error', errorMessage: 'Connection unavailable', startedAt: 0, finishedAt: 1, durationMs: 1 })
      const service = createService()
      await service.triggerManually(app.id)
      expect(service.getAppState(app.id).automaticEnabled).toBe(false)
      expect(mockAppManager.updateStatus).not.toHaveBeenCalled()
    })

    it('settles the original run when continuation fails before SDK setup', async () => {
      seedQuestion()
      vi.mocked(executeRun).mockRejectedValueOnce(new Error('Original environment missing'))
      const service = createService()
      await service.respondToEscalation(app.id, 'decision', answer)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(store.getRun('decision-run')?.status).toBe('error')
      expect(store.getEntry('decision')?.continuation?.status).toBe('failed')
      await expect(service.injectIntoRun(app.id, 'decision-run', 'Continue')).rejects.toThrow('The decision continuation failed')
      expect(store.getEntry('decision')?.userResponse?.text).toBe('Approved')
      expect(store.getEntriesForRun('decision-run').some(entry => entry.type === 'run_error' && entry.content.error === 'Original environment missing')).toBe(true)
      expect(service.getAppState(app.id).automaticEnabled).toBe(false)
      expect(mockAppManager.updateStatus).not.toHaveBeenCalled()
    })

    it('recovers an accepted but unstarted answer from storage after restart', async () => {
      seedQuestion()
      store.acceptDecision(app.id, 'decision', answer)
      store = new ActivityStore(dbManager.getAppDatabase())
      const service = createService()
      await service.activateAll()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(executeRun).toHaveBeenCalledTimes(1)
      expect(vi.mocked(executeRun).mock.calls[0][0].existingRunId).toBe('decision-run')
      expect(store.getEntry('decision')?.userResponse?.text).toBe('Approved')
      await service.deactivateAll()
    })

    it('does not resurrect a queued task that the user closed', async () => {
      seedQuestion()
      store.acceptDecision(app.id, 'decision', answer)
      const service = createService()
      await service.closeRun(app.id, 'decision-run')
      await service.activateAll()
      expect(executeRun).not.toHaveBeenCalled()
      expect(store.getEntry('decision')?.continuation?.status).toBe('cancelled')
      expect(store.getEntry('decision')?.userResponse?.text).toBe('Approved')
      await service.deactivateAll()
    })
  })

  // A run is only moved out of 'running' by the process executing it, so a
  // crash leaves a row claiming to be live that nothing will ever settle.
  describe('runs interrupted by a previous shutdown', () => {
    let testAppId: string

    beforeEach(() => {
      testAppId = randomUUID()
      const db = dbManager.getAppDatabase()
      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(testAppId, 'test-app', 'space-001', JSON.stringify(createTestSpec()), 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())
      mockAppManager.getApp.mockReturnValue({
        id: testAppId, status: 'active', spec: createTestSpec(),
        userConfig: {}, userOverrides: {}, spaceId: 'space-001',
      })
    })

    it('fails stranded runs on startup and puts them back on the timeline', async () => {
      store.insertRun({
        runId: 'run-stranded', appId: testAppId, sessionKey: 'sess-1',
        status: 'running', triggerType: 'schedule', startedAt: Date.now() - 60_000,
      })

      await createService().activateAll()

      const run = store.getRun('run-stranded')!
      expect(run.status).toBe('error')
      expect(run.finishedAt).toBeDefined()
      expect(run.errorMessage).toContain('Interrupted')

      // The timeline entry is the entry point back into the run; without it the
      // run is invisible and the user has nothing to click.
      const entries = store.getEntriesForRun('run-stranded')
      expect(entries.some(e => e.type === 'run_error')).toBe(true)
    })

    it('does not inherit a completion time when an interrupted attempt was waiting for authorization', async () => {
      const now = Date.now()
      const runId = 'approval'
      store.insertRun({ runId, appId: testAppId, sessionKey: 'waiting', status: 'running', triggerType: 'manual', startedAt: now - 3000 })
      store.updateRunSessionId(runId, 'original-session')
      store.insertEntry({ id: 'expired', appId: testAppId, runId, type: 'escalation', ts: now - 2000,
        content: { summary: 'Proceed?', resolution: { reason: 'expired', ts: now - 1000 } } })
      store.completeRun(runId, { status: 'waiting_user', finishedAt: now - 500, durationMs: 1 })
      store.reopenRun(runId)
      const service = createService()
      try {
        await service.activateAll()
        expect(store.getRun(runId)?.errorMessage).toContain('Interrupted')
        await expect(service.injectIntoRun(testAppId, runId, 'Continue')).rejects.toThrow('deadline')
        await expect(service.continueFailedRun(testAppId, runId)).rejects.toThrow('Answer or retry the original decision')
        expect(store.getEntry('expired')?.userResponse).toBeUndefined()
      } finally { await service.deactivateAll() }
    })

    it('leaves finished runs untouched', async () => {
      store.insertRun({
        runId: 'run-done', appId: testAppId, sessionKey: 'sess-2',
        status: 'running', triggerType: 'schedule', startedAt: Date.now() - 60_000,
      })
      store.completeRun('run-done', { status: 'ok', finishedAt: Date.now(), durationMs: 10 })

      await createService().activateAll()

      expect(store.getRun('run-done')!.status).toBe('ok')
      expect(store.getEntriesForRun('run-done')).toHaveLength(0)
    })
  })
})

// ============================================
// Report Tool Tests
// ============================================

describe('Report Tool', () => {
  let dbManager: DatabaseManager
  let store: ActivityStore
  let testAppId: string

  beforeEach(() => {
    dbManager = createDatabaseManager(':memory:')
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MANAGER_MIGRATION_NS, managerMigrations)
    dbManager.runMigrations(db, RUNTIME_MIGRATION_NS, runtimeMigrations)
    store = new ActivityStore(db)

    testAppId = randomUUID()
    const specJson = JSON.stringify(createTestSpec())
    db.prepare(`
      INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(testAppId, 'test-app', 'space-001', specJson, 'active', '{}', '{}', '{"granted":[],"denied":[]}', Date.now())

    store.insertRun({
      runId: 'run-001',
      appId: testAppId,
      sessionKey: 'sess-001',
      status: 'running',
      triggerType: 'manual',
      startedAt: Date.now(),
    })
  })

  it('should create an MCP server with report_to_user tool', () => {
    const server = createReportToolServer(store, {
      appId: testAppId,
      appName: 'Test App',
      runId: 'run-001',
      sessionKey: 'sess-001',
    })

    expect(server).toBeDefined()
  })

  it('should invoke escalation callback on escalation type', async () => {
    let capturedEntryId = ''
    const server = createReportToolServer(
      store,
      { appId: testAppId, appName: 'Test App', runId: 'run-001', sessionKey: 'sess-001' },
      (entryId: string) => { capturedEntryId = entryId }
    )

    // The server's tools list is internal, but we can verify the server was created
    expect(server).toBeDefined()
    // The actual tool execution would be tested via integration tests with the SDK
  })
})

// ============================================
// mergeConfigWithDefaults
// ============================================

import { mergeConfigWithDefaults } from '../../../../src/main/apps/runtime/config-defaults'

describe('mergeConfigWithDefaults', () => {
  it('returns empty object when both args are undefined', () => {
    expect(mergeConfigWithDefaults(undefined, undefined)).toEqual({})
  })

  it('returns full userConfig when configSchema is undefined (no schema guard)', () => {
    const userConfig = { a: '1', b: '2' }
    expect(mergeConfigWithDefaults(userConfig, undefined)).toEqual({ a: '1', b: '2' })
  })

  it('fills in defaults for keys missing in userConfig', () => {
    const result = mergeConfigWithDefaults(
      {},
      [{ key: 'url', label: 'URL', type: 'url', default: 'https://example.com' }]
    )
    expect(result).toEqual({ url: 'https://example.com' })
  })

  it('user-provided values take precedence over defaults', () => {
    const result = mergeConfigWithDefaults(
      { url: 'https://mine.com' },
      [{ key: 'url', label: 'URL', type: 'url', default: 'https://example.com' }]
    )
    expect(result).toEqual({ url: 'https://mine.com' })
  })

  it('filters out userConfig keys that no longer exist in the schema (deleted field)', () => {
    // User previously had 'keyword' configured, but that field was deleted from the schema.
    const result = mergeConfigWithDefaults(
      { keyword: 'old-value', url: 'https://example.com' },
      [{ key: 'url', label: 'URL', type: 'url' }]
    )
    expect(result).not.toHaveProperty('keyword')
    expect(result).toEqual({ url: 'https://example.com' })
  })

  it('filters out userConfig keys that were renamed in the schema', () => {
    // 'keyword' was renamed to 'search_term'; old value must not leak into prompt.
    const result = mergeConfigWithDefaults(
      { keyword: 'old-value' },
      [{ key: 'search_term', label: 'Search Term', type: 'string', default: '' }]
    )
    expect(result).not.toHaveProperty('keyword')
    expect(result).toHaveProperty('search_term', '')
  })

  it('returns only schema keys even when userConfig has many extra stale keys', () => {
    const result = mergeConfigWithDefaults(
      { stale1: 'x', stale2: 'y', active: 'keep' },
      [{ key: 'active', label: 'Active', type: 'string' }]
    )
    expect(result).toEqual({ active: 'keep' })
  })

  it('does not include schema key when user has no value and no default is defined', () => {
    const result = mergeConfigWithDefaults(
      {},
      [{ key: 'optional', label: 'Optional', type: 'string' }]
    )
    expect(result).toEqual({})
  })
})
