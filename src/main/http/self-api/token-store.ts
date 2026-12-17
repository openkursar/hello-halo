/**
 * In-memory credentials for the self-API loopback listener. Deliberately
 * separate from `http/auth/token-store.ts` (the remote-access credential):
 * the two must never accept each other's token, so keeping them as
 * independent modules with independent state makes that a structural
 * property instead of a rule someone could accidentally violate.
 *
 * Tokens are reused per space and optional digital-human caller. A route may
 * require that caller identity and apply its own membership and permission checks.
 *
 * Never persisted — there is nothing to pair with and nothing to survive a
 * restart for.
 */

import { createHash, randomBytes, timingSafeEqual } from 'crypto'

interface SelfApiCaller {
  appId?: string
}

interface TokenEntry {
  expected: Buffer
  caller: SelfApiCaller
}

const tokensBySpace = new Map<string, Map<string | undefined, string>>()
const entriesByDigest = new Map<string, TokenEntry>()
const missingToken = Buffer.alloc(64)

function tokenDigest(token: Buffer): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Reuse credentials across warm-ups and turns, never across distinct callers. */
export function issueSelfApiToken(spaceId: string, appId?: string): string {
  let tokens = tokensBySpace.get(spaceId)
  if (!tokens) {
    tokens = new Map()
    tokensBySpace.set(spaceId, tokens)
  }
  const existing = tokens.get(appId)
  if (existing) return existing

  const token = randomBytes(32).toString('hex')
  const expected = Buffer.from(token)
  tokens.set(appId, token)
  entriesByDigest.set(tokenDigest(expected), { expected, caller: { appId } })
  return token
}

/** A digital human can have moved spaces since it first acquired a credential. */
export function revokeAppTokens(appId: string): void {
  for (const [spaceId, tokens] of tokensBySpace) {
    const token = tokens.get(appId)
    if (!token) continue
    entriesByDigest.delete(tokenDigest(Buffer.from(token)))
    tokens.delete(appId)
    if (!tokens.size) tokensBySpace.delete(spaceId)
  }
}

/** Test-only: drop every issued token so isolation tests don't leak state across cases. */
export function resetSelfApiTokens(): void {
  tokensBySpace.clear()
  entriesByDigest.clear()
}

/** Index by digest, never a raw secret prefix. Compare fixed-size bytes even on misses. */
export function resolveSelfApiCaller(candidate: string): Readonly<SelfApiCaller> | null {
  if (typeof candidate !== 'string' || candidate.length !== missingToken.length) return null
  const provided = Buffer.from(candidate)
  if (provided.length !== missingToken.length) return null
  const entry = entriesByDigest.get(tokenDigest(provided))
  return timingSafeEqual(entry?.expected ?? missingToken, provided) && entry ? entry.caller : null
}

export function resolveSelfApiToken(candidate: string): boolean {
  return resolveSelfApiCaller(candidate) !== null
}
