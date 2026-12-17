import { describe, expect, it, vi } from 'vitest'
import type { UsageDispatch } from '../../../src/main/openai-compat-router/server/usage-dispatch'
import { NativeUsageStream } from '../../../src/main/openai-compat-router/stream/native-usage-stream'

const encoder = new TextEncoder()
const usage = { input_tokens: 12, output_tokens: 0, input_tokens_details: { cached_tokens: 7 }, output_tokens_details: { reasoning_tokens: 0 } }
const spoof = { type: 'response.failed', response: { model: 'wrong', usage: { input_tokens: 777 } }, incomplete_details: { reason: 'content_filter' } }
const output = [{ ...spoof, content: [{ text: '汉🙂\\"}][{'.repeat(32_768) + JSON.stringify(spoof) }] }]

function observe(frame: string, chunkSize: number, wire: 'responses' | 'anthropic' = 'responses') {
  const dispatch = { observe: vi.fn(), fail: vi.fn() }
  const stream = new NativeUsageStream(dispatch as unknown as UsageDispatch, wire)
  const bytes = encoder.encode(frame)
  for (let i = 0; i < bytes.length; i += chunkSize) stream.push(bytes.subarray(i, i + chunkSize))
  stream.finish()
  return dispatch
}

describe('native stream usage', () => {
  it.each([31, 8191, 262144, Infinity])('recovers usage after repeated output in chunks of %s bytes', chunk => {
    const frame = `event: response.completed\r\ndata: ${JSON.stringify({ response: { output, model: 'actual', usage }, type: 'response.completed' })}\r\n\r\n`
    const parse = JSON.parse
    const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (text.length > 8192) throw new Error('attempted to parse a whole terminal snapshot')
      return parse(text, reviver)
    })
    try {
      const dispatch = observe(frame, chunk)
      expect(dispatch.observe.mock.calls).toEqual([['actual', usage]])
      expect(dispatch.fail).not.toHaveBeenCalled()
    } finally { parseSpy.mockRestore() }
  })

  it('observes a data-only terminal snapshot with fields before output, multiline data and split UTF-8', () => {
    const padding = 'x'.repeat(8200)
    const frame = `: keep-alive\rdata: {"response":{"model":"actual","usage":${JSON.stringify(usage)},\r\ndata: "output":[{"text":"${padding}汉🙂\\\\\\\""},${JSON.stringify(spoof)}]},\ndata: "type":"response.done"}\r\n\n`
    const dispatch = observe(frame, 1)
    expect(dispatch.observe.mock.calls).toEqual([['actual', usage]])
    expect(dispatch.fail).not.toHaveBeenCalled()
  })

  it.each([
    ['response.incomplete', 'max_output_tokens', undefined],
    ['response.incomplete', 'content_filter', 'incomplete_response'],
    ['response.failed', undefined, 'upstream_error'],
    ['response.cancelled', undefined, 'upstream_error'],
    ['error', undefined, 'upstream_error'],
  ])('preserves terminal accounting for %s (%s)', (type, reason, failure) => {
    const body = { type, response: { output, model: 'actual', incomplete_details: { reason }, usage } }
    const dispatch = observe(`data: ${JSON.stringify(body)}`, 5143)
    expect(dispatch.observe.mock.calls).toEqual([['actual', usage]])
    expect(dispatch.fail.mock.calls).toEqual(failure ? [[failure]] : [])
  })

  it('ignores nested terminal markers, truncated terminal JSON and a stale frame before a genuine completion', () => {
    const delta = `data: ${JSON.stringify({ type: 'response.output_item.done', output, usage })}\n\n`
    const truncated = `event: response.completed\ndata: {"type":"response.completed","output":${JSON.stringify(output)},\n\n`
    const broken = observe(delta + truncated, 7919)
    expect(broken.observe).not.toHaveBeenCalled()
    expect(broken.fail.mock.calls).toEqual([['missing_completion']])
    const recovered = observe(delta + truncated + 'data: {"type":"response.completed","response":{"model":"final"}}\n\n', 3917)
    expect(recovered.observe.mock.calls).toEqual([['final', undefined]])
    expect(recovered.fail).not.toHaveBeenCalled()
  })

  it('skips unrelated giant keys, strings and objects inside usage without discarding the next field', () => {
    const body = { type: 'response.completed', response: { ['x'.repeat(300_000)]: spoof, usage: {
      extension: { ...spoof, input_tokens: 777, data: 'x'.repeat(300_000) }, ...usage,
    }, model: 'actual' } }
    const dispatch = observe(`data: ${JSON.stringify(body)}`, 3079)
    expect(dispatch.observe.mock.calls).toEqual([['actual', usage]])
    expect(dispatch.fail).not.toHaveBeenCalled()
  })

  it('handles ordinary small Anthropic events across byte-split CRLF', () => {
    const dispatch = observe('event: message_start\r\ndata: {"type":"message_start","message":{"model":"claude","usage":{"input_tokens":3}}}\r\n\r\n'
      + 'data: {"type":"message_delta","usage":{"output_tokens":0}}\r\n\r\ndata: {"type":"message_stop"}', 1, 'anthropic')
    expect(dispatch.observe.mock.calls).toEqual([['claude', { input_tokens: 3 }], [undefined, { output_tokens: 0 }]])
    expect(dispatch.fail).not.toHaveBeenCalled()
  })
})
