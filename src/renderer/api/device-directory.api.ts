/**
 * device-directory API — the renderer's single access point for the remote
 * device directory (src/shared/remote-device-directory/PROTOCOL.md v1).
 *
 * All discovery, request and validation lives here; pages never probe
 * provider endpoints themselves and never brand-check the provider. No
 * declared meta tag -> getDeviceDirectory() returns null and the caller
 * renders nothing (plain web / Android behavior unchanged).
 */
import {
  discoverDirectoryUrl,
  validateDeviceDirectory,
  type DeviceDirectory,
} from '../../shared/remote-device-directory'

/** Preserve an external proxy prefix, e.g. /halo/api/relay/ → /halo/relay/manage. */
export function relayManageUrl(): string {
  const base = discoverDirectoryUrl()
  return base ? new URL('../../relay/manage', base).href : '/relay/manage'
}

/** Fetch the directory, or null when the page declares none / the call
 *  failed (offline provider, auth wall). Callers treat null as "no entry". */
export async function getDeviceDirectory(): Promise<DeviceDirectory | null> {
  const base = discoverDirectoryUrl()
  if (!base) return null
  try {
    const res = await fetch(`${base}devices`, { credentials: 'same-origin' })
    if (!res.ok) return null
    return validateDeviceDirectory(await res.json())
  } catch {
    return null
  }
}

/**
 * Ask the provider to route this browser session to a device.
 * True = switched (204; caller reloads). False = not switched — the
 * session stays on the current device; the caller surfaces the failure.
 */
export async function selectDevice(deviceId: string): Promise<boolean> {
  const base = discoverDirectoryUrl()
  if (!base) return false
  try {
    const res = await fetch(`${base}select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId }),
      credentials: 'same-origin',
    })
    return res.ok
  } catch {
    return false
  }
}

/** GET <directory>session response (provider's own surface, same base). */
export interface RelaySession {
  /** Watermark text the app should render for this session. */
  watermark: string
}

/**
 * Fetch this browser session's relay identity (watermark source). Null when
 * the page declares no directory, the call failed, or the body is unusable —
 * callers render no watermark in all those cases.
 */
export async function getRelaySession(): Promise<RelaySession | null> {
  const base = discoverDirectoryUrl()
  if (!base) return null
  try {
    const res = await fetch(`${base}session`, { credentials: 'same-origin' })
    if (!res.ok) return null
    const body = await res.json()
    if (typeof body !== 'object' || body === null) return null
    const watermark = (body as Record<string, unknown>).watermark
    if (typeof watermark !== 'string' || watermark === '') return null
    return { watermark }
  } catch {
    return null
  }
}
