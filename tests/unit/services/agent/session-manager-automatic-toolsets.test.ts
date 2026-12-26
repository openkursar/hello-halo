/**
 * A space conversation's session is compared on the automatic toolsets it
 * would be given now: one that became available meanwhile (a mailbox set up
 * while the conversation is open) arrives at the next turn, and nothing
 * changed means the session is reused.
 */

import { describe, it, expect, vi, afterEach, afterAll } from 'vitest'

vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn(), trackErrorSurface: vi.fn() }
}))
vi.mock('../../../../src/main/services/space.service', () => ({ hasSpace: () => true }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp'), getAppPath: vi.fn(() => '/tmp/halo-test-app'), getVersion: vi.fn(() => '0.0.0'), isPackaged: false }
}))
const { createSession } = vi.hoisted(() => ({ createSession: vi.fn() }))
vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({
  createSession,
  getActiveEngine: vi.fn(() => 'anthropic'),
}))
const { startConsumer } = vi.hoisted(() => ({ startConsumer: vi.fn() }))
vi.mock('../../../../src/main/services/agent/session-consumer', () => ({ startConsumer }))
vi.mock('../../../../src/main/services/agent/conversation-sink', () => ({ createConversationSink: vi.fn() }))
vi.mock('../../../../src/main/services/agent/mcp-auth-state', () => ({ purgeStaleMcpOAuth: vi.fn(async () => {}) }))
vi.mock('../../../../src/main/services/agent/events', () => ({ emitAgentEvent: vi.fn() }))
vi.mock('../../../../src/main/services/agent/reasoning-effort', () => ({ applySessionReasoningEffort: vi.fn() }))
vi.mock('../../../../src/main/services/agent/knowledge-context', () => ({
  resolveConversationKnowledgeBases: vi.fn(() => []),
  resolveConversationKnowledgeBaseIds: vi.fn(() => []),
}))
const toolsets = vi.hoisted(() => ({ key: 'ai-browser,halo-api-ref' }))
vi.mock('../../../../src/main/services/agent/toolsets/broker', () => ({ automaticToolsetsKey: () => toolsets.key,
  setSessionInvalidator: vi.fn(),
  buildCreationTimeServers: vi.fn(() => ({})),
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
  closeAllV2Sessions,
  stopSessionCleanup,
  activeSessions,
} from '../../../../src/main/services/agent/session-manager'

function fakeSession() {
  return { query: { transport: { isReady: () => true, onExit: () => () => {} } }, close: vi.fn() }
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

describe('a space conversation follows the automatic toolsets available now', () => {
  const send = (servers: () => Record<string, unknown>) =>
    getOrCreateV2Session('space', 'conv', { systemPrompt: 'p', model: 'm' }, undefined, undefined, undefined, undefined, servers)

  it('rebuilds at the next turn with the email tools once a mailbox is set up', async () => {
    toolsets.key = 'ai-browser,halo-api-ref'
    createSession.mockImplementation(async () => fakeSession())
    const servers = vi.fn(() => (toolsets.key.includes('halo-email') ? { 'ai-browser': {}, 'halo-email': {} } : { 'ai-browser': {} }))
    const first = await send(servers)

    toolsets.key = 'ai-browser,halo-api-ref,halo-email:'
    const next = await send(servers)

    expect(next).not.toBe(first)
    expect(createSession).toHaveBeenCalledTimes(2)
    expect(Object.keys(createSession.mock.calls[1][0].mcpServers)).toContain('halo-email')
    expect(first.close).toHaveBeenCalled()
  })

  it('rebuilds when the email tools gain the calendar', async () => {
    toolsets.key = 'halo-email:'
    createSession.mockImplementation(async () => fakeSession())
    const first = await send(() => ({ 'halo-email': {} }))
    toolsets.key = 'halo-email:calendar'
    expect(await send(() => ({ 'halo-email': {} }))).not.toBe(first)
    expect(createSession).toHaveBeenCalledTimes(2)
  })

  it('reuses the session when nothing changed', async () => {
    toolsets.key = 'ai-browser,halo-email:calendar'
    createSession.mockImplementation(async () => fakeSession())
    const servers = vi.fn(() => ({ 'ai-browser': {}, 'halo-email': {} }))
    const first = await send(servers)
    expect(await send(servers)).toBe(first)
    expect(await send(servers)).toBe(first)
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(servers).toHaveBeenCalledTimes(1)
  })
})
