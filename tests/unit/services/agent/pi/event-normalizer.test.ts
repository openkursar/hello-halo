/**
 * Unit Tests: services/agent/pi — Event Normalizer.
 *
 * The normalizer is event-driven: callers hand it whole pi session events and
 * receive the CC frames they translate to. The assertions below are about the
 * frame CONTRACT (services/agent/DESIGN.md §2) — presence, shape, and above
 * all ORDER: the assistant `tool_use` aggregate must precede its
 * `user.tool_result`, and `message_delta`/`message_stop` must close the
 * message before the turn's `result`.
 */

import { describe, expect, it } from 'vitest'
import { PiEventNormalizer } from '../../../../../src/main/services/agent/pi/event-normalizer'
import type { PiSessionEvent } from '../../../../../src/main/services/agent/pi/types'

const SESSION = 'pi-sess-a'

function createNormalizer(): PiEventNormalizer {
  return new PiEventNormalizer({ sessionId: SESSION, model: 'claude-sonnet-4-20250514', servers: [] })
}

function textRun(text: string): PiSessionEvent[] {
  return [
    { type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: text } },
  ]
}

function usageEvent(): PiSessionEvent {
  return {
    type: 'message_update',
    usage: { input: 10, output: 5, cacheRead: 1, cacheWrite: 2, totalTokens: 18 },
    assistantMessageEvent: { type: 'done', reason: 'stop' },
  }
}

describe('PiEventNormalizer — turn framing', () => {
  it('beginTurn emits system.init with the session identity', () => {
    const frames = createNormalizer().beginTurn()
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({
      type: 'system',
      subtype: 'init',
      session_id: SESSION,
      model: 'claude-sonnet-4-20250514',
    })
  })

  it('maps a text run to start/delta/stop plus a final assistant aggregate', () => {
    const n = createNormalizer()
    n.beginTurn()
    n.handle({ type: 'turn_start' })

    const frames = textRun('Hello').flatMap((event) => n.handle(event))
    const start = frames.find((f) => f.event?.type === 'content_block_start')
    expect(start).toMatchObject({ event: { index: 0, content_block: { type: 'text', text: '' } } })
    const delta = frames.find((f) => f.event?.type === 'content_block_delta')
    expect(delta).toMatchObject({ event: { index: 0, delta: { type: 'text_delta', text: 'Hello' } } })
    const stop = frames.find((f) => f.event?.type === 'content_block_stop')
    expect(stop).toMatchObject({ event: { index: 0 } })

    const aggregate = frames.find((f) => f.type === 'assistant')
    expect(aggregate).toMatchObject({ message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] } })
  })

  it('emits the tool_use aggregate BEFORE the tool_result', () => {
    const n = createNormalizer()
    n.beginTurn()
    n.handle({ type: 'turn_start' })
    const frames = [
      ...n.handle({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call-1', toolName: 'bash' } }),
      ...n.handle({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '{"command": "ls"}' } }),
      ...n.handle({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: { id: 'call-1', name: 'bash', arguments: '{"command": "ls"}' } } }),
      ...n.handle({
        type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'bash', isError: false,
        result: { content: [{ type: 'text', text: 'file.txt' }] },
      }),
    ]
    const toolUse = frames.findIndex((f) => f.type === 'assistant' && f.message?.content?.[0]?.type === 'tool_use')
    const toolResult = frames.findIndex((f) => f.type === 'user' && f.message?.content?.[0]?.type === 'tool_result')
    expect(toolUse).toBeGreaterThanOrEqual(0)
    expect(toolResult).toBeGreaterThan(toolUse)
    expect(frames[toolUse].message.content[0]).toMatchObject({ type: 'tool_use', id: 'call-1', name: 'Bash', input: { command: 'ls' } })
    expect(frames[toolResult].message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'call-1', content: 'file.txt', is_error: false })
  })

  it('never emits a finished block twice when the turn ends', () => {
    const n = createNormalizer()
    n.beginTurn()
    n.handle({ type: 'turn_start' })
    // Minimal repro: one text_end, then endTurn — stop+aggregate appear once.
    const frames = [
      ...n.handle({ type: 'message_update', assistantMessageEvent: { type: 'text_end', content: 'hello world', contentIndex: 0 } }),
      ...n.endTurn(),
    ]
    const stops = frames.filter((f) => f.event?.type === 'content_block_stop')
    const aggregates = frames.filter((f) => f.type === 'assistant' && f.message?.content?.[0]?.type === 'text')
    expect(stops).toHaveLength(1)
    expect(aggregates).toHaveLength(1)
    expect(aggregates[0].message?.content?.[0]).toEqual({ type: 'text', text: 'hello world' })
  })

  it('never emits a finished block twice across a full text run plus endTurn', () => {
    const n = createNormalizer()
    n.beginTurn()
    n.handle({ type: 'turn_start' })
    // Across the whole turn — events plus endTurn — the finished block is
    // emitted exactly once: stop+aggregate at text_end, nothing repeated at
    // message close.
    const frames = [
      ...textRun('hello world').flatMap((event) => n.handle(event)),
      ...n.endTurn(),
    ]
    const stops = frames.filter((f) => f.event?.type === 'content_block_stop')
    const aggregates = frames.filter((f) => f.type === 'assistant' && f.message?.content?.[0]?.type === 'text')
    expect(stops).toHaveLength(1)
    expect(aggregates).toHaveLength(1)
  })

  it('never emits a finished tool call twice when the turn ends', () => {
    const n = createNormalizer()
    n.beginTurn()
    n.handle({ type: 'turn_start' })
    const frames = [
      ...n.handle({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call-1', toolName: 'bash' } }),
      ...n.handle({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: { id: 'call-1', name: 'bash', arguments: '{}' } } }),
      ...n.endTurn(),
    ]
    const toolUses = frames.filter((f) => f.type === 'assistant' && f.message?.content?.[0]?.type === 'tool_use')
    expect(toolUses).toHaveLength(1)
  })

  it('reads usage carried only on turn_end.message', () => {
    const n = createNormalizer()
    n.beginTurn()
    n.handle({ type: 'turn_start' })
    textRun('Hi').forEach((event) => n.handle(event))
    n.handle({
      type: 'turn_end',
      message: { role: 'assistant', stopReason: 'stop', usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10 }, content: [{ type: 'text', text: 'Hi' }] },
      toolResults: [],
    })
    const result = n.endTurn().at(-1)!
    expect(result.usage).toMatchObject({ input_tokens: 7, output_tokens: 3 })
  })

  it('closes the message at turn_end with usage, then endTurn emits one result', () => {
    const n = createNormalizer()
    n.beginTurn()
    n.handle({ type: 'turn_start' })
    textRun('Hi').forEach((event) => n.handle(event))
    n.handle(usageEvent())
    n.handle({
      type: 'turn_end',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Hi' }] },
      toolResults: [],
    })
    const frames = n.endTurn()

    const delta = frames.find((f) => f.event?.type === 'message_delta')
    expect(delta).toMatchObject({ event: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 } } })
    expect(frames.find((f) => f.event?.type === 'message_stop')).toBeDefined()

    const result = frames.at(-1)!
    expect(result).toMatchObject({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'Hi' })
    expect(result.cumulative_usage.input_tokens).toBe(10)
  })

  it('maps an abort stop reason to a non-error result', () => {
    const n = createNormalizer()
    n.beginTurn()
    n.handle({ type: 'turn_end', message: { role: 'assistant', stopReason: 'aborted' }, toolResults: [] })
    const result = n.endTurn().at(-1)
    expect(result).toMatchObject({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' })
  })

  it('reports a terminal provider failure but clears it on a successful retry', () => {
    const failed = { type: 'turn_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Overloaded' } }
    const n = createNormalizer()
    n.beginTurn()
    n.handle(failed)
    expect(n.endTurn().at(-1)).toMatchObject({ is_error: true, result: 'Overloaded' })
    n.beginTurn()
    n.handle(failed)
    n.handle({ type: 'turn_start' })
    n.handle({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop', content: 'Recovered' } })
    expect(n.endTurn().at(-1)).toMatchObject({ is_error: false, result: 'Recovered' })
  })

  it('maps a stream error to an error result', () => {
    const n = createNormalizer()
    n.beginTurn()
    n.handle({ type: 'message_update', assistantMessageEvent: { type: 'error', reason: 'provider failed', error: 'boom' } })
    const result = n.endTurn().at(-1)
    expect(result).toMatchObject({ type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: 'error' })
  })

  it('maps max_tokens stop reason', () => {
    const n = createNormalizer()
    n.beginTurn()
    n.handle({ type: 'turn_end', message: { role: 'assistant', stopReason: 'max_tokens' }, toolResults: [] })
    const result = n.endTurn().at(-1)
    expect(result).toMatchObject({ subtype: 'success', stop_reason: 'max_tokens' })
  })
})

describe('PiEventNormalizer — dropping rules', () => {
  it('drops user-role messages (Halo renders its own bubble)', () => {
    const n = createNormalizer()
    n.beginTurn()
    expect(n.handle({ type: 'message_start', message: { role: 'user', content: 'hello' } })).toEqual([])
    expect(n.handle({ type: 'message_end', message: { role: 'user', content: 'hello' } })).toEqual([])
  })

  it('drops agent lifecycle and queue events', () => {
    const n = createNormalizer()
    n.beginTurn()
    expect(n.handle({ type: 'agent_end', messages: [], willRetry: false })).toEqual([])
    expect(n.handle({ type: 'queue_update', steering: [], followUp: [] })).toEqual([])
  })

  it('reports completed compaction only and preserves image results for the transcript', () => {
    const n = createNormalizer()
    n.beginTurn()
    expect(n.handle({ type: 'compaction_start' })).toEqual([])
    expect(n.handle({ type: 'compaction_end', aborted: true })).toEqual([])
    expect(n.handle({ type: 'compaction_end', errorMessage: 'failed' })).toEqual([])
    const frames = n.handle({ type: 'compaction_end', result: { tokensBefore: 150000 } })
    expect(frames[0]).toMatchObject({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 150000 } })
    const content = [{ type: 'text', text: 'Screenshot' }, { type: 'image', mimeType: 'image/png', data: 'AA==' }]
    const [frame] = n.handle({ type: 'tool_execution_end', toolCallId: 'shot', result: { content } })
    expect(frame.message.content[0].content).toEqual(content)
  })
})
