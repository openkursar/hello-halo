/**
 * Remote Access module — lets other devices reach this Halo over HTTP.
 *
 * The coordinator drives the injected HTTP host and the configured tunnel
 * provider. HTTP consumes the independent access.ts entry to avoid loading
 * the coordinator from its own request handlers.
 *
 * The tunnel and issuer internals are implementation details of the
 * coordinator — only the coordinator surface and the error/grant types that
 * cross the IPC boundary are re-exported here.
 */

export {
  registerRemoteHost,
  enableRemoteAccess,
  disableRemoteAccess,
  shutdownRemoteAccess,
  enableTunnel,
  disableTunnel,
  resetTunnelAddress,
  getRemoteAccessStatus,
  onRemoteAccessStatusChange,
  generateQRCode,
  setCustomPassword,
  regeneratePassword,
  type RemoteAccessStatus,
  type TunnelFallbackReason,
} from './service'

export {
  TunnelIssueError,
  type NamedTunnelGrant,
} from './issuer-client'
