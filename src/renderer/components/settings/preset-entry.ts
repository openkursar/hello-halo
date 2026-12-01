import type { AISource } from '../../types'
import type { AuthProviderConfig } from '../../../shared/types'
import { sameGatewayAddress } from '../../../shared/gateway-address'
import { resolveLocalizedText } from '../../../shared/types'

/** Whether `source` is a preset account made from `entry`. */
export function isAccountOfPreset(source: Pick<AISource, 'isPreset' | 'apiUrl'>, entry: AuthProviderConfig): boolean {
  return source.isPreset === true && sameGatewayAddress(entry.preset?.baseUrl, source.apiUrl)
}

/**
 * The product entry a preset account was created from. The account keeps its
 * gateway address, not the entry's name, so the address identifies it, whether
 * stored as the base URL or as the chat endpoint a connection test normalised
 * it to: the entry supplies what the account does not store (models path,
 * preferred models). Undefined for accounts that are not presets, or whose
 * entry the product no longer lists.
 */
export function presetEntryFor(
  providers: readonly AuthProviderConfig[],
  source: Pick<AISource, 'isPreset' | 'apiUrl'> | undefined
): AuthProviderConfig | undefined {
  if (!source?.isPreset) return undefined
  return providers.find(provider => sameGatewayAddress(provider.preset?.baseUrl, source.apiUrl))
}

/** The name a new account of this entry gets: the entry's `accountName`, else its title. */
export function defaultAccountName(entry: AuthProviderConfig, language: string): string {
  return resolveLocalizedText(entry.preset?.accountName ?? entry.displayName, language)
}
