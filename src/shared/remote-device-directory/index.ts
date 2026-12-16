// Keep directory discovery and validation free of platform imports.

export interface DirectoryDevice {
  /** Stable device identifier, unique per provider. */
  id: string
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

export interface DeviceDirectory {
  /** Device the current browser session is routed to; null = none yet. */
  currentDeviceId: string | null
  devices: DirectoryDevice[]
}

const META_NAME = 'halo-device-directory-v1'

/** Return the same-origin directory base or null; never probe undeclared endpoints. */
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
