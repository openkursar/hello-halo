import { afterEach, expect, it, vi } from 'vitest'
import { handleMessagesRequest } from '../../../src/main/openai-compat-router/server/request-handler'
import { handleResponsesRequest } from '../../../src/main/openai-compat-router/server/codex-responses-handler'
import { MODEL_RESPONSE_INTEGRITY } from '../../../src/shared/constants/model-response-integrity'
import { geminiTools } from '../../../src/main/openai-compat-router/adapters/gemini-tools'
import { collectAnthropicMessage, streamOpenAIChatToAnthropic } from '../../../src/main/openai-compat-router/stream'
import type { AnthropicRequest, OpenAIChatRequest } from '../../../src/main/openai-compat-router/types'

const { proxyFetch } = vi.hoisted(() => ({ proxyFetch: vi.fn() }))
vi.mock('../../../src/main/services/proxy-fetch', () => ({ proxyFetch }))
const config = { sourceId: 'a', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  apiType: 'chat_completions' as const, model: 'gemini-helium', key: 'test' }
const tool = { name: 'inspect_media', input_schema: { type: 'object' as const, properties: {} } }
function message(ids: string[] = []): AnthropicRequest {
  const messages: AnthropicRequest['messages'] = [{ role: 'user', content: 'inspect' }]
  for (const id of ids) {
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id, name: tool.name, input: {} }] })
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] })
  }
  return { model: config.model, max_tokens: 512, messages, tools: [tool] }
}
function call(signature: string, id = 'upstream') {
  return { type: 'function' as const, id, function: { name: tool.name, arguments: '{}' }, extra_content: { google: { thought_signature: signature } } }
}
function replay(id: string): OpenAIChatRequest {
  return { model: config.model, messages: [{ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: tool.name, arguments: '{}' } }] },
    { role: 'tool', tool_call_id: id, content: 'ok' }] }
}
afterEach(() => { vi.useRealTimers(); proxyFetch.mockReset(); vi.restoreAllMocks() })

it('isolates parallel calls and identical provider ids across accounts, models and concurrent sessions', () => {
  const a = call('first'), b = call('second'), c = call('third', 'parallel')
  const tools = geminiTools(config, message(), 'one')!
  tools.capture(a); tools.capture(c)
  geminiTools(config, message(), 'two')!.capture(b)
  expect(a.id).not.toBe(b.id)
  const req = message([a.id, c.id])
  for (const instance of [geminiTools(config, req, 'two'), geminiTools({ ...config, sourceId: 'b' }, req, 'one'),
    geminiTools(config, { ...req, model: 'other' }, 'one')]) expect(instance!.restore(replay(a.id))).toBe(false)
  expect(geminiTools({ ...config, url: 'https://example.invalid/v1' }, req)).toBeUndefined()
  const body = replay(a.id)
  const assistant = body.messages[0]
  if (assistant.role !== 'assistant') throw Error('invalid fixture')
  assistant.tool_calls!.push({ ...assistant.tool_calls![0], id: c.id })
  body.messages.push({ role: 'tool', tool_call_id: c.id, content: 'ok' })
  expect(geminiTools(config, req, 'one')!.restore(body)).toBe(true)
  expect(assistant.tool_calls).toEqual([call('first'), call('third', 'parallel')])
  expect(body.messages.slice(1)).toMatchObject([{ tool_call_id: 'upstream' }, { tool_call_id: 'parallel' }])
})

it('fails closed on eviction, expiry or restart and allows a new user turn without replaying the tool', async () => {
  vi.useFakeTimers()
  const tools = geminiTools(config, message())!
  const a = call('a'.repeat(1100000)), b = call('b'.repeat(1100000))
  tools.capture(a)
  expect(() => tools.capture(call('c'.repeat(1100000)))).toThrow(/too much tool context/)
  geminiTools(config, message())!.capture(b)
  expect(geminiTools(config, message([a.id]))!.restore(replay(a.id))).toBe(false)
  expect(geminiTools(config, message([b.id]))!.restore(replay(b.id))).toBe(true)
  vi.resetModules()
  const fresh = await import('../../../src/main/openai-compat-router/adapters/gemini-tools')
  expect(fresh.geminiTools(config, message([b.id]))!.restore(replay(b.id))).toBe(false)
  vi.advanceTimersByTime(1800001)
  expect(geminiTools(config, message([b.id]))!.restore(replay(b.id))).toBe(false)
  const next = message([b.id]); next.messages.push({ role: 'user', content: 'Continue from the result.' })
  const body = replay(b.id)
  expect(geminiTools(config, next)!.restore(body)).toBe(true)
  expect(JSON.stringify(body)).not.toContain('thought_signature')
})

it.each(['messages', 'codex'])('rejects duplicate signed IDs before issuing private handles on %s', async route => {
  const logs = (['log', 'warn', 'error'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}))
  const reply = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn(), hasHeader: () => false, on: vi.fn() }
  const calls = [call('private-first'), call('private-second')]
  proxyFetch.mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: calls }, finish_reason: 'tool_calls' }] }))
  if (route === 'messages') {
    await handleMessagesRequest({ ...message(), stream: false }, config, reply as never, { debug: true })
  } else {
    const tools = [{ type: 'function', name: tool.name, parameters: tool.input_schema }]
    await handleResponsesRequest({ input: 'inspect', tools, model: config.model, stream: false }, config, reply as never, { debug: true })
  }
  expect(proxyFetch).toHaveBeenCalledOnce()
  expect(proxyFetch.mock.calls[0][2].privateDiagnostics).toBe(true)
  expect(reply.status).toHaveBeenCalledWith(500)
  expect(reply.json).toHaveBeenCalledOnce()
  const body = reply.json.mock.calls[0][0]
  expect(body.error.message).toBe(MODEL_RESPONSE_INTEGRITY.inconsistent)
  expect(body).not.toHaveProperty('content')
  expect(body).not.toHaveProperty('output')
  expect(JSON.stringify([body, logs.map(log => log.mock.calls)])).not.toMatch(/private-first|private-second|call_hg_/)
})

function chatStream(rows: unknown[][], ending = 'tool_calls') {
  const frames = rows.map(tool_calls => ({ choices: [{ index: 0, delta: { tool_calls }, finish_reason: null }] }))
  const body = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
  if (ending === 'eof') return body
  if (ending === 'done') return body + 'data: [DONE]\n\n'
  return body + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: ending }] })}\n\n`
}

const signedCall = (id: string, args: unknown) => ({ ...call(`private-${id}`, id), function: { name: tool.name, arguments: args } })

it.each(['tool_calls', 'stop', 'done'])('accepts an empty input and an object on the signed route at %s', async ending => {
  const tools = geminiTools(config, message(), 'signed')!
  const body = chatStream([[signedCall('left', '')], [signedCall('right', { n: 17 })]], ending)
  const result = await collectAnthropicMessage(sink => streamOpenAIChatToAnthropic(new Response(body).body, sink, config.model, true, undefined, true, tools.capture))
  expect(result).toMatchObject({ message: { content: [
    { type: 'tool_use', id: expect.stringMatching(/^call_hg_/), name: tool.name, input: {} },
    { type: 'tool_use', id: expect.stringMatching(/^call_hg_/), name: tool.name, input: { n: 17 } },
  ] } })
  expect(JSON.stringify(result)).not.toContain('private-')
})

it('releases a validated signed pair at the finish reason without waiting for usage or repeating a call', async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const source = new ReadableStream<Uint8Array>({ start(stream) { controller = stream } })
  const chunks: string[] = []
  const sink = { write(value: string) { chunks.push(value); return true }, end() {} }
  const capture = vi.fn(geminiTools(config, message(), 'timing')!.capture)
  const processing = streamOpenAIChatToAnthropic(source, sink as never, config.model, false, undefined, true, capture)
  try {
    controller.enqueue(Buffer.from(chatStream([[signedCall('left', '{}'), signedCall('right', { n: 17 })]])))
    await vi.waitFor(() => expect(chunks.join('')).toContain('event: content_block_stop'))
    expect(chunks.join('')).not.toContain('event: message_stop')
    controller.enqueue(Buffer.from('data: {"choices":[],"usage":{"completion_tokens":9}}\n\ndata: [DONE]\n\n'))
  } finally {
    controller.close()
    await processing
  }
  expect(capture).toHaveBeenCalledTimes(2)
  expect(chunks.filter(chunk => chunk.startsWith('event: content_block_stop'))).toHaveLength(2)
  expect(chunks.join('')).toContain('"output_tokens":9')
})

it('does not publish or sign a damaged batch, including a tail with two possible owners', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const left = signedCall('left', '{"n":')
  const right = signedCall('right', '{"n":')
  const tail = { function: { arguments: '17}' } }
  const complete = signedCall('left', '{}')
  for (const wire of [
    chatStream([[left, right], [tail], [{ index: 1, function: { arguments: '42}' } }]]),
    chatStream([[{ ...complete, type: 'custom' }]]),
    chatStream([[{ ...complete, type: false }]]),
    chatStream([[{ id: 'left', function: { name: tool.name, arguments: '{}' } }, { id: 'right', function: right.function }],
      [{ extra_content: left.extra_content }], [{ id: 'right', ...tail }]]),
    chatStream([[{ index: 0, ...complete }, { index: 1, ...complete }]]),
    chatStream([[complete], [{ id: 'left', extra_content: call('private-other').extra_content }]]),
    chatStream([[complete, signedCall('right', '{"n":4')]]),
    chatStream([[signedCall('left', {})], [{ id: 'left', function: { arguments: '{}' } }]]),
    chatStream([[signedCall('left', '')]], 'length'),
    chatStream([[signedCall('left', '')]], 'eof'),
    chatStream([[signedCall('left', '')]], 'done').trimEnd(),
  ]) {
    const capture = vi.fn(geminiTools(config, message(), 'signed')!.capture)
    const chunks: string[] = []
    const sink = { write(value: string) { chunks.push(value); return true }, end() {} }
    await streamOpenAIChatToAnthropic(new Response(wire).body, sink as never, config.model, true, undefined, true, capture)
    expect(chunks.join('')).toContain('event: error')
    expect(chunks.join('')).not.toMatch(/tool_use|private-|message_stop/)
    expect(capture).not.toHaveBeenCalled()
  }
  expect(JSON.stringify(warn.mock.calls)).not.toContain('private-')
})

it('restores late signatures and reversed receipts on a streaming retry and the next request', async () => {
  const logs = (['log', 'warn', 'error'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}))
  const options = { debug: true, sdkHeaders: { session_id: 'parallel' } }
  const reply = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn(), hasHeader: () => false,
    on: vi.fn(), off: vi.fn(), end: vi.fn(), write: vi.fn(() => true) }
  const headers = ['west', 'east'].map(id => ({ id, function: { name: tool.name, arguments: '' } }))
  const body = chatStream([headers,
    [{ id: 'east', function: { arguments: { n: 42 } } }, { function: { arguments: '{"n":17}' } }],
    ['east', 'west'].map(id => ({ id, extra_content: call(`private-${id}`).extra_content })),
  ], 'eof')
  const request = message()
  proxyFetch.mockResolvedValueOnce(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
  const result = await collectAnthropicMessage(sink => handleMessagesRequest({ ...request, stream: true }, config,
    Object.assign(sink, { setHeader: vi.fn(), hasHeader: () => false, on: vi.fn(), off: vi.fn() }), options))
  if (!('message' in result)) throw Error(result.error.message)
  const calls = result.message.content.filter(block => block.type === 'tool_use')
  expect(calls).toMatchObject([{ name: tool.name, input: { n: 17 } }, { name: tool.name, input: { n: 42 } }])
  expect(new Set(calls.map(block => block.id)).size).toBe(2)
  for (const block of calls) expect(block.id).toMatch(/^call_hg_/)
  request.messages.push({ role: 'assistant', content: calls }, { role: 'user', content: calls.slice().reverse().map(block => ({
    type: 'tool_result', tool_use_id: block.id, content: `receipt-${block.input.n}`,
  })) })
  proxyFetch.mockResolvedValueOnce(Response.json({ error: { message: 'stream must be set to true' } }, { status: 400 }))
    .mockResolvedValueOnce(new Response(chatStream([[signedCall('next', '{}')]]), { headers: { 'content-type': 'text/event-stream' } }))
  await handleMessagesRequest({ ...request, stream: false }, config, reply as never, options)
  expect(proxyFetch).toHaveBeenCalledTimes(3)
  const followUp = reply.json.mock.calls[0][0].content[0]
  expect(followUp.id).toMatch(/^call_hg_/)
  request.messages.push({ role: 'assistant', content: [followUp] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: followUp.id, content: 'finished' }] })
  proxyFetch.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }))
  await handleMessagesRequest({ ...request, stream: false }, config, reply as never, options)
  expect(proxyFetch).toHaveBeenCalledTimes(4)
  const sent = proxyFetch.mock.calls.slice(1).map(([, init]) => JSON.parse(init.body))
  expect(sent.map(request => request.stream)).toEqual([false, true, false])
  for (const { messages } of sent) {
    expect(messages[1].tool_calls).toMatchObject([signedCall('west', '{"n":17}'), signedCall('east', '{"n":42}')])
    expect(messages.slice(2, 4)).toMatchObject([{ tool_call_id: 'east', content: 'receipt-42' }, { tool_call_id: 'west', content: 'receipt-17' }])
  }
  expect(sent[2].messages[4].tool_calls).toMatchObject([call('private-next', 'next')])
  expect(sent[2].messages[5]).toMatchObject({ tool_call_id: 'next', content: 'finished' })
  expect(JSON.stringify([result, reply.json.mock.calls, logs.map(log => log.mock.calls)])).not.toMatch(/private-|thought_signature/)
})

it('round-trips successive streamed and JSON tool calls without exposing provider metadata', async () => {
  const logs = vi.spyOn(console, 'log').mockImplementation(() => {})
  const ids: string[] = []
  for (const stream of [true, true, false, false]) {
    const chunks: string[] = []
    const reply = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn(), hasHeader: () => false,
      on: vi.fn(), off: vi.fn(), end: vi.fn(), write: (chunk: unknown) => chunks.push(String(chunk)) }
    const count = ids.length
    const data = { role: 'assistant', content: stream ? null : 'Checking.', tool_calls: [{ ...call(`private-${count}`, `wire-${count}`), index: 0 }] }
    const body = JSON.stringify({ model: config.model, choices: [{ index: 0, finish_reason: 'tool_calls', [stream ? 'delta' : 'message']: data }] })
    const first = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'wire-1', function: { name: tool.name, arguments: '{' } }] } }] }
    const last = { choices: [{ index: 0, finish_reason: 'tool_calls', delta: { tool_calls: [{ index: 0, function: { arguments: '}' }, extra_content: data.tool_calls[0].extra_content }] } }] }
    const events = count === 1 ? [JSON.stringify(first), JSON.stringify(last)] : [body]
    proxyFetch.mockResolvedValueOnce(new Response(stream ? events.map(value => `data: ${value}\n\n`).join('') + 'data: [DONE]\n\n' : body))
    await handleMessagesRequest({ ...message(ids), stream }, config, reply as never, { debug: true })
    const [, init, options] = proxyFetch.mock.calls[count]
    expect(options.privateDiagnostics).toBe(true)
    const sent = JSON.parse(init.body).messages
    for (let i = 0; i < count; i++) {
      expect(sent[1 + 2 * i].tool_calls[0]).toMatchObject(call(`private-${i}`, `wire-${i}`))
      expect(sent[2 + 2 * i].tool_call_id).toBe(`wire-${i}`)
    }
    const visible = chunks.join('') + JSON.stringify(reply.json.mock.calls)
    expect(visible + JSON.stringify(logs.mock.calls)).not.toContain('private-')
    const id = visible.match(/call_hg_[a-f0-9]{32}/)?.[0]
    expect(id).toBeDefined()
    ids.push(id!)
  }
})
