/**
 * Transport Layer - Abstracts IPC vs HTTP communication
 *
 * Three modes:
 * 1. Electron  — window.halo exists → IPC
 * 2. Capacitor — Capacitor.isNativePlatform() → HTTP to user-configured server
 * 3. Remote    — neither → HTTP to window.location.origin
 */

import { ENTERPRISE_IDENTITY_CHANGED_EVENT } from '../../shared/rpc/contracts/enterprise-identity.contract'
import { CLI_TOOLS_CHANGED_EVENT } from '../../shared/rpc/contracts/cli-tools.contract'
import i18n from '../i18n'
import { relayManageUrl } from './device-directory.api'

// ---------------------------------------------------------------------------
// Platform detection
// ---------------------------------------------------------------------------

/** Detect if running in Electron (has window.halo via preload) */
export function isElectron(): boolean {
  return typeof window !== 'undefined' && 'halo' in window
}

/** Detect if running inside a Capacitor native shell */
export function isCapacitor(): boolean {
  // Compile-time flag set by vite.config.mobile.ts (most reliable)
  if (typeof __CAPACITOR__ !== 'undefined' && __CAPACITOR__) return true
  // Runtime detection via Capacitor bridge injection
  if (typeof window === 'undefined') return false
  try {
    const cap = (window as any).Capacitor
    return cap?.isNativePlatform?.() === true
  } catch {
    return false
  }
}

// Declare compile-time global
declare const __CAPACITOR__: boolean | undefined

/** Detect if running as remote web client (browser tab) */
export function isRemoteClient(): boolean {
  return !isElectron() && !isCapacitor()
}

/** Directory discovery alone never opts a provider into official browser credentials. */
export function hasDeviceDirectory(): boolean {
  return isRemoteClient() && typeof document !== 'undefined' && !!document.querySelector?.('meta[name="halo-device-directory-v1"]')
}
export function isRelayAppShell(): boolean {
  return hasDeviceDirectory() && !!document.querySelector('meta[name="halo-binding"]')
}

// ---------------------------------------------------------------------------
// Server URL management (Capacitor mode)
//
// _activeServerUrl is set by server.store via setActiveServerUrl() whenever
// the active server changes (hydrate / setActive / addServer / clearActive).
// A temporary URL override is distinct from the saved device. Login itself
// checks a candidate address without changing either.
// ---------------------------------------------------------------------------

/** Active server URL pushed from server.store (one-way: store → transport) */
let _activeServerUrl: string | null = null

let _pendingServerUrl: string | null = null
// A reply from A is stale even after a quick A → B → A switch.
let connectionRevision = 0
const serverUrlListeners = new Set<() => void>()

export function onServerUrlChange(listener: () => void): () => void {
  serverUrlListeners.add(listener)
  return () => { serverUrlListeners.delete(listener) }
}

function notifyServerUrlChange(previous: string | null): void {
  if (previous === getServerUrl()) return
  connectionRevision++
  serverUrlListeners.forEach(listener => listener())
}

/**
 * Called by server.store whenever the active server changes.
 * This is the ONLY way transport learns about the active server URL.
 */
export function setActiveServerUrl(url: string | null): void {
  // Strip trailing slashes the same way setServerUrl does. A stored URL like
  // "http://host:3456/" would otherwise build the socket path "//ws", which the
  // server's exact `path: '/ws'` match rejects; HTTP tolerates the duplicate
  // slash, so only the WebSocket fails.
  const previous = getServerUrl()
  _activeServerUrl = url ? url.replace(/\/+$/, '') : null
  notifyServerUrlChange(previous)
  console.log(`[Transport] Active server URL: ${_activeServerUrl ?? 'none'}`)
}

/**
 * Set a temporary server URL.
 * Overrides _activeServerUrl until clearPendingServerUrl() is called.
 */
export function setServerUrl(url: string): void {
  const normalized = url.replace(/\/+$/, '')
  console.log(`[Transport] Pending server URL: ${normalized}`)
  const previous = getServerUrl()
  _pendingServerUrl = normalized
  notifyServerUrlChange(previous)
}

/**
 * Read the active server URL.
 * Priority: pending URL (during connect flow) > active server URL
 */
export function getServerUrl(): string | null {
  return _pendingServerUrl ?? _activeServerUrl
}

/**
 * Returns the active server URL (after hydration by server.store).
 * Hydration must be triggered by the caller (App.tsx) before this is called.
 */
export function restoreServerUrl(): string | null {
  return _activeServerUrl
}

/** Clear pending server URL (e.g. when cancelling connect flow). */
export function clearServerUrl(): void {
  console.log('[Transport] Pending server URL cleared')
  clearPendingServerUrl()
}

/** Clear pending URL after it has been persisted to the store. */
export function clearPendingServerUrl(): void {
  const previous = getServerUrl()
  _pendingServerUrl = null
  notifyServerUrlChange(previous)
}

// ---------------------------------------------------------------------------
// Server URL resolution
// ---------------------------------------------------------------------------

/**
 * Get the base URL for HTTP requests.
 * - Capacitor: user-configured server address
 * - Remote: current browser origin
 * - Electron: not used (IPC)
 */
export function getRemoteServerUrl(): string {
  if (isCapacitor()) {
    const url = getServerUrl()
    if (!url) {
      console.warn('[Transport] Capacitor mode but no server URL configured')
      return ''
    }
    return url
  }
  // Remote: derive the base from the directory the app is served from, so a
  // reverse-proxy path prefix (e.g. WFaaS serves the app under /fc-xxx/) is
  // preserved on API and WebSocket requests — origin alone would drop it.
  // SPA assets are already relative to this base; new URL('.', …) yields the
  // mount directory, and we strip the trailing slash so `${base}${path}`
  // (path begins with '/') composes correctly.
  return new URL('.', document.baseURI).href.replace(/\/$/, '')
}

// ---------------------------------------------------------------------------
// Auth token management
// ---------------------------------------------------------------------------

/** Get stored auth token */
export function getAuthToken(): string | null {
  try {
    if (isRelayAppShell()) {
      // Non-secret document marker only. The actual grant is HttpOnly.
      return document.querySelector<HTMLMetaElement>('meta[name="halo-session"]')?.content || null
    }
    return localStorage.getItem('halo_remote_token')
  } catch {
    return null
  }
}

/** Set auth token */
export function setAuthToken(token: string): void {
  try {
    if (isRelayAppShell()) return
    if (token !== getAuthToken()) connectionRevision++
    localStorage.setItem('halo_remote_token', token)
  } catch {
    console.warn('[Transport] Could not save the remote access credential')
  }
}

/** Clear auth token */
export function clearAuthToken(): void {
  connectionRevision++
  try {
    if (isRelayAppShell()) document.querySelector('meta[name="halo-session"]')?.remove()
    localStorage.removeItem('halo_remote_token')
  } catch {
    console.warn('[Transport] Could not clear the remote access credential')
  }
}

// ---------------------------------------------------------------------------
// HTTP Transport
// ---------------------------------------------------------------------------

/**
 * HTTP Transport - Makes API calls to remote server.
 * Used by both Capacitor and Remote browser modes.
 */
export async function httpRequest<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
  path: string,
  body?: Record<string, unknown>,
  confirmsSuccess?: (data: T | undefined) => boolean
): Promise<{ success: boolean; data?: T; error?: string; code?: string }> {
  const revision = connectionRevision
  const token = getAuthToken()
  const baseUrl = getRemoteServerUrl()
  const isCurrent = () => revision === connectionRevision && baseUrl === getRemoteServerUrl() && token === getAuthToken()

  if (!baseUrl) {
    return { success: false, error: 'Server URL not configured' }
  }

  if (isRelayAppShell() && !token && path !== '/api/remote/login') {
    return { success: false, error: 'Device not authorized' }
  }
  const url = `${baseUrl}${path}`

  try {
    const response = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(isRelayAppShell() && path === '/api/remote/login' ? {
          'X-Halo-Binding': document.querySelector<HTMLMetaElement>('meta[name="halo-binding"]')?.content ?? ''
        } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    })

    // Handle 401 - token expired or invalid
    if (response.status === 401) {
      console.warn(`[HTTP] ${method} ${path.split('?')[0]} - 401 Unauthorized`)
      if (!token && isRelayAppShell()) {
        // Let the access gate render its localized invalid-code message.
        if (method === 'POST' && path === '/api/remote/login') return { success: false }
        return { success: false, error: 'Unauthorized' }
      }
      // A request from the last connection cannot sign out the current one.
      if (!isCurrent()) return confirmsSuccess ? { success: false, code: 'RESPONSE_UNCONFIRMED' } : { success: false, error: 'Unauthorized' }
      clearAuthToken()

      if (isCapacitor()) {
        // In Capacitor: dispatch DOM event so App.tsx can navigate to ServerConnect
        // Do NOT reload — there is no server-rendered login page
        window.dispatchEvent(new CustomEvent('halo:auth-expired'))
      } else if (isRelayAppShell()) {
        // The relay owns this page even when the app has not mounted yet.
        window.location.replace(relayManageUrl())
      } else {
        // Remote browser: reload → server shows login page
        document.cookie = 'halo_authenticated=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/;'
        window.location.reload()
      }

      return { success: false, error: 'Token expired, please login again' }
    }

    // Proxies can also return an HTML 413; preserve domain JSON errors when supplied.
    if (response.status === 413) {
      console.warn(`[HTTP] ${method} ${path} - 413 Payload Too Large`)
      const data = response.headers.get('content-type')?.includes('application/json')
        ? await response.json().catch(() => null)
        : null
      if (confirmsSuccess && (!isCurrent() || data?.code === 'NO_ACTIVE_TURN')) {
        return { success: false, code: 'RESPONSE_UNCONFIRMED' }
      }
      if (data?.success === false && data.code !== 'PAYLOAD_TOO_LARGE') return data
      return {
        success: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: i18n.t('Request is too large. Reduce the attachment size or shorten the text.'),
      }
    }

    // A proxy or SPA fallback can answer an API path with HTML. Parsing that as
    // JSON throws a SyntaxError that says nothing about the cause.
    const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? ''
    if (contentType !== 'application/json' && !/^application\/[^\s/;]+\+json$/.test(contentType)) {
      console.warn(`[HTTP] ${method} ${path.split('?')[0]} - expected JSON, received ${contentType || 'no content type'} (HTTP ${response.status})`)
      return {
        success: false,
        ...(method === 'POST' ? { code: 'RESPONSE_UNCONFIRMED' } : {}),
        error: i18n.t('The server returned a non-JSON response (HTTP {{status}}). Check the server deployment and reverse proxy configuration.', { status: response.status }),
      }
    }

    const data = await response.json()

    // A gateway can answer with JSON even when the host's reply was lost.
    if (confirmsSuccess) {
      const ordinaryReply = response.status === 200 && !response.redirected
      const rejected = data?.success === false && typeof data.error === 'string' && data.error.trim()
      // Only the host's ordinary refusal can authorize a second send.
      const confirmed = data?.code === 'NO_ACTIVE_TURN'
        ? ordinaryReply && rejected && data.data === undefined
        : rejected ? response.status !== 502 && response.status !== 504
          : ordinaryReply && data?.success === true && confirmsSuccess(data.data)
      if (!isCurrent() || !confirmed) {
        console.warn(`[HTTP] ${method} ${path.split('?')[0]} - no confirmed result (HTTP ${response.status})`)
        return { success: false, code: 'RESPONSE_UNCONFIRMED' }
      }
    }

    if (!response.ok) {
      console.warn(`[HTTP] ${method} ${path} - error:`, data.error)
    }

    return data
  } catch (error) {
    console.error(`[HTTP] ${method} ${path} - exception:`, error)
    return {
      success: false,
      ...(method === 'POST' ? { code: 'RESPONSE_UNCONFIRMED' } : {}),
      error: error instanceof Error ? error.message : 'Network error'
    }
  }
}

// ---------------------------------------------------------------------------
// WebSocket with exponential backoff
// ---------------------------------------------------------------------------

let wsConnection: WebSocket | null = null
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null
let wsReconnectAttempt = 0
let sessionProbe: AbortController | null = null
const WS_BACKOFF_BASE_MS = 1000
const WS_BACKOFF_MAX_MS = 30000
const wsEventListeners = new Map<string, Set<(data: unknown) => void>>()

/** Track subscribed conversationIds so we can re-subscribe after reconnect */
const _subscribedConversations = new Set<string>()

/** WebSocket connection state event (for UI reconnection banner) */
export type WsConnectionState = 'connected' | 'disconnected' | 'connecting'

const wsStateListeners = new Set<(state: WsConnectionState) => void>()
let wsBrowserLive = false
let wsBrowserCredentials = false
let wsIdentity: { baseUrl: string; token: string } | undefined
let wsLiveImages = false
let authenticatedSocket: WebSocket | null = null
const wsAuthenticatedListeners = new Set<(isCurrent: () => boolean) => void>()

/** A session snapshot predating a connection change must not overwrite a new live turn. */
export function captureConnection(): () => boolean {
  const revision = connectionRevision
  const socket = wsConnection
  return () => revision === connectionRevision && socket === wsConnection
}

/** A separately installed mobile client can outlive its host's chat protocol. */
export function liveImageRefusal(): { success: false; error: string } | undefined {
  if (!isCapacitor()) return
  const connected = wsConnection && wsConnection === authenticatedSocket && wsConnection.readyState === WebSocket.OPEN
    && wsIdentity && wsIdentity.baseUrl === getServerUrl() && wsIdentity.token === getAuthToken()
  if (connected && wsLiveImages) return
  console.warn('[Transport] Live image addition withheld: host support not confirmed')
  const error = connected
    ? i18n.t('Not in this version: {{criterion}}', { criterion: `${i18n.t('Add to queue')} (${i18n.t('Image input')})` })
    : i18n.t('Cannot connect to server. Check the address and make sure Halo is running.')
  return { success: false, error }
}

export function supportsBrowserLive(): boolean {
  return wsBrowserLive
}

export function supportsBrowserCredentials(): boolean {
  return wsBrowserCredentials
}

/** Recover missed data only when the new socket can already receive live events. */
export function onWsAuthenticated(callback: (isCurrent: () => boolean) => void): () => void {
  wsAuthenticatedListeners.add(callback)
  if (authenticatedSocket && wsConnection === authenticatedSocket) notifyWsAuthenticated(authenticatedSocket, callback)
  return () => { wsAuthenticatedListeners.delete(callback) }
}

function notifyWsAuthenticated(socket: WebSocket, callback: (isCurrent: () => boolean) => void): void {
  try {
    callback(() => socket === wsConnection && socket === authenticatedSocket)
  } catch (error) {
    console.warn('[WS] Authenticated connection listener failed', error)
  }
}

/** Subscribe to WebSocket connection state changes */
export function onWsStateChange(cb: (state: WsConnectionState) => void): () => void {
  wsStateListeners.add(cb)
  return () => { wsStateListeners.delete(cb) }
}

function emitWsState(state: WsConnectionState) {
  for (const cb of wsStateListeners) {
    try { cb(state) } catch { /* ignore */ }
  }
}

let ticketRequest: AbortController | null = null

export function connectWebSocket(): void {
  if (isElectron() || ticketRequest) return
  const token = getAuthToken()
  if (!token) {
    console.warn('[WS] No auth token, cannot connect')
    return
  }

  const baseUrl = getRemoteServerUrl()
  if (!baseUrl) {
    console.warn('[WS] No server URL configured, cannot connect')
    return
  }

  if (wsIdentity && (wsIdentity.baseUrl !== baseUrl || wsIdentity.token !== token)) {
    disconnectWebSocket()
  } else if (wsConnection && wsConnection.readyState <= WebSocket.OPEN) return

  if (!isRelayAppShell()) return openSocket(baseUrl, token)
  const pending = ticketRequest = new AbortController()
  const timeout = setTimeout(() => pending.abort(), 10000)
  emitWsState('connecting')
  void fetch(`${baseUrl}/api/relay/ws-ticket`, {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: pending.signal,
    headers: { Authorization: `Bearer ${token}` }
  }).then(async res => {
    if (ticketRequest !== pending || token !== getAuthToken()) return
    if (res.status === 401) return window.location.replace(relayManageUrl())
    if (!res.ok) throw Error('Ticket unavailable')
    const { ticket } = await res.json()
    if (!/^[a-f0-9]{64}$/.test(ticket)) throw Error('Invalid ticket')
    if (ticketRequest === pending && token === getAuthToken()) openSocket(baseUrl, token, ticket)
  }).catch(() => {
    if (ticketRequest !== pending) return
    emitWsState('disconnected')
    wsReconnectTimer = setTimeout(connectWebSocket, Math.min(WS_BACKOFF_BASE_MS * 2 ** wsReconnectAttempt++, WS_BACKOFF_MAX_MS))
  }).finally(() => {
    clearTimeout(timeout)
    if (ticketRequest === pending) ticketRequest = null
  })
}

function openSocket(baseUrl: string, token: string, ticket?: string): void {
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/ws`
  console.log(`[WS] Connecting to: ${wsUrl} (attempt: ${wsReconnectAttempt})`)
  wsBrowserLive = false
  wsBrowserCredentials = false
  const connection = new WebSocket(ticket ? `${wsUrl}?ticket=${ticket}` : wsUrl)
  wsIdentity = { baseUrl, token }
  wsConnection = connection
  emitWsState('connecting')

  connection.onopen = () => {
    if (wsConnection === connection) connection.send(JSON.stringify({ type: 'auth', payload: { token } }))
  }

  connection.onmessage = (event) => {
    if (wsConnection !== connection) return
    try {
      const message = JSON.parse(event.data)

      if (message.type === 'auth:success') {
        console.log('[WS] Authenticated')
        wsReconnectAttempt = 0
        sessionProbe?.abort()
        sessionProbe = null
        wsLiveImages = message.payload?.liveImages === true
        wsBrowserLive = message.payload?.browserLive === true
        // Older servers advertised both capabilities through browserLive.
        wsBrowserCredentials = wsBrowserLive && (message.payload?.browserCredentials ?? true) === true
        for (const convId of _subscribedConversations) {
          connection.send(JSON.stringify({ type: 'subscribe', payload: { conversationId: convId } }))
        }
        emitWsState('connected')
        if (authenticatedSocket !== connection) {
          authenticatedSocket = connection
          for (const listener of wsAuthenticatedListeners) notifyWsAuthenticated(connection, listener)
        }

        if (isCapacitor()) {
          import('./foreground-service').then(({ startForegroundService }) => {
            if (wsConnection === connection) startForegroundService('Halo', 'Connected to desktop')
          }).catch(() => { /* plugin not available */ })
        }
        return
      }

      if (message.type === 'event') {
        const listeners = wsEventListeners.get(message.channel)
        if (listeners) for (const callback of listeners) callback(message.data)
      }
    } catch (error) {
      console.error('[WS] Failed to parse message:', error)
    }
  }

  connection.onclose = (event) => {
    if (authenticatedSocket === connection) authenticatedSocket = null
    if (wsConnection !== connection) return
    console.log('[WS] Disconnected')
    wsConnection = null
    wsBrowserLive = false
    wsBrowserCredentials = false
    emitWsState('disconnected')

    if (isRelayAppShell() && token === getAuthToken()) {
      const expire = () => {
        if (token !== getAuthToken() || wsConnection) return
        clearAuthToken()
        window.location.replace(relayManageUrl())
      }
      if (event.code === 4001) return expire()
      // Suspended tabs and failed handshakes can miss the unbind frame.
      // A network error alone must not revoke access; 1001 means the desktop went offline.
      if (event.code !== 1001 && event.code !== 1013 && !sessionProbe && navigator.onLine !== false) {
        const probe = new AbortController()
        sessionProbe = probe
        const timeout = setTimeout(() => probe.abort(), 5000)
        void fetch(`${baseUrl}/api/relay/session`, { cache: 'no-store', redirect: 'error', signal: probe.signal })
          .then(async response => {
            if (!response.ok) return
            const state = await response.json()
            if (sessionProbe === probe && typeof state.document === 'string' && state.document !== token) expire()
          }).catch(() => {}).finally(() => {
            clearTimeout(timeout)
            if (sessionProbe === probe) sessionProbe = null
          })
      }
    }
    if (!isElectron() && getAuthToken()) {
      wsReconnectAttempt++
      const delay = Math.min(
        WS_BACKOFF_BASE_MS * Math.pow(2, wsReconnectAttempt - 1),
        WS_BACKOFF_MAX_MS
      )
      console.log(`[WS] Reconnecting in ${delay}ms (attempt: ${wsReconnectAttempt})`)
      wsReconnectTimer = setTimeout(connectWebSocket, delay)
    }
  }

  connection.onerror = (error) => {
    if (wsConnection === connection) console.error('[WS] Error:', error)
  }
}

export function disconnectWebSocket(): void {
  ticketRequest?.abort()
  ticketRequest = null
  sessionProbe?.abort()
  sessionProbe = null
  wsReconnectAttempt = 0
  _subscribedConversations.clear()

  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer)
    wsReconnectTimer = null
  }

  const connection = wsConnection
  wsConnection = null
  wsIdentity = undefined
  authenticatedSocket = null
  wsLiveImages = false
  wsBrowserLive = false
  wsBrowserCredentials = false
  connection?.close()
  emitWsState('disconnected')

  // Stop foreground service when intentionally disconnecting (Capacitor only)
  if (isCapacitor()) {
    import('./foreground-service').then(({ stopForegroundService }) => {
      stopForegroundService()
    }).catch(() => { /* plugin not available */ })
  }
}

export function subscribeToConversation(conversationId: string): void {
  // Always track locally so we can re-subscribe after reconnect
  _subscribedConversations.add(conversationId)

  if (wsConnection?.readyState === WebSocket.OPEN) {
    wsConnection.send(
      JSON.stringify({
        type: 'subscribe',
        payload: { conversationId }
      })
    )
  }
}

export function unsubscribeFromConversation(conversationId: string): void {
  _subscribedConversations.delete(conversationId)

  if (wsConnection?.readyState === WebSocket.OPEN) {
    wsConnection.send(
      JSON.stringify({
        type: 'unsubscribe',
        payload: { conversationId }
      })
    )
  }
}

/**
 * Send a raw message over the active WebSocket (remote/Capacitor only).
 * Returns true if the message was sent. Used for low-latency terminal input so
 * remote keyboard takeover does not incur an HTTP round-trip per keystroke.
 */
export function sendWsMessage(type: string, payload: unknown): boolean {
  if (wsConnection?.readyState === WebSocket.OPEN) {
    wsConnection.send(JSON.stringify({ type, payload }))
    return true
  }
  return false
}

/**
 * Force immediate WebSocket reconnection (skip backoff timer).
 * Used when the app returns to foreground and needs to recover immediately.
 */
export function forceReconnectWebSocket(): void {
  if (isElectron()) return
  // Clear any pending backoff timer
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer)
    wsReconnectTimer = null
  }

  // Reset backoff counter for immediate reconnect
  wsReconnectAttempt = 0
  connectWebSocket()
}

// ---------------------------------------------------------------------------
// Event listener registry
// ---------------------------------------------------------------------------

/**
 * Register event listener (works for IPC, WebSocket, or Capacitor WS)
 */
// Generic in the payload so a slice can declare the shape its consumers get
// (see artifactApi.onArtifactChangedBatch) instead of casting at the call site; the
// channel is stringly-typed either way, so `T` is the declaration, not a proof.
export function onEvent<T = unknown>(channel: string, callback: (data: T) => void): () => void {
  const listener = callback as (data: unknown) => void
  if (isElectron()) {
    // Use IPC in Electron
    const methodMap: Record<string, keyof typeof window.halo> = {
      'agent:message': 'onAgentMessage',
      'agent:input-arrived': 'onAgentInputArrived',
      'agent:input-stopped': 'onAgentInputStopped',
      'agent:tool-call': 'onAgentToolCall',
      'agent:tool-result': 'onAgentToolResult',
      'agent:error': 'onAgentError',
      'agent:complete': 'onAgentComplete',
      'agent:thought': 'onAgentThought',
      'agent:thought-delta': 'onAgentThoughtDelta',
      'agent:mcp-status': 'onAgentMcpStatus',
      'agent:compact': 'onAgentCompact',
      'agent:ask-question': 'onAgentAskQuestion',
      'agent:session-info': 'onAgentSessionInfo',
      'agent:turn-start': 'onAgentTurnStart',
      'agent:goal-updated': 'onAgentGoalUpdated',
      'agent:api-retry': 'onAgentApiRetry',
      'toolsets:changed': 'onToolsetsChanged',
      'toolsets:requested': 'onToolsetsRequested',
      'terminal:data': 'onTerminalData',
      'terminal:lifecycle': 'onTerminalLifecycle',
      'remote:status-change': 'onRemoteStatusChange',
      'remote:client-count': 'onRemoteClientCount',
      'credential:decrypt-failed': 'onCredentialDecryptFailed',
      'ai-sources:catalog-changed': 'onModelCatalogChanged',
      [ENTERPRISE_IDENTITY_CHANGED_EVENT]: 'onEnterpriseIdentityChanged',
      [CLI_TOOLS_CHANGED_EVENT]: 'onCliToolsChanged',
      'subagent-models:changed': 'onSubagentModelsChanged',
      'ai-sources:group-route': 'onAIGroupRoute',
      'browser:state-change': 'onBrowserStateChange',
      'browser:page-gone': 'onBrowserPageGone',
      'browser:tab-opened': 'onBrowserTabOpened',
      'browser:zoom-changed': 'onBrowserZoomChanged',
      'canvas:tab-action': 'onCanvasTabAction',
      'canvas:show-request': 'onCanvasShowRequest',
      'ai-browser:active-view-changed': 'onAIBrowserActiveViewChanged',
      'ai-browser:page-opened': 'onAIBrowserPageOpened',
      'ai-browser:view-gone': 'onAIBrowserViewGone',
      'ai-browser:conversation-released': 'onAIBrowserConversationReleased',
      'ai-browser:operating': 'onAIBrowserOperating',
      'artifact:tree-update': 'onArtifactTreeUpdate',
      'artifact:changed-batch': 'onArtifactChangedBatch',
      'perf:snapshot': 'onPerfSnapshot',
      'perf:warning': 'onPerfWarning',
      'app:chat-receipt': 'onAppChatReceipt',
      'app:status_changed': 'onAppStatusChanged',
      'app:list_changed': 'onAppListChanged',
      'app:activity_entry:new': 'onAppActivityEntry',
      'app:escalation:new': 'onAppEscalation',
      'app:escalation:resolved': 'onAppEscalationResolved',
      'app:navigate': 'onAppNavigate',
      'app:im-session-updated': 'onImSessionUpdated',
      'im-channels:instance-updated': 'onImChannelInstanceUpdated',
      'team:updated': 'onTeamUpdated',
      'team:blackboard': 'onTeamBlackboard',
      'team:message': 'onTeamMessage',
      'team:presence': 'onTeamPresence',
      'team:office-status': 'onTeamOfficeStatus',
      'team:invite-link': 'onTeamInviteLink',
      'team:member-history': 'onTeamMemberHistory',
      'notification:toast': 'onNotificationToast',
      'app:memory-pressure': 'onMemoryPressure',
      'tlon:stats-updated': 'onTlonStatsUpdated',
      'tlon:ingest-progress': 'onTlonIngestProgress',
      'store:sync-status-changed': 'onStoreSyncStatusChanged',
      'store:upgrade-available': 'onStoreUpgradeAvailable',
      'task:state_changed': 'onTaskStateChanged',
    }

    const method = methodMap[channel]
    if (method && typeof window.halo[method] === 'function') {
      return (window.halo[method] as (cb: (data: unknown) => void) => () => void)(listener)
    }

    return () => {}
  } else {
    // Use WebSocket in remote / Capacitor mode
    if (!wsEventListeners.has(channel)) {
      wsEventListeners.set(channel, new Set())
    }
    wsEventListeners.get(channel)!.add(listener)

    return () => {
      wsEventListeners.get(channel)?.delete(listener)
    }
  }
}
