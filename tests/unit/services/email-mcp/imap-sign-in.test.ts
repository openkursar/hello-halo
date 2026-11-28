import { beforeEach, describe, expect, it, vi } from 'vitest'

const login = vi.hoisted(() => ({ fail: undefined as Record<string, unknown> | undefined, connects: 0 }))
vi.mock('imapflow', () => ({
  ImapFlow: class {
    on() {}
    async connect() {
      login.connects += 1
      if (login.fail) throw Object.assign(new Error('Command failed'), login.fail)
    }
    async logout() {}
  },
}))

import { isPasswordRefusal, verifyMailSignIn } from '../../../../src/main/services/email-mcp/imap-client'

const connection = {
  address: 'zhangsan@example.com', username: 'zhangsan', password: 'fixture-password',
  imap: { host: 'mail.example.com', port: 993 }, smtp: { host: 'mail.example.com', port: 465, secure: true },
}

beforeEach(() => {
  login.fail = undefined
  login.connects = 0
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

describe('what counts as the server refusing the password', () => {
  it('counts every failed login whose reason is not a temporary one', () => {
    expect(isPasswordRefusal({ authenticationFailed: true })).toBe(true)
    for (const code of ['AUTHENTICATIONFAILED', 'AUTHORIZATIONFAILED', 'EXPIRED', 'CONTACTADMIN', 'PRIVACYREQUIRED', 'SOMETHINGNEW']) {
      expect(isPasswordRefusal({ authenticationFailed: true, serverResponseCode: code })).toBe(true)
    }
  })

  it('does not count a login the server cannot take right now, or a network fault', () => {
    expect(isPasswordRefusal({ authenticationFailed: true, serverResponseCode: 'UNAVAILABLE' })).toBe(false)
    expect(isPasswordRefusal({ authenticationFailed: true, serverResponseCode: 'INUSE' })).toBe(false)
    expect(isPasswordRefusal(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))).toBe(false)
    expect(isPasswordRefusal(undefined)).toBe(false)
  })
})

describe('the sign-in check', () => {
  it('reports a refusal for a failed login with a reason code other than AUTHENTICATIONFAILED, trying once', async () => {
    login.fail = { authenticationFailed: true, serverResponseCode: 'AUTHORIZATIONFAILED' }
    expect(await verifyMailSignIn(connection)).toBe('refused')
    expect(login.connects).toBe(1)
  })

  it('reports an unreachable server for a temporary refusal or a network fault', async () => {
    login.fail = { authenticationFailed: true, serverResponseCode: 'UNAVAILABLE' }
    expect(await verifyMailSignIn(connection)).toBe('unreachable')
    login.fail = { code: 'ETIMEDOUT' }
    expect(await verifyMailSignIn(connection)).toBe('unreachable')
  })

  it('reports ok after logging in and out', async () => {
    expect(await verifyMailSignIn(connection)).toBe('ok')
  })
})
