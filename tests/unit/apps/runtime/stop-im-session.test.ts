/**
 * Unit tests for stopImSession() in apps/runtime/app-chat.ts
 *
 * Behavior under test:
 *   - Aborts the active generation for a single IM session conversationId.
 *   - Holds the chat's waiting supplements (holdSupplementsAfterStop): the
 *     owner's are void, a guest's wait for the next turn.
 *   - Does NOT call closeV2Session() (history preserved, V2 session reused).
 *   - Returns { stopped: true } when a generation was active.
 *   - Returns { stopped: false } (idempotent) when nothing was active.
 *
 * Mocks mirror restart-app-chat.test.ts so the heavy app-chat module-load
 * chain is stubbed identically.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

// ============================================
// Mocks (must be declared before importing app-chat)
// ============================================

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

// A conversation is "generating" when its persistent consumer is mid-turn —
// app chat no longer keeps its own activeSessions entry.
const { consumers, v2Sessions, closeV2Session, stopGeneration, emitUserStop } = vi.hoisted(() => {
  const _consumers = new Map<string, unknown>()
  const _v2Sessions = new Map<string, unknown>()
  return {
    consumers: _consumers,
    v2Sessions: _v2Sessions,
    closeV2Session: vi.fn((id: string) => {
      _v2Sessions.delete(id)
    }),
    emitUserStop: vi.fn(),
    stopGeneration: vi.fn(async (id: string, options: { reason: string; isCurrent: () => boolean }) => {
      if (!options.isCurrent()) throw new Error('Fixture received a stale stop')
      _consumers.delete(id)
    }),
  }
})

/** Mark a conversation as mid-turn (running consumer with an active turn). */
function markGenerating(conversationId: string): void {
  consumers.set(conversationId, {
    isRunning: true,
    getActiveSessionState: () => ({ thoughts: [], spaceId: 'space-1' }),
  })
}

const { holdSupplementsAfterStop } = vi.hoisted(() => ({
  holdSupplementsAfterStop: vi.fn(),
}))

const { getImStreamHandle, clearImStreamHandle } = vi.hoisted(() => {
  const _store = new Map<string, unknown>()
  return {
    getImStreamHandle: vi.fn((id: string) => _store.get(id)),
    clearImStreamHandle: vi.fn((id: string) => { _store.delete(id) }),
    _store,
  }
})

vi.mock('../../../../src/main/services/agent/session-manager', () => ({
  hasDispatchedTurn: () => false,
  v2Sessions,
  closeV2Session,
  acquireV2Session: vi.fn(),
  getConsumerHandle: (id: string) => consumers.get(id) ?? null,
  getRunningConsumerIds: () => Array.from(consumers.keys()),
  markTurnDispatched: vi.fn(),
  updateConsumerDisplayModel: vi.fn(),
  activeSessions: new Map(),
  hasPendingSessionInput: () => false,
}))

vi.mock('../../../../src/main/services/agent/control', () => ({
  stopGeneration, emitUserStop,
  getSessionState: (id: string) =>
    consumers.has(id)
      ? { isActive: true, thoughts: [], spaceId: 'space-1' }
      : { isActive: false, thoughts: [] },
}))

vi.mock('../../../../src/main/services/agent/helpers', () => ({
  getApiCredentials: vi.fn(),
  getApiCredentialsForSelection: vi.fn(),
  getWorkingDir: vi.fn(),
  getHeadlessElectronPath: vi.fn(),
  getDbMcpServers: vi.fn(),
}))
vi.mock('../../../../src/main/services/agent/sdk-config', () => ({
  markMcpServerSettings: (server: unknown) => server,
  resolveCredentialsForSdk: vi.fn(),
  buildUserSessionSdkOptions: vi.fn(),
}))
vi.mock('../../../../src/main/services/agent/permission-handler', () => ({
  createCanUseTool: vi.fn(),
}))
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn(async () => {}), trackErrorSurface: vi.fn() },
}))

vi.mock('../../../../src/main/services/agent/events', () => ({
  emitAgentEvent: vi.fn(),
}))
vi.mock('../../../../src/main/services/agent/stream-processor', () => ({
  processStream: vi.fn(),
}))
vi.mock('../../../../src/main/services/agent/message-utils', () => ({
  buildMessageContent: vi.fn(),
  formatCanvasContext: () => '',
}))

vi.mock('../../../../src/main/services/ai-browser', () => ({
  AI_BROWSER_DESCRIPTION: 'Browse websites',
  AI_BROWSER_SYSTEM_PROMPT: '',
  createAIBrowserMcpServer: vi.fn(),
  createScopedBrowserContext: vi.fn(),
}))
vi.mock('../../../../src/main/services/web-search', () => ({
  createWebSearchMcpServer: vi.fn().mockReturnValue({ _isMcpServer: true }),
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

vi.mock('../../../../src/main/foundation/config.service', () => ({
  getHaloDir: () => '/tmp/halo-test',
  isProjectMcpEnabled: () => false,
  getConfig: vi.fn().mockReturnValue({}),
  getTempSpacePath: vi.fn().mockReturnValue('/tmp/halo-test/temp'),
  onApiConfigChange: vi.fn(),
  onAgentConfigChange: vi.fn(),
  onNetworkConfigChange: vi.fn(),
  onAiSourcesConfigChange: vi.fn(),
}))
vi.mock('../../../../src/main/services/space.service', () => ({
  getSpace: vi.fn().mockReturnValue(null),
}))

vi.mock('../../../../src/main/apps/manager', () => ({
  getAppManager: vi.fn().mockReturnValue(null),
}))
vi.mock('../../../../src/main/apps/conversation-mcp', () => ({
  createHaloAppsMcpServer: vi.fn(),
}))
vi.mock('../../../../src/main/apps/runtime/index', () => ({
  getAppMemoryService: vi.fn().mockReturnValue(null),
  getActivityStore: vi.fn().mockReturnValue(null),
}))

vi.mock('../../../../src/main/apps/runtime/dispatch-inbound', () => ({
  holdSupplementsAfterStop,
}))

vi.mock('../../../../src/main/apps/runtime/im-stream-registry', () => ({
  getImStreamHandle,
  clearImStreamHandle,
}))

vi.mock('../../../../src/main/services/memory-consolidation', () => ({
  requestConsolidation: vi.fn(),
}))

// ============================================
// Imports (after all mocks)
// ============================================

import {
  stopImSession,
  stopAppChat,
  stopAppChatConversation,
} from '../../../../src/main/apps/runtime/app-chat'
import { buildImSessionKey, getAppChatConversationId } from '../../../../src/shared/apps/im-keys'

// ============================================
// Tests
// ============================================

describe('stopImSession', () => {
  beforeEach(() => {
    consumers.clear()
    v2Sessions.clear()
    closeV2Session.mockClear()
    stopGeneration.mockClear()
    emitUserStop.mockClear()
    holdSupplementsAfterStop.mockClear()
    getImStreamHandle.mockClear()
    clearImStreamHandle.mockClear()
  })

  it('aborts the active generation and returns stopped: true', async () => {
    const conversationId = buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-1')
    markGenerating(conversationId)

    const result = await stopImSession('app-1', 'wecom-bot', 'group', 'room-1')

    expect(result).toEqual({ stopped: true })
    expect(stopGeneration).toHaveBeenCalledTimes(1)
    expect(stopGeneration).toHaveBeenCalledWith(conversationId, { reason: 'user', isCurrent: expect.any(Function) })
  })

  it('holds the waiting supplements of the conversation', async () => {
    const conversationId = buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-1')
    markGenerating(conversationId)

    await stopImSession('app-1', 'wecom-bot', 'group', 'room-1')

    expect(holdSupplementsAfterStop).toHaveBeenCalledTimes(1)
    expect(holdSupplementsAfterStop).toHaveBeenCalledWith(conversationId)
  })

  it('does NOT close the V2 session (history preserved)', async () => {
    const conversationId = buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-1')
    markGenerating(conversationId)
    v2Sessions.set(conversationId, {})

    await stopImSession('app-1', 'wecom-bot', 'group', 'room-1')

    expect(closeV2Session).not.toHaveBeenCalled()
    expect(v2Sessions.has(conversationId)).toBe(true)
  })

  it('returns stopped: false when no generation is active (idempotent)', async () => {
    const result = await stopImSession('app-1', 'wecom-bot', 'group', 'room-1')

    expect(result).toEqual({ stopped: false })
    expect(stopGeneration).not.toHaveBeenCalled()
    expect(emitUserStop).toHaveBeenCalledWith(buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-1'))
    // Supplements are still held even when not active — a stale buffer
    // from a previously-aborted round should not start a turn of its own.
    expect(holdSupplementsAfterStop).toHaveBeenCalledTimes(1)
  })

  it('only stops the targeted session, not siblings', async () => {
    const targetKey = buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-1')
    const siblingKey = buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-2')
    markGenerating(targetKey)
    markGenerating(siblingKey)

    await stopImSession('app-1', 'wecom-bot', 'group', 'room-1')

    expect(stopGeneration).toHaveBeenCalledTimes(1)
    expect(stopGeneration).toHaveBeenCalledWith(targetKey, { reason: 'user', isCurrent: expect.any(Function) })
    expect(consumers.has(siblingKey)).toBe(true)
  })

  it('disposes the IM stream handle when one is registered (streaming mode)', async () => {
    const conversationId = buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-1')
    markGenerating(conversationId)

    const dispose = vi.fn()
    const handle = { dispose, update: vi.fn(), finish: vi.fn() }
    getImStreamHandle.mockReturnValue(handle)

    await stopImSession('app-1', 'wecom-bot', 'group', 'room-1')

    // dispose() abandons the stream without sending — the user wants no message
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(handle.finish).not.toHaveBeenCalled()
    expect(clearImStreamHandle).toHaveBeenCalledWith(conversationId)
  })

  it('proceeds normally when no stream handle is registered (non-streaming mode)', async () => {
    const conversationId = buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-1')
    markGenerating(conversationId)

    // No stream handle — registry returns undefined for this conversation
    getImStreamHandle.mockReturnValue(undefined)

    const result = await stopImSession('app-1', 'wecom-bot', 'group', 'room-1')

    expect(result).toEqual({ stopped: true })
    expect(stopGeneration).toHaveBeenCalledWith(conversationId, { reason: 'user', isCurrent: expect.any(Function) })
    expect(clearImStreamHandle).toHaveBeenCalledWith(conversationId)
  })

  it('disposes the stream even when generation is already idle (defensive cleanup)', async () => {
    const conversationId = buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-1')

    // Stream handle registered but no active generation (round completed without
    // the registry being cleared — e.g. crash between dispatch and finally)
    const dispose = vi.fn()
    getImStreamHandle.mockReturnValue({ dispose })

    const result = await stopImSession('app-1', 'wecom-bot', 'group', 'room-1')

    expect(result).toEqual({ stopped: false })
    expect(stopGeneration).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(clearImStreamHandle).toHaveBeenCalledWith(conversationId)
  })
})

/**
 * All stop entry points share one implementation, so none of them can skip the
 * supplement-buffer drop or the stream dispose. Before they were unified, both
 * functions below called stopGeneration() directly: the app-level stop left the
 * buffer queued (the round's finally block then flushed it, restarting
 * generation immediately after the user stopped it) and left the WeCom stream
 * open until the server-side timeout.
 */
describe('stop entry points share the same cleanup', () => {
  beforeEach(() => {
    consumers.clear()
    v2Sessions.clear()
    stopGeneration.mockClear()
    emitUserStop.mockClear()
    holdSupplementsAfterStop.mockClear()
    getImStreamHandle.mockClear()
    clearImStreamHandle.mockClear()
    getImStreamHandle.mockReturnValue(undefined)
  })

  it('stopAppChatConversation holds the buffer and disposes the stream', async () => {
    const conversationId = buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-1')
    markGenerating(conversationId)
    const dispose = vi.fn()
    getImStreamHandle.mockReturnValue({ dispose })

    await stopAppChatConversation(conversationId)

    expect(stopGeneration).toHaveBeenCalledWith(conversationId, { reason: 'user', isCurrent: expect.any(Function) })
    expect(holdSupplementsAfterStop).toHaveBeenCalledWith(conversationId)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(clearImStreamHandle).toHaveBeenCalledWith(conversationId)
  })

  it('stopAppChat cleans up every session of the app, native and IM alike', async () => {
    const nativeKey = getAppChatConversationId('app-1')
    const imKey = buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-1')
    markGenerating(nativeKey)
    markGenerating(imKey)

    await stopAppChat('app-1')

    expect(stopGeneration).toHaveBeenCalledWith(nativeKey, { reason: 'user', isCurrent: expect.any(Function) })
    expect(stopGeneration).toHaveBeenCalledWith(imKey, { reason: 'user', isCurrent: expect.any(Function) })
    expect(holdSupplementsAfterStop).toHaveBeenCalledWith(nativeKey)
    expect(holdSupplementsAfterStop).toHaveBeenCalledWith(imKey)
    expect(clearImStreamHandle).toHaveBeenCalledWith(imKey)
  })

  it('stopAppChat leaves other apps untouched', async () => {
    const ownKey = buildImSessionKey('app-1', 'wecom-bot', 'group', 'room-1')
    const otherKey = buildImSessionKey('app-2', 'wecom-bot', 'group', 'room-1')
    markGenerating(ownKey)
    markGenerating(otherKey)

    await stopAppChat('app-1')

    expect(stopGeneration).toHaveBeenCalledTimes(1)
    expect(stopGeneration).toHaveBeenCalledWith(ownKey, { reason: 'user', isCurrent: expect.any(Function) })
    expect(consumers.has(otherKey)).toBe(true)
  })
})
