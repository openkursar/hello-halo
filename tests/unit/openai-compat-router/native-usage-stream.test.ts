import { describe, expect, it, vi } from 'vitest'
import type { UsageDispatch } from '../../../src/main/openai-compat-router/server/usage-dispatch'
import { NativeUsageStream } from '../../../src/main/openai-compat-router/stream/native-usage-stream'
import { estimateUsageTokens } from '../../../src/main/openai-compat-router/utils/usage-estimator'

const encoder = new TextEncoder()
const usage = { input_tokens: 12, output_tokens: 0, input_tokens_details: { cached_tokens: 7 }, output_tokens_details: { reasoning_tokens: 0 } }
const spoof = { type: 'response.failed', response: { model: 'wrong', usage: { input_tokens: 777 } }, incomplete_details: { reason: 'content_filter' } }
const output = [{ ...spoof, content: [{ text: '汉🙂\\"}][{'.repeat(32_768) + JSON.stringify(spoof) }] }]

function observe(frame: string, chunkSize: number, wire: 'responses' | 'anthropic' = 'responses') {
  const dispatch = { observe: vi.fn(), fail: vi.fn(), onMissingOutput: vi.fn(), skipEstimates: vi.fn() }
  const stream = new NativeUsageStream(dispatch as unknown as UsageDispatch, wire)
  const bytes = encoder.encode(frame)
  for (let i = 0; i < bytes.length; i += chunkSize) stream.push(bytes.subarray(i, i + chunkSize))
  stream.finish()
  return dispatch
}

describe('native stream usage', () => {
  it.each(['responses', 'anthropic'] as const)('counts %s text, not SSE frames, metadata, or signatures', wire => {
    const delta = (text: string) => wire === 'responses'
      ? `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg', delta: text })}\n\n`
      : `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`
    const stop = wire === 'responses' ? 'data: {"type":"response.completed","response":{}}' : 'data: {"type":"message_stop"}'
    const noise = 'data: {"type":"other","nested":{"type":"response.output_text.delta","delta":"not generated"}}\n\n'
      + 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"signature_delta","signature":"opaque"}}\n\n'
    const text = 'abcde中文🙂'.repeat(50)
    const parse = vi.spyOn(JSON, 'parse')
    try {
      const split = observe(noise + Array.from(text, delta).join('') + stop, 41, wire)
      expect(parse).toHaveBeenCalledTimes(1)
      expect(split.onMissingOutput).toHaveBeenCalledWith(estimateUsageTokens(text))
      expect(observe(delta(text) + stop, 1, wire).onMissingOutput.mock.calls).toEqual(split.onMissingOutput.mock.calls)
    } finally { parse.mockRestore() }
  })

  it.each(['responses', 'anthropic'] as const)('counts a large escaped %s tool argument without parsing its body', wire => {
    const argument = '{"message":"' + '汉🙂\\"test\n'.repeat(32_768) + '"}'
    const delta = wire === 'responses'
      ? { type: 'response.function_call_arguments.delta', delta: argument }
      : { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: argument } }
    const stop = wire === 'responses' ? 'response.completed' : 'message_stop'
    const frame = `event: ${delta.type}\ndata: ${JSON.stringify(delta)}\n\ndata: {"type":"${stop}"}`
    const parse = vi.spyOn(JSON, 'parse')
    try {
      const result = observe(frame, 517, wire)
      expect(parse).toHaveBeenCalledTimes(1)
      expect(result.onMissingOutput).toHaveBeenCalledWith(estimateUsageTokens(argument))
    } finally { parse.mockRestore() }
  })

  it.each([[10, 63], [50_000, 310_500]])('uses generated content from a snapshot only once (%i repeats)', (size, expected) => {
    const text = '文🙂"\\\n'.repeat(size)
    const snapshot = { type: 'response.completed', response: { output: [
      { type: 'reasoning', encrypted_content: 'not text'.repeat(size) },
      { type: 'message', content: [{ type: 'output_text', text }, { type: 'output_image', text: 'not text'.repeat(size) }] },
    ], metadata: { output_text: 'not text'.repeat(size), usage: { output_tokens: 120 } } } }
    const terminal = `data: ${JSON.stringify(snapshot).replaceAll('文🙂', '\\u6587\\ud83d\\ude42')}\n\n`
    const deltas = `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`
    for (const wire of [terminal, deltas + terminal]) {
      const result = observe(wire, 127)
      // Each repeat weighs 4.6 tokens before the 1.35 multiplier, regardless of JSON escaping.
      expect(result.onMissingOutput.mock.calls).toEqual([[expected]])
      expect(result.observe.mock.calls).toEqual([[undefined, undefined]])
    }
  })

  it('rounds the complete output once even on fractional-token boundaries', () => {
    const measure = (parts: string[]) => {
      const wire = parts.map(delta => `data: ${JSON.stringify({ type: 'response.output_text.delta', delta })}\n\n`).join('')
      return observe(wire + 'data: {"type":"response.completed"}', 97).onMissingOutput.mock.calls
    }
    expect(measure(Array(20).fill('文'))).toEqual(measure(Array(10).fill('文文')))
  })

  it('ignores incomplete deltas and lookalike event names even when a real terminal frame follows', () => {
    const anthropic = 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"truncated"}\n\n'
    const responses = 'data: {"type":"response.output_text.delta","delta":"truncated"\n\n'
    const spoof = 'data: {"type":"xresponse.output_text.delta","delta":"spoof"}\n\n'
    const stop = 'data: {"type":"response.completed","response":{}}'
    expect(observe(spoof + stop, 17).onMissingOutput).not.toHaveBeenCalled()
    expect(observe(responses + stop, 17).onMissingOutput).not.toHaveBeenCalled()
    expect(observe(anthropic + 'data: {"type":"message_stop"}', 17, 'anthropic').onMissingOutput).not.toHaveBeenCalled()
  })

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
    ['response.cancelled', undefined, 'cancelled'],
    ['error', undefined, 'upstream_error'],
  ])('preserves terminal accounting for %s (%s)', (type, reason, failure) => {
    const body = { type, response: { output, model: 'actual', incomplete_details: { reason }, usage } }
    const dispatch = observe(`data: ${JSON.stringify(body)}`, 5143)
    expect(dispatch.observe.mock.calls).toEqual([['actual', usage]])
    expect(dispatch.fail.mock.calls).toEqual(failure ? [[failure]] : [])
  })

  it.each([100, 9000, 300000])('keeps nested failure usage across frame sizes (%i)', length => {
    const error = { message: 'x'.repeat(length), usage: { total_tokens: 7, output_tokens: 0 } }
    const dispatch = observe(`data: ${JSON.stringify({ type: 'response.failed', response: { error } })}`, 97)
    expect(dispatch.observe.mock.calls).toEqual([[undefined, error.usage]])
    expect(dispatch.fail.mock.calls).toEqual([['upstream_error']])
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
