import { loadProductConfig } from '../../foundation/product-config'
import { getDeviceIdentity } from '../../foundation/device-identity'
import { isManualRelayMode } from '../security-policy'
import { manualEndpoints, type ManualEndpoints } from './manual-relay'
import { getConfig, saveConfig } from '../../foundation/config.service'
import { issueNamedTunnel, revokeNamedTunnel, TunnelIssueError, type NamedTunnelGrant } from './issuer-client'
import { getTunnelStatus, NamedTunnelAuthError, onTunnelStatusChange, startNamedTunnel, startTunnel, stopTunnel } from './tunnel'
import { getRelayPairingState, revokeRelayBrowsers, getRelayError, isRelayClientRunning, onRelayConnectionChange, onRelayPairingChange, readTunnelConfig, startRelayClient, stopRelayClient } from './relay-client'

export type TunnelFallbackReason = 'issuer_unreachable' | 'issuer_rate_limited' | 'issuer_rejected'
type Snapshot = Pick<ReturnType<typeof getTunnelStatus>, 'status' | 'mode' | 'url' | 'error'> & { fallbackReason: TunnelFallbackReason | null }
type Listener = () => void
export interface TunnelProvider {
  start(input: { localPort: number; signal: AbortSignal; manual?: ManualEndpoints }): string | null | Promise<string | null>
  resetAddress?(): Promise<void>
  invalidateSessions?(): void
  relayDetails?(): { relay: typeof relayState; relayPairing: ReturnType<typeof getRelayPairingState> }
  stop(): Promise<void>
  snapshot(): Snapshot
  subscribe(listener: Listener): () => void
}

function events() {
  const listeners = new Set<Listener>()
  return {
    notify: () => listeners.forEach(listener => listener()),
    subscribe(listener: Listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
  }
}

const haloEvents = events()
let relayState: { connected: boolean; name: string | null } = { connected: false, name: null }
onRelayPairingChange(haloEvents.notify)
onRelayConnectionChange((connected, name) => {
  relayState = { connected, name }
  haloEvents.notify()
})
let browserEntry: string | null = null
const halo: TunnelProvider = {
  invalidateSessions: revokeRelayBrowsers,
  relayDetails: () => ({ relay: { ...relayState }, relayPairing: getRelayPairingState() }),
  start({ localPort, signal, manual }) {
    signal.throwIfAborted()
    const { relay } = readTunnelConfig()
    const product = loadProductConfig()
    if (isManualRelayMode()) {
      const current = manualEndpoints(product, relay)
      if (!current || current.serverUrl !== manual?.serverUrl || current.browserUrl !== manual.browserUrl) {
        throw Error('Manual relay configuration changed')
      }
    }
    // Only normalized URLs cross this boundary; never accept a profile CA.
    const trust = manual ?? product.relayTrust
    if (!relay?.serverUrl?.trim() && !trust) throw Error('Missing Halo tunnel endpoint')
    browserEntry = browserEntryUrl(trust, relay?.serverUrl)
    startRelayClient(localPort, product.relayDisplayName?.trim() || product.name, relay, signal, trust)
    return browserEntry
  },
  async stop() { stopRelayClient() },
  snapshot() {
    const error = getRelayError()
    return {
      status: isRelayClientRunning() ? relayState.connected ? 'running' : 'starting' : error ? 'error' : 'stopped',
      // The dial endpoint and the browser entry differ: the entry may pass
      // through a login gateway and keeps the deployment sub-path. It is
      // available from the moment the client is accepted, during pairing.
      mode: 'relay', url: isRelayClientRunning() ? browserEntry : null, error, fallbackReason: null
    }
  },
  subscribe: haloEvents.subscribe
}

/**
 * The URL a paired browser opens. An explicit `relayTrust.browserUrl` from
 * the distribution wins (login gateway, own sub-path); otherwise the entry
 * is derived from the dial endpoint: strip a trailing `/desktop` segment
 * and append the manage route. Never carries a token or device credential.
 */
function browserEntryUrl(trust: ReturnType<typeof loadProductConfig>['relayTrust'], profileUrl?: string): string | null {
  const explicit = trust?.browserUrl
  // Sanitize the explicit entry too: a distribution misconfig must not smuggle
  // credentials, a query or a fragment into the QR code.
  if (explicit !== undefined) {
    try {
      if (typeof explicit !== 'string') throw Error('Invalid browser entry type')
      const url = new URL(explicit)
      if (url.protocol !== 'https:') throw Error('Invalid browser entry protocol')
      url.hash = ''
      url.search = ''
      url.username = ''
      url.password = ''
      return url.href
    } catch {
      console.warn('[Remote] Invalid browser entry; pairing QR unavailable')
      return null
    }
  }
  const serverUrl = trust?.serverUrl?.trim() || profileUrl?.trim()
  if (!serverUrl) return null
  try {
    const base = new URL(serverUrl)
    base.hash = ''
    base.search = ''
    base.username = ''
    base.password = ''
    const segments = base.pathname.replace(/\/+$/, '').split('/')
    if (segments[segments.length - 1] === 'desktop') segments.pop()
    base.pathname = segments.join('/') + '/relay/manage'
    return base.href
  } catch {
    return null
  }
}

function persistNamedTunnel(grant: NamedTunnelGrant | null): void {
  const config = getConfig()
  const remoteAccess = { ...config.remoteAccess }
  if (grant) remoteAccess.namedTunnel = grant
  else delete remoteAccess.namedTunnel
  saveConfig({ ...config, remoteAccess })
}

const cloudEvents = events()
onTunnelStatusChange(cloudEvents.notify)
let fallbackReason: TunnelFallbackReason | null = null
const cloudflare: TunnelProvider = {
  async resetAddress() {
    await revokeNamedTunnel(getDeviceIdentity())
    persistNamedTunnel(null)
  },
  async start({ localPort, signal }) {
    signal.throwIfAborted()
    fallbackReason = null
    async function issue() {
      const grant = await issueNamedTunnel(getDeviceIdentity())
      signal.throwIfAborted()
      persistNamedTunnel(grant)
      return grant
    }
    try {
      const grant = readTunnelConfig().remoteAccess.namedTunnel ?? await issue()
      signal.throwIfAborted()
      try {
        return await startNamedTunnel(localPort, grant)
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof NamedTunnelAuthError)) throw error
        const renewed = await issue()
        signal.throwIfAborted()
        return await startNamedTunnel(localPort, renewed)
      }
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof TunnelIssueError)) throw error
      fallbackReason = error.code === 'ISSUER_RATE_LIMITED' ? 'issuer_rate_limited'
        : error.code === 'ISSUER_REJECTED' ? 'issuer_rejected' : 'issuer_unreachable'
      console.warn('[Remote] Using quick tunnel:', fallbackReason)
      return startTunnel(localPort)
    }
  },
  async stop() {
    fallbackReason = null
    await stopTunnel()
  },
  snapshot() {
    const { status, mode, url, error } = getTunnelStatus()
    return { status, mode, url, error, fallbackReason: mode === 'quick' ? fallbackReason : null }
  },
  subscribe: cloudEvents.subscribe
}

export function configuredProvider(): TunnelProvider {
  const product = loadProductConfig()
  const policy = product.tunnelProvider
  if (policy === 'halo') return halo
  if (policy === 'cloudflare') return cloudflare
  if (policy !== undefined) throw Error('Unknown tunnel provider')
  // Community default is the Cloudflare provider. The relay is only picked
  // when the distribution supplies its trust anchor; a user-entered URL
  // alone no longer changes the backend, and an explicitly pinned relay
  // never falls back to Cloudflare.
  return product.relayTrust ? halo : cloudflare
}
