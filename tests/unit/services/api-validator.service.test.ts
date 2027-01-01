import { describe, expect, it, vi } from 'vitest'


// Newly reachable via ai-sources/manager.ts or mcp-manager.ts pulling in
// analytics.service.ts (which statically imports providers/baidu.ts's
// `BrowserWindow` from 'electron') — mock it out like every other test that
// touches this transitive chain, so this file's own module graph controls
// what it needs rather than the real telemetry provider stack.
vi.mock('../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn(), trackErrorSurface: vi.fn() }
}))

const { proxyFetchMock, createSessionMock, ensureRouterMock } = vi.hoisted(() => ({
  proxyFetchMock: vi.fn(),
  createSessionMock: vi.fn(),
  ensureRouterMock: vi.fn(),
}))

vi.mock('../../../src/main/services/proxy-fetch', () => ({
  proxyFetch: proxyFetchMock
}))

vi.mock('../../../src/main/services/agent/resolved-sdk', () => ({
  createSession: createSessionMock,
}))
vi.mock('../../../src/main/openai-compat-router', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/openai-compat-router')>()
  return { ...actual, ensureOpenAICompatRouter: ensureRouterMock }
})

import { validateApiConnection, normalizeApiUrl } from '../../../src/main/services/api-validator.service'
import { getSdkApiCredentials } from '../../../src/main/services/agent/sdk-config'
import { decodeBackendConfig } from '../../../src/main/openai-compat-router'

const reply = { type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } }

describe('validateApiConnection captured credentials', () => {
  it('probes Responses for GPT-5 without changing the account endpoint for other models', async () => {
    ensureRouterMock.mockResolvedValue({ baseUrl: 'http://127.0.0.1:51234' })
    createSessionMock.mockResolvedValue({ send: vi.fn(), close: vi.fn(), stream: async function* () { yield reply; yield { type: 'result', subtype: 'success', is_error: false, result: 'OK' } } })
    const result = await validateApiConnection({ provider: 'openai', apiKey: 'test-key', apiUrl: 'https://api.openai.com/v1', model: 'gpt-5' })
    expect(result).toMatchObject({ valid: true, normalizedUrl: 'https://api.openai.com/v1/chat/completions' })
    const options = createSessionMock.mock.calls.at(-1)![0]
    for (const snapshot of [options, { env: options.env }]) {
      expect(getSdkApiCredentials(snapshot)).toMatchObject({ baseUrl: 'https://api.openai.com/v1/responses', autoResponses: true })
    }
    await validateApiConnection({ provider: 'openai', apiKey: 'test-key', apiUrl: 'https://api.openai.com/v1/responses', model: 'gpt-5' })
    expect(getSdkApiCredentials({ env: createSessionMock.mock.calls.at(-1)![0].env }).autoResponses).toBeUndefined()
  })

  it('validates an explicit OpenAI model unchanged even if Anthropic retired that identifier', async () => {
    ensureRouterMock.mockResolvedValue({ baseUrl: 'http://127.0.0.1:51234' })
    createSessionMock.mockResolvedValue({ send: vi.fn(), close: vi.fn(), stream: async function* () { yield reply; yield { type: 'result', subtype: 'success', is_error: false, result: 'OK' } } })
    const result = await validateApiConnection({ provider: 'openai', apiKey: 'selected-key', apiUrl: 'https://selected.example/v1', model: 'claude-mythos-preview' })
    expect(result).toMatchObject({ valid: true, model: 'claude-mythos-preview' })
    expect(createSessionMock.mock.calls.at(-1)![0]).toMatchObject({ engineId: 'halo', model: 'claude-mythos-preview', apiCredentials: { model: 'claude-mythos-preview' } })
  })
  it.each(['anthropic', 'openai'] as const)('passes the explicit %s validation credentials to the engine', async provider => {
    ensureRouterMock.mockResolvedValue({ baseUrl: 'http://127.0.0.1:51234' })
    const close = vi.fn()
    createSessionMock.mockResolvedValue({
      send: vi.fn(), close,
      stream: async function* () { yield reply; yield { type: 'result', subtype: 'success', is_error: false, result: 'OK' } },
    })
    const endpoint = 'https://validation.example/v1'
    const params = { provider, apiKey: 'test-validation-only', apiUrl: `\u200B ${endpoint}\u00A0\uFEFF`, model: 'validation-model' }
    const expectedUrl = normalizeApiUrl(endpoint, provider)
    expect(await validateApiConnection(params)).toMatchObject({ valid: true, model: params.model, normalizedUrl: expectedUrl })
    const options = createSessionMock.mock.calls.at(-1)![0]
    expect(options.engineId).toBe('halo')
    expect(options.model).toBe(params.model)
    expect(getSdkApiCredentials(options)).toEqual({
      provider, apiKey: params.apiKey, baseUrl: expectedUrl, model: params.model,
    })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['https://validation.example/v1/chat/completions', 'https://validation.example/v1/responses'],
    ['https://validation.example/gateway?path=/v1/responses', 'https://validation.example/gateway?path=/v1/responses'],
    ['https://validation.example/v1/responses?api-version=2', 'https://validation.example/v1/responses?api-version=2'],
  ])('validates a saved Responses account at %s', async (apiUrl, expected) => {
    ensureRouterMock.mockResolvedValue({ baseUrl: 'http://127.0.0.1:51234' })
    createSessionMock.mockResolvedValue({
      send: vi.fn(), close: vi.fn(),
      stream: async function* () { yield reply; yield { type: 'result', subtype: 'success', is_error: false, result: 'OK' } },
    })

    const result = await validateApiConnection({
      provider: 'responses',
      apiKey: 'responses-validation-only',
      apiUrl,
      model: 'responses-model',
    })

    expect(result).toMatchObject({
      valid: true,
      model: 'responses-model',
      normalizedUrl: expected,
    })
    const options = createSessionMock.mock.calls.at(-1)![0]
    expect(options.apiCredentials).toEqual({
      provider: 'openai',
      apiType: 'responses',
      apiKey: 'responses-validation-only',
      baseUrl: expected,
      model: 'responses-model',
    })
    expect(decodeBackendConfig(options.env.ANTHROPIC_API_KEY)).toMatchObject({
      apiType: 'responses',
      url: expected,
    })
  })
})
