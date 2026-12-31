import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  sessions: new Map<string, any>(), active: new Map<string, any>(),
  running: true, pending: false, addMessage: vi.fn(), updateMessageById: vi.fn(), emit: vi.fn(),
}))
vi.mock('../../../../src/main/services/agent/session-manager', () => ({
  v2Sessions: state.sessions, activeSessions: state.active,
  getConsumerHandle: () => ({ isRunning: state.running, getActiveSessionState: () => state.running ? {} : null }),
  hasPendingSessionInput: () => state.pending,
}))
vi.mock('../../../../src/main/services/conversation.service', () => ({ addMessage: state.addMessage, updateMessageById: state.updateMessageById }))
vi.mock('../../../../src/main/services/agent/helpers', () => ({ getWorkingDir: () => '/tmp' }))
vi.mock('../../../../src/main/services/agent/events', () => ({ emitAgentEvent: state.emit }))
import { hasLiveTurn, sendIntoLiveTurn, withdrawUnreadLiveInput } from '../../../../src/main/services/agent/live-turn'
import { injectMessage } from '../../../../src/main/services/agent/inject-message'

const keep = { onWithdrawn: () => {} }

beforeEach(() => {
  state.sessions.clear()
  state.active.clear()
  state.running = true
  state.pending = false
  state.addMessage.mockReset()
  state.updateMessageById.mockReset()
  state.emit.mockReset()
})

describe('live input acceptance', () => {
  it.each(['rejected', 'unconfirmed'])('records %s on the original supplement and announces it', outcome => {
    const send = vi.fn((_message: string, _options: any) => true)
    state.sessions.set('chat', { spaceId: 'space', session: { sendIntoLiveTurn: send } })
    const recorded = { id: 'm1', role: 'user', content: 'wait', source: 'injection', timestamp: 't', metadata: { references: [] } }
    state.addMessage.mockReturnValueOnce(recorded)
    state.updateMessageById.mockImplementationOnce((_space, _chat, _id, patch) => ({ ...recorded, ...patch }))
    injectMessage('chat', 'wait')
    send.mock.calls[0][1].onDeliveryFailed(outcome)
    const metadata = { references: [], inputOutcome: outcome }
    expect(state.updateMessageById).toHaveBeenCalledWith('space', 'chat', 'm1', { metadata })
    expect(state.emit).toHaveBeenLastCalledWith('agent:input-stopped', 'space', 'chat', { messages: [{ ...recorded, metadata }] })
    expect(send).toHaveBeenCalledOnce()
  })

  it('joins the running turn even while a rebuild is deferred to the turn end', () => {
    const send = vi.fn((_message: any, _options: any) => true)
    state.sessions.set('chat', { session: { sendIntoLiveTurn: send } })
    expect(sendIntoLiveTurn('chat', 'message', undefined, keep)).toBe(true)
    expect(send).toHaveBeenCalledWith('message', { onWithdrawn: expect.any(Function) })
  })

  it('keeps a pending continuation live between consumer turns', () => {
    state.running = false
    state.pending = true
    expect(hasLiveTurn('chat')).toBe(true)
  })

  it('preserves images in the accepted SDK message', () => {
    const send = vi.fn((_message: any, _options: any) => true)
    state.sessions.set('chat', { session: { sendIntoLiveTurn: send } })
    expect(sendIntoLiveTurn('chat', 'look', [{ id: 'image', mediaType: 'image/png', data: 'aW1hZ2U=' }] as any, keep)).toBe(true)
    expect(send.mock.calls[0][0].message.content).toEqual([
      { type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
    ])
  })

  it('delivers a UI image addition to the SDK and keeps it when unread input is stopped', () => {
    const send = vi.fn((_message: any, _options: any) => true)
    const images = [{ id: 'image', type: 'image' as const, mediaType: 'image/png' as const, data: 'aW1hZ2U=' }]
    state.sessions.set('chat', { spaceId: 'space', imageInput: { model: 'vision', supportsVision: true, ocrAvailable: false }, session: { sendIntoLiveTurn: send } })
    state.addMessage.mockReturnValueOnce({ id: 'input', content: '', images, source: 'injection' })
    state.updateMessageById.mockReturnValueOnce({ id: 'input', images, metadata: { inputOutcome: 'stopped' } })
    injectMessage('chat', '', undefined, images)
    expect(send.mock.calls[0][0].message.content).toContainEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } })
    expect(state.emit).toHaveBeenCalledWith('agent:input-arrived', 'space', 'chat', expect.objectContaining({ messages: [expect.objectContaining({ images })] }))
    send.mock.calls[0][1].onWithdrawn()
    expect(state.updateMessageById).toHaveBeenCalledWith('space', 'chat', 'input', { metadata: { inputOutcome: 'stopped' } })
    expect(state.emit).toHaveBeenCalledWith('agent:input-stopped', 'space', 'chat', { messages: [expect.objectContaining({ images })] })
  })

  it('keeps success after native acceptance when recording fails, avoiding duplicate fallback', () => {
    const send = vi.fn((_message: any, _options: any) => true)
    state.sessions.set('chat', { spaceId: 'space', session: { sendIntoLiveTurn: send } })
    state.addMessage.mockImplementationOnce(() => { throw new Error('disk unavailable') })
    expect(() => injectMessage('chat', 'accepted')).not.toThrow()
    expect(send).toHaveBeenCalledOnce()
  })

  it('allows normal-send fallback after a non-vision turn ended without OCR', () => {
    state.running = false
    state.sessions.set('chat', { spaceId: 'space', imageInput: { model: 'text', supportsVision: false, ocrAvailable: false }, session: {} })
    expect(injectMessage('chat', '', undefined, [{ id: 'i', type: 'image', mediaType: 'image/png', data: 'aA==' }])).toBe('no_turn')
    expect(state.addMessage).not.toHaveBeenCalled()
  })

  it('does not let an old addition join a replacement or reopen a stopped session', () => {
    const send = vi.fn(() => true)
    const info = { session: { sendIntoLiveTurn: send }, inputTurnId: 'second' as string | null }
    state.sessions.set('chat', info)
    const add = () => injectMessage('chat', 'late', undefined, undefined, undefined, 'first')
    expect(add()).toBe('stale')
    info.inputTurnId = null
    expect(add()).toBe('stale')
    state.running = false
    expect(add()).toBe('stale')
    state.sessions.delete('chat')
    expect(add()).toBe('stale')
    state.sessions.set('chat', { ...info, inputTurnId: 'first' })
    expect(add()).toBe('no_turn')
    expect(send).not.toHaveBeenCalled()
    expect(state.addMessage).not.toHaveBeenCalled()
  })

  it('does not turn a live refusal into a second turn', () => {
    state.sessions.set('chat', { spaceId: 'space', session: { sendIntoLiveTurn: () => false } })
    expect(() => injectMessage('chat', 'late')).toThrow(expect.objectContaining({ retryable: false }))
    expect(state.addMessage).not.toHaveBeenCalled()
  })
})

describe('live input withdrawal', () => {
  /** A session whose withdrawal takes back every input accepted so far. */
  function withdrawingSession() {
    const accepted: Array<{ onWithdrawn?: () => void }> = []
    const session = {
      sendIntoLiveTurn: (_message: unknown, options?: { onWithdrawn?: () => void }) => { accepted.push(options ?? {}); return true },
      withdrawUnreadInput: vi.fn(async () => {
        const taken = accepted.splice(0)
        for (const input of taken) input.onWithdrawn?.()
        return taken.length
      }),
    }
    return session
  }

  it("calls the sender's handler when a stop withdraws its input", async () => {
    const session = withdrawingSession()
    state.sessions.set('chat', { spaceId: 'space', session })
    const onWithdrawn = vi.fn()
    sendIntoLiveTurn('chat', 'stopped', undefined, { onWithdrawn })
    await withdrawUnreadLiveInput('chat')
    expect(session.withdrawUnreadInput).toHaveBeenCalledOnce()
    expect(onWithdrawn).toHaveBeenCalledOnce()
  })

  it('isolates a failing handler from the rest of the stop', async () => {
    const session = withdrawingSession()
    state.sessions.set('chat', { spaceId: 'space', session })
    const second = vi.fn()
    sendIntoLiveTurn('chat', 'first', undefined, { onWithdrawn: () => { throw new Error('handler broke') } })
    sendIntoLiveTurn('chat', 'second', undefined, { onWithdrawn: second })
    await expect(withdrawUnreadLiveInput('chat')).resolves.toBeUndefined()
    expect(second).toHaveBeenCalledOnce()
  })

  it('tolerates an engine without withdrawal and a withdrawal that fails', async () => {
    state.sessions.set('plain', { session: { sendIntoLiveTurn: () => true } })
    await expect(withdrawUnreadLiveInput('plain')).resolves.toBeUndefined()
    state.sessions.set('broken', { session: { withdrawUnreadInput: async () => { throw new Error('transport gone') } } })
    await expect(withdrawUnreadLiveInput('broken')).resolves.toBeUndefined()
    await expect(withdrawUnreadLiveInput('missing')).resolves.toBeUndefined()
  })

  it("marks a person's withdrawn injection stopped and announces it", async () => {
    const session = withdrawingSession()
    state.sessions.set('chat', { spaceId: 'space', session })
    const recorded = { id: 'm1', role: 'user', content: 'wait', source: 'injection', timestamp: 't', metadata: { references: [] } }
    state.addMessage.mockReturnValueOnce(recorded)
    state.updateMessageById.mockImplementationOnce((_space, _chat, _id, patch) => ({ ...recorded, ...patch }))
    injectMessage('chat', 'wait')
    await withdrawUnreadLiveInput('chat')
    expect(state.updateMessageById).toHaveBeenCalledWith('space', 'chat', 'm1', { metadata: { references: [], inputOutcome: 'stopped' } })
    expect(state.emit).toHaveBeenLastCalledWith('agent:input-stopped', 'space', 'chat', {
      messages: [{ ...recorded, metadata: { references: [], inputOutcome: 'stopped' } }],
    })
  })

  it('skips the mark when the injection record is gone', async () => {
    const session = withdrawingSession()
    state.sessions.set('chat', { spaceId: 'space', session })
    state.addMessage.mockReturnValueOnce({ id: 'm1', role: 'user', content: 'wait', source: 'injection', timestamp: 't' })
    state.updateMessageById.mockReturnValueOnce(null)
    injectMessage('chat', 'wait')
    state.emit.mockClear()
    await withdrawUnreadLiveInput('chat')
    expect(state.emit).not.toHaveBeenCalled()
  })
})
