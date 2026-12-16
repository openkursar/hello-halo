/**
 * Remote device directory — client-side types and response validation for
 * PROTOCOL.md v1. Shared between the renderer's device-directory.api.ts and
 * any tests; deliberately free of platform imports so it can run anywhere.
 *
 * The contract is two same-origin JSON operations:
 *   GET  <directory>devices -> DeviceDirectory
 *   POST <directory>select  -> 204 on success
 * A provider is conforming when it implements those two and injects the
 * discovery meta tag into the pages it serves. Everything else (accounts,
 * pairing, unbinding) is the provider's own surface, not v1's.
 */

/** One selectable device in the directory. */
export interface DirectoryDevice {
  /** Stable device identifier, unique per provider. */
  id: string
  /** Human-facing label. */
  name: string
  /** Whether the device's tunnel is connected right now. */
  online: boolean
  /** Optional enrollment generation for management actions, not a credential. */
  bindingId?: string
  /** Optional display parts. The suffix includes its separator. */
  hostname?: string
  productName?: string
  suffix?: string
}

/** GET devices response body. */
export interface DeviceDirectory {
  /** Device the current browser session is routed to; null = none yet. */
  currentDeviceId: string | null
  devices: DirectoryDevice[]
}

const META_NAME = 'halo-device-directory-v1'

/**
 * Resolve the directory base URL from the page's meta tag, relative to the
 * document. Returns null when the page declares no directory — callers
 * treat that as "no device entry point, no probing".
 */
export function discoverDirectoryUrl(doc: Document = document): string | null {
  const meta = doc.querySelector(`meta[name="${META_NAME}"]`)
  const content = meta?.getAttribute('content')?.trim()
  if (!content) return null
  try {
    // Resolved against the document (baseURI-aware) so reverse-proxy path
    // prefixes survive; trailing slash kept so `${base}devices` composes.
    const url = new URL(content, doc.baseURI)
    if (url.origin !== (doc.location?.origin ?? new URL(doc.baseURI).origin) || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return null
    let href = url.href
    if (!href.endsWith('/')) href += '/'
    return href
  } catch {
    return null
  }
}

/** Type guard: validate a parsed GET devices body (unknown -> typed or null). */
export function validateDeviceDirectory(body: unknown): DeviceDirectory | null {
  if (typeof body !== 'object' || body === null) return null
  const b = body as Record<string, unknown>
  const currentDeviceId =
    typeof b.currentDeviceId === 'string' ? b.currentDeviceId : null
  if (!Array.isArray(b.devices)) return null
  const devices: DirectoryDevice[] = []
  for (const d of b.devices) {
    if (typeof d !== 'object' || d === null) return null
    const dev = d as Record<string, unknown>
    if (typeof dev.id !== 'string' || dev.id === '') return null
    if (typeof dev.name !== 'string') return null
    if (typeof dev.online !== 'boolean') return null
    const device: DirectoryDevice = { id: dev.id, name: dev.name, online: dev.online }
    if (typeof dev.bindingId === 'string') device.bindingId = dev.bindingId
    if (typeof dev.hostname === 'string') device.hostname = dev.hostname
    if (typeof dev.productName === 'string') device.productName = dev.productName
    if (typeof dev.suffix === 'string') device.suffix = dev.suffix
    devices.push(device)
  }
  return { currentDeviceId, devices }
}
