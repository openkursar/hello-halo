import { loadProductConfig } from '../../foundation/product-config'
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
import {
  startTunnel,
  startNamedTunnel,
  stopTunnel,
  getTunnelStatus,
  onTunnelStatusChange,
  TunnelDisabledByPolicyError,
  NamedTunnelAuthError,
  type TunnelMode,
} from './tunnel'
import {
  issueNamedTunnel,
  revokeNamedTunnel,
  TunnelIssueError,
  type NamedTunnelGrant,
} from './issuer-client'
import { getDeviceIdentity } from '../../foundation/device-identity'
import { getLocalIp } from '../../foundation/host-identity'
import { getConfig, saveConfig } from '../../foundation/config.service'
import {
  setCustomAccessToken,
  generateAccessToken,
  encodeForStorage,
  CredentialRestoreError,
  logAuthEvent,
} from '../../http/auth/index'
import { isTunnelSafe } from '../security-policy'
import { setClientsChangedHandler } from '../../http/websocket'
import {
  readTunnelConfig,
  startRelayClient,
  revokeRelayBrowsers,
  stopRelayClient,
  isRelayClientRunning,
  getRelayPairingState,
  getRelayError,
  onRelayPairingChange,
  onRelayConnectionChange,
  type RelayPairingState
} from './relay-client'

export type { RelayPairingState } from './relay-client'

// In-memory relay connection state, pushed to the UI like every other
// remote-access state change.
let relayConnected = false
let relayName: string | null = null

// A relay owns the tunnel even when stopped. Never offer a destructive
// hostname reset on an unreadable config (getConfig falls back to defaults).
function usesRelay(): boolean {
  if (isRelayClientRunning()) return true
  try {
    return Boolean(readTunnelConfig().relay?.serverUrl?.trim())
  } catch {
    return true
  }
}

// Pairing-code changes (issued / redeemed / expired) push a fresh status to
// the UI just like tunnel state changes do.
onRelayPairingChange(() => {
  if (statusCallback) {
    statusCallback(getRemoteAccessStatus())
  }
})

onRelayConnectionChange((connected, name) => {
  relayConnected = connected
  relayName = name
  if (statusCallback) {
    statusCallback(getRemoteAccessStatus())
  }
})

// Remote-client membership (join / leave / keepalive reap) pushes a fresh
// status too: the settings page fetches on toggle, and a relay client takes
// seconds to re-dial after the tunnel restarts — without this push the page
// would sit on the stale mid-reconnect snapshot (empty list right after
// enabling, "ghost" devices right after disabling).
setClientsChangedHandler(() => {
  if (statusCallback) {
    statusCallback(getRemoteAccessStatus())
  }
})

/**
 * Persist the access token to config so it survives restarts. The token
 * is encoded through {@link encodeForStorage}: plain when the open-
 * source default is in effect, SM4-CBC + HMAC-SM3 wrapped when
 * `credentialAtRestSafe` is on.
 */
function persistRemotePassword(token: string): void {
  const config = getConfig()
  saveConfig({
    ...config,
    remoteAccess: {
      ...config.remoteAccess,
      password: encodeForStorage(token)
    }
  })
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
  /** Per-client detail for the "who is connected" display. */
  clientList: Array<{
    id: string
    ip: string
    remoteUser: string | null
    userAgent: string
    connectedAt: number
    authenticated: boolean
  }>
  /**
   * Live relay pairing state: non-null while this desktop is showing a
   * 6-digit code awaiting the phone's confirmation. Null = paired or idle.
   */
  relayPairing: RelayPairingState | null
  /** Reverse-tunnel state: connected name, or disconnected. */
  relay: {
    connected: boolean
    name: string | null
  }
}

export type TunnelFallbackReason =
  | 'issuer_unreachable'
  | 'issuer_rate_limited'
  | 'issuer_rejected'

// In-memory only: meaningful just while a quick fallback tunnel is running.
let tunnelFallbackReason: TunnelFallbackReason | null = null

// Callback for status updates
type StatusCallback = (status: RemoteAccessStatus) => void
let statusCallback: StatusCallback | null = null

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

  // NOTE: the reverse-tunnel relay is deliberately NOT started here. Remote
  // access (LAN/localhost) and outbound tunneling are separate concerns with
  // separate switches: enabling LAN-only access must not dial out. The relay
  // starts from enableTunnel() when relay is the configured tunnel type.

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
  await stopTunnel()
  stopRelayClient()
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
  await stopTunnel()
  stopRelayClient()
  stopHttpServer()
}

/** Persist (or clear) the named-tunnel grant inside remoteAccess. */
function persistNamedTunnel(grant: NamedTunnelGrant | null): void {
  const config = getConfig()
  const remoteAccess = { ...config.remoteAccess }
  if (grant) {
    remoteAccess.namedTunnel = grant
  } else {
    delete remoteAccess.namedTunnel
  }
  saveConfig({ ...config, remoteAccess })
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
 * When `relay.serverUrl` is configured, the reverse-tunnel relay IS this
 * device's tunnel: enableTunnel starts the relay client (outbound WS dial)
 * instead of a cloudflared process, and disableTunnel stops it. LAN-only
 * remote access (enableRemoteAccess) never starts either — outbound
 * tunneling is a separate user decision with a separate switch, whichever
 * tunnel type the deployment uses.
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

  // Relay deployment: the reverse-tunnel relay is the tunnel. Status flows
  // through onRelayConnectionChange into the same tunnel status block, so
  // the UI keeps a single tunnel switch regardless of tunnel type.
  const config = readTunnelConfig()
  if (config.relay?.serverUrl?.trim()) {
    const product = loadProductConfig()
    startRelayClient(serverInfo.port, product.relayDisplayName?.trim() || product.name, config.relay)
    try {
      persistTunnelEnabled(true)
    } catch (error) {
      // A failed enable must not leave an invisible background dial loop.
      stopRelayClient()
      throw error
    }
    if (statusCallback) {
      statusCallback(getRemoteAccessStatus())
    }
    return '' // relay devices are addressed by name, not by a public URL
  }

  let url: string
  tunnelFallbackReason = null
  try {
    let grant = config.remoteAccess.namedTunnel
    if (!grant) {
      grant = await issueNamedTunnel(getDeviceIdentity())
      persistNamedTunnel(grant)
    }
    try {
      url = await startNamedTunnel(serverInfo.port, grant)
    } catch (err) {
      if (!(err instanceof NamedTunnelAuthError)) throw err
      console.warn('[Remote] Named tunnel credentials rejected, re-issuing:', err.message)
      grant = await issueNamedTunnel(getDeviceIdentity())
      persistNamedTunnel(grant)
      url = await startNamedTunnel(serverInfo.port, grant)
    }
  } catch (err) {
    if (!(err instanceof TunnelIssueError)) throw err
    tunnelFallbackReason =
      err.code === 'ISSUER_RATE_LIMITED'
        ? 'issuer_rate_limited'
        : err.code === 'ISSUER_REJECTED'
          ? 'issuer_rejected'
          : 'issuer_unreachable'
    console.warn(
      `[Remote] Falling back to quick tunnel (${tunnelFallbackReason}):`,
      err.message,
    )
    try {
      url = await startTunnel(serverInfo.port)
    } catch (quickErr) {
      tunnelFallbackReason = null
      throw quickErr
    }
  }

  persistTunnelEnabled(true)
  // Push so the settings page reflects mode + fallback reason immediately.
  if (statusCallback) {
    statusCallback(getRemoteAccessStatus())
  }
  return url
}

/**
 * Stop tunnel. Always allowed — even when `tunnelSafe` is on we want the
 * service to clean up any tunnel state that might have been persisted before
 * the policy flag was flipped on. Covers both tunnel types: the relay client
 * (relay deployments) and the cloudflared process.
 */
export async function disableTunnel(): Promise<void> {
  stopRelayClient()
  await stopTunnel()
  tunnelFallbackReason = null
  persistTunnelEnabled(false)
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

  const wasOn = getTunnelStatus().status === 'running' || getTunnelStatus().status === 'starting'

  await stopTunnel()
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
  const tunnelStatus = getTunnelStatus()
  const relayError = getRelayError()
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
    tunnel: usesRelay() ? {
      status: isRelayClientRunning()
        ? relayConnected ? 'running' : 'starting'
        : relayError ? 'error' : 'stopped',
      url: null,
      error: relayError,
      mode: 'relay',
      fallbackReason: null
    } : {
      status: tunnelStatus.status,
      url: tunnelStatus.url,
      error: tunnelStatus.error,
      mode: tunnelStatus.mode,
      fallbackReason: tunnelStatus.mode === 'quick' ? tunnelFallbackReason : null
    },
    clients: serverInfo.clients,
    clientList: serverInfo.clientList,
    relayPairing: getRelayPairingState(),
    relay: { connected: relayConnected, name: relayName }
  }
}

/**
 * Set status callback for real-time updates
 */
export function onRemoteAccessStatusChange(callback: StatusCallback): void {
  statusCallback = callback

  // Also listen to tunnel status changes
  onTunnelStatusChange(() => {
    if (statusCallback) {
      statusCallback(getRemoteAccessStatus())
    }
  })
}

/**
 * Generate QR code data for easy mobile access.
 *
 * Only the public tunnel URL is encoded — a LAN URL in a QR code fails
 * silently whenever the phone is not on the same Wi-Fi, which reads as a
 * bug. No tunnel, no QR.
 */
export async function generateQRCode(includeToken: boolean = false): Promise<string | null> {
  const status = getRemoteAccessStatus()

  if (!status.enabled || status.tunnel.status !== 'running' || !status.tunnel.url) {
    return null
  }

  let url = status.tunnel.url

  // Optionally include token in URL for auto-login
  if (includeToken && status.server.token) {
    url = `${url}?token=${status.server.token}`
  }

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

  const result = setCustomAccessToken(password)
  if (result.ok) {
    revokeRelayBrowsers()
    disconnectRemoteControlClients()
    // Persist so the password survives restarts.
    persistRemotePassword(password)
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

  const newToken = generateAccessToken()
  revokeRelayBrowsers()
  disconnectRemoteControlClients()
  persistRemotePassword(newToken)
  console.log('[Remote] Password regenerated')

  // Notify status change
  if (statusCallback) {
    statusCallback(getRemoteAccessStatus())
  }
}

