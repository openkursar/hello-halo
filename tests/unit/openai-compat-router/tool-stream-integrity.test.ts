import type { Response as ExpressResponse } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  streamAnthropicPassthrough,
  streamOpenAIChatToAnthropic,
  streamOpenAIResponsesToAnthropic
} from '../../../src/main/openai-compat-router/stream'
import type { AnthropicStreamEvent } from '../../../src/main/openai-compat-router/types'
import { blockLifecycleViolations, parseSSEEvents, toolCallsAtStop } from './messages-stream-contract'

const handlers = {
  chat: streamOpenAIChatToAnthropic,
  responses: streamOpenAIResponsesToAnthropic,
  anthropic: streamAnthropicPassthrough
}
const protocols = ['chat', 'responses', 'anthropic'] as const
type Protocol = typeof protocols[number]
type Call = { id: string; name: string; input: Record<string, unknown> }

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

async function convert(protocol: Protocol, input: unknown[]) {
  const body = input.map(event => typeof event === 'string' ? event : `data: ${JSON.stringify(event)}\n\n`).join('')
  const chunks: string[] = []
  const sink = { write(chunk: unknown) { chunks.push(String(chunk)); return true }, end: vi.fn() }
  await handlers[protocol](new Response(body).body, sink as unknown as ExpressResponse, 'test')
  expect(sink.end).toHaveBeenCalledOnce()
  return parseSSEEvents(chunks) as Array<{ event: string; data: AnthropicStreamEvent }>
}

type Events = Awaited<ReturnType<typeof convert>>

function terminalEvents(events: Events) {
  return events.filter(e => e.event === 'error' || e.event === 'message_stop').map(e => e.event)
}

function expectCalls(events: Events, expected: Call[], context?: string) {
  const ids = events.flatMap(({ data }) => data.type === 'content_block_start' && data.content_block.type === 'tool_use'
    ? [data.content_block.id] : [])
  expect(toolCallsAtStop(events), context).toEqual(expected.map(({ name, input }) => ({ name, input })))
  expect(ids, context).toEqual(expected.map(call => call.id))
  expect(blockLifecycleViolations(events), context).toEqual([])
  expect(terminalEvents(events), context).toEqual(['message_stop'])
}

function expectRejected(events: Events, context?: string) {
  expect(toolCallsAtStop(events), context).toEqual([])
  expect(terminalEvents(events), context).toEqual(['error'])
}

const chat = (...tool_calls: unknown[]) => ({ choices: [{ index: 0, delta: { tool_calls }, finish_reason: null }] })
const finish = { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
const start = (index: number, call: Call, args: string) => ({
  index, id: call.id, type: 'function', function: { name: call.name, arguments: args }
})
const part = (index: number, args: string) => ({ index, function: { arguments: args } })

const first = { id: 'call_a', name: 'lookup', input: { limit: 900 } }
const second = { id: 'call_b', name: 'read', input: { path: 'b.txt' } }

const item = (call: Call) => ({ type: 'function_call', id: `item_${call.id}`, call_id: call.id, name: call.name })
const added = (output_index: number, call: Call) => ({ type: 'response.output_item.added', output_index, item: item(call) })
const delta = (output_index: number, call: Call, value: string) => ({
  type: 'response.function_call_arguments.delta', output_index, item_id: item(call).id, delta: value
})
const argsDone = (output_index: number, call: Call, args: string) => ({
  type: 'response.function_call_arguments.done', output_index, item_id: item(call).id, arguments: args
})
const done = (output_index: number, call: Call, args?: string) => ({
  type: 'response.output_item.done', output_index, item: { ...item(call), arguments: args }
})
const completed = { type: 'response.completed', response: { status: 'completed' } }
const snapshot = (...calls: Call[]) => ({
  type: 'response.completed',
  response: { status: 'completed', output: calls.map(call => ({ ...item(call), arguments: JSON.stringify(call.input) })) }
})

function anthropic(calls: Call[], parts: string[][], inline = false) {
  return [
    { type: 'message_start', message: { id: 'msg_test', model: 'test' } },
    ...calls.flatMap(({ id, name, input }, index) => [
      { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: inline ? input : {} } },
      ...parts[index].map(partial_json => ({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })),
      { type: 'content_block_stop', index }
    ]),
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } },
    { type: 'message_stop' }
  ]
}

function fragmented(protocol: Protocol, calls: Call[], width: number) {
  const inputs = calls.map(call => JSON.stringify(call.input))
  const parts = inputs.map(json => Array.from({ length: Math.ceil(json.length / width) },
    (_, i) => json.slice(i * width, (i + 1) * width)))
  if (protocol === 'anthropic') return anthropic(calls, parts)

  const events: unknown[] = protocol === 'chat'
    ? [chat(...calls.map((call, i) => start(i, call, '')))]
    : calls.map((call, i) => added(i, call))
  const rounds = Math.max(...parts.map(p => p.length))
  for (let round = 0; round < rounds; round++) {
    const active = parts.flatMap((p, i) => round < p.length ? [i] : [])
    if (round % 2) active.reverse()
    if (protocol === 'chat') events.push(chat(...active.map(i => part(i, parts[i][round]))))
    else events.push(...active.map(i => delta(i, calls[i], parts[i][round])))
  }
  if (protocol === 'chat') return [...events, finish]
  for (let i = calls.length - 1; i >= 0; i--) {
    events.push(argsDone(i, calls[i], inputs[i]), done(i, calls[i], inputs[i]))
  }
  return [...events, snapshot(...calls)]
}

it.each(protocols)('%s delivers each original call exactly once across JSON fragment boundaries', async protocol => {
  const calls = [
    { id: 'call_special', name: 'lookup', input: { query: '中🙂"\\\n\t\u0000{}', filters: [true, null, { tag: 'a  b' }] } },
    second, first
  ]
  for (const width of [1, 2, 5, 13, 64]) {
    expectCalls(await convert(protocol, fragmented(protocol, calls, width)), calls, `fragment width=${width}`)
  }
})

it.each(protocols)('%s never executes the same call ID twice under different indices', async protocol => {
  const events = await convert(protocol, fragmented(protocol, [first, first], 5))
  const calls = toolCallsAtStop(events)
  expect(calls.length).toBeLessThanOrEqual(1)
  if (calls.length) expect(calls).toEqual([{ name: first.name, input: first.input }])
  if (terminalEvents(events).includes('message_stop')) expectCalls(events, [first])
  else expect(terminalEvents(events)).toEqual(['error'])
})

describe('completion at the end of the transport', () => {
  const line = (event: unknown) => `data: ${JSON.stringify(event)}`
  const input = JSON.stringify(second.input)
  const prefix = (protocol: Protocol, args: string) => {
    if (protocol === 'chat') return [chat(start(0, second, args))]
    if (protocol === 'responses') return [added(0, second), delta(0, second, args)]
    return anthropic([second], [[args]]).slice(0, 3)
  }

  function expectNormalStop(events: Events, args: string) {
    if (args) return expectCalls(events, [second])
    expect(events.find(e => e.event === 'content_block_start')?.data).toMatchObject({
      content_block: { type: 'tool_use', id: second.id, name: second.name, input: {} },
    })
    expect(events.filter(e => e.event === 'content_block_delta')).toHaveLength(0)
    expect(events.filter(e => e.event === 'content_block_stop')).toHaveLength(1)
    expect(blockLifecycleViolations(events)).toEqual([])
    expect(terminalEvents(events)).toEqual(['message_stop'])
  }

  it.each(protocols)('%s cannot create input from an unterminated DONE', async protocol => {
    const tail = 'data: [DONE]'
    for (const args of ['', input.slice(0, -1)]) {
      expectRejected(await convert(protocol, [...prefix(protocol, args), tail]))
      for (const ending of ['\n', '\r', '\r\n', '\n\n']) {
        expectNormalStop(await convert(protocol, [...prefix(protocol, args), tail + ending]), args)
      }
    }
    expectCalls(await convert(protocol, [...prefix(protocol, input), tail]), [second])
    expectCalls(await convert(protocol, [...prefix(protocol, '{}'), tail]), [{ ...second, input: {} }])
  })

  it.each([
    ['chat', finish], ['responses', completed], ['anthropic', { type: 'message_stop' }],
    ['anthropic', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }],
  ] as const)('%s needs a real stop before repairing arguments, not just a parsed last line (%#)', async (protocol, end) => {
    for (const args of ['', input.slice(0, -1)]) {
      const head = prefix(protocol, args)
      expectRejected(await convert(protocol, [...head, line(end)]))
      expectNormalStop(await convert(protocol, [...head, end, 'data: [DONE]']), args)
    }
    expectCalls(await convert(protocol, [...prefix(protocol, input), line(end)]), [second])
  })

  it('applies the same rule when the unterminated event carries the call itself', async () => {
    const args = input.slice(0, -1)
    const partial = { choices: [{ ...chat(start(0, second, args)).choices[0], finish_reason: 'tool_calls' }] }
    expectRejected(await convert('chat', [line(partial)]))
    expectRejected(await convert('responses', [line({ ...completed, response: { output: [done(0, second, args).item] } })]))
    expectCalls(await convert('responses', [line(snapshot(second))]), [second])
    expectCalls(await convert('chat', [chat(start(0, second, args)), finish, line({ choices: [], usage: { completion_tokens: 4 } })]), [second])
  })
})

describe('Chat Completions tool delivery', () => {
  it('preserves the original calls across generated partitions, packing and interleaving', async () => {
    for (let seed = 1; seed <= 128; seed++) {
      let state = seed
      const pick = (n: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return state % n
      }
      const calls = [first, second, { id: 'c', name: 'send', input: { text: `A\\B\n\"界🙂 ${seed}`, items: [null, false, seed] } }]
      const pending = calls.map((call, index) => ({ index, rest: JSON.stringify(call.input) }))
      const events = [chat(...calls.map((call, i) => start(i, call, '')))]
      while (pending.length) {
        const parts = []
        const count = 1 + pick(6)
        for (let i = 0; i < count && pending.length; i++) {
          const slot = pick(pending.length)
          const call = pending[slot]
          const end = 1 + pick(9)
          parts.push(part(call.index, call.rest.slice(0, end)))
          call.rest = call.rest.slice(end)
          if (!call.rest) pending.splice(slot, 1)
        }
        events.push(chat(...parts))
      }
      expectCalls(await convert('chat', [...events, finish]), calls, `seed=${seed}`)
    }
  })

  it('reports the damaged event once without copying any arguments into logs', async () => {
    const output = await convert('chat', [chat(start(0, second, '{"path":"private-marker')), 'data: BROKEN\n\n', chat(part(0, '"}')), finish])
    expectRejected(output)
    expect(console.warn).toHaveBeenCalledOnce()
    const warning = vi.mocked(console.warn).mock.calls.flat().join(' ')
    expect(warning).toContain('reason=invalid_json')
    expect(warning).not.toMatch(/private-marker|BROKEN/)
  })

  it('does not send a completion marker after a failed downstream delta write', async () => {
    const output: string[] = []
    const destroy = vi.fn()
    const sink = { write(chunk: string) {
      if (chunk.includes('input_json_delta')) throw new Error('lost write')
      output.push(chunk)
      return true
    }, end() {}, destroy }
    const body = [chat(start(0, first, '{"limit":900}')), finish].map(value => `data: ${JSON.stringify(value)}\n\n`).join('')
    await handlers.chat(new Response(body).body, sink as unknown as ExpressResponse, 'test')
    expect(destroy).toHaveBeenCalledOnce()
    expect(output.join('')).not.toMatch(/content_block_stop|message_stop/)
  })

  it.each([
    'event: error\ndata: {"type":"error","message":"failed"}\n\n',
    'event: error\ndata: {"message":"failed"}\n\n',
    'data: {"choices":BROKEN}\n\n',
    chat({ index: 0, function: { arguments: {} } }),
    chat({ index: 0, function: true })
  ])('never joins parts across a failed frame or a different representation (%#)', async bad => {
    expectRejected(await convert('chat', [chat(start(0, second, '{"path":"a')), bad, chat(part(0, 'b"}')), finish]))
  })

  it('does not drop a malformed unnumbered fragment or turn it into an empty input', async () => {
    for (const fragment of ['00', 42, true, [], null]) {
      expectRejected(await convert('chat', [chat(start(0, first, '')), chat(fragment), finish]))
      expectRejected(await convert('chat', [chat(start(0, first, '{"limit":9')), chat(fragment), chat(part(0, '}')), finish]))
    }
  })

  it('distinguishes absent or empty function type markers from invalid call types', async () => {
    const call = start(0, first, JSON.stringify(first.input))
    for (const type of [undefined, null, '', 'function']) {
      expectCalls(await convert('chat', [chat({ ...call, type }), finish]), [first])
    }
    for (const type of [0, false, 'custom']) {
      expectRejected(await convert('chat', [chat({ ...call, type }), finish]))
    }
  })

  it('keeps a standalone object argument when the gateway sends no strings', async () => {
    expectCalls(await convert('chat', [chat({ ...start(0, first, ''), function: { name: first.name, arguments: first.input } }), finish]), [first])
  })

  it('keeps every same-index fragment even when dropping one would leave valid JSON', async () => {
    const json = JSON.stringify(first.input)
    for (let cut = json.indexOf('9') + 1; cut < json.length - 1; cut++) {
      const events = await convert('chat', [
        chat(start(0, first, json.slice(0, cut)), part(0, json.slice(cut, -1))),
        chat(part(0, '}')), finish
      ])
      expectCalls(events, [first], `split at ${cut}`)
    }
  })

  it('ends at the explicit terminator without waiting for a provider to close its socket', async () => {
    const cancelled = vi.fn()
    const source = new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from(`data: ${JSON.stringify(chat(start(0, first, '{"limit":900}')))}\n\ndata: [DONE]\n\n`))
    }, cancel: cancelled })
    const sink = { write: vi.fn(() => true), end: vi.fn() }
    await handlers.chat(source, sink as unknown as ExpressResponse, 'test')
    expect(cancelled).toHaveBeenCalledOnce()
    expect(source.locked).toBe(false)
    expect(sink.end).toHaveBeenCalledOnce()
  })

  it('does not hold a completed answer open while the upstream is still cancelling', async () => {
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const source = new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')) },
      cancel: () => pending,
    })
    const sink = { write: () => true, end: vi.fn() }
    const processing = handlers.chat(source, sink as unknown as ExpressResponse, 'test')
    try {
      await vi.waitFor(() => expect(sink.end).toHaveBeenCalledOnce(), { timeout: 500 })
      expect(source.locked).toBe(false)
    } finally {
      finish()
      await processing
    }
  })

  it('tolerates an empty content array, a string choice index and a placeholder finish reason', async () => {
    const intro = { choices: [{ index: '0', delta: { role: 'assistant' }, finish_reason: 'null' }] }
    const entry = { content: [], tool_calls: [start(0, first, JSON.stringify(first.input))] }
    expectCalls(await convert('chat', [intro, { choices: [{ index: '0', delta: entry, finish_reason: 'tool_calls' }] }]), [first])
  })

  it('keeps complete calls with independent IDs and no positions, even for the same tool', async () => {
    const calls = ['Paris', 'Tokyo'].map(city => ({ id: `call_${city}`, name: 'weather', input: { city } }))
    const events = calls.map(({ id, name, input }) => chat({ id, function: { name, arguments: JSON.stringify(input) } }))
    expectCalls(await convert('chat', [...events, { choices: [{ delta: {}, finish_reason: 'stop' }] }]), calls)
  })

  it('pairs unnumbered argument arrays with the corresponding tool headers', async () => {
    const calls = [first, second]
    const headers = calls.map(({ id, name }) => ({ id, function: { name, arguments: '' } }))
    const args = calls.map(({ input }) => ({ function: { arguments: JSON.stringify(input) } }))
    expectCalls(await convert('chat', [chat(...headers), chat(...args), finish]), calls)
  })

  it('uses IDs before array position when interleaved fragments arrive out of order', async () => {
    const headers = [first, second].map(({ id, name }) => ({ id, function: { name, arguments: '{' } }))
    const tails = [second, first].map(({ id, input }) => ({ id, function: { arguments: JSON.stringify(input).slice(1) } }))
    expectCalls(await convert('chat', [chat(...headers), chat(...tails), finish]), [first, second])
  })

  describe('mixed parallel tool fragments', () => {
    const calls = ['west', 'east'].map((id, i) => ({ id, name: 'record', input: { batch: i ? 42 : 17 } }))
    const [west, east] = calls.map(({ id, name }) => ({ id, function: { name, arguments: '' } }))
    const [westArgs, eastArgs] = calls.map(({ input }) => ({ function: { arguments: JSON.stringify(input) } }))

    it('reserves the named call even when the anonymous argument came first', async () => {
      for (const tails of [[{ id: east.id, ...eastArgs }, westArgs], [eastArgs, { id: west.id, ...westArgs }]]) {
        expectCalls(await convert('chat', [chat(west, east), chat(...tails), finish]), calls)
      }
    })

    it('keeps an echoed empty header separate from the other input until its own input arrives', async () => {
      for (const tail of [eastArgs, { id: east.id, ...eastArgs }]) {
        expectCalls(await convert('chat', [chat(west, east), chat(east, westArgs), chat(tail), finish]), calls)
      }
    })

    it('folds repeated fragments of one ID in order without consuming another slot', async () => {
      const parts = chat({ id: east.id, function: { arguments: '{"batch":4' } }, westArgs, { id: east.id, function: { arguments: '2}' } })
      expectCalls(await convert('chat', [chat(west, east), parts, finish]), calls)
    })

    it('respects sparse explicit indices and the original order of aligned anonymous inputs', async () => {
      const headers = chat({ index: 1, ...west }, { index: 9, ...east })
      for (const tails of [chat(westArgs, eastArgs), chat({ index: 9, ...eastArgs }, westArgs), chat(eastArgs, { index: 1, ...westArgs })]) {
        expectCalls(await convert('chat', [headers, tails, finish]), calls)
      }
    })

    it('pairs a late ID with the remaining unnamed slot rather than starting a third call', async () => {
      for (const headers of [chat({ index: 8, function: west.function }, east), chat({ function: west.function }, { index: 0, ...east })]) {
        expectCalls(await convert('chat', [headers, chat({ id: east.id, ...eastArgs }, { id: west.id, ...westArgs }), finish]), calls)
      }
    })

    it('does not infer a full correspondence from a repeated ID or a reordered row with two unknowns', async () => {
      const headers = chat(west, east, { ...west, id: 'north' })
      for (const tails of [chat(east, westArgs, east), chat(east, westArgs, eastArgs), chat({ index: 0, id: east.id }, westArgs)]) {
        expectRejected(await convert('chat', [headers, tails, finish]))
      }
    })
  })

  it('continues the one unfinished call when its neighbor has finished', async () => {
    const headers = [first, second].map(({ id, name }) => ({ id, function: { name } }))
    const values = chat({ function: { arguments: JSON.stringify(first.input) } }, { function: { arguments: '{' } })
    const tail = chat({ function: { arguments: JSON.stringify(second.input).slice(1) } })
    expectCalls(await convert('chat', [chat(...headers), values, tail, finish]), [first, second])
  })

  it('does not silently attach an unlabelled single fragment to either of two incomplete commands', async () => {
    const headers = [first, second].map(({ id, name }) => ({ id, function: { name, arguments: '{' } }))
    expectRejected(await convert('chat', [chat(...headers), chat({ function: { arguments: '"limit":900}' } }), finish]))
  })

  it('preserves both calls when an index recurs after another call in the same event', async () => {
    const events = await convert('chat', [
      chat(start(0, first, ''), start(1, second, ''), part(0, JSON.stringify(first.input)), part(1, JSON.stringify(second.input))),
      finish
    ])
    expectCalls(events, [first, second])
  })

  it('uses the supplied identity when the first arguments arrive before it', async () => {
    expectCalls(await convert('chat', [chat(part(0, '{')), chat(start(0, first, '"limit":900}')), finish]), [first])
  })

  it.each([
    ['id', { ...first, id: second.id }],
    ['name', { ...first, name: second.name }],
    ['id and name', second]
  ] as const)('rejects a change of %s instead of merging two calls into one', async (_field, changed) => {
    expectRejected(await convert('chat', [chat(start(0, first, '{')), chat(start(0, changed, '"path":"b.txt"}')), finish]))
  })

  it.each([
    { content: 'Next', tool_calls: [start(0, second, '')] },
    { annotations: [{ type: 'url_citation' }], tool_calls: [part(0, '{}')] },
    { tool_calls: [start(1, second, '{}'), part(0, '{}')] },
    { tool_calls: [part(0, '{}'), start(1, second, '{}')] },
    { content: 'Next', tool_calls: [start(1, first, '{}')] },
    { content: 'Next', tool_calls: [start(1, second, '{}'), start(2, second, '{}')] },
  ])('checks the whole new event before closing an earlier tool (%#)', async change => {
    expectRejected(await convert('chat', [chat(start(0, first, JSON.stringify(first.input))), { choices: [{ delta: change }] }, finish]))
  })

  it('applies a final fragment before switching to the text in the same event', async () => {
    expectCalls(await convert('chat', [chat(start(0, first, '{"limit":9')), {
      choices: [{ delta: { content: 'Next', tool_calls: [start(1, second, JSON.stringify(second.input)), part(0, '00}')] } }]
    }, finish]), [first, second])
  })

  it.each([['length', 'max_tokens'], ['content_filter', 'stop_sequence']])('preserves %s if only later usage is damaged', async (finish_reason, expected) => {
    const tail = 'data: {"choices":[],"usage":\n\n'
    const end = { choices: [{ delta: {}, finish_reason }] }
    const valid = await convert('chat', [{ choices: [{ delta: { content: 'Visible' } }] }, end, tail])
    expectCalls(valid, [])
    expect(valid.find(frame => frame.event === 'message_delta')?.data).toMatchObject({ delta: { stop_reason: expected } })
    expectRejected(await convert('chat', [chat(start(0, first, '{"limit":9')), end, tail]))
    expectRejected(await convert('chat', [chat(start(0, first, '{}')), end, chat(part(0, '{}'))]))
  })

  it('keeps completed text and a complete tool when the accounting tail is damaged', async () => {
    const tail = 'data: {"choices":[],"usage":{"completion_tokens":\n\n'
    const text = { choices: [{ delta: { content: 'Original answer' }, finish_reason: 'stop' }] }
    const answer = await convert('chat', [text, tail])
    expectCalls(answer, [])
    expect(JSON.stringify(answer)).toContain('Original answer')
    const call = chat(start(0, first, JSON.stringify(first.input)))
    expectCalls(await convert('chat', [call, finish, tail]), [first])
    expectRejected(await convert('chat', [call, tail, finish]))
    expectRejected(await convert('chat', [call, finish, chat(part(0, '{}'))]))
    expectRejected(await convert('chat', [chat(start(0, first, '{"limit":9')), finish, tail]))
  })

  it('detects a conflict within an event before a following call can commit its predecessor', async () => {
    expectRejected(await convert('chat', [
      chat(start(0, first, JSON.stringify(first.input)), start(1, second, JSON.stringify(second.input)), part(0, '{}')),
      finish
    ]))
  })
})

describe('Responses tool delivery', () => {
  const json = JSON.stringify(first.input)

  const limited = { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }
  const opened = { ...added(0, first), item: { ...item(first), status: 'in_progress', arguments: json } }

  it.each([
    [], ['data: [DONE]\n\n'], [limited], [{ type: 'response.cancelled' }],
    [{ type: 'response.done', response: { status: 'cancelled' } }],
    [{ ...limited, response: { ...limited.response, output: [opened.item] } }],
    [{ ...limited, response: { ...limited.response, output: [{ ...item(first), arguments: '{"limit":9}', status: 'completed' }] } }],
  ].map(tail => ({ tail })))('does not infer success for an unconfirmed Responses item (%#)', async ({ tail }) => {
    expectRejected(await convert('responses', [opened, ...tail]))
  })

  it('fills just the missing text suffix on the same part, retaining complete or different deltas as delivered', async () => {
    const events = await convert('responses', [
      ...['Start.', 'Finish.', 'Keep.'].flatMap((text, i) => {
        const part = { output_index: i * 2, content_index: 0, item_id: `m${i}` }
        const prefix = i ? text : 'Sta'
        return [
          { ...part, type: 'response.output_text.delta', delta: prefix },
          { ...part, type: 'response.output_text.done', text: i === 2 ? 'Other.' : text },
          { ...part, type: 'response.output_text.done', text },
        ]
      }), completed,
    ])
    expectCalls(events, [])
    expect(events.flatMap(({ data }) => data.type === 'content_block_delta' && data.delta.type === 'text_delta' ? [data.delta.text] : [])).toEqual(['Sta', 'rt.', 'Finish.', 'Keep.'])
  })

  it.each([false, true])('completes interleaved text on the correct side of a tool (part events: %s)', async partEvents => {
    const delta = (output_index: number, content_index: number, delta: string) => ({ type: 'response.output_text.delta', output_index, content_index, delta })
    const end = (output_index: number, content_index: number, text: string) => ({ type: 'response.output_text.done', output_index, content_index, text })
    const events = await convert('responses', [
      done(1, first, json), delta(2, 0, 'Pa'), end(2, 0, 'Paris'),
      delta(0, 0, 'A'), delta(0, 1, 'B'), end(0, 0, 'A1'),
      ...(partEvents ? [{ type: 'response.content_part.done', output_index: 0, content_index: 0, part: { type: 'output_text', text: 'A1' } }] : []),
      end(0, 1, 'B2'), completed,
    ])
    expectCalls(events, [first])
    const order = events.map(({ data }) => {
      if (data.type === 'content_block_start' && data.content_block.type === 'tool_use') return '[tool]'
      if (data.type === 'content_block_delta' && data.delta.type === 'text_delta') return data.delta.text
      return ''
    })
    expect(order.join('')).toBe('AB12[tool]Paris')
  })

  it('matches interleaved reasoning snapshots to their own output, including a missing suffix', async () => {
    const part = (output_index: number, delta: string) => ({ type: 'response.reasoning_summary_text.delta', output_index, delta })
    const end = (output_index: number, text: string) => ({
      type: 'response.output_item.done', output_index, item: { type: 'reasoning', summary: [{ type: 'summary_text', text }] },
    })
    const events = await convert('responses', [part(0, 'Left.'), part(1, 'Right'), end(0, 'Left.'), end(1, 'Right.'), completed])
    expectCalls(events, [])
    const thinking = events.flatMap(({ data }) => data.type === 'content_block_delta' && data.delta.type === 'thinking_delta' ? [data.delta.thinking] : [])
    expect(thinking.join('')).toBe('Left.Right.')
  })

  it('does not echo already streamed summary parts when the final item lists them in order', async () => {
    const part = (summary_index: number, delta: string) => ({ type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index, delta })
    const summary = ['First.', 'Second.'].map(text => ({ type: 'summary_text', text }))
    const end = { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'r', summary } }
    const events = await convert('responses', [part(1, 'Second.'), part(0, 'First'), end, end, completed])
    expectCalls(events, [])
    const thinking = events.flatMap(({ data }) => data.type === 'content_block_delta' && data.delta.type === 'thinking_delta' ? [data.delta.thinking] : [])
    expect(thinking.join('')).toBe('Second.First.')
  })

  it('keeps only new text when a gateway packs numbered summary parts into one growing snapshot', async () => {
    const part = (summary_index: number, delta: string) => ({ type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index, delta })
    const end = (text: string) => ({
      type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', summary: [{ type: 'summary_text', text }] },
    })
    const events = await convert('responses', [part(0, 'One.'), part(1, 'Two.'), end('One.Two.'), end('One.Two.Three.'), completed])
    expectCalls(events, [])
    const thinking = events.flatMap(({ data }) => data.type === 'content_block_delta' && data.delta.type === 'thinking_delta' ? [data.delta.thinking] : [])
    expect(thinking.join('')).toBe('One.Two.Three.')
  })

  it('does not repeat a reasoning summary when its completed item echoes the streamed text', async () => {
    const end = { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'r2', summary: [{ type: 'summary_text', text: 'Check.' }] } }
    const part = { type: 'response.reasoning_summary_text.delta', item_id: 'r1', output_index: 0, delta: 'Check.' }
    for (const prefix of [[], [part]]) {
      const events = await convert('responses', [...prefix, end, completed])
      expectCalls(events, [])
      expect(events.flatMap(({ data }) => data.type === 'content_block_delta' && data.delta.type === 'thinking_delta' ? [data.delta.thinking] : [])).toEqual(['Check.'])
    }
  })

  it('accepts rotating non-tool IDs without allowing any of them to identify a different slot or a tool', async () => {
    const content = [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'r0' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: 'r1', delta: 'Check.' },
      { type: 'response.output_text.delta', output_index: 1, item_id: 'm0', delta: 'Hello' },
      { type: 'response.output_text.delta', output_index: 1, item_id: 'm1', delta: ' world' },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'm2' } },
    ]
    const result = await convert('responses', [...content, completed])
    expectCalls(result, [])
    expect(result.flatMap(({ data }) => data.type === 'content_block_delta' ? [data.delta] : [])).toEqual([
      { type: 'thinking_delta', thinking: 'Check.' }, { type: 'text_delta', text: 'Hello' }, { type: 'text_delta', text: ' world' },
    ])
    for (const id of ['r0', 'r1', 'm0', 'm1', 'm2']) {
      const tool = done(2, first, json)
      tool.item.id = id
      expectRejected(await convert('responses', [...content, tool, completed]))
    }
    expectRejected(await convert('responses', [...content, done(1, first, json), completed]))
  })

  it.each([
    'response.output_text.delta', 'response.output_text.done', 'response.content_part.added', 'response.content_part.done',
    'response.reasoning_summary_text.delta', 'response.output_item.added', 'response.output_item.done',
  ])('keeps an unpositioned %s ID out of tool calls without reserving an output position', async type => {
    const id = item(first).id
    const text = { type, item_id: id, item: { type: 'message', id }, content_index: 0, delta: 'Hello' }
    expectRejected(await convert('responses', [text, done(0, first, json), snapshot(first)]))
    expectRejected(await convert('responses', [text, snapshot(first)]))
    expectRejected(await convert('responses', [text, added(1, first), done(1, first, json), completed]))
    expectCalls(await convert('responses', [text, done(0, second, JSON.stringify(second.input)), completed]), [second])
    const output = [{ type: 'message', id }, done(1, second, JSON.stringify(second.input)).item]
    expectCalls(await convert('responses', [text, { type: 'response.completed', response: { output } }]), [second])
  })

  it.each([true, false])('retains early aliases across a long rotation (positioned: %s)', async positioned => {
    const content = Array.from({ length: 2048 }, (_, i) => ({
      type: 'response.output_text.delta', output_index: positioned ? 0 : undefined,
      item_id: i === 23 ? item(first).id : `part-${i}`, delta: 'x',
    }))
    const valid = await convert('responses', [...content, done(1, second, JSON.stringify(second.input)), completed])
    expectCalls(valid, [second])
    expect(valid.filter(e => e.data.type === 'content_block_delta' && e.data.delta.type === 'text_delta')).toHaveLength(content.length)
    expectRejected(await convert('responses', [...content, done(1, first, json), completed]))
    if (positioned) expectRejected(await convert('responses', [...content, { ...content[23], output_index: 1 }, completed]))
  })

  it('does not align compacted text-only summaries by array position when output slots were skipped', async () => {
    const output = [{ type: 'message', id: 'before' }, { type: 'message', id: 'after' }]
    const events = await convert('responses', [
      { type: 'response.output_text.delta', item_id: 'before', output_index: 0, delta: 'Before' },
      { type: 'response.output_text.delta', item_id: 'after', output_index: 2, delta: 'After' },
      { type: 'response.completed', response: { status: 'completed', output } },
    ])
    expectCalls(events, [])
    expect(events.filter(e => e.event === 'content_block_delta').map(e => e.data)).toMatchObject([
      { delta: { type: 'text_delta', text: 'Before' } },
      { delta: { type: 'text_delta', text: 'After' } },
    ])
  })

  it('accepts an empty success summary only for independently confirmed, complete tools', async () => {
    const empty = snapshot()
    const confirmed = done(0, first, json)
    expectCalls(await convert('responses', [opened, confirmed, empty]), [first])
    expectCalls(await convert('responses', [added(0, first), added(1, second), done(1, second, JSON.stringify(second.input)), confirmed, empty]), [first, second])
    expectRejected(await convert('responses', [opened, empty]))
    expectRejected(await convert('responses', [added(0, first), argsDone(0, first, json), empty]))
    expectRejected(await convert('responses', [added(0, first), done(0, first, '{"path":"x"'), empty]))
    expectRejected(await convert('responses', [added(0, first), added(1, second), confirmed, empty]))
    const conflict = await convert('responses', [confirmed, snapshot(second)])
    expect(terminalEvents(conflict)).toEqual(['error'])
    expect(toolCallsAtStop(conflict)).toEqual([{ name: first.name, input: first.input }])
  })

  it('accepts only an explicit success event when an empty summary omits status', async () => {
    const empty = { type: 'response.completed', response: { output: [] } }
    const confirmed = done(0, first, json)
    expectCalls(await convert('responses', [opened, confirmed, empty]), [first])
    expectCalls(await convert('responses', [done(1, second, JSON.stringify(second.input)), confirmed,
      'event: response.completed\ndata: {"response":{"output":[]}}\n\n']), [first, second])
    for (const last of [
      { ...empty, type: 'done' }, { ...empty, type: 'response.done' }, { ...empty, type: 'response.incomplete' },
      ...[null, '', 'in_progress', 'failed', 'cancelled', 'incomplete'].map(status => ({ ...empty, response: { status, output: [] } })),
      { ...empty, response: { output: [], incomplete_details: { reason: 'max_output_tokens' } } },
      { ...empty, response: { output: [{ type: 'message' }] } },
    ]) expect(terminalEvents(await convert('responses', [confirmed, last]))).toEqual(['error'])
    expectRejected(await convert('responses', [opened, empty]))
    expectRejected(await convert('responses', [added(0, first), argsDone(0, first, json), empty]))
    expectRejected(await convert('responses', [added(0, first), done(0, first, '{"path":"x"'), empty]))
    expectRejected(await convert('responses', [added(0, first), done(1, second, JSON.stringify(second.input)), empty]))
  })

  it('keeps only reported counts when the first Responses event is a failure', async () => {
    const response = { status: 'failed', error: { message: 'Stopped' } }
    const usage = { input_tokens: 110, input_tokens_details: { cached_tokens: 8 }, output_tokens: 31 }
    const events = await convert('responses', [{ type: 'response.failed', response: { ...response, usage } }])
    expectRejected(events)
    expect(events.find(e => e.event === 'message_delta')?.data).toMatchObject({
      delta: { stop_reason: null }, usage: { input_tokens: 102, cache_read_input_tokens: 8, output_tokens: 31 },
    })
    const none = await convert('responses', [{ type: 'response.failed', response }])
    expect(none.map(e => e.event)).toEqual(['error'])
  })

  it('checks the limit snapshot even when the entire initial input came in deltas', async () => {
    const input = [added(0, first), delta(0, first, '{"limit":9}')]
    const finish = { ...limited, response: { ...limited.response, output: [{ ...item(first), status: 'completed', arguments: json }] } }
    expectRejected(await convert('responses', [...input, finish]))
    expectCalls(await convert('responses', [opened, finish]), [first])
    expectCalls(await convert('responses', [opened, done(0, first, json), limited]), [first])
  })

  it.each(['response.output_item.added', 'response.output_item.done', 'response.output_text.delta'])('does not replace a known non-tool slot after %s', async type => {
    const id = item(first).id
    const text = { type, output_index: 0, item_id: id, item: { id, type: 'message' }, delta: 'Reply' }
    expectRejected(await convert('responses', [text, snapshot(first)]))
    expectRejected(await convert('responses', [text, done(0, first, json), completed]))
  })

  it.each(['snapshot', 'done', 'added'])('keeps the original output order when a lower index is missing until %s', async source => {
    const early = done(1, second, JSON.stringify(second.input))
    const events = source === 'snapshot' ? [early, snapshot(first, second)] : source === 'done'
      ? [early, done(0, first, json), completed]
      : [added(1, second), delta(1, second, JSON.stringify(second.input)), early, added(0, first), done(0, first, json), completed]
    expectCalls(await convert('responses', events), [first, second])
  })

  it('streams a late predecessor immediately and releases the queued call as soon as the text ends', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const source = new ReadableStream<Uint8Array>({ start(stream) { controller = stream } })
    const chunks: string[] = []
    const sink = { write(chunk: string) { chunks.push(chunk); return true }, end() {} }
    const send = (data: unknown) => controller.enqueue(Buffer.from(`data: ${JSON.stringify(data)}\n\n`))
    const processing = handlers.responses(source, sink as unknown as ExpressResponse, 'test')
    try {
      send(done(1, first, json))
      send({ type: 'response.output_text.delta', output_index: 0, delta: 'Before' })
      await vi.waitFor(() => expect(chunks.join('')).toContain('Before'))
      expect(chunks.join('')).not.toContain('tool_use')
      send({ type: 'response.output_text.done', output_index: 0 })
      await vi.waitFor(() => expect(chunks.filter(s => s.startsWith('event: content_block_stop'))).toHaveLength(2))
      expect(chunks.join('')).toContain(first.id)
      expect(chunks.join('')).not.toContain('message_stop')
      send(completed)
    } finally {
      controller.close()
      await processing
    }
  })

  it('keeps output order for every subset and arrival order of three early completions', async () => {
    const calls = [first, second, { ...first, id: 'call_c', input: { limit: 17 } }]
    const check = async (order: number[]) => {
      const early = order.map(index => done(index, calls[index], JSON.stringify(calls[index].input)))
      expectCalls(await convert('responses', [...early, snapshot(...calls)]), calls, `order=${order}`)
      for (const index of calls.keys()) if (!order.includes(index)) await check([...order, index])
    }
    await check([])
  })

  it('retains non-tool slots and does not repeat independently delivered calls', async () => {
    const text = { id: 'msg_a', type: 'message' }
    const tool = done(1, first, json)
    const output = [text, tool.item]
    expectCalls(await convert('responses', [{ type: 'response.output_item.added', output_index: 0, item: text }, tool,
      { type: 'response.completed', response: { status: 'completed', output } }]), [first])
  })

  it('does not release a buffered completion when a snapshot fills an earlier gap but contradicts the call', async () => {
    const head = { type: 'message', id: 'msg_first' }
    const tail = done(1, first, json)
    const output = [head, { ...tail.item, arguments: '{"limit":9}' }]
    expectRejected(await convert('responses', [tail, { type: 'response.completed', response: { status: 'completed', output } }]))
  })

  it('keeps a completed tool when the gateway omits an argument chunk but supplies an explicit empty object', async () => {
    const call = { ...first, input: {} }
    const open = { ...added(0, call), item: { ...item(call), status: 'completed', arguments: '{}' } }
    expectCalls(await convert('responses', [open, done(0, call), limited]), [call])
  })

  it('validates all calls in a final snapshot before releasing any of them', async () => {
    const duplicate = snapshot(first, { ...second, id: first.id })
    const unfinished = { ...item(first), arguments: json, status: 'in_progress' }
    expectRejected(await convert('responses', [duplicate]))
    expectRejected(await convert('responses', [{ ...completed, response: { status: 'completed', output: [unfinished] } }]))
    expectRejected(await convert('responses', [added(0, first), delta(0, first, json), {
      ...completed, response: { status: 'completed', output: [{ type: 'message' }] }
    }]))
  })

  it('rejects a changed item type and a final item without a completed status', async () => {
    const changed = { type: 'response.output_item.done', output_index: 0, item: { type: 'message' } }
    const prefix = [added(0, first), delta(0, first, json)]
    expectRejected(await convert('responses', [...prefix, changed, completed]))
    expectRejected(await convert('responses', [...prefix, { ...completed, response: { status: 'in_progress' } }]))
  })

  it('does not turn a compacted text position after a completed tool into a tool failure', async () => {
    const confirmed = done(0, first, json)
    const text = { output_index: 2, item_id: 'after', delta: 'OK' }
    const events = await convert('responses', [confirmed,
      { type: 'response.output_text.delta', ...text }, { type: 'response.output_text.done', ...text },
      { type: 'response.completed', response: { status: 'completed', output: [confirmed.item, { type: 'message', id: text.item_id }] } },
    ])
    expectCalls(events, [first])
    expect(events.filter(e => e.data.type === 'content_block_delta' && e.data.delta.type === 'text_delta')).toHaveLength(1)
    expect(JSON.stringify(events)).toContain('OK')
  })

  it('accepts an initial argument object repeated in the stream, never a different value', async () => {
    for (const value of [json, '{ "limit": 900 }']) {
      expectCalls(await convert('responses', [opened, delta(0, first, value), done(0, first, json), snapshot(first)]), [first])
    }
    expectRejected(await convert('responses', [opened, delta(0, first, '{"limit":9}'), done(0, first, json), snapshot(first)]))
  })

  it('keeps initial empty placeholders separate from later argument deltas', async () => {
    const opening = { ...added(0, first), item: { ...item(first), arguments: '{}' } }
    expectCalls(await convert('responses', [opening, delta(0, first, json), done(0, first, json), completed]), [first])
  })

  it('uses arguments.done even when the item has no arguments field', async () => {
    expectCalls(await convert('responses', [added(0, first), argsDone(0, first, json), done(0, first), completed]), [first])
  })

  it('recovers calls supplied only in the final output without repeating previously confirmed calls', async () => {
    expectCalls(await convert('responses', [snapshot(first, second)]), [first, second])
    expectCalls(await convert('responses', [added(0, first), done(0, first, json), snapshot(first, second)]), [first, second])
  })

  it.each(['arguments', 'item', 'response'])('rejects a conflicting %s snapshot before delivering a parseable delta', async source => {
    const stale = '{"limit":9}'
    const end = source === 'response' ? [snapshot(first)] : [
      ...(source === 'arguments' ? [argsDone(0, first, json)] : []),
      done(0, first, source === 'item' ? json : undefined), completed
    ]
    expectRejected(await convert('responses', [added(0, first), delta(0, first, stale), ...end]))
  })

  it.each(['arguments', 'item'])('recovers every missing suffix from the complete %s snapshot exactly once', async source => {
    const call = { ...first, input: { path: 'b.txt', limit: 900 } }
    const full = JSON.stringify(call.input)
    for (let cut = 0; cut <= full.length; cut++) {
      const events = await convert('responses', [
        added(0, call), delta(0, call, full.slice(0, cut)),
        ...(source === 'arguments' ? [argsDone(0, call, full)] : []),
        done(0, call, source === 'item' ? full : undefined), completed
      ])
      expectCalls(events, [call], `prefix length=${cut}`)
    }
  })

  it('accepts equivalent nested objects without appending a second serialization', async () => {
    const call = { ...first, input: { page: 1, options: { name: 'a b', flags: [true, null] } } }
    const full = JSON.stringify(call.input)
    const reordered = '{ "options": { "flags": [true, null], "name": "a b" }, "page": 1 }'
    expectCalls(await convert('responses', [
      added(0, call), delta(0, call, full), argsDone(0, call, reordered), done(0, call, full), completed
    ]), [call])
  })

  it('does not ignore missing whitespace inside a string or commit on arguments.done', async () => {
    const stale = '{"path":"ab"}'
    expectRejected(await convert('responses', [
      added(0, second), delta(0, second, stale), argsDone(0, second, stale), done(0, second, '{"path":"a b"}'), completed
    ]))
  })

  it.each(['id', 'call_id', 'name'] as const)('rejects a different %s on the completed item', async field => {
    const final = done(0, first, json)
    final.item[field] = item(second)[field]
    expectRejected(await convert('responses', [added(0, first), final, completed]))
  })

  it('never assigns one item ID to two different calls', async () => {
    const result = snapshot(first, second)
    result.response.output[1].id = result.response.output[0].id
    expectRejected(await convert('responses', [result]))
  })

  it('does not apply a different item’s argument delta even when its output index matches', async () => {
    expectRejected(await convert('responses', [added(0, first), delta(0, second, json), done(0, first, json), completed]))
  })

  it('does not treat another item opening as confirmation of the first call', async () => {
    expectRejected(await convert('responses', [
      added(0, first), delta(0, first, '{"limit":9}'), added(1, second),
      done(0, first, json), done(1, second, JSON.stringify(second.input)), completed
    ]))
  })
})

it.each(['responses', 'anthropic'] as const)('%s ends on its terminal event even if the upstream never closes', async protocol => {
  const cancelled = vi.fn()
  const last = protocol === 'responses' ? snapshot(first) : { type: 'message_stop' }
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const source = new ReadableStream<Uint8Array>({ start(stream) {
    controller = stream
    controller.enqueue(Buffer.from(`data: ${JSON.stringify(last)}\n\n`))
  }, cancel: cancelled })
  const sink = { write: vi.fn(() => true), end: vi.fn() }
  const conversion = handlers[protocol](source, sink as unknown as ExpressResponse, 'test')
  try {
    await vi.waitFor(() => expect(sink.end).toHaveBeenCalledOnce(), { timeout: 500 })
    expect(cancelled).toHaveBeenCalledOnce()
  } finally {
    if (!cancelled.mock.calls.length) controller.close()
    await conversion
  }
})

describe('Anthropic-compatible tool delivery', () => {
  it.each([
    { type: 'message_start', message: { id: 'another' } },
    'event: error\ndata: {"type":"ping","message":"failed"}\n\n',
    'event: error\ndata: {"message":"failed"}\n\n',
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: {} } },
  ])('never splices tool arguments across a restarted message or failure (%#)', async interruption => {
    const events = anthropic([first], [['{"limit":9', '00}']])
    expectRejected(await convert('anthropic', [...events.slice(0, 3), interruption, ...events.slice(3)]))
  })

  it('never opens a tool after message_stop', async () => {
    const [start, ...late] = anthropic([first], [[]], true)
    expectCalls(await convert('anthropic', [start, { type: 'message_stop' }, ...late]), [])
  })

  it('does not confuse server-side search with an orphaned local tool delta', async () => {
    const events = await convert('anthropic', [
      { type: 'message_start', message: { id: 'reply' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'search', name: 'web_search', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"example"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'search', content: [] } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Found it.' } },
      { type: 'content_block_stop', index: 2 }, { type: 'message_stop' }
    ])
    expectCalls(events, [])
    expect(events.some(e => e.data.type === 'content_block_delta' && e.data.delta.type === 'text_delta' && e.data.delta.text === 'Found it.')).toBe(true)
  })

  it('allows a tagged heartbeat and a remote MCP request without running it locally', async () => {
    const result = await convert('anthropic', [
      { type: 'message_start', message: { id: 'reply' } }, 'event: ping\ndata: ping\n\n',
      { type: 'content_block_start', index: 0, content_block: { type: 'mcp_tool_use', id: 'remote', name: 'lookup', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"n":17}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'mcp_tool_result', tool_use_id: 'remote', content: '17' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'OK' } },
      { type: 'content_block_stop', index: 2 }, { type: 'message_stop' },
    ])
    expectCalls(result, [])
    expect(JSON.stringify(result)).toContain('OK')
  })

  it('accepts the same complete input at block start and in the first delta only', async () => {
    const json = JSON.stringify(first.input)
    expectCalls(await convert('anthropic', anthropic([first], [[json]], true)), [first])
    expectRejected(await convert('anthropic', anthropic([first], [[json, json]], true)))
    expectRejected(await convert('anthropic', anthropic([first], [[json, json]])))
  })

  it('keeps a complete input provided only at block start', async () => {
    expectCalls(await convert('anthropic', anthropic([first], [[]], true)), [first])
  })

  it('uses the streamed input instead of the opening snapshot at every split point', async () => {
    const opening = { ...first, input: { limit: 99, obsolete: true } }
    for (const input of [{ limit: 17 }, opening.input, {}, { query: '中🙂', filters: [false, 0, null] }]) {
      const json = JSON.stringify(input)
      for (let i = 0; i <= json.length; i++) {
        const events = await convert('anthropic', anthropic([opening], [[json.slice(0, i), json.slice(i)]], true))
        expectCalls(events, [{ ...opening, input }], `split at ${i}`)
        const sent = events.flatMap(({ data }) => data.type === 'content_block_delta' && data.delta.type === 'input_json_delta' ? [data.delta.partial_json] : [])
        expect(sent.join('')).toBe(json)
      }
    }
  })

  it('retains opening input for empty fragments, including clean EOF without a block stop', async () => {
    const stream = anthropic([first], [['', '']], true)
    expectCalls(await convert('anthropic', stream), [first])
    expectCalls(await convert('anthropic', stream.slice(0, 4)), [first])
  })

  it('uses valid streamed arguments after a non-object placeholder, never the placeholder alone', async () => {
    for (const placeholder of ['', [], 0]) {
      const [begin, start, delta, ...end] = anthropic([first], [[JSON.stringify(first.input)]])
      const opening = { ...start, content_block: { type: 'tool_use', name: first.name, id: first.id, input: placeholder } }
      expectCalls(await convert('anthropic', [begin, opening, delta, ...end]), [first])
      expectRejected(await convert('anthropic', [begin, opening, ...end]))
    }
  })

  it('isolates a revised input from another pending call that only has an opening snapshot', async () => {
    const [begin, left, prefix, suffix, leftStop, right, rightStop, ...end] = anthropic([first, second], [['{"limit":1', '7}'], []], true)
    const events = await convert('anthropic', [begin, left, prefix, right, rightStop, suffix, leftStop, ...end])
    expectCalls(events, [{ ...first, input: { limit: 17 } }, second])
  })

  it('never runs the opening snapshot when a replacement is damaged or cut inside a value', async () => {
    for (const parts of [['{"limit":1'], ['{"command":"unfinished'], ['{bad}'], ['null']]) {
      expectRejected(await convert('anthropic', anthropic([first], [parts], true)))
    }
  })

  it('does not change or repeat a delivered call when arguments arrive after its stop', async () => {
    const [begin, block, stop, ...end] = anthropic([first], [[]], true)
    const late = { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"limit":17}' } }
    const events = await convert('anthropic', [begin, block, stop, late, ...end])
    expect(toolCallsAtStop(events)).toEqual([{ name: first.name, input: first.input }])
    expect(terminalEvents(events)).toEqual(['error'])
  })
})
