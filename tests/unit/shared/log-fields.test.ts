import { describe, expect, it } from 'vitest'
import { logChallenge, logHost } from '../../../src/shared/log-fields'

describe('logHost', () => {
  it('names the host and port and nothing that could carry a credential', () => {
    expect(logHost('https://user:secret@gateway.example:8443/private/v1/chat/completions?key=abc#frag')).toBe('gateway.example:8443')
    expect(logHost('http://192.0.2.10/public/v1/models')).toBe('192.0.2.10')
  })

  it('says so when there is no address to name', () => {
    expect(logHost('not a url')).toBe('unparseable')
    expect(logHost('')).toBe('')
    expect(logHost(undefined)).toBe('')
  })
})

describe('logChallenge', () => {
  it('keeps the scheme and the error code only', () => {
    expect(logChallenge('Bearer realm="gateway", error="invalid_token", error_description="token sk-leak expired"')).toBe('Bearer error=invalid_token')
    expect(logChallenge('Basic realm="admin console"')).toBe('Basic')
    expect(logChallenge('Bearer')).toBe('Bearer')
  })

  it('never interprets arbitrary gateway text as a loggable scheme or error code', () => {
    expect(logChallenge('Bearer error="fixturesecret"')).toBe('Bearer')
    expect(logChallenge('Bearer error="invalid_token-fixturesecret"')).toBe('Bearer')
    expect(logChallenge('fixture-secret')).toBe('other')
  })

  it('says none when there is no challenge', () => {
    expect(logChallenge(null)).toBe('none')
    expect(logChallenge('')).toBe('none')
    expect(logChallenge('   ')).toBe('none')
  })
})
