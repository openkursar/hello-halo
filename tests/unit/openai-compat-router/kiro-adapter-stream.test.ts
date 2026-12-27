/**
 * Kiro adapter: AWS event-stream responses → Anthropic SSE / JSON.
 * Fixtures are synthetic event-stream frames shaped like the service's.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AnthropicImageBlock, AnthropicRequest, BackendConfig } from '../../../src/main/openai-compat-router/types'

const { proxyFetch } = vi.hoisted(() => ({ proxyFetch: vi.fn() }))
vi.mock('../../../src/main/services/proxy-fetch', () => ({ proxyFetch }))

import { buildKiroPayload, handleKiroRequest } from '../../../src/main/openai-compat-router/adapters/kiro.adapter'
import { blockLifecycleViolations, parseSSEEvents } from './messages-stream-contract'
import { accountReason, gatewayRefusal, privateDiagnostics } from './gateway-refusal.fixture'

type Headers = Record<string, string>

function frame(headers: Headers, payload: unknown): Buffer {
  const headerParts: Buffer[] = []
  for (const [name, value] of Object.entries(headers)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const valueBuf = Buffer.from(value, 'utf8')
    const len = Buffer.alloc(2)
    len.writeUInt16BE(valueBuf.length)
    headerParts.push(Buffer.from([nameBuf.length]), nameBuf, Buffer.from([7]), len, valueBuf)
  }
  const headerBuf = Buffer.concat(headerParts)
  const payloadBuf = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8')
  const total = 12 + headerBuf.length + payloadBuf.length + 4
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(total, 0)
  prelude.writeUInt32BE(headerBuf.length, 4)
  return Buffer.concat([prelude, headerBuf, payloadBuf, Buffer.alloc(4)])
}

const event = (eventType: string, payload: unknown): Buffer =>
  frame({ ':message-type': 'event', ':event-type': eventType, ':content-type': 'application/json' }, payload)
const exception = (exceptionType: string, message: string): Buffer =>
  frame({ ':message-type': 'exception', ':exception-type': exceptionType }, { message })

/** Splits the bytes at awkward points so frames straddle chunks. */
function bodyOf(frames: Buffer[], chunkSize = 7): ReadableStream<Uint8Array> {
  const all = Buffer.concat(frames)
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < all.length; i += chunkSize) controller.enqueue(new Uint8Array(all.subarray(i, i + chunkSize)))
      controller.close()
    }
  })
}

function makeRes() {
  const res = {
    statusCode: 200,
    written: '',
    jsonBody: undefined as any,
    socket: null,
    status(n: number) { this.statusCode = n; return this },
    headers: new Map<string, string>(),
    setHeader(name: string, value: string) { this.headers.set(name.toLowerCase(), value) },
    hasHeader(name: string) { return this.headers.has(name.toLowerCase()) },
    removeHeader(name: string) { this.headers.delete(name.toLowerCase()) },
    flushHeaders() {},
    write(chunk: string) { this.written += chunk; return true },
    end() {},
    json(b: unknown) { this.jsonBody = b }
  }
  return res
}

async function run(frames: Buffer[], stream = true) {
  const previousCalls = proxyFetch.mock.calls.length
  proxyFetch.mockResolvedValueOnce({ ok: true, status: 200, body: bodyOf(frames) })
  const res = makeRes()
  await handleKiroRequest(
    { model: 'claude-opus-5.5', max_tokens: 1024, stream, messages: [{ role: 'user', content: 'hi' }] } as any,
    { url: 'https://kiro.example/generateAssistantResponse', apiType: 'kiro', key: '', headers: {} } as any,
    res as any
  )
  expect(proxyFetch).toHaveBeenCalledTimes(previousCalls + 1)
  return { res, events: parseSSEEvents([res.written]) }
}

const refusalFrames = [
  event('initial-response', { conversationId: 'c1' }),
  event('reasoningContentEvent', { text: 'Let me think about this request.' }),
  event('reasoningContentEvent', { signature: 'sig' }),
  event('metadataEvent', {
    stopReason: 'CONTENT_FILTERED',
    stopDetails: { refusal: { category: 'CYBER', explanation: 'The selected model cannot continue this conversation.' } }
  }),
  event('contextUsageEvent', { contextUsagePercentage: 7.4 })
]

describe('Kiro adapter stream decoding', () => {
  let warn: { mock: { calls: unknown[][] } }
  beforeEach(() => {
    proxyFetch.mockReset()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('streams answer text and tool calls split across chunks', async () => {
    const { events } = await run([
      event('assistantResponseEvent', { content: 'Hello ' }),
      event('assistantResponseEvent', { content: 'world' }),
      event('toolUseEvent', { name: 'Read', toolUseId: 't1', input: '' }),
      event('toolUseEvent', { name: 'Read', toolUseId: 't1', input: '{"path":' }),
      event('toolUseEvent', { name: 'Read', toolUseId: 't1', input: '"a.ts"}' }),
      event('toolUseEvent', { name: 'Read', toolUseId: 't1', stop: true }),
      event('meteringEvent', { unit: 'credit', usage: 3 }),
      event('contextUsageEvent', { contextUsagePercentage: 1 })
    ])
    expect(blockLifecycleViolations(events)).toEqual([])
    const text = events.filter(e => e.data.delta?.type === 'text_delta').map(e => e.data.delta.text).join('')
    expect(text).toBe('Hello world')
    const tool = events.find(e => e.data.content_block?.type === 'tool_use')
    expect(tool?.data.content_block).toMatchObject({ id: 't1', name: 'Read' })
    expect(events.find(e => e.data.delta?.type === 'input_json_delta')?.data.delta.partial_json).toBe('{"path":"a.ts"}')
    expect(events.find(e => e.event === 'message_delta')?.data.delta.stop_reason).toBe('tool_use')
    expect(warn).not.toHaveBeenCalled()
  })

  it('streams native reasoning as a thinking block before the answer', async () => {
    const { events } = await run([
      event('reasoningContentEvent', { text: 'Thinking step.' }),
      event('reasoningContentEvent', { signature: 'sig' }),
      event('assistantResponseEvent', { content: 'Answer.' })
    ])
    expect(blockLifecycleViolations(events)).toEqual([])
    expect(events.filter(e => e.event === 'content_block_start').map(e => e.data.content_block.type)).toEqual(['thinking', 'text'])
    expect(events.find(e => e.data.delta?.type === 'thinking_delta')?.data.delta.thinking).toBe('Thinking step.')
    expect(events.find(e => e.event === 'message_delta')?.data.delta.stop_reason).toBe('end_turn')
  })

  it('reports a content-filter refusal as an error carrying the upstream reason', async () => {
    const { events } = await run(refusalFrames)
    const error = events.find(e => e.event === 'error')
    expect(error?.data.error.type).toBe('invalid_request_error')
    expect(error?.data.error.message).toContain('claude-opus-5.5')
    expect(error?.data.error.message).toContain('CONTENT_FILTERED, CYBER')
    expect(error?.data.error.message).toContain('cannot continue this conversation')
    expect(events.some(e => e.event === 'message_delta')).toBe(false)
    expect(events.some(e => e.data.delta?.type === 'text_delta')).toBe(false)
    expect(blockLifecycleViolations(events)).toEqual([])
  })

  it('reports an in-stream exception as an error with its type', async () => {
    const { events } = await run([
      event('assistantResponseEvent', { content: 'Partial' }),
      exception('ThrottlingException', 'Too many requests')
    ])
    const error = events.find(e => e.event === 'error')
    expect(error?.data.error).toEqual({
      type: 'rate_limit_error',
      message: 'Kiro ThrottlingException for claude-opus-5.5: Too many requests'
    })
    expect(events.some(e => e.event === 'message_delta')).toBe(false)
    expect(blockLifecycleViolations(events)).toEqual([])
  })

  it('ends with max_tokens when content length is exceeded after answer text', async () => {
    const { events } = await run([
      event('assistantResponseEvent', { content: 'Long answer' }),
      exception('ContentLengthExceededException', 'Encountered unexpectedly high load')
    ])
    expect(events.some(e => e.event === 'error')).toBe(false)
    expect(events.find(e => e.event === 'message_delta')?.data.delta.stop_reason).toBe('max_tokens')
  })

  it('names the model and the dropped event types when a 200 stream has only unknown events', async () => {
    const { events } = await run([
      event('futureShinyEvent', { whatever: 1 }),
      event('futureShinyEvent', { whatever: 2 }),
      event('contextUsageEvent', { contextUsagePercentage: 1 })
    ])
    const error = events.find(e => e.event === 'error')
    expect(error?.data.error).toEqual({
      type: 'invalid_request_error',
      message: 'Kiro returned no content for claude-opus-5.5 (only unrecognized events: futureShinyEvent)'
    })
    const dropLogs = warn.mock.calls.filter(c => String(c[0]).includes('Dropped'))
    expect(dropLogs).toHaveLength(1)
    expect(String(dropLogs[0][0])).toContain('Dropped 2 unrecognized stream events model=claude-opus-5.5 types=futureShinyEvent')
  })

  it('reports reasoning without an answer as an explicit error', async () => {
    const { events } = await run([event('reasoningContentEvent', { text: 'Hmm.' })])
    expect(events.find(e => e.event === 'error')?.data.error).toEqual({
      type: 'invalid_request_error',
      message: 'Kiro returned no content for claude-opus-5.5 (reasoning only, no answer)'
    })
  })

  it('keeps an empty stream with no events retryable', async () => {
    const { events } = await run([])
    expect(events.find(e => e.event === 'error')?.data.error).toEqual({
      type: 'api_error',
      message: 'Kiro returned no content for claude-opus-5.5 (no events)'
    })
  })

  it('reports the length limit when it is hit during reasoning', async () => {
    const { events } = await run([
      event('reasoningContentEvent', { text: 'Long thought' }),
      exception('ContentLengthExceededException', 'Output too long')
    ])
    expect(events.find(e => e.event === 'error')?.data.error).toEqual({
      type: 'invalid_request_error',
      message: 'Kiro ContentLengthExceededException for claude-opus-5.5: Output too long'
    })
  })

  it('uses non-retryable status for deterministic empty ends on the non-streaming path', async () => {
    expect((await run([event('reasoningContentEvent', { text: 'Hmm.' })], false)).res.statusCode).toBe(400)
    expect((await run([event('futureShinyEvent', { a: 1 })], false)).res.statusCode).toBe(400)
    expect((await run([], false)).res.statusCode).toBe(500)
  })

  it('returns the refusal as an HTTP error on the non-streaming path', async () => {
    const { res } = await run(refusalFrames, false)
    expect(res.statusCode).toBe(400)
    expect(res.jsonBody.error.message).toContain('CONTENT_FILTERED, CYBER')
  })

  it('returns reasoning and text as blocks on the non-streaming path', async () => {
    const { res } = await run([
      event('reasoningContentEvent', { text: 'Why.' }),
      event('assistantResponseEvent', { content: 'Because.' })
    ], false)
    expect(res.jsonBody.content).toEqual([
      { type: 'thinking', thinking: 'Why.' },
      { type: 'text', text: 'Because.' }
    ])
  })
})

describe('Kiro request history', () => {
  it('does not replay earlier-turn thinking as assistant text', () => {
    const payload = buildKiroPayload({
      model: 'claude-opus-5.5',
      max_tokens: 1024,
      messages: [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: [
          { type: 'thinking', thinking: 'SECRET-REASONING', signature: '' },
          { type: 'text', text: 'A1' }
        ] },
        { role: 'user', content: 'q2' }
      ]
    } as any, 'conv-1', undefined) as any
    const history = payload.conversationState.history as any[]
    const assistant = history.find(h => h.assistantResponseMessage)?.assistantResponseMessage
    expect(assistant.content).toBe('A1')
    expect(JSON.stringify(payload)).not.toContain('SECRET-REASONING')
  })

  it('carries tool frames beside direct images, with their labels and ownership, including on replay', () => {
    const image = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } })
    const request = {
      model: 'claude-opus-5.5', max_tokens: 1024,
      tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
      messages: [
        { role: 'user', content: 'compare' },
        { role: 'assistant', content: ['a', 'b'].map(id => ({ type: 'tool_use', id, name: 'Read', input: {} })) },
        { role: 'user', content: [image('YQ=='), ...['Yg==', 'Yw=='].map((data, index) => ({
          type: 'tool_result', tool_use_id: index ? 'b' : 'a', content: [{ type: 'text', text: 'Frame at 1.000000 s' }, image(data)]
        }))] }
      ]
    }
    for (const replay of [false, true]) {
      const messages = replay ? [...request.messages, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }] : request.messages
      const { conversationState: state } = buildKiroPayload({ ...request, messages } as any, 'conv', undefined) as any
      const sent = (replay ? state.history.at(-2) : state.currentMessage).userInputMessage
      expect(sent.images?.map((item: any) => item.source.bytes)).toEqual(['YQ==', 'Yg==', 'Yw=='])
      expect(sent.userInputMessageContext.toolResults.map((item: any) => [item.toolUseId, item.content[0].text])).toEqual([
        ['a', 'Frame at 1.000000 s\n[Image 2]'], ['b', 'Frame at 1.000000 s\n[Image 3]']
      ])
    }
  })

  it('keeps tool calls and their results when dropping thinking from an agentic turn', () => {
    const payload = buildKiroPayload({
      model: 'claude-opus-5.5',
      max_tokens: 1024,
      tools: [{ name: 'Read', description: 'read', input_schema: { type: 'object', properties: {} } }],
      messages: [
        { role: 'user', content: 'read a.ts' },
        { role: 'assistant', content: [
          { type: 'thinking', thinking: 'SECRET-REASONING', signature: '' },
          { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.ts' } }
        ] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }] }
      ]
    } as any, 'conv-1', undefined) as any
    expect(JSON.stringify(payload)).not.toContain('SECRET-REASONING')
    const history = payload.conversationState.history as any[]
    const assistant = history.find(h => h.assistantResponseMessage)?.assistantResponseMessage
    expect(assistant.toolUses).toEqual([{ toolUseId: 't1', name: 'Read', input: { path: 'a.ts' } }])
    const results = payload.conversationState.currentMessage.userInputMessage.userInputMessageContext.toolResults
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ toolUseId: 't1', content: [{ text: 'file body' }] })
  })
})

describe('Kiro media delivery', () => {
  const data = 'S0lST19QUklWQVRFX0ZSQU1F'
  const request = {
    model: 'claude-opus-5.5', max_tokens: 512,
    tools: [{ name: 'Read', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'check' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'r', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r', content: [
        { type: 'text', text: 'Frame at 1.000000 s' },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }
      ] }] }
    ]
  } as const
  const config = { url: 'https://kiro.example/generateAssistantResponse', apiType: 'kiro' as const, key: '', headers: {} }
  beforeEach(() => { proxyFetch.mockReset() })
  afterEach(() => { vi.restoreAllMocks() })

  it.each(['http', 'stream', 'collect', 'network'])('does not leak rejected frames through %s', async failure => {
    const logs = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'log')]
    for (const log of logs) log.mockImplementation(() => {})
    const fragment = data.slice(7)
    if (failure === 'http') proxyFetch.mockResolvedValueOnce(new Response(`invalid image: ${fragment}`, { status: 400 }))
    else if (failure === 'network') proxyFetch.mockRejectedValueOnce(new Error(fragment))
    else proxyFetch.mockResolvedValueOnce({ ok: true, status: 200, body: bodyOf([exception('ValidationException', fragment)]) })
    const res = makeRes()
    await handleKiroRequest({ ...request, stream: failure === 'stream' } as any, config, res as any)
    expect(proxyFetch.mock.calls[0][2].privateDiagnostics).toBe(true)
    const sent = JSON.parse(proxyFetch.mock.calls[0][1].body).conversationState.currentMessage.userInputMessage
    expect(sent.images).toEqual([{ format: 'jpeg', source: { bytes: data } }])
    expect(JSON.stringify([res.written, res.jsonBody, ...logs.map(log => log.mock.calls)])).not.toContain(fragment)
    if (failure === 'stream') expect(res.written).toContain('event: error')
    else expect(res.jsonBody.type).toBe('error')
  })

  it('omits tool images explicitly on a route with vision disabled', async () => {
    proxyFetch.mockResolvedValueOnce(new Response('rejected', { status: 400 }))
    await handleKiroRequest(request as any, { ...config, visionOverride: false }, makeRes() as any)
    const body = proxyFetch.mock.calls[0][1].body
    expect(body).not.toContain(data)
    expect(body).toContain('Image unavailable')
  })
})

describe('Kiro tool screenshots', () => {
  const data = 'S0lST19QUklWQVRFX1NDUkVFTlNIT1Q='
  const fragment = data.slice(7, -3)
  const image = (bytes: string): AnthropicImageBlock => ({
    type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes }
  })
  const request: AnthropicRequest = {
    model: 'claude-opus-5.5', max_tokens: 512,
    tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
    messages: [
      { role: 'user', content: 'inspect' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [
        { type: 'text', text: 'Screenshot' }, image(data)
      ] }] }
    ]
  }
  const config: BackendConfig = { url: 'https://kiro.example/generateAssistantResponse', apiType: 'kiro', key: '' }
  let logs: unknown[][]
  beforeEach(() => {
    proxyFetch.mockReset()
    logs = []
    for (const method of ['log', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => { logs.push(args) })
    }
  })
  afterEach(() => { vi.restoreAllMocks() })

  async function send(input = request, route = config) {
    const res = makeRes()
    await handleKiroRequest(input, route, res as any)
    expect(proxyFetch).toHaveBeenCalledOnce()
    const [, init, options] = proxyFetch.mock.calls[0]
    expect(JSON.stringify([res.jsonBody, res.written, [...res.headers], logs])).not.toContain(fragment)
    return { res, state: JSON.parse(init.body).conversationState, options }
  }

  it.each([false, true])('pairs parallel results with direct and multiple tool images after merging (history: %s)', async replay => {
    const messages: AnthropicRequest['messages'] = [
      { role: 'user', content: [image('eA==')] },
      { role: 'assistant', content: ['a', 'b'].map(id => ({ type: 'tool_use', id, name: 'Read', input: { id } })) },
      { role: 'user', content: [image('YQ=='), { type: 'text', text: 'compare' }, {
        type: 'tool_result', tool_use_id: 'b', content: [
          { type: 'text', text: 'first' }, image(data), { type: 'text', text: 'second' }, image('data:image/jpeg;base64,Yg==')
        ]
      }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [image('Yw==')] }] }
    ]
    if (replay) messages.push({ role: 'assistant', content: 'done' }, { role: 'user', content: 'again' })
    proxyFetch.mockResolvedValueOnce(new Response(bodyOf([event('assistantResponseEvent', { content: 'OK' })])))
    const { res, state, options } = await send({ ...request, messages, stream: false })
    expect(options?.privateDiagnostics).toBe(true)
    expect(res.jsonBody.content).toEqual([{ type: 'text', text: 'OK' }])
    const sent = (replay ? state.history.at(-2) : state.currentMessage).userInputMessage
    expect(sent.content).toBe('compare')
    expect(sent.images).toEqual([
      { format: 'png', source: { bytes: 'YQ==' } }, { format: 'png', source: { bytes: data } },
      { format: 'jpeg', source: { bytes: 'Yg==' } }, { format: 'png', source: { bytes: 'Yw==' } }
    ])
    expect(sent.userInputMessageContext.toolResults).toEqual([
      { toolUseId: 'b', status: 'success', content: [{ text: 'first\n[Image 2]\nsecond\n[Image 3]' }] },
      { toolUseId: 'a', status: 'success', content: [{ text: '[Image 4]' }] }
    ])
    if (replay) expect(state.currentMessage.userInputMessage.images).toBeUndefined()
  })

  it('keeps labels and text when replaying a tool image without active tools', async () => {
    proxyFetch.mockResolvedValueOnce(new Response(bodyOf([event('assistantResponseEvent', { content: 'OK' })])))
    const { state, options } = await send({ ...request, tools: [] })
    const sent = state.currentMessage.userInputMessage
    expect(sent.images).toEqual([{ format: 'png', source: { bytes: data } }])
    expect(sent.content).toContain('[Tool Result (a)]\nScreenshot\n[Image 1]')
    expect(sent.userInputMessageContext).toBeUndefined()
    expect(options?.privateDiagnostics).toBe(true)
  })

  it.each([{ visionOverride: false }, { model: 'deepseek-chat' }])('strips direct and tool images for a non-vision route (%j)', async route => {
    proxyFetch.mockResolvedValueOnce(new Response(bodyOf([event('assistantResponseEvent', { content: 'OK' })])))
    const messages: AnthropicRequest['messages'] = [
      { role: 'user', content: [image('YQ=='), { type: 'text', text: 'inspect' }] }, ...request.messages.slice(1)
    ]
    const { state } = await send({ ...request, messages }, { ...config, ...route })
    expect(JSON.stringify(state)).not.toMatch(/"images"|YQ==|S0lST19QUklW/)
    expect(state.history[0].userInputMessage.content).toBe('inspect')
    expect(state.currentMessage.userInputMessage.userInputMessageContext.toolResults[0].content)
      .toEqual([{ text: 'Screenshot\n[Image unavailable.]' }])
  })

  it('does not assign a number to a missing or URL image, or send its location', async () => {
    proxyFetch.mockResolvedValueOnce(new Response(bodyOf([event('assistantResponseEvent', { content: 'OK' })])))
    const { state } = await send({ ...request, messages: [
      ...request.messages.slice(0, 2),
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [
        image('data:image/png;base64,'), { type: 'image', source: { type: 'url', url: 'https://private.example/image' } }, image(data)
      ] }] }
    ] })
    const sent = state.currentMessage.userInputMessage
    expect(sent.images).toEqual([{ format: 'png', source: { bytes: data } }])
    expect(sent.userInputMessageContext.toolResults[0].content)
      .toEqual([{ text: '[Image unavailable.]\n[Image unavailable.]\n[Image 1]' }])
    expect(JSON.stringify([state, logs])).not.toContain('private.example')
  })

  it('does not change how text-only tool results or errors are delivered', async () => {
    proxyFetch.mockResolvedValueOnce(new Response('Account disabled', { status: 403 }))
    const { state, res, options } = await send({ ...request, messages: [
      ...request.messages.slice(0, 2),
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [
        { type: 'text', text: 'first' }, { type: 'text', text: 'second' }
      ] }] }
    ] })
    expect(options?.privateDiagnostics).not.toBe(true)
    expect(state.currentMessage.userInputMessage.userInputMessageContext.toolResults[0].content).toEqual([{ text: 'firstsecond' }])
    expect(res.jsonBody.error).toEqual({ type: 'permission_error', message: 'Account disabled' })
  })

  it.each([
    [400, 'Invalid image data.', '', 'invalid_request_error', 'Invalid image.'],
    [422, 'Rejected.', 'image_input_not_supported', 'invalid_request_error', 'This model does not support image input.'],
    [422, 'Image dimensions exceed max allowed size.', '', 'invalid_request_error', 'Invalid image.'],
    [400, 'This model does not support image input.', '', 'invalid_request_error', 'This model does not support image input.'],
    [400, 'Invalid image output format.', '', 'invalid_request_error', 'withheld'],
    [413, 'Invalid image.', 'context_length_exceeded', 'context_length_exceeded', 'prompt is too long'],
    [413, 'Invalid image.', 'payload_too_large', 'request_too_large', 'payload is too large'],
    [429, 'Invalid image.', '', 'rate_limit_error', 'rate limit'],
    [429, 'Invalid image.', 'insufficient_quota', 'insufficient_quota', 'quota'],
    [503, 'Invalid image.', '', 'api_error', 'withheld']
  ] as const)('keeps HTTP %i recovery and retry policy without echoing the failure (case %#)', async (status, message, code, type, signal) => {
    const body = JSON.stringify({ error: { type: fragment, message: `${message} ${fragment}`, code } })
    proxyFetch.mockResolvedValueOnce(new Response(body, { status, headers: { 'retry-after': '120' } }))
    const { res, options, state } = await send()
    expect(state.currentMessage.userInputMessage.images[0].source.bytes).toBe(data)
    expect(options?.privateDiagnostics).toBe(true)
    expect(res.statusCode).toBe(status)
    expect(res.jsonBody.error).toEqual({ type, message: expect.stringContaining(signal) })
    expect(res.headers.has('retry-after')).toBe(false)
    expect(res.headers.get('x-should-retry')).toBe(type === 'insufficient_quota' ? 'false' : undefined)
  })

  it.each([true, false])('withholds upstream error text, unknown event names and refusals (stream: %s)', async stream => {
    const refusal = { category: fragment, explanation: fragment }
    for (const [frame, message] of [
      [exception('ValidationException', `Invalid image. ${fragment}`), 'Invalid image.'],
      [event(fragment, { detail: fragment }), 'unrecognized events'],
      [event('metadataEvent', { stopReason: 'CONTENT_FILTERED', stopDetails: { refusal } }), 'refused']
    ] as const) {
      proxyFetch.mockReset().mockResolvedValueOnce(new Response(bodyOf([frame])))
      const { res } = await send({ ...request, stream })
      const error = stream ? parseSSEEvents([res.written]).at(-1)?.data.error : res.jsonBody.error
      expect(error).toEqual({ type: 'invalid_request_error', message: expect.stringContaining(message) })
    }
  })

  it('hides transport details even when the only image belongs to an earlier tool result', async () => {
    proxyFetch.mockRejectedValueOnce(new Error(`send failed: ${fragment}`))
    const { res, options } = await send({ ...request, messages: [
      ...request.messages, { role: 'assistant', content: 'done' }, { role: 'user', content: 'again' }
    ] })
    expect(options?.privateDiagnostics).toBe(true)
    expect(res.jsonBody.error.type).toBe('api_error')
  })
})

describe('Kiro adapter error replies', () => {
  const TOKEN = 'aoaAAAAAGnExampleAccessTokenValue0123456789abcdefghij'

  it('keeps the account reason but no private diagnostics in an HTTP refusal or its log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const body = JSON.stringify({ message: `${gatewayRefusal} ${TOKEN}` })
      proxyFetch.mockReset().mockResolvedValueOnce(new Response(body, { status: 403 }))
      const res = makeRes()
      await handleKiroRequest(
        { model: 'test-model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } as any,
        { url: 'https://gateway.example/generateAssistantResponse', apiType: 'kiro', key: '', headers: { authorization: `Bearer ${TOKEN}` } } as any,
        res as any,
      )
      expect(res.statusCode).toBe(403)
      for (const output of [res.jsonBody.error.message, JSON.stringify(log.mock.calls)]) {
        expect(output).toContain(accountReason)
        expect(output).not.toMatch(privateDiagnostics)
        expect(output).not.toContain(TOKEN)
      }
    } finally { log.mockRestore(); proxyFetch.mockReset() }
  })

  it('keep the access token out of the log and the reply', async () => {
    const logged: unknown[][] = []
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args) })
    }
    proxyFetch.mockReset()
    proxyFetch.mockResolvedValueOnce({ ok: false, status: 403, text: async () => `${'x'.repeat(490)}${TOKEN} is not allowed` })
    const res = makeRes()

    await handleKiroRequest(
      { model: 'claude-opus-5.5', max_tokens: 1024, stream: true, messages: [{ role: 'user', content: 'hi' }] } as any,
      { url: 'https://kiro.example/generateAssistantResponse', apiType: 'kiro', key: '', headers: { authorization: `Bearer ${TOKEN}` } } as any,
      res as any
    )

    expect(res.statusCode).toBe(403)
    expect(JSON.stringify(logged)).toContain('Kiro error 403')
    expect(JSON.stringify(logged)).not.toMatch(/aoaAAAA|ExampleAccessToken/)
    expect(JSON.stringify(res.jsonBody)).not.toMatch(/aoaAAAA|ExampleAccessToken/)
    vi.restoreAllMocks()
  })
})
