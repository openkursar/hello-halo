import { once } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, encodeBackendConfig, type BackendConfig } from '../../../src/main/openai-compat-router'
import { pickSessionAffinityHeaders } from '../../../src/main/openai-compat-router/utils/session-affinity'

const proxyFetch = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/services/proxy-fetch', () => ({ proxyFetch }))

describe('pickSessionAffinityHeaders', () => {
  it('extracts the Claude session header (case-insensitive)', () => {
    expect(pickSessionAffinityHeaders({ 'X-Claude-Code-Session-Id': 'abc' }))
      .toEqual({ 'x-claude-code-session-id': 'abc' })
  })

  it('extracts the Codex session header', () => {
    expect(pickSessionAffinityHeaders({ Session_id: 'xyz' }))
      .toEqual({ session_id: 'xyz' })
  })

  it('drops everything not on the allowlist', () => {
    expect(pickSessionAffinityHeaders({
      'x-claude-code-session-id': 'abc',
      authorization: 'Bearer leak',
      'anthropic-beta': 'oauth',
    })).toEqual({ 'x-claude-code-session-id': 'abc' })
  })

  it('is undefined- and empty-safe', () => {
    expect(pickSessionAffinityHeaders(undefined)).toEqual({})
    expect(pickSessionAffinityHeaders({ 'x-claude-code-session-id': '' })).toEqual({})
  })
})

const session = '58b1790b-0000-4000-8000-000000000001'
const model = 'public'
const prompt = 'Find the invoice.'
const messages = { model, max_tokens: 16, messages: [{ role: 'user', content: prompt }], stream: false }
const answer = { type: 'text', text: 'Invoice found.' }
const output = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ ...answer, type: 'output_text' }] }
const usage = { input_tokens: 12, output_tokens: 4 }

// Exercise both HTTP entry points, the converters and the final header merge. Only the outbound fetch is replaced.
describe('session identity on the upstream request', () => {
  let server: Server
  let base: string
  beforeAll(async () => {
    server = createApp().listen(0, '127.0.0.1')
    await once(server, 'listening')
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
  beforeEach(() => {
    proxyFetch.mockReset()
    vi.stubEnv('HALO_OPENAI_FORCE_STREAM', '0')
  })
  afterEach(() => { vi.unstubAllEnvs() })

  async function send(path: string, headers: Record<string, string>, body: object) {
    const response = await fetch(`${base}/v1/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
    const reply = await response.json()
    expect(response.status).toBe(200)
    expect(proxyFetch).toHaveBeenCalledOnce()
    const [url, init] = proxyFetch.mock.calls[0]
    const request = JSON.parse(String(init.body))
    expect(request.model).toBe(model)
    expect(JSON.stringify(request)).toContain(prompt)
    return { reply, url, sent: new Headers(init.headers) }
  }

  describe.each(['chat_completions', 'responses'] as const)('%s upstream', apiType => {
    it.each(['messages', 'responses'])('forwards the session but not unrelated client headers from /v1/%s', async path => {
      const url = `https://gateway.example/v1/${apiType === 'responses' ? 'responses' : 'chat/completions'}`
      const key = encodeBackendConfig({ apiType, url, key: 'provider-key' })
      const isCodex = path === 'responses'
      const header = isCodex ? 'session_id' : 'x-claude-code-session-id'
      const auth: Record<string, string> = isCodex ? { authorization: `Bearer ${key}` } : { 'x-api-key': key }
      proxyFetch.mockResolvedValueOnce(Response.json(apiType === 'responses'
        ? { id: 'resp_1', object: 'response', model, status: 'completed', output: [output], usage }
        : { id: 'c1', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: answer.text }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } }))
      const result = await send(path, { ...auth, [header]: session, 'x-private-client': 'client-only', 'x-halo-backend': 'router-only' },
        isCodex ? { model, input: prompt, stream: false } : messages)
      expect(result.url).toBe(url)
      expect(result.sent.get(header)).toBe(session)
      expect(result.sent.get('authorization')).toBe('Bearer provider-key')
      for (const key of ['x-private-client', 'x-halo-backend', 'x-api-key']) expect(result.sent.has(key)).toBe(false)
      if (isCodex) expect(result.reply).toMatchObject({ status: 'completed', output: [{ content: output.content }] })
      else expect(result.reply).toMatchObject({ type: 'message', content: [answer], stop_reason: 'end_turn' })
    })
  })

  it.each([false, true])('forwards the session and the right credential on Anthropic passthrough (delegated: %s)', async delegated => {
    const url = 'https://gateway.example/v1/messages'
    const config: BackendConfig = { url, apiType: 'anthropic_passthrough', key: delegated ? '' : 'provider-key', delegatedAuth: delegated }
    const key = encodeBackendConfig(config)
    const auth: Record<string, string> = delegated
      ? { 'x-halo-backend': key, authorization: 'Bearer cli-credential' }
      : { 'x-api-key': key }
    const upstream = { id: 'm1', type: 'message', role: 'assistant', model, content: [answer], stop_reason: 'end_turn', usage }
    proxyFetch.mockResolvedValueOnce(Response.json(upstream))
    const result = await send('messages', { ...auth, 'X-Claude-Code-Session-Id': session }, messages)
    expect(result.url).toBe(url)
    expect(result.sent.get('x-claude-code-session-id')).toBe(session)
    expect(result.sent.get('x-api-key')).toBe(delegated ? null : 'provider-key')
    expect(result.sent.get('authorization')).toBe(delegated ? 'Bearer cli-credential' : null)
    expect(result.sent.has('x-halo-backend')).toBe(false)
    expect(result.reply).toEqual(upstream)
  })
})
