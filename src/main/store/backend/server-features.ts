/**
 * What the primary source says it offers, from its capability handshake.
 * Caching and failure policy belong to the driver (DESIGN.md §3.3); this only
 * reads the answer.
 */

import { getPrimaryRegistry } from '../registry.service'
import { getAdapter } from '../adapters'
import type { ServerFeatures } from '../../../shared/store/store-types'

/**
 * Handshake with the primary source. Null when there is no enabled primary
 * source, or its driver has no handshake (catalog-only protocol).
 */
export async function primaryServerFeatures(): Promise<ServerFeatures | null> {
  const primary = getPrimaryRegistry()
  if (!primary) return null
  return (await getAdapter(primary).serverFeatures?.(primary)) ?? null
}

/**
 * Whether the primary source offers command-line tools. The one switch for
 * the CLI catalog: whether it is read, whether anything keeps it fresh, and
 * whether the store shows its entry.
 */
export async function primaryOffersCliTools(): Promise<boolean> {
  return (await primaryServerFeatures())?.cliTools === true
}
