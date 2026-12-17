/**
 * The self-API loopback listener and the public remote-access listener must
 * never accept each other's credential — they are independent modules with
 * independent in-memory state so that guarantee is structural, not just a
 * convention. This locks both directions down explicitly.
 */

import { describe, it, expect, beforeEach } from 'vitest'

import { validateToken, setCustomAccessToken, clearAccessToken } from '../../../../src/main/http/auth/token-store'
import { issueSelfApiToken, resolveSelfApiCaller, resolveSelfApiToken, resetSelfApiTokens, revokeAppTokens } from '../../../../src/main/http/self-api/token-store'

const REMOTE_ACCESS_TOKEN = 'Aa1!Aa1!'
const SPACE_ID = 'space-1'

describe('self-API / remote-access token isolation', () => {
  beforeEach(() => {
    clearAccessToken()
    resetSelfApiTokens()
  })

  it('rejects the self-API token on the public remote-access listener', () => {
    setCustomAccessToken(REMOTE_ACCESS_TOKEN)
    const selfToken = issueSelfApiToken(SPACE_ID)

    expect(validateToken(selfToken)).toBe(false)
    expect(validateToken(REMOTE_ACCESS_TOKEN)).toBe(true)
  })

  it('reuses tokens only for the same caller within a space', () => {
    const first = issueSelfApiToken(SPACE_ID, 'first-app')
    const second = issueSelfApiToken(SPACE_ID, 'second-app')
    expect(issueSelfApiToken(SPACE_ID, 'first-app')).toBe(first)
    expect(second).not.toBe(first)
    expect(resolveSelfApiCaller(first)?.appId).toBe('first-app')
    expect(resolveSelfApiCaller(second)?.appId).toBe('second-app')
    expect(resolveSelfApiCaller(issueSelfApiToken(SPACE_ID))?.appId).toBeUndefined()
  })

  it('isolates the same app across spaces and clears both lookup directions on reset', () => {
    const first = issueSelfApiToken(SPACE_ID, 'app')
    const other = issueSelfApiToken('space-2', 'app')
    expect(other).not.toBe(first)
    expect(resolveSelfApiCaller('é'.repeat(first.length))).toBeNull()
    expect(resolveSelfApiCaller(first.slice(1))).toBeNull()
    resetSelfApiTokens()
    expect(resolveSelfApiCaller(first)).toBeNull()
    expect(resolveSelfApiCaller(other)).toBeNull()
    expect(issueSelfApiToken(SPACE_ID, 'app')).not.toBe(first)
  })

  it('revokes an uninstalled caller across spaces without disturbing other callers', () => {
    const old = issueSelfApiToken(SPACE_ID, 'removed')
    const moved = issueSelfApiToken('next', 'removed')
    const owner = issueSelfApiToken(SPACE_ID)
    const other = issueSelfApiToken('next', 'other')
    revokeAppTokens('removed')
    expect(resolveSelfApiCaller(old)).toBeNull()
    expect(resolveSelfApiCaller(moved)).toBeNull()
    expect(issueSelfApiToken('next', 'removed')).not.toBe(moved)
    expect(resolveSelfApiToken(owner)).toBe(true)
    expect(resolveSelfApiCaller(other)?.appId).toBe('other')
  })

  it('rejects the remote-access token on the self-API loopback listener', () => {
    setCustomAccessToken(REMOTE_ACCESS_TOKEN)
    const selfToken = issueSelfApiToken(SPACE_ID)

    expect(resolveSelfApiToken(REMOTE_ACCESS_TOKEN)).toBe(false)
    expect(resolveSelfApiToken(selfToken)).toBe(true)
  })
})
