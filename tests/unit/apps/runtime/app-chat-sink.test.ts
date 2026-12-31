/**
 * Unit tests for apps/runtime/app-chat-sink — turn ownership.
 *
 * The bug this pins: digital-human chat used to read the SDK stream once per
 * user message. A turn CC produced between messages (a background task
 * finishing, a team agent reporting) stayed queued in the pipe, and the next
 * message consumed it as if it were its own answer — every later reply then
 * lagged one turn behind, permanently.
 *
 * With continuous consumption, ownership is decided by order: a round enqueued
 * before a turn starts is claimed by that turn; a turn starting with an empty
 * queue is autonomous and must never settle somebody's round.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ── Collaborators the sink reaches for on delivery / persistence ──
const { pushToChat, findSession, writeEvent, saveChatSessionId, saveChatEngineBinding } = vi.hoisted(() => ({
  pushToChat: vi.fn(() => true),
  findSession: vi.fn(() => ({ instanceId: 'inst-1' })),
  writeEvent: vi.fn(),
  saveChatSessionId: vi.fn(),
  saveChatEngineBinding: vi.fn(() => true),
}))

vi.mock('../../../../src/main/apps/runtime/im-session-registry', () => ({
  getImSessionRegistry: () => ({ findSession, clearPendingResume: vi.fn() }),
}))

vi.mock('../../../../src/main/apps/runtime/im-channels', () => ({
  getActiveImChannelManager: () => ({ getInstance: () => ({ pushToChat }) }),
}))

vi.mock('../../../../src/main/apps/runtime/session-store', () => ({
  openSessionWriter: () => ({ writeEvent, writeTrigger: vi.fn() }),
  saveChatSessionId,
  saveChatEngineBinding,
}))

const { stopGeneration } = vi.hoisted(() => ({ stopGeneration: vi.fn(async () => {}) }))

vi.mock('../../../../src/main/services/agent/control', () => ({ stopGeneration }))
vi.mock('../../../../src/main/services/agent', () => ({
  listResidentSessions: () => [], hasPendingSessionInput: () => false,
  // What an IM chat reads of a failure is im-error-reply.test's.
  isRefusedLocalConnection: () => false, isEngineSetupError: () => false,
}))

import {
  getAppChatSink,
  hasActiveAppChatRound,
  disposeAppChatSink,
  onAppChatRoundChange,
  sweepIdleAppChatSinks,
  SINK_IDLE_RELEASE_MS,
  bindAppChatEngine,
} from '../../../../src/main/apps/runtime/app-chat-sink'
import { AppChatTurnInterrupted } from '../../../../src/main/apps/runtime/turn-ending'
import { convertEventsToMessages, type StoredEvent } from '../../../../src/main/apps/runtime/session-transcript'

// ============================================
// Helpers
// ============================================

const IM_KEY = 'app-chat:app-1:wecom-bot:group:room-1'

function makeSink(conversationId = IM_KEY) {
  return getAppChatSink({
    appId: 'app-1',
    conversationId,
    runId: 'chat-wecom-bot-group-room-1',
    spacePath: '/tmp/space',
  })
}

/** A minimal StreamResult carrying one assistant text block's worth of reply. */
function makeResult(overrides: Record<string, unknown> = {}) {
  return {
    finalContent: '',
    hasMeaningfulContent: true,
    thoughts: [],
    tokenUsage: null,
    isInterrupted: false,
    wasAborted: false,
    hasErrorThought: false,
    reachedMaxTurns: false,
    firstEventReceived: true,
    drainTimedOut: false,
    ...overrides,
  } as never
}

/** Feed the sink one assistant text block, as processStream would. */
function feedText(sink: ReturnType<typeof makeSink>, text: string) {
  sink.onRawMessage({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
}

/**
 * Feed a thinking-only assistant envelope. Gateways behind OpenAI-compat
 * engines can stream reasoning without ever emitting a text block; the answer
 * then only exists in the terminal result. Pins the #299 shape.
 */
function feedThinkingOnly(sink: ReturnType<typeof makeSink>) {
  sink.onRawMessage({
    type: 'assistant',
    message: { content: [{ type: 'thinking', thinking: 'reasoning about the request' }] },
  })
}

describe('disposed chat writers', () => {
  it('rejects late output and binding writes after workspace sinks were retired', () => {
    const sink = makeSink()
    const bound = bindAppChatEngine(sink, { spacePath: '/tmp/old-space', appId: 'app-1', runId: 'chat', engineId: 'halo', expected: {} })
    sink.writePreInitFailure(new Error('before close'))
    disposeAppChatSink(IM_KEY)
    writeEvent.mockClear()
    saveChatEngineBinding.mockClear()
    saveChatSessionId.mockClear()
    bound.onRawMessage?.({ type: 'assistant', message: { content: [{ type: 'text', text: 'late' }] } })
    bound.onTurnComplete(makeResult({ capturedSessionId: 'late-session', engineId: 'halo' }))
    sink.writePreInitFailure(new Error('late failure'))
    expect(writeEvent).not.toHaveBeenCalled()
    expect(saveChatEngineBinding).not.toHaveBeenCalled()
    expect(saveChatSessionId).not.toHaveBeenCalled()
  })
})

describe('how a turn ended, as its record keeps it', () => {
  afterEach(() => disposeAppChatSink(IM_KEY))

  it('links only the claimed opening input to the first saved reply, never the next round or autonomous work', async () => {
    const id = 'app-chat:app-1'
    const sink = makeSink(id)
    writeEvent.mockClear().mockReturnValue(true)
    const linkReply = vi.fn()
    try {
      const cancelled = sink.beginRound({ personalInputId: 'cancelled' })
      cancelled.cancel()
      const first = sink.beginRound({ personalInputId: 'mine' })
      const second = sink.beginRound({})
      for (const text of ['answer', 'API answer', 'autonomous']) {
        sink.onTurnStart({ linkReply, deliveryKey: {} })
        sink.onRawMessage({ type: 'system', subtype: 'init' })
        feedText(sink, text)
        sink.onRawMessage({ type: 'result', result: text })
        sink.onTurnComplete(makeResult({ finalContent: text }))
      }
      await Promise.all([first.done, second.done])
      const events = writeEvent.mock.calls.map(([event]) => event).filter(event => event._replyId)
      expect(events.map(event => event._personalInputId)).toEqual(['mine', undefined, null, undefined, null, undefined])
      expect(linkReply.mock.calls).toEqual(events.filter(event => event.type === 'assistant').map(event => [event._replyId]))
    } finally {
      disposeAppChatSink(id)
    }
  })

  it('keeps unsigned incoming words distinct from local words in live records', () => {
    const sink = makeSink()
    const remote = sink.writeUserMessage('check', undefined, { kind: 'human_message', correlationId: 'incoming', remote: true })
    const local = sink.writeUserMessage('check', undefined, { kind: 'human_message', correlationId: 'local' })
    expect(remote).toMatchObject({ role: 'user', metadata: { remoteTeamInput: true } })
    expect(remote.metadata?.teamInputAuthor).toBeUndefined()
    expect(local.metadata?.remoteTeamInput).toBeUndefined()
  })

  it.each(['retirement', 'interrupt', 'empty interrupt'] as const)('reads a confirmed team deadline on its own round only (%s)', async mode => {
    writeEvent.mockClear()
    const sink = makeSink()
    let expired = false
    const round = sink.beginRound({ readTeamTurnTimeoutMs: () => expired ? 300_000 : undefined })
    const linkReply = vi.fn()
    writeEvent.mockReturnValue(true)
    sink.onTurnStart({ linkReply, deliveryKey: {} })
    sink.onRawMessage({ type: 'system', subtype: 'init' })
    expect(sink.turnTermination()).toBeUndefined()
    expired = true
    expect(sink.turnTermination()).toBe('deadline')
    const content = mode === 'empty interrupt' ? '' : 'partial answer'
    const result = makeResult({ finalContent: content, hasMeaningfulContent: !!content, wasAborted: true, stopReason: 'internal' })
    if (mode === 'retirement') { sink.onConsumerStopped(result); await expect(round.done).rejects.toThrow() }
    else { sink.onTurnComplete(result); await round.done }
    const next = sink.beginRound({})
    sink.onTurnStart()
    sink.onRawMessage({ type: 'system', subtype: 'init' })
    sink.onConsumerStopped(makeResult({ finalContent: 'another reply' }))
    await expect(next.done).rejects.toThrow()
    const rows = convertEventsToMessages(writeEvent.mock.calls.map(([event]) => event as StoredEvent))
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ content, error: 'This team member reached the time limit for one turn.', metadata: { teamTurnTimeoutMs: 300_000 } })
    expect(linkReply.mock.calls).toEqual([[rows[0].metadata?.usageReplyId]])
    expect(rows[0].metadata?.usageReplyId).toMatch(/^reply-/)
    expect(rows[1].metadata?.teamTurnTimeoutMs).toBeUndefined()
    expect(rows[1].error).toContain('session ended')
  })

  it('keeps one deadline for a submitted input even when the retired consumer never received init', async () => {
    writeEvent.mockClear()
    const sink = makeSink()
    const round = sink.beginRound({ readTeamTurnTimeoutMs: () => 300_000 })
    sink.onConsumerStopped()
    await expect(round.done).rejects.toThrow()
    sink.onConsumerStopped()
    expect(writeEvent).toHaveBeenCalledTimes(1)
    const rows = convertEventsToMessages(writeEvent.mock.calls.map(([event]) => event as StoredEvent))
    expect(rows).toMatchObject([{ content: '', metadata: { teamTurnTimeoutMs: 300_000 } }])
  })

  it('persists the engine context with the member result, without a second write or a ledger', () => {
    const key = 'app-chat:app-1:team:team-1:epoch-1'
    const sink = bindAppChatEngine(makeSink(key), { spacePath: '/tmp/space', appId: 'app-1', runId: 'member-run', engineId: 'halo', expected: {} })
    const context = { inputTokens: 53, outputTokens: 8, cacheReadTokens: 4, cacheCreationTokens: 1, contextWindow: 2400, totalCostUsd: 0.2, costScope: 'turn' as const }
    const result = { type: 'result', result: 'Done', usage: { input_tokens: 190 }, modelUsage: {} }
    writeEvent.mockClear()
    sink.onTurnStart?.()
    sink.onRawMessage?.(result, context)
    sink.onTurnComplete(makeResult({ tokenUsage: context }))
    expect(writeEvent.mock.calls.map(([event]) => event)).toEqual([{ ...result, _contextUsage: context }])
    expect(convertEventsToMessages(writeEvent.mock.calls.map(([event]) => event as StoredEvent))).toMatchObject([{ content: 'Done', tokenUsage: context }])
    disposeAppChatSink(key)
  })

  it('writes the ending of a reply that was stopped with the words it had shown, and nothing for one that finished', () => {
    const sink = makeSink()
    writeEvent.mockClear()
    sink.onTurnComplete(makeResult({ finalContent: 'checking', hasMeaningfulContent: true, wasAborted: true, isInterrupted: true, stopReason: 'user' }))
    expect(writeEvent).toHaveBeenCalledWith({ type: 'reply_ending', ending: 'stopped', content: 'checking' })

    writeEvent.mockClear()
    sink.onTurnComplete(makeResult({ finalContent: '', hasMeaningfulContent: false, wasAborted: true, isInterrupted: true, stopReason: 'user' }))
    expect(writeEvent).toHaveBeenCalledWith({ type: 'reply_ending', ending: 'stopped' })

    writeEvent.mockClear()
    sink.onTurnComplete(makeResult({ finalContent: 'done' }))
    expect(writeEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'reply_ending' }))
  })
})

describe('digital human engine binding writes', () => {
  beforeEach(() => {
    saveChatEngineBinding.mockReset().mockReturnValue(true)
    saveChatSessionId.mockReset()
  })

  it('captures the preparation state and writes the engine that owns the result', () => {
    const onTurnComplete = vi.fn()
    const expected = { sessionId: 'previous' }
    const sink = bindAppChatEngine({ onTurnComplete }, { spacePath: '/space', appId: 'person', runId: 'chat', engineId: 'halo', expected })
    sink.onTurnComplete(makeResult({ engineId: 'halo', capturedSessionId: 'new-session' }))
    expect(saveChatEngineBinding).toHaveBeenCalledWith('/space', 'person', 'chat', { version: 1, engineId: 'halo', sessionId: 'new-session' }, expected)
    sink.onTurnComplete(makeResult({ engineId: 'halo', capturedSessionId: 'new-session' }))
    expect(saveChatEngineBinding).toHaveBeenCalledTimes(1)
    expect(onTurnComplete).toHaveBeenCalledTimes(2)
  })

  it('retains reload intent for an acknowledged CC continuation and not for a different engine', () => {
    const expected = { sessionId: 'legacy-native', useCurrentInstructions: true as const }
    const cc = bindAppChatEngine({ onTurnComplete: vi.fn() }, { spacePath: '/space', appId: 'person', runId: 'chat', engineId: 'anthropic', expected })
    cc.onTurnComplete(makeResult({ engineId: 'anthropic', capturedSessionId: 'legacy-native' }))
    expect(saveChatEngineBinding).toHaveBeenLastCalledWith('/space', 'person', 'chat',
      { version: 1, engineId: 'anthropic', sessionId: 'legacy-native', useCurrentInstructions: true }, expected)
    saveChatEngineBinding.mockClear()
    const halo = bindAppChatEngine({ onTurnComplete: vi.fn() }, { spacePath: '/space', appId: 'person', runId: 'chat', engineId: 'halo', expected })
    halo.onTurnComplete(makeResult({ engineId: 'halo', capturedSessionId: 'new-halo-native' }))
    expect(saveChatEngineBinding).toHaveBeenLastCalledWith('/space', 'person', 'chat',
      { version: 1, engineId: 'halo', sessionId: 'new-halo-native' }, expected)
  })

  it('binds a new fork identity while keeping its inherited reload intent', () => {
    const expected = { sessionId: 'source-native', useCurrentInstructions: true as const }
    const onTurnComplete = vi.fn()
    const sink = bindAppChatEngine({ onTurnComplete }, {
      spacePath: '/space', appId: 'person', runId: 'chat-local-direct-fork', engineId: 'anthropic', expected,
    })
    sink.onTurnComplete(makeResult({ engineId: 'anthropic', capturedSessionId: 'destination-native' }))
    const binding = { version: 1, engineId: 'anthropic', sessionId: 'destination-native', useCurrentInstructions: true }
    expect(saveChatEngineBinding).toHaveBeenCalledWith('/space', 'person', 'chat-local-direct-fork', binding, expected)
    sink.onTurnComplete(makeResult({ engineId: 'anthropic', capturedSessionId: 'destination-native' }))
    expect(saveChatEngineBinding).toHaveBeenCalledTimes(1)
    expect(onTurnComplete).toHaveBeenCalledTimes(2)
    expect(expected).toEqual({ sessionId: 'source-native', useCurrentInstructions: true })
  })

  it('does not fall back to the legacy writer after a late binding was refused', () => {
    saveChatEngineBinding.mockReturnValue(false)
    const actual = makeSink('app-chat:binding-rejected')
    const sink = bindAppChatEngine(actual, { spacePath: '/space', appId: 'person', runId: 'chat', engineId: 'anthropic', expected: {} })
    sink.onTurnComplete(makeResult({ engineId: 'anthropic', capturedSessionId: 'late' }))
    expect(saveChatEngineBinding).toHaveBeenCalledTimes(1)
    expect(saveChatSessionId).not.toHaveBeenCalled()
    disposeAppChatSink('app-chat:binding-rejected')
  })

  it('rejects a result stamped with another consumer engine', () => {
    const onTurnComplete = vi.fn()
    const sink = bindAppChatEngine({ onTurnComplete }, { spacePath: '/space', appId: 'person', runId: 'chat', engineId: 'halo', expected: {} })
    sink.onTurnComplete(makeResult({ engineId: 'anthropic', capturedSessionId: 'foreign' }))
    expect(saveChatEngineBinding).not.toHaveBeenCalled()
    expect(onTurnComplete).toHaveBeenCalledWith(expect.objectContaining({ capturedSessionId: undefined }))
  })
})

// ============================================
// Tests
// ============================================

describe('app-chat sink turn ownership', () => {
  beforeEach(() => {
    disposeAppChatSink(IM_KEY)
    pushToChat.mockClear()
    findSession.mockClear()
    writeEvent.mockReset()
    saveChatSessionId.mockReset()
    saveChatEngineBinding.mockReset().mockReturnValue(true)
  })

  it('settles the round with the reply of the turn that follows it', async () => {
    const sink = makeSink()
    const onReply = vi.fn()

    const round = sink.beginRound({ onReply })
    sink.onTurnStart()
    feedText(sink, 'the answer')
    sink.onTurnComplete(makeResult())

    await expect(round.done).resolves.toBeUndefined()
    expect(onReply).toHaveBeenCalledWith('the answer')
    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('pushes an autonomous turn to the IM chat instead of settling a round', () => {
    const sink = makeSink()

    sink.onTurnStart()
    feedText(sink, 'background task finished')
    sink.onTurnComplete(makeResult())

    expect(pushToChat).toHaveBeenCalledWith('room-1', 'background task finished', 'group')
  })

  it('records whether the settling turn asked the user', async () => {
    const sink = makeSink()
    const round = sink.beginRound({})

    sink.onTurnStart()
    sink.noteAskedUser()
    feedText(sink, 'Which option?')
    sink.onTurnComplete(makeResult())

    await expect(round.done).resolves.toBeUndefined()
    expect(round.askedUser).toBe(true)
  })

  it('settles a thinking-only round from result.finalContent when no text block was streamed', async () => {
    const sink = makeSink()
    const onReply = vi.fn()

    const round = sink.beginRound({ onReply })
    sink.onTurnStart()
    feedThinkingOnly(sink)
    sink.onTurnComplete(makeResult({ finalContent: 'the real answer' }))

    await expect(round.done).resolves.toBeUndefined()
    expect(onReply).toHaveBeenCalledWith('the real answer')
  })

  it('pushes result.finalContent for a thinking-only autonomous turn', () => {
    const sink = makeSink()

    sink.onTurnStart()
    feedThinkingOnly(sink)
    sink.onTurnComplete(makeResult({ finalContent: 'background answer' }))

    expect(pushToChat).toHaveBeenCalledWith('room-1', 'background answer', 'group')
  })

  it('does not let an autonomous turn answer the next message', async () => {
    // The exact reported failure: an unsolicited turn lands first, then the
    // user sends. The user's round must be settled by the NEXT turn's text.
    const sink = makeSink()
    const onReply = vi.fn()

    sink.onTurnStart()
    feedText(sink, 'autonomous output')
    sink.onTurnComplete(makeResult())

    const round = sink.beginRound({ onReply })
    sink.onTurnStart()
    feedText(sink, 'answer to the user')
    sink.onTurnComplete(makeResult())

    await round.done
    expect(onReply).toHaveBeenCalledTimes(1)
    expect(onReply).toHaveBeenCalledWith('answer to the user')
  })

  it('cannot be claimed by a turn that was already running when it was enqueued', async () => {
    const sink = makeSink()
    const onReply = vi.fn()

    sink.onTurnStart()             // autonomous turn already in flight
    feedText(sink, 'in-flight output')

    const round = sink.beginRound({ onReply })
    sink.onTurnComplete(makeResult())   // finishes the in-flight turn

    expect(onReply).not.toHaveBeenCalled()
    expect(pushToChat).toHaveBeenCalledWith('room-1', 'in-flight output', 'group')

    sink.onTurnStart()
    feedText(sink, 'real answer')
    sink.onTurnComplete(makeResult())

    await round.done
    expect(onReply).toHaveBeenCalledWith('real answer')
  })

  it('reports an active round from enqueue until its turn completes', () => {
    const sink = makeSink()
    expect(hasActiveAppChatRound(IM_KEY)).toBe(false)

    sink.beginRound({})
    expect(hasActiveAppChatRound(IM_KEY)).toBe(true)

    sink.onTurnStart()
    expect(hasActiveAppChatRound(IM_KEY)).toBe(true)

    sink.onTurnComplete(makeResult())
    expect(hasActiveAppChatRound(IM_KEY)).toBe(false)
  })

  it('fires onMessageAccepted once, only for a solicited turn', () => {
    const sink = makeSink()
    const onMessageAccepted = vi.fn()

    sink.onTurnStart()
    feedText(sink, 'autonomous')
    sink.onTurnComplete(makeResult())

    sink.beginRound({ onMessageAccepted })
    sink.onTurnStart()
    feedText(sink, 'a')
    feedText(sink, 'b')
    sink.onTurnComplete(makeResult())

    expect(onMessageAccepted).toHaveBeenCalledTimes(1)
  })

  it('rejects the round when the turn fails, so the caller can close its transport', async () => {
    const sink = makeSink()
    const round = sink.beginRound({})

    sink.onTurnStart()
    sink.onTurnError(new Error('engine crashed'))

    await expect(round.done).rejects.toThrow('engine crashed')
  })

  it('rejects an empty interrupted turn rather than leaving the caller waiting', async () => {
    const sink = makeSink()
    const round = sink.beginRound({})

    sink.onTurnStart()
    sink.onTurnComplete(makeResult({ isInterrupted: true, hasMeaningfulContent: false }))

    await expect(round.done).rejects.toThrow(/interrupted/i)
  })

  it('fails a round whose turn the engine ended by telling a failed model request', async () => {
    const sink = makeSink()
    const onReply = vi.fn()
    const round = sink.beginRound({ onReply })
    const reason = 'Anthropic API error (403): OAuth authentication is currently not allowed for this organization.'

    sink.onTurnStart()
    sink.onRawMessage({ type: 'assistant', error: 'authentication_failed', message: { model: '<synthetic>', content: [{ type: 'text', text: reason }] } })
    sink.onTurnComplete(makeResult({ hasMeaningfulContent: false, hasErrorThought: true, errorThought: { type: 'error', content: reason } }))

    await expect(round.done).rejects.toThrow(reason)
    expect(onReply).not.toHaveBeenCalled()
  })

  it('pushes nothing for a turn of its own that the engine ended by telling a failed request', () => {
    const sink = makeSink()

    sink.onTurnStart()
    sink.onRawMessage({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: 'API Error: 429 limit reached' }] } })
    sink.onTurnComplete(makeResult({ hasMeaningfulContent: false, hasErrorThought: true, errorThought: { type: 'error', content: 'API Error: 429 limit reached' } }))

    expect(pushToChat).not.toHaveBeenCalled()
  })

  it.each(['internal', 'user', 'controller'] as const)('does not settle a failed empty round as successful after a %s stop', async stopReason => {
    const sink = makeSink()
    const onReply = vi.fn()
    const round = sink.beginRound({ onReply })
    const reason = 'API Error: 429 request quota exceeded'
    sink.onTurnStart()
    sink.onTurnComplete(makeResult({ wasAborted: true, stopReason, hasMeaningfulContent: false,
      hasErrorThought: true, errorThought: { type: 'error', content: reason } }))
    await expect(round.done).rejects.toThrow(reason)
    expect(onReply).not.toHaveBeenCalled()
  })

  it('closes an unanswered inbound message once even when another message joined the turn', async () => {
    const sink = makeSink()
    const onReply = vi.fn()
    const round = sink.beginRound({ onReply, replyOnEmpty: true })
    sink.onTurnStart()
    const joined = sink.observeLiveTurn({ onReply, replyOnEmpty: true })
    feedThinkingOnly(sink)
    sink.onTurnComplete(makeResult({ hasMeaningfulContent: false }))
    await Promise.all([round.done, joined.done])
    expect(onReply.mock.calls).toEqual([['']])
  })

  it.each(['asked', 'stopped', 'quiet', 'no recipient'])('does not manufacture an empty reply when the turn was %s', async mode => {
    const sink = makeSink()
    const onReply = vi.fn()
    const round = sink.beginRound({ onReply, replyOnEmpty: mode !== 'no recipient' })
    sink.onTurnStart()
    if (mode === 'asked') sink.noteAskedUser()
    sink.onTurnComplete(makeResult({ hasMeaningfulContent: false, wasAborted: mode === 'stopped', endedQuietly: mode === 'quiet' }))
    await round.done
    expect(onReply).not.toHaveBeenCalled()
  })

  it.each([
    ['normal', {}, true], ['quiet', { endedQuietly: true }, true], ['partial error', { hasErrorThought: true }, false],
    ['interrupted', { isInterrupted: true }, false], ['stopped', { wasAborted: true }, false],
    ['step limit', { reachedMaxTurns: true }, false], ['waiting', {}, false], ['timed out', {}, false],
  ] as const)('distinguishes a clean team result from a settled reply: %s', async (mode, flags, succeeded) => {
    const sink = makeSink()
    const round = sink.beginRound({ readTeamTurnTimeoutMs: () => mode === 'timed out' ? 100 : undefined })
    sink.onTurnStart()
    if (mode === 'waiting') sink.noteAskedUser()
    sink.onTurnComplete(makeResult({ finalContent: mode === 'quiet' ? '' : 'Draft', ...flags }))
    await round.done
    expect(round.succeeded).toBe(succeeded)
  })

  it('resolves an aborted turn without replying — the caller stopped it on purpose', async () => {
    const sink = makeSink()
    const onReply = vi.fn()
    const round = sink.beginRound({ onReply })

    sink.onTurnStart()
    sink.onTurnComplete(makeResult({ wasAborted: true, isInterrupted: true, hasMeaningfulContent: false }))

    await expect(round.done).resolves.toBeUndefined()
    expect(onReply).not.toHaveBeenCalled()
  })

  it('settles every outstanding round when the consumer stops', async () => {
    const sink = makeSink()
    const first = sink.beginRound({})
    const second = sink.beginRound({})

    sink.onTurnStart()          // first is claimed
    sink.onConsumerStopped()

    await expect(first.done).rejects.toThrow(/session ended/i)
    await expect(second.done).rejects.toThrow(/session ended/i)
  })

  it.each(['session-id', 'checkpoint'] as const)('settles every round even when retirement cannot persist its %s', async stage => {
    const sink = makeSink()
    const onReply = vi.fn()
    const first = sink.beginRound({ onReply })
    const second = sink.beginRound({ onReply })
    sink.onTurnStart()
    const failure = new Error('Fixture disk write failed')
    const writer = stage === 'session-id' ? saveChatSessionId : writeEvent
    writer.mockImplementationOnce(() => { throw failure })

    expect(() => sink.onConsumerStopped(makeResult({
      capturedSessionId: 'partial-sdk', finalContent: 'Received partial reply',
    }))).toThrow(failure)
    await expect(first.done).rejects.toThrow(/session ended/i)
    await expect(second.done).rejects.toThrow(/session ended/i)
    expect(hasActiveAppChatRound(IM_KEY)).toBe(false)
    expect(onReply).not.toHaveBeenCalled()
    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('links a persisted partial checkpoint with no preceding assistant aggregate to its own turn', () => {
    const sink = makeSink()
    const linkUsage = vi.fn()
    writeEvent.mockReturnValueOnce(true)
    sink.onTurnStart({ linkReply: linkUsage, deliveryKey: {} })
    sink.onConsumerStopped(makeResult({ finalContent: 'Received partial reply' }))
    const checkpoint = writeEvent.mock.calls.at(-1)?.[0]
    expect(checkpoint).toMatchObject({ type: 'turn_snapshot', _replyId: expect.stringMatching(/^reply-/) })
    expect(linkUsage.mock.calls).toEqual([[checkpoint?._replyId]])
    expect(convertEventsToMessages([checkpoint as StoredEvent]).find(message => message.role === 'assistant')).toMatchObject({
      id: 'session-msg-1', metadata: { usageReplyId: checkpoint?._replyId },
    })
  })

  it('does not link usage to a partial checkpoint when its append fails', () => {
    const sink = makeSink()
    const linkUsage = vi.fn()
    writeEvent.mockReturnValueOnce(false)
    sink.onTurnStart({ linkReply: linkUsage, deliveryKey: {} })
    sink.onConsumerStopped(makeResult({ finalContent: 'Unsaved partial reply' }))
    expect(writeEvent.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'turn_snapshot' })
    expect(linkUsage).not.toHaveBeenCalled()
  })

  it('rejects a failed turn even when its partial checkpoint cannot be written', async () => {
    const sink = makeSink()
    const onReply = vi.fn()
    const round = sink.beginRound({ onReply })
    sink.onTurnStart()
    const streamError = new Error('Fixture stream failed')
    const diskError = new Error('Fixture checkpoint write failed')
    writeEvent.mockImplementationOnce(() => { throw diskError })

    expect(() => sink.onTurnError(streamError, true, makeResult({ finalContent: 'Received partial reply' }))).toThrow(diskError)
    await expect(round.done).rejects.toBe(streamError)
    expect(hasActiveAppChatRound(IM_KEY)).toBe(false)
    expect(onReply).not.toHaveBeenCalled()
    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('does not push an autonomous turn for a native session', () => {
    const nativeKey = 'app-chat:app-1'
    disposeAppChatSink(nativeKey)
    const sink = makeSink(nativeKey)

    sink.onTurnStart()
    feedText(sink, 'autonomous output')
    sink.onTurnComplete(makeResult())

    expect(pushToChat).not.toHaveBeenCalled()
  })
})

/**
 * A turn that stopped before its answer was done — the step limit, or cut off
 * other than by the person's own stop. Whoever waits on the round must learn
 * how it ended, and must hear back even when nothing was written: a silent
 * resolve left an IM chat's "working on it" message open with no answer.
 */
describe('app-chat sink: a turn that stopped short', () => {
  beforeEach(() => {
    disposeAppChatSink(IM_KEY)
    pushToChat.mockClear()
  })

  it('hands over what was written with the step limit as its ending', async () => {
    const sink = makeSink()
    const onReply = vi.fn()
    const round = sink.beginRound({ onReply })

    sink.onTurnStart()
    feedText(sink, 'first half of the work')
    sink.onTurnComplete(makeResult({ reachedMaxTurns: true, maxTurnsLimit: 3 }))

    await expect(round.done).resolves.toBeUndefined()
    expect(onReply).toHaveBeenCalledWith('first half of the work', { kind: 'max_turns', limit: 3 })
  })

  it('still answers the round when the step limit came before any text', async () => {
    const sink = makeSink()
    const onReply = vi.fn()
    const round = sink.beginRound({ onReply })

    sink.onTurnStart()
    sink.onTurnComplete(makeResult({ reachedMaxTurns: true, maxTurnsLimit: 3, hasMeaningfulContent: false }))

    await expect(round.done).resolves.toBeUndefined()
    expect(onReply).toHaveBeenCalledWith('', { kind: 'max_turns', limit: 3 })
  })

  it('marks a turn cut off after writing something as interrupted', async () => {
    const sink = makeSink()
    const onReply = vi.fn()
    sink.beginRound({ onReply })

    sink.onTurnStart()
    feedText(sink, 'partial')
    sink.onTurnComplete(makeResult({ isInterrupted: true }))

    expect(onReply).toHaveBeenCalledWith('partial', { kind: 'interrupted' })
  })

  it('fails a turn cut off before writing anything in a way its caller can tell apart', async () => {
    const sink = makeSink()
    const round = sink.beginRound({})

    sink.onTurnStart()
    sink.onTurnComplete(makeResult({ isInterrupted: true, hasMeaningfulContent: false }))

    await expect(round.done).rejects.toBeInstanceOf(AppChatTurnInterrupted)
  })

  it('hands over what was written before a request failed, once, with the failure as its ending', async () => {
    const sink = makeSink()
    const onReply = vi.fn()
    const onResult = vi.fn()
    const round = sink.beginRound({ onReply, onResult })
    const reason = 'Anthropic API error (403): OAuth authentication is currently not allowed for this organization.'

    sink.onTurnStart()
    feedText(sink, 'first half of the work')
    sink.onRawMessage({ type: 'assistant', error: 'authentication_failed', message: { model: '<synthetic>', content: [{ type: 'text', text: reason }] } })
    sink.onTurnComplete(makeResult({ hasErrorThought: true, errorThought: { type: 'error', content: reason } }))

    await expect(round.done).resolves.toBeUndefined()
    expect(onReply.mock.calls).toEqual([['first half of the work', { kind: 'failed', error: reason }]])
    expect(onResult.mock.calls).toEqual([['first half of the work', { kind: 'failed', error: reason }]])
  })

  it('pushes a turn of its own that failed after writing something with the failure after the text', () => {
    const sink = makeSink()

    sink.onTurnStart()
    feedText(sink, 'background half')
    sink.onTurnComplete(makeResult({ hasErrorThought: true, errorThought: { type: 'error', content: 'API Error: 529 overloaded' } }))

    expect(pushToChat).toHaveBeenCalledWith('room-1', 'background half\n\n⚠️ Error: API Error: 529 overloaded', 'group')
  })

  it('includes a racing provider failure with the partial reply after an internal cut', async () => {
    const sink = makeSink()
    const onReply = vi.fn()
    const round = sink.beginRound({ onReply })
    sink.onTurnStart()
    feedText(sink, 'Partial answer.')
    sink.onRawMessage({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API Error: 529 overloaded' })
    sink.onTurnComplete(makeResult({ finalContent: 'Partial answer.', wasAborted: true, stopReason: 'internal', hasErrorThought: true,
      errorThought: { type: 'error', content: 'API Error: 529 overloaded' } }))
    await expect(round.done).resolves.toBeUndefined()
    expect(onReply).toHaveBeenCalledWith('Partial answer.', { kind: 'failed', error: 'API Error: 529 overloaded' })
    const history = convertEventsToMessages(writeEvent.mock.calls.map(([event], index) => ({ ...event, _ts: new Date(index).toISOString() }) as StoredEvent))
    expect(history).toEqual([expect.objectContaining({ role: 'assistant', content: 'Partial answer.', error: 'API Error: 529 overloaded' })])
  })

  it('says a failure Codex told only as reply text once, after what was written before it', () => {
    const reason = 'stream disconnected before completion'
    for (const before of [[], ['background half']]) {
      pushToChat.mockClear()
      const sink = makeSink()

      sink.onTurnStart()
      for (const text of before) feedText(sink, text)
      // Codex's terminal error: the reason as plain text, then an error result with the same reason.
      feedText(sink, reason)
      sink.onTurnComplete(makeResult({ hasErrorThought: true, errorThought: { type: 'error', content: reason } }))

      expect(pushToChat.mock.calls).toEqual([['room-1', [...before, `⚠️ Error: ${reason}`].join('\n\n'), 'group']])
    }
  })

  it('adds no ending to a finished answer, nor to one the person stopped', () => {
    const sink = makeSink()
    const onReply = vi.fn()
    sink.beginRound({ onReply })
    sink.onTurnStart()
    feedText(sink, 'complete answer')
    sink.onTurnComplete(makeResult())

    sink.beginRound({ onReply })
    sink.onTurnStart()
    feedText(sink, 'stopped halfway')
    sink.onTurnComplete(makeResult({ wasAborted: true, isInterrupted: true }))

    expect(onReply.mock.calls).toEqual([['complete answer'], ['stopped halfway']])
  })

  it('notes the step limit on a turn the digital human started itself', () => {
    const sink = makeSink()
    sink.onTurnStart()
    feedText(sink, 'background follow-up')
    sink.onTurnComplete(makeResult({ reachedMaxTurns: true, maxTurnsLimit: 3 }))

    expect(pushToChat).toHaveBeenCalledTimes(1)
    const pushed = (pushToChat.mock.calls[0] as unknown[])[1] as string
    expect(pushed).toBe('background follow-up\n\n（已达到单次最多 3 步的上限，回复“继续”可接着做）')
  })
  it('answers a message that joined the turn with the same single reply, never a second push', async () => {
    const sink = makeSink()
    const askerReply = vi.fn()
    const joinedReply = vi.fn()
    const round = sink.beginRound({ onReply: askerReply })
    sink.onTurnStart()
    const joined = sink.observeLiveTurn({ onReply: joinedReply })
    feedText(sink, 'one answer')
    sink.onTurnComplete(makeResult())
    await round.done
    await joined.done
    expect(askerReply).toHaveBeenCalledTimes(1)
    expect(joinedReply).not.toHaveBeenCalled()
    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('lets an authorized observer deliver when the primary caller explicitly declines', async () => {
    const sink = makeSink()
    const primary = vi.fn(() => false)
    const stale = vi.fn(() => false)
    const current = vi.fn()
    const round = sink.beginRound({ onReply: primary })
    sink.onTurnStart()
    const a = sink.observeLiveTurn({ onReply: stale })
    const b = sink.observeLiveTurn({ onReply: current })
    feedText(sink, 'reviewed answer')
    sink.onTurnComplete(makeResult())
    await Promise.all([round.done, a.done, b.done])
    expect(primary).toHaveBeenCalledOnce()
    expect(stale).toHaveBeenCalledOnce()
    expect(current).toHaveBeenCalledOnce()
    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('does not bypass declining observers with autonomous delivery', async () => {
    const sink = makeSink()
    sink.onTurnStart()
    const a = sink.observeLiveTurn({ onReply: () => false })
    const b = sink.observeLiveTurn({ onReply: () => false })
    feedText(sink, 'no authorized recipient')
    sink.onTurnComplete(makeResult())
    await Promise.all([a.done, b.done])
    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('tells every joined message the answer even when its delivery is withheld', async () => {
    const sink = makeSink()
    const askerResult = vi.fn()
    const joinedReply = vi.fn()
    const joinedResult = vi.fn()
    const round = sink.beginRound({ onReply: vi.fn(), onResult: askerResult })
    sink.onTurnStart()
    const joined = sink.observeLiveTurn({ onReply: joinedReply, onResult: joinedResult })
    feedText(sink, 'one answer')
    sink.onTurnComplete(makeResult())
    await round.done
    await joined.done
    expect(joinedReply).not.toHaveBeenCalled()
    expect(joinedResult).toHaveBeenCalledWith('one answer')
    expect(askerResult).toHaveBeenCalledWith('one answer')
    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('settles an addition a stop took back unread without the reply of the turn it never reached', async () => {
    const sink = makeSink()
    const askerReply = vi.fn()
    const joinedReply = vi.fn()
    const joinedResult = vi.fn()
    const round = sink.beginRound({ onReply: askerReply })
    sink.onTurnStart()
    const joined = sink.observeLiveTurn({ onReply: joinedReply, onResult: joinedResult, onProgress: vi.fn() })
    joined.cancel()
    await expect(joined.done).resolves.toBeUndefined()
    feedText(sink, 'partial answer to the first message')
    sink.onTurnComplete(makeResult({ wasAborted: true }))
    await round.done
    expect(askerReply.mock.calls[0]?.[0]).toBe('partial answer to the first message')
    expect(joinedReply).not.toHaveBeenCalled()
    expect(joinedResult).not.toHaveBeenCalled()
    expect(sink.hasActiveRound()).toBe(false)
  })

  it('lets one joined message deliver the reply of a turn nobody asked for', async () => {
    const sink = makeSink()
    const first = vi.fn()
    const second = vi.fn()
    sink.onTurnStart()
    const a = sink.observeLiveTurn({ onReply: first })
    const b = sink.observeLiveTurn({ onReply: second })
    feedText(sink, 'one answer')
    sink.onTurnComplete(makeResult())
    await Promise.all([a.done, b.done])
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
    expect(pushToChat).not.toHaveBeenCalled()
  })
})

/**
 * The settlement guarantees above all depend on the session *reporting*
 * something. A session that simply never produces a turn — a resume against a
 * transcript a crashed process left broken, an engine that failed to launch —
 * reports nothing at all, and the caller was left awaiting a reply that could
 * no longer arrive. To the user that is a message sent into silence: no answer,
 * no error, nothing to act on.
 */
describe('app-chat sink undelivered messages', () => {
  beforeEach(() => {
    disposeAppChatSink(IM_KEY)
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('gives up waiting on a message no turn ever claims', async () => {
    const sink = makeSink()
    const round = sink.beginRound({})

    await vi.advanceTimersByTimeAsync(90_000)

    await expect(round.done).rejects.toThrow(/stopped waiting/i)
  })

  it('bounds a continuation observer added after the preceding turn already completed', async () => {
    const sink = makeSink()
    const round = sink.beginRound({})
    sink.onTurnStart()
    sink.onTurnComplete(makeResult())
    await round.done
    const continuation = sink.observeLiveTurn({})
    expect(sink.hasActiveRound()).toBe(true)
    await vi.advanceTimersByTimeAsync(90_000)
    await expect(continuation.done).rejects.toThrow(/stopped waiting/i)
    expect(sink.hasActiveRound()).toBe(false)
  })

  it('announces every moment the conversation can stop awaiting an answer', async () => {
    // Waiters (a person's addition, IM messages buffered behind the turn) are
    // woken by these and nothing else: a moment left out is a wait that never ends.
    const changes: string[] = []
    const unsubscribe = onAppChatRoundChange((conversationId) => changes.push(conversationId))
    const sink = makeSink()
    const count = () => changes.length

    sink.beginRound({}).cancel()
    expect(count()).toBe(1)

    const answered = sink.beginRound({})
    sink.onTurnStart()
    expect(count()).toBe(2)
    sink.onTurnComplete(makeResult())
    expect(count()).toBe(3)
    await answered.done

    const failed = sink.beginRound({})
    sink.onTurnStart()
    sink.onTurnError(new Error('model overloaded'))
    expect(count()).toBe(5)
    await expect(failed.done).rejects.toThrow('model overloaded')

    const unclaimed = sink.beginRound({})
    await vi.advanceTimersByTimeAsync(90_000)
    expect(count()).toBe(6)
    await expect(unclaimed.done).rejects.toThrow(/stopped waiting/i)

    const dropped = sink.beginRound({})
    sink.onConsumerStopped()
    expect(count()).toBe(7)
    await expect(dropped.done).rejects.toThrow(/session ended/i)

    unsubscribe()
    expect(new Set(changes)).toEqual(new Set([IM_KEY]))
  })

  it('leaves a message alone while a turn is running', async () => {
    const sink = makeSink()
    const round = sink.beginRound({})
    sink.onTurnStart()

    // A turn legitimately working for far longer than the deadline is not late.
    await vi.advanceTimersByTimeAsync(300_000)
    feedText(sink, 'took a while')
    sink.onTurnComplete(makeResult())

    await expect(round.done).resolves.toBeUndefined()
  })

  // Only idle time counts: a queued message is waiting on the turn ahead of it,
  // not on a dead session, and must not be failed for the queue's own depth.
  it('does not fail a queued message waiting behind a long turn', async () => {
    const sink = makeSink()
    const first = sink.beginRound({})
    const second = sink.beginRound({})

    sink.onTurnStart()
    await vi.advanceTimersByTimeAsync(300_000)
    sink.onTurnComplete(makeResult({ finalContent: 'first answer' }))

    sink.onTurnStart()
    sink.onTurnComplete(makeResult({ finalContent: 'second answer' }))

    await expect(first.done).resolves.toBeUndefined()
    await expect(second.done).resolves.toBeUndefined()
  })

  // A turn the digital human started on its own claims no round, so the sink
  // has no round to point at while it runs — but the engine is plainly alive,
  // and a message sent during it is queued behind real work, not lost.
  it('does not fail a message sent during a turn the digital human started itself', async () => {
    const sink = makeSink()
    sink.onTurnStart()                    // autonomous: nothing queued yet

    const round = sink.beginRound({})
    await vi.advanceTimersByTimeAsync(300_000)

    feedText(sink, 'background work finished')
    sink.onTurnComplete(makeResult())

    sink.onTurnStart()                    // the turn this message caused
    feedText(sink, 'your answer')
    sink.onTurnComplete(makeResult())

    await expect(round.done).resolves.toBeUndefined()
  })

  it('starts the clock again for the next message once a turn ends', async () => {
    const sink = makeSink()
    const first = sink.beginRound({})
    sink.onTurnStart()
    sink.onTurnComplete(makeResult({ finalContent: 'answered' }))
    await expect(first.done).resolves.toBeUndefined()

    const second = sink.beginRound({})
    await vi.advanceTimersByTimeAsync(90_000)

    await expect(second.done).rejects.toThrow(/stopped waiting/i)
  })

  // Giving up the wait must not give up the message's place in line. The turn
  // it was dispatched for may still be coming, and ownership here is decided by
  // order — so dropping it out of the queue would hand its answer to whatever
  // was sent next, which is the very defect this module exists to prevent.
  it('does not hand a late reply to the next message', async () => {
    const sink = makeSink()
    const first = sink.beginRound({})
    await vi.advanceTimersByTimeAsync(90_000)
    await expect(first.done).rejects.toThrow(/stopped waiting/i)

    const secondReply = vi.fn()
    const second = sink.beginRound({ onReply: secondReply })

    // The abandoned message's turn finally arrives.
    sink.onTurnStart()
    feedText(sink, 'answer to the first message')
    sink.onTurnComplete(makeResult())
    expect(secondReply).not.toHaveBeenCalled()

    sink.onTurnStart()
    feedText(sink, 'answer to the second message')
    sink.onTurnComplete(makeResult())

    await expect(second.done).resolves.toBeUndefined()
    expect(secondReply).toHaveBeenCalledWith('answer to the second message')
  })

  // The kept slot must not read as live work: every later message would be
  // buffered as a supplement to a turn nobody is waiting for.
  it('does not leave the conversation looking busy after giving up', async () => {
    const sink = makeSink()
    const round = sink.beginRound({})
    expect(hasActiveAppChatRound(IM_KEY)).toBe(true)

    await vi.advanceTimersByTimeAsync(90_000)
    await expect(round.done).rejects.toThrow(/stopped waiting/i)

    expect(hasActiveAppChatRound(IM_KEY)).toBe(false)
  })

  it('does not fail a message the caller already withdrew', async () => {
    const sink = makeSink()
    const round = sink.beginRound({})
    round.cancel()

    await vi.advanceTimersByTimeAsync(90_000)

    await expect(round.done).resolves.toBeUndefined()
  })
})

// ============================================
// Ending a turn that asked the user a question
// ============================================

describe('app-chat sink escalation cut', () => {
  beforeEach(() => {
    disposeAppChatSink(IM_KEY)
    stopGeneration.mockClear()
  })

  /** One tool call and its result, as the SDK delivers them. */
  function feedToolCall(sink: ReturnType<typeof makeSink>, id: string) {
    sink.onRawMessage({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'mcp__halo-report__report_to_user' }] } })
  }
  function feedToolResult(sink: ReturnType<typeof makeSink>, id: string) {
    sink.onRawMessage({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } })
  }

  it('ends the turn once the question it asked has its tool result', () => {
    const sink = makeSink()
    sink.onTurnStart()
    feedToolCall(sink, 'call-1')
    sink.noteAskedUser()

    expect(stopGeneration).not.toHaveBeenCalled()

    feedToolResult(sink, 'call-1')

    expect(stopGeneration).toHaveBeenCalledWith(IM_KEY, { reason: 'internal' })
  })

  it('leaves a turn that asked nothing alone', () => {
    const sink = makeSink()
    sink.onTurnStart()
    feedToolCall(sink, 'call-1')
    feedToolResult(sink, 'call-1')
    feedText(sink, 'carrying on')

    expect(stopGeneration).not.toHaveBeenCalled()
  })

  it('ends the turn once, however many messages follow', () => {
    const sink = makeSink()
    sink.onTurnStart()
    feedToolCall(sink, 'call-1')
    sink.noteAskedUser()
    feedToolResult(sink, 'call-1')
    feedText(sink, 'still talking')
    feedToolCall(sink, 'call-2')
    feedToolResult(sink, 'call-2')

    expect(stopGeneration).toHaveBeenCalledTimes(1)
  })

  it('does not carry the question over into the next turn', () => {
    const sink = makeSink()
    sink.onTurnStart()
    feedToolCall(sink, 'call-1')
    sink.noteAskedUser()
    feedToolResult(sink, 'call-1')
    sink.onTurnComplete(makeResult({ wasAborted: true }))
    stopGeneration.mockClear()

    sink.onTurnStart()
    feedToolCall(sink, 'call-2')
    feedToolResult(sink, 'call-2')

    expect(stopGeneration).not.toHaveBeenCalled()
  })

  /** An error the engine reports while the cut lands, with no text of its own. */
  const engineStopReport = {
    wasAborted: true, stopReason: 'internal', isInterrupted: true,
    hasErrorThought: true, errorThought: { type: 'error', content: '' },
  }

  function askAndCut(sink: ReturnType<typeof makeSink>) {
    feedToolCall(sink, 'call-1')
    sink.noteAskedUser()
    feedToolResult(sink, 'call-1')
  }

  it('settles every message of a turn it ended after the question, though the engine calls the stop an error', async () => {
    const sink = makeSink()
    const askerReply = vi.fn()
    const joinedReply = vi.fn()
    const round = sink.beginRound({ onReply: askerReply })
    sink.onTurnStart()
    const joined = sink.observeLiveTurn({ onReply: joinedReply })
    askAndCut(sink)
    expect(sink.turnTermination('internal')).toBe('question_delivered')
    expect(sink.turnTermination('user')).toBeUndefined()
    sink.onTurnComplete(makeResult({ hasMeaningfulContent: false, ...engineStopReport }))

    await expect(round.done).resolves.toBeUndefined()
    await expect(joined.done).resolves.toBeUndefined()
    expect(askerReply).not.toHaveBeenCalled()
    expect(joinedReply).not.toHaveBeenCalled()
  })

  it('hands over what was written before the question without a failure ending', async () => {
    const sink = makeSink()
    const onReply = vi.fn()
    const onResult = vi.fn()
    const round = sink.beginRound({ onReply, onResult })
    sink.onTurnStart()
    feedText(sink, 'The deploy is live; I asked the owner whether to roll back.')
    askAndCut(sink)
    sink.onTurnComplete(makeResult({ finalContent: 'The deploy is live; I asked the owner whether to roll back.', ...engineStopReport }))

    await expect(round.done).resolves.toBeUndefined()
    expect(onReply.mock.calls).toEqual([['The deploy is live; I asked the owner whether to roll back.']])
    expect(onResult.mock.calls).toEqual([['The deploy is live; I asked the owner whether to roll back.']])
  })

  it('leaves a turn the person had already stopped to the usual reading', async () => {
    const sink = makeSink()
    const round = sink.beginRound({})
    const reason = 'API Error: 529 overloaded'
    sink.onTurnStart()
    askAndCut(sink)
    expect(stopGeneration).toHaveBeenCalledWith(IM_KEY, { reason: 'internal' })
    // A turn keeps the reason of the first stop that reached it.
    sink.onTurnComplete(makeResult({ hasMeaningfulContent: false, ...engineStopReport, stopReason: 'user',
      errorThought: { type: 'error', content: reason } }))

    await expect(round.done).rejects.toThrow(reason)
  })

  it('still fails a turn whose request failed before the question went out', async () => {
    const sink = makeSink()
    const round = sink.beginRound({})
    const reason = 'API Error: 429 request quota exceeded'
    sink.onTurnStart()
    feedToolCall(sink, 'call-1')
    sink.noteAskedUser()
    sink.onTurnComplete(makeResult({ hasMeaningfulContent: false, hasErrorThought: true, errorThought: { type: 'error', content: reason } }))

    await expect(round.done).rejects.toThrow(reason)
    expect(stopGeneration).not.toHaveBeenCalled()
  })
})

describe('idle sink release', () => {
  it('releases only idle sinks without a round and without a resident session', () => {
    const idle = makeSink('app-chat:app-1:wecom-bot:group:idle')
    const resident = makeSink('app-chat:app-1:wecom-bot:group:resident')
    const later = Date.now() + SINK_IDLE_RELEASE_MS + 1

    expect(sweepIdleAppChatSinks((id) => id.endsWith(':resident'), Date.now())).toBe(0)
    expect(sweepIdleAppChatSinks((id) => id.endsWith(':resident'), later)).toBeGreaterThanOrEqual(1)

    // The resident one is kept; the idle one is rebuilt fresh on next use.
    expect(makeSink('app-chat:app-1:wecom-bot:group:resident')).toBe(resident)
    expect(makeSink('app-chat:app-1:wecom-bot:group:idle')).not.toBe(idle)
    disposeAppChatSink('app-chat:app-1:wecom-bot:group:idle')
    disposeAppChatSink('app-chat:app-1:wecom-bot:group:resident')
  })
})


describe('app-chat sink live-input envelope', () => {
  beforeEach(() => disposeAppChatSink(IM_KEY))

  it('uses captured preparation and refuses it after configuration changes', () => {
    const sink = makeSink()
    let current = true
    const prepare = vi.fn((text: string) => ({ text: `prepared ${text}` }))
    sink.setTurnIdentity('owner', () => current, prepare)
    expect(sink.prepareLiveInput('new message')).toEqual({ text: 'prepared new message' })
    current = false
    expect(sink.getTurnIdentity()).toBeUndefined()
    expect(sink.prepareLiveInput('later message')).toBe(false)
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it('clears captured preparation when the session ends or its sink is disposed', () => {
    const sink = makeSink()
    const prepare = vi.fn((text: string) => ({ text }))
    sink.setTurnIdentity('owner', () => true, prepare)
    sink.onConsumerStopped()
    expect(sink.prepareLiveInput('ended')).toBe(false)
    sink.setTurnIdentity('owner', () => true, prepare)
    sink.dispose()
    expect(sink.prepareLiveInput('disposed')).toBe(false)
    expect(prepare).not.toHaveBeenCalled()
  })
})
