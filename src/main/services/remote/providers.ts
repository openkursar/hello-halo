import { loadProductConfig } from '../../foundation/product-config'
import { getDeviceIdentity } from '../../foundation/device-identity'
import { getConfig, saveConfig } from '../../foundation/config.service'
import { issueNamedTunnel, TunnelIssueError, type NamedTunnelGrant } from './issuer-client'
import { getTunnelStatus, NamedTunnelAuthError, onTunnelStatusChange, startNamedTunnel, startTunnel, stopTunnel } from './tunnel'
import { getRelayError, isRelayClientRunning, onRelayConnectionChange, onRelayPairingChange, readTunnelConfig, startRelayClient, stopRelayClient } from './relay-client'

export type TunnelFallbackReason = 'issuer_unreachable' | 'issuer_rate_limited' | 'issuer_rejected'
type Snapshot = Pick<ReturnType<typeof getTunnelStatus>, 'status' | 'mode' | 'url' | 'error'> & { fallbackReason: TunnelFallbackReason | null }
type Listener = () => void
export interface TunnelProvider {
  start(input: { localPort: number; signal: AbortSignal }): string | Promise<string>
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
export let relayState: { connected: boolean; name: string | null } = { connected: false, name: null }
onRelayPairingChange(haloEvents.notify)
onRelayConnectionChange((connected, name) => {
  relayState = { connected, name }
  haloEvents.notify()
})
export const halo: TunnelProvider = {
  start({ localPort, signal }) {
    signal.throwIfAborted()
    const { relay } = readTunnelConfig()
    const product = loadProductConfig()
    if (!relay?.serverUrl?.trim() && !product.relayTrust) throw Error('Missing Halo tunnel endpoint')
    startRelayClient(localPort, product.relayDisplayName?.trim() || product.name, relay, signal, product.relayTrust)
    return '' // accepted; only the connection callback reports online
  },
  async stop() { stopRelayClient() },
  snapshot() {
    const error = getRelayError()
    return {
      status: isRelayClientRunning() ? relayState.connected ? 'running' : 'starting' : error ? 'error' : 'stopped',
      mode: 'relay', url: null, error, fallbackReason: null
    }
  },
  subscribe: haloEvents.subscribe
}

export function persistNamedTunnel(grant: NamedTunnelGrant | null): void {
  const config = getConfig()
  const remoteAccess = { ...config.remoteAccess }
  if (grant) remoteAccess.namedTunnel = grant
  else delete remoteAccess.namedTunnel
  saveConfig({ ...config, remoteAccess })
}

const cloudEvents = events()
onTunnelStatusChange(cloudEvents.notify)
let fallbackReason: TunnelFallbackReason | null = null
export const cloudflare: TunnelProvider = {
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
  const policy = loadProductConfig().tunnelProvider
  if (policy === 'halo') return halo
  if (policy === 'cloudflare') return cloudflare
  if (policy !== undefined) throw Error('Unknown tunnel provider')
  return readTunnelConfig().relay?.serverUrl?.trim() ? halo : cloudflare
}
