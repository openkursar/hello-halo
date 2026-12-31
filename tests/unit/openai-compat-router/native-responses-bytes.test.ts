import type { Response as ExpressResponse } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleResponsesRequest } from '../../../src/main/openai-compat-router/server/codex-responses-handler'
import { proxyFetch } from '../../../src/main/services/proxy-fetch'
import { MODEL_RESPONSE_INTEGRITY } from '../../../src/shared/constants/model-response-integrity'

vi.mock('../../../src/main/services/proxy-fetch', () => ({ proxyFetch: vi.fn() }))

const tool = { type: 'function', name: 'record', parameters: { type: 'object' } }
const namespace = { type: 'namespace', name: 'mcp__local__', tools: [tool] }
const call = {
  type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'mcp__local__record',
  arguments: JSON.stringify({ value: 'A\uFFFD中文🙂\nB' }), status: 'completed',
}
const restored = { ...call, name: tool.name, namespace: namespace.name }
const done = (item = call) => ({ type: 'response.output_item.done', output_index: 0, item })
const completed = (item = call) => ({
  type: 'response.completed',
  response: { status: 'completed', output: [item], usage: { input_tokens: 73, output_tokens: 19 } },
})
const frame = <T extends { type: string }>(event: T, eol = '\n') => `event: ${event.type}${eol}data: ${JSON.stringify(event)}${eol}${eol}`
const failure = frame({ type: 'response.failed', response: { error: { message: MODEL_RESPONSE_INTEGRITY.damaged } } })
const oneByteReads = (wire: Buffer) => Array.from(wire, byte => Buffer.of(byte))

function corrupt(text: string): Buffer {
  const bytes = Buffer.from(text)
  const offset = bytes.indexOf('#')
  expect(offset).toBeGreaterThan(0)
  bytes[offset] = 0xff
  return bytes
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.mocked(proxyFetch).mockReset()
  vi.restoreAllMocks()
})

async function relay(input: Buffer[] | ReadableStream<Uint8Array>, namespaced = true) {
  const body = Array.isArray(input) ? new ReadableStream<Uint8Array>({ start(controller) {
    for (const chunk of input) controller.enqueue(chunk)
    controller.close()
  } }) : input
  const output: Buffer[] = []
  const res = { setHeader: vi.fn(), write(chunk: string | Buffer) { output.push(Buffer.from(chunk)); return true }, end: vi.fn() }
  vi.mocked(proxyFetch).mockClear().mockResolvedValueOnce(new Response(body))
  await handleResponsesRequest({ model: 'test', stream: true, input: 'hello', tools: [namespaced ? namespace : tool] }, {
    url: 'https://gateway.example/v1/responses', apiType: 'responses', key: 'fixture', model: 'test',
  }, res as unknown as ExpressResponse)
  expect(proxyFetch).toHaveBeenCalledOnce()
  expect(res.end).toHaveBeenCalledOnce()
  expect(body.locked).toBe(false)
  return Buffer.concat(output)
}

describe('Codex native Responses stream', () => {
  it.each(['\n', '\r\n', '\r'])('restores the name without changing valid UTF-8, other fields or framing (%#)', async eol => {
    const opaque = { type: 'response.output_item.done', item: { type: 'reasoning', encrypted_content: 'opaque中文' } }
    const unknown = done({ ...call, name: 'other__record' })
    const wire = (item: typeof call) => Buffer.from(
      `\uFEFFdata: ${JSON.stringify(done(item))}${eol}${eol}` + frame(opaque, eol) + frame(unknown, eol) +
      frame(completed(item), eol) + `: heartbeat${eol}${eol}data: [DONE]${eol}${eol}`,
    )
    for (const chunks of [[wire(call)], oneByteReads(wire(call))]) {
      expect((await relay(chunks)).equals(wire(restored))).toBe(true)
    }
  })

  it('keeps a mixed-line-ending multiline event separate from the next event', async () => {
    const wire = `event: response.output_item.done\r\ndata: {\rdata: ${JSON.stringify(done()).slice(1)}\n\n` + frame(completed())
    const expected = `event: response.output_item.done\r\ndata: ${JSON.stringify(done(restored))}\n\n` + frame(completed(restored))
    expect((await relay(oneByteReads(Buffer.from(wire)))).toString()).toBe(expected)
  })

  const broken = { ...call, arguments: '{"value":"private#argument"}' }
  it.each(['item', 'summary', 'delta', 'eof'])('stops before a damaged %s without repairing arguments or replaying', async kind => {
    const delta = { type: 'response.function_call_arguments.delta', item_id: call.id, delta: broken.arguments }
    const wire = kind === 'eof'
      ? Buffer.concat([Buffer.from('data: {"type":"response.completed","private":"'), Buffer.of(0xf0, 0x9f)])
      : corrupt(frame(kind === 'summary' ? completed(broken) : kind === 'delta' ? delta : done(broken)) + frame(completed()) + 'data: [DONE]\n\n')
    for (const chunks of [[wire], oneByteReads(wire)]) {
      vi.mocked(console.warn).mockClear()
      expect((await relay(chunks)).toString()).toBe(failure)
      expect(console.warn).toHaveBeenCalledOnce()
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/private|argument/)
    }
  })

  it('keeps the complete call before a damaged one in the same read and releases the open upstream', async () => {
    const second = { ...done({ ...broken, id: 'fc_2', call_id: 'call_2' }), output_index: 1 }
    const wire = corrupt(frame(done(), '\r\n') + frame(second) + frame(completed()))
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const cancel = vi.fn(() => pending)
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(wire) }, cancel })
    try {
      expect((await relay(body)).toString()).toBe(frame(done(restored), '\r\n') + failure)
      expect(cancel).toHaveBeenCalledOnce()
    } finally { finish() }
  })

  it('does not contradict a completed response when its tail is damaged', async () => {
    const wire = corrupt(frame(done()) + frame(completed()) + frame(done(broken)))
    expect((await relay([wire])).toString()).toBe(frame(done(restored)) + frame(completed(restored)))
    expect(console.warn).toHaveBeenCalledOnce()
  })

  it.each(['response.completed', 'response.failed'])('does not pass another action after %s', async type => {
    const terminal = type === 'response.completed' ? frame(completed()) : frame({ type, response: { error: { message: 'refused' } } })
    const wire = Buffer.from(terminal + frame(done()) + frame(completed()))
    expect((await relay([wire])).toString()).toBe(type === 'response.completed' ? frame(completed(restored)) : terminal)
    expect(console.warn).toHaveBeenCalledOnce()
  })

  it('forwards even opaque bytes untouched when no namespace needs restoring', async () => {
    const wire = corrupt('\uFEFF' + frame(done(), '\r\n') + frame(done(broken)) + 'data: [DONE]\n\n')
    expect((await relay(oneByteReads(wire), false)).equals(wire)).toBe(true)
  })

  it('ends only once on a provider read error', async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('read failed')) } })
    expect((await relay(body)).toString()).toBe(frame({ type: 'response.failed', response: { error: { message: 'read failed' } } }))
    expect(console.warn).toHaveBeenCalledOnce()
  })
})
