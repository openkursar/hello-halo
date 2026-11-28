/**
 * What the primary source says it offers, from its capability handshake.
 * Caching and failure policy belong to the driver (DESIGN.md §3.3); this only
 * reads the answer.
 */

import { getPrimaryRegistry } from '../registry.service'
import { getAdapter } from '../adapters'
import type { ServerFeatures } from '../../../shared/store/store-types'

/** Undefined when the handshake could not be read and nothing is known from before. */
async function readHandshake(): Promise<ServerFeatures | null | undefined> {
  const primary = getPrimaryRegistry()
  if (!primary) return null
  const adapter = getAdapter(primary)
  return adapter.serverFeatures ? adapter.serverFeatures(primary) : null
}

/**
 * Handshake with the primary source. Null when there is no enabled primary
 * source, its driver has no handshake (catalog-only protocol), or it could
 * not be read.
 */
export async function primaryServerFeatures(): Promise<ServerFeatures | null> {
  return (await readHandshake()) ?? null
}

/** `unknown`: the handshake could not be read just now and nothing is known from before. */
export type CliToolsOffer = 'offered' | 'not-offered' | 'unknown'

/**
 * Whether the primary source offers command-line tools. The one switch for
 * the CLI catalog: whether it is read, whether anything keeps it fresh, and
 * whether the store shows its entry.
 */
export async function primaryCliToolsOffer(): Promise<CliToolsOffer> {
  const features = await readHandshake()
  if (features === undefined) return 'unknown'
  return features?.cliTools === true ? 'offered' : 'not-offered'
}
