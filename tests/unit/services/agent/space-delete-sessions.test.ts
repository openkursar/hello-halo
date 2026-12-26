/**
 * Before a space's folder is deleted, its idle sessions are closed and their
 * engine processes waited for: Windows will not remove a folder a live process
 * works in. Busy sessions and other spaces' sessions are left running.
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
vi.mock('../../../../src/main/services/agent/reasoning-effort', () => ({ applySessionReasoningEffort: vi.fn(), pickReasoningEffort: vi.fn(() => undefined) }))
vi.mock('../../../../src/main/services/agent/knowledge-context', () => ({
  resolveConversationKnowledgeBases: vi.fn(() => []),
  resolveConversationKnowledgeBaseIds: vi.fn(() => []),
}))
vi.mock('../../../../src/main/services/agent/toolsets/broker', () => ({ automaticToolsetsKey: () => '',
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
  closeSpaceSessions,
  stopSessionCleanup,
  isSpaceBusy,
} from '../../../../src/main/services/agent/session-manager'

/** Engine processes still running, by pid. */
const alive = new Set<number>()

function fakeSession(pid: number) {
  alive.add(pid)
  return { pid, query: { transport: { isReady: () => true, onExit: () => () => {} } }, close: vi.fn() }
}

async function withSession(spaceId: string, conversationId: string, pid: number, turn: unknown = null) {
  const session = fakeSession(pid)
  createSession.mockResolvedValueOnce(session)
  startConsumer.mockReturnValueOnce({
    isRunning: true,
    getActiveSessionState: () => turn,
    getTeamLifecycleThoughts: () => [],
    stop: vi.fn(),
  })
  await getOrCreateV2Session(spaceId, conversationId, { systemPrompt: 'p', model: 'm' }, undefined, undefined, {} as never)
  return session
}

const kill = vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
  if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
  return true
}) as typeof process.kill)

afterEach(() => {
  vi.useRealTimers()
  closeAllV2Sessions()
  alive.clear()
  createSession.mockReset()
  startConsumer.mockReset()
})

afterAll(() => {
  kill.mockRestore()
  stopSessionCleanup()
})

describe('closeSpaceSessions', () => {
  it('awaits execution cleanup for a session that owns no process', async () => {
    const session = await withSession('space-a', 'conv-worker', 401)
    session.pid = undefined as unknown as number
    let release!: () => void
    const persistence = new Promise<void>(resolve => { release = resolve })
    const flush = vi.fn(() => persistence)
    Object.assign(session, { flush })
    let settled = false
    const closing = closeSpaceSessions('space-a', 'space deleted').then(() => { settled = true })
    await new Promise(resolve => setImmediate(resolve))
    expect(flush).toHaveBeenCalledOnce()
    expect(settled).toBe(false)
    release()
    await closing
    expect(settled).toBe(true)
  })

  it('refuses folder removal when execution-side persistence has not settled', async () => {
    const session = await withSession('space-a', 'conv-worker-stuck', 402)
    session.pid = undefined as unknown as number
    Object.assign(session, { flush: () => new Promise<void>(() => {}) })
    await expect(closeSpaceSessions('space-a', 'space deleted', 20)).rejects.toThrow('cleanup has not finished')
  })

  it('closes the space’s idle sessions and returns only after their processes are gone', async () => {
    const session = await withSession('space-a', 'conv-a', 101)
    vi.useFakeTimers()
    let settled = false
    const closing = closeSpaceSessions('space-a', 'space deleted').then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(120)
    expect(session.close).toHaveBeenCalledOnce()
    expect(kill).toHaveBeenCalledWith(101, 0)
    expect(settled).toBe(false)

    alive.delete(101)
    await vi.advanceTimersByTimeAsync(100)
    expect(settled).toBe(true)
    await closing
  })

  it('leaves busy sessions and other spaces alone', async () => {
    const answering = await withSession('space-a', 'conv-busy', 201, { thoughts: [] })
    const elsewhere = await withSession('space-b', 'conv-other', 202)

    await closeSpaceSessions('space-a', 'space deleted')

    expect(answering.close).not.toHaveBeenCalled()
    expect(elsewhere.close).not.toHaveBeenCalled()
    expect(isSpaceBusy('space-a')).toBe(true)
  })

  it('gives up waiting after the timeout and logs which process is still there', async () => {
    await withSession('space-a', 'conv-stuck', 301)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      vi.useFakeTimers()
      const closing = closeSpaceSessions('space-a', 'space deleted', 100)
      await vi.advanceTimersByTimeAsync(99)
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('301'))
      await vi.advanceTimersByTimeAsync(1)
      await closing
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('301'))
    } finally { warn.mockRestore() }
  })
})
