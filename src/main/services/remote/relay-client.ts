import os from 'node:os'
import { postRelay, relayCA, type RelayTrust } from './relay-tls'
import { clearPairingProof, readPairingProof, savePairingProof } from './relay-pairing-proof'
import { randomBytes, randomUUID } from 'node:crypto'
import { registerRelayViewer } from './relay-viewer'
import { attachRelaySigningKey } from './relay-session'
import { getConfig, isConfigUnreadable, saveConfig } from '../../foundation/config.service'
import { serveReverse } from './reverse-http2'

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
    const body = new URLSearchParams({ version: '1', deviceId })
    if (path !== 'claim') { body.set('hostname', hostname); body.set('productName', productName) }
    if (claimKey) body.set('claimKey', claimKey)
    if (ca) return postRelay(base + path, deadline, body, ca, token)
    return fetch(base + path, {
      method: 'POST', redirect: 'error', signal: deadline, body,
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    })
  }
  let backoff = 1000
  // undefined: not loaded for this run; null: no pending reservation.
  let proof: ReturnType<typeof readPairingProof> | null
  function discardProof() {
    if (proof) clearPairingProof()
    proof = null
  }
  while (!signal.aborted) {
    const saved = readTunnelConfig().relay
    if (saved?.deviceId !== deviceId || new URL(saved.serverUrl!.trim()).href !== endpoint.href) throw Error(configError)
    const token = saved.deviceToken
    if (!token) {
      let paired: string | undefined
      try {
        if (proof === undefined) proof = readPairingProof(endpoint.href, deviceId) ?? null
        if (proof && proof.expiresAt <= Date.now()) discardProof()
        const res = await post('code', signal, undefined, proof?.claimKey)
        if (res.status >= 500) throw Error()
        const body = await res.json()
        if (signal.aborted) return
        if (res.status === 409 && body.error === 'pending') {
          discardProof()
          console.warn('[Relay] Pairing pending without matching proof; retrying in 30s')
          await wait(30000, signal)
          continue
        }
        // The browser may have paired while the desktop was closed.
        const bound = res.status === 409 && body.error === 'bound'
        const claimKey = bound ? proof?.claimKey : body.claimKey
        if (typeof claimKey !== 'string' || !hex.test(claimKey)) return stop(bound ? boundError : refusedError)
        const now = Date.now()
        // A slow desktop clock must not grant another five minutes on restart.
        const previousDeadline = proof && proof.claimKey === claimKey ? proof.expiresAt : Infinity
        const expiresAt = Math.min(body.expiresAt ?? now + 300000, now + 300000, previousDeadline)
        if (!bound) {
          if (!res.ok || typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)) return stop(refusedError)
          if (!Number.isFinite(expiresAt) || expiresAt <= now) {
            console.warn('[Relay] Pairing deadline already passed or invalid; requesting another code')
            await wait(2000, signal)
            continue
          }
          if (expiresAt !== previousDeadline) {
            proof = { endpoint: endpoint.href, deviceId, claimKey, expiresAt }
            savePairingProof(proof)
          }
          display({ name, code: body.code, expiresAt })
        }
        while (!signal.aborted) {
          if (!bound) await wait(Math.min(2000, expiresAt - Date.now()), signal)
          if (signal.aborted) return
          if (!bound && Date.now() >= expiresAt) display(null)
          const claim = await post('claim', signal, undefined, claimKey).catch(() => null)
          if (signal.aborted) return
          if (!claim || claim.status >= 500 || claim.status === 403) {
            if (!bound && Date.now() < expiresAt) continue
            if (!claim || claim.status >= 500) throw Error()
            discardProof()
            if (bound) return stop(boundError)
            break
          }
          const value = await claim.json()
          if (signal.aborted) return
          if (!claim.ok || value.deviceId !== deviceId || !hex.test(value.token)) return stop(refusedError)
          paired = value.token
          break
        }
      } catch {
        if (signal.aborted) return
        if (pairing) display(null)
        console.warn('[Relay] Pairing request failed; retrying in 30s')
        await wait(30000, signal)
      } finally { if (!signal.aborted && pairing) display(null) }
      if (signal.aborted) return
      if (paired) {
        const grantEpoch = randomBytes(32).toString('hex')
        saveConfig({ relay: { deviceId, deviceToken: paired, grantEpoch } })
        const next = readTunnelConfig().relay
        if (next?.deviceToken !== paired || next.grantEpoch !== grantEpoch) throw Error(configError)
        discardProof()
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
