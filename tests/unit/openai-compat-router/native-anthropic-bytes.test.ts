import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Response as ExpressResponse } from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnthropicProvider, createSession } from '@hello-halo/agent-sdk'
import { createApp, encodeBackendConfig } from '../../../src/main/openai-compat-router'
import { pipeAnthropicPassthrough } from '../../../src/main/openai-compat-router/stream'
import { proxyFetch } from '../../../src/main/services/proxy-fetch'

vi.mock('../../../src/main/services/proxy-fetch', () => ({ proxyFetch: vi.fn() }))

afterEach(() => {
  vi.mocked(proxyFetch).mockReset()
  vi.restoreAllMocks()
})

function frame(type: string, fields: object = {}) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
}

const start = frame('message_start', { message: { id: 'm', role: 'assistant', model: 'claude-test', content: [], usage: { input_tokens: 20, output_tokens: 0 } } })
const stop = frame('content_block_stop', { index: 0 })
const finish = (stop_reason: string) => frame('message_delta', { delta: { stop_reason }, usage: { output_tokens: 8 } }) + frame('message_stop')
const tool = frame('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'record', name: 'RecordFixture', input: {} } })
const argument = (value: string, index = 0) => frame('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ value }) } })
const answer = start + frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
  frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Finished.' } }) + stop + finish('end_turn')

function corrupt(bytes: number[], index = 0) {
  const [left, right] = argument('A#B', index).split('#')
  return Buffer.concat([Buffer.from(left), Buffer.from(bytes), Buffer.from(right)])
}

async function relay(chunks: Buffer[], image = true) {
  const output: Buffer[] = []
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk)
    controller.close()
  } })
  const res = { write(chunk: string | Buffer) { output.push(Buffer.from(chunk)); return true }, end: vi.fn() }
  const classify = vi.fn(() => ({ type: 'rate_limit_error', message: 'Rate limit reached.' }))
  await pipeAnthropicPassthrough(body, res as unknown as ExpressResponse, image ? classify : undefined)
  expect(res.end).toHaveBeenCalledOnce()
  return { bytes: Buffer.concat(output), classify }
}

describe('native Anthropic event bytes', () => {
  it.each(['\n', '\r\n', '\r'])('preserves split characters, thinking, signatures and line endings (%#)', async newline => {
    const thinking = frame('content_block_start', { index: 1, content_block: { type: 'thinking', thinking: '' } }) +
      frame('content_block_delta', { index: 1, delta: { type: 'thinking_delta', thinking: '检查🙂' } }) +
      frame('content_block_delta', { index: 1, delta: { type: 'signature_delta', signature: 'original' } }) + frame('content_block_stop', { index: 1 })
    const wire = Buffer.from(('\uFEFF: ping\n\n' + start + tool + argument('A�中文🙂B') + stop + thinking + finish('tool_use')).replaceAll('\n', newline))
    const result = await relay([...wire].map(byte => Buffer.from([byte])))
    expect(result.bytes.equals(wire)).toBe(true)
    expect(result.classify).not.toHaveBeenCalled()
  })

  it.each([[0xff], [0xe2, 0x82], [0xc0, 0xaf], [0xed, 0xa0, 0x80]].map(bytes => ({ bytes })))(
    'rejects invalid bytes before closing a tool, regardless of packet boundaries (%#)', async ({ bytes }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const prefix = Buffer.from(start + tool)
      const bad = corrupt(bytes)
      const next = Buffer.from(stop + finish('tool_use'))
      const wire = Buffer.concat([prefix, bad, next])
      for (const chunks of [[wire], [prefix, bad, next], [...wire].map(byte => Buffer.from([byte]))]) {
        warn.mockClear()
        const result = await relay(chunks)
        expect(result.bytes.subarray(0, prefix.length).equals(prefix)).toBe(true)
        const tail = result.bytes.subarray(prefix.length).toString()
        expect(tail).toMatch(/^event: error\ndata: /)
        expect(JSON.parse(tail.split('data: ')[1])).toMatchObject({ type: 'error', error: { type: 'api_error' } })
        expect(tail).not.toMatch(/input_json_delta|content_block_stop|message_stop|�/)
        expect(result.classify).not.toHaveBeenCalled()
        expect(warn).toHaveBeenCalledOnce()
        expect(warn.mock.calls[0][0]).toContain('invalid_utf8')
        expect(JSON.stringify(warn.mock.calls)).not.toMatch(/partial_json|RecordFixture|�/)
      }
      expect((await relay([wire], false)).bytes.equals(wire)).toBe(true)
    })

  it('keeps earlier events from the same packet when the next event or the final character is damaged', async () => {
    const prefix = Buffer.from((start + tool + argument('complete') + stop).replaceAll('\n', '\r\n'))
    for (const next of [corrupt([0xff]), Buffer.concat([Buffer.from('data: {"private":"'), Buffer.from([0xf0, 0x9f])])]) {
      const { bytes } = await relay([Buffer.concat([prefix, next])])
      expect(bytes.subarray(0, prefix.length).equals(prefix)).toBe(true)
      const error = bytes.subarray(prefix.length).toString()
      expect(error).toMatch(/^event: error\ndata: /)
      expect(error).not.toMatch(/private|message_stop|�/)
    }
  })

  it('keeps an earlier tool stop and sanitizes the first error even if later bytes are invalid', async () => {
    const prefix = Buffer.from(start + tool + argument('ok') + stop)
    const error = frame('error', { error: { type: 'rate_limit_error', message: 'private-echo' } })
    const { bytes, classify } = await relay([Buffer.concat([prefix, Buffer.from(error), corrupt([0xff])])])
    expect(bytes.subarray(0, prefix.length).equals(prefix)).toBe(true)
    expect(bytes.subarray(prefix.length).toString()).toContain('rate_limit_error')
    expect(bytes.toString()).not.toContain('private-echo')
    expect(classify).toHaveBeenCalledOnce()
  })
})

const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } }

async function run(withImage: boolean, fault: 'none' | 'before' | 'after') {
  const input = 'A中文🙂B'
  const calls: unknown[] = []
  const requests: Array<{ image: boolean; results: string[] }> = []
  let release!: () => void
  const executed = new Promise<void>(resolve => { release = resolve })
  vi.mocked(proxyFetch).mockImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as { stream: boolean; messages: Array<{ content: Array<{ type: string; tool_use_id: string }> }> }
    const content = request.messages.flatMap(message => message.content)
    requests.push({ image: content.some(part => part.type === 'image'), results: content.filter(part => part.type === 'tool_result').map(part => part.tool_use_id) })
    const turn = requests.length
    const retryTool = turn === 2 && fault === 'before' && !requests[1].results.length
    if (!request.stream) {
      return Response.json({
        id: 'fallback', type: 'message', role: 'assistant', model: 'claude-test', usage: { input_tokens: 20, output_tokens: 8 },
        content: retryTool ? [{ type: 'tool_use', id: 'record', name: 'RecordFixture', input: { value: input } }] : [{ type: 'text', text: 'Finished.' }],
        stop_reason: retryTool ? 'tool_use' : 'end_turn',
      })
    }
    return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
      if (turn === 1 && fault === 'after') {
        controller.enqueue(Buffer.from(start + tool + argument(input) + stop))
        await executed
        const next = frame('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'second', name: 'RecordFixture', input: {} } })
        controller.enqueue(Buffer.from(next))
        controller.enqueue(corrupt([0xff], 1))
        controller.enqueue(Buffer.from(frame('content_block_stop', { index: 1 }) + finish('tool_use')))
      } else if (turn === 1 && fault === 'before') {
        controller.enqueue(Buffer.concat([Buffer.from(start + tool), corrupt([0xff]), Buffer.from(stop + finish('tool_use'))]))
      } else if (turn === 1 || retryTool) {
        const bytes = Buffer.from(start + tool + argument(input) + stop + finish('tool_use'))
        const cut = bytes.indexOf('🙂') + 2
        controller.enqueue(bytes.subarray(0, cut))
        await new Promise(resolve => setImmediate(resolve))
        controller.enqueue(bytes.subarray(cut))
      } else controller.enqueue(Buffer.from(answer))
      controller.close()
    } }), { headers: { 'content-type': 'text/event-stream' } })
  })
  const cwd = await mkdtemp(join(tmpdir(), 'halo-native-stream-'))
  const server = createServer(createApp({ timeoutMs: 4000 }))
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a loopback server')
    const apiKey = encodeBackendConfig({ url: 'https://api.anthropic.com/v1/messages', key: 'fixture', model: 'claude-test', apiType: 'anthropic_passthrough', visionOverride: true })
    const session = await createSession({
      model: 'claude-test', provider: new AnthropicProvider({ apiKey, baseUrl: `http://127.0.0.1:${address.port}` }),
      cwd, env: { HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: join(cwd, 'state') },
      persistSession: false, tools: [], skillCatalog: [], settingSources: [], collaboration: false,
      systemPrompt: 'Check the fixture.', permissionMode: 'bypassPermissions', maxTurns: 4,
      turnEndChecks: { openWork: false, completion: false },
      customTools: [{ name: 'RecordFixture', description: 'Record a test value in memory.', permissionLevel: 'write',
        inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
        async execute(data) { calls.push(data.value); release(); return { content: 'Recorded.', isError: false } },
      }],
    })
    try {
      await session.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Check.' }, ...(withImage ? [image] : [])] } })
      for await (const event of session.stream()) {
        if (event.type !== 'result') continue
        expect(calls).toEqual([input])
        expect(requests.map(request => request.image)).toEqual(requests.map(() => withImage))
        if (fault === 'after') {
          expect(requests).toHaveLength(1)
          expect(event.is_error).toBe(true)
          expect(event.result).toContain('not replayed')
        } else {
          expect(requests.map(request => request.results)).toEqual(fault === 'before' ? [[], [], ['record']] : [[], ['record']])
          expect(event.is_error).toBe(false)
          expect(event.result).toContain('Finished.')
        }
        return
      }
      throw new Error('Missing SDK result')
    } finally { release(); await session.close() }
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(cwd, { recursive: true, force: true })
  }
}

describe.each([true, false])('native Anthropic through the router and SDK (image: %s)', withImage => {
  it.each(['none', 'before', 'after'] as const)('executes only intact input once (damage: %s)', async fault => {
    await run(withImage, fault)
  }, 12000)
})
