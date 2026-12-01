import { describe, expect, it } from 'vitest'
import {
  applyProviderAdapter,
  findAdapter,
  type AdapterContext
} from '../../../src/main/openai-compat-router/server/provider-adapters'
import { CODEX_ADAPTER_ID } from '../../../src/shared/constants/codex-models'

const GO_URL = 'https://opencode.ai/zen/go/v1/chat/completions'
const INFERENCE_GO_URL = 'https://opencode.ai/inference/go/v1/chat/completions'

function context(sessionId: string): AdapterContext {
  return { originalRequest: { model: 'test', messages: [], max_tokens: 16 }, sessionId }
}

describe('OpenCode Go provider adapter', () => {
  it.each([GO_URL, INFERENCE_GO_URL, 'HTTPS://OPENCODE.AI:443/zen/go/v1/chat/completions'])('matches %s', (url) => {
    expect(findAdapter(url)?.id).toBe('opencode-go')
  })

  it.each([
    'https://opencode.ai/zen/v1/chat/completions',
    'https://opencode.ai/zen/gopher/v1/chat/completions',
    'https://opencode.ai/v1/chat/completions',
    'https://opencode.ai:8443/zen/go/v1/chat/completions',
    'http://opencode.ai/zen/go/v1/chat/completions',
    'https://opencode.ai.example.com/zen/go/v1/chat/completions',
    'https://opencode.ai@api.example.com/zen/go/v1/chat/completions',
    'https://api.example.com/opencode.ai/zen/go/v1/chat/completions',
    'https://api.example.com/v1/chat/completions?target=https://opencode.ai/zen/go/',
    'https://opencode.ai/v1/chat/completions?target=/zen/go/',
    'https://opencode.ai:invalid/zen/go/v1/chat/completions'
  ])('leaves %s untouched', (url) => {
    const headers = {}
    expect(applyProviderAdapter(url, {}, headers, undefined, context('conversation'))).toBeUndefined()
    expect(headers).toEqual({})
  })

  it.each(['conversation-one', 'conversation-two'])('uses session %s without changing the request body', (sessionId) => {
    const body = { model: 'test', temperature: 0 }
    const headers = { accept: 'application/json' }

    applyProviderAdapter(GO_URL, body, headers, undefined, context(sessionId))

    expect(headers).toEqual({ accept: 'application/json', 'x-opencode-session': sessionId })
    expect(body).toEqual({ model: 'test', temperature: 0 })
  })

  it('reuses one non-empty fallback when the request has no session id', () => {
    const firstHeaders: Record<string, string> = {}
    const secondHeaders: Record<string, string> = {}
    applyProviderAdapter(GO_URL, {}, firstHeaders)
    applyProviderAdapter(INFERENCE_GO_URL, {}, secondHeaders, undefined, context(''))

    expect(firstHeaders['x-opencode-session']).toBeTruthy()
    expect(secondHeaders['x-opencode-session']).toBe(firstHeaders['x-opencode-session'])
  })

  it.each([
    ['api.groq.com', 'groq'],
    ['openrouter.ai', 'openrouter'],
    ['orcarouter.ai', 'orcarouter'],
    ['router.requesty.ai', 'requesty'],
    ['api.deepseek.com', 'deepseek'],
    ['api.moonshot.cn', 'moonshot'],
    ['api.moonshot.ai', 'moonshot'],
    ['open.bigmodel.cn', 'zhipu'],
    ['copilot.tencent.com', 'tencent'],
    ['chatgpt.com/backend-api', CODEX_ADAPTER_ID]
  ])('keeps the existing match for %s even inside an OpenCode Go URL', (target, adapterId) => {
    expect(findAdapter(`${GO_URL}?target=${target}`)?.id).toBe(adapterId)
  })

  it('does not send the session to an unrelated endpoint even with an explicit OpenCode Go id', () => {
    const headers = {}

    expect(applyProviderAdapter('https://api.example.com/v1/chat/completions', {}, headers, 'opencode-go', context('conversation'))).toBeUndefined()
    expect(headers).toEqual({})
  })

  it('does not displace the Groq URL match even with an explicit OpenCode Go id', () => {
    const body = { temperature: 0 }
    const headers = {}

    expect(applyProviderAdapter('https://api.groq.com/openai/v1/chat/completions', body, headers, 'opencode-go', context('conversation'))?.id).toBe('groq')
    expect(body.temperature).toBe(0.01)
    expect(headers).toEqual({})
  })

  it('does not override an explicit existing adapter', () => {
    const body = { temperature: 0 }
    const headers = {}

    expect(applyProviderAdapter(GO_URL, body, headers, 'groq', context('conversation'))?.id).toBe('groq')
    expect(body.temperature).toBe(0.01)
    expect(headers).toEqual({})
  })
})
