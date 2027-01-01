/**
 * handleMessagesRequest tests. Covers the three-way dispatch (anthropic
 * passthrough / kiro / OpenAI conversion), the interceptor short-circuit,
 * systemNormalized flag propagation into raw-body reuse, the Anthropic
 * upstream header merge (anthropic-beta union+dedupe, content-type single
 * value, x-api-key skipped when Authorization is present), and upstream
 * error mapping (getUpstreamError formats + status mapping via sendError).
 *
 * Every leaf the handler dispatches to is mocked (kiro adapter, converters,
 * streams, interceptors, provider adapters, proxyFetch) so a single call
 * exercises exactly one path deterministically.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { Response as ExpressResponse } from 'express'
import { CLAUDE_CODE_USER_AGENT } from '../../../src/main/openai-compat-router/utils/claude-code-identity'
import { describeAgentError } from '../../../src/renderer/components/chat/agent-error-text'
import { modelFetchFailureFromResponse } from '../../../src/shared/model-fetch-error'
import { describeEndedStream } from '../../../src/main/services/api-validator-failure'
import { accountReason, gatewayRefusal, privateDiagnostics } from './gateway-refusal.fixture'

const runInterceptors = vi.fn()
vi.mock('../../../src/main/openai-compat-router/interceptors', () => ({
  runInterceptors: (...a: unknown[]) => runInterceptors(...a),
}))

const handleKiroRequest = vi.fn()
vi.mock('../../../src/main/openai-compat-router/adapters/kiro.adapter', () => ({
  handleKiroRequest: (...a: unknown[]) => handleKiroRequest(...a),
}))

const convertAnthropicToOpenAIChat = vi.fn()
const convertAnthropicToOpenAIResponses = vi.fn()
const convertOpenAIChatToAnthropic = vi.fn()
const convertOpenAIResponsesToAnthropic = vi.fn()
const normalizeAnthropicReasoning = vi.fn((...[request]: unknown[]) => ({ request, modified: false }))
vi.mock('../../../src/main/openai-compat-router/converters', () => ({
  convertAnthropicToOpenAIChat: (...a: unknown[]) => convertAnthropicToOpenAIChat(...a),
  convertAnthropicToOpenAIResponses: (...a: unknown[]) => convertAnthropicToOpenAIResponses(...a),
  convertOpenAIChatToAnthropic: (...a: unknown[]) => convertOpenAIChatToAnthropic(...a),
  convertOpenAIResponsesToAnthropic: (...a: unknown[]) => convertOpenAIResponsesToAnthropic(...a),
}))

const streamOpenAIChatToAnthropic = vi.fn()
const streamOpenAIResponsesToAnthropic = vi.fn()
const streamAnthropicPassthrough = vi.fn()
const pipeAnthropicPassthrough = vi.fn()
vi.mock('../../../src/main/openai-compat-router/stream', async (importOriginal) => ({
  collectAnthropicMessage: (await importOriginal<typeof import('../../../src/main/openai-compat-router/stream')>()).collectAnthropicMessage,
  streamOpenAIChatToAnthropic: (...a: unknown[]) => streamOpenAIChatToAnthropic(...a),
  streamOpenAIResponsesToAnthropic: (...a: unknown[]) => streamOpenAIResponsesToAnthropic(...a),
  streamAnthropicPassthrough: (...a: unknown[]) => streamAnthropicPassthrough(...a),
  pipeAnthropicPassthrough: (...a: unknown[]) => pipeAnthropicPassthrough(...a),
}))

const proxyFetch = vi.fn()
vi.mock('../../../src/main/services/proxy-fetch', () => ({
  proxyFetch: (...a: unknown[]) => proxyFetch(...a),
}))

const applyProviderAdapter = vi.fn((..._args: unknown[]) => null)
vi.mock('../../../src/main/openai-compat-router/server/provider-adapters', () => ({
  applyProviderAdapter: (...a: unknown[]) => applyProviderAdapter(...a),
}))

// Run the queued fn inline so conversion-path assertions stay synchronous.
// api-type: real-ish behavior driven per test via mockReturnValue.
const getApiTypeFromUrl = vi.fn((..._args: unknown[]) => 'chat_completions')
const isValidEndpointUrl = vi.fn((..._args: unknown[]) => true)
const getEndpointUrlError = vi.fn((..._args: unknown[]) => 'bad url')
const shouldForceStream = vi.fn((..._args: unknown[]) => false)
vi.mock('../../../src/main/openai-compat-router/server/api-type', () => ({
  getApiTypeFromUrl: (...a: unknown[]) => getApiTypeFromUrl(...a),
  isValidEndpointUrl: (...a: unknown[]) => isValidEndpointUrl(...a),
  getEndpointUrlError: (...a: unknown[]) => getEndpointUrlError(...a),
  shouldForceStream: (...a: unknown[]) => shouldForceStream(...a),
}))

const isNativeAnthropicHost = vi.fn((..._args: unknown[]) => false)
const normalizeSystemPrompt = vi.fn((request: unknown, ..._args: unknown[]) => ({ request, modified: false }))
vi.mock('../../../src/main/openai-compat-router/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/openai-compat-router/utils')>()
  return {
    ...actual,
    isNativeAnthropicHost: (...a: unknown[]) => isNativeAnthropicHost(...a),
    normalizeSystemPrompt: (request: unknown, ...args: unknown[]) => normalizeSystemPrompt(request, ...args),
    normalizeAnthropicReasoning: (...a: unknown[]) => normalizeAnthropicReasoning(...a),
  }
})

vi.mock('../../../src/main/openai-compat-router/utils/token-counter', () => ({
  countTokens: vi.fn(() => 7),
}))

const fillResponseUsageFallback = vi.fn()
vi.mock('../../../src/main/openai-compat-router/utils/usage-estimator', () => ({
  deferInputTokensEstimate: vi.fn(() => async () => 0),
  fillResponseUsageFallback: (...a: unknown[]) => fillResponseUsageFallback(...a),
}))

import { handleMessagesRequest } from '../../../src/main/openai-compat-router/server/request-handler'

interface CapturedRes {
  statusCode: number
  headers: Record<string, string>
  jsonBody: unknown
  ended: string | undefined
  status: (n: number) => CapturedRes
  setHeader: (k: string, v: string) => void
  getHeader: (k: string) => string | undefined
  hasHeader: (k: string) => boolean
  removeHeader: (k: string) => void
  json: (b: unknown) => void
  end: (b?: string) => void
  on: (event: string, cb: () => void) => void
  emit: (event: string) => void
}

function makeRes(): CapturedRes {
  const listeners: Record<string, Array<() => void>> = {}
  const res: CapturedRes = {
    statusCode: 200,
    headers: {},
    jsonBody: undefined,
    ended: undefined,
    status(n) {
      this.statusCode = n
      return this
    },
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v
    },
    getHeader(k) {
      return this.headers[k.toLowerCase()]
    },
    hasHeader(k) {
      return k.toLowerCase() in this.headers
    },
    removeHeader(k) {
      delete this.headers[k.toLowerCase()]
    },
    json(b) {
      this.jsonBody = b
    },
    end(b) {
      this.ended = b
    },
    on(event, cb) {
      ;(listeners[event] ??= []).push(cb)
    },
    emit(event) {
      for (const cb of listeners[event] ?? []) cb()
    },
  }
  return res
}

/**
 * Minimal stand-in for a fetch Response. `headers` is a Map so both
 * forEach(value,key) and get() match the undici surface the handler uses.
 */
function fakeResponse(opts: {
  ok?: boolean
  status?: number
  headers?: Record<string, string>
  text?: string
  json?: unknown
  body?: unknown
}): globalThis.Response {
  const h = new Map(Object.entries(opts.headers ?? {}))
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    headers: {
      forEach: (cb: (v: string, k: string) => void) => h.forEach((v, k) => cb(v, k)),
      get: (k: string) => h.get(k.toLowerCase()) ?? null,
    },
    text: async () => opts.text ?? '',
    json: async () => opts.json ?? {},
    body: opts.body ?? null,
  } as unknown as globalThis.Response
}

function baseConfig(over: Record<string, unknown> = {}) {
  return {
    url: 'https://upstream.example/v1/chat/completions',
    key: 'sk-test',
    ...over,
  } as never
}

function anthReq(over: Record<string, unknown> = {}) {
  return {
    model: 'claude-3-opus',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    ...over,
  } as never
}

beforeEach(() => {
  vi.clearAllMocks()
  runInterceptors.mockResolvedValue({ intercepted: false, request: anthReq() })
  normalizeSystemPrompt.mockImplementation((request: unknown) => ({ request, modified: false }))
  isValidEndpointUrl.mockReturnValue(true)
  getApiTypeFromUrl.mockReturnValue('chat_completions')
  shouldForceStream.mockReturnValue(false)
  isNativeAnthropicHost.mockReturnValue(false)
  applyProviderAdapter.mockReturnValue(null)
  convertAnthropicToOpenAIChat.mockReturnValue({ request: { model: 'x', messages: [] } })
  convertOpenAIChatToAnthropic.mockReturnValue({ type: 'message', content: [] })
})

describe('handleMessagesRequest dispatch', () => {
  it('strips images from an Anthropic text-only request without reusing its original raw body', async () => {
    const actual = await vi.importActual<typeof import('../../../src/main/openai-compat-router/interceptors')>('../../../src/main/openai-compat-router/interceptors')
    runInterceptors.mockImplementation(actual.runInterceptors)
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, text: '{"ok":true}' }))
    const req = anthReq({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'screenshot', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'original-image' } }] }] }] })
    const rawBody = Buffer.from(JSON.stringify(req))
    await handleMessagesRequest(req, baseConfig({ apiType: 'anthropic_passthrough', visionOverride: false }), makeRes() as unknown as ExpressResponse, { rawBody })
    const sent = String(proxyFetch.mock.calls[0][1].body)
    expect(sent).not.toContain('original-image')
    expect(sent).toContain('current model cannot view images')
    expect(JSON.stringify(req)).toBe(rawBody.toString())
  })

  it.each([undefined, true])('keeps Anthropic raw-body forwarding when vision capability is %s', async visionOverride => {
    const actual = await vi.importActual<typeof import('../../../src/main/openai-compat-router/interceptors')>('../../../src/main/openai-compat-router/interceptors')
    runInterceptors.mockImplementation(actual.runInterceptors)
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, text: '{"ok":true}' }))
    const req = anthReq({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.test/image.png' } }] }] })
    const rawBody = Buffer.from(JSON.stringify(req))
    await handleMessagesRequest(req, baseConfig({ apiType: 'anthropic_passthrough', visionOverride }), makeRes() as unknown as ExpressResponse, { rawBody })
    expect(proxyFetch.mock.calls[0][1].body).toBe(rawBody)
  })

  it('keeps raw-body forwarding for an Anthropic text-only request with no images', async () => {
    const actual = await vi.importActual<typeof import('../../../src/main/openai-compat-router/interceptors')>('../../../src/main/openai-compat-router/interceptors')
    runInterceptors.mockImplementation(actual.runInterceptors)
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, text: '{"ok":true}' }))
    const req = anthReq()
    const rawBody = Buffer.from(JSON.stringify(req))
    await handleMessagesRequest(req, baseConfig({ apiType: 'anthropic_passthrough', visionOverride: false }), makeRes() as unknown as ExpressResponse, { rawBody })
    expect(proxyFetch.mock.calls[0][1].body).toBe(rawBody)
  })

  it.each(['chat_completions', 'responses'])('leaves non-vision image handling to the existing %s converter', async apiType => {
    const actual = await vi.importActual<typeof import('../../../src/main/openai-compat-router/interceptors')>('../../../src/main/openai-compat-router/interceptors')
    runInterceptors.mockImplementation(actual.runInterceptors)
    convertAnthropicToOpenAIResponses.mockReturnValue({ request: { model: 'x', input: [] } })
    convertOpenAIResponsesToAnthropic.mockReturnValue({ type: 'message', content: [] })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true }))
    const req = anthReq({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'original-image' } }] }] })
    await handleMessagesRequest(req, baseConfig({ apiType, visionOverride: false }), makeRes() as unknown as ExpressResponse)
    expect(runInterceptors.mock.calls[0][1]).toMatchObject({ stripImages: false })
    const convert = apiType === 'responses' ? convertAnthropicToOpenAIResponses : convertAnthropicToOpenAIChat
    expect(convert.mock.calls[0][0].messages).toBe((req as { messages: unknown }).messages)
    expect(convert.mock.calls[0][1]).toMatchObject({ visionOverride: false })
  })

  it.each([
    ['https://api.openai.com/v1/responses', true],
    ['https://gateway.example.com/v1/responses', false],
  ])('omits Responses stream_options only for the native OpenAI host (%s)', async (url, omit) => {
    convertAnthropicToOpenAIResponses.mockReturnValue({ request: { model: 'x', input: [] } })
    convertOpenAIResponsesToAnthropic.mockReturnValue({ type: 'message', content: [] })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, json: {} }))
    await handleMessagesRequest(
      anthReq(),
      baseConfig({ apiType: 'responses', url }),
      makeRes() as unknown as ExpressResponse,
    )
    expect(convertAnthropicToOpenAIResponses.mock.calls[0][1]).toMatchObject({ omitStreamOptions: omit })
  })

  it('leaves Kiro requests outside the passthrough image policy', async () => {
    runInterceptors.mockResolvedValue({ intercepted: true, responded: true })
    await handleMessagesRequest(anthReq(), baseConfig({ apiType: 'kiro', visionOverride: false }), makeRes() as unknown as ExpressResponse)
    expect(runInterceptors.mock.calls[0][1]).toMatchObject({ stripImages: false })
  })

  it('routes anthropic_passthrough to the passthrough handler (proxyFetch, no conversion)', async () => {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, text: '{"ok":true}' }))
    const res = makeRes()

    await handleMessagesRequest(
      req,
      baseConfig({ apiType: 'anthropic_passthrough', url: 'https://third-party/v1/messages' }),
      res as unknown as ExpressResponse,
    )

    expect(proxyFetch).toHaveBeenCalledTimes(1)
    expect(handleKiroRequest).not.toHaveBeenCalled()
    expect(convertAnthropicToOpenAIChat).not.toHaveBeenCalled()
  })

  it('passes Kiro separate header and full-response deadlines', async () => {
    const res = makeRes()
    await handleMessagesRequest(anthReq(), baseConfig({ apiType: 'kiro' }), res as unknown as ExpressResponse, {
      timeoutMs: 600_000, headersTimeoutMs: 90_000,
    })
    expect(handleKiroRequest.mock.calls[0][3]).toEqual({ timeoutMs: 600_000, headersTimeoutMs: 90_000 })
  })

  it('routes kiro to the kiro adapter', async () => {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    const res = makeRes()

    await handleMessagesRequest(
      req,
      baseConfig({ apiType: 'kiro' }),
      res as unknown as ExpressResponse,
    )

    expect(handleKiroRequest).toHaveBeenCalledTimes(1)
    expect(proxyFetch).not.toHaveBeenCalled()
    expect(convertAnthropicToOpenAIChat).not.toHaveBeenCalled()
  })

  it('routes everything else through the OpenAI conversion pipeline', async () => {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, json: { id: 'x' } }))
    const res = makeRes()

    await handleMessagesRequest(
      req,
      baseConfig({ apiType: 'chat_completions' }),
      res as unknown as ExpressResponse,
    )

    expect(convertAnthropicToOpenAIChat).toHaveBeenCalledTimes(1)
    expect(convertOpenAIChatToAnthropic).toHaveBeenCalledTimes(1)
    expect(handleKiroRequest).not.toHaveBeenCalled()
  })

  it.each(['authorization', 'Authorization'])('sends a provider %s as the only credential header on the conversion path', async name => {
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, json: { id: 'x' } }))

    await handleMessagesRequest(
      anthReq(),
      baseConfig({ apiType: 'chat_completions', headers: { [name]: 'Bearer provider' } }),
      makeRes() as unknown as ExpressResponse,
    )

    const sent = proxyFetch.mock.calls[0][1].headers as Record<string, string>
    expect(Object.entries(sent).filter(([key]) => key.toLowerCase() === 'authorization')).toEqual([[name, 'Bearer provider']])
  })

  it('adds the account key as Authorization when the provider sends none', async () => {
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, json: { id: 'x' } }))

    await handleMessagesRequest(
      anthReq(),
      baseConfig({ apiType: 'chat_completions', headers: { 'x-other': '1' } }),
      makeRes() as unknown as ExpressResponse,
    )

    expect(proxyFetch.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer sk-test', 'x-other': '1' })
  })

  it('keeps account-scoped capabilities attached to both an initial Responses request and its retry', async () => {
    const capabilities = { reasoningSummary: false, responsesLite: true, reasoningLevels: ['low'] }
    convertAnthropicToOpenAIResponses.mockReturnValue({ request: { model: 'shared', input: [] } })
    proxyFetch.mockResolvedValueOnce(fakeResponse({ ok: false, status: 400, text: 'stream must be set to true' }))
      .mockResolvedValueOnce(fakeResponse({ ok: true, body: {} }))
    await handleMessagesRequest(anthReq(), baseConfig({
      apiType: 'responses', adapterId: 'openai-codex', codexModelCapabilities: capabilities
    }), makeRes() as unknown as ExpressResponse)
    expect(applyProviderAdapter).toHaveBeenCalledTimes(2)
    expect(applyProviderAdapter.mock.calls[0][4]).toMatchObject({ codexModelCapabilities: capabilities })
    expect(applyProviderAdapter.mock.calls[1][4]).toBe(applyProviderAdapter.mock.calls[0][4])
  })

  it('short-circuits when an interceptor already responded', async () => {
    runInterceptors.mockResolvedValue({ intercepted: true, responded: true })
    const res = makeRes()

    await handleMessagesRequest(
      anthReq(),
      baseConfig({ apiType: 'chat_completions' }),
      res as unknown as ExpressResponse,
    )

    expect(proxyFetch).not.toHaveBeenCalled()
    expect(handleKiroRequest).not.toHaveBeenCalled()
    expect(convertAnthropicToOpenAIChat).not.toHaveBeenCalled()
    expect(normalizeSystemPrompt).not.toHaveBeenCalled()
  })

  it('propagates systemNormalized: a normalized request cannot reuse rawBody', async () => {
    const req = anthReq()
    const normalized = anthReq({ system: 'clean' })
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    normalizeSystemPrompt.mockReturnValue({ request: normalized, modified: true })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, text: '{}' }))
    const res = makeRes()

    await handleMessagesRequest(
      req,
      baseConfig({ apiType: 'anthropic_passthrough', url: 'https://third-party/v1/messages' }),
      res as unknown as ExpressResponse,
      { rawBody: Buffer.from('RAW-BYTES') },
    )

    // requestModified=true forces JSON serialization of the normalized object
    // instead of forwarding the raw buffer byte-for-byte.
    const body = proxyFetch.mock.calls[0][1].body
    expect(Buffer.isBuffer(body)).toBe(false)
    expect(body).toBe(JSON.stringify(normalized))
  })

  it('forwards the reasoning-normalized request instead of the raw body', async () => {
    const req = anthReq()
    const reasoned = anthReq({ thinking: { type: 'adaptive' }, output_config: { effort: 'max' } })
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    normalizeAnthropicReasoning.mockReturnValueOnce({ request: reasoned, modified: true })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, text: '{}' }))
    const config = baseConfig({
      apiType: 'anthropic_passthrough',
      url: 'https://third-party/v1/messages',
      pickedReasoningEffort: 'max',
    })

    await handleMessagesRequest(req, config, makeRes() as unknown as ExpressResponse, { rawBody: Buffer.from('RAW-BYTES') })

    expect(normalizeAnthropicReasoning).toHaveBeenCalledWith(req, config)
    expect(proxyFetch.mock.calls[0][1].body).toBe(JSON.stringify(reasoned))
  })
})

describe('client disconnect propagation', () => {
  it('aborts the upstream fetch signal when the client closes mid-stream', async () => {
    const req = anthReq({ stream: true })
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, body: {} }))

    // Keep the SSE conversion in flight until the test releases it.
    let releaseStream!: () => void
    streamOpenAIChatToAnthropic.mockImplementation(
      () => new Promise<void>((resolve) => { releaseStream = resolve })
    )

    const res = makeRes()
    const done = handleMessagesRequest(
      req,
      baseConfig({ apiType: 'chat_completions' }),
      res as unknown as ExpressResponse,
    )
    // Let fetch resolve and streaming begin.
    await vi.waitFor(() => expect(streamOpenAIChatToAnthropic).toHaveBeenCalledTimes(1))

    const fetchSignal = proxyFetch.mock.calls[0][1].signal as AbortSignal
    expect(fetchSignal.aborted).toBe(false)

    res.emit('close')
    expect(fetchSignal.aborted).toBe(true)

    releaseStream()
    await done
    // clearAllMocks does not drop implementations — remove the pending-promise
    // impl so later tests get the default resolved stream.
    streamOpenAIChatToAnthropic.mockReset()
  })

  it('does not write an error response when the abort came from the client', async () => {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockImplementation(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          )
        })
    )

    const res = makeRes()
    const done = handleMessagesRequest(
      req,
      baseConfig({ apiType: 'chat_completions' }),
      res as unknown as ExpressResponse,
    )
    await vi.waitFor(() => expect(proxyFetch).toHaveBeenCalledTimes(1))

    res.emit('close')
    await done

    // Client is gone: no timeout_error / api_error must be written.
    expect(res.jsonBody).toBeUndefined()
    expect(res.statusCode).toBe(200)
  })
})

describe('anthropic passthrough header merge', () => {
  async function runPassthrough(opts: {
    sdkHeaders?: Record<string, string>
    customHeaders?: Record<string, string>
  }) {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, text: '{}' }))
    const res = makeRes()
    await handleMessagesRequest(
      req,
      baseConfig({
        apiType: 'anthropic_passthrough',
        url: 'https://third-party/v1/messages',
        headers: opts.customHeaders,
      }),
      res as unknown as ExpressResponse,
      { sdkHeaders: opts.sdkHeaders },
    )
    return proxyFetch.mock.calls[0][1].headers as Record<string, string>
  }

  it('unions and dedupes anthropic-beta from SDK and provider', async () => {
    const headers = await runPassthrough({
      sdkHeaders: { 'anthropic-beta': 'context-management, shared' },
      customHeaders: { 'anthropic-beta': 'oauth, shared' },
    })
    expect(headers['anthropic-beta']).toBe('context-management, shared, oauth')
  })

  it('collapses content-type casing and gives provider headers precedence', async () => {
    const headers = await runPassthrough({
      sdkHeaders: { 'content-type': 'application/json' },
      customHeaders: { 'Content-Type': 'application/json; charset=utf-8' },
    })
    const ctKeys = Object.keys(headers).filter((k) => k.toLowerCase() === 'content-type')
    expect(ctKeys).toHaveLength(1)
    expect(headers[ctKeys[0]]).toBe('application/json; charset=utf-8')
  })

  it('overrides an older Claude Code user-agent with the compatibility identity', async () => {
    const headers = await runPassthrough({
      sdkHeaders: { 'User-Agent': 'claude-cli/2.1.89 (external, cli)' },
    })
    const userAgentKeys = Object.keys(headers).filter((k) => k.toLowerCase() === 'user-agent')
    expect(userAgentKeys).toHaveLength(1)
    expect(headers[userAgentKeys[0]]).toBe(CLAUDE_CODE_USER_AGENT)
  })

  it('gives a provider-owned user-agent precedence over the SDK identity', async () => {
    const headers = await runPassthrough({
      sdkHeaders: { 'user-agent': 'claude-cli/2.1.89 (external, cli)' },
      customHeaders: { 'User-Agent': 'GitHubCopilotChat/0.39.1' },
    })
    const userAgentKeys = Object.keys(headers).filter((k) => k.toLowerCase() === 'user-agent')
    expect(userAgentKeys).toHaveLength(1)
    expect(headers[userAgentKeys[0]]).toBe('GitHubCopilotChat/0.39.1')
  })

  it('injects the Claude Code compatibility identity when user-agent is absent', async () => {
    const headers = await runPassthrough({})
    expect(headers['user-agent']).toBe(CLAUDE_CODE_USER_AGENT)
  })

  it('skips x-api-key when the provider supplies an Authorization header', async () => {
    const headers = await runPassthrough({
      customHeaders: { Authorization: 'Bearer provider-token' },
    })
    expect(headers['x-api-key']).toBeUndefined()
    expect(headers['Authorization']).toBe('Bearer provider-token')
  })

  it('injects x-api-key when no Authorization header is present', async () => {
    const headers = await runPassthrough({ sdkHeaders: {} })
    expect(headers['x-api-key']).toBe('sk-test')
  })
})

describe('anthropic passthrough non-streaming usage repair', () => {
  async function runNonStream(upstreamBody: string) {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, text: upstreamBody }))
    const res = makeRes()
    await handleMessagesRequest(
      req,
      baseConfig({ apiType: 'anthropic_passthrough', url: 'https://third-party/v1/messages' }),
      res as unknown as ExpressResponse,
    )
    return res
  }

  function messageBody(usage?: unknown) {
    return JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      model: 'glm-5',
      stop_reason: 'end_turn',
      stop_sequence: null,
      ...(usage === undefined ? {} : { usage }),
    })
  }

  it('forwards a well-formed body byte-for-byte', async () => {
    const body = messageBody({ input_tokens: 12, output_tokens: 3 })
    const res = await runNonStream(body)
    expect(res.ended).toBe(body)
    expect(fillResponseUsageFallback).not.toHaveBeenCalled()
  })

  it('fills usage when the upstream omitted the object', async () => {
    fillResponseUsageFallback.mockImplementation((response: { usage?: unknown }) => {
      response.usage = { input_tokens: 42, output_tokens: 7 }
    })
    const res = await runNonStream(messageBody())

    expect(fillResponseUsageFallback).toHaveBeenCalledTimes(1)
    expect(JSON.parse(res.ended as string).usage).toEqual({ input_tokens: 42, output_tokens: 7 })
  })

  it('fills usage when the upstream reported zeros', async () => {
    await runNonStream(messageBody({ input_tokens: 0, output_tokens: 0 }))
    expect(fillResponseUsageFallback).toHaveBeenCalledTimes(1)
  })

  it('leaves a non-message body untouched', async () => {
    const body = JSON.stringify({ type: 'error', error: { message: 'nope' } })
    const res = await runNonStream(body)
    expect(res.ended).toBe(body)
    expect(fillResponseUsageFallback).not.toHaveBeenCalled()
  })

  it('leaves an unparseable body untouched', async () => {
    const res = await runNonStream('not json at all')
    expect(res.ended).toBe('not json at all')
    expect(fillResponseUsageFallback).not.toHaveBeenCalled()
  })
})

describe('upstream error mapping', () => {
  it('maps OpenAI-format upstream error to its type and status (rate_limit -> 429)', async () => {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(
      fakeResponse({
        ok: false,
        status: 500,
        text: JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down' } }),
      }),
    )
    const res = makeRes()

    await handleMessagesRequest(
      req,
      baseConfig({ apiType: 'chat_completions' }),
      res as unknown as ExpressResponse,
    )

    // getUpstreamError trusts the upstream error.type over the HTTP status;
    // sendError then maps that type through ERROR_STATUS_MAP.
    expect(res.statusCode).toBe(429)
    expect(res.jsonBody).toEqual({
      type: 'error',
      error: { type: 'rate_limit_error', message: 'slow down' },
    })
  })

  it('falls back to status-derived type for non-JSON upstream errors', async () => {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(
      fakeResponse({ ok: false, status: 404, text: 'plain text not found' }),
    )
    const res = makeRes()

    await handleMessagesRequest(
      req,
      baseConfig({ apiType: 'chat_completions' }),
      res as unknown as ExpressResponse,
    )

    expect(res.statusCode).toBe(404)
    expect((res.jsonBody as { error: { type: string; message: string } }).error).toEqual({
      type: 'not_found_error',
      message: 'plain text not found',
    })
  })

  it('maps an unknown status to api_error (500)', async () => {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: false, status: 418, text: 'teapot' }))
    const res = makeRes()

    await handleMessagesRequest(
      req,
      baseConfig({ apiType: 'chat_completions' }),
      res as unknown as ExpressResponse,
    )

    expect(res.statusCode).toBe(500)
    expect((res.jsonBody as { error: { type: string } }).error.type).toBe('api_error')
  })

  it('uses Anthropic-format error type when present (message-only body)', async () => {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(
      fakeResponse({
        ok: false,
        status: 400,
        text: JSON.stringify({ error: { message: 'bad input' } }),
      }),
    )
    const res = makeRes()

    await handleMessagesRequest(
      req,
      baseConfig({ apiType: 'chat_completions' }),
      res as unknown as ExpressResponse,
    )

    // No error.type in body -> derived from status 400.
    expect(res.statusCode).toBe(400)
    expect((res.jsonBody as { error: { type: string; message: string } }).error).toEqual({
      type: 'invalid_request_error',
      message: 'bad input',
    })
  })
})

describe('upstream error pages', () => {
  const TOMCAT_404 = '<!doctype html><html lang="en"><head><title>HTTP Status 404 – Not Found</title>'
    + '<style type="text/css">h1 {color:white}</style></head><body><h1>HTTP Status 404 – Not Found</h1>'
    + `<p><b>Description</b> ${'The origin server did not find a current representation for the target resource. '.repeat(4)}</p>`
    + '<h3>Apache Tomcat/9.0.65</h3></body></html>'
  const GATEWAY_REFUSAL = 'ip blacklist denied: source IP 192.0.2.44 is blocked on this gateway. The test gateway does not serve office or development networks; use a key issued for the office gateway at http://198.51.100.7:8080/ instead, or contact the gateway administrator.'

  async function relay(status: number, text: string, contentType: string, apiType: 'chat_completions' | 'anthropic_passthrough') {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: false, status, headers: { 'content-type': contentType }, text }))
    const res = makeRes()
    await handleMessagesRequest(
      req,
      baseConfig(apiType === 'anthropic_passthrough' ? { apiType, url: 'https://third-party/v1/messages' } : { apiType }),
      res as unknown as ExpressResponse,
    )
    return res
  }

  it.each(['chat_completions', 'anthropic_passthrough'] as const)('answers a %s error page with its summary, not its markup', async (apiType) => {
    const res = await relay(404, TOMCAT_404, 'text/html;charset=utf-8', apiType)

    expect(res.statusCode).toBe(404)
    expect(res.headers['content-type']).toBe('application/json')
    expect(res.jsonBody).toEqual({
      type: 'error',
      error: { type: 'not_found_error', message: 'HTTP Status 404 – Not Found' },
    })
  })

  it.each(['chat_completions', 'anthropic_passthrough'] as const)('redacts the account key before a %s error page is summarised', async (apiType) => {
    const key = 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    for (const padding of [150, 185, 195, 199, 205]) {
      const req = anthReq()
      runInterceptors.mockResolvedValue({ intercepted: false, request: req })
      proxyFetch.mockResolvedValue(fakeResponse({
        ok: false,
        status: 401,
        headers: { 'content-type': 'text/html' },
        text: `<html><body><p>${'x'.repeat(padding)} your key ${key} is invalid</p></body></html>`,
      }))
      const res = makeRes()
      await handleMessagesRequest(
        req,
        baseConfig(apiType === 'anthropic_passthrough' ? { apiType, key, url: 'https://third-party/v1/messages' } : { apiType, key }),
        res as unknown as ExpressResponse,
      )
      expect((res.jsonBody as { error: { message: string } }).error.message).not.toMatch(/sk-A|ABCD/)
    }
  })

  it('keeps the upstream status of a passthrough error page the error types do not name', async () => {
    const res = await relay(502, '<html><body><h1>502 Bad Gateway</h1></body></html>', 'text/html', 'anthropic_passthrough')

    expect(res.statusCode).toBe(502)
    expect((res.jsonBody as { error: { message: string } }).error.message).toBe('502 Bad Gateway')
  })

  it('falls back to the status line for a page with no text', async () => {
    const res = await relay(503, '<html><head></head><body></body></html>', 'text/html', 'chat_completions')

    expect((res.jsonBody as { error: { message: string } }).error.message).toBe('HTTP 503')
  })

  it('still relays a plain-text refusal whole', async () => {
    const res = await relay(403, GATEWAY_REFUSAL, 'text/plain;charset=UTF-8', 'chat_completions')

    expect(res.statusCode).toBe(403)
    expect((res.jsonBody as { error: { type: string; message: string } }).error).toEqual({
      type: 'permission_error',
      message: GATEWAY_REFUSAL,
    })
  })

  it('still forwards a passthrough error body that is not a page untouched', async () => {
    const res = await relay(403, GATEWAY_REFUSAL, 'text/plain;charset=UTF-8', 'anthropic_passthrough')

    expect(res.statusCode).toBe(403)
    expect(res.ended).toBe(GATEWAY_REFUSAL)
  })
})

describe('the account key stays out of logs and error replies', () => {
  const KEY = 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const leak = /sk-A|ABCD/

  function capture() {
    const logged: unknown[][] = []
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args) })
    }
    return () => JSON.stringify(logged)
  }

  it.each(['chat_completions', 'anthropic_passthrough'] as const)('keeps the same refusal safe in the catalog, validation, chat and ordinary %s logs', async (apiType) => {
    const logs = capture()
    const other = Array.from({ length: 40 }, (_, id) => ({ id, code: 'unchanged' }))
    const body = JSON.stringify({ type: 'error', error: { type: 'permission_error', message: gatewayRefusal, details: [{ detail: gatewayRefusal }, ...other] } })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: false, status: 403, text: body }))
    const res = makeRes()
    await handleMessagesRequest(anthReq(), baseConfig({ apiType, key: KEY }), res as unknown as ExpressResponse)
    const wire = res.ended ?? JSON.stringify(res.jsonBody)
    const payload = JSON.parse(wire)
    const preview = describeAgentError(`API Error: 403 ${wire}`, key => key).text
    const card = modelFetchFailureFromResponse(403, body, KEY).detail
    const validation = describeEndedStream({ status: 403, reason: gatewayRefusal }, KEY)?.detail
    for (const output of [wire, preview, card, validation, logs()]) {
      expect.soft(output).toContain(accountReason)
      expect.soft(output).not.toMatch(privateDiagnostics)
    }
    if (apiType === 'anthropic_passthrough') {
      expect(payload.error.details[0].detail).toBe(payload.error.message)
      expect(payload.error.details.slice(1)).toEqual(other)
    }
  })

  it.each([180, 195, 199, 480, 495, 499])('redacts the key before the logged part of a reply is cut (key at %i)', async (padding) => {
    const logs = capture()
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: false, status: 401, headers: { 'content-type': 'text/plain' }, text: `${'x'.repeat(padding)}${KEY} was refused` }))
    const res = makeRes()

    await handleMessagesRequest(req, baseConfig({ apiType: 'chat_completions', key: KEY }), res as unknown as ExpressResponse)

    expect(logs()).not.toMatch(leak)
    expect(logs()).toContain('upstream_error_detail')
    expect(JSON.stringify(res.jsonBody)).not.toMatch(leak)
  })

  it('redacts the key from the log of a request the upstream asked to be sent again as a stream', async () => {
    const logs = capture()
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 400, text: 'stream must be set to true' }))
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 401, text: `${'x'.repeat(195)}${KEY} was refused` }))
    const res = makeRes()

    await handleMessagesRequest(req, baseConfig({ apiType: 'chat_completions', key: KEY }), res as unknown as ExpressResponse)

    expect(logs()).toContain('retry=true')
    expect(logs()).not.toMatch(leak)
    expect(JSON.stringify(res.jsonBody)).not.toMatch(leak)
  })

  it('redacts the key from the log and the forwarded body of a passthrough error', async () => {
    const logs = capture()
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: false, status: 401, headers: { 'content-type': 'text/plain' }, text: `${'x'.repeat(195)}${KEY} was refused` }))
    const res = makeRes()

    await handleMessagesRequest(req, baseConfig({ apiType: 'anthropic_passthrough', key: KEY, url: 'https://third-party/v1/messages' }), res as unknown as ExpressResponse)

    expect(logs()).not.toMatch(leak)
    expect(res.ended).not.toMatch(leak)
    expect(res.ended).toContain('[REDACTED]')
  })
})

describe('request logs name the host, never the address or the challenge', () => {
  function capture() {
    const logged: unknown[][] = []
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args) })
    }
    return () => JSON.stringify(logged)
  }
  const url = 'https://user:pw@upstream.example:8443/private/path/v1/chat/completions'
  const challenge = 'Bearer realm="gateway", error="invalid_token", error_description="token sk-leaked-credential expired"'

  it.each(['chat_completions', 'anthropic_passthrough'] as const)('on a refused %s request', async (apiType) => {
    const logs = capture()
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: false, status: 401, headers: { 'www-authenticate': challenge }, text: 'refused' }))

    await handleMessagesRequest(
      req,
      baseConfig(apiType === 'anthropic_passthrough' ? { apiType, url: 'https://user:pw@upstream.example:8443/private/path/v1/messages' } : { apiType, url }),
      makeRes() as unknown as ExpressResponse,
    )

    expect(logs()).toContain('host=upstream.example:8443')
    expect(logs()).toContain('auth_challenge=Bearer error=invalid_token')
    expect(logs()).not.toMatch(/user:pw|private\/path|sk-leaked-credential|error_description|realm/)
  })

  it('on a request that goes through', async () => {
    const logs = capture()
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(fakeResponse({ ok: true, json: { id: 'x' } }))
    convertOpenAIChatToAnthropic.mockReturnValue({ id: 'x', type: 'message', role: 'assistant', content: [], model: 'm', stop_reason: 'end_turn', usage: { input_tokens: 0, output_tokens: 0 } })

    await handleMessagesRequest(req, baseConfig({ apiType: 'chat_completions', url }), makeRes() as unknown as ExpressResponse)

    expect(logs()).toContain('upstream_ok')
    expect(logs()).toContain('host=upstream.example:8443')
    expect(logs()).not.toMatch(/user:pw|private\/path/)
  })
})

describe('retry headers on error replies', () => {
  async function relay(upstream: { status: number; body: unknown; headers?: Record<string, string> }, apiType = 'chat_completions') {
    const req = anthReq()
    runInterceptors.mockResolvedValue({ intercepted: false, request: req })
    proxyFetch.mockResolvedValue(
      fakeResponse({
        ok: false,
        status: upstream.status,
        headers: upstream.headers,
        text: typeof upstream.body === 'string' ? upstream.body : JSON.stringify(upstream.body),
      }),
    )
    const res = makeRes()
    await handleMessagesRequest(
      req,
      baseConfig(apiType === 'anthropic_passthrough' ? { apiType, url: 'https://third-party/v1/messages' } : { apiType }),
      res as unknown as ExpressResponse,
    )
    return res
  }

  it('keeps the upstream status for a vendor-specific error type instead of collapsing it to 500', async () => {
    const res = await relay({
      status: 429,
      body: { type: 'error', error: { type: 'GoUsageLimitError', message: 'Go usage limit exceeded' } },
    })

    expect(res.statusCode).toBe(429)
    expect((res.jsonBody as { error: { type: string } }).error.type).toBe('GoUsageLimitError')
  })

  it('tells the client not to retry a spent quota, with no invented wait', async () => {
    const res = await relay({
      status: 429,
      body: { type: 'error', error: { type: 'GoUsageLimitError', message: 'Go usage limit exceeded' } },
    })

    expect(res.headers['x-should-retry']).toBe('false')
    expect(res.headers['retry-after']).toBeUndefined()
  })

  describe.each(['chat_completions', 'anthropic_passthrough'])('%s retry decisions before display sanitization', apiType => {
    it.each([
      { label: 'separate error code', body: { code: 'insufficient_quota', message: 'Request refused' }, stopped: true },
      { label: 'gateway type outside the message', body: { type: 'billing_error', message: 'Request refused' }, stopped: true },
      { label: 'reason after the preview limit', body: { error: { type: 'rate_limit_error', message: `${'Please try again. '.repeat(40)}Insufficient balance` } }, stopped: true },
      { label: 'transient rate limit with diagnostic counters', body: { error: { type: 'rate_limit_error', message: 'Too many requests' }, diagnostics: { quotaRemaining: 40 } }, stopped: false },
    ])('uses the full failure: $label', async ({ body, stopped }) => {
      const res = await relay({ status: 429, body, headers: { 'retry-after': '30' } }, apiType)
      expect(res.statusCode).toBe(429)
      expect(res.headers['x-should-retry']).toBe(stopped ? 'false' : undefined)
      expect(res.headers['retry-after']).toBeUndefined()
      const reply = res.ended ? JSON.parse(res.ended) : res.jsonBody
      expect((reply.error?.message ?? reply.message).length).toBeLessThanOrEqual(400)
    })
  })

  it('leaves an ordinary rate limit retryable on the client\'s own backoff', async () => {
    const res = await relay({ status: 429, body: { error: { type: 'rate_limit_error', message: 'Too many requests' } } })

    expect(res.statusCode).toBe(429)
    expect(res.headers['x-should-retry']).toBeUndefined()
    expect(res.headers['retry-after']).toBeUndefined()
  })

  it.each([
    { status: 429, error: { type: 'rate_limit_error', message: 'Credits limit exceeded' } },
    { status: 400, error: { type: 'budget_exceeded', message: 'Budget has been exceeded! Current cost: 12.5, Max budget: 10.0' } },
    { status: 400, error: { type: 'auth_error', message: 'Authentication Error - ExceededBudget: User=u1 over budget. Spend=10.2, Budget=10.0' } },
  ])('tells the client not to retry a gateway budget that is used up: $error.message', async ({ status, error }) => {
    const res = await relay({ status, body: { error } })

    expect(res.statusCode).toBe(status)
    expect(res.headers['x-should-retry']).toBe('false')
  })

  it.each([
    { status: 429, error: { type: 'rate_limit_error', message: 'Rate limit exceeded: 60 requests per minute' } },
    { status: 400, error: { type: 'invalid_request_error', message: '`max_tokens` must be greater than `thinking.budget_tokens`' } },
  ])('does not take a passing limit or a token budget for a used-up budget: $error.message', async ({ status, error }) => {
    const res = await relay({ status, body: { error } })

    expect(res.headers['x-should-retry']).toBeUndefined()
  })

  it.each(['chat_completions', 'anthropic_passthrough'])(
    '%s: passes on none of the upstream\'s retry hints, even a wait of hours',
    async (apiType) => {
      const res = await relay({
        status: 429,
        body: { type: 'error', error: { type: 'rate_limit_error', message: "This request would exceed your account's rate limit. Please try again later." } },
        headers: { 'retry-after': '15007', 'retry-after-ms': '15007000', 'x-should-retry': 'true' },
      }, apiType)

      expect(res.statusCode).toBe(429)
      expect(res.headers['retry-after']).toBeUndefined()
      expect(res.headers['retry-after-ms']).toBeUndefined()
      expect(res.headers['x-should-retry']).toBeUndefined()
    },
  )

  it.each(['chat_completions', 'anthropic_passthrough'])(
    '%s: ignores an upstream refusal to retry an ordinary rate limit',
    async (apiType) => {
      const res = await relay({
        status: 429,
        body: { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } },
        headers: { 'retry-after': '2', 'x-should-retry': 'false' },
      }, apiType)

      expect(res.headers['x-should-retry']).toBeUndefined()
      expect(res.headers['retry-after']).toBeUndefined()
    },
  )

  it.each(['chat_completions', 'anthropic_passthrough'])(
    '%s: refuses to retry quota wording even when the upstream asks for a short wait',
    async (apiType) => {
      const res = await relay({
        status: 429,
        body: { type: 'error', error: { type: 'rate_limit_error', message: 'Quota exceeded: requests per minute. Please retry in 2 seconds.' } },
        headers: { 'retry-after': '2', 'x-should-retry': 'true' },
      }, apiType)

      expect(res.statusCode).toBe(429)
      expect(res.headers['x-should-retry']).toBe('false')
      expect(res.headers['retry-after']).toBeUndefined()
    },
  )

  it.each(['chat_completions', 'anthropic_passthrough'])(
    '%s: adds no wait of its own to a server-side failure',
    async (apiType) => {
      const res = await relay({ status: 503, body: 'Service Unavailable' }, apiType)

      expect(res.headers['retry-after']).toBeUndefined()
      expect(res.headers['x-should-retry']).toBeUndefined()
    },
  )

  it('passthrough: masks secondary credentials in nested diagnostics without changing unrelated fields', async () => {
    const privateNames = ['api_key', 'apiKey', 'authorization', 'token', 'secret', 'password', 'cookie', 'copilot-session-token', 'accessToken', 'auth_token', 'client-secret', 'x-amz-signature', 'pwd']
    const credentials = Object.fromEntries(privateNames.map(name => [name, `secondary-${name}`]))
    const publicFields = { tokenCount: 17, keyId: 'reference', reason: 'Retry tomorrow' }
    const body = { error: { message: 'Account disabled' }, diagnostics: [{ ...credentials, ...publicFields }] }
    const res = await relay({ status: 403, body }, 'anthropic_passthrough')
    expect(JSON.parse(res.ended!)).toEqual({ error: body.error, diagnostics: [{ ...Object.fromEntries(privateNames.map(name => [name, '[REDACTED]'])), ...publicFields }] })
    expect(res.ended).not.toContain('secondary-')
  })

  it('passthrough: forwards the rest of the error as the upstream sent it', async () => {
    const body = { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }
    const res = await relay(
      { status: 429, body, headers: { 'retry-after': '30', 'request-id': 'req_upstream' } },
      'anthropic_passthrough',
    )

    expect(res.statusCode).toBe(429)
    expect(res.headers['request-id']).toBe('req_upstream')
    expect(res.ended).toBe(JSON.stringify(body))
  })
})

describe('accounts that must not connect directly', () => {
  const REFUSAL = 'A proxy is required for this account, but none is configured. [proxy-required:none]'

  it.each(['chat_completions', 'responses', 'anthropic_passthrough'])(
    '%s: marks the upstream request as guarded only for a guarded account',
    async (apiType) => {
      proxyFetch.mockResolvedValue(fakeResponse({ json: {}, text: '{}' }))
      for (const proxyGuard of [true, undefined]) {
        proxyFetch.mockClear()
        await handleMessagesRequest(anthReq(), baseConfig({ apiType, proxyGuard }), makeRes() as unknown as ExpressResponse, {})
        expect(proxyFetch).toHaveBeenCalled()
        expect(proxyFetch.mock.calls[0][2]).toEqual({ guarded: proxyGuard === true })
      }
    },
  )

  it.each(['chat_completions', 'anthropic_passthrough'])(
    '%s: answers a refusal with a service-unavailable error the client will not retry',
    async (apiType) => {
      proxyFetch.mockRejectedValue(new Error(REFUSAL))
      const res = makeRes()
      await handleMessagesRequest(anthReq(), baseConfig({ apiType, proxyGuard: true }), res as unknown as ExpressResponse, {})

      expect(res.statusCode).toBe(503)
      expect(res.headers['x-should-retry']).toBe('false')
      expect((res.jsonBody as { error: { message: string } }).error.message).toBe(REFUSAL)
    },
  )
})
