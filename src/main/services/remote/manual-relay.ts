import type { getConfig } from '../../foundation/config.service'
import type { ProductConfig } from '../../foundation/product-config'

type Profile = ReturnType<typeof getConfig>['relay']
export interface ManualEndpoints { serverUrl: string; browserUrl: string }

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https:\/\/[^/]/i.test(value) || /[\s\\?#]/.test(value)) return
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.port === '0' || url.username || url.password || value.split('/')[2].includes('@')) return
    if (Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return
    return url.href
  } catch { return }
}

// The profile chooses destinations, never the provider or certificate roots.
export function manualEndpoints(product: ProductConfig, profile: Profile, restore = false): ManualEndpoints | undefined {
  if (product.security?.allowConfiguredRelay !== true || product.security.tunnelSafe !== true) return
  if (product.tunnelProvider !== 'halo' || product.relayTrust !== undefined) return
  const serverUrl = httpsUrl(profile?.serverUrl)
  const browserUrl = httpsUrl(profile?.browserUrl)
  if (!profile || !serverUrl || !browserUrl) return
  // Never replay a credential from another server (including legacy unbound tokens).
  if ((profile.deviceToken || restore) && profile.approvedServerUrl !== serverUrl) return
  if (restore && profile.approvedBrowserUrl !== browserUrl) return
  return { serverUrl, browserUrl }
}
