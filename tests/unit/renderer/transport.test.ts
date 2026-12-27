/**
 * Unit tests for platform detection, URL derivation, Git repository API routing
 * and HTTP error responses across desktop, remote-browser and Capacitor transports.
 *
 * The test env is node, so window/document/Capacitor are stubbed on globalThis
 * per-test and torn down afterwards. The module reads these globals at call
 * time (not import time), so a plain static import is sufficient.
 */

import { describe, it, expect, afterEach, vi } from 'vitest'
import { agentApi } from '../../../src/renderer/api/agent.api'
import { appsApi } from '../../../src/renderer/api/apps.api'
import { authApi } from '../../../src/renderer/api/auth.api'
import { useServerStore } from '../../../src/renderer/stores/server.store'
import { gitApi } from '../../../src/renderer/api/git.api'
import { teamApi } from '../../../src/renderer/api/team.api'

vi.mock('../../../src/renderer/i18n', () => ({
  default: {
    t: (text: string, values?: Record<string, unknown>) =>
      text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name])),
  },
}))
import {
  isElectron,
  isCapacitor,
  isRemoteClient,
  getRemoteServerUrl,
  setServerUrl,
  setActiveServerUrl,
  setAuthToken,
  clearServerUrl,
  subscribeToConversation,
  unsubscribeFromConversation,
  forceReconnectWebSocket,
  connectWebSocket,
  disconnectWebSocket,
  httpRequest,
} from '../../../src/renderer/api/transport'

// Track which globals a test installed so afterEach can remove them cleanly.
const installed = new Set<string>()

function setGlobal(key: string, value: unknown): void {
  installed.add(key)
  ;(globalThis as Record<string, unknown>)[key] = value
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const key of installed) {
    delete (globalThis as Record<string, unknown>)[key]
  }
  installed.clear()
  // Reset the module's pending-URL singleton so tests don't leak state.
  clearServerUrl()
})

it.each(['relay', 'directory'])('keeps %s browser login separate from candidate-device authentication', async mode => {
  const relay = mode === 'relay'
  const storage = new Map<string, string>()
  if (relay) storage.set('halo_remote_token', 'previous')
  setGlobal('window', {})
  setGlobal('document', {
    baseURI: 'https://remote.test/mount/',
    querySelector: (selector: string) => {
      if (selector === 'meta[name="halo-device-directory-v1"]') return { content: './api/relay/' }
      if (relay && selector === 'meta[name="halo-binding"]') return { content: 'selected-device' }
      return null
    },
  })
  setGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) })
  const socket = vi.fn(() => ({ close: vi.fn() }))
  vi.stubGlobal('WebSocket', socket)
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ success: true }))
  try {
    expect(authApi.isAuthenticated()).toBe(false)
    expect((await authApi.login('entered')).success).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(1)
    const [url, init] = fetcher.mock.calls[0]
    expect(url).toBe('https://remote.test/mount/api/remote/login')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ token: 'entered' })
    expect(init?.credentials).not.toBe('omit')
    const headers = new Headers(init?.headers)
    expect(headers.get('X-Halo-Binding')).toBe(relay ? 'selected-device' : null)
    expect(headers.has('Authorization')).toBe(false)
    expect(storage.get('halo_remote_token')).toBe(relay ? 'previous' : 'entered')
    expect(authApi.isAuthenticated()).toBe(!relay)
    expect(socket).toHaveBeenCalledTimes(relay ? 0 : 1)
  } finally {
    disconnectWebSocket()
  }
})

it('skips known desktop disconnects and coalesces ambiguous relay probes', async () => {
  vi.useFakeTimers()
  const fetchSpy = vi.fn((url: string) => url.endsWith('/ws-ticket') ? Promise.resolve(Response.json({ ticket: 'a'.repeat(64) })) : new Promise(() => {}))
  vi.stubGlobal('fetch', fetchSpy)
  vi.stubGlobal('navigator', { onLine: true })
  setGlobal('window', {})
  setGlobal('document', { baseURI: 'https://relay.example/', querySelector: () => ({ content: 'marker' }) })
  let close!: (event: {code: number}) => void
  vi.stubGlobal('WebSocket', class {
    set onclose(handler: typeof close) { close = handler }
  })
  try {
    connectWebSocket()
    await vi.advanceTimersByTimeAsync(0)
    close({ code: 1001 })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    close({ code: 1006 })
    await vi.advanceTimersByTimeAsync(2000)
    close({ code: 1006 })
    expect(fetchSpy.mock.calls.filter(([url]) => url.endsWith('/session'))).toHaveLength(1)
    expect(fetchSpy.mock.calls.filter(([url]) => url.endsWith('/ws-ticket'))).toHaveLength(3)
  } finally {
    disconnectWebSocket()
    vi.useRealTimers()
  }
})

describe('work roster API routing', () => {
  it('uses the lightweight desktop bridge for the selected work', async () => {
    const response = { success: true, data: { members: [], roster: [] } }
    const invoke = vi.fn().mockResolvedValue(response)
    setGlobal('window', { halo: { teamEpochRoster: invoke } })
    expect(await teamApi.teamEpochRoster('team', 'work')).toBe(response)
    expect(invoke).toHaveBeenCalledWith({ teamId: 'team', epochId: 'work' })
  })

  it('uses the same scoped read remotely without fetching the full board', async () => {
    setGlobal('window', {})
    setGlobal('document', { baseURI: 'https://remote.example.com/halo/' })
    setGlobal('localStorage', { getItem: () => 'test-token' })
    const response = { success: true, data: { members: [], roster: [] } }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(response))
    expect(await teamApi.teamEpochRoster('team/x', 'work y')).toEqual(response)
    expect(fetchSpy).toHaveBeenCalledWith('https://remote.example.com/halo/api/teams/team%2Fx/epochs/work%20y/roster', {
      method: 'GET', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
    })
  })
})

describe('Git repository API routing', () => {
  const operations = [
    { method: 'gitDiscoverRepository', route: 'discover-repository', field: 'filePath' },
    { method: 'gitOpenRepository', route: 'open-repository', field: 'repoRoot' },
    { method: 'gitRemoveRepository', route: 'remove-repository', field: 'repoRoot' },
  ] as const

  it.each(operations)('routes $method directly through the desktop bridge', async ({ method }) => {
    const response = { success: false, code: 'GIT_INVALID_ARGUMENT', error: 'Invalid path' }
    const invoke = vi.fn().mockResolvedValue(response)
    setGlobal('window', { halo: { [method]: invoke } })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    expect(await gitApi[method]('s', '/host/repo with spaces')).toBe(response)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith('s', '/host/repo with spaces')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  describe.each(['remote', 'capacitor'] as const)('%s', (mode) => {
    it.each(operations)('posts $method with host paths and preserves error codes', async ({ method, route, field }) => {
      setGlobal('window', mode === 'capacitor' ? { Capacitor: { isNativePlatform: () => true } } : {})
      setGlobal('document', { baseURI: 'https://remote.example.com/halo/' })
      setGlobal('localStorage', { getItem: () => 'test-token' })
      if (mode === 'capacitor') setServerUrl('https://desktop.example.com')
      const response = { success: false, code: 'GIT_NOT_A_REPOSITORY', error: 'Not a repository' }
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(response))
      expect(await gitApi[method]('s', '/host/repo with spaces')).toEqual(response)
      const base = mode === 'capacitor' ? 'https://desktop.example.com' : 'https://remote.example.com/halo'
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy).toHaveBeenCalledWith(`${base}/api/git/${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
        body: JSON.stringify({ spaceId: 's', [field]: '/host/repo with spaces' }),
      })
    })
  })
})

describe('isElectron', () => {
  it('is true only when window.halo is present', () => {
    setGlobal('window', { halo: {} })
    expect(isElectron()).toBe(true)
  })

  it('is false when window exists without halo', () => {
    setGlobal('window', {})
    expect(isElectron()).toBe(false)
  })

  it('is false when window is undefined (SSR/node)', () => {
    expect(isElectron()).toBe(false)
  })
})

describe('isCapacitor', () => {
  it('is true when the Capacitor bridge reports a native platform', () => {
    setGlobal('window', { Capacitor: { isNativePlatform: () => true } })
    expect(isCapacitor()).toBe(true)
  })

  it('is false when the bridge reports a non-native platform', () => {
    setGlobal('window', { Capacitor: { isNativePlatform: () => false } })
    expect(isCapacitor()).toBe(false)
  })

  it('is false when no Capacitor bridge is injected', () => {
    setGlobal('window', {})
    expect(isCapacitor()).toBe(false)
  })

  it('is false when window is undefined', () => {
    expect(isCapacitor()).toBe(false)
  })
})

describe('isRemoteClient', () => {
  it('is true when neither Electron nor Capacitor', () => {
    setGlobal('window', {})
    expect(isRemoteClient()).toBe(true)
  })

  it('is false in Electron', () => {
    setGlobal('window', { halo: {} })
    expect(isRemoteClient()).toBe(false)
  })

  it('is false in Capacitor', () => {
    setGlobal('window', { Capacitor: { isNativePlatform: () => true } })
    expect(isRemoteClient()).toBe(false)
  })
})

describe('getRemoteServerUrl', () => {
  it('returns the configured server URL in Capacitor mode', () => {
    setGlobal('window', { Capacitor: { isNativePlatform: () => true } })
    setServerUrl('https://desktop.example.com/')
    expect(getRemoteServerUrl()).toBe('https://desktop.example.com')
  })

  it('returns empty string in Capacitor mode when no server URL is configured', () => {
    setGlobal('window', { Capacitor: { isNativePlatform: () => true } })
    expect(getRemoteServerUrl()).toBe('')
  })

  it('derives the mount directory from document.baseURI in remote mode (no trailing slash)', () => {
    setGlobal('window', {})
    setGlobal('document', { baseURI: 'https://host.example.com/fc-xxx/' })
    expect(getRemoteServerUrl()).toBe('https://host.example.com/fc-xxx')
  })

  it('derives the origin for a root-mounted remote app', () => {
    setGlobal('window', {})
    setGlobal('document', { baseURI: 'https://host.example.com/' })
    expect(getRemoteServerUrl()).toBe('https://host.example.com')
  })
})

describe('remote additions', () => {
  const input = { conversationId: 'chat', message: 'Use this screenshot' }
  const images = [{ id: 'screenshot', type: 'image' as const, mediaType: 'image/png' as const, data: 'aA==' }]

  it('only accepts a well-formed response and preserves an explicit missed turn', async () => {
    setGlobal('window', {})
    setGlobal('document', { baseURI: 'https://remote.test/' })
    const missed = { success: false, code: 'NO_ACTIVE_TURN', error: 'No turn in progress' }
    const fetcher = vi.spyOn(globalThis, 'fetch')
    for (const response of [Response.json(null), Response.json({}), Response.json(missed, { status: 504 }), new Response('<html>')]) {
      fetcher.mockResolvedValueOnce(response)
      expect(await agentApi.injectMessage({ ...input, images })).toMatchObject({ success: false, code: 'RESPONSE_UNCONFIRMED' })
    }
    fetcher.mockResolvedValueOnce(Response.json(missed)).mockResolvedValueOnce(Response.json({ success: true }))
    expect(await agentApi.injectMessage(input)).toEqual(missed)
    expect(await agentApi.injectMessage(input)).toEqual({ success: true })
    expect(fetcher).toHaveBeenCalledTimes(6)
  })

  it('never treats contradictory status or payload as permission to resend', async () => {
    setGlobal('window', {})
    setGlobal('document', { baseURI: 'https://remote.test/' })
    const missed = { success: false, code: 'NO_ACTIVE_TURN', error: 'No turn in progress' }
    const fetcher = vi.spyOn(globalThis, 'fetch')
    for (const status of [202, 400, 403, 413, 500, 502, 503, 504]) {
      fetcher.mockResolvedValueOnce(Response.json(missed, { status }))
      expect((await agentApi.injectMessage(input)).code).toBe('RESPONSE_UNCONFIRMED')
    }
    for (const body of [{ ...missed, success: true }, { ...missed, data: { retryable: false } }, { ...missed, error: '' }]) {
      fetcher.mockResolvedValueOnce(Response.json(body))
      expect((await agentApi.injectMessage(input)).code).toBe('RESPONSE_UNCONFIRMED')
    }
    const redirected = Response.json(missed)
    Object.defineProperty(redirected, 'redirected', { value: true })
    fetcher.mockResolvedValueOnce(redirected)
    expect((await agentApi.injectMessage(input)).code).toBe('RESPONSE_UNCONFIRMED')
    fetcher.mockResolvedValueOnce(Response.json({ success: false, code: 'PAYLOAD_TOO_LARGE' }, { status: 413 }))
    expect((await agentApi.injectMessage(input)).code).toBe('PAYLOAD_TOO_LARGE')
    fetcher.mockResolvedValueOnce(Response.json({ success: true, data: { delivered: false } }, { status: 202 }))
    expect((await appsApi.appChatInject({ ...input, appId: 'person' })).code).toBe('RESPONSE_UNCONFIRMED')
  })

  it.each(['device', 'credential'])('rejects a stale no-turn reply after switching %s and back', async change => {
    setGlobal('window', { Capacitor: { isNativePlatform: () => true } })
    let token = 'first'
    setGlobal('localStorage', { getItem: () => token, setItem: (_key: string, value: string) => { token = value } })
    setServerUrl('https://first.test')
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      if (change === 'device') {
        setServerUrl('https://second.test')
        setServerUrl('https://first.test')
      } else {
        setAuthToken('second')
        setAuthToken('first')
      }
      return Response.json({ success: false, code: 'NO_ACTIVE_TURN', error: 'No turn in progress' })
    })
    expect((await agentApi.injectMessage(input)).code).toBe('RESPONSE_UNCONFIRMED')
  })

  it('does not use a late no-turn reply to start work on a different server', async () => {
    setGlobal('window', { Capacitor: { isNativePlatform: () => true } })
    setServerUrl('https://first.test')
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      setServerUrl('https://second.test')
      return Response.json({ success: false, code: 'NO_ACTIVE_TURN', error: 'No turn in progress' })
    })
    expect(await agentApi.injectMessage(input)).toEqual({ success: false, code: 'RESPONSE_UNCONFIRMED' })
  })

  class Socket {
    static OPEN = 1
    static current: Socket
    readyState = Socket.OPEN
    onopen?: () => void
    onclose?: () => void
    onmessage?: (event: { data: string }) => void
    constructor(readonly url: string) { Socket.current = this }
    close = vi.fn(() => { this.readyState = 3 })
    send = vi.fn()
    authenticate(liveImages?: boolean) {
      this.onmessage?.({ data: JSON.stringify({ type: 'auth:success', payload: { liveImages } }) })
    }
  }

  it('switches mobile devices only after successful login and waits for the new socket’s own support', async () => {
    vi.stubGlobal('WebSocket', Socket)
    const dispatchEvent = vi.fn()
    setGlobal('window', { Capacitor: { isNativePlatform: () => true }, dispatchEvent })
    const storage = new Map<string, string>()
    setGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) })
    const servers = useServerStore.getState()
    const a = servers.addServer({ name: 'First', url: 'https://a.test/', token: 'first' })
    const b = { name: 'Second', url: 'https://b.test/mount', token: 'second' }
    const fetcher = vi.spyOn(globalThis, 'fetch')
    const addition = () => agentApi.injectMessage({ ...input, images })
    const person = () => appsApi.appChatInject({ ...input, appId: 'person', conversationId: 'app-chat:person', images })
    try {
      connectWebSocket()
      const first = Socket.current
      first.authenticate(true)
      subscribeToConversation('only-on-a')
      const controller = new AbortController()
      fetcher.mockResolvedValueOnce(Response.json({ success: false }, { status: 401 }))
      expect((await authApi.login(b.url, 'wrong', controller.signal)).success).toBe(false)
      expect(fetcher).toHaveBeenCalledWith(`${b.url}/api/remote/login`, expect.objectContaining({
        headers: { 'Content-Type': 'application/json' }, credentials: 'omit', body: JSON.stringify({ token: 'wrong' }),
      }))
      expect(dispatchEvent).not.toHaveBeenCalled()
      expect(getRemoteServerUrl()).toBe('https://a.test')
      expect(storage.get('halo_remote_token')).toBe(a.token)
      fetcher.mockResolvedValueOnce(Response.json({ success: true }))
      expect((await addition()).success).toBe(true)
      fetcher.mockResolvedValueOnce(Response.json({ success: true }))
      expect((await authApi.login(b.url, b.token, controller.signal)).success).toBe(true)
      expect(first.close).not.toHaveBeenCalled()
      servers.addServer(b)
      connectWebSocket()
      const second = Socket.current
      expect(first.close).toHaveBeenCalledOnce()
      expect(second.url).toBe('wss://b.test/mount/ws')
      second.readyState = 0
      connectWebSocket()
      expect(Socket.current).toBe(second)
      second.readyState = Socket.OPEN
      second.onopen?.()
      first.authenticate(true)
      first.onclose?.()
      expect((await addition()).error).toBe('Cannot connect to server. Check the address and make sure Halo is running.')
      expect((await person()).success).toBe(false)
      expect(fetcher).toHaveBeenCalledTimes(3)
      second.authenticate(true)
      expect(second.send.mock.calls.map(([data]) => JSON.parse(data))).toEqual([{ type: 'auth', payload: { token: b.token } }])
      fetcher.mockResolvedValueOnce(Response.json({ success: true })).mockResolvedValueOnce(Response.json({ success: true, data: { delivered: true } }))
      expect((await addition()).success).toBe(true)
      expect((await person()).success).toBe(true)
      for (const [url, init] of fetcher.mock.calls.slice(-2)) {
        expect(String(url)).toMatch(/^https:\/\/b\.test\/mount\/api\//)
        expect(init?.headers).toMatchObject({ Authorization: `Bearer ${b.token}` })
        expect(JSON.parse(String(init?.body)).images).toEqual(images)
      }
      servers.addServer(b)
      connectWebSocket()
      forceReconnectWebSocket()
      expect(Socket.current).toBe(second)
      servers.addServer({ ...b, token: 'replacement' })
      connectWebSocket()
      expect(second.close).toHaveBeenCalledOnce()
      expect((await addition()).success).toBe(false)
      Socket.current.authenticate()
      expect((await addition()).error).toContain('Not in this version')
      servers.setActive(a.id)
      connectWebSocket()
      expect(Socket.current.url).toBe('wss://a.test/ws')
      expect((await addition()).success).toBe(false)
    } finally {
      disconnectWebSocket()
      setActiveServerUrl(null)
      useServerStore.setState({ servers: [], activeId: null })
    }
  })

  it('does not send partial input to an older mobile host or reuse another host’s support', async () => {
    vi.stubGlobal('WebSocket', Socket)
    setGlobal('window', { Capacitor: { isNativePlatform: () => true } })
    setGlobal('localStorage', { getItem: () => 'fixture' })
    setServerUrl('https://desktop.test')
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ success: true }))
    const addition = () => agentApi.injectMessage({ ...input, images })
    const person = () => appsApi.appChatInject({ ...input, appId: 'person', conversationId: 'app-chat:person', images })
    try {
      connectWebSocket()
      Socket.current.authenticate()
      expect((await addition()).success).toBe(false)
      expect((await person()).success).toBe(false)
      expect(fetcher).not.toHaveBeenCalled()
      expect((await agentApi.injectMessage(input)).success).toBe(true)
      disconnectWebSocket()
      connectWebSocket()
      Socket.current.authenticate(true)
      expect((await addition()).success).toBe(true)
      fetcher.mockResolvedValueOnce(Response.json({ success: true, data: { delivered: true } }))
      expect((await person()).success).toBe(true)
      expect(fetcher.mock.calls.map(call => JSON.parse(String(call[1]?.body)).images)).toEqual([undefined, images, images])
      setServerUrl('https://other.test')
      expect((await addition()).success).toBe(false)
      expect(fetcher).toHaveBeenCalledTimes(3)
    } finally { disconnectWebSocket() }
  })
})

describe('team addition responses', () => {
  const conversationId = 'app-chat:member:team:team:epoch'
  const input = { appId: 'member', conversationId, message: 'Continue', spaceId: 'space' }
  const unconfirmed = { success: false, code: 'RESPONSE_UNCONFIRMED' }

  afterEach(() => unsubscribeFromConversation(conversationId))

  it.each(['remote_web', 'mobile_app'])('keeps all three %s POSTs unconfirmed on a JSON gateway timeout without replay', async source => {
    setGlobal('window', source === 'mobile_app' ? { Capacitor: { isNativePlatform: () => true } } : {})
    setGlobal('document', { baseURI: 'https://remote.test/' })
    if (source === 'mobile_app') setServerUrl('https://remote.test')
    const fetcher = vi.spyOn(globalThis, 'fetch')
    for (const type of ['application/json', 'application/problem+json']) {
      fetcher.mockImplementation(async () => Response.json({ error: 'timeout' }, { status: 504, headers: { 'Content-Type': type } }))
      expect(await appsApi.appChatInject(input)).toEqual(unconfirmed)
      expect(await appsApi.appChatSend({ ...input, teamContext: { teamId: 'team' } })).toEqual(unconfirmed)
      expect(await appsApi.appChatSend({ ...input, trackInput: true })).toEqual(unconfirmed)
      expect(fetcher.mock.calls.map(([url, init]) => {
        const body = JSON.parse(String(init?.body))
        return [url, init?.method, body.clientSource, body.trackInput]
      })).toEqual([
        ['https://remote.test/api/apps/member/chat/inject', 'POST', source, undefined],
        ['https://remote.test/api/apps/member/chat/send', 'POST', source, undefined],
        ['https://remote.test/api/apps/member/chat/send', 'POST', source, true],
      ])
      fetcher.mockClear()
    }
  })

  it('requires a meaningful result but preserves refusals, delivery decisions and legacy receipts', async () => {
    setGlobal('window', {})
    setGlobal('document', { baseURI: 'https://remote.test/' })
    const fetcher = vi.spyOn(globalThis, 'fetch')
    for (const body of [null, {}, { success: 'false' }, { success: true, data: { delivered: 'false', conversationId: 'other' } }]) {
      fetcher.mockImplementation(async () => Response.json(body))
      expect(await appsApi.appChatInject(input)).toEqual(unconfirmed)
      expect(await appsApi.appChatSend(input)).toEqual(unconfirmed)
    }
    for (const status of [502, 504]) {
      fetcher.mockImplementation(async () => Response.json({ success: false, error: 'Gateway timeout' }, { status }))
      expect(await appsApi.appChatInject(input)).toEqual(unconfirmed)
      expect(await appsApi.appChatSend(input)).toEqual(unconfirmed)
    }
    const rejected = { success: false, error: 'Not locally owned' }
    fetcher.mockImplementation(async () => Response.json(rejected, { status: 403 }))
    expect(await appsApi.appChatInject(input)).toEqual(rejected)
    expect(await appsApi.appChatSend(input)).toEqual(rejected)
    for (const data of [{ delivered: true }, { delivered: false }, { delivered: false, afterTurn: true }]) {
      fetcher.mockResolvedValueOnce(Response.json({ success: true, data }))
      expect(await appsApi.appChatInject(input)).toEqual({ success: true, data })
    }
    for (const data of [{ conversationId }, { conversationId, correlationId: 'queued' }]) {
      fetcher.mockResolvedValueOnce(Response.json({ success: true, data }))
      expect(await appsApi.appChatSend({ ...input, trackInput: true })).toEqual({ success: true, data })
    }
  })
})

describe('HTTP error responses', () => {
  it('distinguishes missing POST responses from explicit refusals', async () => {
    setGlobal('window', {})
    setGlobal('document', { baseURI: 'http://remote.test/' })
    const fetcher = vi.fn().mockRejectedValueOnce(new TypeError('Disconnected'))
      .mockResolvedValueOnce(new Response('Gateway error', { status: 502 }))
      .mockResolvedValueOnce(Response.json({ success: false, error: 'Rejected' }, { status: 400 }))
    vi.stubGlobal('fetch', fetcher)
    const send = () => httpRequest('POST', '/api/apps/a/chat/inject', {})
    expect(await send()).toMatchObject({ success: false, code: 'RESPONSE_UNCONFIRMED' })
    expect(await send()).toMatchObject({ success: false, code: 'RESPONSE_UNCONFIRMED' })
    expect(await send()).toEqual({ success: false, error: 'Rejected' })
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it.each(['text/html', 'application/json'])('reports a %s chat 413 without mistaking HTML for JSON', async contentType => {
    setGlobal('window', {})
    setGlobal('document', { baseURI: 'http://remote.test/' })
    const response = new Response(contentType === 'text/html' ? '<html>Too large</html>' : '{"success":false,"code":"PAYLOAD_TOO_LARGE"}', {
      status: 413, headers: { 'Content-Type': contentType },
    })
    const json = vi.spyOn(response, 'json')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
    expect(await httpRequest('POST', '/api/agent/message', { images: [] })).toEqual({
      success: false, code: 'PAYLOAD_TOO_LARGE',
      error: 'Request is too large. Reduce the attachment size or shorten the text.',
    })
    expect(json).toHaveBeenCalledTimes(contentType === 'application/json' ? 1 : 0)
  })

  it('preserves other endpoints’ structured 413 errors', async () => {
    setGlobal('window', {})
    setGlobal('document', { baseURI: 'http://remote.test/' })
    const body = { success: false, code: 'TOO_LARGE', error: 'File too large' }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status: 413 })))
    expect(await httpRequest('POST', '/api/other-import', {})).toEqual(body)
  })

  it('preserves successful responses and other JSON errors', async () => {
    setGlobal('window', {})
    setGlobal('document', { baseURI: 'http://remote.test/' })
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ success: true, data: { sent: true } }))
      .mockResolvedValueOnce(Response.json({ success: false, code: 'INVALID_JSON', error: 'Invalid JSON request body' }, { status: 400 }))
    vi.stubGlobal('fetch', fetch)
    expect(await httpRequest('POST', '/api/agent/message', { message: 'hello' })).toEqual({ success: true, data: { sent: true } })
    expect(await httpRequest('POST', '/api/agent/message', {})).toEqual({ success: false, code: 'INVALID_JSON', error: 'Invalid JSON request body' })
  })
})

describe('HTTP response validation', () => {
  function prepare(response: Response) {
    setGlobal('window', {})
    setGlobal('document', { baseURI: 'https://host.example.com/mounted/' })
    const fetcher = vi.fn().mockResolvedValue(response)
    vi.stubGlobal('fetch', fetcher)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    return fetcher
  }

  it.each([200, 404, 502])('reports HTML at HTTP %s without parsing or exposing its body', async status => {
    const response = new Response('<!DOCTYPE html><body>private-page-content</body>', {
      status, headers: { 'content-type': 'text/html; charset=utf-8' },
    })
    const parser = vi.spyOn(response, 'json')
    prepare(response)
    const result = await httpRequest('GET', '/api/store/apps?search=private-query')
    expect(result.success).toBe(false)
    expect(result.error).toContain(`non-JSON response (HTTP ${status})`)
    expect(result.error).not.toContain('private-page-content')
    expect(parser).not.toHaveBeenCalled()
    // The warning names the endpoint but not its query string.
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('GET /api/store/apps - expected JSON, received text/html'))
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('private-query'))
  })

  it('reports a response without a content type', async () => {
    prepare(new Response(null, { status: 204 }))
    expect((await httpRequest('DELETE', '/api/example')).error).toContain('non-JSON response (HTTP 204)')
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('received no content type'))
  })

  it.each(['application/json; charset=utf-8', 'application/problem+json'])('preserves JSON responses with content type %s', async contentType => {
    const value = { success: false, error: 'App not found' }
    const fetcher = prepare(new Response(JSON.stringify(value), { status: 404, headers: { 'content-type': contentType } }))
    expect(await httpRequest('GET', '/api/store/apps?search=x')).toEqual(value)
    expect(fetcher).toHaveBeenCalledWith('https://host.example.com/mounted/api/store/apps?search=x', expect.any(Object))
  })

  it.each(['server', 'credential'])('does not sign out the new connection after a %s change', async change => {
    const fetcher = prepare(new Response())
    const reload = vi.fn()
    const removeItem = vi.fn()
    let token = 'first'
    setGlobal('window', { location: { reload } })
    setGlobal('localStorage', { getItem: () => token, removeItem })
    let finish!: (response: Response) => void
    fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const previous = httpRequest('GET', '/api/system/runtime')
    if (change === 'server') setGlobal('document', { baseURI: 'https://second.example.com/' })
    else token = 'second'
    finish(new Response(null, { status: 401 }))
    expect((await previous).success).toBe(false)
    expect(removeItem).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('still handles unauthorized responses before content-type validation', async () => {
    prepare(new Response('Unauthorized', { status: 401 }))
    const reload = vi.fn()
    const removeItem = vi.fn()
    setGlobal('window', { location: { reload } })
    setGlobal('localStorage', { getItem: () => null, removeItem })
    expect(await httpRequest('GET', '/api/store/apps')).toEqual({ success: false, error: 'Token expired, please login again' })
    expect(reload).toHaveBeenCalledOnce()
    expect(removeItem).toHaveBeenCalledWith('halo_remote_token')
  })
})
