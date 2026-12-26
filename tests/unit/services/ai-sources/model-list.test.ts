/**
 * The one model-list reader: where it looks (URL rule, a preset's own path),
 * what it returns, and what it says when the gateway refuses.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const proxyFetchMock = vi.hoisted(() => vi.fn())
vi.mock('../../../../src/main/services/proxy-fetch', () => ({ proxyFetch: proxyFetchMock }))

import { fetchModelList, modelsUrlFor } from '../../../../src/main/services/ai-sources/model-list'

const KEY = 'sk-test-placeholder'

describe('modelsUrlFor', () => {
  it.each([
    ['https://api.openai.com/v1', 'https://api.openai.com/v1/models'],
    ['https://api.openai.com/v1/chat/completions', 'https://api.openai.com/v1/models'],
    ['https://example.com/v1/responses/', 'https://example.com/v1/models'],
    ['https://example.com', 'https://example.com/v1/models'],
    ['example.com', 'http://example.com/v1/models'],
    // A path that already names its version keeps it.
    ['https://example.com/api/coding/paas/v4', 'https://example.com/api/coding/paas/v4/models'],
    ['https://open.bigmodel.cn/api/paas', 'https://open.bigmodel.cn/api/paas/models'],
    ['https://generativelanguage.googleapis.com/v1beta/openai', 'https://generativelanguage.googleapis.com/v1beta/openai/models'],
    // An intranet gateway whose URL ends in /v1 already.
    ['http://198.51.100.7:8080/llm-gw/v1', 'http://198.51.100.7:8080/llm-gw/v1/models'],
    ['http://198.51.100.7:8080/llm-gw/v1/chat/completions', 'http://198.51.100.7:8080/llm-gw/v1/models'],
    // A chat endpoint cut short after its version, and a base path that merely ends in /chat, keep their models address.
    ['http://198.51.100.7:8080/llm-gw/v1/chat', 'http://198.51.100.7:8080/llm-gw/v1/models'],
    ['https://example.com/chat', 'https://example.com/chat/v1/models'],
    // The Coding Plan gateway has no version segment: /v1 is added under its own path.
    ['http://192.0.2.10/public', 'http://192.0.2.10/public/v1/models'],
    ['http://192.0.2.10/public/chat/completions', 'http://192.0.2.10/public/v1/models']
  ])('derives the list address of %s', (apiUrl, expected) => {
    expect(modelsUrlFor(apiUrl)).toBe(expected)
  })

  it('never doubles the version when an edited account is read with its own path', () => {
    expect(modelsUrlFor('http://192.0.2.10/public', '/v1/models')).toBe('http://192.0.2.10/public/v1/models')
    expect(modelsUrlFor('http://192.0.2.10/public/', 'v1/models')).toBe('http://192.0.2.10/public/v1/models')
  })

  it('lets a models path replace the derived one, under the account URL without its chat endpoint', () => {
    expect(modelsUrlFor('https://gateway.example/api/chat/completions', '/catalog/list')).toBe('https://gateway.example/api/catalog/list')
  })

  it('ignores a blank or non-string models path', () => {
    expect(modelsUrlFor('https://example.com/v1', '  ')).toBe('https://example.com/v1/models')
    expect(modelsUrlFor('https://example.com/v1', 42 as unknown as string)).toBe('https://example.com/v1/models')
  })
})

describe('fetchModelList', () => {
  beforeEach(() => {
    proxyFetchMock.mockReset()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    [401, 'MODEL_FETCH_UNAUTHORIZED'],
    [403, 'MODEL_FETCH_UNAUTHORIZED'],
    [404, 'MODEL_FETCH_NOT_FOUND'],
    [429, 'MODEL_FETCH_RATE_LIMITED'],
    [500, 'MODEL_FETCH_FAILED']
  ])('classifies an HTTP %i response as %s', async (status, code) => {
    proxyFetchMock.mockResolvedValue(new Response('{}', { status }))
    await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({ code })
  })

  it('asks the derived address with the key as a bearer token', async () => {
    proxyFetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'model-a' }] })))
    await fetchModelList({ apiKey: `  ${KEY}\n`, apiUrl: 'http://198.51.100.7:8080/llm-gw/v1' })
    expect(proxyFetchMock).toHaveBeenCalledWith('http://198.51.100.7:8080/llm-gw/v1/models', expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({ Authorization: `Bearer ${KEY}` })
    }), expect.anything())
  })

  it('keeps the account\'s key out of the developer HTTP log, for every read', async () => {
    proxyFetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: 'model-a' }] })))
    await fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })
    await fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1', modelsPath: '/catalog' })
    expect(proxyFetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://example.com/v1/models', 'https://example.com/v1/catalog'
    ])
    for (const [, , options] of proxyFetchMock.mock.calls) expect(options).toEqual({ privateDiagnostics: true })
  })

  describe('a redirect', () => {
    const redirect = (status: number, location: string) => new Response(null, { status, headers: { location } })
    const list = () => new Response(JSON.stringify({ data: [{ id: 'model-a' }] }))
    const readFrom = (apiUrl: string) => fetchModelList({ apiKey: KEY, apiUrl })

    it('is ours to judge: the read asks not to have it followed for it', async () => {
      proxyFetchMock.mockResolvedValue(list())
      await readFrom('https://gateway.example/v1')
      expect(proxyFetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
    })

    it('to another origin is a failure that says where it led, and the key is not sent there', async () => {
      proxyFetchMock.mockResolvedValueOnce(redirect(302, 'https://sso.example.org/login?next=/v1/models'))

      await expect(readFrom('https://gateway.example/v1')).rejects.toMatchObject({
        code: 'MODEL_FETCH_FAILED',
        detail: 'The address redirects to another origin (https://sso.example.org); the key was not sent there.'
      })
      expect(proxyFetchMock).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['another scheme', 'http://gateway.example/v1/models'],
      ['another port', 'https://gateway.example:8443/v1/models'],
      ['another host', 'https://gateway2.example/v1/models'],
    ])('to %s counts as another origin', async (_name, location) => {
      proxyFetchMock.mockResolvedValueOnce(redirect(301, location))
      await expect(readFrom('https://gateway.example/v1')).rejects.toMatchObject({ code: 'MODEL_FETCH_FAILED', detail: expect.stringContaining('another origin') })
      expect(proxyFetchMock).toHaveBeenCalledTimes(1)
    })

    it('within the origin is followed, key and all, to the end', async () => {
      proxyFetchMock
        .mockResolvedValueOnce(redirect(308, '/v1/models/'))
        .mockResolvedValueOnce(redirect(302, 'https://gateway.example/api/v1/models'))
        .mockResolvedValueOnce(list())

      await expect(readFrom('https://gateway.example/v1')).resolves.toMatchObject([{ id: 'model-a' }])

      expect(proxyFetchMock.mock.calls.map(call => call[0])).toEqual([
        'https://gateway.example/v1/models',
        'https://gateway.example/v1/models/',
        'https://gateway.example/api/v1/models',
      ])
      for (const [, init] of proxyFetchMock.mock.calls) expect(init.headers.Authorization).toBe(`Bearer ${KEY}`)
    })

    it('that never ends fails after a few moves', async () => {
      proxyFetchMock.mockImplementation(async () => redirect(302, '/again'))
      await expect(readFrom('https://gateway.example/v1')).rejects.toMatchObject({ code: 'MODEL_FETCH_FAILED', detail: 'The address redirects too many times.' })
      expect(proxyFetchMock).toHaveBeenCalledTimes(4)
    })

    it('with nothing usable in it is an ordinary failure of its status', async () => {
      proxyFetchMock.mockResolvedValueOnce(new Response('moved', { status: 302 }))
      await expect(readFrom('https://gateway.example/v1')).rejects.toMatchObject({ code: 'MODEL_FETCH_FAILED', detail: 'moved' })
    })
  })

  it('sends the string a saved account chats with: invisible padding from a pasted key is gone', async () => {
    proxyFetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: 'model-a' }] })))
    for (const pasted of [`\u200B${KEY}\u2060`, `\u200E${KEY}\u200D`, ` \u00AD${KEY}\uFEFF\n`]) {
      proxyFetchMock.mockClear()
      await fetchModelList({ apiKey: pasted, apiUrl: 'https://example.com/v1' })
      const { headers } = proxyFetchMock.mock.calls[0][1] as { headers: Record<string, string> }
      expect(headers.Authorization).toBe(`Bearer ${KEY}`)
      expect(() => new Headers(headers)).not.toThrow()
    }
    // The standard Headers class refuses a key that still carries a format character.
    expect(() => new Headers({ Authorization: `Bearer \u200E${KEY}` })).toThrow(TypeError)
  })

  it('redacts that same string from what the gateway echoes back', async () => {
    proxyFetchMock.mockResolvedValue(new Response(`bad credential ${KEY} for this route`, { status: 401 }))
    await expect(fetchModelList({ apiKey: `\u200E${KEY}\u200D`, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({
      code: 'MODEL_FETCH_UNAUTHORIZED', detail: 'bad credential [REDACTED] for this route'
    })
  })

  it('reads a preset\'s models path', async () => {
    proxyFetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'model-a' }] })))
    await fetchModelList({ apiKey: KEY, apiUrl: 'http://192.0.2.10/public', modelsPath: '/v1/models' })
    expect(proxyFetchMock.mock.calls[0][0]).toBe('http://192.0.2.10/public/v1/models')
  })

  it('trims the base URL before removing an existing completion suffix', async () => {
    proxyFetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'model-a' }] })))
    await expect(fetchModelList({
      apiKey: 'test-key',
      apiUrl: '\u200B https://example.com/gateway%20path/v4/chat/completions/\u00A0\uFEFF'
    })).resolves.toMatchObject([{ id: 'model-a' }])
    expect(proxyFetchMock.mock.calls[0][0]).toBe('https://example.com/gateway%20path/v4/models')
  })

  it('does not fetch when the key or the endpoint holds only pasted whitespace', async () => {
    await expect(fetchModelList({ apiKey: 'test-key', apiUrl: ' \u200B\u00A0\uFEFF' })).rejects.toThrow('API key and URL are required')
    await expect(fetchModelList({ apiKey: ' \n', apiUrl: 'https://example.com/v1' })).rejects.toThrow('API key and URL are required')
    await expect(fetchModelList({ apiKey: '\u200B\u200E\u200D\u2060\uFEFF', apiUrl: 'https://example.com/v1' })).rejects.toThrow('API key and URL are required')
    expect(proxyFetchMock).not.toHaveBeenCalled()
  })

  describe('what the gateway said', () => {
    it('carries the plain-text refusal of a gateway whole', async () => {
      const text = 'ip blacklist denied: source IP 192.0.2.44 is blocked on this gateway (rule: office range). ' +
        'The test gateway does not serve office or development networks; use a key issued for http://198.51.100.7:8080/ instead.'
      proxyFetchMock.mockResolvedValue(new Response(text, { status: 403, headers: { 'content-type': 'text/plain' } }))
      await expect(fetchModelList({ apiKey: KEY, apiUrl: 'http://198.51.100.7:8080/llm-gw/v1' })).rejects.toMatchObject({
        code: 'MODEL_FETCH_UNAUTHORIZED',
        detail: text
      })
    })

    it('carries the administrative-rules refusal a proxy answers every path with', async () => {
      proxyFetchMock.mockResolvedValue(new Response('Request forbidden by administrative rules', { status: 403 }))
      await expect(fetchModelList({ apiKey: KEY, apiUrl: 'http://gateway.example/v1' })).rejects.toMatchObject({
        detail: 'Request forbidden by administrative rules'
      })
    })

    it('preserves an OpenAI-compatible provider detail', async () => {
      proxyFetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { message: 'Invalid Authentication' } }), { status: 401 }))
      await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({
        code: 'MODEL_FETCH_UNAUTHORIZED',
        detail: 'Invalid Authentication'
      })
    })

    it('shows the words of a markup page inside a JSON error message', async () => {
      proxyFetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { message: '<strong>Denied</strong>' } }), { status: 403 }))
      await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({ detail: 'Denied' })
    })

    it('redacts the key, collapses whitespace and cuts the text to its limit', async () => {
      const message = `  Invalid\n${KEY}\t${'x'.repeat(600)}<b>plain text</b>  `
      proxyFetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { message } }), { status: 401 }))
      let failure: unknown
      try {
        await fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })
      } catch (error) {
        failure = error
      }
      const detail = (failure as { detail: string }).detail
      expect(detail).not.toContain(KEY)
      expect(detail).not.toMatch(/[\n\t]/)
      expect(detail).toContain('[REDACTED]')
      expect(Array.from(detail)).toHaveLength(400)
    })

    it('redacts the key from a plain-text reply too', async () => {
      proxyFetchMock.mockResolvedValue(new Response(`bad credential ${KEY} for this route`, { status: 401 }))
      await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({
        code: 'MODEL_FETCH_UNAUTHORIZED', detail: 'bad credential [REDACTED] for this route'
      })
    })

    it('does not expose the markup of an HTML error page, nor an unrecognised JSON body', async () => {
      proxyFetchMock.mockResolvedValueOnce(new Response('<html><body>Apache Tomcat 404</body></html>', { status: 404 }))
      const page = await fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' }).catch(error => error)
      expect(page).toMatchObject({ code: 'MODEL_FETCH_NOT_FOUND' })
      expect(page.detail ?? '').not.toMatch(/[<>]/)
      proxyFetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ trace: 'internal', code: 7 }), { status: 500 }))
      await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({ detail: undefined })
    })

    it('reads the usual JSON shapes: nested message, string error, top-level message, detail', async () => {
      for (const [body, detail] of [
        [{ error: { message: 'Nested' }, message: 'Top' }, 'Nested'],
        [{ error: 'Plain error', message: 'Top' }, 'Plain error'],
        [{ error: { message: 42 }, message: 'Top-level fallback' }, 'Top-level fallback'],
        [{ detail: 'Not authenticated' }, 'Not authenticated'],
        [{ error: { message: { internal: true } }, message: 42 }, undefined]
      ] as const) {
        proxyFetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 500 }))
        await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({
          code: 'MODEL_FETCH_FAILED', detail
        })
      }
    })
  })

  it('does not expose arbitrary request failure messages', async () => {
    proxyFetchMock.mockRejectedValue(new TypeError('fetch failed for proxy-user:proxy-pass'))
    await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({
      code: 'MODEL_FETCH_NETWORK',
      detail: undefined
    })
  })

  it('classifies request timeouts without exposing diagnostics', async () => {
    const timeout = new Error('request to /Users/private/config timed out')
    timeout.name = 'TimeoutError'
    proxyFetchMock.mockRejectedValue(timeout)
    await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({
      code: 'MODEL_FETCH_TIMEOUT',
      detail: undefined
    })
  })

  it('gives up on an unreachable endpoint at the deadline even when the transport ignores the signal', async () => {
    vi.useFakeTimers()
    proxyFetchMock.mockReturnValue(new Promise(() => undefined))
    let settled = false
    const outcome = fetchModelList({ apiKey: KEY, apiUrl: 'http://10.0.0.9/v1', timeoutMs: 5_000 })
      .finally(() => { settled = true })
    const rejected = expect(outcome).rejects.toMatchObject({ code: 'MODEL_FETCH_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(4_999)
    expect(proxyFetchMock).toHaveBeenCalledTimes(1)
    const { signal } = proxyFetchMock.mock.calls[0][1]
    expect(signal.aborted).toBe(false)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal.aborted).toBe(true)
    expect(settled).toBe(true)
    await rejected
  })

  it('treats an empty or malformed list as a failure, since no account works with no models', async () => {
    proxyFetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: [] })))
    await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({ code: 'MODEL_FETCH_FAILED' })
    proxyFetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ models: [] })))
    await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({ code: 'MODEL_FETCH_FAILED' })
    proxyFetchMock.mockResolvedValueOnce(new Response('<html>captive portal</html>', { status: 200 }))
    await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).rejects.toMatchObject({ code: 'MODEL_FETCH_FAILED' })
  })

  it('returns the models sorted by id', async () => {
    proxyFetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'model-z' }, { id: 'model-a' }] })))
    await expect(fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })).resolves.toEqual([
      { id: 'model-a', name: 'model-a' },
      { id: 'model-z', name: 'model-z' }
    ])
  })

  it('reads a gateway\'s standard list as it is: ids and names, no invented capabilities', async () => {
    proxyFetchMock.mockResolvedValue(new Response(JSON.stringify({
      object: 'list',
      data: [
        { id: 'deepseek-v4.1-flash-acme', object: 'model', created: 1, owned_by: 'acme', tpm_limit: 100, rpm_limit: 10 },
        { id: 'GLM5.4-hs', object: 'model', created: 1, owned_by: 'hs', tpm_limit: 100, rpm_limit: 10 }
      ]
    })))
    await expect(fetchModelList({ apiKey: KEY, apiUrl: 'http://198.51.100.7:8080/llm-gw/v1' })).resolves.toEqual([
      { id: 'deepseek-v4.1-flash-acme', name: 'deepseek-v4.1-flash-acme' },
      { id: 'GLM5.4-hs', name: 'GLM5.4-hs' }
    ])
  })

  it('attaches provider-declared capabilities when the catalog states them', async () => {
    proxyFetchMock.mockResolvedValue(new Response(JSON.stringify({
      data: [
        {
          id: '~z-ai/glm-flash-latest',
          name: 'Z.ai: GLM Flash Latest',
          context_length: 1310720,
          architecture: { input_modalities: ['text', 'image', 'video'] },
          top_provider: { max_completion_tokens: 131072 }
        },
        { id: 'model-no-capabilities' }
      ]
    }), { status: 200 }))

    const models = await fetchModelList({ apiKey: KEY, apiUrl: 'https://example.com/v1' })
    const byId = Object.fromEntries(models.map(m => [m.id, m]))
    expect(byId['model-no-capabilities']).toEqual({ id: 'model-no-capabilities', name: 'model-no-capabilities' })
    expect(byId['~z-ai/glm-flash-latest']).toEqual({
      id: '~z-ai/glm-flash-latest',
      name: 'Z.ai: GLM Flash Latest',
      supportsVision: true,
      audioInput: false,
      capabilities: { contextWindow: 1310720, maxOutputTokens: 131072 }
    })
  })
})
