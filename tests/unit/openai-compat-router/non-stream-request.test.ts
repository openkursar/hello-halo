/**
 * A request that does not ask for a stream must get one JSON message back,
 * even when the upstream is only ever asked to stream (a source that forces
 * streaming, a Responses source given no `stream` flag, or an upstream that
 * demands `stream: true`).
 *
 * Claude Code sends such a request as its fallback after a streamed answer
 * failed, and reads `usage.input_tokens` straight off the result. An SSE body
 * reaches it as plain text, which aborted the turn with "Cannot read
 * properties of undefined (reading 'input_tokens')".
 *
 * Runs the real converters and stream handlers; only the network is faked.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Response as ExpressResponse } from 'express'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => '/tmp/halo-test',
    getName: () => 'Halo',
    getVersion: () => '1.0.0-test'
  },
  session: {
    defaultSession: { resolveProxy: vi.fn(async () => 'DIRECT') },
    fromPartition: vi.fn(() => ({ setProxy: vi.fn(async () => undefined) }))
  }
}))

const proxyFetch = vi.fn()
vi.mock('../../../src/main/services/proxy-fetch', () => ({
  proxyFetch: (...a: unknown[]) => proxyFetch(...a)
}))

vi.mock('../../../src/main/openai-compat-router/interceptors', () => ({
  runInterceptors: async (request: unknown) => ({ intercepted: false, request })
}))

import { handleMessagesRequest } from '../../../src/main/openai-compat-router/server/request-handler'
import { normalizeApiUrl } from '../../../src/main/openai-compat-router/utils/url'

interface CapturedRes {
  statusCode: number
  headers: Record<string, string>
  jsonBody: unknown
  written: string[]
  ended: boolean
  status: (n: number) => CapturedRes
  setHeader: (k: string, v: string) => void
  hasHeader: (k: string) => boolean
  removeHeader: (k: string) => void
  json: (b: unknown) => void
  write: (chunk: unknown) => boolean
  end: () => void
  on: (event: string, cb: () => void) => void
  emit: (event: string) => void
}

function makeRes(): CapturedRes {
  const listeners: Record<string, Array<() => void>> = {}
  return {
    statusCode: 200,
    headers: {},
    jsonBody: undefined,
    written: [],
    ended: false,
    status(n) { this.statusCode = n; return this },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    hasHeader(k) { return k.toLowerCase() in this.headers },
    removeHeader(k) { delete this.headers[k.toLowerCase()] },
    json(b) { this.jsonBody = b; this.ended = true },
    write(chunk) { this.written.push(String(chunk)); return true },
    end() { this.ended = true },
    on(event, cb) { (listeners[event] ??= []).push(cb) },
    emit(event) { for (const cb of listeners[event] ?? []) cb() }
  }
}

/**
 * The reply as a non-streaming SDK client reads it: the parsed body for a
 * JSON reply, the raw text for anything else.
 */
function nonStreamingClientReading(res: CapturedRes): any {
  return res.jsonBody !== undefined ? res.jsonBody : res.written.join('')
}

/** The engine's cost accounting on a non-streaming result. */
function inputTokensOf(result: any): number {
  return result.usage.input_tokens
}

function sseResponse(events: unknown[], trailer = 'data: [DONE]\n\n'): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + trailer
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const responsesEvents = [
  { type: 'response.created', response: { id: 'resp_1', model: 'gpt-test', status: 'in_progress' } },
  { type: 'response.output_text.delta', delta: 'Let me search.' },
  { type: 'response.output_text.done' },
  { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'call_1', name: 'Grep' } },
  { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"pattern":' },
  { type: 'response.function_call_arguments.delta', output_index: 1, delta: '"usage"}' },
  { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', call_id: 'call_1', name: 'Grep', arguments: '{"pattern":"usage"}' } },
  {
    type: 'response.completed',
    response: { id: 'resp_1', model: 'gpt-test', status: 'completed', usage: { input_tokens: 1200, output_tokens: 30 } }
  }
]

const chatChunks = [
  { id: 'c1', model: 'chat-test', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Thinking it over.' } }] },
  { id: 'c1', model: 'chat-test', choices: [{ index: 0, delta: { content: 'Hello' } }] },
  { id: 'c1', model: 'chat-test', choices: [{ index: 0, delta: { content: ' there' }, finish_reason: 'stop' }] },
  { id: 'c1', model: 'chat-test', choices: [], usage: { prompt_tokens: 900, completion_tokens: 12 } }
]

function request(over: Record<string, unknown> = {}) {
  return {
    model: 'gpt-test',
    max_tokens: 1024,
    messages: [{ role: 'user', content: 'Where is usage read?' }],
    ...over
  } as never
}

const responsesSource = {
  url: 'https://upstream.example/v1/responses',
  key: 'sk-test',
  apiType: 'responses'
}

const chatSource = {
  url: 'https://upstream.example/v1/chat/completions',
  key: 'sk-test',
  apiType: 'chat_completions'
}

async function send(req: unknown, config: Record<string, unknown>) {
  const res = makeRes()
  await handleMessagesRequest(req as never, config as never, res as unknown as ExpressResponse)
  return res
}

beforeEach(() => {
  proxyFetch.mockReset()
})

describe('Responses endpoint validation', () => {
  it.each([
    ['https://upstream.example/proxy/v1/responses?api-version=2025-04-01-preview', 'responses'],
    ['https://upstream.example/proxy/responses?version=2#test', 'responses'],
    // A Custom OpenAI account can select Responses by the URL suffix alone.
    ['https://upstream.example/gateway?path=/v1/responses', 'openai'],
    ['https://upstream.example/gateway?path=/v1/responses', 'responses'],
  ] as const)('posts once to the complete endpoint %s (%s)', async (url, provider) => {
    proxyFetch.mockResolvedValue(sseResponse(responsesEvents))

    const res = await send(request(), { ...responsesSource, url: normalizeApiUrl(url, provider) })

    expect(proxyFetch).toHaveBeenCalledTimes(1)
    const [target, init] = proxyFetch.mock.calls[0]
    expect(target).toBe(url)
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body).input).toBeDefined()
    expect(inputTokensOf(nonStreamingClientReading(res))).toBe(1200)
  })

  it('still rejects an incomplete gateway URL', async () => {
    const res = await send(request(), { ...responsesSource, url: 'https://upstream.example/gateway?version=2' })
    expect(proxyFetch).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(400)
  })
})

describe('non-streaming tool integrity', () => {
  it.each(['id', 'call_id', 'neither'])('checks both Responses identities before conversion (duplicate: %s)', async duplicate => {
    const call = { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'Append', arguments: '{"batch":17}' }
    const next = { ...call, id: duplicate === 'id' ? call.id : 'fc_b', call_id: duplicate === 'call_id' ? call.call_id : 'call_b' }
    proxyFetch.mockResolvedValue(Response.json({ status: 'completed', output: [call, next] }))
    const res = await send(request({ stream: false }), responsesSource)
    if (duplicate === 'neither') {
      expect(res.jsonBody).toMatchObject({ content: [call, next].map(item => ({ id: item.call_id, input: { batch: 17 } })) })
    } else {
      expect(res.jsonBody).toMatchObject({ type: 'error', error: { type: 'api_error' } })
      expect(res.jsonBody).not.toHaveProperty('content')
    }
  })

  const call = { type: 'function_call', id: 'fc_17', call_id: 'call_17', status: 'completed', name: 'Append', arguments: '{"batch":17}' }
  const nested = (overrides: Record<string, unknown> = {}) => ({ output_tool_call: { ...call, ...overrides } })
  async function responses(output: unknown[], status = 'completed', reason?: string) {
    proxyFetch.mockResolvedValueOnce(Response.json({ status, output, incomplete_details: reason && { reason } }))
    return (await send(request({ stream: false }), responsesSource)).jsonBody
  }

  it('keeps text with an empty item ID instead of treating it as a tool conflict', async () => {
    const result = await responses([{ type: 'message', id: '', content: [{ type: 'output_text', text: 'OK' }] }])
    expect(result).toMatchObject({ content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' })
  })

  it('uses a nested call’s nonempty aliases without discarding an explicit invalid value', async () => {
    const fallback = { arguments: '', function_arguments: call.arguments, name: '', function: { name: call.name } }
    expect(await responses([nested(fallback)])).toMatchObject({ content: [{ id: call.call_id, name: call.name, input: { batch: 17 } }] })
    for (const bad of [false, 0, '[]', '{', 'null']) {
      expect(await responses([nested({ ...fallback, arguments: bad })])).toMatchObject({ type: 'error' })
    }
  })

  it('checks the identity and status of nested calls together with standard items', async () => {
    for (const output of [
      [nested(), nested({ call_id: 'another' })], [call, nested({ call_id: 'another' })],
      [nested(), { ...call, call_id: 'another' }], [call, nested({ id: 'other' })],
      [nested({ status: 'in_progress' })], [{ ...nested(), status: 'cancelled' }],
    ]) expect(await responses(output)).toMatchObject({ type: 'error' })
    expect(await responses([call, nested({ id: 'other', call_id: 'another' })])).toMatchObject({
      content: [{ id: call.call_id, input: { batch: 17 } }, { id: 'another', input: { batch: 17 } }],
    })
  })

  it('does not request continuation for a text-only fallback just because the response hit its output limit', async () => {
    const message = { type: 'message', id: 'msg', content: [{ type: 'output_text', text: 'First answer' }] }
    expect(await responses([message], 'incomplete', 'max_output_tokens')).toMatchObject({
      content: [{ type: 'text', text: 'First answer' }], stop_reason: 'end_turn',
    })
    expect(await responses([message, call], 'incomplete', 'max_output_tokens')).toMatchObject({
      content: [{ type: 'text' }, { type: 'tool_use', input: { batch: 17 } }], stop_reason: 'max_tokens',
    })
  })

  it('keeps only fully confirmed, intact calls at a Responses output limit', async () => {
    const limited = (output: unknown[]) => responses(output, 'incomplete', 'max_output_tokens')
    for (const output of [[call], [nested()]]) {
      expect(await limited(output)).toMatchObject({ stop_reason: 'max_tokens', content: [{ id: call.call_id, input: { batch: 17 } }] })
    }
    for (const bad of [{ status: 'in_progress' }, { status: undefined }, { arguments: '' }, { arguments: '{"batch":1' }]) {
      expect(await limited([{ ...call, ...bad }])).toMatchObject({ type: 'error' })
      expect(await limited([nested(bad)])).toMatchObject({ type: 'error' })
    }
    expect(await limited([call, nested({ id: 'other', call_id: 'another', status: 'in_progress' })])).toMatchObject({ type: 'error' })
    expect(await responses([call], 'incomplete', 'content_filter')).toMatchObject({ type: 'error' })
    expect(await responses([call], 'cancelled')).toMatchObject({ type: 'error' })
  })

  it('never turns a rejected Chat response into an executable call', async () => {
    const call = { id: 'call_a', type: 'function', function: { name: 'Append', arguments: '{"batch":17}' } }
    proxyFetch.mockResolvedValue(Response.json({ error: { message: 'Account disabled' }, choices: [{ message: { tool_calls: [call] } }] }))
    const res = await send(request({ stream: false }), chatSource)
    expect(res.jsonBody).toMatchObject({ type: 'error', error: { message: 'Account disabled' } })
    expect(res.jsonBody).not.toHaveProperty('content')
  })

  it.each(['{"text":"private', 'null', '[]', 'false'])('does not turn damaged input into a runnable call: %s', async args => {
    const call = { id: 'call_1', type: 'function', function: { name: 'Send', arguments: args } }
    proxyFetch.mockResolvedValue(Response.json({ choices: [{ message: { tool_calls: [call] }, finish_reason: 'tool_calls' }] }))
    const res = await send(request({ stream: false }), chatSource)
    expect(res.jsonBody).toMatchObject({ type: 'error', error: { type: 'api_error' } })
    expect(JSON.stringify(res.jsonBody)).not.toContain('private')
  })

  it('does not report a failed response as a successful partial answer', async () => {
    proxyFetch.mockResolvedValue(Response.json({ status: 'failed', error: { message: 'model failed' }, output: [
      { type: 'message', content: [{ type: 'output_text', text: 'partial' }] }
    ] }))
    const res = await send(request({ stream: false }), responsesSource)
    expect(res.jsonBody).toMatchObject({ type: 'error', error: { type: 'api_error' } })
  })

  it('rejects two calls with one identity rather than executing both', async () => {
    const call = { id: 'call_1', type: 'function', function: { name: 'Send', arguments: '{"text":"hello"}' } }
    proxyFetch.mockResolvedValue(Response.json({ choices: [{ message: { tool_calls: [call, call] }, finish_reason: 'tool_calls' }] }))
    const res = await send(request({ stream: false }), chatSource)
    expect(res.jsonBody).toMatchObject({ type: 'error', error: { type: 'api_error' } })
  })
})

describe('non-streaming request, streaming upstream', () => {
  it('answers a source that forces streaming with one JSON message carrying usage', async () => {
    proxyFetch.mockResolvedValue(sseResponse(responsesEvents))

    const res = await send(request(), { ...responsesSource, forceStream: true })

    const result = nonStreamingClientReading(res)
    expect(() => inputTokensOf(result)).not.toThrow()
    expect(res.headers['content-type']).not.toBe('text/event-stream')
    expect(res.written).toEqual([])
    expect(result).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'gpt-test',
      stop_reason: 'end_turn',
      content: [
        { type: 'text', text: 'Let me search.' },
        { type: 'tool_use', id: 'call_1', name: 'Grep', input: { pattern: 'usage' } }
      ],
      usage: { input_tokens: 1200, output_tokens: 30 }
    })
    // The upstream itself is still asked to stream.
    expect(JSON.parse(proxyFetch.mock.calls[0][1].body).stream).toBe(true)
  })

  it('answers a Responses source given no stream flag with one JSON message', async () => {
    proxyFetch.mockResolvedValue(sseResponse(responsesEvents))

    const res = await send(request(), responsesSource)

    expect(inputTokensOf(nonStreamingClientReading(res))).toBe(1200)
  })

  it('collects a forced Chat Completions stream, thinking included', async () => {
    proxyFetch.mockResolvedValue(sseResponse(chatChunks))

    const res = await send(request({ stream: false }), { ...chatSource, forceStream: true })

    expect(nonStreamingClientReading(res)).toMatchObject({
      type: 'message',
      content: [
        { type: 'thinking', thinking: 'Thinking it over.' },
        { type: 'text', text: 'Hello there' }
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 900, output_tokens: 12 }
    })
  })

  it('collects the stream of an upstream that demanded stream=true on retry', async () => {
    proxyFetch
      .mockResolvedValueOnce(new Response('{"error":{"message":"stream must be set to true"}}', { status: 400 }))
      .mockResolvedValueOnce(sseResponse(chatChunks))

    const res = await send(request({ stream: false }), chatSource)

    expect(proxyFetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(proxyFetch.mock.calls[1][1].body).stream).toBe(true)
    expect(inputTokensOf(nonStreamingClientReading(res))).toBe(900)
  })

  it('preserves a top-level Responses error rather than returning an empty object', async () => {
    proxyFetch.mockResolvedValue(sseResponse([{ type: 'error', code: 'server_error', message: 'connection lost' }]))
    const res = await send(request(), { ...responsesSource, forceStream: true })
    expect(res.jsonBody).toMatchObject({ type: 'error', error: { message: expect.stringContaining('connection lost') } })
  })

  it('turns an error the upstream reported mid-stream into an error reply', async () => {
    proxyFetch.mockResolvedValue(sseResponse([
      { type: 'response.output_text.delta', delta: 'Partial' },
      { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'upstream broke' } } }
    ]))

    const res = await send(request(), { ...responsesSource, forceStream: true })

    expect(res.statusCode).toBe(500)
    expect(res.jsonBody).toMatchObject({ type: 'error', error: { type: 'api_error' } })
    expect((res.jsonBody as { error: { message: string } }).error.message).toContain('upstream broke')
  })

  it('reports an upstream stream that never started a message as an error', async () => {
    proxyFetch.mockResolvedValue(sseResponse([], ''))

    const res = await send(request(), { ...responsesSource, forceStream: true })

    expect(res.statusCode).toBe(500)
    expect(res.jsonBody).toMatchObject({ type: 'error', error: { type: 'api_error' } })
  })

  it('writes nothing once the client has gone away', async () => {
    const encoder = new TextEncoder()
    proxyFetch.mockImplementation(async (_url: string, init: { signal: AbortSignal }) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(responsesEvents[1])}\n\n`))
          init.signal.addEventListener('abort', () =>
            controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })))
        }
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })

    const res = makeRes()
    const done = handleMessagesRequest(request() as never, { ...responsesSource, forceStream: true } as never, res as unknown as ExpressResponse)
    await vi.waitFor(() => expect(proxyFetch).toHaveBeenCalledTimes(1))
    res.emit('close')
    await done

    expect(res.jsonBody).toBeUndefined()
    expect(res.written).toEqual([])
    expect(res.statusCode).toBe(200)
  })
})

describe('gateway failures inside a successful HTTP response', () => {
  const key = 'fixture-account-credential'
  const token = 'fixture-authorization-token'
  const message = `Account disabled: ${key} ${token} ${'x'.repeat(350)} ${key}`
  it.each([chatSource, responsesSource, { url: 'https://upstream.example/v1/messages', apiType: 'anthropic_passthrough' }])(
    'removes all echoed credentials before and after HTML decoding on $apiType', async source => {
      const encode = (value: string) => value.replaceAll('-', '&#45;')
      for (const pad of [0, 175]) {
        const page = `<p>Denied ${'x'.repeat(pad)} ${encode(token)} ${encode(key)}</p>`
        proxyFetch.mockResolvedValueOnce(sseResponse([{ type: 'error', error: { message: page } }]))
        const res = await send(request({ stream: true }), { ...source, key, headers: { 'Copilot-Session-Token': token } })
        expect(res.written.join('')).toContain('Denied')
        expect(res.written.join('')).not.toMatch(/fixture|authorization-token|account-credential/)
      }
    })

  it.each([chatSource, responsesSource])('does not estimate unreported input on an immediate $apiType failure', async source => {
    for (const usage of [undefined, { output_tokens: 31 }]) {
      proxyFetch.mockResolvedValueOnce(sseResponse([{ type: 'error', message: 'Stopped', usage }]))
      const res = await send(request({ stream: true }), source)
      const delta = res.written.find(frame => frame.startsWith('event: message_delta'))
      if (usage) expect(JSON.parse(delta!.split('\ndata: ')[1]).usage).toMatchObject({ input_tokens: 0, output_tokens: 31 })
      else expect(delta).toBeUndefined()
      expect(res.written.at(-1)).toContain('event: error')
    }
  })

  it.each(['ollama', 'EMPTY', 'lm-studio'])('retains a local server name when it is a placeholder key: %s', async placeholder => {
    const message = `Is ${placeholder} running?`
    proxyFetch.mockResolvedValueOnce(sseResponse([{ type: 'error', message }]))
    const res = await send(request({ stream: true }), { ...responsesSource, key: placeholder })
    expect(res.written.join('')).toContain(message)
  })
  it.each([
    [responsesSource, { type: 'error', message }],
    [responsesSource, { type: 'response.failed', response: { status: 'failed', error: { message, debug: 'private-field' } } }],
    [chatSource, { type: 'error', error: { message, debug: 'private-field' } }],
    [chatSource, { error: { message, debug: 'private-field' } }],
  ] as const)('returns only the sanitized reason in streaming, collected and fallback responses (%#)', async (source, failure) => {
    const config = { ...source, key, headers: { Authorization: `Bearer ${token}` } }
    const logs = ['log', 'warn', 'error'].map(level => vi.spyOn(console, level as 'log' | 'warn' | 'error').mockImplementation(() => {}))
    try {
      for (const [stream, forceStream] of [[true, false], [false, true], [false, false]]) {
        proxyFetch.mockResolvedValueOnce(stream || forceStream ? sseResponse([failure]) : Response.json(failure))
        const res = makeRes()
        await handleMessagesRequest(request({ stream }), { ...config, forceStream } as never, res as unknown as ExpressResponse, { debug: true })
        const body = stream ? res.written.join('') : JSON.stringify(res.jsonBody)
        expect(body).toContain('Account disabled')
        expect(body).not.toMatch(/fixture-account|fixture-authorization|private-field/)
        expect(JSON.stringify(logs.map(log => log.mock.calls))).not.toMatch(/fixture-account|fixture-authorization|private-field/)
        const error = stream ? JSON.parse(res.written.find(frame => frame.startsWith('event: error'))!.split('\ndata: ')[1]) : res.jsonBody
        expect(error.error.message.length).toBeLessThanOrEqual(400)
      }
    } finally {
      logs.forEach(log => log.mockRestore())
    }
  })
})

describe('streaming request', () => {
  it('still relays the upstream stream as SSE', async () => {
    proxyFetch.mockResolvedValue(sseResponse(responsesEvents))

    const res = await send(request({ stream: true }), { ...responsesSource, forceStream: true })

    expect(res.headers['content-type']).toBe('text/event-stream')
    expect(res.jsonBody).toBeUndefined()
    const events = res.written.join('')
    expect(events).toContain('event: message_start')
    expect(events).toContain('event: message_stop')
  })
})
