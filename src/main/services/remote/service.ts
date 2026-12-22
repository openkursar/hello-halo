import { cloudflare, configuredProvider, halo, persistNamedTunnel, relayState, browserEntryUrl, type TunnelFallbackReason, type TunnelProvider } from './providers'
export type { TunnelFallbackReason } from './providers'
/**
 * Remote Access Service - Coordinates HTTP server and tunnel
 * Provides a unified interface for remote access functionality
 */

import { BrowserWindow } from 'electron'
import { disconnectRemoteControlClients } from '../../http/websocket'
import {
  startHttpServer,
  stopHttpServer,
  isServerRunning,
  getServerInfo
} from '../../http/server'
import { TunnelDisabledByPolicyError, type TunnelMode } from './tunnel'
import { revokeNamedTunnel } from './issuer-client'
import { getDeviceIdentity } from '../../foundation/device-identity'
import { getLocalIp } from '../../foundation/host-identity'
import { randomBytes } from 'node:crypto'
import { getConfig, saveConfig } from '../../foundation/config.service'
import {
  setCustomAccessToken,
  generateAccessToken,
  encodeForStorage,
  CredentialRestoreError,
  logAuthEvent,
} from '../../http/auth/index'
import { isTunnelSafe } from '../security-policy'
import {
  readTunnelConfig,
  revokeRelayBrowsers,
  getRelayPairingState,
  type RelayPairingState
} from './relay-client'

export type { RelayPairingState } from './relay-client'

let active: { provider: TunnelProvider; controller: AbortController } | undefined
let stopping: Promise<void> | undefined
// In-flight enableTunnel() promise. A duplicate start is rejected while this
// is set, so a second call can never abort the first call's controller and
// replace the owner mid-start (which used to leave a spawned connector with
// no provider left to stop it). External stops wait for it to settle first.
let starting: Promise<string> | undefined

/**
 * Only the selected provider is ever stopped or subscribed. Stopping the
 * other implementation would tear down state it never owned; a switch must
 * wait for the old instance to exit instead of stopping both at once.
 */
function stopActive(): Promise<void> {
  if (stopping) return stopping
  const current = active
  current?.controller.abort()
  assignActive(undefined)
  stopping = (current ? current.provider.stop() : Promise.resolve()).finally(() => { stopping = undefined })
  return stopping
}

async function stopProviders(): Promise<void> {
  // Let an in-flight start settle before taking the provider away from it:
  // the start may still spawn its connector, and aborting without waiting
  // would orphan it. Waiting also keeps the original start stoppable,
  // because only that start releases or keeps `active`.
  while (starting) await starting.catch(() => {})
  return stopActive()
}

// A relay owns the tunnel even when stopped. Never offer a destructive
// hostname reset on an unreadable config (getConfig falls back to defaults).
function usesRelay(): boolean {
  if (active?.provider === halo && !['stopped', 'error'].includes(halo.snapshot().status)) return true
  try {
    return configuredProvider() === halo
  } catch {
    return true
  }
}

type StatusCallback = (status: RemoteAccessStatus) => void
let statusCallback: StatusCallback | null = null
let unsubscribe: (() => void) | undefined

/** Track the active provider and keep the status subscription on it alone. */
function assignActive(entry: { provider: TunnelProvider; controller: AbortController } | undefined): void {
  active = entry
  if (!statusCallback) return
  unsubscribe?.()
  unsubscribe = entry ? entry.provider.subscribe(() => statusCallback?.(getRemoteAccessStatus())) : undefined
}

/**
 * Persist the access token to config so it survives restarts. The token
 * is encoded through {@link encodeForStorage}: plain when the open-
 * source default is in effect, SM4-CBC + HMAC-SM3 wrapped when
 * `credentialAtRestSafe` is on.
 */
function persistRemotePassword(token: string, config: ReturnType<typeof readTunnelConfig>): void {
  try {
    const password = encodeForStorage(token)
    const grantEpoch = config.relay?.deviceToken ? randomBytes(32).toString('hex') : null
    saveConfig({
      ...config,
      ...(grantEpoch ? { relay: { ...config.relay, grantEpoch } } : {}),
      remoteAccess: { ...config.remoteAccess, password }
    })
    // Compare the exact stored envelope, not a second randomized encryption.
    const saved = readTunnelConfig()
    if (saved.remoteAccess.password !== password || (grantEpoch && saved.relay?.grantEpoch !== grantEpoch)) {
      throw Error('Failed to set password')
    }
  } catch (error) {
    // Never reconnect with the previous epoch after a failed password write.
    if (active?.provider === halo) active.controller.abort()
    throw error
  }
}

export interface RemoteAccessStatus {
  enabled: boolean
  server: {
    running: boolean
    port: number
    token: string | null
    localUrl: string | null
    lanUrl: string | null
  }
  tunnel: {
    status: 'stopped' | 'starting' | 'running' | 'error'
    url: string | null
    error: string | null
    /** 'named' = permanent hostname, 'quick' = random per-run fallback */
    mode: TunnelMode | null
    /**
     * Why the tunnel is running in quick-fallback mode instead of the
     * permanent hostname. Lets the UI tell "product limit reached" apart
     * from "issuer outage" — users must never mistake a quota for a bug.
     */
    fallbackReason: TunnelFallbackReason | null
  }
  clients: number
  /** Non-null only while a pairing code is on display. */
  relayPairing: RelayPairingState | null
  relay: {
    connected: boolean
    name: string | null
  }
}

/**
 * Enable remote access (start HTTP server)
 */
export async function enableRemoteAccess(
  port?: number
): Promise<RemoteAccessStatus> {
  if (isServerRunning()) {
    return getRemoteAccessStatus()
  }

  // Reuse the persisted PIN so paired devices keep working across restarts.
  // The stored value may be plain (legacy / open-source) or encoded
  // (gmcred:v1:...); startHttpServer hands it to the auth layer which
  // decodes internally and exposes the plaintext via getAccessToken.
  //
  // When decoding fails (tampered file, profile mismatch, key derivation
  // change) we DO NOT silently rotate the PIN — that would invalidate
  // every previously paired device with no audit trail. Instead we
  // disable remote access in config, write an audit event, and re-throw
  // so the IPC layer can surface a structured `CREDENTIAL_RESTORE_FAILED`
  // code to the UI.
  const config = getConfig()
  const savedToken = config.remoteAccess.password
  const effectivePort = port ?? config.remoteAccess.port

  let actualPort: number
  let token: string
  try {
    // actualPort may differ from effectivePort when the preferred port is taken
    // (EADDRINUSE fallback); persist whichever we actually bound to.
    const result = await startHttpServer(effectivePort, savedToken)
    actualPort = result.port
    token = result.token
  } catch (err) {
    if (err instanceof CredentialRestoreError) {
      logAuthEvent('credential_restore_failed', {})
      saveConfig({
        ...config,
        remoteAccess: {
          ...config.remoteAccess,
          enabled: false,
          password: '',
        },
      })
      if (statusCallback) {
        statusCallback(getRemoteAccessStatus())
      }
    }
    throw err
  }

  saveConfig({
    ...config,
    remoteAccess: {
      ...config.remoteAccess,
      enabled: true,
      port: actualPort,
      password: encodeForStorage(token)
    }
  })

  // Enabling LAN access must not start an outbound tunnel.

  // Push status so the renderer reflects the running server even when the
  // service starts outside a user-initiated IPC call (e.g. idle auto-restore).
  if (statusCallback) {
    statusCallback(getRemoteAccessStatus())
  }

  return getRemoteAccessStatus()
}

/**
 * Disable remote access (stop HTTP server and tunnel)
 *
 * User-initiated disable: persists `enabled: false` so the service does NOT
 * auto-restore on next start. For app shutdown use shutdownRemoteAccess().
 */
export async function disableRemoteAccess(): Promise<void> {
  await stopProviders()
  stopHttpServer()

  // Update config — tunnelEnabled is cleared too: a user-initiated full
  // disable withdraws the tunnel intent, so nothing auto-restores.
  const config = getConfig()
  saveConfig({
    ...config,
    remoteAccess: {
      ...config.remoteAccess,
      enabled: false,
      tunnelEnabled: false
    }
  })
}

/**
 * Stop remote access resources during app shutdown.
 *
 * Releases the tunnel and HTTP port without mutating config. The persisted
 * `enabled` flag must survive shutdown so the next start's idle task can
 * auto-restore the service for paired devices.
 */
export async function shutdownRemoteAccess(): Promise<void> {
  await stopProviders()
  stopHttpServer()
}

/** Persist the user's tunnel on/off intent so it survives restarts. */
function persistTunnelEnabled(enabled: boolean): void {
  const config = getConfig()
  saveConfig({
    ...config,
    remoteAccess: { ...config.remoteAccess, tunnelEnabled: enabled },
  })
}

/**
 * Start tunnel for external access.
 *
 * Product policy takes precedence over the profile's relay URL.
 * Halo returns an empty string on acceptance; the following applies to Cloudflare.
 *
 * Named-tunnel first: uses the persisted grant (offline), requesting one
 * from the issuer only when absent. When the edge rejects the credentials
 * (tunnel revoked/deleted server-side) it re-issues once — the issuer heals
 * dead tunnels while keeping the hostname — and retries. Only when no grant
 * can be obtained at all (issuer unreachable) does it degrade to a Quick
 * Tunnel so the user still gets internet access, with `mode: 'quick'`
 * surfacing the temporary nature in the UI.
 *
 * Re-checks `tunnelSafe` here so that any future caller that bypasses
 * the IPC layer still hits the policy gate (defense in depth). The
 * underlying start functions reject as well.
 */
export async function enableTunnel(): Promise<string> {
  if (isTunnelSafe()) {
    throw new TunnelDisabledByPolicyError()
  }

  const serverInfo = getServerInfo()

  if (!serverInfo.running) {
    throw new Error('HTTP server is not running. Enable remote access first.')
  }

  if (stopping) throw Error('Tunnel is stopping')
  // Reject a duplicate start before it can abort the first call's
  // controller and replace the owner mid-start.
  if (starting) throw Error('Tunnel is starting')
  const provider = configuredProvider()
  if (active && active.provider !== provider) throw Error('Stop the current tunnel before switching providers')
  const controller = new AbortController()
  if (active?.provider === halo && halo.snapshot().status !== 'error' && halo.snapshot().status !== 'stopped') return ''
  active?.controller.abort()
  assignActive({ provider, controller })
  const run = async (): Promise<string> => {
    try {
      // Commit synchronous acceptance before a pairing task can write credentials.
      const accepted = provider.start({ localPort: serverInfo.port, signal: controller.signal })
      const url = typeof accepted === 'string' ? accepted : await accepted
      controller.signal.throwIfAborted()
      try {
        persistTunnelEnabled(true)
      } catch (error) {
        await stopActive()
        throw error
      }
      statusCallback?.(getRemoteAccessStatus())
      return url
    } catch (error) {
      if (active?.controller === controller) assignActive(undefined)
      throw error
    }
  }
  const startPromise = run()
  starting = startPromise
  try {
    return await startPromise
  } finally {
    if (starting === startPromise) starting = undefined
  }
}

/** Snapshot of the provider that would start next, for idle display. */
function idleProvider(): TunnelProvider {
  try {
    return configuredProvider()
  } catch {
    return cloudflare
  }
}

/**
 * Even under `tunnelSafe`, allow cleanup of tunnels enabled before the policy changed.
 */
export async function disableTunnel(): Promise<void> {
  await stopProviders()
  persistTunnelEnabled(false)
  // The stop path unsubscribes before the provider's own final
  // notification fires, so an already-open settings panel would keep the
  // last running snapshot (old address + Turn Off). Publish the settled
  // state explicitly; the renderer needs no refresh of its own.
  statusCallback?.(getRemoteAccessStatus())
}

/**
 * Change this device's permanent address: revoke the current hostname at
 * the issuer, drop the local grant, and — when the tunnel was on — start
 * again, which issues a brand-new hostname. The old address becomes
 * unreachable immediately and cannot be reclaimed.
 *
 * The revoke must succeed before anything is dropped locally; otherwise
 * the issuer would still hold the old record and the next issue would
 * return the old hostname, silently "un-changing" the address.
 *
 * Returns the new URL when the tunnel was restarted, null when the tunnel
 * was off (the new address is issued on the next tunnel start).
 */
export async function resetTunnelAddress(): Promise<string | null> {
  if (isTunnelSafe()) {
    throw new TunnelDisabledByPolicyError()
  }

  if (usesRelay()) {
    throw new Error('Cannot change the public address in relay mode')
  }

  const wasOn = ['running', 'starting'].includes(cloudflare.snapshot().status)

  await stopProviders()
  await revokeNamedTunnel(getDeviceIdentity())
  persistNamedTunnel(null)
  console.log('[Remote] Tunnel address reset, old hostname released')

  let url: string | null = null
  if (wasOn && getServerInfo().running) {
    url = await enableTunnel()
  }
  if (statusCallback) {
    statusCallback(getRemoteAccessStatus())
  }
  return url
}

/**
 * Get current remote access status
 */
export function getRemoteAccessStatus(): RemoteAccessStatus {
  const serverInfo = getServerInfo()
  const provider = active?.provider ?? idleProvider()
  const localIp = getLocalIp()

  return {
    enabled: serverInfo.running,
    server: {
      running: serverInfo.running,
      port: serverInfo.port,
      token: serverInfo.token,
      localUrl: serverInfo.running ? `http://localhost:${serverInfo.port}` : null,
      lanUrl: serverInfo.running && localIp ? `http://${localIp}:${serverInfo.port}` : null
    },
    // The client stays active through pairing and reconnect backoff. Only
    // an authenticated socket is 'running'; 'starting' is still stoppable.
    tunnel: provider.snapshot(),
    clients: serverInfo.clients,
    relayPairing: getRelayPairingState(),
    relay: { ...relayState }
  }
}

/**
 * Set status callback for real-time updates. Events come from the single
 * active provider; a provider switch re-subscribes through assignActive.
 */
export function onRemoteAccessStatusChange(callback: StatusCallback): void {
  statusCallback = callback

  unsubscribe?.()
  const notify = () => statusCallback?.(getRemoteAccessStatus())
  unsubscribe = (active?.provider ?? idleProvider()).subscribe(notify)
}

/**
 * Generate QR code data for easy mobile access.
 *
 * Cloudflare: only the public tunnel URL is encoded — a LAN URL in a QR
 * code fails silently whenever the phone is not on the same Wi-Fi. No
 * tunnel, no QR.
 *
 * Relay: the QR encodes the browser entry, not the dial endpoint. The
 * entry exists from the moment the client is accepted, so a phone can
 * scan during the pairing stage instead of typing the address. It never
 * carries the access password, device credentials or a long-term grant;
 * pairing and login still gate access.
 */
export async function generateQRCode(includeToken: boolean = false): Promise<string | null> {
  const status = getRemoteAccessStatus()

  if (!status.enabled) return null

  let url: string | null = null
  if (status.tunnel.mode === 'relay') {
    if (status.tunnel.status !== 'running' && status.tunnel.status !== 'starting') return null
    url = browserEntryUrl()
  } else if (status.tunnel.status === 'running' && status.tunnel.url) {
    url = status.tunnel.url
    // Optionally include token in URL for auto-login
    if (includeToken && status.server.token) {
      url = `${url}?token=${status.server.token}`
    }
  }
  if (!url) return null

  try {
    const QRCode = await import('qrcode')
    return await QRCode.toDataURL(url, {
      width: 256,
      margin: 2,
      color: {
        dark: '#000000',
        light: '#ffffff'
      }
    })
  } catch (error) {
    console.error('[Remote] Failed to generate QR code:', error)
    return null
  }
}

/**
 * Set a custom password for remote access.
 * @param password Custom password (8-64 chars, mixed case + digit + special)
 * @returns Object with success status and optional error message
 */
export function setCustomPassword(password: string): { success: boolean; error?: string } {
  if (!isServerRunning()) {
    return { success: false, error: 'Remote access is not enabled' }
  }

  const config = readTunnelConfig()
  const result = setCustomAccessToken(password)
  if (result.ok) {
    revokeRelayBrowsers()
    disconnectRemoteControlClients()
    // Persist so the password survives restarts.
    persistRemotePassword(password, config)
    console.log('[Remote] Custom password set successfully')
    // Notify status change
    if (statusCallback) {
      statusCallback(getRemoteAccessStatus())
    }
    return { success: true }
  }
  return { success: false, error: result.error }
}

/**
 * Regenerate a random password for remote access
 */
export function regeneratePassword(): void {
  if (!isServerRunning()) {
    console.log('[Remote] Cannot regenerate password: remote access not enabled')
    return
  }

  const config = readTunnelConfig()
  const newToken = generateAccessToken()
  revokeRelayBrowsers()
  disconnectRemoteControlClients()
  persistRemotePassword(newToken, config)
  console.log('[Remote] Password regenerated')

  // Notify status change
  if (statusCallback) {
    statusCallback(getRemoteAccessStatus())
  }
}

