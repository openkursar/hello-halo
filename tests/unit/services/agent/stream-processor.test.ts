/**
 * Unit tests for stream-processor processStream() — thinking-only turns.
 *
 * Pins the #299 defect shape: some providers return an assistant envelope that
 * carries ONLY a thinking block (parseSDKMessage returns null for it — no text
 * block is ever seen), and the reply body lands solely in the terminal result
 * message's `result` field. The result branch must still emit a final
 * `agent:message` bubble and surface result.finalContent, so the user sees the
 * reply instead of an empty turn.
 *
 * processStream is imported REAL. Only side-effectful leaves are mocked:
 * renderer events (emitAgentEvent), telemetry (analytics.service), and the
 * MCP broadcast/probe pair. `is.dev` is pinned false to silence dev logs.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

const { emitAgentEvent } = vi.hoisted(() => ({ emitAgentEvent: vi.fn() }))
const { track } = vi.hoisted(() => ({ track: vi.fn().mockResolvedValue(undefined) }))
const { broadcastMcpStatus, probeUnhealthyServers } = vi.hoisted(() => ({
  broadcastMcpStatus: vi.fn(),
  probeUnhealthyServers: vi.fn(),
}))

vi.mock('../../../../src/main/services/agent/events', () => ({ emitAgentEvent }))
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track },
}))
vi.mock('../../../../src/main/services/agent/mcp-manager', () => ({
  broadcastMcpStatus,
}))
vi.mock('../../../../src/main/services/agent/mcp-probe', () => ({
  probeUnhealthyServers,
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
// stream-processor reads this to gate its verbose console.debug calls. The real
// module resolves the app config path at import time, which needs Electron.
vi.mock('../../../../src/main/foundation/logging', () => ({ isDeveloperMode: () => false }))

import { processStream, type StreamResult } from '../../../../src/main/services/agent/stream-processor'
import { computeContextUsed } from '../../../../src/main/services/agent/context-usage'
import type { SessionState, Thought, TokenUsage } from '../../../../src/main/services/agent/types'
import { convertEventsToMessages, type StoredEvent } from '../../../../src/main/apps/runtime/session-transcript'
import { turnEndingOf } from '../../../../src/main/apps/runtime/turn-ending'

// ============================================
// Helpers
// ============================================

function makeSessionState(): SessionState {
  return {
    sessionId: 'sess-test',
    thoughts: [],
  } as unknown as SessionState
}

/** Build a fake V2 session whose stream() yields the given SDK messages. */
function fakeSession(messages: unknown[]) {
  return {
    send: vi.fn(),
    stream: () =>
      (async function* () {
        for (const m of messages) yield m
      })(),
  }
}

function baseParams(overrides: Partial<Parameters<typeof processStream>[0]> = {}) {
  return {
    v2Session: fakeSession([]),
    sessionState: makeSessionState(),
    spaceId: 'space-1',
    conversationId: 'conv-1',
    messageContent: 'Hi',
    displayModel: 'test-model',
    abortController: new AbortController(),
    t0: Date.now(),
    callbacks: {},
    ...overrides,
  }
}

/** The system:init envelope every turn starts with. */
function systemInit(): Record<string, unknown> {
  return {
    type: 'system',
    subtype: 'init',
    session_id: 'sess-1',
    tools: [],
    mcp_servers: [],
  }
}

/**
 * Assistant envelope carrying ONLY a thinking block. parseSDKMessage skips
 * thinking blocks (:145-147), so this yields no text thought — the exact
 * precondition of the #299 defect.
 */
function assistantThinkingOnly(thinking: string): Record<string, unknown> {
  return {
    type: 'assistant',
    message: {
      id: 'msg_1',
      role: 'assistant',
      content: [{ type: 'thinking', thinking }],
    },
  }
}

/** Terminal result carrying the whole reply body in `result`. */
function resultCarrying(result: string): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result,
    duration_ms: 100,
    session_id: 'sess-1',
    message: { role: 'result', result },
  }
}

/** Terminal result whose `usage` is the turn's CUMULATIVE figure (DESIGN.md §2). */
function resultWithTurnUsage(result: string, usage: Record<string, number>): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result,
    duration_ms: 100,
    session_id: 'sess-1',
    total_cost_usd: 0.42,
    usage,
  }
}

/**
 * The aggregate assistant envelope as the SDK builds it from `message_start`.
 * Router-backed providers leave that placeholder at zero, so `usage` defaults
 * to the zero shape — pass one to model an upstream that reports there instead.
 */
function assistantText(id: string, text: string, usage?: Record<string, number>): Record<string, unknown> {
  return {
    type: 'assistant',
    message: {
      id,
      role: 'assistant',
      content: [{ type: 'text', text }],
      usage: usage ?? { input_tokens: 0, output_tokens: 0 },
    },
  }
}

function messageStart(id: string): Record<string, unknown> {
  return {
    type: 'stream_event',
    event: {
      type: 'message_start',
      message: { id, role: 'assistant', content: [], usage: { input_tokens: 0, output_tokens: 0 } },
    },
  }
}

function messageDelta(usage: Record<string, number>): Record<string, unknown> {
  return {
    type: 'stream_event',
    event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage },
  }
}

// ============================================
// Tests
// ============================================

describe('processStream interruption and retirement', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it.each(['onTurnInit', 'onRawMessage'] as const)('discards the current frame when %s retires the consumer synchronously', async hook => {
    const session = new AbortController()
    const onTurnInit = vi.fn()
    const onRawMessage = vi.fn()
    const onComplete = vi.fn()
    const callbacks = { onTurnInit, onRawMessage, onComplete }
    callbacks[hook].mockImplementation(() => session.abort())
    await expect(processStream(baseParams({
      messageContent: undefined,
      sessionSignal: session.signal,
      callbacks,
      v2Session: fakeSession([systemInit()]),
    }))).rejects.toMatchObject({ name: 'AbortError' })
    expect(onTurnInit).toHaveBeenCalledTimes(1)
    expect(onRawMessage).toHaveBeenCalledTimes(hook === 'onRawMessage' ? 1 : 0)
    expect(onComplete).not.toHaveBeenCalled()
    expect(emitAgentEvent).not.toHaveBeenCalled()
  })

  it('does not publish stream-end events after onComplete retires its session', async () => {
    const session = new AbortController()
    const onComplete = vi.fn(() => session.abort())
    await expect(processStream(baseParams({
      sessionSignal: session.signal,
      callbacks: { onComplete },
      v2Session: fakeSession([systemInit(), resultCarrying('Fixture reply')]),
    }))).rejects.toMatchObject({ name: 'AbortError' })
    expect(onComplete).toHaveBeenCalledTimes(1)
    expect(emitAgentEvent.mock.calls.filter(([channel]) => channel === 'agent:complete' || channel === 'agent:error')).toEqual([])
  })

  it('still drains a normal interrupted turn while its session remains active', async () => {
    const abortController = new AbortController()
    const session = new AbortController()
    const onRawMessage = vi.fn()
    const onComplete = vi.fn()
    let readPastResult = false
    const result = await processStream(baseParams({
      messageContent: undefined,
      abortController,
      sessionSignal: session.signal,
      callbacks: { onRawMessage, onComplete },
      v2Session: {
        async *stream() {
          yield systemInit()
          yield assistantText('partial', 'Partial reply.')
          abortController.abort()
          yield assistantText('ignored', 'Drained output')
          yield resultCarrying('Drained output')
          readPastResult = true
        },
      },
    }))
    expect(result).toMatchObject({ finalContent: 'Partial reply.', wasAborted: true, drainTimedOut: false })
    expect(onRawMessage).toHaveBeenCalledTimes(2)
    expect(onComplete).toHaveBeenCalledWith(result)
    expect(readPastResult).toBe(false)
    expect(JSON.stringify(emitAgentEvent.mock.calls)).not.toContain('Drained output')
  })

  const abortResult = () => ({ type: 'result', subtype: 'error_during_execution', is_error: true,
    result: 'Operation was aborted', errors: ['Operation was aborted'], session_id: 'sess-1' })
  const errorEvents = () => emitAgentEvent.mock.calls.filter(([channel]) => channel === 'agent:error').map(([, , , data]) => data)

  it.each(['', 'The saved question is waiting for an answer.'])('does not report an internal turn cut as an error with content %j', async content => {
    const abortController = new AbortController()
    const result = await processStream(baseParams({
      abortController,
      messageContent: undefined,
      v2Session: { async *stream() {
        yield systemInit()
        if (content) yield assistantText('m1', content)
        abortController.abort('internal')
        yield abortResult()
      } },
    }))
    expect(result).toMatchObject({ finalContent: content, stopReason: 'internal', wasAborted: true, hasErrorThought: false, drainTimedOut: false })
    expect(errorEvents()).toEqual([])
    expect(track.mock.calls.filter(([event, data]) => event === 'llm.invocation' && data.status === 'error')).toEqual([])
  })

  it.each(['user', 'controller'] as const)('still reports a %s stop without calling it a provider failure', async reason => {
    const abortController = new AbortController()
    const result = await processStream(baseParams({ abortController, messageContent: undefined, v2Session: { async *stream() {
      yield systemInit()
      yield assistantText('m1', 'Partial answer.')
      abortController.abort(reason)
      yield abortResult()
    } } }))
    expect(result).toMatchObject({ stopReason: reason, wasAborted: true, hasErrorThought: false })
    expect(errorEvents()).toEqual([expect.objectContaining({ errorType: 'interrupted', error: reason === 'user'
      ? 'Stopped by user.' : 'Stopped by the collaborator that assigned this work.' })])
  })

  it('retains a question receipt and later committed tool results while draining', async () => {
    const abortController = new AbortController()
    const recorded: StoredEvent[] = []
    const receipt = { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'question', content: 'Escalation sent to user (entry: decision-1).' },
    ] } }
    const result = await processStream(baseParams({ abortController,
      callbacks: { onRawMessage: message => {
        recorded.push(message as StoredEvent)
        if (message === receipt) abortController.abort('internal')
      } },
      v2Session: fakeSession([
        systemInit(),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'question', name: 'report_to_user' } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'write', name: 'Write' } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
        { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [
          { type: 'tool_use', id: 'question', name: 'report_to_user', input: { type: 'escalation', message: 'Approve the release?' } },
          { type: 'tool_use', id: 'write', name: 'Write', input: { file_path: '/tmp/release.txt', content: 'prepared' } },
        ] } },
        receipt,
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'write', content: 'File written.' }] } },
        assistantText('ignored', 'Late answer must not become a delivered reply.'),
        abortResult(),
      ]),
    }))
    const messages = convertEventsToMessages(recorded)
    const tools = messages.flatMap(message => message.thoughts ?? []).filter(thought => thought.type === 'tool_use')
    expect(tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: 'report_to_user', toolResult: expect.objectContaining({ output: 'Escalation sent to user (entry: decision-1).' }) }),
      expect.objectContaining({ toolName: 'Write', toolResult: expect.objectContaining({ output: 'File written.' }) }),
    ]))
    expect(JSON.stringify(messages)).not.toContain('Late answer')
    expect(JSON.stringify(messages)).not.toContain('Operation was aborted')
    expect(result).toMatchObject({ stopReason: 'internal', wasAborted: true, hasErrorThought: false })
    expect(result.thoughts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: 'Write', toolResult: expect.objectContaining({ output: 'File written.' }) }),
    ]))
    expect(errorEvents()).toEqual([])
  })

  it.each(['internal', 'user', 'controller'] as const)('preserves a real provider failure that arrives after a %s stop', async reason => {
    const abortController = new AbortController()
    const recorded: StoredEvent[] = []
    const failure = 'API Error: 429 request quota exceeded'
    const result = await processStream(baseParams({ abortController, messageContent: undefined,
      callbacks: { onRawMessage: message => recorded.push(message as StoredEvent) },
      v2Session: { async *stream() {
        yield systemInit()
        yield assistantText('m1', 'Partial answer.')
        abortController.abort(reason)
        yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: failure, errors: [failure] }
      } },
    }))
    expect(result).toMatchObject({ stopReason: reason, wasAborted: true, hasErrorThought: true, errorThought: { content: failure } })
    expect(errorEvents()).toEqual([expect.objectContaining({ error: failure })])
    expect(recorded).toContainEqual(expect.objectContaining({ type: 'result', is_error: true, result: failure }))
    expect(convertEventsToMessages(recorded).some(message => message.error === failure)).toBe(true)
  })

  /** Claude Code 2.1.310's answer to an interrupt: flagged an error, the abort named only in `terminal_reason`. */
  const claudeCodeStopAck = (terminalReason = 'aborted_streaming') => ({ type: 'result', subtype: 'error_during_execution',
    is_error: true, terminal_reason: terminalReason, errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'],
    session_id: 'sess-1' })

  it.each(['internal', 'user', 'controller'] as const)('takes Claude Code acknowledging a %s stop as that stop, never a failure', async reason => {
    const abortController = new AbortController()
    const recorded: StoredEvent[] = []
    const result = await processStream(baseParams({ abortController, messageContent: undefined,
      callbacks: { onRawMessage: message => recorded.push(message as StoredEvent) },
      v2Session: { async *stream() {
        yield systemInit()
        abortController.abort(reason)
        yield claudeCodeStopAck()
      } } }))
    expect(result).toMatchObject({ stopReason: reason, wasAborted: true, hasErrorThought: false })
    expect(result.thoughts.filter(thought => thought.type === 'error')).toEqual([])
    expect(turnEndingOf(result)).toBeUndefined()
    expect(errorEvents()).toEqual([])
    expect(emitAgentEvent.mock.calls.filter(([channel, , , data]) => channel === 'agent:thought' && data.thought.type === 'error')).toEqual([])
    expect(JSON.stringify(convertEventsToMessages(recorded))).not.toContain('ede_diagnostic')
  })

  it.each([['user', 'Stopped by user.'], ['controller', 'Stopped by the collaborator that assigned this work.']] as const)(
    'says a %s stop of a Claude Code reply stopped, as it does for any engine', async (reason, notice) => {
      const abortController = new AbortController()
      const result = await processStream(baseParams({ abortController, messageContent: undefined, v2Session: { async *stream() {
        yield systemInit()
        yield assistantText('m1', 'Partial answer.')
        abortController.abort(reason)
        yield claudeCodeStopAck('aborted_tools')
      } } }))
      expect(result).toMatchObject({ finalContent: 'Partial answer.', stopReason: reason, hasErrorThought: false })
      expect(errorEvents()).toEqual([expect.objectContaining({ errorType: 'interrupted', error: notice })])
    })

  it('still counts a failure Claude Code reports while a stop is pending', async () => {
    const abortController = new AbortController()
    const recorded: StoredEvent[] = []
    const failure = 'API Error: 529 overloaded'
    const result = await processStream(baseParams({ abortController, messageContent: undefined,
      callbacks: { onRawMessage: message => recorded.push(message as StoredEvent) },
      v2Session: { async *stream() {
        yield systemInit()
        abortController.abort('user')
        yield { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'api_error', errors: [failure] }
      } } }))
    expect(result).toMatchObject({ stopReason: 'user', hasErrorThought: true })
    expect(convertEventsToMessages(recorded).some(message => message.error === failure)).toBe(true)
  })

  it('does not overwrite a provider failure when a stop races with its result callback', async () => {
    const abortController = new AbortController()
    const failure = 'API Error: upstream unavailable'
    const result = await processStream(baseParams({ abortController,
      callbacks: { onRawMessage: message => { if ((message as { type?: string }).type === 'result') abortController.abort('user') } },
      v2Session: fakeSession([systemInit(), assistantText('m1', 'Partial answer.'),
        { type: 'result', subtype: 'error_during_execution', is_error: true, result: failure }]),
    }))
    expect(result).toMatchObject({ stopReason: 'user', wasAborted: true, hasErrorThought: true })
    expect(errorEvents()).toEqual([expect.objectContaining({ error: failure })])
  })

  it('finishes normally when an internal cut races with a successful result', async () => {
    const abortController = new AbortController()
    const result = await processStream(baseParams({ abortController,
      callbacks: { onRawMessage: message => { if ((message as { type?: string }).type === 'result') abortController.abort('internal') } },
      v2Session: fakeSession([systemInit(), assistantText('m1', 'Waiting for the owner.'), resultCarrying('Waiting for the owner.')]),
    }))
    expect(result).toMatchObject({ stopReason: 'internal', wasAborted: true, hasErrorThought: false, finalContent: 'Waiting for the owner.' })
    expect(errorEvents()).toEqual([])
  })

  it('keeps an unexpected native interruption visible without a host stop', async () => {
    await processStream(baseParams({ v2Session: fakeSession([systemInit(), assistantText('m1', 'Partial answer.'),
      { type: 'result', subtype: 'error_during_execution', is_error: false }]) }))
    expect(errorEvents()).toEqual([expect.objectContaining({ error: 'Model response interrupted unexpectedly.', errorType: 'interrupted' })])
  })
})

describe('processStream: a turn cut off by the step limit', () => {
  beforeEach(() => { vi.clearAllMocks() })

  const STEP_LIMIT_NOTICE = 'Reached the maximum turn limit. Send a message to continue.'

  /**
   * The default engine's frame (Claude Code 2.1.89 cli.js, `max_turns_reached`
   * attachment): flagged is_error, the limit only in `errors`, no `result`.
   */
  function claudeCodeStepLimit(limit: number): Record<string, unknown>[] {
    return [{
      type: 'result', subtype: 'error_max_turns', duration_ms: 1200, duration_api_ms: 900, is_error: true,
      num_turns: limit + 1, stop_reason: 'tool_use', session_id: 'sess-1', total_cost_usd: 0.01,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: {}, permission_denials: [], uuid: 'u-1',
      errors: [`Reached maximum number of turns (${limit})`],
    }]
  }

  /**
   * Halo SDK's frames (halo-sdk query-loop): a system notice naming the limit,
   * then a result flagged is_error whose `result` is the error text.
   */
  function haloSdkStepLimit(limit: number): Record<string, unknown>[] {
    const text = `Max turns exceeded: ${limit} turns completed, limit is ${limit}`
    return [
      { type: 'system', subtype: 'max_turns_reached', max_turns: limit, turn_count: limit, session_id: 'sess-1', uuid: 'u-1' },
      {
        type: 'result', subtype: 'error_max_turns', errors: [text], result: text, is_error: true, num_turns: limit,
        total_cost_usd: 0, usage: {}, modelUsage: {}, session_id: 'sess-1', stop_reason: 'max_turns',
        duration_ms: 1200, duration_api_ms: 900, permission_denials: [], uuid: 'u-2',
      },
    ]
  }

  function errorEvents(): unknown[] {
    return emitAgentEvent.mock.calls
      .filter(([channel]) => channel === 'agent:error')
      .map(([, , , data]) => data)
  }

  it.each([
    ['the default engine', claudeCodeStepLimit],
    ['Halo SDK', haloSdkStepLimit],
  ])('%s: says why it stopped after part of an answer, which stands as written', async (_engine, frames) => {
    // What was written is not the whole answer; without the notice the chat page
    // shows it as if the work were done, and an IM chat gets no word of it.
    const result = await processStream(baseParams({
      v2Session: fakeSession([systemInit(), assistantText('m1', 'First half of the work.'), ...frames(3)]),
    }))

    expect(result).toMatchObject({
      reachedMaxTurns: true, maxTurnsLimit: 3, hasErrorThought: false, isInterrupted: false,
      finalContent: 'First half of the work.',
    })
    expect(errorEvents()).toEqual([expect.objectContaining({ errorType: 'interrupted', error: STEP_LIMIT_NOTICE })])
  })

  it.each([
    ['the default engine', claudeCodeStepLimit],
    ['Halo SDK', haloSdkStepLimit],
  ])('%s: says the same when it wrote nothing, and nothing else', async (_engine, frames) => {
    // Was: an error with no text (nothing shown) on the default engine, the
    // engine's own "Max turns exceeded…" on Halo SDK.
    const result = await processStream(baseParams({ v2Session: fakeSession([systemInit(), ...frames(3)]) }))

    expect(result).toMatchObject({ reachedMaxTurns: true, maxTurnsLimit: 3, hasErrorThought: false, finalContent: '' })
    expect(errorEvents()).toEqual([expect.objectContaining({ errorType: 'interrupted', error: STEP_LIMIT_NOTICE })])
  })

  it('does not read a reply cut at the output-token ceiling as the step limit', async () => {
    // The shape every engine ends that with once its own recovery runs out.
    const result = await processStream(baseParams({
      v2Session: fakeSession([
        systemInit(),
        assistantText('m1', 'A long answer that ran out of'),
        { type: 'result', subtype: 'success', is_error: false, stop_reason: 'max_tokens', result: '', duration_ms: 100, session_id: 'sess-1' },
      ]),
    }))

    expect(result).toMatchObject({ reachedMaxTurns: false, hasErrorThought: false, isInterrupted: false })
    expect(result.maxTurnsLimit).toBeUndefined()
    expect(errorEvents()).toEqual([])
  })
})

describe('processStream thinking-only turns', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('emits the final agent:message from result content when the envelope has only thinking', async () => {
    const result = await processStream(
      baseParams({
        v2Session: fakeSession([
          systemInit(),
          assistantThinkingOnly('User wants a greeting. I will reply directly.'),
          resultCarrying('The answer.'),
        ]),
      })
    )

    const completeCall = emitAgentEvent.mock.calls.find(
      ([event, , , payload]: unknown[]) =>
        event === 'agent:message' &&
        (payload as Record<string, unknown>)?.isComplete === true
    )
    expect(completeCall).toBeTruthy()

    expect(completeCall?.[1]).toBe('space-1')
    expect(completeCall?.[2]).toBe('conv-1')
    expect(completeCall?.[3]).toMatchObject({
      type: 'message',
      content: 'The answer.',
      isComplete: true,
    })

    expect(result.finalContent).toBe('The answer.')
    expect(result.hasMeaningfulContent).toBe(true)
    expect(result.isInterrupted).toBe(false)
    expect(result.wasAborted).toBe(false)
  })

  it('keeps the thinking envelope out of the bubble text but preserves it as a thought', async () => {
    const sessionState = makeSessionState()
    const result = await processStream(
      baseParams({
        sessionState,
        v2Session: fakeSession([
          systemInit(),
          assistantThinkingOnly('Internal reasoning.'),
          resultCarrying('Visible reply.'),
        ]),
      })
    )

    expect(result.finalContent).toBe('Visible reply.')
    expect(result.finalContent).not.toContain('Internal reasoning.')

    // parseSDKMessage drops thinking-only envelopes entirely (returns null),
    // so the SDK-message path accumulates no thinking thought for this shape.
    const thinkingThoughts = sessionState.thoughts.filter(
      (t: Thought) => t.type === 'thinking'
    )
    expect(thinkingThoughts).toHaveLength(0)
  })

  it('locks finalContent at the result thought so a trailing re-fire cannot corrupt it', async () => {
    const result = await processStream(
      baseParams({
        v2Session: fakeSession([
          systemInit(),
          assistantThinkingOnly('Internal reasoning.'),
          resultCarrying('Locked answer.'),
          // Trailing SDK assistant text AFTER the result — the dual-path
          // corruption shape the lockedFinalContent invariant protects against.
          {
            type: 'assistant',
            message: {
              id: 'msg_trailing',
              role: 'assistant',
              content: [{ type: 'text', text: 'trailing junk' }],
            },
          },
        ]),
      })
    )

    expect(result.finalContent).toBe('Locked answer.')
    expect(result.finalContent).not.toContain('trailing junk')
  })
})

describe('processStream telemetry attribution', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  /**
   * The stream_event frames one tool call produces. Tool usage is counted on
   * this path only — parseSDKMessage skips tool_use blocks on plain assistant
   * envelopes.
   */
  function toolUseFrames(
    index: number,
    name: string,
    input: Record<string, unknown>
  ): Record<string, unknown>[] {
    return [
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: `tool_${index}`, name },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index } },
    ]
  }

  function trackedEvent(name: string): Record<string, unknown> | undefined {
    const call = track.mock.calls.find(([event]: unknown[]) => event === name)
    return call?.[1] as Record<string, unknown> | undefined
  }

  it('parses appId and channel out of a channel-qualified conversationId', async () => {
    await processStream(
      baseParams({
        conversationId: 'app-chat:app-123:wecom-bot:group:chat-9',
        v2Session: fakeSession([
          systemInit(),
          ...toolUseFrames(0, 'Bash', { command: 'ls' }),
          resultCarrying('done'),
        ]),
      })
    )

    // Slicing the "app-chat:" prefix instead of parsing would report the
    // whole tail as the appId, splitting one digital human into one "app"
    // per chat session.
    expect(trackedEvent('tool.usage_summary')).toMatchObject({
      source: 'app-chat',
      appId: 'app-123',
      channel: 'wecom-bot',
    })
  })

  it('reports the native digital-human session without a channel qualifier', async () => {
    await processStream(
      baseParams({
        conversationId: 'app-chat:app-123',
        v2Session: fakeSession([
          systemInit(),
          ...toolUseFrames(0, 'Bash', { command: 'ls' }),
          resultCarrying('done'),
        ]),
      })
    )

    expect(trackedEvent('tool.usage_summary')).toMatchObject({
      source: 'app-chat',
      appId: 'app-123',
      channel: 'native',
    })
  })

  it('breaks Skill invocations down by the skill named in the tool input', async () => {
    await processStream(
      baseParams({
        v2Session: fakeSession([
          systemInit(),
          ...toolUseFrames(0, 'Skill', { skill: 'code-commit' }),
          ...toolUseFrames(1, 'Skill', { skill: 'code-commit' }),
          ...toolUseFrames(2, 'Skill', { skill: 'comment-review' }),
          resultCarrying('done'),
        ]),
      })
    )

    const summary = trackedEvent('tool.usage_summary')
    expect(summary).toMatchObject({ source: 'agent' })
    expect(summary?.skillCalls).toEqual(
      expect.arrayContaining([
        { skillId: 'code-commit', count: 2 },
        { skillId: 'comment-review', count: 1 },
      ])
    )
  })
})

/**
 * Providers behind the openai-compat router report no usage of their own, so
 * the router writes a zero placeholder into `message_start` and puts the real
 * or estimated counts into the final `message_delta`. The aggregate assistant
 * envelope is built from `message_start`, so reading only that path reports a
 * turn with no token fields at all — which is what production showed for ~96%
 * of `llm.invocation` rows.
 */
describe('processStream llm.invocation token attribution', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function invocations(): Record<string, unknown>[] {
    return track.mock.calls
      .filter(([event]: unknown[]) => event === 'llm.invocation')
      .map(([, props]: unknown[]) => props as Record<string, unknown>)
  }

  it('attributes message_delta counts to the call whose message_start carried the id', async () => {
    await processStream(
      baseParams({
        v2Session: fakeSession([
          systemInit(),
          messageStart('msg_1'),
          assistantText('msg_1', 'Answer.'),
          messageDelta({ input_tokens: 9_100, output_tokens: 240 }),
          resultCarrying('Answer.'),
        ]),
      })
    )

    expect(invocations()).toEqual([
      expect.objectContaining({ status: 'ok', inputTokens: 9_100, outputTokens: 240 }),
    ])
  })

  it('keeps per-call attribution across a multi-call turn', async () => {
    await processStream(
      baseParams({
        v2Session: fakeSession([
          systemInit(),
          messageStart('msg_1'),
          assistantText('msg_1', 'First.'),
          messageDelta({ input_tokens: 1_000, output_tokens: 10 }),
          messageStart('msg_2'),
          assistantText('msg_2', 'Second.'),
          messageDelta({ input_tokens: 2_000, output_tokens: 20 }),
          resultCarrying('Second.'),
        ]),
      })
    )

    // Emission order is call order: msg_1 flushes at msg_2's assistant
    // boundary, msg_2 at stream end. A single shared "last usage" variable
    // would report 2_000/20 twice.
    expect(invocations()).toEqual([
      expect.objectContaining({ inputTokens: 1_000, outputTokens: 10 }),
      expect.objectContaining({ inputTokens: 2_000, outputTokens: 20 }),
    ])
  })

  it('uses final stream counts instead of initial assistant counts', async () => {
    await processStream(
      baseParams({
        v2Session: fakeSession([
          systemInit(),
          messageStart('msg_1'),
          assistantText('msg_1', 'Answer.', { input_tokens: 7, output_tokens: 1 }),
          messageDelta({ input_tokens: 12, output_tokens: 20 }),
          resultCarrying('Answer.'),
        ]),
      })
    )

    expect(invocations()).toEqual([
      expect.objectContaining({ inputTokens: 12, outputTokens: 20 }),
    ])
  })

  it('merges output-only final counts with input and cache counts, once per call', async () => {
    const initial = { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 40, cache_creation_input_tokens: 8 }
    const result = await processStream(baseParams({
      v2Session: fakeSession([
        systemInit(), messageStart('msg_1'),
        assistantText('msg_1', 'First block.', initial),
        assistantText('msg_1', 'Second block.', initial),
        messageDelta({ output_tokens: 20 }),
        resultCarrying('Answer.'),
      ]),
    }))
    expect(invocations()).toEqual([
      expect.objectContaining({ inputTokens: 12, outputTokens: 20 }),
    ])
    expect(result.tokenUsage).toMatchObject({
      inputTokens: 12, outputTokens: 20, cacheReadTokens: 40, cacheCreationTokens: 8,
    })
  })

  it('retains a full stream usage update when a later delta reports output only', async () => {
    const result = await processStream(baseParams({
      v2Session: fakeSession([
        systemInit(), messageStart('msg_1'),
        assistantText('msg_1', 'Answer.', { input_tokens: 7, output_tokens: 1 }),
        messageDelta({ input_tokens: 12, output_tokens: 10, cache_read_input_tokens: 40 }),
        messageDelta({ output_tokens: 20 }),
        messageDelta({ input_tokens: 0, output_tokens: 0 }),
        resultCarrying('Answer.'),
      ]),
    }))
    expect(invocations()).toEqual([
      expect.objectContaining({ inputTokens: 12, outputTokens: 20 }),
    ])
    expect(result.tokenUsage).toMatchObject({ inputTokens: 12, outputTokens: 20, cacheReadTokens: 40 })
  })

  it('does not let a late assistant snapshot replace final stream counts', async () => {
    const result = await processStream(baseParams({
      v2Session: fakeSession([
        systemInit(), messageStart('msg_1'),
        messageDelta({ input_tokens: 12, output_tokens: 20, cache_read_input_tokens: 40 }),
        assistantText('msg_1', 'First block.', { input_tokens: 7, output_tokens: 1 }),
        assistantText('msg_1', 'Second block.', { output_tokens: 1 }),
        resultCarrying('Answer.'),
      ]),
    }))
    expect(invocations()).toEqual([
      expect.objectContaining({ inputTokens: 12, outputTokens: 20 }),
    ])
    expect(result.tokenUsage).toMatchObject({ inputTokens: 12, outputTokens: 20, cacheReadTokens: 40 })
  })

  it('keeps initial-only usage separate from the preceding call final counts', async () => {
    const result = await processStream(baseParams({
      v2Session: fakeSession([
        systemInit(), messageStart('msg_1'),
        assistantText('msg_1', 'First.', { input_tokens: 12, output_tokens: 1 }),
        messageDelta({ output_tokens: 20 }),
        messageStart('msg_2'),
        assistantText('msg_2', 'Second.', { input_tokens: 7, output_tokens: 3 }),
        resultCarrying('Second.'),
      ]),
    }))
    expect(invocations()).toEqual([
      expect.objectContaining({ inputTokens: 12, outputTokens: 20 }),
      expect.objectContaining({ inputTokens: 7, outputTokens: 3 }),
    ])
    expect(result.tokenUsage).toMatchObject({ inputTokens: 7, outputTokens: 3 })
  })

  it('still emits the call when nothing reported usage', async () => {
    await processStream(
      baseParams({
        v2Session: fakeSession([
          systemInit(),
          messageStart('msg_1'),
          assistantText('msg_1', 'Answer.'),
          messageDelta({ output_tokens: 0 }),
          resultCarrying('Answer.'),
        ]),
      })
    )

    const [invocation] = invocations()
    expect(invocation).toMatchObject({ status: 'ok' })
    expect(invocation).not.toHaveProperty('inputTokens')
    expect(invocation).not.toHaveProperty('outputTokens')
  })

  it('attributes usage to a call that failed before any assistant envelope', async () => {
    await processStream(
      baseParams({
        // No result frame → isInterrupted, and no assistant envelope → the
        // error tail-emit is the only llm.invocation for this turn.
        v2Session: fakeSession([
          systemInit(),
          messageStart('msg_1'),
          messageDelta({ input_tokens: 4_200, output_tokens: 15 }),
        ]),
      })
    )

    expect(invocations()).toEqual([
      expect.objectContaining({ status: 'error', inputTokens: 4_200, outputTokens: 15 }),
    ])
  })

  it('reports no tokens for a failed call that never produced output', async () => {
    await processStream(
      baseParams({
        v2Session: fakeSession([systemInit(), messageStart('msg_1')]),
      })
    )

    const [invocation] = invocations()
    expect(invocation).toMatchObject({ status: 'error' })
    expect(invocation).not.toHaveProperty('inputTokens')
  })
})

/**
 * The context gauge is a per-call figure, and the frames that carry it differ
 * per upstream: an upstream reporting at `message_start` fills the assistant
 * envelope, while one reporting only at stream end leaves that envelope at zero
 * and puts the counts on `message_delta`. The `result` frame carries the turn's
 * cumulative usage in either case, so a multi-call turn read through `result`
 * over-states the context by its call count.
 */
describe('processStream partial snapshot', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('reads open blocks lazily and includes a streamed suffix after a completed block', async () => {
    let readSnapshot!: () => StreamResult
    let snapshot!: StreamResult
    const sessionState = makeSessionState()
    const session = {
      async *stream() {
        yield systemInit()
        yield messageStart('first')
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Completed prefix' } } }
        yield { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }
        yield assistantText('first', 'Completed prefix')
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } }
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Received suffix' } } }
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 2, content_block: { type: 'thinking', thinking: '' } } }
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'thinking_delta', thinking: 'Open reasoning' } } }
        snapshot = readSnapshot()
      },
    }
    const onSnapshotReady = vi.fn(reader => { readSnapshot = reader })
    const result = await processStream(baseParams({ messageContent: undefined, v2Session: session, sessionState, callbacks: { onSnapshotReady } }))
    expect(onSnapshotReady).toHaveBeenCalledTimes(1)
    expect(snapshot).toMatchObject({
      finalContent: 'Completed prefix\n\nReceived suffix', capturedSessionId: 'sess-1', isInterrupted: true,
    })
    expect(snapshot.thoughts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'thinking', content: 'Open reasoning', isStreaming: false }),
    ]))
    expect(sessionState.thoughts.find(thought => thought.type === 'thinking')?.isStreaming).toBe(true)
    expect(result.finalContent).toBe(snapshot.finalContent)
  })

  it('does not duplicate a completed streamed block when its aggregate arrives before retirement', async () => {
    let readSnapshot!: () => StreamResult
    let snapshot!: StreamResult
    const session = {
      async *stream() {
        yield systemInit()
        yield messageStart('streamed-reply')
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Received completed block' } } }
        yield { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }
        yield assistantText('streamed-reply', 'Received completed block')
        snapshot = readSnapshot()
      },
    }
    await processStream(baseParams({
      messageContent: undefined, v2Session: session,
      callbacks: { onSnapshotReady: reader => { readSnapshot = reader } },
    }))
    expect(snapshot.finalContent).toBe('Received completed block')
  })

  it.each([false, true])('prefers a completed fallback over the abandoned open response (committed prefix=%s)', async prefix => {
    let readSnapshot!: () => StreamResult
    let snapshot!: StreamResult
    const expected = `${prefix ? 'Committed prefix\n\n' : ''}Complete fallback answer`
    const session = {
      async *stream() {
        yield systemInit()
        if (prefix) yield assistantText('prefix', 'Committed prefix')
        yield messageStart('failed-stream')
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half of failed response' } } }
        yield assistantText('nonstream-fallback', 'Complete fallback answer')
        snapshot = readSnapshot()
        yield resultCarrying('Complete fallback answer')
      },
    }
    const result = await processStream(baseParams({
      messageContent: undefined, v2Session: session,
      callbacks: { onSnapshotReady: reader => { readSnapshot = reader } },
    }))
    expect(snapshot.finalContent).toBe(expected)
    expect(snapshot.thoughts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text', content: 'Complete fallback answer' }),
    ]))
    expect(result.finalContent).toBe(expected)
  })

  it.each(['Bash', 'TodoWrite', 'Goal'])('preserves the %s continuity boundary when an open response is replaced by a completed fallback', async toolName => {
    let readSnapshot!: () => StreamResult
    let beforeFallback!: StreamResult
    let snapshot!: StreamResult
    const prefix = toolName === 'Bash' ? '' : 'Earlier text\n\n'
    const session = {
      async *stream() {
        yield systemInit()
        yield messageStart('prefix-response')
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Earlier text' } } }
        yield assistantText('prefix-response', 'Earlier text')
        yield { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'completed-tool', name: toolName } } }
        yield { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } }
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'completed-tool', content: 'Done' }] } }
        yield messageStart('failed-response')
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half of failed response' } } }
        beforeFallback = readSnapshot()
        yield assistantText('fallback-response', 'Complete fallback answer')
        snapshot = readSnapshot()
        yield resultCarrying('Complete fallback answer')
      },
    }
    const result = await processStream(baseParams({
      messageContent: undefined, v2Session: session,
      callbacks: { onSnapshotReady: reader => { readSnapshot = reader } },
    }))
    expect(beforeFallback.finalContent).toBe(prefix + 'Half of failed response')
    expect(snapshot.finalContent).toBe(prefix + 'Complete fallback answer')
    expect(result.finalContent).toBe(prefix + 'Complete fallback answer')
    expect(snapshot.thoughts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text', content: 'Earlier text' }),
      expect.objectContaining({ type: 'tool_use', toolResult: expect.objectContaining({ output: 'Done' }) }),
    ]))
  })

  it('keeps a same-response aggregate from finalizing its still-open streamed block', async () => {
    let readSnapshot!: () => StreamResult
    let snapshot!: StreamResult
    const session = {
      async *stream() {
        yield systemInit()
        yield messageStart('streamed-reply')
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'First block' } } }
        yield assistantText('streamed-reply', 'First block')
        snapshot = readSnapshot()
        yield { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } }
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Second block' } } }
        yield assistantText('streamed-reply', 'Second block')
        yield { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } }
        yield resultCarrying('Second block')
      },
    }
    const result = await processStream(baseParams({
      messageContent: undefined, v2Session: session,
      callbacks: { onSnapshotReady: reader => { readSnapshot = reader } },
    }))
    expect(snapshot.finalContent).toBe('First block')
    expect(result.finalContent).toBe('First block\n\nSecond block')
  })

  it('preserves an aggregate-only prefix before a distinct streamed suffix', async () => {
    const result = await processStream(baseParams({
      messageContent: undefined,
      v2Session: fakeSession([
        systemInit(), assistantText('first', 'Completed prefix'), messageStart('second'),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Received suffix' } } },
      ]),
    }))
    expect(result.finalContent).toBe('Completed prefix\n\nReceived suffix')
  })

  it('does not deduplicate equal text from distinct assistant responses', async () => {
    const result = await processStream(baseParams({
      messageContent: undefined,
      v2Session: fakeSession([
        systemInit(), messageStart('first'),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Repeated reply' } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        assistantText('first', 'Repeated reply'),
        assistantText('second', 'Repeated reply'),
      ]),
    }))
    expect(result.finalContent).toBe('Repeated reply\n\nRepeated reply')
  })

  it.each(['Bash', 'TodoWrite', 'Goal'])('preserves the %s continuity rule when a streamed response also carries its aggregate', async toolName => {
    const result = await processStream(baseParams({
      messageContent: undefined,
      v2Session: fakeSession([
        systemInit(), messageStart('first'),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Earlier text' } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool-1', name: toolName } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
        assistantText('first', 'Earlier text'),
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'done' }] } },
        messageStart('second'),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Final answer' } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        assistantText('second', 'Final answer'), resultCarrying('Final answer'),
      ]),
    }))
    expect(result.finalContent).toBe(toolName === 'Bash' ? 'Final answer' : 'Earlier text\n\nFinal answer')
  })

  it('does not fabricate text or a session id before any output', async () => {
    let snapshot!: StreamResult
    await processStream(baseParams({
      messageContent: undefined,
      callbacks: { onSnapshotReady: readSnapshot => { snapshot = readSnapshot() } },
    }))
    expect(snapshot).toMatchObject({ finalContent: '', hasMeaningfulContent: false, firstEventReceived: false, thoughts: [] })
    expect(snapshot.capturedSessionId).toBeUndefined()
  })
})

describe('processStream context gauge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  /** Run a turn and return the StreamResult handed to the sink. */
  async function runTurn(messages: unknown[]): Promise<{ tokenUsage: TokenUsage | null }> {
    const onComplete = vi.fn()
    await processStream(
      baseParams({
        v2Session: fakeSession(messages),
        callbacks: { onComplete },
        contextWindow: 272_000,
      })
    )
    return onComplete.mock.calls[0][0] as { tokenUsage: TokenUsage | null }
  }

  it("shows the last call's prompt on a multi-call turn, not the turn total", async () => {
    const { tokenUsage } = await runTurn([
      systemInit(),
      messageStart('msg_1'),
      assistantText('msg_1', 'First.'),
      messageDelta({ input_tokens: 50_000, output_tokens: 10, cache_read_input_tokens: 3_000 }),
      messageStart('msg_2'),
      assistantText('msg_2', 'Second.'),
      messageDelta({ input_tokens: 60_000, output_tokens: 20, cache_read_input_tokens: 3_000 }),
      resultWithTurnUsage('Second.', {
        input_tokens: 113_000,
        output_tokens: 30,
        cache_read_input_tokens: 6_000,
      }),
    ])

    expect(tokenUsage).toMatchObject({
      inputTokens: 60_000,
      cacheReadTokens: 3_000,
      cacheCreationTokens: 0,
      totalCostUsd: 0.42,
      contextWindow: 272_000,
    })
    // The second call's prompt. The result frame's turn total would render as
    // 119_000 — the shape that made a one-question turn look like a full window.
    expect(computeContextUsed(tokenUsage!)).toBe(63_000)
  })

  it('keeps a prompt-bearing delta when a later envelope reports output only', async () => {
    const { tokenUsage } = await runTurn([
      systemInit(),
      messageStart('msg_1'),
      messageDelta({ input_tokens: 12_000, output_tokens: 40 }),
      assistantText('msg_1', 'Answer.', { input_tokens: 0, output_tokens: 40 }),
      resultWithTurnUsage('Answer.', { input_tokens: 12_000, output_tokens: 40 }),
    ])

    expect(tokenUsage?.inputTokens).toBe(12_000)
  })

  it('reads the assistant envelope when that is where the upstream reports', async () => {
    const { tokenUsage } = await runTurn([
      systemInit(),
      messageStart('msg_1'),
      assistantText('msg_1', 'Answer.', {
        input_tokens: 7,
        output_tokens: 3,
        cache_read_input_tokens: 51_000,
      }),
      // Real Anthropic sends output_tokens alone here.
      messageDelta({ output_tokens: 3 }),
      resultWithTurnUsage('Answer.', { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 51_000 }),
    ])

    expect(computeContextUsed(tokenUsage!)).toBe(51_007)
  })

  it('reports no gauge when no per-call frame carried prompt accounting', async () => {
    const { tokenUsage } = await runTurn([
      systemInit(),
      messageStart('msg_1'),
      assistantText('msg_1', 'Answer.'),
      messageDelta({ output_tokens: 12 }),
      resultWithTurnUsage('Answer.', { input_tokens: 90_000, output_tokens: 12 }),
    ])

    expect(tokenUsage).toBeNull()
  })
})

describe('processStream: a turn that ends without a word', () => {
  beforeEach(() => { vi.clearAllMocks() })

  const errorEvents = () => emitAgentEvent.mock.calls.filter(([channel]) => channel === 'agent:error').map(([, , , data]) => data)
  /** What the engine reports when the model wrote no text and called no tool. */
  const silentTurn = () => fakeSession([systemInit(), resultCarrying('')])

  it.each([
    ['Bash', 'end_turn', '', ''],
    ['Bash', 'end_turn', 'Answer kept by the final check.', 'Answer kept by the final check.'],
    ['Bash', 'max_tokens', '', 'Checking now.'],
    ['TodoWrite', 'end_turn', '', 'Checking now.'],
  ])('distinguishes narration from the reply after %s (%s, result: %j)', async (name, stop, answer, expected) => {
    const result = await processStream(baseParams({
      messageContent: undefined,
      v2Session: fakeSession([
        systemInit(), assistantText('first', 'Checking now.'),
        { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'work', name } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'work', content: 'done' }] } },
        { ...resultCarrying(answer), stop_reason: stop },
      ]),
    }))
    expect(result.finalContent).toBe(expected)
    expect(errorEvents()).toHaveLength(expected ? 0 : 1)
    if (!expected) expect(errorEvents()[0]).toMatchObject({ error: expect.stringContaining('Unexpected empty response.') })
  })

  it.each([
    [' ', 'Answer before the check.', 'Answer before the check.'],
    [' ', '', ''],
    ['New answer.', 'Answer before the check.', 'New answer.'],
  ])('uses the retained answer only when the last text is blank (%j, %j)', async (text, answer, expected) => {
    const result = await processStream(baseParams({
      messageContent: undefined,
      v2Session: fakeSession([
        systemInit(), assistantText('first', 'Checking now.'),
        { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'work', name: 'Read' } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'work', content: 'done' }] } },
        messageStart('second'),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        assistantText('second', text), { ...resultCarrying(answer), stop_reason: 'end_turn' },
      ]),
    }))
    expect(result.finalContent).toBe(expected)
    expect(errorEvents()).toHaveLength(expected ? 0 : 1)
  })

  it('does not promote narration when its text block closes after the tool has started', async () => {
    const result = await processStream(baseParams({
      messageContent: undefined,
      v2Session: fakeSession([
        systemInit(), messageStart('first'),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Checking now.' } } },
        { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'work', name: 'Read' } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'work', content: 'done' }] } },
        messageStart('second'), { ...resultCarrying(''), stop_reason: 'end_turn' },
      ]),
    }))
    expect(result.finalContent).toBe('')
    expect(errorEvents()).toHaveLength(1)
  })

  it('ends quietly when its caller accepts that', async () => {
    const acceptsQuietEnd = vi.fn(() => true)
    const result = await processStream(baseParams({ messageContent: undefined, v2Session: silentTurn(), callbacks: { acceptsQuietEnd } }))

    expect(result).toMatchObject({ endedQuietly: true, hasMeaningfulContent: false, isInterrupted: false, wasAborted: false })
    expect(acceptsQuietEnd).toHaveBeenCalledTimes(1)
    expect(errorEvents()).toEqual([])
  })

  it.each([
    ['declines', { acceptsQuietEnd: () => false }],
    ['has no answer', {}],
  ])('still reports an empty response when its caller %s', async (_case, callbacks) => {
    const result = await processStream(baseParams({ messageContent: undefined, v2Session: silentTurn(), callbacks }))

    expect(result.endedQuietly).toBeUndefined()
    expect(errorEvents()).toEqual([expect.objectContaining({ errorType: 'interrupted', error: expect.stringContaining('Unexpected empty response.') })])
  })

  it('never asks about a turn that was cut off or wrote an answer', async () => {
    const acceptsQuietEnd = vi.fn(() => true)
    const cut = await processStream(baseParams({ messageContent: undefined, v2Session: fakeSession([systemInit(), assistantText('m1', ' ')]), callbacks: { acceptsQuietEnd } }))
    const answered = await processStream(baseParams({ messageContent: undefined, v2Session: fakeSession([systemInit(), assistantText('m2', 'Noted.'), resultCarrying('Noted.')]), callbacks: { acceptsQuietEnd } }))

    expect(acceptsQuietEnd).not.toHaveBeenCalled()
    expect(cut.endedQuietly).toBeUndefined()
    expect(answered.endedQuietly).toBeUndefined()
    expect(errorEvents()).toEqual([expect.objectContaining({ error: 'Model response interrupted unexpectedly.' })])
  })
})
