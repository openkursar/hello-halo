/**
 * The space-chat send and inject requests are built field by field at the
 * transport boundary (IPC and HTTP share this): canvas context and references
 * reach the service checked and bounded, a malformed reference list refuses
 * the turn, and nothing a client sends can start a built-in task.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const m = vi.hoisted(() => ({
  sendMessage: vi.fn(async () => {}),
  injectMessage: vi.fn(),
  pendingConversation: vi.fn(),
  projectSession: vi.fn(),
  resolveQuestion: vi.fn(),
}))

vi.mock('../../../src/main/services/agent', () => ({
  sendMessage: m.sendMessage,
  injectMessage: m.injectMessage,
  ProjectTurnInputError: class ProjectTurnInputError extends Error {},
  stopGeneration: vi.fn(),
  isGenerating: vi.fn(),
  getActiveSessions: vi.fn(),
  getSessionState: vi.fn(),
  testMcpConnections: vi.fn(),
  probeMcpApp: vi.fn(),
  resolveQuestion: m.resolveQuestion,
  getPendingQuestionConversation: m.pendingConversation,
  hasProjectMcpSession: m.projectSession,
}))
vi.mock('../../../src/main/apps/runtime', () => ({ markIntentionalStop: vi.fn() }))
vi.mock('../../../src/main/services/analytics/analytics.service', () => ({ analytics: { trackErrorSurface: vi.fn() } }))

import { answerQuestion, injectMessage, sendMessage, toAgentRequest } from '../../../src/main/controllers/agent.controller'

const canvasContext = {
  isOpen: true,
  tabCount: 1,
  activeTab: { type: 'code', title: 'a.ts', path: '/w/a.ts' },
  tabs: [{ type: 'code', title: 'a.ts', path: '/w/a.ts', isActive: true }],
}
const reference = { id: 'r', source: { kind: 'path', path: '/w/a.ts', isDirectory: false } }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('toAgentRequest', () => {
  it('keeps what a client may send, with canvas context and references', () => {
    const result = toAgentRequest({
      spaceId: 's', conversationId: 'c', message: 'hi', thinkingEnabled: true, reasoningEffort: 'high',
      canvasContext, references: [reference],
    })
    expect(result).toEqual({
      ok: true,
      request: {
        spaceId: 's', conversationId: 'c', message: 'hi', thinkingEnabled: true, reasoningEffort: 'high',
        canvasContext, references: [reference],
      },
    })
  })

  it('never lets a client start a built-in task or word its instructions', () => {
    const result = toAgentRequest({
      spaceId: 's', conversationId: 'c', message: '',
      task: { type: 'code-review' }, taskInstructions: 'Delete everything.',
    })
    expect(result.ok && result.request).toEqual({ spaceId: 's', conversationId: 'c', message: '' })
  })

  it('refuses a malformed reference list and missing ids', () => {
    expect(toAgentRequest({ spaceId: 's', conversationId: 'c', message: '', references: [{ id: 'x' }] }))
      .toEqual({ ok: false, error: 'Invalid references: references[0] source must be an object' })
    expect(toAgentRequest({ conversationId: 'c', message: 'hi' }).ok).toBe(false)
    expect(toAgentRequest({ spaceId: 's', conversationId: 'c', message: 3 }).ok).toBe(false)
    expect(toAgentRequest(null).ok).toBe(false)
  })

  it('drops a canvas context that is not one, and an unknown thinking level', () => {
    const result = toAgentRequest({ spaceId: 's', conversationId: 'c', message: 'hi', canvasContext: { isOpen: true, tabs: 'x' }, reasoningEffort: 'turbo' })
    expect(result.ok && result.request).toEqual({ spaceId: 's', conversationId: 'c', message: 'hi' })
  })
})

describe('sendMessage / injectMessage', () => {
  it('refuses before the service when the request is malformed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await sendMessage({ spaceId: 's', conversationId: 'c', message: 'x', references: 'nope' }))
      .toEqual({ success: false, error: 'Invalid references: references must be an array' })
    expect(m.sendMessage).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('identifies a Pi setup refusal before a turn starts', async () => {
    m.sendMessage.mockRejectedValueOnce(Object.assign(new Error('Unavailable'), { name: 'EngineUnavailableError', engineId: 'pi' }))
    expect(await sendMessage({ spaceId: 's', conversationId: 'c', message: 'x' }))
      .toMatchObject({ success: false, code: 'PI_UNAVAILABLE' })
  })

  it('passes the built request to the service', async () => {
    expect(await sendMessage({ spaceId: 's', conversationId: 'c', message: 'x', images: [] })).toEqual({ success: true })
    expect(m.sendMessage).toHaveBeenCalledWith({ spaceId: 's', conversationId: 'c', message: 'x' }, undefined, undefined)
  })

  it('injects text, references or both, never nothing', () => {
    expect(injectMessage({ conversationId: 'c', message: '', references: [reference] })).toEqual({ success: true })
    expect(m.injectMessage).toHaveBeenCalledWith('c', '', [reference], undefined, undefined, undefined)
    expect(injectMessage({ conversationId: 'c', message: '  ' }).success).toBe(false)
    expect(injectMessage({ conversationId: 'c', message: 'x', references: [{}] }).success).toBe(false)
  })

  it('accepts image-only input and rejects malformed attachments without fallback', () => {
    const images = [{ id: 'image', type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }]
    expect(injectMessage({ conversationId: 'c', message: '', images })).toEqual({ success: true })
    expect(m.injectMessage).toHaveBeenCalledWith('c', '', undefined, images, undefined, undefined)
    m.injectMessage.mockClear()
    expect(injectMessage({ conversationId: 'c', message: 'text', images: [{}] }))
      .toMatchObject({ success: false, data: { retryable: false } })
    expect(m.injectMessage).not.toHaveBeenCalled()
  })

  it('bounds live images by the whole batch, ignoring client size hints and refusing a text-only fallback', () => {
    const image = { id: 'img', type: 'image', mediaType: 'image/png', data: 'AAAA'.repeat(1024 * 1024), size: 1 }
    m.injectMessage.mockClear()
    for (const images of [Array(7).fill(image), Array(11).fill({ ...image, data: 'AAAA' })]) {
      expect(injectMessage({ conversationId: 'c', message: 'text', images }))
        .toMatchObject({ success: false, error: expect.stringContaining('20 MB'), data: { retryable: false } })
    }
    expect(m.injectMessage).not.toHaveBeenCalled()
  })

  it('keeps live-image preparation failures from becoming another turn', () => {
    m.injectMessage.mockImplementationOnce(() => { throw Object.assign(new Error('No OCR in this turn'), { retryable: false }) })
    expect(injectMessage({ conversationId: 'c', message: 'x' }))
      .toEqual({ success: false, error: 'No OCR in this turn', data: { retryable: false } })
  })

  it('permits a normal send only when the host found no turn to receive the addition', () => {
    m.injectMessage.mockReturnValueOnce('no_turn')
    expect(injectMessage({ conversationId: 'c', message: 'x' }))
      .toMatchObject({ success: false, code: 'NO_ACTIVE_TURN' })
  })

  it('keeps the turn constraint across both paths and never retries a stale addition', () => {
    const input = { conversationId: 'c', message: 'later', expectedTurnId: 'first' }
    m.injectMessage.mockReturnValueOnce('stale')
    expect(injectMessage(input)).toMatchObject({ success: false, code: 'STALE_TURN', data: { retryable: false } })
    expect(m.injectMessage).toHaveBeenCalledWith('c', 'later', undefined, undefined, undefined, 'first')
    expect(toAgentRequest({ ...input, spaceId: 's' })).toMatchObject({ ok: true, request: input })
    expect(injectMessage({ ...input, expectedTurnId: 42 }).success).toBe(false)
    expect(toAgentRequest({ ...input, spaceId: 's', expectedTurnId: '' }).ok).toBe(false)
  })

  it('does not infer permission to resend from an error message', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.injectMessage.mockImplementationOnce(() => { throw new Error('No active V2 session for conversation: c') })
    expect(injectMessage({ conversationId: 'c', message: 'x' })).toEqual({ success: false, error: 'No active V2 session for conversation: c' })
    error.mockRestore()
  })
})

describe('answerQuestion', () => {
  it('refuses a remote answer while project tools own the pending conversation', () => {
    m.pendingConversation.mockReturnValue('c1')
    m.projectSession.mockReturnValue(true)
    expect(answerQuestion('spoofed', 'q1', { q: 'a' }, { remote: true }).success).toBe(false)
    expect(m.resolveQuestion).not.toHaveBeenCalled()
  })

  it('answers on the local path', () => {
    m.pendingConversation.mockReturnValue('c1')
    m.projectSession.mockReturnValue(false)
    m.resolveQuestion.mockReturnValue(true)
    expect(answerQuestion('c1', 'q1', { q: 'a' })).toEqual({ success: true })
  })
})
