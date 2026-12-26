import type { Response as ExpressResponse } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleResponsesRequest } from '../../../src/main/openai-compat-router/server/codex-responses-handler'
import { proxyFetch } from '../../../src/main/services/proxy-fetch'

vi.mock('../../../src/main/services/proxy-fetch', () => ({ proxyFetch: vi.fn() }))

const config = { url: 'https://api.openai.com/v1/responses', key: 'fixture', model: 'gpt-4o', apiType: 'responses' as const, visionOverride: true }
const marker = 'cHJpdmF0ZS1pbWFnZS1maXh0dXJl'
const image = { type: 'input_image', image_url: `data:image/png;base64,${marker}` }
const tool = { type: 'function', name: 'record', parameters: { type: 'object' } }
const namespace = { type: 'namespace', name: 'mcp__local__', tools: [tool] }
const input = 'A�中文🙂B'
const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'record', status: 'completed', arguments: JSON.stringify({ value: input }) }
const usage = { input_tokens: 73, output_tokens: 19 }
type CallItem = typeof call & { namespace?: string }
const done = (item: CallItem = call) => ({ type: 'response.output_item.done', output_index: 0, item })
const completed = (item: CallItem = call) => ({ type: 'response.completed', response: { status: 'completed', output: [item], usage } })
const frame = <T extends { type: string }>(event: T, newline = '\n') => `event: ${event.type}${newline}data: ${JSON.stringify(event)}${newline}${newline}`
const logs: string[] = []

beforeEach(() => {
  for (const key of ['warn', 'log', 'error'] as const) vi.spyOn(console, key).mockImplementation((...args) => { logs.push(args.join(' ')) })
})

afterEach(() => { logs.length = 0; vi.mocked(proxyFetch).mockReset(); vi.restoreAllMocks() })

async function relay(chunks: Buffer[], withImage: boolean, namespaced = false) {
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk)
    controller.close()
  } })
  const output: Buffer[] = []
  const res = { setHeader: vi.fn(), write(chunk: string | Buffer) { output.push(Buffer.from(chunk)); return true }, end: vi.fn() }
  const fetch = vi.mocked(proxyFetch)
  fetch.mockClear().mockResolvedValueOnce(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
  await handleResponsesRequest({
    model: config.model, stream: true, tools: [namespaced ? namespace : tool],
    input: withImage ? [{ type: 'message', role: 'user', content: [image] }] : 'hello',
  }, config, res as unknown as ExpressResponse, { debug: true })
  expect(fetch).toHaveBeenCalledOnce()
  expect(fetch.mock.calls[0][2]?.privateDiagnostics === true).toBe(withImage)
  expect(String(fetch.mock.calls[0][1]?.body).includes(marker)).toBe(withImage)
  expect(res.end).toHaveBeenCalledOnce()
  expect(logs.join('\n')).not.toContain(marker)
  return Buffer.concat(output)
}

function events(bytes: Buffer) {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes).split(/\r\n|\r|\n/).flatMap(line =>
    line.startsWith('data: ') && line !== 'data: [DONE]' ? [JSON.parse(line.slice(6))] : [])
}

function damaged(text: string) {
  const bytes = Buffer.from(text)
  const offset = bytes.indexOf('#')
  expect(offset).toBeGreaterThan(0)
  bytes[offset] = 0xff
  return bytes
}

const broken = { ...call, arguments: '{"value":"A#B"}' }

describe('Codex native Responses stream', () => {
  it.each(['\n', '\r\n', '\r'])('keeps reasoning, tool bytes, usage and framing with one-byte reads (%#)', async newline => {
    const reasoning = { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs', encrypted_content: 'opaque' } }
    const wire = Buffer.from('\uFEFF' + frame(reasoning, newline) + frame({ ...done(), output_index: 1 }, newline) +
      frame({ ...completed(), response: { ...completed().response, output: [reasoning.item, call] } }, newline) + 'data: [DONE]' + newline.repeat(2))
    for (const withImage of [true, false]) {
      const output = await relay([...wire].map(byte => Buffer.from([byte])), withImage)
      expect(output.equals(wire)).toBe(true)
      expect(events(output).at(-1).response).toMatchObject({ output: [reasoning.item, call], usage })
    }
  })

  it.each(['item', 'summary', 'delta', 'eof'])('rejects corrupted %s bytes without completing the action or replaying the request', async source => {
    const delta = { type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: broken.arguments }
    const bad = source === 'eof' ? Buffer.concat([Buffer.from('data: {"type":"response.completed","private":"'), Buffer.from([0xf0, 0x9f])])
      : damaged(frame(source === 'summary' ? completed(broken) : source === 'delta' ? delta : done(broken)))
    const suffix = source === 'eof' ? Buffer.alloc(0) : Buffer.from(frame(completed()) + 'data: [DONE]\n\n')
    const wire = Buffer.concat([bad, suffix])
    for (const chunks of [[wire], [bad, suffix], [...wire].map(byte => Buffer.from([byte]))]) {
      const output = await relay(chunks, true)
      expect(events(output)).toMatchObject([{ type: 'response.failed', response: { error: { message: expect.any(String) } } }])
      expect(output.toString()).not.toMatch(/private|function_call|�|\[DONE\]/)
    }
    expect((await relay([wire], false)).equals(wire)).toBe(true)
  })

  it('never loses a complete first call when the next one in the same read is damaged', async () => {
    const first = frame(done(), '\r\n')
    const next = { ...done({ ...broken, id: 'fc_2', call_id: 'call_2' }), output_index: 1 }
    const wire = Buffer.concat([Buffer.from(first), damaged(frame(next)), Buffer.from(frame(completed()))])
    const output = await relay([wire], true)
    expect(output.subarray(0, Buffer.byteLength(first)).equals(Buffer.from(first))).toBe(true)
    expect(events(output)).toEqual([done(), expect.objectContaining({ type: 'response.failed' })])
  })

  it.each([true, false])('restores only a known namespace and never repairs damaged bytes (image: %s)', async withImage => {
    const flat = { ...call, name: `${namespace.name}${tool.name}` }
    const restored = { ...call, namespace: namespace.name }
    const wire = Buffer.from(frame(done(flat), '\r\n') + frame(completed(flat), '\r\n'))
    const whole = await relay([wire], withImage, true)
    const split = await relay([...wire].map(byte => Buffer.from([byte])), withImage, true)
    expect(events(whole)).toEqual([done(restored), completed(restored)])
    expect(split.equals(whole)).toBe(true)
    const bad = damaged(frame(done({ ...flat, arguments: broken.arguments })) + frame(completed(flat)))
    expect(events(await relay([bad], withImage, true))).toEqual([expect.objectContaining({ type: 'response.failed' })])
  })

  it('keeps each original separator when restoring a name in multiline data', async () => {
    const flat = { ...call, name: `${namespace.name}${tool.name}` }
    const payload = JSON.stringify(done(flat))
    const wire = Buffer.from(`event: response.output_item.done\r\ndata: {\ndata: ${payload.slice(1)}\r\n\r\n`)
    const output = await relay([...wire].map(byte => Buffer.from([byte])), true, true)
    expect(events(output)).toEqual([done({ ...call, namespace: namespace.name })])
    expect(output.toString()).toMatch(/\r?\n\r\n$/)
  })

  it('does not add a contradictory failure after a completed response with a damaged tail', async () => {
    const prefix = Buffer.from(frame(done()) + frame(completed()))
    const output = await relay([Buffer.concat([prefix, damaged(frame(done(broken)))])], true)
    expect(output.equals(prefix)).toBe(true)
  })

  it('does not deliver a later action or failure after a successful terminal event', async () => {
    const prefix = frame(done()) + frame(completed())
    const extra = frame(done({ ...call, id: 'other', call_id: 'other' }))
    const error = { type: 'response.failed', response: { error: { message: marker } } }
    const output = await relay([Buffer.from(prefix + extra + frame(error))], true)
    expect(events(output)).toEqual([done(), completed()])
  })

  it('redacts a private failure and never follows it with another tool or completion', async () => {
    const error = { type: 'response.failed', response: { error: { message: marker } } }
    const wire = Buffer.from(frame(error) + frame(done()) + frame(completed()))
    const output = await relay([wire], true)
    expect(events(output)).toMatchObject([{ type: 'response.failed', response: { error: { code: 'server_error' } } }])
    expect(output.toString()).not.toContain(marker)
  })

  it('withholds private errors including an initial BOM and a split, unterminated data line', async () => {
    const error = Buffer.from('\uFEFFdata: ' + JSON.stringify({ type: 'response.failed', response: { error: { message: marker } } }))
    const output = await relay([error.subarray(0, 1), error.subarray(1)], true)
    expect(output.toString()).not.toContain(marker)
    expect(events(output)).toEqual([expect.objectContaining({ type: 'response.failed' })])
  })
})
