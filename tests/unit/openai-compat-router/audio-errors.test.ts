import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleMessagesRequest } from '../../../src/main/openai-compat-router/server/request-handler'
import { handleResponsesRequest } from '../../../src/main/openai-compat-router/server/codex-responses-handler'
import type { AnthropicRequest } from '../../../src/main/openai-compat-router/types'
import { MODEL_RESPONSE_INTEGRITY } from '../../../src/shared/constants/model-response-integrity'

const { proxyFetch } = vi.hoisted(() => ({ proxyFetch: vi.fn() }))
vi.mock('../../../src/main/services/proxy-fetch', () => ({ proxyFetch }))

const payload = 'CROSS/BOUNDARY'.repeat(4) + 'HIDDEN/TAIL='
const tail = 'HIDDEN/TAIL='
const fragments = [payload, payload.slice(8, 17), tail, tail.replace('/', '\\/')]
const settings = { url: 'https://example.invalid/v1/responses', key: 'fixture', audioInput: true }
const logs: unknown[] = []

beforeEach(() => {
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args) => { logs.push(args) })
})
afterEach(() => { logs.length = 0; proxyFetch.mockReset(); vi.restoreAllMocks() })

async function send(route: string, withAudio = true, stream = false, apiType: 'responses' | 'chat_completions' = 'responses') {
  const chunks: string[] = []
  const reply = {
    status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn(), hasHeader: () => false,
    on: vi.fn(), off: vi.fn(), end: vi.fn(), write: (chunk: unknown) => chunks.push(String(chunk))
  }
  const config = { ...settings, apiType }
  if (route === 'messages') {
    const messages: AnthropicRequest['messages'] = withAudio ? [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [
      { type: 'audio', source: { type: 'base64', media_type: 'audio/wav', data: payload } }
    ] }] }] : [{ role: 'user', content: 'hello' }]
    const input_schema = {
      type: 'object' as const, properties: { item: { type: 'string', $ref: '#/$defs/item' } }, $defs: { item: { type: 'string' } }
    }
    const tools = [{ name: 'inspect', input_schema }]
    await handleMessagesRequest({ messages, tools, model: 'fixture', max_tokens: 50, stream }, config, reply as never, { debug: true })
  } else {
    const input = withAudio ? [{ type: 'function_call_output', call_id: 'a', output: [{ type: 'input_audio', audio_url: `data:audio/wav;base64,${payload}` }] }] : 'hello'
    await handleResponsesRequest({ model: 'fixture', input, stream }, config, reply as never, { debug: true })
  }
  const visible = [...logs, ...reply.json.mock.calls, ...reply.setHeader.mock.calls, chunks.join('')]
  const transcript = JSON.stringify(visible).replaceAll('\\', '')
  for (const fragment of fragments) expect(transcript).not.toContain(fragment.replaceAll('\\', ''))
  expect(proxyFetch.mock.calls[0][2].privateDiagnostics === true).toBe(withAudio)
  return { reply, wire: chunks.join('') }
}

it.each(['messages', 'responses'])('protects image-only rejections on %s even with audio disabled', async route => {
  const reply = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn(), hasHeader: () => false, on: vi.fn(), off: vi.fn(), end: vi.fn() }
  const config = { ...settings, apiType: 'responses' as const, audioInput: false, visionOverride: true }
  proxyFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: tail } }), { status: 400 }))
  if (route === 'messages') {
    await handleMessagesRequest({ model: 'fixture', max_tokens: 50, messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: payload } }
    ] }] }, config, reply as never)
  } else {
    await handleResponsesRequest({ model: 'fixture', input: [{ type: 'function_call_output', call_id: 'a', output: [
      { type: 'input_image', image_url: `data:image/png;base64,${payload}` }
    ] }] }, config, reply as never)
  }
  expect(JSON.stringify([logs, reply.json.mock.calls])).not.toContain(tail)
  expect(proxyFetch.mock.calls[0][2].privateDiagnostics).toBe(true)
})

it('delivers transcription text without copying it into production logs', async () => {
  const delta = { type: 'response.output_text.delta', delta: 'PRIVATE_TRANSCRIPT' }
  const complete = { type: 'response.completed', response: { status: 'completed', output: [] } }
  const body = [delta, complete].map(item => `event: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`).join('')
  proxyFetch.mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
  const { wire } = await send('messages', true, true)
  expect(wire).toContain('PRIVATE_TRANSCRIPT')
  expect(JSON.stringify(logs)).not.toContain('PRIVATE_TRANSCRIPT')
})

it.each([401, 402, 413, 429])('never resends private HTTP %s rejections that echo $ref', async status => {
  proxyFetch.mockResolvedValueOnce(new Response(`$ref ${tail}`, { status }))
  const { reply } = await send('messages')
  expect(proxyFetch).toHaveBeenCalledOnce()
  expect(reply.status).toHaveBeenCalledWith(status)
})

it('still repairs a rejected schema once, then protects the retry error and quota decision', async () => {
  proxyFetch.mockResolvedValueOnce(new Response('unsupported $ref', { status: 400 }))
    .mockResolvedValueOnce(new Response(`insufficient_quota ${tail}`, { status: 429 }))
  const { reply } = await send('messages')
  expect(proxyFetch).toHaveBeenCalledTimes(2)
  expect(proxyFetch.mock.calls[1][2].privateDiagnostics).toBe(true)
  expect(reply.status).toHaveBeenCalledWith(429)
  expect(reply.setHeader).toHaveBeenCalledWith('x-should-retry', 'false')
})

describe.each(['messages', 'responses'])('%s audio error privacy', route => {
  it.each([
    [413, 'context_length_exceeded', 'context_length_exceeded', false, payload],
    [413, 'payload_too_large', 'request_too_large', false, payload.slice(8, 17)],
    [400, 'insufficient_quota', 'insufficient_quota', true, payload],
    [429, 'insufficient_quota', 'insufficient_quota', true, tail],
    [429, 'rate_limit_exceeded', 'rate_limit_error', false, tail.replace('/', '\\/')]
  ] as const)('preserves HTTP %s / %s without relaying upstream fields', async (status, code, expected, refused, fragment) => {
    const body = JSON.stringify({ error: { type: `vendor-${fragment}`, code, message: `unsafe ${fragment}; stream must be set to true` } }).replaceAll('/', '\\/')
    proxyFetch.mockResolvedValueOnce(new Response(body, { status, headers: {
      'retry-after': '300', 'www-authenticate': `Bearer error="invalid_token", error_description="${tail}"`
    } }))
    const { reply } = await send(route)
    expect(proxyFetch).toHaveBeenCalledOnce()
    expect(reply.status).toHaveBeenCalledWith(status)
    expect(reply.json.mock.calls[0][0].error.type).toBe(expected)
    expect(reply.json.mock.calls[0][0].error.message).not.toContain('unsafe')
    expect(reply.setHeader.mock.calls.some(([name, value]) => name === 'x-should-retry' && value === 'false')).toBe(refused)
    expect(reply.setHeader.mock.calls.some(([name]) => name === 'retry-after')).toBe(false)
  })

  it.each([
    [400, 'prompt is too long: 210000 tokens > 200000 maximum'],
    [413, 'prompt is too long: 210000 tokens > 200000 maximum'],
    [422, 'maximum context length exceeded'],
  ] as const)(
    'keeps context recovery for a message-only HTTP %s rejection', async (status, reason) => {
      const error = { type: 'invalid_request_error', message: `${reason}: ${tail}` }
      proxyFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error }), { status }))
      const { reply } = await send(route)
      expect(reply.status).toHaveBeenCalledWith(status)
      expect(reply.json.mock.calls[0][0].error.type).toBe('context_length_exceeded')
      expect(reply.json.mock.calls[0][0].error.message).toContain('context window exceeded')
    })

  it('does not override an explicit body-size rejection with a quoted prompt', async () => {
    const error = { code: 'payload_too_large', message: `quoted: prompt is too long ${tail}` }
    proxyFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error }), { status: 413 }))
    const { reply } = await send(route)
    expect(reply.json.mock.calls[0][0].error.type).toBe('request_too_large')
  })

  it('retains ordinary diagnostics and vendor wording on a text-only request to an audio model', async () => {
    proxyFetch.mockResolvedValueOnce(new Response('Vendor diagnostic', { status: 400 }))
    const { reply } = await send(route, false)
    expect(reply.json.mock.calls[0][0].error.message).toContain('Vendor diagnostic')
  })

  it('rejects a JSON failure inside HTTP 200 without forwarding echoed output', async () => {
    const output = [{ type: 'message', content: [{ type: 'output_text', text: tail }] }]
    proxyFetch.mockResolvedValueOnce(new Response(JSON.stringify({ status: 'failed', error: { message: payload }, output })))
    const { reply } = await send(route)
    expect(reply.status).toHaveBeenCalledWith(500)
    expect(reply.json.mock.calls[0][0].error.message).toContain('The model response failed')
  })

  it('preserves a local tool rejection but not a gateway or transport error with identical wording', async () => {
    const invalid = { type: 'function_call', id: 'tool', name: 'inspect', arguments: `{"audio":"${tail}` }
    const message = MODEL_RESPONSE_INTEGRITY.invalid
    proxyFetch.mockResolvedValueOnce(Response.json({ status: 'completed', output: [invalid] }))
      .mockResolvedValueOnce(Response.json({ response: { status: 'failed', error: { message, detail: payload } } }))
      .mockRejectedValueOnce(new Error(message))
    const local = await send(route)
    expect(local.reply.json.mock.calls[0][0].error.message).toBe(message)
    const gateway = await send(route)
    const transport = await send(route)
    for (const failure of [gateway, transport]) {
      expect(failure.reply.status).toHaveBeenCalledWith(500)
      expect(failure.reply.json.mock.calls[0][0].error.message).toContain('withheld')
    }
  })

  it('protects network failures even when only the last bytes are echoed', async () => {
    proxyFetch.mockRejectedValueOnce(new Error(`connection closed ${tail}`))
    const { reply } = await send(route)
    expect(reply.status).toHaveBeenCalledWith(500)
    expect(reply.json.mock.calls[0][0].error.message).toContain('withheld')
  })

  it.each(['responses', 'chat_completions'] as const)('protects fragmented %s errors with no matching prefix', async wireType => {
    const event = { type: 'error', error: { message: tail, code: tail } }
    const bytes = new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
    const stream = new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length; i += 4) controller.enqueue(bytes.subarray(i, i + 4))
      controller.close()
    } })
    proxyFetch.mockResolvedValueOnce(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }))
    const { wire } = await send(route, true, true, wireType)
    expect(wire).toContain('The model response failed')
  })
})
