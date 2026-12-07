/**
 * Relay client — the desktop leg of the reverse tunnel (halo-relay
 * PROTOCOL.md v1).
 *
 * Dials the relay over an outbound WebSocket and serves whatever the relay
 * forwards from the phone browser against the local Remote Access server
 * (127.0.0.1:<remoteAccess.port>): plain HTTP (`req`/`res`) and tunneled
 * WebSockets (`wsc`/`wsopen`/`wsdata`/`wsclose`).
 *
 * Pairing (first run, or after the token was invalidated): ask the relay for
 * a 6-digit code, print it to the main-process log, poll until the phone
 * user paired, then persist the minted token (envelope-encrypted at rest by
 * saveConfig's write path) and reconnect.
 *
 * Configuration is v1-by-design config-file-only (`relay.serverUrl` /
 * `relay.slug` in config.json); empty serverUrl = feature off.
 */

import os from 'os'
import WebSocket from 'ws'
import { getConfig, saveConfig } from '../../foundation/config.service'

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
  slug: string
  code: string
  /** Epoch ms when the code expires server-side. */
  expiresAt: number
}

let pairingState: RelayPairingState | null = null
let pairingListener: ((s: RelayPairingState | null) => void) | null = null

// Tunnel connection state — surfaced so the UI can show "relay connected
// as <slug>" instead of nothing at all when the device is already paired.
let connectionListener: ((connected: boolean, slug: string | null) => void) | null = null

export function onRelayConnectionChange(
  cb: (connected: boolean, slug: string | null) => void
): void {
  connectionListener = cb
}

function notifyConnection(connected: boolean, slug: string | null): void {
  try {
    connectionListener?.(connected, slug)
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
  slug?: string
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

/** Normalize a hostname into the relay's slug alphabet (lowercase alnum+dash). */
function normalizeSlug(host: string): string {
  const s = host.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '')
  return s || 'halo-desktop'
}

function localBase(): string {
  const config = getConfig()
  return `http://127.0.0.1:${config.remoteAccess?.port ?? 3456}`
}

function relayWsUrl(serverUrl: string, slug: string, token: string): string {
  const base = serverUrl.replace(/\/+$/, '')
  const wsBase = base.replace(/^http/i, 'ws')
  return `${wsBase}/desktop/ws?slug=${encodeURIComponent(slug)}&token=${encodeURIComponent(token)}`
}

/**
 * Start the relay client if configured (`relay.serverUrl` non-empty).
 * Safe to call repeatedly; no-op when already running.
 */
export function startRelayClient(): void {
  const relay = getConfig().relay
  if (!relay?.serverUrl?.trim()) return
  if (running) return
  running = true
  generation++
  tunneled.clear()
  sessionSlots = null // fresh budget; the first session creates its own
  runLoop(generation, relay.serverUrl.trim()).catch(err => {
    console.error(TAG, 'loop crashed:', err)
  })
}

/** Stop the client and drop every tunneled connection. */
export function stopRelayClient(): void {
  setPairingState(null)
  running = false
  generation++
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

export function isRelayClientRunning(): boolean {
  return running
}

// ---------------------------------------------------------------------------
// Connection loop
// ---------------------------------------------------------------------------

async function runLoop(myGen: number, serverUrl: string): Promise<void> {
  let backoff = BACKOFF_MIN_MS
  while (running && myGen === generation) {
    const startedAt = Date.now()
    const outcome = await runSession(serverUrl)
    // A session that stayed up for a while means the connection is healthy:
    // the next drop is a fresh incident, not a continuation of the last one,
    // and deserves a fresh (short) backoff instead of a stale 30s one.
    if (Date.now() - startedAt > 60_000) backoff = BACKOFF_MIN_MS
    if (!running || myGen !== generation) return
    if (outcome === 'auth') {
      // Token rejected (or absent): clear it, pair again, then reconnect.
      saveConfig({ relay: { deviceToken: '' } })
      const paired = await pairFlow(serverUrl)
      // pairFlow can outlive a stop by seconds (in-flight claim poll fetch,
      // 10s timeout). Re-check before writing anything: a stopped loop must
      // not persist credentials or notify the UI.
      if (!running || myGen !== generation) return
      if (!paired) {
        // Gave up (config error, slug conflict). Reset the latch so a later
        // startRelayClient() — user toggling remote access, config fix —
        // actually restarts instead of no-oping on a dead loop.
        running = false
        notifyConnection(false, null)
        return
      }
      // Persist the resolved slug too: the token is only valid for the slug
      // it was minted under (an auto-rename like "host-2" must stick, or
      // the reconnect would present the token under the bare hostname and
      // be rejected). Clearing deviceToken resets to pure auto behavior.
      saveConfig({ relay: { slug: paired.slug, deviceToken: paired.token } })
      backoff = BACKOFF_MIN_MS // fresh session, reset
      continue
    }
    if (outcome === 'clean') return
    await sleep(backoff)
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS)
  }
}

type SessionOutcome = 'dropped' | 'auth' | 'clean'

function runSession(serverUrl: string): Promise<SessionOutcome> {
  return new Promise(resolve => {
    const config = getConfig()
    const manualSlug = (config.relay?.slug ?? '').trim()
    const slug = manualSlug || normalizeSlug(os.hostname())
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
        closeAllTunneled()
        resolve(o)
      }
    }

    const ws = new WebSocket(relayWsUrl(serverUrl, slug, token), {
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
      console.log(TAG, `tunnel up: slug=${slug}`)
      notifyConnection(true, slug)
    })

    ws.on('close', () => notifyConnection(false, null))

    ws.on('unexpected-response', (_req, res) => {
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
      void handleFrame(send, data.toString(), !!isBinary, slug, slots).catch(err =>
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

async function pairFlow(serverUrl: string): Promise<{ slug: string; token: string } | null> {
  const config = getConfig()
  const manualSlug = (config.relay?.slug ?? '').trim()
  const autoSlug = !manualSlug
  let slug = manualSlug || normalizeSlug(os.hostname())

  for (let attempt = 0; ; attempt++) {
    if (!running) return null

    const issued = await requestCode(serverUrl, slug)
    if (issued === 'unreachable') {
      // Relay temporarily down: back off and retry — do not give up (the
      // relay may be restarting) and do not consume a rename attempt.
      await sleep(BACKOFF_MAX_MS)
      attempt--
      continue
    }
    if (!issued) return null

    if (issued.taken) {
      if (!autoSlug) {
        console.error(
          TAG,
          `slug "${slug}" is already enrolled on the relay for another user. ` +
            `Set a unique relay.slug in config.json and restart.`,
        )
        setPairingState(null)
        return null
      }
      // Auto slug collided: try hostname-2, -3, … The winning rename is
      // persisted together with the token (see runLoop) so reconnects and
      // restarts present a stable, matching slug/token pair.
      slug = `${normalizeSlug(os.hostname())}-${attempt + 2}`
      continue
    }

    console.log('')
    console.log('==========================================================')
    console.log(`  Halo remote access pairing code:  ${issued.code}`)
    console.log("  Enter this code on your phone's \"My Devices\" page to bind this computer (valid for 5 minutes).")
    console.log('==========================================================')
    console.log('')
    setPairingState({
      slug,
      code: issued.code,
      expiresAt: Date.now() + 5 * 60_000
    })

    const token = await pollClaim(serverUrl, slug, issued.code)
    // pollClaim's in-flight fetch (10s timeout) can return after
    // stopRelayClient() flipped the flags — a stopped loop must not push
    // pairing state to the UI or return credentials for persisting.
    if (!running) return null
    if (token) {
      console.log(TAG, `paired as slug "${slug}", token saved`)
      setPairingState(null)
      return { slug, token }
    }
    setPairingState(null)
    console.warn(TAG, 'pairing code expired without a claim — issuing a new one')
  }
}

type IssuedCode = { code: string; taken: boolean } | 'unreachable' | null

async function requestCode(serverUrl: string, slug: string): Promise<IssuedCode> {
  try {
    const res = await fetch(`${serverUrl.replace(/\/+$/, '')}/desktop/code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `slug=${encodeURIComponent(slug)}`,
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      // A 5xx (or any server-side hiccup — relay restarting, gateway
      // briefly unhappy) is transient: treat like unreachable and retry
      // with backoff instead of killing the client. Only a 4xx means the
      // request itself is wrong (e.g. invalid slug) — that is fatal.
      if (res.status >= 500 || res.status === 409) {
        console.warn(TAG, `/desktop/code HTTP ${res.status} — retrying`)
        return 'unreachable'
      }
      console.error(TAG, `/desktop/code HTTP ${res.status}`)
      return null
    }
    const data = (await res.json()) as { code?: string; taken?: boolean }
    if (!data.code) return null
    return { code: data.code, taken: !!data.taken }
  } catch (err) {
    console.warn(TAG, '/desktop/code unreachable:', (err as Error).message)
    return 'unreachable'
  }
}

async function pollClaim(serverUrl: string, slug: string, code: string): Promise<string | null> {
  const deadline = Date.now() + CLAIM_TIMEOUT_MS
  while (running && Date.now() < deadline) {
    await sleep(CLAIM_POLL_MS)
    try {
      const res = await fetch(`${serverUrl.replace(/\/+$/, '')}/desktop/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `slug=${encodeURIComponent(slug)}&code=${encodeURIComponent(code)}`,
        signal: AbortSignal.timeout(10_000),
      })
      if (res.status === 403) continue // not paired yet
      if (res.ok) {
        const data = (await res.json()) as { token?: string }
        return data.token ?? null
      }
      console.warn(TAG, `/desktop/claim HTTP ${res.status}`)
    } catch {
      /* transient — keep polling */
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Frame serving
// ---------------------------------------------------------------------------

type Send = (f: Frame) => boolean

async function handleFrame(send: Send, raw: string, _isBinary: boolean, slug: string, slots: SlotQueue): Promise<void> {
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
        await serveReq(send, f)
      } finally {
        slot()
      }
      return
    }

    case 'autherr':
      console.warn(TAG, `relay auth error for slug ${f.slug ?? slug}`)
      return // the following close triggers the re-pair path

    case 'wsc':
      serveWsc(send, f)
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

async function serveReq(send: Send, f: Frame): Promise<void> {
  const id = f.id ?? ''
  try {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(f.h ?? {})) {
      if (!HOP_HEADERS.has(k.toLowerCase())) headers[k] = v
    }
    const body = f.b64 ? Buffer.from(f.b64, 'base64') : undefined
    const res = await fetch(`${localBase()}${f.p ?? '/'}`, {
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

function serveWsc(send: Send, f: Frame): void {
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

  const base = localBase().replace(/^http/i, 'ws')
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
