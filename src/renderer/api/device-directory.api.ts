/**
 * device-directory API — the renderer's single access point for the remote
 * device directory (src/shared/remote-device-directory/PROTOCOL.md v1).
 *
 * All discovery, request and validation lives here; pages never probe
 * provider endpoints themselves and never brand-check the provider. No
 * declared meta tag -> getDeviceDirectory() returns null and the caller
 * renders nothing (plain web / Android behavior unchanged).
 */
import { discoverDirectoryUrl } from '../../shared/remote-device-directory'

/**
 * Provider session identity (watermark source). Same discovery base as
 * the directory: GET <directory>session -> { relay, user, watermark }.
 * Null when the page declares no directory or the call failed — callers
 * then render no watermark.
 */
export interface RelaySession {
  user: string
  watermark: string
}

export async function getRelaySession(): Promise<RelaySession | null> {
  const base = discoverDirectoryUrl()
  if (!base) return null
  try {
    const res = await fetch(`${base}session`, { credentials: 'same-origin' })
    if (!res.ok) return null
    const body: unknown = await res.json()
    if (typeof body !== 'object' || body === null) return null
    const b = body as Record<string, unknown>
    if (b.relay !== true) return null
    if (typeof b.user !== 'string' || typeof b.watermark !== 'string') return null
    return { user: b.user, watermark: b.watermark }
  } catch {
    return null
  }
}

/**
 * URL of the provider's own device-management page. Derived from the
 * declared directory base by swapping the trailing `api/relay/` segment
 * for `relay/manage` — path-prefix mounts are preserved. Null when the
 * page declares no directory.
 */
export function getRelayManageUrl(): string | null {
  const base = discoverDirectoryUrl()
  if (!base) return null
  const suffix = 'api/relay/'
  return base.endsWith(suffix)
    ? base.slice(0, -suffix.length) + 'relay/manage'
    : base + 'relay/manage'
}
