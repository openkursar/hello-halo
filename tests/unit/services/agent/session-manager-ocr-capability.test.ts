/**
 * Session imageInput.ocrAvailable must reflect the running engine's actual MCP
 * capability: engines without Halo MCP mounting (such as Pi) cannot expose the
 * host-prepared `ocr_image` tool, so live image additions on text-only models
 * must be refused rather than handed bogus OCR instructions.
 */

import { describe, it, expect, vi, afterEach, afterAll } from 'vitest'

vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn(), trackErrorSurface: vi.fn() },
}))
vi.mock('../../../../src/main/services/space.service', () => ({ hasSpace: () => true }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp'), getAppPath: vi.fn(() => '/tmp/halo-test-app'), getVersion: vi.fn(() => '0.0.0'), isPackaged: false },
}))
const { createSession } = vi.hoisted(() => ({ createSession: vi.fn() }))
vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({
  createSession,
  getActiveEngine: vi.fn(() => 'halo'),
}))
vi.mock('../../../../src/main/services/agent/session-consumer', () => ({ startConsumer: vi.fn() }))
vi.mock('../../../../src/main/services/agent/conversation-sink', () => ({ createConversationSink: vi.fn() }))
vi.mock('../../../../src/main/services/agent/mcp-auth-state', () => ({ purgeStaleMcpOAuth: vi.fn(async () => {}) }))
vi.mock('../../../../src/main/services/agent/events', () => ({ emitAgentEvent: vi.fn() }))
vi.mock('../../../../src/main/services/agent/reasoning-effort', () => ({ applySessionReasoningEffort: vi.fn() }))
vi.mock('../../../../src/main/services/agent/knowledge-context', () => ({
  resolveConversationKnowledgeBases: vi.fn(() => []),
  resolveConversationKnowledgeBaseIds: vi.fn(() => []),
}))
vi.mock('../../../../src/main/services/agent/toolsets/broker', () => ({
  automaticToolsetsKey: () => 'ocr',
  setSessionInvalidator: vi.fn(),
  buildCreationTimeServers: vi.fn(() => ({ ocr: {} })),
}))
vi.mock('../../../../src/main/services/agent/toolsets/capability-index', () => ({ buildToolsetSection: vi.fn(() => '') }))
vi.mock('../../../../src/main/services/agent/toolsets/state', () => ({
  getExcludedToolsets: () => new Set(),
  dropConversationState: vi.fn(),
  getOpenToolsets: vi.fn(() => []),
}))
vi.mock('../../../../src/main/services/api-ref', () => ({ HALO_API_TOOLSET_ID: 'halo-api-ref' }))
vi.mock('../../../../src/main/services/conversation.service', () => ({ getConversation: vi.fn(() => null) }))
vi.mock('../../../../src/main/services/health', () => ({
  registerProcess: vi.fn(),
  unregisterProcess: vi.fn(),
  getCurrentInstanceId: vi.fn(() => null),
}))

import {
  getOrCreateV2Session,
  v2Sessions,
  closeAllV2Sessions,
  stopSessionCleanup,
  activeSessions,
} from '../../../../src/main/services/agent/session-manager'

function fakeSession(engineId: string) {
  return { engineId, query: { transport: { isReady: () => true, onExit: () => () => {} } }, close: vi.fn() }
}

afterEach(() => {
  closeAllV2Sessions()
  activeSessions.clear()
  createSession.mockReset()
  vi.restoreAllMocks()
})

afterAll(() => {
  stopSessionCleanup()
})

describe('session-manager imageInput.ocrAvailable follows engine MCP capability', () => {
  it('marks ocrAvailable false for Pi even when the host prepared an ocr MCP server', async () => {
    createSession.mockResolvedValue(fakeSession('pi'))
    await getOrCreateV2Session(
      'space',
      'conv-pi',
      {
        engineId: 'pi',
        systemPrompt: 'p',
        model: 'deepseek-chat',
        apiCredentials: { model: 'deepseek-chat', supportsVision: false },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ ocr: {} }),
    )
    expect(v2Sessions.get('conv-pi')?.imageInput).toEqual({
      model: 'deepseek-chat',
      supportsVision: false,
      visionOverride: undefined,
      ocrAvailable: false,
    })
  })

  it('keeps ocrAvailable true for MCP-capable engines when the host prepared an ocr server', async () => {
    createSession.mockResolvedValue(fakeSession('halo'))
    await getOrCreateV2Session(
      'space',
      'conv-halo',
      {
        engineId: 'halo',
        systemPrompt: 'p',
        model: 'deepseek-chat',
        apiCredentials: { model: 'deepseek-chat', supportsVision: false },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ ocr: {} }),
    )
    expect(v2Sessions.get('conv-halo')?.imageInput).toEqual({
      model: 'deepseek-chat',
      supportsVision: false,
      visionOverride: undefined,
      ocrAvailable: true,
    })
  })
})
