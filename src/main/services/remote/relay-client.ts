/**
 * Relay client — the desktop leg of the reverse tunnel (halo-relay
 * PROTOCOL.md: desktop enrollment and tunnel frames).
 *
 * Dials the relay over an outbound WebSocket and serves whatever the relay
 * forwards from the phone browser against the local Remote Access server
 * (127.0.0.1:<remoteAccess.port>): plain HTTP (`req`/`res`) and tunneled
 * WebSockets (`wsc`/`wsopen`/`wsdata`/`wsclose`).
 *
 * Pairing (first run, or after the token was invalidated): ask the relay for
 * a 6-digit code, display it in desktop settings, poll until the phone
 * user paired, then persist the minted token (envelope-encrypted at rest by
 * saveConfig's write path) and reconnect.
 *
 * An empty relay.serverUrl disables this client. The application owns deviceId.
 */

import os from 'os'
import { attachRelaySigningKey } from '../../foundation/relay-session'
import WebSocket from 'ws'
import { randomUUID } from 'node:crypto'
import { getConfig, isConfigUnreadable, saveConfig } from '../../foundation/config.service'

const PROTOCOL_VERSION = 1
const MAX_FRAME_BYTES = 8 * 1024 * 1024
/** In-flight req cap per session; tests import this to avoid hardcoding. */
export const MAX_INFLIGHT = 96
const MAX_TUNNELED_WS = 8
const PING_INTERVAL_MS = 30_000
const CLAIM_POLL_MS = 2_000
const CLAIM_TIMEOUT_MS = 5 * 60_000
const BACKOFF_MIN_MS = 1_000
const BACKOFF_MAX_MS = 30_000
const REQUEST_TIMEOUT_MS = 25_000
// The relay fails a tunneled request to the browser after 20s
// (roundTripTimeout); serving past that only holds an in-flight slot.

const TAG = '[Relay]'

// ---------------------------------------------------------------------------
// Pairing state — surfaced to the UI (settings page shows the live code).
// ---------------------------------------------------------------------------

export interface RelayPairingState {
  name: string
  code: string
  /** Epoch ms when the code expires server-side. */
  expiresAt: number
}

let pairingState: RelayPairingState | null = null
let relayError: string | null = null
export function getRelayError(): string | null { return relayError }
const configError = 'Cannot read or save the device identity. Check the desktop configuration and folder permissions, then retry.'
const boundError = 'This device is already paired but cannot connect. Remove the incomplete pairing in device management, then enable the tunnel again.'
const refusedError = 'Pairing was refused. Check the relay address and version, then retry.'
let pairingListener: ((s: RelayPairingState | null) => void) | null = null

// Tunnel connection state — surfaced so the UI can show "relay connected
// as <name>" instead of nothing at all when the device is already paired.
let connectionListener: ((connected: boolean, name: string | null) => void) | null = null

export function onRelayConnectionChange(
  cb: (connected: boolean, name: string | null) => void
): void {
  connectionListener = cb
}

function notifyConnection(connected: boolean, name: string | null): void {
  try {
    connectionListener?.(connected, name)
  } catch (err) {
    console.error(TAG, 'connection listener failed:', err)
  }
}

export function getRelayPairingState(): RelayPairingState | null {
  return pairingState
}

export function onRelayPairingChange(cb: (s: RelayPairingState | null) => void): void {
  pairingListener = cb
}

/** Set/clear the pairing state and notify the listener (never throws). */
function setPairingState(s: RelayPairingState | null): void {
  pairingState = s
  try {
    pairingListener?.(s)
  } catch (err) {
    console.error(TAG, 'pairing listener failed:', err)
  }
}

interface Frame {
  t: string
  v?: number
  id?: string
  code?: string
  msg?: string
  m?: string
  p?: string
  h?: Record<string, string>
  b64?: string
  s?: number
  cid?: string
  close?: number
  deviceId?: string
}

// Hop-by-hop / transport-owned headers that must not be replayed on the
// local leg in either direction.
const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length', // fetch recomputes it from the body
])

interface TunneledWS {
  ws: WebSocket
  closed: boolean
  /**
   * Frames received before the local handshake completed. The browser's
   * first message (WS auth) routinely arrives while the local dial is still
   * CONNECTING; queue and flush on open instead of failing the tunnel.
   */
  pending: Buffer[]
}

let generation = 0 // bumped by stop(); loops bail when theirs goes stale
let running = false
/**
 * In-flight slot bookkeeping, owned by the CURRENT session. Every connection
 * gets a fresh, empty one — a dropped connection's queued waiters are drained
 * with its socket, never carried into the next connection's budget ("each
 * connection owns its bounded queue; disconnect clears it together; it takes
 * no slots from the next connection").
 */
let sessionSlots: SlotQueue | null = null

/**
 * Bounded in-flight queue for one tunnel session. The two arrays hold the
 * same waiters in the same positions — exactly one of the pair fires per
 * waiter — so a teardown can drain both without waking ghosts or leaking
 * entries (mirrors halo-relay's Conn.Shutdown waiter handling).
 * Exported for tests only; production code reaches it through sessionSlots.
 */
export class SlotQueue {
  private inFlight = 0
  private waiters: Array<() => void> = []
  private closed: Array<() => void> = []

  acquire(): Promise<(() => void) | null> {
    if (this.inFlight < MAX_INFLIGHT) {
      this.inFlight++
      return Promise.resolve(() => this.release())
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.inFlight++
        resolve(() => this.release())
      })
      this.closed.push(() => resolve(null))
    })
  }

  private release(): void {
    this.inFlight--
    const next = this.waiters.shift()
    this.closed.shift()
    if (next) next()
  }

  /** Drain every queued waiter: each resolves null ("desktop busy").
   *  Both arrays hold the same waiters, so both must drain; failing only
   *  one leaves the other's entries forever queued — and misaligned with
   *  the live waiter list on any later release, a slot leak. */
  failAll(): void {
    this.waiters.length = 0
    while (this.closed.length) this.closed.shift()!()
  }
}

// The live tunnel socket, so stopRelayClient can tear the connection down
// immediately — without this the WS (and its auto-pongs) keeps the device
// "online" on the relay long after the user disabled remote access.
let activeWs: WebSocket | null = null

/** Tunneled WS connections of the current session; reset with each session. */
const tunneled = new Map<string, TunneledWS>()

type Identity = { deviceId: string; productName: string; base: string }
function metadata(identity: Identity) {
  return { hostname: os.hostname(), productName: identity.productName }
}
function label(identity: Identity) {
  return [os.hostname(), identity.productName].join(' · ')
}
export function readTunnelConfig() {
  const config = getConfig()
  // Check this exact read: a retry can succeed while config still holds defaults.
  if (isConfigUnreadable()) throw Error(configError)
  return config
}

type RelayConfig = NonNullable<ReturnType<typeof getConfig>['relay']>

function initializeIdentity(port: number, productName: string, relay: RelayConfig): Identity {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('No active desktop port')
  if (relay.deviceId === undefined && relay.deviceToken) throw Error(configError)
  const deviceId = relay?.deviceId === undefined ? randomUUID() : relay.deviceId
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(deviceId)) {
    throw Error('Invalid relay deviceId')
  }
  if (relay?.deviceId === undefined) {
    saveConfig({ relay: { deviceId, deviceToken: '' } })
    if (readTunnelConfig().relay?.deviceId !== deviceId) throw Error('Relay ID not saved')
  }
  return { deviceId, productName, base: 'http://127.0.0.1:' + port }
}

/**
 * Start the relay client if configured (`relay.serverUrl` non-empty).
 * Safe to call repeatedly; no-op when already running.
 */
export function startRelayClient(port: number, productName: string, relay = readTunnelConfig().relay): void {
  if (!relay?.serverUrl?.trim()) return
  if (running) return
  relayError = null
  let identity: Identity
  try {
    // Invalid endpoints cannot recover through network retries.
    const endpoint = new URL(relay.serverUrl.trim())
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw Error(configError)
    }
  } catch {
    relayError = 'Invalid URL format'
    notifyConnection(false, null)
    throw Error(relayError)
  }
  try {
    identity = initializeIdentity(port, productName, relay)
  } catch {
    relayError = configError
    notifyConnection(false, null)
    throw Error(configError)
  }
  running = true
  generation++
  tunneled.clear()
  sessionSlots = null // fresh budget; the first session creates its own
  const gen = generation
  runLoop(gen, relay.serverUrl.trim(), identity).catch(() => {
    if (gen !== generation) return
    stopRelayClient()
    relayError = configError
    notifyConnection(false, null)
    console.error(TAG, 'Relay stopped; check local identity and configuration')
  })
}

/** Stop the client and drop every tunneled connection. */
export function stopRelayClient(): void {
  relayError = null
  running = false
  generation++
  // Publish a single stopped snapshot, never a stale connected/pairing state.
  pairingState = null
  notifyConnection(false, null)
  // Anything still queued for a slot must be released now: this is a full
  // stop, so no socket close event will ever fire to drain the waiters.
  sessionSlots?.failAll()
  sessionSlots = null
  closeAllTunneled()
  const ws = activeWs
  if (ws) {
    try {
      ws.close(1001, 'remote access disabled')
      // The close handshake can stall on a half-open socket; force it.
      setTimeout(() => {
        try {
          if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
        } catch {
          /* already gone */
        }
      }, 3_000).unref?.()
    } catch {
      /* already gone */
    }
  }
}

// Sent before closing local browser sockets so even sleeping browsers lose
// their grants. After a lost tunnel the desktop still rejects old signatures.
export function revokeRelayBrowsers(): void {
  if (!running || activeWs?.readyState !== WebSocket.OPEN) return
  try {
    activeWs.send(encodeFrame({ t: 'revokeBrowsers', v: PROTOCOL_VERSION }))
  } catch {
    console.warn(TAG, 'Unable to notify relay of access code change')
  }
}

export function isRelayClientRunning(): boolean {
  return running
}

// ---------------------------------------------------------------------------
// Connection loop
// ---------------------------------------------------------------------------

async function runLoop(myGen: number, serverUrl: string, identity: Identity): Promise<void> {
  let backoff = BACKOFF_MIN_MS
  while (running && myGen === generation) {
    const startedAt = Date.now()
    const outcome = await runSession(serverUrl, identity)
    // A session that stayed up for a while means the connection is healthy:
    // the next drop is a fresh incident, not a continuation of the last one,
    // and deserves a fresh (short) backoff instead of a stale 30s one.
    if (Date.now() - startedAt > 60_000) backoff = BACKOFF_MIN_MS
    if (!running || myGen !== generation) return
    if (outcome === 'auth') {
      // Token rejected (or absent): clear it, pair again, then reconnect.
      saveConfig({ relay: { deviceToken: '' } })
      const paired = await pairFlow(serverUrl, identity, myGen)
      // pairFlow can outlive a stop by seconds (in-flight claim poll fetch,
      // 10s timeout). Re-check before writing anything: a stopped loop must
      // not persist credentials or notify the UI.
      if (!running || myGen !== generation) return
      if (!paired) {
        // Gave up (invalid config or existing binding). Reset the latch so a later
        // startRelayClient() — user toggling remote access, config fix —
        // actually restarts instead of no-oping on a dead loop.
        relayError ??= refusedError
        running = false
        notifyConnection(false, null)
        return
      }
      saveConfig({ relay: { deviceId: identity.deviceId, deviceToken: paired } })
      if (readTunnelConfig().relay?.deviceToken !== paired) throw Error('Relay token not saved')
      backoff = BACKOFF_MIN_MS // fresh session, reset
      continue
    }
    if (outcome === 'clean') return
    await sleep(backoff)
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS)
  }
}

type SessionOutcome = 'dropped' | 'auth' | 'clean'

function runSession(serverUrl: string, identity: Identity): Promise<SessionOutcome> {
  return new Promise(resolve => {
    const config = readTunnelConfig()
    if (config.relay?.deviceId !== identity.deviceId) throw Error('Relay identity changed')
    const token = (config.relay?.deviceToken ?? '').trim()

    if (!token) {
      resolve('auth')
      return
    }

    let settled = false
    // This session's private slot budget. Replacing sessionSlots here (and
    // nulling it on close) guarantees a reconnect starts from a clean slate:
    // waiters queued on the dead socket were already drained with it, and no
    // in-flight count leaks across sessions.
    const slots = new SlotQueue()
    sessionSlots = slots
    const settle = (o: SessionOutcome) => {
      if (!settled) {
        settled = true
        if (generation === myGen) closeAllTunneled()
        resolve(o)
      }
    }

    const query = new URLSearchParams({ version: String(PROTOCOL_VERSION), deviceId: identity.deviceId, ...metadata(identity) })
    const url = serverUrl.replace(/\/+$/, '').replace(/^http/i, 'ws') + '/desktop/ws?' + query
    const ws = new WebSocket(url, {
      headers: { Authorization: 'Bearer ' + token },
      handshakeTimeout: 15_000,
      maxPayload: MAX_FRAME_BYTES,
    })
    const myGen = generation
    activeWs = ws
    ws.on('close', () => {
      if (activeWs === ws) activeWs = null
      // Fail the waiters queued on THIS session, then detach it — a queued
      // waiter answering "desktop busy" ends its request; the reconnect's
      // fresh SlotQueue never sees the dead session's entries.
      slots.failAll()
      if (sessionSlots === slots) sessionSlots = null
    })

    const send = (f: Frame): boolean => {
      if (ws.readyState !== WebSocket.OPEN) return false
      try {
        ws.send(encodeFrame(f))
        return true
      } catch (err) {
        console.error(TAG, 'send failed:', err)
        return false
      }
    }

    ws.on('open', () => {
      if (activeWs !== ws || myGen !== generation) return
      ws.once('close', attachRelaySigningKey(token))
      notifyConnection(true, label(identity))
    })

    ws.on('close', () => { if (myGen === generation) notifyConnection(false, null) })

    ws.on('unexpected-response', (req, res) => {
      // ws delegates cleanup of rejected upgrades to this listener. Do not
      // leave a CONNECTING socket around through re-pairing or shutdown.
      // A rejected upgrade may detach from ClientRequest before the peer
      // resets it. Dispose the actual socket, not just the drained response.
      clearInterval(ping)
      const rejected = res.socket
      rejected.once('error', () => rejected.destroy())
      res.once('error', () => req.destroy())
      res.once('end', () => rejected.destroy())
      if (activeWs === ws) activeWs = null
      if (res.statusCode === 401 || res.statusCode === 403) {
        console.warn(TAG, 'relay rejected the device token — re-pairing')
        settle('auth')
      } else {
        console.warn(TAG, `relay HTTP ${res.statusCode} on connect`)
        settle('dropped')
      }
      res.resume()
    })

    ws.on('message', (data, isBinary) => {
      if (activeWs !== ws || myGen !== generation) return
      void handleFrame(send, data.toString(), !!isBinary, identity.base, slots).catch(err =>
        console.error(TAG, 'frame handler:', err),
      )
    })

    ws.on('close', () => settle(generation !== myGen ? 'clean' : 'dropped'))
    ws.on('error', err => {
      console.warn(TAG, 'connection error:', err.message)
      settle(generation !== myGen ? 'clean' : 'dropped')
    })

    const ping = setInterval(() => {
      if (generation !== myGen || !running) {
        clearInterval(ping)
        return
      }
      try {
        ws.ping()
      } catch {
        /* closed; the close handler resolves */
      }
    }, PING_INTERVAL_MS)
    ws.on('close', () => clearInterval(ping))
  })
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

async function pairFlow(serverUrl: string, identity: Identity, gen: number): Promise<string | null> {
  const current = () => running && generation === gen
  const post = (path: string, fields: Record<string,string>) => fetch(serverUrl.replace(/\/+$/, '') + '/desktop/' + path, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({ version: String(PROTOCOL_VERSION), deviceId: identity.deviceId, ...fields }),
  })
  while (current()) {
    try {
      const res = await post('code', metadata(identity))
      if (!current()) return null
      if (res.status === 409) {
        const conflict = await res.json()
        if (!current()) return null
        if (conflict.error === 'pending') {
          await sleep(BACKOFF_MAX_MS)
          continue
        }
        if (conflict.error === 'bound') relayError = boundError
        return null
      }
      if (res.status >= 500) throw Error('unavailable')
      if (!res.ok) {
        console.error(TAG, 'Pairing refused; check relay version or remove the previous binding', res.status)
        return null
      }
      const { code, claimKey } = await res.json()
      if (!current() || !/^[0-9]{6}$/.test(code) || !/^[a-f0-9]{64}$/.test(claimKey)) return null
      const expiresAt = Date.now() + CLAIM_TIMEOUT_MS
      setPairingState({ name: label(identity), code, expiresAt })
      while (current() && Date.now() < expiresAt) {
        await sleep(CLAIM_POLL_MS)
        if (!current()) return null
        const claim = await post('claim', { claimKey }).catch(() => null)
        if (!claim || claim.status === 403 || claim.status >= 500) continue
        if (!claim.ok) return null
        const { token } = await claim.json()
        return /^[a-f0-9]{64}$/.test(token) ? token : null
      }
    } catch {
      await sleep(BACKOFF_MAX_MS)
    } finally {
      if (current()) setPairingState(null)
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Frame serving
// ---------------------------------------------------------------------------

type Send = (f: Frame) => boolean

async function handleFrame(send: Send, raw: string, _isBinary: boolean, baseUrl: string, slots: SlotQueue): Promise<void> {
  let f: Frame
  try {
    f = JSON.parse(raw) as Frame
    if (!f.t || (f.v !== undefined && f.v !== PROTOCOL_VERSION)) return
  } catch {
    console.warn(TAG, 'unparseable frame ignored')
    return
  }

  switch (f.t) {
    case 'req': {
      // Queue instead of rejecting: an SPA first load fires dozens of
      // parallel chunk fetches, and an instant "desktop busy" 502 breaks
      // the page. Waiters give up when this session's socket closes —
      // slots is the owning session's queue, so a disconnect drains
      // exactly this connection's waiters, never another session's.
      const slot = await slots.acquire()
      if (!slot) {
        send({ t: 'err', v: PROTOCOL_VERSION, id: f.id, code: 'TIMEOUT', msg: 'desktop busy' })
        return
      }
      try {
        if (slots !== sessionSlots || !running) return
        await serveReq(send, f, baseUrl)
      } finally {
        slot()
      }
      return
    }

    case 'autherr':
      console.warn(TAG, 'Relay authentication failed')
      return // the following close triggers the re-pair path

    case 'wsc':
      serveWsc(send, f, baseUrl)
      return

    case 'wsdata': {
      const conn = tunneled.get(f.cid ?? '')
      if (!conn || conn.closed) return
      const payload = Buffer.from(f.b64 ?? '', 'base64')
      // CONNECTING: the local handshake is still in flight — queue the
      // frame; it is flushed when the socket opens.
      if (conn.ws.readyState === WebSocket.CONNECTING) {
        conn.pending.push(payload)
        return
      }
      try {
        conn.ws.send(payload, { binary: true })
      } catch (err) {
        console.warn(TAG, `ws ${f.cid} send:`, (err as Error).message)
        closeTunneled(send, f.cid ?? '')
      }
      return
    }

    case 'wsclose':
      closeTunneled(send, f.cid ?? '')
      return
  }
}

async function serveReq(send: Send, f: Frame, baseUrl: string): Promise<void> {
  const id = f.id ?? ''
  try {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(f.h ?? {})) {
      if (!HOP_HEADERS.has(k.toLowerCase())) headers[k] = v
    }
    const body = f.b64 ? Buffer.from(f.b64, 'base64') : undefined
    const res = await fetch(`${baseUrl}${f.p ?? '/'}`, {
      method: f.m ?? 'GET',
      headers,
      body: body && body.length > 0 ? body : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'manual',
    })

    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_FRAME_BYTES / 4 * 3 - 2048) {
      send({ t: 'err', v: PROTOCOL_VERSION, id, code: 'DIAL', msg: `response too large (${buf.length}B)` })
      return
    }
    const outHeaders: Record<string, string> = {}
    res.headers.forEach((v, k) => {
      if (!HOP_HEADERS.has(k.toLowerCase())) outHeaders[k] = v
    })
    send({
      t: 'res',
      v: PROTOCOL_VERSION,
      id,
      s: res.status,
      h: outHeaders,
      b64: buf.length ? buf.toString('base64') : '',
    })
  } catch (err) {
    send({ t: 'err', v: PROTOCOL_VERSION, id, code: 'DIAL', msg: (err as Error).message })
  }
}

function serveWsc(send: Send, f: Frame, baseUrl: string): void {
  const cid = f.cid ?? ''
  if (tunneled.has(cid)) return
  if (tunneled.size >= MAX_TUNNELED_WS) {
    send({ t: 'wsclose', v: PROTOCOL_VERSION, cid })
    return
  }

  // Real WS handshake against the local server. The relay forwards the
  // browser's subprotocol / cookie / authorization so local auth succeeds.
  const inHeaders = f.h ?? {}
  let protocol: string | undefined
  const sub = inHeaders['Sec-Websocket-Protocol'] ?? inHeaders['sec-websocket-protocol']
  if (sub) protocol = sub.split(',')[0].trim()
  const headers: Record<string, string> = {}
  for (const key of [
    'Cookie', 'cookie',
    'Authorization', 'authorization',
    'User-Agent', 'user-agent',
    // Bridge identity headers defined by the relay protocol — feed the
    // "connected devices" display.
    'X-Halo-Remote-User', 'x-halo-remote-user',
    'X-Halo-Client-IP', 'x-halo-client-ip',
  ]) {
    const v = inHeaders[key]
    if (v) headers[key.toLowerCase()] = v
  }

  const base = baseUrl.replace(/^http/i, 'ws')
  const local = new WebSocket(`${base}${f.p ?? '/'}`, protocol, {
    headers,
    handshakeTimeout: 15_000,
    maxPayload: MAX_FRAME_BYTES,
  })

  const conn: TunneledWS = { ws: local, closed: false, pending: [] }
  tunneled.set(cid, conn)

  local.on('open', () => {
    send({ t: 'wsopen', v: PROTOCOL_VERSION, cid })
    for (const buf of conn.pending.splice(0)) {
      if (conn.closed) return
      try {
        local.send(buf, { binary: true })
      } catch (err) {
        console.warn(TAG, `ws ${cid} flush:`, (err as Error).message)
        closeTunneled(send, cid)
        return
      }
    }
  })
  local.on('message', data => {
    if (conn.closed) return
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as unknown as string)
    if (!send({ t: 'wsdata', v: PROTOCOL_VERSION, cid, b64: buf.toString('base64') })) {
      closeTunneled(send, cid)
    }
  })
  const finish = (code?: number) => {
    if (conn.closed) return
    conn.closed = true
    tunneled.delete(cid)
    send({ t: 'wsclose', v: PROTOCOL_VERSION, cid, ...(code ? { close: code } : {}) })
  }
  local.on('close', code => finish(code))
  local.on('error', err => {
    console.warn(TAG, `ws ${cid} local error:`, err.message)
    try {
      local.close()
    } catch {
      /* already dead */
    }
    finish()
  })
}

function closeTunneled(send: Send, cid: string): void {
  const conn = tunneled.get(cid)
  if (!conn) return
  conn.closed = true
  tunneled.delete(cid)
  try {
    conn.ws.close()
  } catch {
    /* already closed */
  }
  send({ t: 'wsclose', v: PROTOCOL_VERSION, cid })
}

function closeAllTunneled(): void {
  for (const [cid, conn] of tunneled) {
    conn.closed = true
    try {
      conn.ws.close()
    } catch {
      /* noop */
    }
  }
  tunneled.clear()
}

// ---------------------------------------------------------------------------
// Codec helpers
// ---------------------------------------------------------------------------

function encodeFrame(f: Frame): string {
  const out: Frame = { ...f, v: PROTOCOL_VERSION }
  const json = JSON.stringify(out)
  if (json.length > MAX_FRAME_BYTES) {
    throw new Error(`frame ${f.t} exceeds ${MAX_FRAME_BYTES} bytes`)
  }
  return json
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}
