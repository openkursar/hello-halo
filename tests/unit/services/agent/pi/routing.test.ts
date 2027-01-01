/**
 * Pi backend descriptor through the real loopback router to a scripted upstream.
 *
 * Verifies that native Anthropic accounts (no apiType, Messages base URL) and
 * explicit anthropic_passthrough sources reach the upstream `/v1/messages` path
 * with an Anthropic body, while OpenAI chat_completions sources still reach
 * `/chat/completions`. Also verifies reasoning on budget-only and adaptive
 * models through the real passthrough normalizer.
 */

import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  credentials: {} as Record<string, any>,
  root: '',
}))

vi.mock('../../../../../src/main/foundation/config.service', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  getConfig: () => ({ agent: { piRuntime: { selectedPath: '/fake/pi', version: '1.12.0', stamp: 's1' } } }),
}))
vi.mock('../../../../../src/main/services/agent/pi/resolve', () => ({
  selectedPiExecutable: async () => '/fake/pi',
}))
vi.mock('../../../../../src/main/services/agent/sdk-config', () => ({
  getSdkApiCredentials: (options: Record<string, any>) => options.apiCredentials,
  getCleanUserEnv: () => ({}),
}))
vi.mock('../../../../../src/main/services/agent/system-prompt', () => ({
  hostSystemPromptText: () => '',
}))

const { resolvePiOptions } = await import('../../../../../src/main/services/agent/pi/options')
const { decodeBackendConfig, ensureOpenAICompatRouter, stopOpenAICompatRouter } = await import('../../../../../src/main/openai-compat-router')

interface CapturedRequest { url: string; body: Record<string, any> }

let upstream: Server
let upstreamBaseUrl: string
let routerBaseUrl: string
let captured: CapturedRequest[] = []

beforeAll(async () => {
  upstream = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}')
    captured.push({ url: req.url || '', body })
    if ((req.url || '').endsWith('/v1/messages')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        id: 'msg_local', type: 'message', role: 'assistant', model: body.model || 'model',
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 2 },
      }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-local', object: 'chat.completion', created: 1, model: body.model || 'model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }))
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  if (!address || typeof address === 'string') throw new Error('upstream failed to listen')
  upstreamBaseUrl = `http://127.0.0.1:${address.port}`
  routerBaseUrl = (await ensureOpenAICompatRouter({ debug: false })).baseUrl
})

afterAll(async () => {
  await stopOpenAICompatRouter()
  upstream.closeAllConnections()
  await new Promise<void>(resolve => upstream.close(() => resolve()))
})

async function sendThroughRouter(apiCredentials: Record<string, any>, effort: string, wireModel = 'claude-sonnet-4-5') {
  mocks.root = mkdtempSync(path.join(tmpdir(), 'pi-routing-test-'))
  const resolved = await resolvePiOptions({
    cwd: mocks.root,
    model: wireModel,
    reasoningEffort: effort,
    pickedReasoningEffort: effort,
    apiCredentials: { apiKey: 'upstream-secret', ...apiCredentials },
  })
  try {
    const key = resolved.launch.env.HALO_PI_ROUTER_KEY
    const descriptor = decodeBackendConfig(key)
    if (!descriptor) throw new Error('Router key did not decode into a backend descriptor')
    captured = []
    const response = await fetch(`${routerBaseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({
        model: wireModel, max_tokens: 16_384, stream: false,
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'disabled' },
      }),
    })
    if (response.status !== 200) throw new Error(`router returned ${response.status}: ${await response.text()}`)
    expect(captured).toHaveLength(1)
    return { descriptor, upstream: captured[0] }
  } finally {
    rmSync(resolved.sessionDir, { recursive: true, force: true })
  }
}

describe('Pi router routing and reasoning', () => {
  it.each(['claude-sonnet-4-5', 'claude-haiku-4-5'])('routes a native Anthropic account to Messages passthrough and separates High from Off on %s', async model => {
    for (const [effort, expectedThinking] of [
      ['high', { type: 'enabled', budget_tokens: 10_240 }],
      ['off', { type: 'disabled' }],
    ] as const) {
      const { descriptor, upstream } = await sendThroughRouter({
        provider: 'anthropic', baseUrl: upstreamBaseUrl, model, apiType: undefined,
      }, effort, model)
      expect(descriptor.apiType).toBe('anthropic_passthrough')
      expect(descriptor.url).toBe(`${upstreamBaseUrl}/v1/messages`)
      expect(upstream.url).toBe('/v1/messages')
      expect(upstream.body.thinking).toEqual(expectedThinking)
      expect(upstream.body.messages).toHaveLength(1)
      expect(upstream.body.max_tokens).toBe(16_384)
      expect(upstream.body.reasoning_effort).toBeUndefined()
    }
  })

  it('keeps an explicit anthropic_passthrough source on the Messages endpoint', async () => {
    const { descriptor, upstream } = await sendThroughRouter({
      provider: 'anthropic', baseUrl: `${upstreamBaseUrl}/v1/messages`, model: 'claude-sonnet-4-5', apiType: 'anthropic_passthrough',
    }, 'high')
    expect(descriptor.apiType).toBe('anthropic_passthrough')
    expect(descriptor.url).toBe(`${upstreamBaseUrl}/v1/messages`)
    expect(upstream.url).toBe('/v1/messages')
    expect(upstream.body.thinking).toEqual({ type: 'enabled', budget_tokens: 10_240 })
  })

  it('keeps adaptive models on adaptive thinking and OpenAI accounts on chat_completions', async () => {
    for (const [effort, expectedType] of [['high', 'adaptive'], ['off', 'disabled']] as const) {
      const { upstream } = await sendThroughRouter({
        provider: 'anthropic', baseUrl: upstreamBaseUrl, model: 'claude-sonnet-4-6',
      }, effort, 'claude-sonnet-4-6')
      expect(upstream.body.thinking?.type).toBe(expectedType)
    }

    const { upstream: lowOpenAI } = await sendThroughRouter({
      provider: 'openai', baseUrl: `${upstreamBaseUrl}/v1/chat/completions`, model: 'custom-openai-model', apiType: 'chat_completions',
    }, 'low', 'custom-openai-model')
    expect(lowOpenAI.url).toBe('/v1/chat/completions')
    expect(lowOpenAI.body.reasoning_effort).toBe('low')

    const { upstream: offOpenAI } = await sendThroughRouter({
      provider: 'openai', baseUrl: `${upstreamBaseUrl}/v1/chat/completions`, model: 'custom-openai-model', apiType: 'chat_completions',
    }, 'off', 'custom-openai-model')
    expect(offOpenAI.body.reasoning_effort).toBeUndefined()
  })
})
