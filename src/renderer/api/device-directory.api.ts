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
