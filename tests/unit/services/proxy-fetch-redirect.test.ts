/**
 * proxyFetch and redirects: a credential belongs to the origin it was sent to,
 * and a request that carries one is routed again at every hop.
 *
 * Direct hops go to a stand-in for the native fetch; proxied hops go to a real
 * local server acting as the Settings proxy.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import http from 'node:http'
import dns from 'node:dns'
import type { AddressInfo } from 'node:net'

const resolveProxy = vi.fn(async (_url: string) => 'DIRECT')
interface NetworkChange { proxy?: string; browserUseProxy?: boolean; noProxy?: string; requireProxyForOAuth?: boolean }
let networkChangeHandler: ((cfg: NetworkChange) => void) | null = null

vi.mock('electron', () => ({
  session: {
    defaultSession: { resolveProxy: (url: string) => resolveProxy(url) },
    fromPartition: () => ({ setProxy: async () => {} }),
  },
}))

vi.mock('../../../src/main/foundation/config.service', () => ({
  getConfig: () => ({ network: {} }),
  onNetworkConfigChange: (handler: (cfg: NetworkChange) => void) => {
    networkChangeHandler = handler
    return () => {}
  },
}))

const httpLogging = vi.hoisted(() => ({ enabled: false }))
vi.mock('../../../src/main/foundation/logging', () => ({
  isHttpLoggingEnabled: () => httpLogging.enabled,
  logHttpRequest: () => ({ id: 1, enabled: () => httpLogging.enabled, write: vi.fn() }),
  logHttpResponse: vi.fn(),
  logHttpResponseBody: vi.fn(),
}))

// The module captures the global fetch when it loads.
const nativeFetch = vi.fn()
;(globalThis as { fetch: typeof fetch }).fetch = nativeFetch as unknown as typeof fetch

const { proxyFetch, clearProxyCache, isProxyRequiredError } = await import('../../../src/main/services/proxy-fetch')

const redirect = (status: number, location: string) => new Response(null, { status, headers: { location } })
const ok = (body = 'final') => new Response(body, { status: 200 })
const credentials = { Authorization: 'Bearer k', 'X-Api-Key': 'k', 'api-key': 'k', Cookie: 'a=b', 'Proxy-Authorization': 'Basic x', 'Copilot-Session-Token': 'session-fixture' }
const namesOf = (init: RequestInit | undefined) => Object.keys((init?.headers ?? {}) as Record<string, string>).map(name => name.toLowerCase()).sort()

beforeEach(() => {
  nativeFetch.mockReset()
  resolveProxy.mockReset()
  resolveProxy.mockResolvedValue('DIRECT')
  networkChangeHandler?.({ proxy: '', browserUseProxy: false, noProxy: '', requireProxyForOAuth: false })
  clearProxyCache()
})

describe('a request with a credential, sent direct', () => {
  it('leaves the credential behind when a redirect changes origin', async () => {
    nativeFetch.mockResolvedValueOnce(redirect(302, 'https://other.example/login')).mockResolvedValueOnce(ok())

    const res = await proxyFetch('https://gateway.example/v1/models', { headers: { ...credentials, Accept: 'application/json' } })

    expect(await res.text()).toBe('final')
    expect(nativeFetch).toHaveBeenCalledTimes(2)
    expect(namesOf(nativeFetch.mock.calls[0][1])).toEqual(['accept', 'api-key', 'authorization', 'cookie', 'copilot-session-token', 'proxy-authorization', 'x-api-key'])
    expect(nativeFetch.mock.calls[1][0]).toBe('https://other.example/login')
    expect(namesOf(nativeFetch.mock.calls[1][1])).toEqual(['accept'])
  })

  it.each(['Cookie', 'Proxy-Authorization', 'Copilot-Session-Token', 'X-Auth-Token', 'X-Goog-Api-Key', 'X-OpenCode-Session'])('follows safely when %s is the only credential', async (header) => {
    nativeFetch.mockResolvedValueOnce(redirect(302, 'https://other.example/login')).mockResolvedValueOnce(ok())
    const response = await proxyFetch('https://gateway.example/start', { headers: { [header]: 'fixture' } })
    expect(await response.text()).toBe('final')
    expect(namesOf(nativeFetch.mock.calls[0][1])).toEqual([header.toLowerCase()])
    expect(namesOf(nativeFetch.mock.calls[1][1])).toEqual([])
  })

  it('treats another scheme or port as another origin', async () => {
    for (const target of ['http://gateway.example/v1/models', 'https://gateway.example:8443/v1/models']) {
      nativeFetch.mockReset()
      nativeFetch.mockResolvedValueOnce(redirect(301, target)).mockResolvedValueOnce(ok())
      await proxyFetch('https://gateway.example/v1/models', { headers: credentials })
      expect(namesOf(nativeFetch.mock.calls[1][1])).toEqual([])
    }
  })

  it('keeps the credential through a redirect that stays on the origin, resolving a relative address', async () => {
    nativeFetch.mockResolvedValueOnce(redirect(307, '/v1/other')).mockResolvedValueOnce(ok())

    await proxyFetch('https://gateway.example/v1/models', { headers: credentials })

    expect(nativeFetch.mock.calls[1][0]).toBe('https://gateway.example/v1/other')
    expect(namesOf(nativeFetch.mock.calls[1][1])).toEqual(['api-key', 'authorization', 'cookie', 'copilot-session-token', 'proxy-authorization', 'x-api-key'])
  })

  it.each([303, 302, 301])('turns a POST into a GET without its body after a %i', async (status) => {
    nativeFetch.mockResolvedValueOnce(redirect(status, '/next')).mockResolvedValueOnce(ok())

    await proxyFetch('https://gateway.example/start', {
      method: 'POST',
      headers: { Authorization: 'Bearer k', 'Content-Type': 'application/json', 'Content-Length': '2' },
      body: '{}',
    })

    const init = nativeFetch.mock.calls[1][1] as RequestInit
    expect(init.method).toBe('GET')
    expect(init.body).toBeUndefined()
    expect(namesOf(init)).toEqual(['authorization'])
  })

  it.each([307, 308])('repeats a POST with its body after a %i', async (status) => {
    nativeFetch.mockResolvedValueOnce(redirect(status, '/next')).mockResolvedValueOnce(ok())

    await proxyFetch('https://gateway.example/start', { method: 'POST', headers: { Authorization: 'Bearer k' }, body: '{"a":1}' })

    const init = nativeFetch.mock.calls[1][1] as RequestInit
    expect(init.method).toBe('POST')
    expect(init.body).toBe('{"a":1}')
  })

  it('hands a redirect back untouched to a caller that asked to see it', async () => {
    const answer = redirect(302, 'https://other.example/login')
    nativeFetch.mockResolvedValueOnce(answer)
    const init = { headers: credentials, redirect: 'manual' as const }

    expect(await proxyFetch('https://gateway.example/v1/models', init)).toBe(answer)
    expect(nativeFetch).toHaveBeenCalledTimes(1)
    expect(nativeFetch).toHaveBeenCalledWith('https://gateway.example/v1/models', init)
  })

  it('refuses a redirect for a caller that asked for an error', async () => {
    nativeFetch.mockResolvedValue(redirect(302, '/next'))
    await expect(proxyFetch('https://gateway.example/start', { headers: credentials, redirect: 'error' })).rejects.toThrow(TypeError)
    expect(nativeFetch).toHaveBeenCalledTimes(1)
  })

  it('stops after a bounded number of redirects', async () => {
    nativeFetch.mockImplementation(async () => redirect(302, '/again'))
    await expect(proxyFetch('https://gateway.example/start', { headers: credentials })).rejects.toThrow('Too many redirects')
    expect(nativeFetch).toHaveBeenCalledTimes(11)
  })

  it('returns a redirect it cannot follow as it is', async () => {
    for (const answer of [new Response(null, { status: 302 }), redirect(302, 'http://[bad')]) {
      nativeFetch.mockResolvedValueOnce(answer)
      expect(await proxyFetch('https://gateway.example/start', { headers: credentials })).toBe(answer)
    }
  })

  it('returns a reply that streams, without reading any of it', async () => {
    const streaming = new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('chunk')) } }))
    nativeFetch.mockResolvedValueOnce(streaming)

    const res = await proxyFetch('https://gateway.example/v1/chat/completions', { method: 'POST', headers: credentials, body: '{}' })

    expect(res).toBe(streaming)
    expect(streaming.bodyUsed).toBe(false)
  })
})

describe('a request with no credential', () => {
  it('keeps the native redirect path when a private address was already explicitly listed', async () => {
    networkChangeHandler?.({ proxy: 'http://proxy.example:3128', noProxy: '10.0.0.1' })
    nativeFetch.mockResolvedValueOnce(ok())
    await proxyFetch('http://10.0.0.1/start')
    expect(nativeFetch).toHaveBeenCalledWith('http://10.0.0.1/start', undefined)
  })

  it('goes to the native fetch exactly as before, which follows its own redirects', async () => {
    nativeFetch.mockResolvedValueOnce(ok('plain'))
    const init = { headers: { Accept: 'application/json' } }

    expect(await (await proxyFetch('https://api.example.com/data', init)).text()).toBe('plain')
    expect(nativeFetch).toHaveBeenCalledTimes(1)
    expect(nativeFetch).toHaveBeenCalledWith('https://api.example.com/data', init)
  })
})

describe('a request with a credential, through the Settings proxy', () => {
  let proxy: http.Server
  const seen: Array<{ target: string; headers: http.IncomingHttpHeaders }> = []
  let answer: (target: string) => { status: number; location?: string; body?: string }

  beforeEach(async () => {
    seen.length = 0
    answer = () => ({ status: 200, body: 'via-proxy' })
    proxy = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        const target = req.url ?? ''
        seen.push({ target, headers: req.headers })
        const { status, location, body } = answer(target)
        res.writeHead(status, { 'content-type': 'text/plain', ...(location && { location }) }).end(body ?? '')
      })
    })
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
    networkChangeHandler?.({ proxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, browserUseProxy: false, noProxy: 'direct.example' })
  })
  afterEach(() => {
    networkChangeHandler?.({ proxy: '', browserUseProxy: false, noProxy: '', requireProxyForOAuth: false })
    proxy.closeAllConnections()
    proxy.close()
  })

  const sentCredentials = (headers: http.IncomingHttpHeaders) => ['authorization', 'x-api-key', 'api-key', 'cookie'].filter(name => name in headers)

  it('leaves the credential behind when a redirect changes origin', async () => {
    answer = target => target.startsWith('http://gateway.example/')
      ? { status: 302, location: 'http://other.example/login' }
      : { status: 200, body: 'second' }

    const res = await proxyFetch('http://gateway.example/v1/models', { headers: credentials })

    expect(await res.text()).toBe('second')
    expect(seen.map(request => request.target)).toEqual(['http://gateway.example/v1/models', 'http://other.example/login'])
    expect(sentCredentials(seen[0].headers)).toEqual(['authorization', 'x-api-key', 'api-key', 'cookie'])
    expect(sentCredentials(seen[1].headers)).toEqual([])
  })

  it('carries the provider session and authorization only as far as the original origin through a proxy', async () => {
    answer = target => target.endsWith('/start') ? { status: 307, location: '/next' }
      : target.endsWith('/next') ? { status: 307, location: 'http://other.example/final' } : { status: 200 }
    await (await proxyFetch('http://gateway.example/start', { headers: { Authorization: 'Bearer fixture', 'x-opencode-session': 'session-fixture' } })).text()
    expect(seen.map(({ target, headers }) => [target, headers.authorization, headers['x-opencode-session']])).toEqual([
      ['http://gateway.example/start', 'Bearer fixture', 'session-fixture'],
      ['http://gateway.example/next', 'Bearer fixture', 'session-fixture'],
      ['http://other.example/final', undefined, undefined],
    ])
  })

  it.each(['x-claude-code-session-id', 'session_id'])('carries the %s session id only as far as the original origin', async header => {
    answer = target => target.endsWith('/start') ? { status: 307, location: '/next' }
      : target.endsWith('/next') ? { status: 307, location: 'http://other.example/final' } : { status: 200 }
    await (await proxyFetch('http://gateway.example/start', { headers: { Authorization: 'Bearer fixture', [header]: 'conversation-fixture' } })).text()
    expect(seen.map(({ target, headers }) => [target, headers[header]])).toEqual([
      ['http://gateway.example/start', 'conversation-fixture'],
      ['http://gateway.example/next', 'conversation-fixture'],
      ['http://other.example/final', undefined],
    ])
  })

  it('keeps it through a redirect that stays on the origin', async () => {
    answer = target => target.endsWith('/start') ? { status: 307, location: '/next' } : { status: 200, body: 'second' }

    await (await proxyFetch('http://gateway.example/start', { headers: credentials })).text()

    expect(seen.map(request => request.target)).toEqual(['http://gateway.example/start', 'http://gateway.example/next'])
    expect(sentCredentials(seen[1].headers)).toEqual(['authorization', 'x-api-key', 'api-key', 'cookie'])
  })

  it('routes the next hop afresh: a host the user lists as direct leaves the proxy', async () => {
    answer = () => ({ status: 302, location: 'http://direct.example/next' })
    nativeFetch.mockResolvedValueOnce(ok('direct-body'))

    const res = await proxyFetch('http://gateway.example/start', { headers: credentials })

    expect(await res.text()).toBe('direct-body')
    expect(seen.map(request => request.target)).toEqual(['http://gateway.example/start'])
    expect(nativeFetch).toHaveBeenCalledTimes(1)
    expect(nativeFetch.mock.calls[0][0]).toBe('http://direct.example/next')
    expect(namesOf(nativeFetch.mock.calls[0][1])).toEqual([])
  })

  it('routes the next hop afresh: a public host reached from a direct one takes the proxy', async () => {
    nativeFetch.mockResolvedValueOnce(redirect(302, 'http://public.example/page'))

    const res = await proxyFetch('http://direct.example/start', { headers: credentials })

    expect(await res.text()).toBe('via-proxy')
    expect(nativeFetch).toHaveBeenCalledTimes(1)
    expect(seen.map(request => request.target)).toEqual(['http://public.example/page'])
    expect(sentCredentials(seen[0].headers)).toEqual([])
  })

  it('reports the route of the final response, not the original hop, without exposing the proxy address', async () => {
    httpLogging.enabled = true
    try {
      const onStreamDiagnostics = vi.fn()
      nativeFetch.mockResolvedValueOnce(redirect(307, 'http://public.example/final'))
      await (await proxyFetch('http://direct.example/start', { headers: credentials }, { onStreamDiagnostics })).text()
      answer = () => ({ status: 307, location: 'http://direct.example/final' })
      nativeFetch.mockResolvedValueOnce(ok())
      await (await proxyFetch('http://public.example/start', { headers: credentials }, { onStreamDiagnostics })).text()
      expect(onStreamDiagnostics.mock.calls.map(([info]) => info.route)).toEqual(['proxy', 'direct'])
      expect(JSON.stringify(onStreamDiagnostics.mock.calls)).not.toMatch(/127\.0\.0\.1|example/)
    } finally {
      httpLogging.enabled = false
    }
  })

  it.each([undefined, 'session=fixture'])('uses the Settings proxy after a private-range bypass (cookie: %s)', async (cookie) => {
    // Only the socket lookup is local; route selection sees the configured proxy hostname.
    const lookupAddress = dns.lookup
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation((host, ...args) => {
      expect(host).toBe('proxy.example')
      return lookupAddress('127.0.0.1', ...args)
    })
    vi.stubEnv('NO_PROXY', '')
    vi.stubEnv('no_proxy', '')
    try {
      networkChangeHandler?.({ proxy: `http://proxy.example:${(proxy.address() as AddressInfo).port}` })
      nativeFetch.mockResolvedValueOnce(redirect(302, 'http://public.example/page'))
      const res = await proxyFetch('http://10.0.0.1/start', cookie ? { headers: { Cookie: cookie } } : undefined)
      expect(await res.text()).toBe('via-proxy')
      expect(nativeFetch).toHaveBeenCalledTimes(1)
      expect(seen.map(request => request.target)).toEqual(['http://public.example/page'])
      expect(seen[0].headers.cookie).toBeUndefined()
      expect(resolveProxy).not.toHaveBeenCalled()
    } finally {
      lookup.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('never lets a guarded request leave directly, on a redirect either', async () => {
    networkChangeHandler?.({ proxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, browserUseProxy: false, noProxy: 'direct.example', requireProxyForOAuth: true })
    answer = () => ({ status: 302, location: 'http://direct.example/next' })

    const failure = await proxyFetch('http://gateway.example/start', { headers: credentials }, { guarded: true }).catch(error => error)

    expect(isProxyRequiredError(failure)).toBe(true)
    expect(nativeFetch).not.toHaveBeenCalled()
  })

  it('passes a streaming reply through as it arrives', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    proxy.removeAllListeners('request')
    proxy.on('request', (req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('one')
        void gate.then(() => res.end('two'))
      })
    })

    const res = await proxyFetch('http://gateway.example/v1/chat/completions', { method: 'POST', headers: credentials, body: '{}' })
    const reader = res.body!.getReader()
    const first = await reader.read()

    expect(new TextDecoder().decode(first.value)).toBe('one')
    release()
    const second = await reader.read()
    expect(new TextDecoder().decode(second.value)).toBe('two')
  })
})
