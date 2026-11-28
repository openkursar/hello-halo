import { describe, expect, it } from 'vitest'
import { isPasswordRefusal } from '../../../../src/main/services/email-mcp/imap-client'

describe('what counts as the server refusing the password', () => {
  it('counts a failed login without a reason code, or with AUTHENTICATIONFAILED', () => {
    expect(isPasswordRefusal({ authenticationFailed: true })).toBe(true)
    expect(isPasswordRefusal({ authenticationFailed: true, serverResponseCode: 'AUTHENTICATIONFAILED' })).toBe(true)
  })

  it('does not count a temporary refusal or a network fault', () => {
    expect(isPasswordRefusal({ authenticationFailed: true, serverResponseCode: 'UNAVAILABLE' })).toBe(false)
    expect(isPasswordRefusal(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))).toBe(false)
    expect(isPasswordRefusal(undefined)).toBe(false)
  })
})
