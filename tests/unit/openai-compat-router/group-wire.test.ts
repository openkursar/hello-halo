/**
 * A load-balancing group over real HTTP: the engine's request reaches the
 * router's Express app, the real handlers talk to scripted upstreams, and the
 * engine reads whatever the router sends back. Only the outgoing fetch is
 * replaced; everything between the two sockets is production code.
 */

import type { AddressInfo } from 'node:net'
import { createServer, type Server, type IncomingHttpHeaders } from 'node:http'
import { EventEmitter } from 'node:events'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

type Upstream = (init: RequestInit, url: string) => Response | Promise<Response>
const upstreams = new Map<string, Upstream>()
const seen: Array<{ host: string; body: Record<string, unknown>; signal?: AbortSignal | null; headers: Headers }> = []
const facts: UsageDispatchFact[] = []
const correlationHeaders = {
  'x-halo-usage-request': 'rq_01ARZ3NDEKTSV4RRFFQ69G5FAV;3',
  'x-halo-usage-session': 's_0b5cf7a9-451d-4b31-a303-6866cf35015e',
}

vi.mock('../../../src/main/services/proxy-fetch', () => ({
  proxyFetch: async (url: string, init: RequestInit) => {
    const host = new URL(url).hostname
    const upstream = upstreams.get(host)
    if (!upstream && host === '127.0.0.1') return fetch(url, init)
    if (!upstream) throw new Error(`no upstream for ${host}`)
    seen.push({ host, body: JSON.parse(String(init.body ?? '{}')), signal: init.signal, headers: new Headers(init.headers) })
    return upstream(init, url)
  },
}))

import { createBalancer } from '../../../src/main/openai-compat-router/balancing'
import { encodeBackendConfig, resolveOpenAIWireEndpoint } from '../../../src/main/openai-compat-router/utils'
import { createApp } from '../../../src/main/openai-compat-router/server/router'
import { getGroupHealth, replaceGroupBalancer } from '../../../src/main/openai-compat-router/server/group-balancer'
import { setGroupPlanResolver, type GroupPlan } from '../../../src/main/openai-compat-router/server/request-groups'
import type { AnthropicRequest, BackendConfig } from '../../../src/main/openai-compat-router/types'
import { eventStreamFrame } from '../../e2e/fixtures/acceptance-kiro-upstream'
import { ATTEMPT_FIRST_CONTENT_TIMEOUT_MS, handleGroupMessagesRequest } from '../../../src/main/openai-compat-router/server/group-dispatch'
import { onUsageDispatch, type UsageDispatchFact } from '../../../src/main/openai-compat-router'
import { estimateUsageTokens } from '../../../src/main/openai-compat-router/utils/usage-estimator'

const CONFIGS: Record<string, BackendConfig> = {
  openai: { sourceId: 'openai', url: 'http://openai.test/v1/chat/completions', key: 'k1', model: 'gpt-x', apiType: 'chat_completions' },
  responses: { sourceId: 'responses', url: 'http://responses.test/v1/responses', key: 'fixture', model: 'gpt-x', apiType: 'responses' },
  claude: { sourceId: 'claude', url: 'http://claude.test/v1/messages', key: 'k2', model: 'claude-x', apiType: 'anthropic_passthrough' },
  native: { sourceId: 'native', url: 'https://api.anthropic.com/v1/messages', key: 'fixture', model: 'claude-x', apiType: 'anthropic_passthrough' },
  backup: { sourceId: 'backup', url: 'http://backup.test/v1/chat/completions', key: 'k3', model: 'backup-x', apiType: 'chat_completions' },
  kiro: { sourceId: 'kiro', url: 'http://kiro.test/generateAssistantResponse', key: 'k4', model: 'claude-sonnet-4', apiType: 'kiro' },
}

function planOf(...ids: Array<keyof typeof CONFIGS>): GroupPlan {
  return {
    id: 'group-1',
    name: 'Daily',
    strategy: 'priority',
    members: ids.map(id => ({
      member: { key: `${id}\u0000m`, sourceId: id, modelId: 'm' },
      label: { account: id, model: CONFIGS[id].model ?? 'm' },
    })),
    materialize: async member => CONFIGS[member.sourceId],
  }
}

const sse = (...events: string[]) =>
  new Response(new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      for (const event of events) controller.enqueue(encoder.encode(event))
      controller.close()
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })

const openAiChunk = (delta: object, finish: string | null = null, usage?: object) =>
  `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: 'gpt-x', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`
const openAiText = (text: string) => sse(
  openAiChunk({ role: 'assistant', content: '' }),
  openAiChunk({ content: text }),
  openAiChunk({}, 'stop', { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }),
  'data: [DONE]\n\n',
)

const anthropicFrame = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
const anthropicText = (text: string) => sse(
  anthropicFrame('message_start', { message: { id: 'm', type: 'message', role: 'assistant', content: [], model: 'claude-x', usage: { input_tokens: 3, output_tokens: 0 } } }),
  anthropicFrame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  anthropicFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }),
  anthropicFrame('content_block_stop', { index: 0 }),
  anthropicFrame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
  anthropicFrame('message_stop', {}),
)

const json = (status: number, body: object, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

let server: Server
let baseUrl: string

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const app = createApp()
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  vi.restoreAllMocks()
})

let stopObserving: () => void
beforeEach(() => {
  upstreams.clear()
  seen.length = 0
  facts.length = 0
  stopObserving = onUsageDispatch(fact => facts.push(fact))
  replaceGroupBalancer(createBalancer())
})

afterEach(() => {
  stopObserving()
  vi.useRealTimers()
  setGroupPlanResolver(null)
  replaceGroupBalancer(null)
})

async function ask(plan: GroupPlan | BackendConfig, options: { stream?: boolean; session?: string; signal?: AbortSignal; text?: string; usageHeaders?: Record<string, string> } = {}) {
  setGroupPlanResolver('members' in plan ? () => plan : null)
  const key = encodeBackendConfig('members' in plan
    ? { sourceId: plan.id, url: 'https://halo-group.invalid/v1/chat/completions', key: 'k', model: 'halo-auto', apiType: 'chat_completions' }
    : plan)
  const response = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'x-claude-code-session-id': options.session ?? 'conv-1', ...options.usageHeaders },
    body: JSON.stringify({ model: 'halo-auto', max_tokens: 100, stream: options.stream ?? true, messages: [{ role: 'user', content: options.text ?? 'hello' }] }),
    signal: options.signal,
  })
  return { response, text: await response.text() }
}

async function askDirect(config: BackendConfig, request: Record<string, unknown>, options: {
  endpoint?: 'messages' | 'responses'; headers?: Record<string, string>
} = {}): Promise<{ response: Response; text: string }> {
  const key = encodeBackendConfig(config)
  const endpoint = options.endpoint ?? 'messages'
  const credentials: Record<string, string> = endpoint === 'responses' ? { authorization: `Bearer ${key}` } : { 'x-api-key': key }
  const response = await fetch(`${baseUrl}/v1/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...credentials, ...options.headers },
    body: JSON.stringify({ model: 'picked', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }], ...request }),
  })
  return { response, text: await response.text() }
}

const hosts = () => seen.map(call => call.host.replace('.test', ''))

describe('OpenAI Responses storage', () => {
  const chat = 'https://api.openai.com/v1/chat/completions'
  const model = 'gpt-5.4'
  const automatic = { ...resolveOpenAIWireEndpoint(chat, model), model, key: 'fixture' }

  it.each([
    ['gpt-5.4', 'max_completion_tokens'], ['gpt-6.2-astra', 'max_completion_tokens'],
    ['chat-latest', 'max_completion_tokens'], ['openai/gpt-5.4', 'max_completion_tokens'],
    ['other/gpt-5.4', 'max_tokens'],
  ])('keeps the configured gateway Chat request for %s', async (model, limit) => {
    upstreams.set('openai.test', () => openAiText('answer'))
    const { text } = await ask({ ...CONFIGS.openai, model })
    expect(text).toContain('answer')
    expect(seen[0].body).toMatchObject({ model, [limit]: 100, stream_options: { include_usage: true } })
    expect(seen[0].body).not.toHaveProperty(limit === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens')
    expect(seen[0].body).not.toHaveProperty('store')
  })

  it('keeps storage off on a streaming retry and does not pass that choice to the next group member', async () => {
    const plan = planOf('responses', 'backup')
    plan.materialize = async member => member.sourceId === 'responses' ? automatic : CONFIGS.backup
    upstreams.set('api.openai.com', () => seen.length === 1
      ? json(400, { error: { message: 'stream must be set to true' } })
      : json(503, { error: { message: 'temporarily unavailable' } }))
    upstreams.set('backup.test', () => json(200, { model: 'backup-x', choices: [{ message: { role: 'assistant', content: 'backup' }, finish_reason: 'stop' }] }))
    const { text } = await ask(plan, { stream: false })
    expect(text).toContain('backup')
    expect(hosts()).toEqual(['api.openai.com', 'api.openai.com', 'backup'])
    expect(seen.map(call => call.body.store)).toEqual([false, false, undefined])
    expect(seen.map(call => call.body.stream)).toEqual([false, true, false])
    expect(seen[1].body).not.toHaveProperty('stream_options')
  })

  it('continues with tool history and reasoning effort without relying on a stored response', async () => {
    upstreams.set('api.openai.com', () => json(200, {
      id: `resp_${seen.length}`, model, status: 'completed', usage: { input_tokens: 12, output_tokens: 8 },
      output: seen.length === 1 ? [
        { type: 'reasoning', id: 'rs_1', summary: [] },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"id":1}' },
      ] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Finished' }] }],
    }))
    const request = async (messages: AnthropicRequest['messages']) => {
      const response = await fetch(`${baseUrl}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': encodeBackendConfig(automatic) },
        body: JSON.stringify({ model, max_tokens: 4096, stream: false, messages,
          thinking: { type: 'enabled', budget_tokens: 2048 },
          tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } }],
        }),
      })
      expect(response.ok).toBe(true)
      return response.json()
    }
    const question = { role: 'user', content: 'hello' } as const
    const reply = await request([question])
    expect(reply.content).toContainEqual({ type: 'tool_use', id: 'call_1', name: 'lookup', input: { id: 1 } })
    const answer = await request([question, { role: 'assistant', content: reply.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'found' }] },
    ])
    expect(answer.content).toContainEqual({ type: 'text', text: 'Finished' })
    expect(seen[1].body).not.toHaveProperty('previous_response_id')
    expect(seen[1].body).toMatchObject({ store: false, max_output_tokens: 4096, reasoning: { effort: expect.any(String) }, input: [
      { role: 'user' }, { type: 'function_call', call_id: 'call_1', name: 'lookup' },
      { type: 'function_call_output', call_id: 'call_1', output: 'found' },
    ] })
    await ask({ ...resolveOpenAIWireEndpoint(automatic.url, model), model, key: 'fixture' }, { stream: false })
    expect(seen.map(call => call.body.store)).toEqual([false, false, undefined])
  })
})

/** Real handlers with virtual time, without making an HTTP socket wait for that clock. */
class TimedConnection extends EventEmitter {
  statusCode = 200
  writableEnded = false
  headersSent = false
  socket = undefined
  readonly headers = new Map<string, string>()
  readonly chunks: string[] = []
  status(code: number) { this.statusCode = code; return this }
  setHeader(name: string, value: string) { this.headers.set(name.toLowerCase(), value); return this }
  getHeader(name: string) { return this.headers.get(name.toLowerCase()) }
  hasHeader(name: string) { return this.headers.has(name.toLowerCase()) }
  removeHeader(name: string) { this.headers.delete(name.toLowerCase()) }
  flushHeaders() { this.headersSent = true }
  write(chunk: string | Buffer) { this.headersSent = true; this.chunks.push(String(chunk)); return true }
  end(chunk?: string | Buffer) { if (chunk) this.write(chunk); this.writableEnded = true; this.emit('close'); return this }
  json(body: unknown) { this.setHeader('content-type', 'application/json'); return this.end(JSON.stringify(body)) }
  destroy = vi.fn(() => { this.emit('close'); return this })
}

const kiroContent = (text: string) => eventStreamFrame(
  { ':message-type': 'event', ':event-type': 'assistantResponseEvent', ':content-type': 'application/json' },
  { content: text },
)

function timedAsk(res: TimedConnection, plan = planOf('kiro', 'backup')) {
  return handleGroupMessagesRequest(
    { model: 'halo-auto', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] } as AnthropicRequest,
    { url: 'https://halo-group.invalid/v1/chat/completions', key: 'fixture', model: 'halo-auto' },
    plan, res as never, {},
  )
}

describe('Kiro group deadlines through the real handler', () => {
  it('allows an answer already started to finish after the group header deadline', async () => {
    vi.useFakeTimers()
    let body!: ReadableStreamDefaultController<Uint8Array>
    upstreams.set('kiro.test', init => new Response(new ReadableStream({
      start(controller) {
        body = controller
        controller.enqueue(kiroContent('Kiro has already started answering.'))
        init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true })
      },
    })))
    upstreams.set('backup.test', () => openAiText('backup'))
    const res = new TimedConnection()
    const done = timedAsk(res)
    await vi.advanceTimersByTimeAsync(0)
    expect(res.chunks.join('')).toContain('Kiro has already started answering.')
    await vi.advanceTimersByTimeAsync(91_000)
    expect(seen[0].signal?.aborted).toBe(false)
    expect(res.writableEnded).toBe(false)
    body.close()
    await done
    expect(res.chunks.join('')).toContain('event: message_stop')
    expect(res.writableEnded).toBe(true)
    expect(hosts()).toEqual(['kiro'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('still passes over Kiro when response headers never arrive', async () => {
    vi.useFakeTimers()
    upstreams.set('kiro.test', init => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    }))
    upstreams.set('backup.test', () => openAiText('backup answered'))
    const res = new TimedConnection()
    const done = timedAsk(res)
    await vi.advanceTimersByTimeAsync(90_000)
    await done
    expect(hosts()).toEqual(['kiro', 'backup'])
    expect(res.chunks.join('')).toContain('backup answered')
    // The OpenAI handler schedules its input-token estimate with setImmediate.
    await vi.advanceTimersByTimeAsync(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps Kiro\'s original full-response deadline after content begins', async () => {
    vi.useFakeTimers()
    upstreams.set('kiro.test', init => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(kiroContent('Kiro has started but does not finish.'))
        init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true })
      },
    })))
    const res = new TimedConnection()
    const done = timedAsk(res)
    await vi.advanceTimersByTimeAsync(599_999)
    expect(seen[0].signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await done
    expect(seen[0].signal?.aborted).toBe(true)
    expect(hosts()).toEqual(['kiro'])
    expect(res.writableEnded).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('the first content at EOF', () => {
  const chatText = openAiChunk({ content: 'first answer' })
  const responsesText = 'data: {"type":"response.output_text.delta","delta":"first answer"}\n\n'
  const call = { id: 'call_1', name: 'Read', input: { file_path: 'first.txt' } }
  const args = JSON.stringify(call.input)

  beforeEach(() => {
    upstreams.set('backup.test', () => openAiText('from backup'))
  })

  it.each([
    ['openai', 'text', chatText],
    ['openai', 'tool', openAiChunk({ tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: args } }] })],
    ['responses', 'text', responsesText],
    ['responses', 'tool', `data: ${JSON.stringify({
      type: 'response.output_item.done', output_index: 0,
      item: { type: 'function_call', call_id: call.id, name: call.name, arguments: args, status: 'completed' },
    })}`],
    ['claude', 'inline tool', anthropicFrame('message_start', { message: { id: 'm', model: 'claude-x' } })
      + anthropicFrame('content_block_start', { index: 0, content_block: { type: 'tool_use', ...call } })],
  ])('passes over %s when its first %s has no trailing newline', async (member, _kind, wire) => {
    upstreams.set(`${member}.test`, () => sse(wire.trimEnd()))
    const { text } = await ask(planOf(member, 'backup'))
    expect(hosts()).toEqual([member, 'backup'])
    expect(text).toContain('from backup')
    expect(text).not.toMatch(/first answer|call_1|first\.txt|event: error/)
  })

  describe.each([['openai', chatText], ['responses', responsesText]])('%s text without a stop signal', (member, wire) => {
    it('accepts a complete line from the first group member', async () => {
      upstreams.set(`${member}.test`, () => sse(wire.trimEnd() + '\n'))
      const { text } = await ask(planOf(member, 'backup'))
      expect(hosts()).toEqual([member])
      expect(text).toContain('first answer')
      expect(text).toContain('event: message_stop')
    })

    it('keeps the answer from a single account even without a trailing newline', async () => {
      upstreams.set(`${member}.test`, () => sse(wire.trimEnd()))
      const { text } = await ask(CONFIGS[member])
      expect(hosts()).toEqual([member])
      expect(text).toContain('first answer')
      expect(text).toContain('event: message_stop')
    })
  })

  it.each([true, false])('judges a collected reply by its first content, not the usage tail (has earlier text: %s)', async earlier => {
    const plan = planOf('openai', 'backup')
    plan.materialize = async member => ({ ...CONFIGS[member.sourceId], forceStream: true })
    const tail = openAiChunk({}, 'stop', { prompt_tokens: 3, completion_tokens: 37 })
    upstreams.set('openai.test', () => earlier ? sse(chatText, tail.trimEnd()) : sse(chatText.trimEnd()))
    const { text } = await ask(plan, { stream: false })
    expect(hosts()).toEqual(earlier ? ['openai'] : ['openai', 'backup'])
    expect(JSON.parse(text).content[0].text).toBe(earlier ? 'first answer' : 'from backup')
    if (earlier) expect(JSON.parse(text).usage.output_tokens).toBe(37)
  })

  it.each([true, false])('does not let a pending tool turn an unterminated snapshot into new actions (stream: %s)', async stream => {
    const plan = planOf('responses', 'backup')
    plan.materialize = async member => ({ ...CONFIGS[member.sourceId], forceStream: true })
    const output = ['a', 'b'].map(id => ({ type: 'function_call', id, call_id: `call_${id}`, name: 'Read', arguments: args, status: 'completed' }))
    const early = { type: 'response.output_item.done', output_index: 1, item: output[1] }
    const completion = { type: 'response.completed', response: { status: 'completed', output } }
    upstreams.set('responses.test', () => sse(`data: ${JSON.stringify(early)}\n\ndata: ${JSON.stringify(completion)}`))
    const { text } = await ask(plan, { stream })
    expect(hosts()).toEqual(['responses', 'backup'])
    expect(text).toContain('from backup')
    expect(text).not.toMatch(/call_a|call_b|first\.txt/)
  })

  it.each([
    ['openai', chatText, openAiChunk({ content: '', tool_calls: [] }, 'stop', { prompt_tokens: 3, completion_tokens: 37 })],
    ['responses', responsesText, 'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":3,"output_tokens":37}}}'],
  ])('keeps a collected %s reply when only empty fields accompany final usage', async (member, first, tail) => {
    const plan = planOf(member, 'backup')
    plan.materialize = async entry => ({ ...CONFIGS[entry.sourceId], forceStream: true })
    upstreams.set(`${member}.test`, () => sse(first, tail.trimEnd()))
    const { text } = await ask(plan, { stream: false })
    expect(hosts()).toEqual([member])
    expect(JSON.parse(text)).toMatchObject({ content: [{ text: 'first answer' }], usage: { output_tokens: 37 } })
  })

  it.each([
    [{ role: 'assistant', content: null, tool_calls: [] }, true],
    [{ role: 'assistant', content: 'extra text' }, false],
    [{ role: 'assistant', tool_calls: [{ index: 0, id: call.id, function: { name: call.name, arguments: args } }] }, false],
    [{ role: 'user', content: '' }, false],
  ] as const)('only accepts a repeated assistant role with no new content at settlement (%#)', async (delta, keep) => {
    const plan = planOf('openai', 'backup')
    plan.materialize = async entry => ({ ...CONFIGS[entry.sourceId], forceStream: true })
    upstreams.set('openai.test', () => sse(chatText, openAiChunk(delta, 'stop', { completion_tokens: 37 }).trimEnd()))
    const { text } = await ask(plan, { stream: false })
    expect(hosts()).toEqual(keep ? ['openai'] : ['openai', 'backup'])
    expect(JSON.parse(text).content).toEqual([{ type: 'text', text: keep ? 'first answer' : 'from backup' }])
    if (keep) expect(JSON.parse(text).usage.output_tokens).toBe(37)
  })

  it.each(['usage', 'empty', 'matching', 'changed', 'new', 'unfinished'])('judges queued calls by upstream confirmation on a %s tail', async variant => {
    const plan = planOf('responses', 'backup')
    plan.materialize = async entry => ({ ...CONFIGS[entry.sourceId], forceStream: true })
    const item = { type: 'function_call', id: 'fc', call_id: call.id, name: call.name, arguments: args, status: 'completed' }
    const first = { type: 'response.output_item.added', output_index: 1, item: { ...item, status: 'in_progress' } }
    const last = { ...first, type: 'response.output_item.done', item }
    const output = variant === 'usage' ? undefined : variant === 'empty' ? [] : [
      variant === 'new' ? { ...item, id: 'fc0', call_id: 'call_0' } : { type: 'message', id: 'm' },
      variant === 'changed' ? { ...item, arguments: '{}' } : item,
    ]
    const tail = { type: 'response.completed', response: { output, usage: { output_tokens: 37 } } }
    upstreams.set('responses.test', () => sse(responsesText, `data: ${JSON.stringify(first)}\n\n`,
      variant === 'unfinished' ? '' : `data: ${JSON.stringify(last)}\n\n`, `data: ${JSON.stringify(tail)}`))
    const { text } = await ask(plan, { stream: false })
    if (['usage', 'empty', 'matching'].includes(variant)) {
      expect(hosts()).toEqual(['responses'])
      expect(JSON.parse(text)).toMatchObject({ content: [{ text: 'first answer' }, { ...call, type: 'tool_use' }], usage: { output_tokens: 37 } })
    } else {
      expect(hosts()).toEqual(['responses', 'backup'])
      expect(text).not.toMatch(/call_1|call_0|first\.txt/)
    }
  })

  it.each([true, false])('keeps an independently complete tool when only its usage is unterminated (stream: %s)', async stream => {
    const plan = planOf('responses', 'backup')
    plan.materialize = async entry => ({ ...CONFIGS[entry.sourceId], forceStream: true })
    const item = { type: 'function_call', id: 'fc', call_id: call.id, name: call.name, arguments: args, status: 'completed' }
    const early = { type: 'response.output_item.done', output_index: 1, item }
    const tail = { type: 'response.completed', response: { status: 'completed', usage: { output_tokens: 37 } } }
    upstreams.set('responses.test', () => sse(`data: ${JSON.stringify(early)}\n\ndata: ${JSON.stringify(tail)}`))
    const { text } = await ask(plan, { stream })
    expect(hosts()).toEqual(['responses'])
    expect(text).toContain(call.id)
    expect(text).toContain('"output_tokens":37')
    expect(facts).toMatchObject([{ sourceId: 'responses', outcome: 'succeeded', usageRaw: { output_tokens: 37 } }])
    if (stream) expect(text).toContain('event: message_stop')
    else expect(JSON.parse(text).content).toEqual([{ type: 'tool_use', ...call }])
  })

  it('allows an accounting-only line after a complete collected Chat call', async () => {
    const plan = planOf('openai', 'backup')
    plan.materialize = async entry => ({ ...CONFIGS[entry.sourceId], forceStream: true })
    const first = openAiChunk({ tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: args } }] })
    const tail = openAiChunk({}, 'tool_calls', { prompt_tokens: 3, completion_tokens: 37 })
    upstreams.set('openai.test', () => sse(first, tail.trimEnd()))
    const { text } = await ask(plan, { stream: false })
    expect(hosts()).toEqual(['openai'])
    expect(JSON.parse(text)).toMatchObject({ content: [{ ...call, type: 'tool_use' }], usage: { output_tokens: 37 } })
    expect(facts).toMatchObject([{ sourceId: 'openai', outcome: 'succeeded', usageRaw: { prompt_tokens: 3, completion_tokens: 37 } }])
  })

  it.each(['', args.slice(0, -1)])('keeps an already finished Chat call when only its usage is unterminated (%#)', async input => {
    const plan = planOf('openai', 'backup')
    plan.materialize = async entry => ({ ...CONFIGS[entry.sourceId], forceStream: true })
    const first = openAiChunk({ tool_calls: [{ index: 0, id: call.id, function: { name: call.name, arguments: input } }] })
    upstreams.set('openai.test', () => sse(first, openAiChunk({}, 'tool_calls'), 'data: {"choices":[],"usage":{"completion_tokens":37}}'))
    const { text } = await ask(plan, { stream: false })
    expect(hosts()).toEqual(['openai'])
    expect(JSON.parse(text)).toMatchObject({ content: [{ ...call, type: 'tool_use', input: input ? call.input : {} }], usage: { output_tokens: 37 } })
  })

  it('does not add a tool from an unterminated last line to collected text', async () => {
    const plan = planOf('openai', 'backup')
    plan.materialize = async member => ({ ...CONFIGS[member.sourceId], forceStream: true })
    const tail = openAiChunk({ tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: args } }] }, 'tool_calls')
    upstreams.set('openai.test', () => sse(chatText, tail.trimEnd()))
    const { text } = await ask(plan, { stream: false })
    expect(hosts()).toEqual(['openai', 'backup'])
    expect(text).not.toContain('first.txt')
  })

  it('does not repair an incomplete collected call using an unterminated stop after text', async () => {
    const plan = planOf('openai', 'backup')
    plan.materialize = async entry => ({ ...CONFIGS[entry.sourceId], forceStream: true })
    const first = openAiChunk({ tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: args.slice(0, -1) } }] })
    upstreams.set('openai.test', () => sse(chatText, first, openAiChunk({}, 'tool_calls').trimEnd()))
    const { text } = await ask(plan, { stream: false })
    expect(hosts()).toEqual(['openai', 'backup'])
    expect(text).not.toContain('first.txt')
  })

  it.each([true, false])('does not let an unterminated DONE repair a tool or replay visible content (stream: %s)', async stream => {
    const plan = planOf('openai', 'backup')
    plan.materialize = async entry => ({ ...CONFIGS[entry.sourceId], forceStream: true })
    const first = openAiChunk({ tool_calls: [{ index: 0, id: call.id, function: { name: call.name, arguments: args.slice(0, -1) } }] })
    upstreams.set('openai.test', () => sse(chatText, first, 'data: [DONE]'))
    const { text } = await ask(plan, { stream })
    expect(hosts()).toEqual(stream ? ['openai'] : ['openai', 'backup'])
    if (stream) {
      expect(text).toContain('first answer')
      expect(text).toContain('event: error')
      expect(text).not.toContain('event: message_stop')
    } else expect(JSON.parse(text).content).toEqual([{ type: 'text', text: 'from backup' }])
  })

  it('keeps the final usage from an unterminated line after the reply has begun', async () => {
    upstreams.set('openai.test', () => sse(chatText, openAiChunk({}, 'stop', { prompt_tokens: 3, completion_tokens: 37 }).trimEnd()))
    const { text } = await ask(planOf('openai', 'backup'))
    expect(hosts()).toEqual(['openai'])
    expect(text).toContain('first answer')
    expect(text).toContain('"output_tokens":37')
    expect(text).toContain('event: message_stop')
  })
})

describe('Anthropic refusal routing on the wire', () => {
  const plan = planOf('claude', 'backup')
  const start = anthropicFrame('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-x', content: [], usage: { input_tokens: 3, output_tokens: 0 } } })
  const details = { type: 'refusal', category: 'policy', explanation: 'The provider declined this request.' }
  const refusal = anthropicFrame('message_delta', { delta: { stop_reason: 'refusal', stop_details: details }, usage: { output_tokens: 4 } })
  const usage = anthropicFrame('message_delta', { delta: {}, usage: { output_tokens: 37 } })
  const stop = anthropicFrame('message_stop', {})

  beforeEach(() => {
    upstreams.set('backup.test', () => openAiText('from backup'))
  })

  function expectRefusal(text: string, outputTokens: number, inputTokens = 3) {
    expect(hosts()).toEqual(['claude'])
    const events = text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)))
    expect(events.map(event => event.type)).toEqual(['message_start', 'message_delta', 'message_stop'])
    expect(events[1]).toMatchObject({ delta: { stop_reason: 'refusal', stop_details: details }, usage: { input_tokens: inputTokens, output_tokens: outputTokens } })
    const health = getGroupHealth({ ...plan, members: plan.members.map(entry => entry.member) })
    expect(health[0]).toMatchObject({ state: 'ready', failures: 0, lastFailureAt: null, rest: null })
  }

  function openStream(initial: string) {
    let body!: ReadableStreamDefaultController<Uint8Array>
    const cancelled = vi.fn()
    upstreams.set('claude.test', init => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller
        controller.enqueue(Buffer.from(initial))
        init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true })
      },
      cancel: cancelled,
    })))
    return {
      send: (text: string) => body.enqueue(Buffer.from(text)),
      close: () => { if (!cancelled.mock.calls.length && !seen[0]?.signal?.aborted) body.close() },
      cancelled,
    }
  }

  it.each([undefined, 3])('keeps context repair out of refusal statistics (late output: %s)', async output => {
    const late = output === undefined ? '' : anthropicFrame('message_delta', { delta: {}, usage: { output_tokens: output } })
    upstreams.set('claude.test', () => sse(anthropicFrame('message_start', { message: { model: 'claude-x' } }),
      anthropicFrame('message_delta', { delta: { stop_reason: 'refusal', stop_details: details } }), late, stop))
    const { text } = await ask(plan)
    expectRefusal(text, output ?? 0, 7)
    expect(facts).toMatchObject([{ outcome: 'succeeded', estimator: null, usageEstimated: { input: false, output: false } }])
    expect(facts[0].usageEstimateValues).toBeUndefined()
    expect(facts[0].usageRaw).toEqual(output === undefined ? {} : { output_tokens: output })
  })

  it.each([['message_stop', stop], ['[DONE]', 'data: [DONE]\n\n']])('ends a refusal on %s without waiting for the connection to close', async (_name, terminal) => {
    vi.useFakeTimers()
    const stream = openStream(start + refusal + usage + terminal)
    const res = new TimedConnection()
    const done = timedAsk(res, plan)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(res.writableEnded).toBe(true)
      expectRefusal(res.chunks.join(''), 37)
      expect(stream.cancelled).toHaveBeenCalledOnce()
    } finally {
      stream.close()
      await done
    }
  })

  it('commits the refusing account before the first-content deadline while later usage is pending', async () => {
    vi.useFakeTimers()
    const stream = openStream(start + refusal)
    const res = new TimedConnection()
    const done = timedAsk(res, plan)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(res.chunks.join('')).toContain('event: message_start')
      await vi.advanceTimersByTimeAsync(ATTEMPT_FIRST_CONTENT_TIMEOUT_MS + 1)
      expect(hosts()).toEqual(['claude'])
      expect(res.writableEnded).toBe(false)
      stream.send(usage + stop)
      await vi.advanceTimersByTimeAsync(1)
      expectRefusal(res.chunks.join(''), 37)
    } finally {
      stream.close()
      await done
    }
  })

  it('keeps a refusal when the provider follows it with usage and a stream error', async () => {
    upstreams.set('claude.test', () => sse(start, refusal, usage, anthropicFrame('error', { error: { type: 'api_error', message: 'late error' } })))
    const { text } = await ask(plan)
    expectRefusal(text, 37)
  })

  describe.each(['newline', 'EOF'])('refusal accounting at %s', ending => {
    it.each([
      ['message_stop', anthropicFrame('message_stop', { usage: { output_tokens: 9 } }), 9],
      ['late error', anthropicFrame('error', { error: { type: 'api_error', message: 'late error' } }), 4],
      ['late error with usage', anthropicFrame('error', { error: { type: 'api_error', message: 'late error', usage: { output_tokens: 9 } } }), 9],
    ] as const)('keeps the refusal and records only final usage from %s', async (_name, terminal, output) => {
      upstreams.set('claude.test', () => sse(start, refusal, ending === 'EOF' ? terminal.trimEnd() : terminal))
      const { text } = await ask(plan)
      expectRefusal(text, 4)
      expect(facts).toMatchObject([{
        outcome: 'succeeded', errorClass: null, usageRaw: { input_tokens: 3, output_tokens: output },
      }])
    })
  })

  it.each([['after message_start', start], ['as the only event', '']])('recognizes a refusal without a trailing newline %s', async (_name, prefix) => {
    upstreams.set('claude.test', () => sse(prefix + refusal.trimEnd()))
    const { text } = await ask(plan)
    expectRefusal(text, 4, prefix ? 3 : expect.any(Number))
  })

  function disconnectAfter(tail: string) {
    upstreams.set('claude.test', () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from(start + tail))
        // A stream error discards unread bytes; deliver the final chunk before cutting the connection.
        setImmediate(() => controller.error(new Error('connection reset')))
      },
    })))
  }

  it.each([['a complete refusal', refusal], ['an unterminated refusal', refusal.trimEnd()]])('keeps %s when the connection resets', async (_name, tail) => {
    disconnectAfter(tail)
    const { text } = await ask(plan)
    expectRefusal(text, 4)
  })

  it.each([
    ['an unterminated text delta', anthropicFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'partial answer' } }).trimEnd()],
    ['a truncated refusal', refusal.trimEnd().slice(0, -1)],
  ])('still tries the backup for %s when the connection resets', async (_name, tail) => {
    disconnectAfter(tail)
    const { text } = await ask(plan)
    expect(hosts()).toEqual(['claude', 'backup'])
    expect(text).toContain('from backup')
    expect(text).not.toContain('partial answer')
    expect(text).not.toContain(details.explanation)
  })

  it('keeps the refusal explanation and final usage from an unterminated accounting update', async () => {
    const accounting = anthropicFrame('message_delta', { delta: { stop_details: null }, usage: { output_tokens: 37 } })
    upstreams.set('claude.test', () => sse(start, refusal, accounting.trimEnd()))
    const { text } = await ask(plan)
    expectRefusal(text, 37)
    expect(facts).toMatchObject([{
      sourceId: 'claude', dispatch: 1, dispatchReason: 'initial', outcome: 'succeeded',
      usageRaw: { input_tokens: 3, output_tokens: 37 }, usageEstimated: { input: false, output: false },
    }])
  })

  const invalidText = anthropicFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: { broken: true } } })

  it('ends with an error when the last member sends a non-string text delta', async () => {
    upstreams.set('claude.test', () => sse(start, invalidText,
      anthropicFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'after the gap' } }),
      stop,
    ))
    const { response, text } = await ask(planOf('claude'), { signal: AbortSignal.timeout(3_000) })
    expect(hosts()).toEqual(['claude'])
    expect(response.ok).toBe(false)
    expect(JSON.parse(text).type).toBe('error')
    expect(text).not.toMatch(/after the gap|broken|event: message_stop/)
  })

  it('stops at a malformed delta after content without sending a later tool or changing accounts', async () => {
    upstreams.set('claude.test', () => sse(start,
      anthropicFrame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      anthropicFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'already sent' } }),
      invalidText,
      anthropicFrame('content_block_stop', { index: 0 }),
      anthropicFrame('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'late', name: 'Read', input: { file_path: 'a' } } }),
      anthropicFrame('content_block_stop', { index: 1 }),
      stop,
    ))
    const { text } = await ask(plan)
    expect(hosts()).toEqual(['claude'])
    expect(text).toContain('already sent')
    expect(text).toContain('event: error')
    expect(text).not.toMatch(/broken|tool_use|event: message_stop|from backup/)
  })

  it('delivers ordinary repaired text from the first account', async () => {
    upstreams.set('claude.test', () => anthropicText('from claude'))
    const { text } = await ask(plan)
    expect(hosts()).toEqual(['claude'])
    expect(text).toContain('from claude')
    expect(text).toContain('"stop_reason":"end_turn"')
  })

  it.each([
    ['an empty reply', stop],
    ['a stream error before any answer', anthropicFrame('error', { error: { type: 'api_error', message: 'upstream error' } })],
    ['an unterminated ordinary data line', anthropicFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'unterminated' } }).trimEnd()],
  ])('still tries the backup after %s', async (_name, tail) => {
    upstreams.set('claude.test', () => sse(start, tail))
    const { text } = await ask(plan)
    expect(hosts()).toEqual(['claude', 'backup'])
    expect(text).toContain('from backup')
    expect(text).not.toContain('unterminated')
  })

  it('forwards an official Anthropic refusal byte-for-byte', async () => {
    const wire = start + refusal + usage + stop
    upstreams.set('api.anthropic.com', () => sse(wire))
    const { text } = await ask(planOf('native', 'backup'))
    expect(hosts()).toEqual(['api.anthropic.com'])
    expect(text).toBe(wire)
  })
})

describe('dispatch usage on the wire', () => {
  it('does not authenticate requests carrying a valid correlation header', async () => {
    const response = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...correlationHeaders }, body: '{}',
    })
    expect(response.status).toBe(401)
    expect(seen).toHaveLength(0)
    expect(facts).toHaveLength(0)
  })

  it('sends no usage correlation headers over an actual loopback connection to an upstream', async () => {
    let received: IncomingHttpHeaders | undefined
    const upstream = createServer((req, res) => {
      received = req.headers
      req.resume()
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ type: 'message', model: 'upstream', content: [{ type: 'text', text: 'reply' }],
        usage: { input_tokens: 2, output_tokens: 1 } }))
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    try {
      const address = upstream.address() as AddressInfo
      const config = { ...CONFIGS.claude, url: `http://127.0.0.1:${address.port}/v1/messages` }
      const { response } = await askDirect(config, { stream: false }, { headers: correlationHeaders })
      expect(response.status).toBe(200)
      expect(received?.['x-api-key']).toBe(config.key)
      expect(received).not.toHaveProperty('x-halo-usage-request')
      expect(received).not.toHaveProperty('x-halo-usage-session')
      expect(facts).toHaveLength(1)
    } finally {
      await new Promise<void>(resolve => upstream.close(() => resolve()))
    }
  })

  it('retains a stable SDK sequence across attempts without changing the outbound body or headers', async () => {
    upstreams.set('openai.test', () => openAiText('unchanged'))
    const sourceRun = '978b1fc3-6bd7-45f5-bf25-b1faedf8575f'
    const requestId = 'rq_01ARZ3NDEKTSV4RRFFQ69G5FAV'
    const request = { stream: true, tools: [{ name: 'inspect', input_schema: { type: 'object' } }] }
    for (const attempt of [1, 2]) {
      const headers = { ...correlationHeaders, 'x-halo-usage-request': `${requestId};${attempt};${sourceRun};123` }
      await askDirect(CONFIGS.openai, request, { headers })
    }
    expect(facts).toMatchObject([1, 2].map(attempt => ({ requestId, attempt, sourceRun, sourceSeq: 123, dispatch: 1 })))
    stopObserving()
    await askDirect(CONFIGS.openai, request)
    for (const send of seen) {
      expect(send.body).toEqual(seen[2].body)
      expect(send.headers.has('x-halo-usage-request')).toBe(false)
      expect(send.headers.has('x-halo-usage-session')).toBe(false)
    }
    expect(facts).toHaveLength(2)
  })

  it.each(['0', '9007199254740992', '1;2'])('rejects an invalid source sequence %s without rejecting the request', async sequence => {
    upstreams.set('openai.test', () => openAiText('answer'))
    const forged = `${correlationHeaders['x-halo-usage-request']};978b1fc3-6bd7-45f5-bf25-b1faedf8575f;${sequence}`
    const { text } = await askDirect(CONFIGS.openai, { stream: true }, { headers: { 'x-halo-usage-request': forged } })
    expect(text).toContain('answer')
    expect(facts).toMatchObject([{ requestIdSource: 'router_minted', attempt: 1 }])
    expect(seen[0].headers.has('x-halo-usage-request')).toBe(false)
  })

  it('does not allocate a dispatch when the proxy guard refuses before sending', async () => {
    upstreams.set('openai.test', () => { throw Object.assign(new Error('refused [proxy-required:none]'), { name: 'ProxyRequiredError', reason: 'none' }) })
    upstreams.set('claude.test', () => anthropicText('next real send'))
    const { response } = await ask(planOf('openai', 'claude'))
    expect(response.status).toBe(200)
    expect(facts).toMatchObject([{ dispatch: 1, dispatchReason: 'failover', sourceId: 'claude', outcome: 'succeeded' }])
  })

  it('does no usage work after the last observer unsubscribes', async () => {
    stopObserving()
    upstreams.set('openai.test', () => openAiText('unchanged reply'))
    const { text } = await askDirect(CONFIGS.openai, { stream: true }, { headers: correlationHeaders })
    expect(text).toContain('unchanged reply')
    expect(facts).toEqual([])
  })

  it('estimates only missing native Anthropic components without modifying client bytes', async () => {
    const begin = anthropicFrame('message_start', { message: { model: 'claude-real' } })
    const text = 'private answer'
    const delta = anthropicFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
    const stop = anthropicFrame('message_stop', {})
    for (const usage of [undefined, { input_tokens: 0 }, { output_tokens: 0 }, { total_tokens: 0 }, { cache_read_input_tokens: 45 }]) {
      const wire = begin + delta + anthropicFrame('message_delta', { usage, delta: { stop_reason: 'end_turn' } }) + stop
      upstreams.set('api.anthropic.com', () => sse(wire))
      const result = await askDirect(CONFIGS.native, { stream: true })
      expect(result.text).toBe(wire)
    }
    const output = estimateUsageTokens(text)
    expect(facts.map(f => f.usageEstimateValues)).toEqual([
      { input: expect.any(Number), output }, { output }, { input: expect.any(Number) }, undefined, { output },
    ])
    expect(facts[0].usageRaw).toEqual({})
    expect(facts[0].estimator).toEqual({ method: 'chars_x1.35', version: 1 })
    expect(JSON.stringify(facts)).not.toContain(text)
  })

  it('keeps native non-stream context repair separate from reported zero and estimated usage', async () => {
    const content = [{ type: 'text', text: 'answer' }]
    for (const usage of [undefined, { input_tokens: 0, output_tokens: 0 }]) {
      upstreams.set('api.anthropic.com', () => json(200, { type: 'message', model: 'actual', content, usage }))
      const reply = await askDirect(CONFIGS.native, { stream: false })
      expect(JSON.parse(reply.text).usage.output_tokens).toBe(estimateUsageTokens('answer'))
    }
    expect(facts[0].usageEstimateValues).toEqual({ input: expect.any(Number), output: estimateUsageTokens('answer') })
    expect(facts[1].usageEstimateValues).toBeUndefined()
    expect(facts[1].usageRaw).toEqual({ input_tokens: 0, output_tokens: 0 })
  })

  it('does not estimate refused or broken native streams and keeps reported partial usage', async () => {
    const content = anthropicFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'partial' } })
    for (const terminal of [anthropicFrame('message_delta', { delta: { stop_reason: 'refusal' } }) + anthropicFrame('message_stop', {}),
      anthropicFrame('error', { error: { usage: { output_tokens: 3 } } }), '']) {
      upstreams.set('api.anthropic.com', () => sse(content, terminal))
      await askDirect(CONFIGS.native, { stream: true })
    }
    for (const terminal of ['response.failed', 'response.cancelled', 'response.incomplete']) {
      upstreams.set('responses.test', () => sse('data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
        `data: ${JSON.stringify({ type: terminal, response: { usage: { input_tokens: 4 } } })}\n\n`))
      await askDirect(CONFIGS.responses, { stream: true, input: 'hello' }, { endpoint: 'responses' })
    }
    expect(facts.map(f => f.usageEstimateValues)).toEqual(Array(6).fill(undefined))
    expect(facts[1].usageRaw).toEqual({ output_tokens: 3 })
    expect(facts[4]).toMatchObject({ outcome: 'cancelled', usageRaw: { input_tokens: 4 } })
  })

  it.each([true, false])('honors native refusal.done before a status-only completion (namespaced: %s)', async namespaced => {
    const tools = namespaced ? [{ type: 'namespace', name: 'mcp__local__', tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }] }] : []
    const wire = 'event: response.refusal.done\ndata: {"type":"response.refusal.done","refusal":"declined"}\n\n'
      + 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n'
    upstreams.set('responses.test', () => sse(wire))
    const reply = await askDirect(CONFIGS.responses, { stream: true, input: 'hello', tools }, { endpoint: 'responses' })
    expect(reply.text).toBe(wire)
    expect(facts).toMatchObject([{ outcome: 'succeeded', estimator: null }])
    expect(facts[0].usageEstimateValues).toBeUndefined()
  })

  it.each([true, false])('recognizes a native refusal reported only in a part or item (namespaced: %s)', async namespaced => {
    const tools = namespaced ? [{ type: 'namespace', name: 'mcp__local__', tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }] }] : []
    const part = { type: 'refusal', refusal: 'declined' }
    const item = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(9000) }, part] }
    for (const event of [{ type: 'response.content_part.done', part }, { type: 'response.output_item.done', item },
      { type: 'response.content_part.added', part: { type: 'output_text', text: 'refusal' } }]) {
      const wire = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n` +
        'data: {"type":"response.completed","response":{"status":"completed","usage":{"output_tokens":3}}}\n\n'
      upstreams.set('responses.test', () => sse(wire))
      const reply = await askDirect(CONFIGS.responses, { stream: true, input: 'hello', tools }, { endpoint: 'responses' })
      expect(reply.text).toBe(wire)
    }
    expect(facts.map(f => f.usageRaw)).toEqual(Array(3).fill({ output_tokens: 3 }))
    expect(facts.map(f => f.usageEstimateValues)).toEqual([undefined, undefined, { input: expect.any(Number) }])
  })

  it('does not estimate a refusal in a large terminal snapshot after native deltas', async () => {
    const output = [{ type: 'message', content: [{ type: 'output_text', text: 'x'.repeat(30_000) }, { type: 'refusal', refusal: 'no' }] }]
    const terminal = `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n`
    upstreams.set('responses.test', () => sse('data: {"type":"response.output_text.delta","delta":"x"}\n\n', terminal))
    await askDirect(CONFIGS.responses, { stream: true, input: 'hello' }, { endpoint: 'responses' })
    expect(facts).toMatchObject([{ outcome: 'succeeded', estimator: null }])
    expect(facts[0].usageEstimateValues).toBeUndefined()
  })

  it.each(['claude', 'openai', 'responses'])('keeps partial %s text and counts only late reported usage on refusal', async provider => {
    const partial = 'partial reply'
    const output = [{ type: 'message', content: [{ type: 'refusal', refusal: 'declined' }] }]
    const wire = provider === 'claude' ? [
      anthropicFrame('message_start', { message: { model: 'claude-x' } }),
      anthropicFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: partial } }),
      anthropicFrame('message_delta', { delta: { stop_reason: 'refusal' } }), anthropicFrame('message_stop', { usage: { output_tokens: 3 } }),
    ] : provider === 'openai' ? [openAiChunk({ content: partial }), openAiChunk({}, 'content_filter'),
      'data: {"choices":[],"usage":{"completion_tokens":3}}\n\n', 'data: [DONE]\n\n'] : [
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: partial })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.completed', response: { output, usage: { output_tokens: 3 } } })}\n\n`,
    ]
    upstreams.set(`${provider}.test`, () => sse(...wire))
    const { text } = await askDirect(CONFIGS[provider], { stream: true })
    expect(text).toContain(partial)
    expect(text).toContain('event: message_stop')
    expect(facts).toMatchObject([{ outcome: 'succeeded', estimator: null }])
    expect(facts[0].usageEstimateValues).toBeUndefined()
    expect(facts[0].usageRaw).toEqual(provider === 'openai' ? { completion_tokens: 3 } : { output_tokens: 3 })
  })

  it.each(['claude', 'openai', 'responses'])('keeps %s JSON refusal unestimated without removing client context repair', async provider => {
    const body = provider === 'claude' ? { type: 'message', content: [], stop_reason: 'refusal' }
      : provider === 'openai' ? { choices: [{ message: { role: 'assistant', content: 'partial' }, finish_reason: 'content_filter' }] }
        : { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'declined' }] }] }
    upstreams.set(`${provider}.test`, () => json(200, body))
    const { text } = await askDirect(CONFIGS[provider], { stream: false })
    expect(JSON.parse(text).usage.input_tokens).toBeGreaterThan(0)
    expect(facts).toMatchObject([{ outcome: 'succeeded', estimator: null, usageEstimated: { input: false, output: false } }])
    expect(facts[0].usageRaw).toEqual({})
    expect(facts[0].usageEstimateValues).toBeUndefined()
  })

  it('does not infer a refusal from empty text or a normal stop sequence', async () => {
    upstreams.set('claude.test', () => json(200, { type: 'message', content: [], stop_reason: 'stop_sequence' }))
    await askDirect(CONFIGS.claude, { stream: false })
    expect(facts[0].usageEstimateValues).toEqual({ input: expect.any(Number) })
  })

  it.each(['refusal', 'content_filter'])('does not add estimates for a compatible %s snapshot', async stop_reason => {
    const response = { stop_reason, output: [{ type: 'message', content: [{ type: 'output_text', text: 'not a normal reply' }] }] }
    upstreams.set('responses.test', () => sse(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`))
    await askDirect(CONFIGS.responses, { stream: true })
    expect(facts).toMatchObject([{ usageEstimated: { input: false, output: false }, estimator: null }])
  })

  it.each([true, false])('estimates native Codex output with and without namespace handling (namespaced: %s)', async namespaced => {
    const tools = namespaced ? [{ type: 'namespace', name: 'mcp__local__', tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }] }] : []
    const text = 'private reply'
    const delta = `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\r\n\r\n`
    const terminal = 'data: {"type":"response.completed","response":{"status":"completed"}}\r\n\r\n'
    const image = 'data:image/png;base64,' + 'A'.repeat(64_000)
    const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }, { type: 'input_image', image_url: image }] }]
    upstreams.set('responses.test', () => sse(delta, terminal))
    const reply = await askDirect(CONFIGS.responses, { stream: true, input, tools }, { endpoint: 'responses' })
    expect(reply.text).toBe(delta + terminal)
    expect(facts).toMatchObject([{ outcome: 'succeeded', usageRaw: {}, usageEstimateValues: { input: expect.any(Number), output: estimateUsageTokens(text) } }])
    expect(facts[0].usageEstimateValues!.input).toBeLessThan(500)
    expect(JSON.stringify(facts)).not.toContain(text)
  })

  it.each(['messages', 'responses'] as const)('accounts for a Responses snapshot without text deltas on /%s', async endpoint => {
    const text = 'private terminal reply'
    const response = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }
    const wire = `data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`
    upstreams.set('responses.test', () => sse(wire))
    const reply = await askDirect(CONFIGS.responses, { stream: true, input: 'hello' }, { endpoint })
    if (endpoint === 'responses') expect(reply.text).toBe(wire)
    else expect(reply.text).not.toContain(text)
    upstreams.set('responses.test', () => json(200, response))
    await askDirect(CONFIGS.responses, { stream: false, input: 'hello' }, { endpoint })
    expect(facts.map(f => f.usageEstimateValues)).toEqual(Array(2).fill({ input: expect.any(Number), output: estimateUsageTokens(text) }))
  })

  it('preserves raw native Anthropic SSE while privately observing model and usage', async () => {
    const native = { ...CONFIGS.claude, url: 'https://api.anthropic.com/v1/messages', headers: { 'X-Halo-Usage-Session': 'do-not-forward' } }
    const wire = anthropicFrame('message_start', { message: { model: 'claude-real', usage: { input_tokens: 0, cache_read_input_tokens: 40 } } })
      + anthropicFrame('message_delta', { usage: { output_tokens: 7, vendor_note: 'not usage' } })
      + anthropicFrame('message_stop', {})
    upstreams.set('api.anthropic.com', () => sse(wire.slice(0, 23), wire.slice(23)))
    const { text } = await askDirect(native, { stream: true }, { headers: correlationHeaders })
    expect(text).toBe(wire)
    expect(seen[0].headers.get('x-halo-usage-request')).toBeNull()
    expect(seen[0].headers.get('x-halo-usage-session')).toBeNull()
    expect(facts).toMatchObject([{
      usageWire: 'anthropic', outcome: 'succeeded', requestedModel: 'picked', actualModel: 'claude-real',
      usageRaw: { input_tokens: 0, cache_read_input_tokens: 40, output_tokens: 7 },
      usageEstimated: { input: false, output: false }, usageZeroFilled: { input: false, output: false, cacheRead: false, cacheCreation: false },
    }])
    expect(Object.keys(facts[0].usageRaw)).toHaveLength(3)
  })

  it('numbers a forced-stream resend and its later group fallback without counting them twice', async () => {
    let sends = 0
    upstreams.set('openai.test', () => ++sends === 1
      ? json(400, { error: { message: 'stream must be set to true' } }) : json(503, { error: {} }))
    upstreams.set('claude.test', () => json(200, {
      type: 'message', model: 'claude-x', stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'whole answer' }], usage: { input_tokens: 3, output_tokens: 2 },
    }))
    const { response } = await ask(planOf('openai', 'claude'), { stream: false, usageHeaders: correlationHeaders })
    expect(response.status).toBe(200)
    expect(facts).toMatchObject([
      { dispatch: 1, dispatchReason: 'initial', outcome: 'failed', httpStatus: 400 },
      { dispatch: 2, dispatchReason: 'forced_stream_resend', outcome: 'failed', httpStatus: 503 },
      { dispatch: 3, dispatchReason: 'failover', outcome: 'succeeded', httpStatus: 200 },
    ])
    expect(facts.map(fact => fact.attempt)).toEqual([3, 3, 3])
  })

  it('numbers the inline-schema resend and projects only the second reply\'s usage', async () => {
    let sends = 0
    upstreams.set('openai.test', () => ++sends === 1
      ? json(400, { error: { message: 'schema contains $ref' } })
      : json(200, {
        id: 'reply', model: 'gpt-real', choices: [{ message: { role: 'assistant', content: 'actual reply' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 1 } },
      }))
    const { response } = await askDirect(CONFIGS.openai, {
      stream: false, tools: [{ name: 'inspect', input_schema: {
        type: 'object', properties: { input: { $ref: '#/$defs/Input' } }, $defs: { Input: { type: 'string' } },
      } }],
    }, { headers: { 'x-halo-usage-request': 'rr_fake;1', 'x-halo-usage-session': 'invalid' } })
    expect(response.status).toBe(200)
    expect(facts).toMatchObject([
      { dispatch: 1, dispatchReason: 'initial', outcome: 'failed', httpStatus: 400, usageRaw: {} },
      { dispatch: 2, dispatchReason: 'schema_inline_resend', outcome: 'succeeded', actualModel: 'gpt-real', usageRaw: {
        prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 1 },
      } },
    ])
    expect(facts[0]).toMatchObject({ requestId: expect.stringMatching(/^rr_\d{13}_[a-f\d-]+$/), requestIdSource: 'router_minted', sessionKey: null, attempt: 1 })
    expect(facts[1].requestId).toBe(facts[0].requestId)
  })

  it('does not confuse reported zero, fallback estimates and missing fields', async () => {
    upstreams.set('openai.test', () => sse(
      openAiChunk({ content: 'known text' }),
      openAiChunk({}, 'stop', { prompt_tokens: 0, prompt_tokens_details: { cached_tokens: 0, value: 'do not collect' } }),
      'data: [DONE]\n\n',
    ))
    const unlisten = onUsageDispatch(() => { throw new Error('observer failed') })
    try {
      const { text } = await askDirect(CONFIGS.openai, { stream: true })
      expect(text).toContain('known text')
      expect(facts).toMatchObject([{
        outcome: 'succeeded', usageRaw: { prompt_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } },
        usageEstimated: { input: false, output: true }, usageEstimateValues: { output: expect.any(Number) },
        usageZeroFilled: { input: false, output: false, cacheRead: false, cacheCreation: true },
      }])
      expect(facts[0].usageRaw.prompt_tokens_details).toEqual({ cached_tokens: 0 })
      expect(facts[0].usageRaw).not.toHaveProperty('completion_tokens')
    } finally {
      unlisten()
    }
  })

  it('observes each failed and successful send including provider totals before a resend', async () => {
    let sends = 0
    upstreams.set('openai.test', () => ++sends === 1
      ? json(400, { error: { message: 'stream must be set to true' }, usage: { total_tokens: 10 } })
      : json(503, { error: { message: 'unavailable', usage: { total_tokens: 0 } } }))
    upstreams.set('claude.test', () => json(200, {
      type: 'message', model: 'claude-server', stop_reason: 'end_turn', content: [{ type: 'text', text: 'answer' }],
      usage: { input_tokens: 0, cache_read_input_tokens: 90, output_tokens: 0 },
    }))
    await ask(planOf('openai', 'claude'), { stream: false })
    expect(facts).toMatchObject([
      { dispatch: 1, outcome: 'failed', usageRaw: { total_tokens: 10 } },
      { dispatch: 2, outcome: 'failed', usageRaw: { total_tokens: 0 } },
      { dispatch: 3, outcome: 'succeeded', dispatchedModel: 'claude-x', responseModel: 'claude-server',
        usageEstimated: { input: false, output: false }, usageRaw: { input_tokens: 0, cache_read_input_tokens: 90, output_tokens: 0 } },
    ])
    expect(facts[0].sourceRun).toEqual(expect.any(String))
    expect(facts[0].sourceSeq).toBeGreaterThan(0)
    expect(new Set(facts.map(fact => fact.sourceSeq)).size).toBe(1)
    await askDirect(CONFIGS.claude, { stream: false })
    expect(facts[3].sourceRun).toBe(facts[0].sourceRun)
    expect(facts[3].sourceSeq).toBeGreaterThan(facts[0].sourceSeq!)
  })

  it.each(['chat_completions', 'responses', 'anthropic_passthrough'] as const)('retains %s usage on the final line without a newline', async apiType => {
    const total = { total_tokens: 103 }
    const config = apiType === 'anthropic_passthrough' ? CONFIGS.claude : { ...CONFIGS.openai, apiType }
    const tail = apiType === 'chat_completions' ? openAiChunk({}, 'stop', total)
      : apiType === 'responses' ? `data: ${JSON.stringify({ type: 'response.completed', response: { usage: total } })}`
        : anthropicFrame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: total })
    const start = apiType === 'chat_completions' ? openAiChunk({ content: 'answer' })
      : apiType === 'responses' ? 'data: {"type":"response.output_text.delta","delta":"answer"}\n\n'
        : anthropicFrame('message_start', { message: { id: 'm', model: 'claude-x' } }) +
          anthropicFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'answer' } })
    upstreams.set(new URL(config.url).hostname, () => sse(start, tail.slice(0, 9), tail.slice(9).trimEnd()))
    const { text } = await askDirect(config, { stream: true }, { headers: correlationHeaders })
    expect(text).toContain('answer')
    expect(facts).toMatchObject([{ usageRaw: total, firstTokenAt: expect.any(Number), usageEstimated: { input: false, output: false } }])
    expect(facts[0].sourceSeq).toBeUndefined()
    expect(facts[0].usageEstimateValues).toBeUndefined()
  })

  it.each([100, 9000])('accounts for an unterminated Chat error after content (%i characters)', async length => {
    const error = { message: 'Provider unavailable. Authorization: Bearer undelivered'.padEnd(length, 'x'), usage: { total_tokens: 7 } }
    upstreams.set('openai.test', () => sse(openAiChunk({ content: 'answer' }), `data: ${JSON.stringify({ error })}`))
    const { text } = await askDirect(CONFIGS.openai, { stream: true })
    expect(text).toContain('answer')
    expect(text).toContain('event: error')
    expect(text).toContain('Provider unavailable')
    expect(text).not.toContain('event: message_stop')
    expect(text).not.toContain('undelivered')
    expect(facts).toMatchObject([{ outcome: 'failed', usageRaw: { total_tokens: 7 } }])
    expect(JSON.stringify(facts)).not.toContain('undelivered')
  })

  it('captures usage in an error frame without treating a role as a content token', async () => {
    upstreams.set('openai.test', () => sse(openAiChunk({ role: 'assistant', content: '' }),
      'data: {"error":{"message":"busy"},"usage":{"total_tokens":7}}\n\n'))
    await askDirect(CONFIGS.openai, { stream: true })
    expect(facts).toMatchObject([{ outcome: 'failed', usageRaw: { total_tokens: 7 } }])
    expect(facts[0].firstTokenAt).toBeUndefined()
    expect(facts[0].usageEstimateValues).toBeUndefined()
  })

  it('preserves partial reports when a Responses stream is cancelled', async () => {
    const config = { ...CONFIGS.openai, apiType: 'responses' as const }
    upstreams.set('openai.test', () => sse(
      'data: {"type":"response.output_text.delta","delta":"started"}\n\n',
      'data: {"type":"response.cancelled","response":{"usage":{"input_tokens":0,"total_tokens":10}}}',
    ))
    await askDirect(config, { stream: true })
    expect(facts).toMatchObject([{ outcome: 'cancelled', usageRaw: { input_tokens: 0, total_tokens: 10 }, estimator: null }])
  })

  it('preserves a large Responses accounting tail without delivering unfinished text or tools', async () => {
    const config = { ...CONFIGS.openai, apiType: 'responses' as const }
    const response = { output: [{ text: 'undelivered'.repeat(8192), usage: { total_tokens: 777 } }], usage: { total_tokens: 0 } }
    upstreams.set('openai.test', () => sse('data: {"type":"response.output_text.delta","delta":"answer"}\n\n',
      `data: ${JSON.stringify({ type: 'response.completed', response })}`))
    const { text } = await askDirect(config, { stream: true })
    expect(text).not.toContain('undelivered')
    expect(facts).toMatchObject([{ usageRaw: { total_tokens: 0 }, estimator: null }])
  })

  it('records one Codex native Responses send without rewriting the stream', async () => {
    const wire = 'event: response.completed\r\ndata: {"type":"response.completed","response":{"model":"actual","usage":{"input_tokens":7,"output_tokens":3}}}\r\n\r\n'
    upstreams.set('openai.test', () => sse(wire.slice(0, -3), wire.slice(-3)))
    const config = { ...CONFIGS.openai, url: 'http://openai.test/v1/responses', apiType: 'responses' as const }
    const { text } = await askDirect(config, { stream: true, input: 'hello' }, { endpoint: 'responses', headers: correlationHeaders })
    expect(text).toBe(wire)
    expect(seen[0].headers.get('x-halo-usage-request')).toBeNull()
    expect(seen[0].headers.get('x-halo-usage-session')).toBeNull()
    expect(facts).toMatchObject([{
      dispatch: 1, dispatchReason: 'internal', usageWire: 'openai', actualModel: 'actual', outcome: 'succeeded',
      usageRaw: { input_tokens: 7, output_tokens: 3 }, usageZeroFilled: { input: false, output: false, cacheRead: false, cacheCreation: false },
    }])
  })

  it('counts only the response delivered when restoring Codex tool namespaces', async () => {
    const output = [{ type: 'function_call', name: 'mcp__local__record', arguments: '{}' }]
    const complete = (tokens: number) => `data: ${JSON.stringify({ type: 'response.completed', response: { output, usage: { output_tokens: tokens } } })}\r\n\r\n`
    upstreams.set('openai.test', () => sse(complete(7) + complete(99)))
    const config = { ...CONFIGS.openai, url: 'http://openai.test/v1/responses', apiType: 'responses' as const }
    const tools = [{ type: 'namespace', name: 'mcp__local__', tools: [{ type: 'function', name: 'record', parameters: { type: 'object' } }] }]
    const { text } = await askDirect(config, { stream: true, input: 'hello', tools }, { endpoint: 'responses' })
    expect(text).toContain('"namespace":"mcp__local__"')
    expect(text).not.toContain('"output_tokens":99')
    expect(facts).toMatchObject([{ outcome: 'succeeded', usageRaw: { output_tokens: 7 } }])
  })

  it('keeps usage but never delivers a pending native tool call after a read failure', async () => {
    const tools = [{ type: 'namespace', name: 'mcp__local__', tools: [{ type: 'function', name: 'record', parameters: { type: 'object' } }] }]
    const output = [{ type: 'function_call', name: 'mcp__local__record', arguments: '{}' }]
    const tail = { type: 'response.completed', response: { output, usage: { total_tokens: 12 } } }
    upstreams.set('responses.test', () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(tail)}`))
      setImmediate(() => controller.error(new Error('connection reset')))
    } })))
    const { text } = await askDirect(CONFIGS.responses, { stream: true, input: 'hello', tools }, { endpoint: 'responses' })
    expect(text).toContain('event: response.failed')
    expect(text).not.toContain('function_call')
    expect(facts).toMatchObject([{ outcome: 'failed', errorClass: 'stream_failure', usageRaw: { total_tokens: 12 } }])
  })

  it('marks absent Codex non-stream output as filled zero rather than reported', async () => {
    upstreams.set('openai.test', () => json(200, {
      id: 'reply', model: 'actual', choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5 },
    }))
    const { response } = await askDirect(CONFIGS.openai, { stream: false, input: 'hello' }, { endpoint: 'responses' })
    expect(response.status).toBe(200)
    expect(facts).toMatchObject([{
      usageRaw: { prompt_tokens: 5 }, usageEstimated: { input: false, output: false },
      usageZeroFilled: { input: false, output: true, cacheRead: false, cacheCreation: false },
    }])
  })

  it('records only numeric usage when a Kiro rejection echoes private image input', async () => {
    const data = 'aW1hZ2Vjb250ZW50'
    upstreams.set('kiro.test', () => json(400, {
      model: data, error: { message: `Invalid image. ${data}`, usage: { input_tokens: 8, output_tokens: 0, detail: data } },
    }))
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }
    const { text } = await askDirect({ ...CONFIGS.kiro, visionOverride: true }, { messages: [{ role: 'user', content: [image] }] })
    expect(JSON.stringify(seen[0].body)).toContain(data)
    expect(JSON.parse(text).error.message).toBe('Invalid image.')
    expect(facts).toMatchObject([{ outcome: 'failed', usageRaw: { input_tokens: 8, output_tokens: 0 } }])
    expect(JSON.stringify(facts)).not.toContain(data)
  })

  it.each([
    { metering: { inputTokens: 0, outputTokens: 7, totalTokens: 7 }, raw: { input_tokens: 0, output_tokens: 7, total_tokens: 7 }, estimated: false },
    { metering: { outputTokens: 7 }, raw: { output_tokens: 7 }, estimated: true },
    { metering: 7, raw: {}, estimated: true },
  ])('records only named Kiro token fields as reported ($metering)', async ({ metering, raw, estimated }) => {
    const usage = eventStreamFrame(
      { ':message-type': 'event', ':event-type': 'meteringEvent', ':content-type': 'application/json' },
      { usage: metering },
    )
    upstreams.set('kiro.test', () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(kiroContent('Kiro answer'))
      controller.enqueue(usage)
      controller.close()
    } })))
    const { response, text } = await askDirect(CONFIGS.kiro, { stream: true })
    expect(response.status).toBe(200)
    expect(text).toContain('"output_tokens":7')
    expect(facts[0]?.usageRaw).toEqual(raw)
    expect(facts).toMatchObject([{
      dispatch: 1, dispatchReason: 'internal', usageWire: 'kiro', outcome: 'succeeded',
      usageRaw: raw, usageZeroFilled: { output: false }, usageEstimated: { input: estimated, output: false },
      estimator: estimated ? { method: 'kiro_input', version: 1 } : null,
    }])
    expect(facts[0].usageEstimateValues).toEqual(estimated ? { input: expect.any(Number) } : undefined)
  })
})

describe('a group on the wire', () => {
  describe.each(['openai', 'claude'])('retry policy of a single %s member', member => {
    it.each([
      { name: 'quota code', body: { code: 'insufficient_quota', message: 'Request refused' }, stop: true },
      { name: 'balance reason beyond the preview', body: { error: { type: 'rate_limit_error', message: `${'Please try again. '.repeat(40)}Insufficient balance` } }, stop: true },
      { name: 'transient limit despite an upstream retry veto', body: { error: { type: 'rate_limit_error', message: 'Too many requests' } }, stop: false },
    ])('keeps the router decision for $name', async ({ body, stop }) => {
      upstreams.set(`${member}.test`, () => json(429, body, { 'x-should-retry': 'false' }))
      const { response, text } = await ask(planOf(member), { stream: false })
      expect(hosts()).toEqual([member])
      expect(response.status).toBe(429)
      expect(response.headers.get('x-should-retry')).toBe(stop ? 'false' : null)
      expect(JSON.parse(text).error.message.length).toBeLessThanOrEqual(400)
    })
  })

  it('sends the first member\'s reply, translated for the engine', async () => {
    upstreams.set('openai.test', () => openAiText('hello from openai'))
    const { response, text } = await ask(planOf('openai', 'claude'))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(text).toContain('hello from openai')
    expect(text).toContain('event: message_start')
    expect(hosts()).toEqual(['openai'])
    expect(seen[0].body.model).toBe('gpt-x')
  })

  it('moves to the next member when the first is rate limited, without the engine ever seeing the 429', async () => {
    upstreams.set('openai.test', () => json(429, { error: { type: 'rate_limit_error', message: 'Too many requests' } }, { 'retry-after': '120' }))
    upstreams.set('claude.test', () => anthropicText('hello from claude'))
    const { response, text } = await ask(planOf('openai', 'claude'), { usageHeaders: correlationHeaders })
    expect(response.status).toBe(200)
    expect(text).toContain('hello from claude')
    expect(text).not.toContain('Too many requests')
    expect(hosts()).toEqual(['openai', 'claude'])
    expect(seen[1].body.model).toBe('claude-x')
    for (const send of seen) {
      expect(send.headers.has('x-halo-usage-request')).toBe(false)
      expect(send.headers.has('x-halo-usage-session')).toBe(false)
    }
    expect(facts).toMatchObject([
      { dispatch: 1, dispatchReason: 'initial', outcome: 'failed', httpStatus: 429, sourceId: 'openai', actualModel: 'gpt-x', usageRaw: {} },
      { dispatch: 2, dispatchReason: 'failover', outcome: 'succeeded', httpStatus: 200, sourceId: 'claude', actualModel: 'claude-x', usageRaw: { input_tokens: 3, output_tokens: 2 } },
    ])
    for (const fact of facts) {
      expect(fact).toMatchObject({ requestId: 'rq_01ARZ3NDEKTSV4RRFFQ69G5FAV', requestIdSource: 'sdk_header', attempt: 3, sessionKey: correlationHeaders['x-halo-usage-session'], groupId: 'group-1', requestedModel: 'halo-auto' })
      expect(fact.firstByteAt).toBeGreaterThanOrEqual(fact.startedAt)
      expect(fact.endedAt).toBeGreaterThanOrEqual(fact.firstByteAt!)
    }
  })

  it('remembers that the first member is resting, and where the conversation went', async () => {
    upstreams.set('openai.test', () => json(429, { error: { type: 'rate_limit_error', message: 'Too many requests' } }, { 'retry-after': '120' }))
    upstreams.set('claude.test', () => anthropicText('from claude'))
    await ask(planOf('openai', 'claude'))
    seen.length = 0
    const { text } = await ask(planOf('openai', 'claude'))
    expect(text).toContain('from claude')
    expect(hosts()).toEqual(['claude'])
  })

  it('moves on when an upstream answers 200 and then reports an error before saying anything', async () => {
    upstreams.set('openai.test', () => sse(
      openAiChunk({ role: 'assistant', content: '' }),
      `data: ${JSON.stringify({ error: { message: 'The server is overloaded', type: 'overloaded_error' } })}\n\n`,
    ))
    upstreams.set('claude.test', () => anthropicText('from claude'))
    const { response, text } = await ask(planOf('openai', 'claude'))
    expect(response.status).toBe(200)
    expect(text).toContain('from claude')
    expect(hosts()).toEqual(['openai', 'claude'])
    expect(facts[0].outcome).toBe('failed')
    expect(facts[0].firstTokenAt).toBeUndefined()
    expect(facts[0].usageEstimateValues).toBeUndefined()
  })

  it('moves on when an upstream answers 200 and says nothing at all', async () => {
    upstreams.set('openai.test', () => sse(
      openAiChunk({ role: 'assistant', content: '' }),
      openAiChunk({}, 'stop', { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 }),
      'data: [DONE]\n\n',
    ))
    upstreams.set('claude.test', () => anthropicText('from claude'))
    const { text } = await ask(planOf('openai', 'claude'))
    expect(text).toContain('from claude')
    expect(hosts()).toEqual(['openai', 'claude'])
    expect(facts).toMatchObject([
      { dispatch: 1, outcome: 'failed', errorClass: 'empty', usageRaw: { prompt_tokens: 3, completion_tokens: 0 } },
      { dispatch: 2, outcome: 'succeeded' },
    ])
  })

  it('moves on when the first upstream cannot be reached', async () => {
    upstreams.set('claude.test', () => anthropicText('from claude'))
    const { text } = await ask(planOf('backup', 'claude'))
    expect(text).toContain('from claude')
  })

  it('preserves a Responses failure reason without echoing the member credential', async () => {
    const key = 'synthetic-member-credential-for-redaction'
    const plan = { ...planOf('responses'), materialize: async () => ({ ...CONFIGS.responses, key }) }
    const error = { type: 'error', message: `Account disabled for ${key}`, usage: { input_tokens: 3 } }
    upstreams.set('responses.test', () => sse(`data: ${JSON.stringify(error)}\n\n`))
    const { response, text } = await ask(plan)
    expect(hosts()).toEqual(['responses'])
    expect(response.ok).toBe(false)
    expect(JSON.parse(text).error.message).toContain('Account disabled')
    expect(text).not.toContain(key)
    expect(facts).toMatchObject([{ outcome: 'failed', errorClass: 'upstream_error', usageRaw: { input_tokens: 3 } }])
    expect(JSON.stringify(facts)).not.toContain(key)
  })

  it('destroys the client connection without replaying a tool whose input write failed', async () => {
    upstreams.set('openai.test', () => sse(openAiChunk({
      tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a"}' } }],
    }), openAiChunk({}, 'tool_calls')))
    upstreams.set('backup.test', () => openAiText('from backup'))
    const res = new TimedConnection()
    const write = res.write.bind(res)
    vi.spyOn(res, 'write').mockImplementation(chunk => {
      if (String(chunk).includes('input_json_delta')) throw new Error('lost tool input')
      return write(chunk)
    })
    await timedAsk(res, planOf('openai', 'backup'))
    expect(hosts()).toEqual(['openai'])
    expect(res.destroy).toHaveBeenCalledOnce()
    expect(seen[0].signal?.aborted).toBe(true)
    expect(res.chunks.join('')).toContain('call_1')
    expect(res.chunks.join('')).not.toMatch(/content_block_stop|message_stop|from backup/)
  })

  it('never replays an answer that has begun, even if it is cut short', async () => {
    upstreams.set('openai.test', () => new Response(new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder()
        controller.enqueue(encoder.encode(openAiChunk({ role: 'assistant', content: '' })))
        controller.enqueue(encoder.encode(openAiChunk({ content: 'half an answ' })))
        // Erroring a stream throws away what the reader has not taken yet.
        setTimeout(() => controller.error(new Error('connection reset')), 50)
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    upstreams.set('claude.test', () => anthropicText('from claude'))
    const { text } = await ask(planOf('openai', 'claude'))
    expect(text).toContain('half an answ')
    expect(text).not.toContain('from claude')
    expect(hosts()).toEqual(['openai'])
    expect(facts).toMatchObject([{ dispatch: 1, outcome: 'failed', errorClass: 'stream_failure', httpStatus: 200,
      firstTokenAt: expect.any(Number), usageEstimateValues: { input: expect.any(Number), output: expect.any(Number) } }])
  })

  it('passes on the last error and forbids the engine another round when every member failed', async () => {
    upstreams.set('openai.test', () => json(500, { error: { type: 'server_error', message: 'internal error' } }))
    upstreams.set('claude.test', () => json(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }))
    const { response, text } = await ask(planOf('openai', 'claude'))
    expect(response.status).toBe(529)
    expect(response.headers.get('x-should-retry')).toBe('false')
    expect(JSON.parse(text).error.message).toContain('All 2 models tried in "Daily" failed')
    expect(JSON.parse(text).error.message).toContain('Overloaded')
  })

  it('answers a request that is not streamed the same way', async () => {
    upstreams.set('openai.test', () => json(503, { error: { type: 'server_error', message: 'down' } }))
    upstreams.set('claude.test', () => json(200, {
      id: 'm', type: 'message', role: 'assistant', model: 'claude-x', stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'whole answer' }], usage: { input_tokens: 3, output_tokens: 2 },
    }))
    const { response, text } = await ask(planOf('openai', 'claude'), { stream: false })
    expect(response.status).toBe(200)
    expect(JSON.parse(text).content[0].text).toBe('whole answer')
  })

  it('ends a non-streaming answer that crosses the whole-reply buffer limit', async () => {
    const answer = 'x'.repeat(8 * 1024 * 1024 + 1)
    upstreams.set('claude.test', () => json(200, {
      id: 'm', type: 'message', role: 'assistant', model: 'claude-x', stop_reason: 'end_turn',
      content: [{ type: 'text', text: answer }], usage: { input_tokens: 3, output_tokens: 2 },
    }))
    const { response, text } = await ask(planOf('claude'), { stream: false, signal: AbortSignal.timeout(5_000) })
    expect(response.status).toBe(200)
    expect(JSON.parse(text).content[0].text).toBe(answer)
    expect(hosts()).toEqual(['claude'])
  })

  it('moves on from a non-streamed 200 that carries an error', async () => {
    upstreams.set('claude.test', () => json(200, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }))
    upstreams.set('backup.test', () => json(200, {
      id: 'c', object: 'chat.completion', model: 'backup-x',
      choices: [{ index: 0, message: { role: 'assistant', content: 'from backup' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }))
    const { response, text } = await ask(planOf('claude', 'backup'), { stream: false })
    expect(response.status).toBe(200)
    expect(JSON.parse(text).content[0].text).toBe('from backup')
  })

  it('keeps already observed estimates when the client disconnects after content', async () => {
    upstreams.set('openai.test', init => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(openAiChunk({ content: 'partial reply' })))
        init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true })
      },
    })))
    const response = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': encodeBackendConfig(CONFIGS.openai) },
      body: JSON.stringify({ model: 'picked', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hello' }] }),
    })
    const reader = response.body!.getReader()
    await reader.read()
    await reader.cancel()
    await vi.waitFor(() => expect(facts).toMatchObject([{ outcome: 'cancelled', firstTokenAt: expect.any(Number),
      usageEstimateValues: { input: expect.any(Number) } }]))
  })

  it('releases the upstream when the engine goes away', async () => {
    let started!: () => void
    const reached = new Promise<void>(resolve => { started = resolve })
    upstreams.set('openai.test', (init) => {
      started()
      return new Response(new ReadableStream({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    upstreams.set('claude.test', () => anthropicText('from claude'))
    const abort = new AbortController()
    const pending = ask(planOf('openai', 'claude'), { signal: abort.signal }).catch(() => null)
    await reached
    abort.abort()
    await pending
    await vi.waitFor(() => expect(seen[0].signal?.aborted).toBe(true))
    expect(hosts()).toEqual(['openai'])
    expect(facts).toMatchObject([{ requestId: expect.stringMatching(/^rr_/), attempt: 1, dispatch: 1, outcome: 'cancelled' }])
  })

  it('answers a warmup itself without asking any member', async () => {
    const { response, text } = await ask(planOf('openai', 'claude'), { text: 'Warmup' })
    expect(response.status).toBe(200)
    expect(text).toContain('Ready.')
    expect(seen).toEqual([])
    expect(facts).toEqual([])
  })

  it('answers a conversation whose group was deleted with a clear message', async () => {
    setGroupPlanResolver(() => null)
    const key = encodeBackendConfig({ sourceId: 'gone', url: 'https://halo-group.invalid/v1/chat/completions', key: 'k', model: 'halo-auto', apiType: 'chat_completions' })
    const response = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({ model: 'halo-auto', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(response.status).toBe(404)
    expect((await response.json()).error.message).toContain('no longer exists')
  })
})
