/**
 * The mailboxes a turn may use: the person's own settings, and the mailbox an
 * organization sign-in brings — never both for one address, never the
 * organization's for a turn serving someone else, and never a silent swap when
 * the sign-in lapses.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  email: undefined as Record<string, unknown> | undefined,
  mail: undefined as Record<string, unknown> | undefined,
  mailbox: undefined as { address: string; ready: boolean } | undefined,
  credential: vi.fn(),
  refused: vi.fn(),
  retried: vi.fn(),
  saved: undefined as Record<string, unknown> | undefined,
  saveConfig: vi.fn(),
  verify: vi.fn(),
  docs: undefined as { url: string } | undefined,
}))

vi.mock('../../../../src/main/foundation/config.service', () => ({
  getConfig: () => ({ notificationChannels: { email: state.email }, organizationMailbox: state.saved }),
  saveConfig: (patch: Record<string, unknown>) => {
    state.saveConfig(patch)
    if ('organizationMailbox' in patch) state.saved = patch.organizationMailbox as Record<string, unknown> | undefined
  },
}))
vi.mock('../../../../src/main/foundation/product-config', () => ({
  getServiceDefaults: () => undefined,
  getEnterpriseMailConfig: () => state.mail,
  getNotifyChannelsConfig: () => (state.docs ? { email: { docs: state.docs } } : undefined),
}))
vi.mock('../../../../src/main/services/email-mcp', async importOriginal => ({
  ...(await importOriginal<object>()),
  verifyMailSignIn: state.verify,
}))
vi.mock('../../../../src/main/services/enterprise-identity', () => {
  class OrgMailboxError extends Error {
    constructor(readonly reason: 'unavailable' | 'expired' | 'refused') { super(reason) }
  }
  return {
    OrgMailboxError,
    peekEnterpriseIdentityState: () => ({ name: 'Company sign-in' }),
    resolveOrgMailbox: async () => state.mailbox,
    getOrgMailboxCredential: state.credential,
    reportOrgMailboxRefused: state.refused,
    retryOrgMailbox: state.retried,
  }
})
vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({ tool: vi.fn(), createSdkMcpServer: vi.fn() }))

import {
  forgetOrgMailboxClientPassword,
  listMailAccounts,
  mailAccountSource,
  reconnectOrgMailbox,
  saveOrgMailboxClientPassword,
} from '../../../../src/main/apps/runtime/mail-accounts'
import { OrgMailboxError } from '../../../../src/main/services/enterprise-identity'

const own = (user: string) => ({
  enabled: true,
  smtp: { host: 'smtp.qq.com', port: 465, secure: true, user, password: 'app-password' },
  defaultTo: '',
})

beforeEach(() => {
  state.email = undefined
  state.mail = {
    capability: 'mail',
    imap: { host: 'mail.example.com', port: 993 },
    smtp: { host: 'mail.example.com', port: 465, secure: true },
    caldavUrl: 'https://{host}/dav/{username}/',
  }
  state.mailbox = { address: 'zhangsan@example.com', ready: true }
  state.credential.mockReset()
  state.refused.mockReset()
  state.retried.mockReset()
  state.saveConfig.mockReset()
  state.verify.mockReset()
  state.saved = undefined
  state.docs = undefined
})

describe('mailboxes for a turn', () => {
  it('adds the signed-in mailbox beside the person\'s own', async () => {
    state.email = own('me@qq.com')
    const accounts = await listMailAccounts({ organization: true })
    expect(accounts.map(account => [account.address, account.origin])).toEqual([
      ['me@qq.com', 'set up in Halo settings'],
      ['zhangsan@example.com', 'work mailbox from Company sign-in'],
    ])
    expect(accounts[1].hasCalendar).toBe(true)
  })

  it('uses the person\'s own settings for the same address, whatever its case', async () => {
    state.email = own('ZhangSan@Example.com')
    const accounts = await listMailAccounts({ organization: true })
    expect(accounts.map(account => account.origin)).toEqual(['set up in Halo settings'])
  })

  it('gives a turn serving someone else only the person\'s own settings', async () => {
    state.email = own('me@qq.com')
    expect((await listMailAccounts({ organization: false })).map(account => account.address)).toEqual(['me@qq.com'])
    state.email = undefined
    expect(await listMailAccounts({ organization: false })).toEqual([])
  })

  it('offers no signed-in mailbox when the build declares no mail servers', async () => {
    state.mail = undefined
    expect(await listMailAccounts({ organization: true })).toEqual([])
  })

  it('connects with the sign-in\'s password, read for that connection', async () => {
    state.credential.mockResolvedValue({ address: 'zhangsan@example.com', username: 'zhangsan', password: 'ad-secret', expiresAt: Date.now() + 1000 })
    const [account] = await listMailAccounts({ organization: true })
    const connection = await account.connection()
    expect(connection).toMatchObject({
      address: 'zhangsan@example.com', username: 'zhangsan', password: 'ad-secret',
      imap: { host: 'mail.example.com', port: 993 }, smtp: { host: 'mail.example.com', port: 465, secure: true },
      caldavUrl: 'https://{host}/dav/{username}/', verifyCertificate: true,
    })
    // A mailbox with its own client password: the model is told how the person can still use it.
    expect(connection.refusedPasswordHint).toContain('enter that client password next to zhangsan@example.com under Settings → Message Channels → Email')
    expect(account.revision).not.toContain('ad-secret')
  })

  it('answers "sign in again" for a lapsed sign-in instead of disappearing', async () => {
    state.mailbox = { address: 'zhangsan@example.com', ready: false }
    state.credential.mockRejectedValue(new OrgMailboxError('expired'))
    const [account] = await listMailAccounts({ organization: true })
    expect(account.address).toBe('zhangsan@example.com')
    await expect(account.connection()).rejects.toThrow(/has expired\. Ask the user to sign in again/)
  })

  it('reports a refused password once and then answers without trying it again', async () => {
    state.credential.mockResolvedValue({ address: 'zhangsan@example.com', username: 'zhangsan', password: 'ad-secret', expiresAt: Date.now() + 1000 })
    const [account] = await listMailAccounts({ organization: true })
    const connection = await account.connection()
    connection.onPasswordRefused?.()
    expect(state.refused).toHaveBeenCalledWith('zhangsan@example.com')
    state.credential.mockRejectedValue(new OrgMailboxError('refused'))
    await expect(account.connection()).rejects.toThrow(/client-only password turned on/)
  })

  it('tells the model how to add a mailbox, naming the sign-in only where it applies', () => {
    expect(mailAccountSource({ organization: true }).setupHint).toContain('sign in with Company sign-in')
    expect(mailAccountSource({ organization: false }).setupHint).not.toContain('sign in')
  })

  it('treats settings that sign in to the same server by the bare name as the same mailbox', async () => {
    state.email = { ...own('ZhangSan'), smtp: { host: 'mail.example.com', port: 465, secure: true, user: 'ZhangSan', password: 'client' } }
    expect((await listMailAccounts({ organization: true })).map(account => account.origin)).toEqual(['set up in Halo settings'])
    state.email = own('zhangsan')
    expect(await listMailAccounts({ organization: true })).toHaveLength(2)
  })
})

describe('a work mailbox with its own client password', () => {
  it('tells the model why, both ways out, and the build\'s guide', async () => {
    state.docs = { url: 'https://docs.example.com/mail' }
    state.credential.mockRejectedValue(new OrgMailboxError('refused'))
    const [account] = await listMailAccounts({ organization: true })
    const message = await account.connection().catch((error: Error) => error.message)
    expect(message).toContain('client-only password')
    expect(message).toContain('(1) enter that client password')
    expect(message).toContain('(2) remove the client password')
    expect(message).toContain('https://docs.example.com/mail')
  })

  it('saves the client password only after the server accepts it, trying the address and then its name', async () => {
    state.verify.mockResolvedValueOnce('refused').mockResolvedValueOnce('ok')
    expect(await saveOrgMailboxClientPassword('client-secret')).toEqual({ ok: true })
    expect(state.verify.mock.calls.map(([connection]) => connection.username)).toEqual(['zhangsan@example.com', 'zhangsan'])
    expect(state.verify.mock.calls[0][0]).toMatchObject({ verifyCertificate: true, password: 'client-secret' })
    expect(state.saved).toEqual({ address: 'zhangsan@example.com', username: 'zhangsan', password: 'client-secret' })

    const [account] = await listMailAccounts({ organization: true })
    expect(await account.connection()).toMatchObject({ username: 'zhangsan', password: 'client-secret' })
    expect(state.credential).not.toHaveBeenCalled()
  })

  it('keeps nothing when the server refuses or cannot be reached', async () => {
    state.verify.mockResolvedValue('refused')
    expect(await saveOrgMailboxClientPassword('wrong')).toEqual({ ok: false, reason: 'refused' })
    state.verify.mockReset().mockResolvedValue('unreachable')
    expect(await saveOrgMailboxClientPassword('any')).toEqual({ ok: false, reason: 'unreachable' })
    expect(state.verify).toHaveBeenCalledTimes(1)
    expect(await saveOrgMailboxClientPassword('')).toEqual({ ok: false, reason: 'refused' })
    expect(state.saveConfig).not.toHaveBeenCalled()
  })

  it('does not try a saved client password again after the server refused it', async () => {
    state.saved = { address: 'zhangsan@example.com', username: 'zhangsan', password: 'old-client' }
    const [account] = await listMailAccounts({ organization: true })
    const connection = await account.connection()
    connection.onPasswordRefused?.()
    await expect(account.connection()).rejects.toThrow(/client password saved for zhangsan@example.com was refused/)
    expect(forgetOrgMailboxClientPassword()).toEqual({ ok: true })
    expect(state.saved).toBeUndefined()
  })

  it('reconnects with the sign-in once the person removed the client password', async () => {
    state.credential.mockResolvedValue({ address: 'zhangsan@example.com', username: 'zhangsan', password: 'ad-secret', expiresAt: Date.now() + 1000 })
    state.verify.mockResolvedValue('ok')
    expect(await reconnectOrgMailbox()).toEqual({ ok: true })
    expect(state.retried).toHaveBeenCalled()
    state.verify.mockResolvedValue('refused')
    expect(await reconnectOrgMailbox()).toEqual({ ok: false, reason: 'refused' })
    expect(state.refused).toHaveBeenCalledWith('zhangsan@example.com')
  })
})
