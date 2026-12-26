import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Response as ExpressResponse } from 'express'
import { handleMessagesRequest } from '../../../src/main/openai-compat-router/server/request-handler'
import { proxyFetch } from '../../../src/main/services/proxy-fetch'

vi.mock('../../../src/main/services/proxy-fetch', () => ({ proxyFetch: vi.fn() }))

const marker = 'c3ludGhldGljLWltYWdlLWVjaG8='
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: marker } } as const
const failure = JSON.stringify({ type: 'error', error: { type: 'context_length_exceeded', message: marker }, trace: marker })
const native = 'https://api.anthropic.com/v1/messages'
const compatible = 'https://gateway.invalid/v1/messages'

afterEach(() => { vi.restoreAllMocks() })

async function relay(reply: Response | Error, input: 'direct' | 'tool' | 'text', stream = false, url = compatible) {
  const logs: string[] = []
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args.join(' ')) })
  }
  if (reply instanceof Error) vi.mocked(proxyFetch).mockRejectedValueOnce(reply)
  else vi.mocked(proxyFetch).mockResolvedValueOnce(reply)
  const headers = new Map<string, string>()
  const res = {
    statusCode: 200, body: '', writableEnded: false, on: vi.fn(),
    status(code: number) { this.statusCode = code; return this },
    setHeader: (key: string, value: string) => headers.set(key.toLowerCase(), value),
    hasHeader: (key: string) => headers.has(key.toLowerCase()),
    removeHeader: (key: string) => headers.delete(key.toLowerCase()),
    write(chunk: string | Buffer) { this.body += chunk; return true },
    end(chunk = '') { this.body += chunk; this.writableEnded = true },
    json(body: unknown) { this.end(JSON.stringify(body)) },
  }
  const content = input === 'text' ? 'hello' : input === 'direct' ? [image]
    : [{ type: 'tool_result' as const, tool_use_id: 'call_image', content: [image] }]
  await handleMessagesRequest({ model: 'claude-test', messages: [{ role: 'user', content }], max_tokens: 80, stream },
    { url, key: 'fixture', model: 'claude-test', apiType: 'anthropic_passthrough' }, res as unknown as ExpressResponse, { debug: true })
  if (input !== 'text') {
    expect([res.body, ...headers.values(), ...logs].join('\n')).not.toContain(marker)
    expect(vi.mocked(proxyFetch).mock.calls.at(-1)?.[2]).toMatchObject({ privateDiagnostics: true })
  }
  return { ...res, headers }
}

describe('Anthropic image privacy', () => {
  it('keeps quota classification and retry policy without HTTP error echoes', async () => {
    const res = await relay(new Response(JSON.stringify({ error: { type: marker, message: `quota exhausted ${marker}` } }), { status: 429 }), 'tool')
    expect(res.statusCode).toBe(429)
    expect(res.headers.get('x-should-retry')).toBe('false')
    expect(JSON.parse(res.body).error.type).toBe('insufficient_quota')
  })

  it.each([true, false])('rejects an HTTP 200 error envelope (stream=%s)', async stream => {
    const res = await relay(Response.json(JSON.parse(failure)), 'direct', stream, native)
    expect(res.statusCode).toBeGreaterThanOrEqual(400)
    expect(JSON.parse(res.body).error.type).toBe('context_length_exceeded')
  })

  it.each([native, compatible])('retains a known rate limit on a stream ending without a newline from %s', async url => {
    const body = `data: ${JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: marker } })}`
    const res = await relay(new Response(body), 'direct', true, url)
    expect(res.body).toContain('rate_limit_error')
    expect(res.body).not.toContain('event: message_stop')
  })

  it('withholds transport exception details', async () => {
    const res = await relay(new Error(marker), 'direct')
    expect(res.statusCode).toBe(500)
  })

  it.each([native, compatible])('withholds a fragmented stream error from %s', async url => {
    const body = new ReadableStream({ start(controller) {
      for (const part of ['event: err', 'or\r\ndata: ', failure, '\r\n\r', '\n']) controller.enqueue(Buffer.from(part))
      controller.close()
    } })
    const res = await relay(new Response(body, { headers: { 'content-type': 'text/event-stream' } }), 'tool', true, url)
    expect(res.body).toContain('event: error')
    expect(res.body).toContain('context_length_exceeded')
    expect(res.body).toContain('context window')
    expect(res.body).not.toContain('event: message_stop')
  })

  it('preserves native thinking, signatures and original SSE framing for image requests', async () => {
    const body = 'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hello"}}\r\n\r\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"signed"}}\n\n'
    expect((await relay(new Response(body), 'direct', true, native)).body).toBe(body)
  })

  it('keeps successful image replies intact and normal text failures actionable', async () => {
    const message = JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'yellow' }], usage: { input_tokens: 42, output_tokens: 2 } })
    expect((await relay(new Response(message), 'direct')).body).toBe(message)
    const refusal = await relay(new Response('{"type":"error","error":{"type":"invalid_request_error","message":"choose a model"}}', { status: 400 }), 'text')
    expect(refusal.body).toContain('choose a model')
  })
})
