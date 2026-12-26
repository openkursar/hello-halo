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

// A listed id alone cannot authorize audio: a gateway may expose the same id on different plans.
const reads = new Map<string, ReadonlyMap<string, boolean | undefined>>()

function identityOf(apiKey: string | undefined, apiUrl: string | undefined): string {
  const digest = createHash('sha256').update(normalizeApiKey(apiKey)).digest('hex').slice(0, 16)
  return `${gatewayBaseUrl(apiUrl)}\n${digest}`
}

// Duplicate ids share one audio policy. A missing declaration is neutral; an explicit denial wins.
export function catalogAudioById(models: readonly { id: string; audioInput?: boolean }[]): Map<string, boolean | undefined> {
  const declarations = new Map<string, boolean | undefined>()
  for (const model of models) {
    const previous = declarations.get(model.id)
    if (previous !== false) declarations.set(model.id, model.audioInput ?? previous)
  }
  return declarations
}

/** Remember the ids a read of this endpoint returned, replacing what an earlier read of it said. */
export function noteModelListRead(apiKey: string | undefined, apiUrl: string | undefined, models: readonly { id: string; audioInput?: boolean }[]): void {
  if (!normalizeApiKey(apiKey) || !gatewayBaseUrl(apiUrl)) return
  const identity = identityOf(apiKey, apiUrl)
  reads.delete(identity)
  if (models.length === 0 || models.length > MAX_IDS_PER_ENDPOINT) return
  reads.set(identity, catalogAudioById(models))
  if (reads.size > MAX_ENDPOINTS) reads.delete(reads.keys().next().value as string)
}

/** The last listing and its audio declarations for this address and key. */
export function modelListReadFrom(apiKey: string | undefined, apiUrl: string | undefined): ReadonlyMap<string, boolean | undefined> | undefined {
  return reads.get(identityOf(apiKey, apiUrl))
}

/** Forget every read; for tests. */
export function forgetModelListReads(): void {
  reads.clear()
}
