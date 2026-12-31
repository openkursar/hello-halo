/**
 * Unit tests for the digital-human transcript reader in apps/runtime/session-store:
 * stable message ids, newest-first paging, on-demand thoughts, provenance
 * mapping and the parse cache.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  openSessionWriter,
  readSessionMessages,
  readSessionMessageThoughts,
  readSessionTranscript,
} from '../../../../src/main/apps/runtime/session-store'
import {
  convertEventsToMessages,
  convertEventsToTranscript,
  type StoredEvent,
} from '../../../../src/main/apps/runtime/session-transcript'

const ts = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString()

const user = (text: string, n: number, extra: Record<string, unknown> = {}): StoredEvent => ({
  _ts: ts(n),
  type: 'user',
  _isTrigger: true,
  ...extra,
  message: { role: 'user', content: [{ type: 'text', text }] },
})
const assistant = (content: unknown[], n: number): StoredEvent => ({
  _ts: ts(n),
  type: 'assistant',
  message: { role: 'assistant', content },
})
const text = (t: string) => ({ type: 'text', text: t })
const thinking = (t: string) => ({ type: 'thinking', thinking: t })
const toolUse = (id: string, name = 'Bash') => ({ type: 'tool_use', id, name, input: { id } })
const toolResult = (id: string, n: number): StoredEvent => ({
  _ts: ts(n),
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `out-${id}` }] },
})
const result = (t: string, n: number): StoredEvent => ({ _ts: ts(n), type: 'result', result: t })

/** A run with a tool-heavy first turn, an injection, and a second turn. */
function sampleRun(): StoredEvent[] {
  return [
    user('hello', 1),
    assistant([], 2),
    assistant([thinking('plan')], 3),
    assistant([toolUse('t1')], 4),
    toolResult('t1', 5),
    user('actually, also this', 6, { _source: 'injection' }),
    assistant([text('answer')], 7),
    result('answer', 8),
    user('second question', 9),
    assistant([text('second answer')], 10),
  ]
}

describe('recorded context at reply completion', () => {
  const call = (model: string, input?: number): StoredEvent => ({ ...assistant([text('answer')], 2),
    message: { model, content: [text('answer')], usage: { input_tokens: input, output_tokens: 9, cache_read_input_tokens: input ? 3 : 0 } } })
  const end = { ...result('answer', 3), usage: { input_tokens: 99000 }, total_cost_usd: 0.25,
    modelUsage: { first: { inputTokens: 92000, contextWindow: 64000 }, last: { inputTokens: 7000, contextWindow: 98000 } } }
  const usage = { inputTokens: 41, outputTokens: 9, cacheReadTokens: 3, cacheCreationTokens: 0, contextWindow: 98000, totalCostUsd: 0.25 }

  it('recovers only the last root call and its own recorded window across models, not the turn total', () => {
    const rows = convertEventsToMessages([call('first', 1800), call('last', 41),
      { ...call('first', 300), parent_tool_use_id: 'child' }, call('<synthetic>', 32000), end])
    expect(rows).toHaveLength(1)
    expect(rows[0].tokenUsage).toEqual(usage)
  })

  it('does not borrow the previous call, another model window, a previous turn or an explicitly absent live reading', () => {
    for (const events of [[call('last', 41), call('last'), end], [call('absent', 41), end],
      [call('last', 41), end, { _ts: ts(4), type: 'system', subtype: 'init' }, result('new', 5)],
      [call('last', 41), { ...end, _contextUsage: null }], [end]]) {
      expect(convertEventsToMessages(events).at(-1)?.tokenUsage).toBeUndefined()
    }
  })

  it('attaches the reading to the reply, not an interleaved push or a new message', () => {
    const rows = convertEventsToMessages([call('last', 41), { _ts: ts(3), type: 'push', message: { content: 'notice' } },
      { ...result('answer', 4), _contextUsage: usage }])
    expect(rows.map(row => [row.content, row.tokenUsage])).toEqual([['answer', usage], ['notice', undefined]])
    const stopped = convertEventsToMessages([call('last', 41), { _ts: ts(4), type: 'reply_ending', ending: 'stopped', _contextUsage: usage }])
    expect(stopped[0]).toMatchObject({ tokenUsage: usage, metadata: { ending: 'stopped' } })
  })
})

describe('partial turn checkpoints', () => {
  const checkpoint = (content: string, n: number): StoredEvent => ({
    _ts: ts(n), type: 'turn_snapshot', content,
    thoughts: [{ id: 'partial-thinking', type: 'thinking', content: 'received reasoning', timestamp: ts(n), isStreaming: false }],
    error: 'Chat session ended before the reply completed.',
  })

  it('replaces current aggregates without duplicating text, thoughts or changing the message id', () => {
    const events = [user('question', 1), assistant([thinking('received reasoning'), text('partial')], 2)]
    const before = convertEventsToMessages(events)
    const after = convertEventsToMessages([...events, checkpoint('partial plus received suffix', 3)])
    expect(after).toHaveLength(2)
    expect(after[1]).toMatchObject({ id: before[1].id, content: 'partial plus received suffix', error: expect.stringContaining('session ended') })
    expect(after[1].thoughts).toHaveLength(1)
  })

  it.each([true, false])('preserves the preceding reply when a successor checkpoints (preceding result=%s)', terminal => {
    const preceding = [user('question', 1), assistant([thinking('first reasoning'), text('completed answer')], 2)]
    if (terminal) preceding.push(result('completed answer', 3))
    const before = convertEventsToMessages(preceding)
    const after = convertEventsToMessages([
      ...preceding,
      { _ts: ts(4), type: 'system', subtype: 'init' },
      assistant([text('background aggregate')], 5),
      checkpoint('background partial', 6),
    ])
    expect(after.map(message => message.content)).toEqual(['question', 'completed answer', 'background partial'])
    expect(after[1]).toEqual(before[1])
    expect(after[2].id).not.toBe(before[1].id)
    expect(after[2].thoughts?.map(thought => thought.content)).toEqual(['received reasoning'])
  })

  it('keeps a result-only predecessor separate from an autonomous checkpoint without another init', () => {
    const preceding = [user('question', 1), result('completed answer', 2)]
    const before = convertEventsToMessages(preceding)
    const after = convertEventsToMessages([...preceding, checkpoint('background partial', 3)])
    expect(after.map(message => message.content)).toEqual(['question', 'completed answer', 'background partial'])
    expect(after[1]).toEqual(before[1])
    expect(after[2].id).toBe('session-msg-3')
  })

  it.each(['streaming-only', 'aggregate'] as const)('preserves both turns and their thought reads across JSONL reload (%s successor)', mode => {
    const dir = mkdtempSync(join(tmpdir(), 'halo-autonomous-checkpoint-'))
    try {
      const writer = openSessionWriter(dir, 'app-1', 'run-1')
      writer.writeTrigger('question')
      writer.writeEvent({ type: 'system', subtype: 'init' })
      writer.writeEvent(assistant([thinking('first reasoning'), text('completed answer')], 2))
      writer.writeEvent(result('completed answer', 3))
      const before = readSessionMessages(dir, 'app-1', 'run-1')
      writer.writeEvent({ type: 'system', subtype: 'init' })
      if (mode === 'aggregate') writer.writeEvent(assistant([text('background aggregate')], 4))
      writer.writeEvent(checkpoint('background partial', 5))
      const after = readSessionMessages(dir, 'app-1', 'run-1')
      expect(after.map(message => message.content)).toEqual(['question', 'completed answer', 'background partial'])
      expect(after[1]).toEqual(before[1])
      expect(new Set(after.map(message => message.id)).size).toBe(3)
      expect(readSessionMessageThoughts(dir, 'app-1', 'run-1', after[1].id)).toEqual(before[1].thoughts)
      expect(readSessionMessageThoughts(dir, 'app-1', 'run-1', after[2].id)).toEqual(after[2].thoughts)
      expect(readSessionTranscript(dir, 'app-1', 'run-1', { limit: 1 }).messages[0].id).toBe(after[2].id)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('separates an autonomous successor from the terminal partial checkpoint', () => {
    const messages = convertEventsToMessages([
      user('question', 1), assistant([text('partial')], 2), checkpoint('partial', 3),
      { _ts: ts(4), type: 'system', subtype: 'init' }, assistant([text('next turn')], 5),
    ])
    expect(messages.map(message => message.content)).toEqual(['question', 'partial', 'next turn'])
    expect(messages[2].error).toBeUndefined()
  })

  it('recovers streaming-only and error-only turns without an aggregate envelope', () => {
    const messages = convertEventsToMessages([
      user('question', 1), checkpoint('received tokens', 2), user('next', 3),
      { _ts: ts(4), type: 'turn_snapshot', content: '', thoughts: [], error: 'engine exited' },
    ])
    expect(messages.map(message => message.content)).toEqual(['question', 'received tokens', 'next', ''])
    expect(messages.at(-1)?.error).toBe('engine exited')
  })

  it('preserves the partial checkpoint across JSONL reload and on-demand thought reads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'halo-partial-transcript-'))
    try {
      const writer = openSessionWriter(dir, 'app-1', 'run-1')
      writer.writeTrigger('question')
      writer.writeEvent(assistant([text('partial')], 2))
      writer.writeEvent(checkpoint('partial and streamed suffix', 3))
      const stored = readSessionMessages(dir, 'app-1', 'run-1')
      expect(stored).toHaveLength(2)
      expect(stored[1]).toMatchObject({ content: 'partial and streamed suffix', error: expect.stringContaining('session ended') })
      expect(readSessionMessageThoughts(dir, 'app-1', 'run-1', stored[1].id)).toEqual(stored[1].thoughts)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('a failed model request the engine told as an assistant message', () => {
  const reason = 'Anthropic API error (403): OAuth authentication is currently not allowed for this organization.'
  const failure = (n: number, extra: Record<string, unknown> = {}): StoredEvent => ({
    _ts: ts(n), type: 'assistant', error: 'authentication_failed', ...extra,
    message: { role: 'assistant', model: '<synthetic>', content: [text(reason)] } as StoredEvent['message'],
  })
  const failedResult = (n: number): StoredEvent => ({ _ts: ts(n), type: 'result', is_error: true, result: reason })
  const init = (n: number): StoredEvent => ({ _ts: ts(n), type: 'system', subtype: 'init' })

  it('is the turn\'s error, not its answer, and keeps its id and time as the log grows', () => {
    const events = [user('hello', 1), init(2), failure(3), failedResult(4)]
    const messages = convertEventsToMessages(events)
    expect(messages).toHaveLength(2)
    expect(messages[1]).toMatchObject({ id: 'session-msg-3', role: 'assistant', content: '', error: reason, timestamp: ts(3) })
    expect(convertEventsToMessages([...events, user('try again', 5), init(6)])[1]).toEqual(messages[1])
  })

  it('keeps what was written before it as the answer it cut short', () => {
    const messages = convertEventsToMessages([user('hello', 1), init(2), assistant([text('partial answer')], 3), failure(4), failedResult(5)])
    expect(messages[1]).toMatchObject({ content: 'partial answer', error: reason })
  })

  it('leaves a sub-agent\'s failed request to the result of the tool that ran it', () => {
    const messages = convertEventsToMessages([
      user('hello', 1), init(2), assistant([toolUse('task-1', 'Agent')], 3),
      failure(4, { parent_tool_use_id: 'task-1' }), toolResult('task-1', 5),
      assistant([text('done without it')], 6), result('done without it', 7),
    ])
    expect(messages.at(-1)).toMatchObject({ content: 'done without it' })
    expect(messages.at(-1)?.error).toBeUndefined()
    expect(JSON.stringify(messages)).not.toContain(reason)
  })
})

describe('terminal result failures', () => {
  it.each([false, true])('keeps a result-only failure once, including partial content=%s', partial => {
    const messages = convertEventsToMessages([
      user('hello', 1), { _ts: ts(2), type: 'system', subtype: 'init' },
      ...(partial ? [assistant([text('partial answer')], 3)] : []),
      { _ts: ts(4), type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API Error: unavailable' },
    ])
    expect(messages).toHaveLength(2)
    expect(messages[1]).toMatchObject({ role: 'assistant', content: partial ? 'partial answer' : '', error: 'API Error: unavailable' })
  })

  it('does not turn a known cancellation acknowledgement or step limit into a provider error', () => {
    for (const terminal of [
      { subtype: 'error_during_execution', result: 'Operation was aborted', errors: ['Operation was aborted'] },
      ...['aborted_streaming', 'aborted_tools'].map(terminal_reason => ({ subtype: 'error_during_execution', terminal_reason,
        errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'] })),
      { subtype: 'error_max_turns', result: 'Max turns exceeded', errors: ['Max turns exceeded'] },
    ]) {
      const messages = convertEventsToMessages([user('hello', 1), assistant([text('partial answer')], 2),
        { _ts: ts(3), type: 'result', is_error: true, ...terminal }])
      expect(messages[1]).toMatchObject({ content: 'partial answer' })
      expect(messages[1].error).toBeUndefined()
    }
  })

  it('keeps a failure Claude Code names only in its errors', () => {
    const messages = convertEventsToMessages([user('hello', 1), assistant([text('partial answer')], 2),
      { _ts: ts(3), type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'api_error', errors: ['API Error: 529 overloaded'] }])
    expect(messages[1]).toMatchObject({ content: 'partial answer', error: 'API Error: 529 overloaded' })
  })
})

describe('where the context was compacted', () => {
  it('keeps the compaction as a step at its place in the turn', () => {
    const messages = convertEventsToMessages([
      user('hello', 1), { _ts: ts(2), type: 'system', subtype: 'init' },
      assistant([toolUse('t1')], 3), toolResult('t1', 4),
      { _ts: ts(5), type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 180000 } },
      assistant([text('done')], 6),
    ])
    const thoughts = messages.at(-1)!.thoughts!
    expect(thoughts.map(thought => thought.compaction ? 'compaction' : thought.type)).toEqual(['tool_use', 'compaction'])
    expect(thoughts[1]).toMatchObject({ type: 'system', content: 'Context compacted', compaction: { trigger: 'auto' } })
    expect(messages.at(-1)!.content).toBe('done')
  })
})

describe('a reply that ended before its answer was done', () => {
  const init = (n: number): StoredEvent => ({ _ts: ts(n), type: 'system', subtype: 'init' })
  const ending = (value: string, n: number): StoredEvent => ({ _ts: ts(n), type: 'reply_ending', ending: value })

  it('marks the turn’s last reply, whether or not the engine closed the turn with a result', () => {
    const stopped = convertEventsToMessages([user('hello', 1), init(2), assistant([text('checking the edges')], 3),
      assistant([toolUse('t1')], 4), ending('stopped', 5)])
    expect(stopped.at(-1)).toMatchObject({ role: 'assistant', content: 'checking the edges', metadata: { ending: 'stopped' } })

    const limited = convertEventsToMessages([user('hello', 1), init(2), assistant([text('part one')], 3),
      { _ts: ts(4), type: 'result', subtype: 'error_max_turns', is_error: true, result: 'Max turns exceeded' }, ending('step-limit', 5)])
    expect(limited.at(-1)).toMatchObject({ content: 'part one', metadata: { ending: 'step-limit' } })
  })

  it('never marks an earlier turn’s reply when the stopped turn wrote nothing', () => {
    const messages = convertEventsToMessages([user('first', 1), init(2), assistant([text('first answer')], 3), result('first answer', 4),
      user('second', 5), init(6), ending('stopped', 7)])
    expect(messages.find(message => message.content === 'first answer')?.metadata?.ending).toBeUndefined()
  })

  it('keeps the words a reply had shown when it stopped mid-sentence, before any complete block was written', () => {
    const shown = (value: string, content: string, n: number): StoredEvent => ({ _ts: ts(n), type: 'reply_ending', ending: value, content })
    const first = convertEventsToMessages([user('hello', 1), init(2), shown('stopped', 'Half of the first sent', 3)])
    expect(first.at(-1)).toMatchObject({ role: 'assistant', content: 'Half of the first sent', metadata: { ending: 'stopped' } })
    // Stable across reads as the log grows.
    const later = convertEventsToMessages([user('hello', 1), init(2), shown('stopped', 'Half of the first sent', 3), user('next', 4)])
    expect(later.find(message => message.role === 'assistant')!.id).toBe(first.at(-1)!.id)
  })

  it('keeps a new block cut off after a tool as the reply’s words, the earlier words among its steps', () => {
    const shown: StoredEvent = { _ts: ts(7), type: 'reply_ending', ending: 'stopped', content: 'Now checking the hand-off ti' }
    for (const closed of [false, true]) {
      const events = [user('hello', 1), init(2), assistant([text('Edges first.')], 3), assistant([toolUse('t1')], 4), toolResult('t1', 5),
        ...(closed ? [{ _ts: ts(6), type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Operation was aborted', errors: ['Operation was aborted'] } as StoredEvent] : []),
        shown]
      const reply = convertEventsToMessages(events).at(-1)!
      expect(reply).toMatchObject({ content: 'Now checking the hand-off ti', metadata: { ending: 'stopped' } })
      expect((reply.thoughts as Array<{ type: string; content: string }>).map(step => step.type === 'text' ? step.content : step.type)).toEqual(['Edges first.', 'tool_use'])
      expect(reply.thoughtsSummary?.count).toBe(2)
    }
  })

  it('does not change words the reply already saved', () => {
    const messages = convertEventsToMessages([user('hello', 1), init(2), assistant([text('Done:\n- one')], 3),
      { _ts: ts(4), type: 'reply_ending', ending: 'stopped', content: 'Done:\n\n- one' }])
    expect(messages.at(-1)).toMatchObject({ content: 'Done:\n- one', metadata: { ending: 'stopped' } })
  })

  it('ends the turn there: a later turn that fails before it starts does not replace this reply', () => {
    const messages = convertEventsToMessages([user('first', 1), init(2), assistant([text('first words')], 3), ending('interrupted', 4),
      user('second', 5), { _ts: ts(6), type: 'turn_snapshot', content: '', thoughts: [], error: 'Engine failed to start' }])
    const replies = messages.filter(message => message.role === 'assistant')
    expect(replies).toHaveLength(2)
    expect(replies[0]).toMatchObject({ content: 'first words', metadata: { ending: 'interrupted' } })
    expect(replies[1]).toMatchObject({ error: 'Engine failed to start' })
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
  })

  it('keeps the message id and ignores a value it does not know', () => {
    const base = [user('hello', 1), init(2), assistant([text('partial')], 3)]
    const plain = convertEventsToMessages(base)
    const marked = convertEventsToMessages([...base, ending('stopped', 4)])
    expect(marked.at(-1)!.id).toBe(plain.at(-1)!.id)
    expect(convertEventsToMessages([...base, ending('vanished', 4)]).at(-1)?.metadata?.ending).toBeUndefined()
  })
})

describe('message id stability', () => {
  it('keeps every already-visible message id (and role) in every longer prefix of the log', () => {
    const events = sampleRun()
    const visible = new Map<string, string>()
    for (let k = 1; k <= events.length; k++) {
      const current = new Map(convertEventsToMessages(events.slice(0, k)).map(m => [m.id, m.role]))
      for (const [id, role] of visible) expect(current.get(id), `prefix ${k}: ${id}`).toBe(role)
      for (const [id, role] of current) visible.set(id, role)
    }
  })

  it('keeps an in-flight assistant message id while it grows', () => {
    const events = [user('q', 1), assistant([thinking('a')], 2), assistant([toolUse('t1')], 3)]
    const early = convertEventsToMessages(events)
    const grown = convertEventsToMessages([...events, toolResult('t1', 4), assistant([text('done')], 5)])
    expect(early.map(m => m.id)).toEqual(grown.map(m => m.id))
    expect(grown[1].content).toBe('done')
  })

  it('derives ids from the file line of the first event, not from message count', () => {
    const messages = convertEventsToMessages(sampleRun(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    // assistant turn 1 starts at its first contributing event (line 3, the thinking block)
    expect(messages.map(m => m.id)).toEqual([
      'session-msg-1',
      'session-msg-3',
      'session-msg-6',
      'session-msg-7',
      'session-msg-9',
      'session-msg-10',
    ])
  })

  it('assigns unique ids', () => {
    const ids = convertEventsToMessages(sampleRun()).map(m => m.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('an assistant turn whose only content is the result envelope starts at the result line', () => {
    const messages = convertEventsToMessages([user('q', 1), assistant([], 2), result('final', 3)])
    expect(messages.map(m => [m.role, m.id])).toEqual([
      ['user', 'session-msg-1'],
      ['assistant', 'session-msg-3'],
    ])
  })

  describe('reading a file', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'halo-transcript-'))
    })
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
    })

    const logPath = () => join(dir, '.halo', 'apps', 'app-1', 'runs', 'run-1.jsonl')

    it('counts blank and malformed lines so later ids do not shift', () => {
      const writer = openSessionWriter(dir, 'app-1', 'run-1')
      writer.writeTrigger('first')
      appendFileSync(logPath(), '\n{not json\n', 'utf8')
      writer.writeTrigger('second')

      expect(readSessionMessages(dir, 'app-1', 'run-1').map(m => m.id)).toEqual([
        'session-msg-1',
        'session-msg-4',
      ])
    })

    it('reports unreadable lines in the middle of a file, but not a torn final line', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const writer = openSessionWriter(dir, 'app-1', 'run-1')
        writer.writeTrigger('first')
        appendFileSync(logPath(), '{not json\n', 'utf8')
        writer.writeTrigger('second')
        appendFileSync(logPath(), '{"_ts":"2026', 'utf8')

        readSessionMessages(dir, 'app-1', 'run-1')

        expect(warn).toHaveBeenCalledTimes(1)
        expect(String(warn.mock.calls[0][0])).toMatch(/1 unreadable line.*first: line 2/)
      } finally {
        warn.mockRestore()
      }
    })

    it('ignores a torn final line and gives the same ids once it completes', () => {
      const writer = openSessionWriter(dir, 'app-1', 'run-1')
      writer.writeTrigger('question')
      const line = JSON.stringify(assistant([text('answer')], 2))
      appendFileSync(logPath(), line.slice(0, 20), 'utf8')

      const torn = readSessionMessages(dir, 'app-1', 'run-1')
      expect(torn.map(m => m.role)).toEqual(['user'])

      appendFileSync(logPath(), line.slice(20) + '\n', 'utf8')
      const whole = readSessionMessages(dir, 'app-1', 'run-1')
      expect(whole.map(m => m.role)).toEqual(['user', 'assistant'])
      expect(whole[0].id).toBe(torn[0].id)
    })
  })
})

describe('paged reads', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'halo-transcript-'))
    const writer = openSessionWriter(dir, 'app-1', 'run-1')
    for (let i = 1; i <= 10; i++) {
      writer.writeTrigger(`q${i}`)
      writer.writeEvent({ type: 'assistant', message: { role: 'assistant', content: [text(`a${i}`)] } })
    }
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const read = (request = {}) => readSessionTranscript(dir, 'app-1', 'run-1', request)
  const contents = (page: { messages: { content: string }[] }) => page.messages.map(m => m.content)

  it('returns the newest page oldest→newest', () => {
    const page = read({ limit: 4 })
    expect(contents(page)).toEqual(['q9', 'a9', 'q10', 'a10'])
    expect(page.hasMoreBefore).toBe(true)
    expect(page.total).toBe(20)
    expect(page.cursor).toBe(page.messages[0].id)
  })

  it('walks backwards with the cursor without gaps or overlap', () => {
    const seen: string[] = []
    let request: { before?: string; limit: number } = { limit: 7 }
    for (let guard = 0; guard < 10; guard++) {
      const page = read(request)
      seen.unshift(...contents(page))
      if (!page.hasMoreBefore) break
      request = { before: page.cursor!, limit: 7 }
    }
    expect(seen).toEqual(Array.from({ length: 10 }, (_, i) => [`q${i + 1}`, `a${i + 1}`]).flat())
  })

  it('reports no older messages for the first page of a short transcript', () => {
    const page = read({ limit: 200 })
    expect(page.messages).toHaveLength(20)
    expect(page.hasMoreBefore).toBe(false)
  })

  it('newer appends do not disturb a cursor held by the reader', () => {
    const first = read({ limit: 4 })
    openSessionWriter(dir, 'app-1', 'run-1').writeTrigger('q11')
    const older = read({ before: first.cursor!, limit: 2 })
    expect(contents(older)).toEqual(['q8', 'a8'])
    expect(older.total).toBe(21)
  })

  it('returns an empty page for a cursor that no longer exists', () => {
    const page = read({ before: 'session-msg-9999' })
    expect(page).toEqual({ messages: [], hasMoreBefore: false, cursor: null, total: 20 })
  })

  it('returns an empty page for a missing file', () => {
    expect(readSessionTranscript(dir, 'app-1', 'nope')).toEqual({
      messages: [],
      hasMoreBefore: false,
      cursor: null,
      total: 0,
    })
  })
})

describe('thoughts on demand', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'halo-transcript-'))
    const writer = openSessionWriter(dir, 'app-1', 'run-1')
    writer.writeTrigger('do it')
    writer.writeEvent(assistant([thinking('plan'), toolUse('t1')], 2))
    writer.writeEvent(toolResult('t1', 3))
    writer.writeEvent(assistant([text('finished')], 4))
    writer.writeTrigger('thanks')
    writer.writeEvent(assistant([text('welcome')], 6))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('lists messages with thoughts:null plus a summary, never the tool output', () => {
    const page = readSessionTranscript(dir, 'app-1', 'run-1')
    const [, work, , plain] = page.messages
    expect(work.thoughts).toBeNull()
    expect(work.thoughtsSummary).toMatchObject({ count: 2, types: { thinking: 1, tool_use: 1 } })
    expect(JSON.stringify(page)).not.toContain('out-t1')
    // A message without a thought process has none to load.
    expect(plain.thoughts).toBeUndefined()
    expect(plain.thoughtsSummary).toBeUndefined()
  })

  it('loads the thought process of one message by id', () => {
    const work = readSessionTranscript(dir, 'app-1', 'run-1').messages[1]
    const thoughts = readSessionMessageThoughts(dir, 'app-1', 'run-1', work.id)
    expect(thoughts.map(t => t.type)).toEqual(['thinking', 'tool_use'])
    expect(thoughts[1].toolResult?.output).toBe('out-t1')
  })

  it('answers with no thoughts for an unknown or thought-less message', () => {
    const page = readSessionTranscript(dir, 'app-1', 'run-1')
    expect(readSessionMessageThoughts(dir, 'app-1', 'run-1', 'session-msg-404')).toEqual([])
    expect(readSessionMessageThoughts(dir, 'app-1', 'run-1', page.messages[0].id)).toEqual([])
  })

  it('leaves the full read unchanged: readSessionMessages still carries thoughts', () => {
    const messages = readSessionMessages(dir, 'app-1', 'run-1')
    expect(messages[1].thoughts).toHaveLength(2)
  })

  it('does not let a page projection strip thoughts from the cached parse', () => {
    readSessionTranscript(dir, 'app-1', 'run-1')
    expect(readSessionMessages(dir, 'app-1', 'run-1')[1].thoughts).toHaveLength(2)
  })
})

describe('provenance', () => {
  it('keeps a mid-turn reminder distinct from a reminder that started a turn on reopen', () => {
    const history = convertEventsToMessages([
      user('question', 1), assistant([toolUse('search')], 2), toolResult('search', 3),
      user('notice', 4, { _source: 'reminder', _metadata: { inputMode: 'live' } }),
      assistant([text('ordinary answer')], 5), result('ordinary answer', 6),
      user('notice', 7, { _source: 'reminder', _metadata: { inputMode: 'turn' } }),
      assistant([text('scheduled answer')], 8), result('scheduled answer', 9),
    ])
    expect(history.filter(message => message.source === 'reminder').map(message => message.metadata?.inputMode)).toEqual(['live', 'turn'])
    expect(history.filter(message => message.role === 'assistant').map(message => message.content)).toContain('ordinary answer')
  })

  it('distinguishes a scheduled reminder from the same words typed by a person', () => {
    const [scheduled, typed] = convertEventsToMessages([user('check', 1, { _source: 'reminder' }), user('check', 2)])
    expect(scheduled).toMatchObject({ role: 'user', source: 'reminder' })
    expect(typed.source).toBeUndefined()
  })

  it('reads an injection as a user message flagged with its source', () => {
    const [, injected] = convertEventsToMessages([user('a', 1), user('and this', 2, { _source: 'injection' })])
    expect(injected).toMatchObject({ role: 'user', source: 'injection', content: 'and this' })
    expect(injected.metadata).toBeUndefined()
  })

  it.each(['cross-conversation', 'cross-conversation-notice', 'team-message'] as const)(
    'reads source %s as a system message',
    source => {
      const [message] = convertEventsToMessages([user('from elsewhere', 1, { _source: source })])
      expect(message).toMatchObject({ role: 'system', source })
    }
  )

  it('carries cross-conversation provenance and drops unknown or mistyped fields', () => {
    const [message] = convertEventsToMessages([
      user('hi', 1, {
        _source: 'cross-conversation',
        _metadata: {
          fromConversationId: 'c-1',
          fromConversationTitle: 'Planning',
          summary: 'sync',
          correlationId: 'corr',
          forwardDepth: 2,
          bogus: 'x',
          teamId: 42,
        },
      }),
    ])
    expect(message.metadata).toEqual({
      fromConversationId: 'c-1',
      fromConversationTitle: 'Planning',
      summary: 'sync',
      correlationId: 'corr',
      forwardDepth: 2,
    })
  })

  it('ignores an unrecognised source and its metadata (an ordinary user turn)', () => {
    const [message] = convertEventsToMessages([
      user('hi', 1, { _source: 'martian', _metadata: { summary: 'x' } }),
    ])
    expect(message.role).toBe('user')
    expect(message.source).toBeUndefined()
    expect(message.metadata).toBeUndefined()
  })

  it('keeps a null member name (system-authored team notice)', () => {
    const [message] = convertEventsToMessages([
      user('turn ended', 1, { _source: 'team-message', _metadata: { teamId: 't', fromMemberName: null } }),
    ])
    expect(message.metadata).toEqual({ teamId: 't', fromMemberName: null })
  })

  it('merges team-origin metadata with provenance on the user record', () => {
    const [message] = convertEventsToMessages([
      user('hi', 1, {
        _teamOrigin: { kind: 'message', correlationId: 'd-1' },
        _source: 'team-message',
        _metadata: { teamName: 'Ops' },
      }),
    ])
    expect(message.metadata).toEqual({ teamTriggerKind: 'message', correlationId: 'd-1', teamName: 'Ops' })
  })

  it('does not leak provenance onto the assistant reply', () => {
    const messages = convertEventsToMessages([
      user('hi', 1, { _source: 'cross-conversation', _metadata: { fromConversationId: 'c' } }),
      assistant([text('ok')], 2),
    ])
    expect(messages[1]).toMatchObject({ role: 'assistant' })
    expect(messages[1].source).toBeUndefined()
    expect(messages[1].metadata).toBeUndefined()
  })

  describe('writer round trip', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'halo-transcript-'))
    })
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
    })

    it('omits retired connection notices without hiding workspace notices or ordinary messages', () => {
      const source = 'workspace-notice'
      const writer = openSessionWriter(dir, 'app-1', 'run-1')
      writer.writeEvent(user('Old connection notice.', 1, { _source: 'environment-notice' }))
      const written = writer.writeTrigger('Context changed.', undefined, undefined, { source })
      writer.writeTrigger('Continue the original task.')
      writer.writeEvent(assistant([text('Continuing.')], 3))

      expect(written).toMatchObject({ inputId: expect.any(String), timestamp: expect.any(String) })
      const messages = readSessionMessages(dir, 'app-1', 'run-1')
      expect(messages.map(message => [message.role, message.source, message.content])).toEqual([
        ['system', source, 'Context changed.'],
        ['user', undefined, 'Continue the original task.'],
        ['assistant', undefined, 'Continuing.'],
      ])
      expect(new Set(messages.map(message => message.id)).size).toBe(3)
      expect(readSessionTranscript(dir, 'app-1', 'run-1', { limit: 3 }).messages).toHaveLength(3)
    })

    it('keeps a team input author in history without changing its user role', () => {
      const writer = openSessionWriter(dir, 'app-1', 'run-1')
      const author = { nodeId: 'node-a', displayName: 'Operator A' }
      writer.writeTrigger('new input', undefined, { kind: 'human_message', correlationId: 'input', author })
      writer.writeTrigger('unsigned remote input', undefined, { kind: 'human_message', correlationId: 'remote', remote: true })
      writer.writeTrigger('old input', undefined, { kind: 'human_message', correlationId: 'legacy' })
      const [input, remote, legacy] = readSessionTranscript(dir, 'app-1', 'run-1', { limit: 10 }).messages
      expect(input).toMatchObject({ role: 'user', metadata: { teamInputAuthor: author } })
      expect(input.metadata?.remoteTeamInput).toBeUndefined()
      expect(remote).toMatchObject({ role: 'user', metadata: { remoteTeamInput: true } })
      expect(remote.metadata?.teamInputAuthor).toBeUndefined()
      expect(legacy.metadata?.teamInputAuthor).toBeUndefined()
      expect(legacy.metadata?.remoteTeamInput).toBeUndefined()
    })

    it('keeps a pasted reminder visible alongside an identical legacy and scheduled reminder', () => {
      const writer = openSessionWriter(dir, 'app-1', 'run-1')
      const example = '[Reminder you set in this conversation on 2026-10-06 10:30 · due 2026-10-06 11:30]\n\nRead the report'
      writer.writeTrigger(example)
      writer.writeTrigger(example, undefined, undefined, { source: 'reminder' })
      writer.writeEvent(user(example, 1, { _isTrigger: true }))
      expect(readSessionMessages(dir, 'app-1', 'run-1').map(message => message.source)).toEqual([undefined, 'reminder', 'reminder'])
    })

    it('persists _source/_metadata and reads them back', () => {
      const writer = openSessionWriter(dir, 'app-1', 'run-1')
      writer.writeTrigger('plain')
      writer.writeTrigger('raw text', undefined, undefined, {
        source: 'cross-conversation',
        metadata: { fromConversationId: 'c-9', fromConversationTitle: 'Other', forwardDepth: 1 },
      })
      writer.writeTrigger('inject', undefined, undefined, { source: 'injection' })

      const messages = readSessionMessages(dir, 'app-1', 'run-1')
      expect(messages.map(m => [m.role, m.source, m.content])).toEqual([
        ['user', undefined, 'plain'],
        ['system', 'cross-conversation', 'raw text'],
        ['user', 'injection', 'inject'],
      ])
      expect(messages[1].metadata).toEqual({
        fromConversationId: 'c-9',
        fromConversationTitle: 'Other',
        forwardDepth: 1,
      })
    })
  })
})

describe('references', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'halo-transcript-refs-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const pointed = [{ id: 'r1', source: { kind: 'path' as const, path: '/tmp/a.pdf', isDirectory: false } }]

  it('round-trips the places a message pointed at, a message of cards alone included', () => {
    const writer = openSessionWriter(dir, 'app-1', 'run-1')
    writer.writeTrigger('', undefined, undefined, undefined, pointed)
    writer.writeTrigger('and why?', undefined, undefined, { source: 'injection' }, pointed)
    writer.writeTrigger('plain')
    const messages = readSessionMessages(dir, 'app-1', 'run-1')
    expect(messages.map(m => [m.content, m.metadata?.references?.length ?? 0, m.source ?? null])).toEqual([
      ['', 1, null],
      ['and why?', 1, 'injection'],
      ['plain', 0, null],
    ])
    expect(messages[0].metadata?.references).toEqual(pointed)
  })

  it('reads references only from trigger records', () => {
    const notTrigger: StoredEvent = { ...user('x', 1), _isTrigger: undefined, _references: pointed }
    expect(convertEventsToMessages([notTrigger])[0].metadata).toBeUndefined()
  })
})

describe('parse cache', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'halo-transcript-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('picks up appended events on the next read', () => {
    const writer = openSessionWriter(dir, 'app-1', 'run-1')
    writer.writeTrigger('one')
    expect(readSessionTranscript(dir, 'app-1', 'run-1').total).toBe(1)
    writer.writeTrigger('two')
    expect(readSessionTranscript(dir, 'app-1', 'run-1').total).toBe(2)
  })

  it('does not serve stale messages after the file is replaced (history cleared)', () => {
    const writer = openSessionWriter(dir, 'app-1', 'run-1')
    writer.writeTrigger('old conversation')
    expect(readSessionMessages(dir, 'app-1', 'run-1')).toHaveLength(1)

    rmSync(join(dir, '.halo', 'apps', 'app-1', 'runs', 'run-1.jsonl'))
    expect(readSessionMessages(dir, 'app-1', 'run-1')).toEqual([])

    openSessionWriter(dir, 'app-1', 'run-1').writeTrigger('new')
    expect(readSessionMessages(dir, 'app-1', 'run-1').map(m => m.content)).toEqual(['new'])
  })

  it('does not hand callers the cached array to mutate', () => {
    openSessionWriter(dir, 'app-1', 'run-1').writeTrigger('one')
    const first = readSessionMessages(dir, 'app-1', 'run-1')
    first.pop()
    expect(readSessionMessages(dir, 'app-1', 'run-1')).toHaveLength(1)
  })

  it('re-reads a file that was rewritten with different content', () => {
    openSessionWriter(dir, 'app-1', 'run-1').writeTrigger('AAAA')
    const path = join(dir, '.halo', 'apps', 'app-1', 'runs', 'run-1.jsonl')
    const before = readSessionMessages(dir, 'app-1', 'run-1')[0].content
    expect(before).toBe('AAAA')
    // Different size => new stamp, regardless of mtime granularity.
    writeFileSync(path, JSON.stringify(user('BBBBBB', 1)) + '\n', 'utf8')
    expect(readSessionMessages(dir, 'app-1', 'run-1')[0].content).toBe('BBBBBB')
  })
})

describe('native turn boundaries with live arrivals', () => {
  const pushed = (n: number): StoredEvent => ({ _ts: ts(n), type: 'push', _pushVia: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'A teammate update' }] } })

  it('does not repeat a final answer when a push arrived just before the native result', () => {
    const messages = convertEventsToMessages([
      user('question', 1), { _ts: ts(2), type: 'system', subtype: 'init' },
      assistant([text('answer')], 3), pushed(4), result('answer', 5),
    ])
    expect(messages.map(message => [message.content, message.source])).toEqual([
      ['question', undefined], ['answer', undefined], ['A teammate update', 'push'],
    ])
  })

  it('keeps live input records while replacing split assistant fragments with a terminal snapshot', () => {
    const messages = convertEventsToMessages([
      user('question', 1), { _ts: ts(2), type: 'system', subtype: 'init' },
      assistant([thinking('before'), toolUse('t1')], 3), pushed(4), toolResult('t1', 5),
      assistant([text('partial')], 6),
      { _ts: ts(7), type: 'turn_snapshot', content: 'partial answer', thoughts: [{ id: 'snapshot-tool', type: 'tool_use', content: '', timestamp: ts(3), toolResult: { output: 'completed', isError: false, timestamp: ts(5) } }], error: 'stopped' },
    ])
    expect(messages.map(message => [message.content, message.source])).toEqual([
      ['question', undefined], ['A teammate update', 'push'], ['partial answer', undefined],
    ])
    expect(messages[2].thoughts).toHaveLength(1)
    expect(messages[2].thoughts?.[0].toolResult?.output).toBe('completed')
  })

  it('keeps the owner\'s addition right after the reply when a terminal snapshot replaces the turn', () => {
    const messages = convertEventsToMessages([
      user('question', 1), { _ts: ts(2), type: 'system', subtype: 'init' },
      assistant([text('first part')], 3),
      user('also do X', 4, { _source: 'injection', _inputId: 'in-1' }),
      { _ts: ts(5), type: 'input_outcome', _inputId: 'in-1', outcome: 'stopped' },
      { _ts: ts(6), type: 'turn_snapshot', content: 'partial answer', thoughts: [], error: 'engine exited' },
    ])
    expect(messages.map(message => [message.content, message.source])).toEqual([
      ['question', undefined], ['partial answer', undefined], ['also do X', 'injection'],
    ])
    expect(messages[2].metadata?.inputOutcome).toBe('stopped')
  })
})

describe('messages read while the turn ran', () => {
  const init = (n: number): StoredEvent => ({ _ts: ts(n), type: 'system', subtype: 'init' })
  const teamLive = (body: string, n: number, extra: Record<string, unknown> = {}): StoredEvent => user(body, n, {
    _teamOrigin: { kind: 'message', correlationId: `corr-${n}` },
    _source: 'team-message',
    _metadata: { teamId: 'team-1', epochId: 'epoch-1', teamName: 'Crew', fromMemberName: 'writer', teamTriggerKind: 'message', inputMode: 'live' },
    ...extra,
  })
  const pushed = (n: number): StoredEvent => ({ _ts: ts(n), type: 'push', _pushVia: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Sent to the chat' }] } })

  it('keeps the reply whole and places a teammate report right after it, naming that reply', () => {
    const messages = convertEventsToMessages([
      user('question', 1), init(2),
      assistant([thinking('plan'), toolUse('t1')], 3), toolResult('t1', 4),
      teamLive('[Arrived while you were working — from writer (teammate)]\n\nreport', 5),
      assistant([toolUse('t2')], 6), toolResult('t2', 7),
      assistant([text('answer')], 8), result('answer', 9),
    ])
    expect(messages.map(message => [message.role, message.content])).toEqual([
      ['user', 'question'],
      ['assistant', 'answer'],
      ['system', '[Arrived while you were working — from writer (teammate)]\n\nreport'],
    ])
    expect(messages[1].thoughts?.filter(thought => thought.type === 'tool_use')).toHaveLength(2)
    expect(messages[2].metadata).toMatchObject({ inputMode: 'live', inputReplyId: messages[1].id, teamTriggerKind: 'message' })
    // The reply still answers what opened the turn.
    expect(messages[1].metadata).toBeUndefined()
  })

  it('anchors each report to the reply segment it arrived in when a push splits the reply', () => {
    const messages = convertEventsToMessages([
      user('question', 1), init(2),
      assistant([text('first part'), toolUse('t1')], 3),
      teamLive('early report', 4), toolResult('t1', 5),
      pushed(6),
      teamLive('late report', 7),
      assistant([text('second part')], 8), result('second part', 9),
    ])
    expect(messages.map(message => message.content)).toEqual([
      'question', 'first part', 'early report', 'Sent to the chat', 'second part', 'late report',
    ])
    expect(messages[2].metadata?.inputReplyId).toBe(messages[1].id)
    expect(messages[5].metadata?.inputReplyId).toBe(messages[4].id)
  })

  it('places a report again after the checkpoint that replaces its segment', () => {
    const messages = convertEventsToMessages([
      user('question', 1), init(2),
      assistant([text('partial'), toolUse('t1')], 3), pushed(4), teamLive('report', 5),
      { _ts: ts(6), type: 'turn_snapshot', content: 'checkpointed answer', thoughts: [], error: 'stopped' },
    ])
    expect(messages.map(message => message.content)).toEqual(['question', 'Sent to the chat', 'checkpointed answer', 'report'])
    expect(messages[3].metadata?.inputReplyId).toBe(messages[2].id)
  })

  it('shows a report on its own when its native turn produced no reply', () => {
    const messages = convertEventsToMessages([
      user('question', 1), init(2), teamLive('report', 3), { _ts: ts(4), type: 'result', is_error: true },
    ])
    expect(messages.map(message => message.content)).toEqual(['question', 'report'])
    expect(messages[1].metadata).not.toHaveProperty('inputReplyId')
  })

  it('keeps an owner addition splitting the reply, as before', () => {
    const messages = convertEventsToMessages([
      user('question', 1), init(2), assistant([text('first'), toolUse('t1')], 3), toolResult('t1', 4),
      user('also this', 5, { _source: 'injection' }), assistant([text('second')], 6), result('second', 7),
    ])
    expect(messages.map(message => message.content)).toEqual(['question', 'first', 'also this', 'second'])
  })

  it('names where the unfinished native turn begins, and nothing once it ended', () => {
    const open = convertEventsToTranscript([
      user('question', 1), init(2), assistant([thinking('plan'), toolUse('t1')], 3), teamLive('report', 4),
    ])
    expect(open.messages.map(message => message.content)).toEqual(['question', '', 'report'])
    expect(open.openTurnFrom).toBe(open.messages[1].id)
    expect(convertEventsToTranscript([user('question', 1), init(2), assistant([text('done')], 3), result('done', 4)]).openTurnFrom).toBeUndefined()
    expect(convertEventsToTranscript([user('question', 1), init(2)]).openTurnFrom).toBeUndefined()
  })

  it('marks a person’s addition a stop left unread, wherever the mark lands', () => {
    const messages = convertEventsToMessages([
      user('question', 1), init(2), assistant([toolUse('t1')], 3),
      user('also this', 4, { _source: 'injection', _inputId: 'input-1' }),
      { _ts: ts(5), type: 'input_outcome', _inputId: 'input-1', outcome: 'stopped' },
      { _ts: ts(6), type: 'input_outcome', _inputId: 'unknown', outcome: 'stopped' },
      result('', 7),
    ])
    expect(messages.find(message => message.content === 'also this')?.metadata).toMatchObject({ inputOutcome: 'stopped' })
    expect(messages.filter(message => message.metadata?.inputOutcome)).toHaveLength(1)
  })
})

describe('reading an unfinished turn', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'halo-transcript-open-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('tells the newest page where the running native turn begins, never an older page', () => {
    const writer = openSessionWriter(dir, 'app-1', 'run-1')
    writer.writeTrigger('earlier')
    writer.writeEvent({ type: 'system', subtype: 'init' })
    writer.writeEvent({ type: 'assistant', message: { role: 'assistant', content: [text('earlier answer')] } })
    writer.writeEvent({ type: 'result', result: 'earlier answer' })
    writer.writeTrigger('question')
    writer.writeEvent({ type: 'system', subtype: 'init' })
    writer.writeEvent({ type: 'assistant', message: { role: 'assistant', content: [thinking('working')] } })

    const newest = readSessionTranscript(dir, 'app-1', 'run-1', {})
    expect(newest.openTurnFrom).toBe(newest.messages[newest.messages.length - 1].id)
    const older = readSessionTranscript(dir, 'app-1', 'run-1', { before: newest.messages[2].id })
    expect(older.openTurnFrom).toBeUndefined()

    writer.writeEvent({ type: 'result', result: '' })
    expect(readSessionTranscript(dir, 'app-1', 'run-1', {}).openTurnFrom).toBeUndefined()
  })
})
