import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import type { Response as ExpressResponse } from 'express'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { StreamDiagnostics } from '../../../src/main/services/proxy-fetch'
import type { AnthropicRequest, BackendConfig } from '../../../src/main/openai-compat-router/types'

const { fetchMock, info } = vi.hoisted(() => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, info: vi.fn() }
})
vi.mock('electron', () => ({ session: {
  fromPartition: () => ({ setProxy: async () => {} }),
  defaultSession: { resolveProxy: async () => 'DIRECT' },
} }))
vi.mock('electron-log/main.js', () => ({ default: { create: () => ({
  info, transports: { file: { getFile: () => undefined }, console: {} },
}) } }))
vi.mock('../../../src/main/foundation/config.service', () => ({
  getConfig: () => ({ network: {} }), onNetworkConfigChange: vi.fn(),
}))
vi.mock('../../../src/main/foundation/logging', async () => import('../../../src/main/foundation/logging/http-transport'))

import { setHttpLogging } from '../../../src/main/foundation/logging'
import { handleMessagesRequest } from '../../../src/main/openai-compat-router/server/request-handler'
import { streamOpenAIResponsesToAnthropic } from '../../../src/main/openai-compat-router/stream/openai-responses-stream'

const requestId = '38ace4a7-9567-49b2-a8cf-947b0e5aca37'
const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`
const completed = frame({ type: 'response.completed', response: { status: 'completed' } })
const text = frame({ type: 'response.output_text.delta', delta: 'private-text-汉' })
const tool = frame({ type: 'response.output_item.added', item: { type: 'function_call', name: 'private-tool', call_id: 'private-call' } })
const sse = (body: BodyInit, id = requestId) => new Response(body, {
  headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-request-id': id },
})
const lines = () => info.mock.calls.map(([line]) => String(line))
const summaries = () => lines().filter(line => line.includes('◀ Stream '))
const streamId = (line: string) => line.match(/stream_id=(\d+)/)?.[1]

function start(apiType: BackendConfig['apiType'] = 'responses', input: Partial<AnthropicRequest> = {}) {
  const path = apiType === 'responses' ? 'responses' : apiType === 'chat_completions' ? 'chat/completions' : 'messages'
  const response = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(), write: vi.fn(() => true), end: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(),
  })
  const done = handleMessagesRequest({
    model: 'test', max_tokens: 60, stream: true, messages: [{ role: 'user', content: 'private-prompt' }], ...input,
  }, {
    url: `https://gateway.invalid/v1/${path}`, key: 'fixture', apiType, visionOverride: true,
  }, response as unknown as ExpressResponse)
  return { done, response }
}

function openStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(value) { controller = value } })
  return { body, send: (data: string) => controller.enqueue(Buffer.from(data)), controller }
}

beforeEach(() => {
  for (const level of ['log', 'debug', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
  fetchMock.mockReset()
  setHttpLogging(true)
})
afterEach(() => { setHttpLogging(false); vi.restoreAllMocks() })

it('distinguishes a reset after 900s of keep-alives from continuing output without reading the body twice', async () => {
  let now = 100
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const stream = openStream()
  const upstream = sse(stream.body)
  const clone = vi.spyOn(upstream, 'clone')
  fetchMock.mockImplementationOnce(async () => { now += 8; return upstream })
  const { done, response } = start()
  await setImmediate()
  now = 150
  const startEvent = frame({ type: 'response.created' })
  stream.send(startEvent + text.slice(0, 12))
  await setImmediate()
  now = 210
  stream.send(text.slice(12))
  await setImmediate()
  expect(response.write.mock.calls.flat().join('')).toContain('private-text-汉')
  now = 890_100
  const keepAlive = ': private-comment\n\n' + frame({ type: 'ping' })
  stream.send(keepAlive)
  await setImmediate()
  expect(summaries()).toEqual([])
  now = 900_100
  stream.controller.error(Object.assign(new Error('private-error'), { cause: { code: 'ECONNRESET' } }))
  await done

  expect(clone).not.toHaveBeenCalled()
  expect(response.write.mock.calls.flat().join('')).toContain('event: error')
  expect(summaries()).toHaveLength(1)
  const [line] = summaries()
  expect(line).toContain('status=200 route=direct headers_ms=8 duration_ms=900000')
  expect(line).toContain('first_data_ms=50 last_data_ms=890000 last_output_ms=110 last_output=text')
  expect(line).toContain(`bytes=${Buffer.byteLength(startEvent + text + keepAlive)} events=3 comments=1 last_event=ping`)
  expect(line).toContain(`end=stream_error code=ECONNRESET request_id=${requestId}`)
  expect(line).not.toMatch(/private|fixture|gateway|https:|\n/)
  expect(lines().join('')).not.toMatch(/Body omitted|private-text|private-comment|private-error/)
})

it('keeps interleaved requests distinct and rejects untrusted event names and request IDs', async () => {
  const first = openStream()
  fetchMock.mockResolvedValueOnce(sse(first.body, 'private-header'))
  const slow = start()
  await setImmediate()
  first.send(frame({ type: 'response.reasoning_summary_text.delta', delta: 'private-thoughts' }))
  fetchMock.mockResolvedValueOnce(sse(tool + frame({ type: 'response.function_call_arguments.delta', delta: '{"value":"private-args"}' }) + completed))
  await start().done
  first.send(frame({ type: 'private-event' }))
  first.controller.close()
  await slow.done

  const requests = lines().filter(line => line.includes('▶ POST')).map(streamId)
  expect(new Set(requests).size).toBe(2)
  expect(lines().filter(line => line.includes('◀ ✓ 200')).map(streamId)).toEqual(requests)
  expect(summaries().map(streamId)).toEqual([...requests].reverse())
  const [call, thinking] = summaries()
  expect(call).toMatch(/last_output=tool .*last_event=response.completed end=completed/)
  expect(thinking).toMatch(/last_output=thinking .*last_event=other end=eof/)
  expect(thinking).not.toContain('request_id=')
  expect(summaries().join('')).not.toContain('private')
})

it('does not report completion when final tool validation rejects the output', async () => {
  fetchMock.mockResolvedValueOnce(sse(tool + frame({ type: 'response.function_call_arguments.delta', delta: '{"value":"partial' }) + completed))
  const { done, response } = start()
  await done
  expect(summaries()[0]).toContain('last_event=response.completed end=rejected')
  expect(response.write.mock.calls.flat().join('')).toContain('event: error')
})

it('classifies a client abort before any bytes separately from an upstream reset', async () => {
  const stream = openStream()
  fetchMock.mockImplementationOnce(async (_url, init) => {
    init.signal.addEventListener('abort', () => stream.controller.error(Object.assign(new Error('private-error'), { code: 'private-code' })))
    return sse(stream.body)
  })
  const { response, done } = start()
  await setImmediate()
  response.emit('close')
  await done
  expect(summaries()[0]).toContain('first_data_ms=none last_data_ms=none last_output_ms=none last_output=none')
  expect(summaries()[0]).toContain('bytes=0 events=0 comments=0 last_event=none end=aborted code=other')
})

it('attributes a collected retry to the successful Chat Completions attempt only', async () => {
  fetchMock.mockResolvedValueOnce(new Response('stream must be set to true', { status: 400 }))
    .mockResolvedValueOnce(sse(frame({ choices: [{ delta: { reasoning_content: 'private-thinking' } }] }) + 'data: [DONE]\n\n'))
  const { done, response } = start('chat_completions', { stream: false })
  await done
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ content: [{ type: 'thinking', thinking: 'private-thinking' }] }))
  expect(summaries()).toHaveLength(1)
  expect(summaries()[0]).toMatch(/last_output=thinking .*events=2 comments=0 last_event=\[DONE\] end=completed/)
  expect(streamId(summaries()[0])).toBe(streamId(lines().filter(line => line.includes('▶ POST'))[1]))
})

it('does not count empty output or keep-alives as progress on a repaired Anthropic stream', async () => {
  fetchMock.mockResolvedValueOnce(sse(frame({ type: 'content_block_delta', delta: { type: 'text_delta', text: ' ' } }) + frame({ type: 'ping' })))
  await start('anthropic_passthrough').done
  expect(summaries()[0]).toMatch(/last_output_ms=none last_output=none .*last_event=ping end=eof/)
})

it('does not start or resume diagnostics across a developer-mode toggle', async () => {
  for (const enabled of [false, true]) {
    setHttpLogging(enabled)
    const stream = openStream()
    fetchMock.mockResolvedValueOnce(sse(stream.body))
    const { done } = start()
    await setImmediate()
    stream.send(text)
    await setImmediate()
    setHttpLogging(false)
    setHttpLogging(true)
    stream.controller.close()
    await done
    expect(summaries()).toEqual([])
  }
})

it('suppresses private HTTP requests and independently suppresses private streams', async () => {
  fetchMock.mockResolvedValueOnce(sse(text + completed))
  await start('responses', { messages: [{ role: 'user', content: [{ type: 'image', source: {
    type: 'base64', media_type: 'image/png', data: 'ZmFrZQ==',
  } }] }] }).done
  expect(fetchMock).toHaveBeenCalledOnce()
  expect(info).not.toHaveBeenCalled()
  const diagnostics: StreamDiagnostics = { log: { id: 1, enabled: () => true, write: info }, started: 0, headersMs: 1, route: 'direct', status: 200 }
  const sink = { write: vi.fn(), end: vi.fn() } as unknown as ExpressResponse
  await streamOpenAIResponsesToAnthropic(sse(text + completed).body, sink, 'test', false, undefined, true, diagnostics)
  expect(info).not.toHaveBeenCalled()
})
