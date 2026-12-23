import os from 'node:os'
import { postRelay, relayCA, type RelayTrust } from './relay-tls'
import { randomBytes, randomUUID } from 'node:crypto'
import { registerRelayViewer, takeRelayViewer } from './relay-viewer'
import { attachRelaySigningKey, issueRelaySession, validRelaySession } from './relay-session'
import { setRelaySessionCrypto } from '../../http/auth/relay-session-port'
import { setRelayViewerSource } from '../../http/relay-viewer-port'
import { getConfig, isConfigUnreadable, saveConfig } from '../../foundation/config.service'
import { serveReverse } from './reverse-http2'

// Assembly: hand the narrow relay capabilities to the HTTP layer. HTTP never
// imports the relay client, so the dependency stays one-directional.
setRelaySessionCrypto({ issue: issueRelaySession, valid: validRelaySession })
setRelayViewerSource({ take: takeRelayViewer })

export interface RelayPairingState { name: string; code: string; expiresAt: number }
const configError = 'Cannot read or save the device identity. Check the desktop configuration and folder permissions, then retry.'
const boundError = 'This device is already paired but cannot connect. Remove the incomplete pairing in device management, then enable the tunnel again.'
const refusedError = 'Pairing was refused. Check the relay address and version, then retry.'
const hex = /^[a-f0-9]{64}$/
let pairing: RelayPairingState | null = null
let error: string | null = null
let run: AbortController | undefined
let attempt: AbortController | undefined
let onPair: ((value: RelayPairingState | null) => void) | undefined
let onConnection: ((connected: boolean, name: string | null) => void) | undefined
export function getRelayError() { return error }
export function isRelayClientRunning() { return !!run }
export function getRelayPairingState() { return pairing }
export function onRelayPairingChange(cb: NonNullable<typeof onPair>) { onPair = cb }
export function onRelayConnectionChange(cb: NonNullable<typeof onConnection>) { onConnection = cb }
function display(value: RelayPairingState | null) {
  pairing = value
  try { onPair?.(value) } catch { console.warn('[Relay] Pairing listener failed') }
}
function connection(name: string | null) {
  try { onConnection?.(!!name, name) } catch { console.warn('[Relay] Connection listener failed') }
}
export function readTunnelConfig() {
  const config = getConfig()
  if (isConfigUnreadable()) throw Error(configError)
  return config
}
function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) finish()
  })
}
function stop(message: string | null) {
  const previous = run
  run = undefined
  previous?.abort()
  error = message
  pairing = null
  connection(null)
}
export function stopRelayClient() { stop(null) }
export function revokeRelayBrowsers() { attempt?.abort() }

// Match binding.ValidIdentity: limits count Unicode code points, not UTF-16 units.
function checkName(value: string, limit: number, message: string) {
  if (typeof value !== 'string' || !/\P{White_Space}/u.test(value) || /[\p{Cc}\p{Cs}]/u.test(value) || Array.from(value).length > limit) {
    stop(message)
    throw Error(message)
  }
}

export function startRelayClient(localPort: number, productName: string, relay = readTunnelConfig().relay, parent?: AbortSignal, trust?: RelayTrust) {
  if (run || parent?.aborted) return
  if (trust !== undefined && !relay?.serverUrl?.trim()) {
    if (!trust?.serverUrl || relay?.deviceToken || relay?.deviceId) throw Error(configError)
    relay = { serverUrl: trust.serverUrl }
  }
  if (!relay?.serverUrl?.trim()) return
  let ca: string[] | undefined
  let endpoint: URL
  try {
    endpoint = new URL(relay.serverUrl.trim())
    if (trust !== undefined) ca = relayCA(trust, endpoint)
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw Error()
  } catch { stop('Invalid URL format'); throw Error('Invalid URL format') }
  let hostname: string
  try { hostname = os.hostname() } catch { stop(configError); throw Error(configError) }
  checkName(hostname, 255, 'Use a computer name of 1–255 characters without control characters, then retry.')
  checkName(productName, 80, 'Use a product display name of 1–80 characters without control characters, then retry.')
  const deviceId = relay.deviceId === undefined ? randomUUID() : relay.deviceId
  try {
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535 || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(deviceId)) throw Error()
    if (relay.deviceId === undefined) {
      if (relay.deviceToken) throw Error()
      saveConfig({ relay: { deviceId, deviceToken: '', ...(trust ? { serverUrl: endpoint.href } : {}) } })
      if (readTunnelConfig().relay?.deviceId !== deviceId) throw Error()
    }
  } catch { stop(configError); throw Error(configError) }
  error = null
  const controller = run = new AbortController()
  const { signal } = controller
  parent?.addEventListener('abort', stopRelayClient, { once: true, signal })
  // Settings persistence must succeed before any network request or token write.
  void Promise.resolve().then(() => loop(endpoint, deviceId, hostname, productName, localPort, signal, ca)).catch(() => {
    if (!signal.aborted) stop(configError)
  })
}

async function loop(endpoint: URL, deviceId: string, hostname: string, productName: string, localPort: number, signal: AbortSignal, ca?: string[]) {
  const base = endpoint.href.replace(/\/+$/, '') + '/desktop/'
  const name = `${hostname} · ${productName}`
  const post = (path: string, cancel: AbortSignal, token?: string, claimKey?: string) => {
    const deadline = AbortSignal.any([cancel, AbortSignal.timeout(10000)])
    const body = new URLSearchParams({ version: '1', deviceId, ...(claimKey ? { claimKey } : { hostname, productName }) })
    if (ca) return postRelay(base + path, deadline, body, ca, token)
    return fetch(base + path, {
      method: 'POST', redirect: 'error', signal: deadline, body,
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    })
  }
  let backoff = 1000
  while (!signal.aborted) {
    const saved = readTunnelConfig().relay
    if (saved?.deviceId !== deviceId || new URL(saved.serverUrl!.trim()).href !== endpoint.href) throw Error(configError)
    const token = saved.deviceToken
    if (!token) {
      let paired: string | undefined
      try {
        const res = await post('code', signal)
        if (res.status >= 500) throw Error()
        const body = await res.json()
        if (signal.aborted) return
        if (res.status === 409 && body.error === 'pending') { await wait(30000, signal); continue }
        if (!res.ok || !/^\d{6}$/.test(body.code) || !hex.test(body.claimKey)) return stop(body.error === 'bound' ? boundError : refusedError)
        // Server-reported expiry (idempotent re-issues return the original
        // deadline, not a fresh five minutes). The deadline is bounded
        // relative to this client's clock: a desktop clock ahead of the
        // server sees the deadline already in the past, and treating that
        // as "absent" used to re-arm a stale code for a full 300s. Clamp
        // into the five-minute window; an expired (or zero) deadline counts
        // as expiring now, so the outer loop re-requests a fresh code
        // instead of polling a dead one.
        const serverExpires = typeof body.expiresAt === 'number' ? body.expiresAt : 0
        const now = Date.now()
        const expiresAt = serverExpires > 0
          ? Math.min(serverExpires, now + 300000)
          : now + 300000
        if (expiresAt <= now) {
          // Dead on arrival for this clock: back off briefly and request a
          // fresh code instead of displaying or polling the dead one, so
          // the loop cannot spin.
          await wait(2000, signal)
          continue
        }
        display({ name, code: body.code, expiresAt })
        while (!signal.aborted && Date.now() < expiresAt) {
          await wait(2000, signal)
          if (signal.aborted) return
          const claim = await post('claim', signal, undefined, body.claimKey).catch(() => null)
          if (!claim || claim.status === 403 || claim.status >= 500) continue
          const value = await claim.json()
          if (signal.aborted) return
          if (!claim.ok || value.deviceId !== deviceId || !hex.test(value.token)) return stop(refusedError)
          paired = value.token
          break
        }
      } catch { await wait(30000, signal) } finally { if (!signal.aborted && pairing) display(null) }
      if (signal.aborted) return
      if (paired) {
        const grantEpoch = randomBytes(32).toString('hex')
        saveConfig({ relay: { deviceId, deviceToken: paired, grantEpoch } })
        const next = readTunnelConfig().relay
        if (next?.deviceToken !== paired || next.grantEpoch !== grantEpoch) throw Error(configError)
      }
      continue
    }
    if (!hex.test(token)) throw Error(configError)
    const grantEpoch = saved.grantEpoch
    if (!grantEpoch || !hex.test(grantEpoch)) throw Error(configError)
    const current = attempt = new AbortController()
    const cancel = AbortSignal.any([signal, current.signal])
    let activeAt = 0
    let detach: (() => void) | undefined
    const release = () => { detach?.(); detach = undefined }
    cancel.addEventListener('abort', release, { once: true })
    let rejected = false
    try {
      const res = await post('ticket', cancel, token)
      rejected = res.status === 401
      if (res.ok) {
        const { version, ticket, port } = await res.json()
        if (!cancel.aborted && version === 1 && hex.test(ticket) && Number.isInteger(port) && port > 0 && port <= 65535) {
          await serveReverse({ hostname: endpoint.hostname.replace(/^\[|\]$/g, ''), port, localPort, deviceId, ticket, grantEpoch, signal: cancel,
            ca, registerViewer: registerRelayViewer,
            activated() {
              if (cancel.aborted || attempt !== current) return
              detach = attachRelaySigningKey(token)
              activeAt = Date.now()
              connection(name)
            } })
        }
      }
    } catch { /* Network failure is not an unbind. */ } finally {
      cancel.removeEventListener('abort', release)
      release()
      if (attempt === current) attempt = undefined
      if (!signal.aborted) connection(null)
    }
    if (signal.aborted) return
    if (current.signal.aborted) continue
    if (rejected) {
      if (readTunnelConfig().relay?.deviceToken !== token) throw Error(configError)
      saveConfig({ relay: { deviceToken: '' } })
      if (readTunnelConfig().relay?.deviceToken) throw Error(configError)
      continue
    }
    if (activeAt && Date.now() - activeAt >= 60000) backoff = 1000
    await wait(backoff * (0.5 + Math.random() / 2), signal)
    backoff = Math.min(30000, backoff * 2)
  }
}
