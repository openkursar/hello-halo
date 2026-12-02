/**
 * Which model ids an endpoint listed, as a read in this process saw them,
 * kept per endpoint (address and key) so a list a client saves can be told
 * from one it typed: a saved list whose models were all read for the same
 * endpoint came from that endpoint. Memory only, bounded, forgotten at exit;
 * an account whose list no read vouches for keeps the older-account rule.
 */

import { createHash } from 'crypto'
import { normalizeApiKey } from '../../../shared/api-key'
import { gatewayBaseUrl } from '../../../shared/gateway-address'

const MAX_ENDPOINTS = 32
const MAX_IDS_PER_ENDPOINT = 5000

const reads = new Map<string, ReadonlySet<string>>()

function identityOf(apiKey: string | undefined, apiUrl: string | undefined): string {
  const digest = createHash('sha256').update(normalizeApiKey(apiKey)).digest('hex').slice(0, 16)
  return `${gatewayBaseUrl(apiUrl)}\n${digest}`
}

/** Remember the ids a read of this endpoint returned, replacing what an earlier read of it said. */
export function noteModelListRead(apiKey: string | undefined, apiUrl: string | undefined, models: readonly { id: string }[]): void {
  if (!normalizeApiKey(apiKey) || !gatewayBaseUrl(apiUrl) || models.length === 0 || models.length > MAX_IDS_PER_ENDPOINT) return
  const identity = identityOf(apiKey, apiUrl)
  reads.delete(identity)
  reads.set(identity, new Set(models.map(model => model.id)))
  if (reads.size > MAX_ENDPOINTS) reads.delete(reads.keys().next().value as string)
}

/** The ids a read of this endpoint returned, if one did in this process. */
export function modelIdsReadFrom(apiKey: string | undefined, apiUrl: string | undefined): ReadonlySet<string> | undefined {
  return reads.get(identityOf(apiKey, apiUrl))
}

/** Forget every read; for tests. */
export function forgetModelListReads(): void {
  reads.clear()
}
