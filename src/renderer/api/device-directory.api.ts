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
    const res = await fetch(`${base}devices`, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000) })
    if (!res.ok) return null
    return validateDeviceDirectory(await res.json())
  } catch {
    return null
  }
}

/**
 * Ask the provider to route this browser session to a device.
 * Only 204 confirms a switch. After a transport error refresh the directory
 * before acting again: the server may have committed the selection.
 */
export async function selectDevice(deviceId: string): Promise<boolean> {
  return (await requestSelection(deviceId)).ok
}

type ChangeResult = {
  ok: boolean; deviceId?: string; error?: 'invalid_code' | 'capacity' | 'rejected'
}

function selectionResult(response: Response): ChangeResult {
  if (response.redirected) return { ok: false }
  if (response.status === 204) return { ok: true }
  if ([400, 401, 403, 404, 405, 409, 422, 429].includes(response.status)) return { ok: false, error: 'rejected' }
  return { ok: false }
}

export async function requestSelection(deviceId: string): Promise<ChangeResult> {
  const base = discoverDirectoryUrl()
  if (!base) return { ok: false, error: 'rejected' }
  try {
    return selectionResult(await fetch(`${base}select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId }),
      credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(15000),
    }))
  } catch {
    return { ok: false }
  }
}

// These operations are only exposed by the official manager, not directory v1.
export async function manageEnrollment(action: 'pairing' | 'unbind' | 'select', fields: Record<string, string>): Promise<ChangeResult> {
  const base = discoverDirectoryUrl()
  if (!base || !document.querySelector('meta[name="halo-binding"]')) return { ok: false }
  const url = new URL(action === 'pairing' ? '../../pairing' : action, base)
  const response = await fetch(url, {
    method: 'POST', body: new URLSearchParams(fields), credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(15000)
  })
  if (action === 'select') return selectionResult(response)
  if (action === 'unbind') return { ok: response.ok }
  const result = await response.json()
  if (response.ok && typeof result?.deviceId === 'string') return { ok: true, deviceId: result.deviceId }
  const error = result?.error
  return { ok: false, error: error === 'invalid_code' || error === 'capacity' ? error : undefined }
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
    if (!document.querySelector('meta[name="halo-binding"]')) return null
    const res = await fetch(`${base}session`, { credentials: 'same-origin', redirect: 'error' })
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
