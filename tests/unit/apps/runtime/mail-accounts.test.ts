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
  mailbox: undefined as { address: string; username?: string; ready: boolean } | undefined,
  credential: vi.fn(),
  refused: vi.fn(),
  retried: vi.fn(),
  saved: undefined as Record<string, unknown> | undefined,
  saveConfig: vi.fn(),
  verify: vi.fn(),
  docs: undefined as { url: string } | undefined,
  refusalText: undefined as { description: string; url?: string } | undefined,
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
    peekEnterpriseIdentityState: () => ({ name: 'Company sign-in', ...(state.mailbox ? { mailbox: { address: state.mailbox.address } } : {}) }),
    resolveOrgMailbox: async () => state.mailbox,
    getOrgMailboxCredential: state.credential,
    reportOrgMailboxRefused: state.refused,
    retryOrgMailbox: state.retried,
    orgMailboxRefusalText: () => state.refusalText,
  }
})
vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({ tool: vi.fn(), createSdkMcpServer: vi.fn() }))

import {
  forgetOrgMailboxClientPassword,
  calendarOffered,
  calendarOfferedNow,
  listMailAccounts,
  mailAccountSource,
  reconnectOrgMailbox,
  saveOrgMailboxClientPassword,
} from '../../../../src/main/apps/runtime/mail-accounts'
import { DEFAULT_MAIL_REFUSAL_TEXT } from '../../../../src/shared/types/enterprise-identity'
import { OrgMailboxError } from '../../../../src/main/services/enterprise-identity'

const own = (user: string) => ({
  enabled: true,
  smtp: { host: 'smtp.qq.com', port: 465, secure: true, user, password: 'app-password' },
  defaultTo: '',
})

beforeEach(() => {
  state.email = undefined
  state.refusalText = undefined
  state.mail = {
    capability: 'mail',
    imap: { host: 'mail.example.com', port: 993 },
    smtp: { host: 'mail.example.com', port: 465, secure: true },
    caldavUrl: 'https://{host}/dav/{username}/',
  }
  state.mailbox = { address: 'zhangsan@example.com', username: 'zhangsan', ready: true }
  state.credential.mockReset()
  state.refused.mockReset()
  state.retried.mockReset()
  state.saveConfig.mockReset()
  state.verify.mockReset().mockResolvedValue('unreachable')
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
    state.verify.mockResolvedValue('ok')
    state.credential.mockResolvedValue({ address: 'zhangsan@example.com', username: 'zhangsan', password: 'ad-secret', expiresAt: Date.now() + 1000 })
    const [account] = await listMailAccounts({ organization: true })
    const connection = await account.connection()
    expect(connection).toMatchObject({
      address: 'zhangsan@example.com', username: 'zhangsan', password: 'ad-secret',
      imap: { host: 'mail.example.com', port: 993 }, smtp: { host: 'mail.example.com', port: 465, secure: true },
      caldavUrl: 'https://{host}/dav/{username}/', verifyCertificate: true,
    })
    // A mailbox with its own client password: the model is told how the person can still use it.
    expect(connection.refusedPasswordHint).toContain('what the settings screen says next to zhangsan@example.com under Settings → Message Channels → Email')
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
    state.verify.mockResolvedValue('ok')
    state.credential.mockResolvedValue({ address: 'zhangsan@example.com', username: 'zhangsan', password: 'ad-secret', expiresAt: Date.now() + 1000 })
    const [account] = await listMailAccounts({ organization: true })
    const connection = await account.connection()
    connection.onPasswordRefused?.()
    expect(state.refused).toHaveBeenCalledWith('zhangsan@example.com')
    state.credential.mockRejectedValue(new OrgMailboxError('refused'))
    await expect(account.connection()).rejects.toThrow(/did not accept the Company sign-in sign-in/)
  })

  it('offers the calendar tools by one rule: some mailbox the turn may use has a calendar', async () => {
    state.email = own('me@qq.com')
    const withWork = await listMailAccounts({ organization: true })
    expect(calendarOffered(withWork)).toBe(true)
    expect(calendarOfferedNow({ organization: true })).toBe(true)
    // A turn serving someone else has only the person's own mailbox, which has no calendar.
    expect(calendarOffered(await listMailAccounts({ organization: false }))).toBe(false)
    expect(calendarOfferedNow({ organization: false })).toBe(false)
    state.mail = { ...state.mail, caldavUrl: undefined }
    expect(calendarOffered(await listMailAccounts({ organization: true }))).toBe(false)
    expect(calendarOfferedNow({ organization: true })).toBe(false)
    state.email = { ...own('me@qq.com'), caldavUrl: 'https://dav.qq.com/{email}/' }
    expect(calendarOfferedNow({ organization: false })).toBe(true)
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

describe('the first use of the sign-in\'s password', () => {
  const credential = { address: 'zhangsan@example.com', username: 'zhangsan', password: 'ad-secret', expiresAt: Date.now() + 3_600_000 }

  it('is tried by one connection at a time, so parallel calls cost the domain account one failed login', async () => {
    state.mailbox = { address: 'first-refused@example.com', username: 'first', ready: true }
    let refused = false
    state.refused.mockImplementation(() => { refused = true })
    state.credential.mockImplementation(async () => {
      if (refused) throw new OrgMailboxError('refused')
      return { ...credential, address: 'first-refused@example.com' }
    })
    let answer!: (value: string) => void
    state.verify.mockImplementation(() => new Promise(resolve => { answer = resolve }))
    const [chat] = await listMailAccounts({ organization: true })
    const [automation] = await listMailAccounts({ organization: true })

    const calls = [chat.connection(), automation.connection(), chat.connection()]
    await vi.waitFor(() => expect(state.verify).toHaveBeenCalledTimes(1))
    answer('refused')
    for (const call of calls) await expect(call).rejects.toThrow(/did not accept the Company sign-in sign-in/)
    expect(state.verify).toHaveBeenCalledTimes(1)
    expect(state.refused).toHaveBeenCalledTimes(1)
  })

  it('counts a refusal once and hands the password to no connection after it', async () => {
    state.mailbox = { address: 'refused-once@example.com', username: 'first', ready: true }
    let refused = false
    state.refused.mockImplementation(() => { refused = true })
    state.credential.mockImplementation(async () => {
      if (refused) throw new OrgMailboxError('refused')
      return { ...credential, address: 'refused-once@example.com' }
    })
    state.verify.mockResolvedValue('refused')
    const [account] = await listMailAccounts({ organization: true })
    await expect(account.connection()).rejects.toThrow(/did not accept the Company sign-in sign-in/)
    await expect(account.connection()).rejects.toThrow(/did not accept the Company sign-in sign-in/)
    expect(state.verify).toHaveBeenCalledTimes(1)
    expect(state.refused).toHaveBeenCalledTimes(1)
  })

  it('hands out no connection when the check cannot reach the server, and checks again on the next call', async () => {
    state.mailbox = { address: 'flaky@example.com', username: 'first', ready: true }
    state.credential.mockResolvedValue({ ...credential, address: 'flaky@example.com' })
    state.verify.mockResolvedValueOnce('unreachable').mockResolvedValueOnce('ok')
    const [account] = await listMailAccounts({ organization: true })
    await expect(account.connection()).rejects.toThrow(/could not be reached just now/)
    expect(state.refused).not.toHaveBeenCalled()
    expect(await account.connection()).toMatchObject({ address: 'flaky@example.com', password: 'ad-secret' })
    expect(state.verify).toHaveBeenCalledTimes(2)
  })

  it('is checked once; after the server accepts it, connections go straight through', async () => {
    state.mailbox = { address: 'first-ok@example.com', username: 'first', ready: true }
    state.credential.mockResolvedValue({ ...credential, address: 'first-ok@example.com' })
    state.verify.mockResolvedValue('ok')
    const [account] = await listMailAccounts({ organization: true })
    await Promise.all([account.connection(), account.connection()])
    await account.connection()
    expect(state.verify).toHaveBeenCalledTimes(1)
    expect(state.credential).toHaveBeenCalledTimes(3)
  })
})

describe('a work mailbox with its own client password', () => {
  it('tells the model what the settings row says, the ways out, and the build\'s guide', async () => {
    state.docs = { url: 'https://docs.example.com/mail' }
    state.credential.mockRejectedValue(new OrgMailboxError('refused'))
    const [account] = await listMailAccounts({ organization: true })
    const message = await account.connection().catch((error: Error) => error.message)
    expect(message).toContain('The mail server for zhangsan@example.com did not accept the Company sign-in sign-in.')
    expect(message).toContain(`"${DEFAULT_MAIL_REFUSAL_TEXT}"`)
    expect(message).toContain('press "Try again"')
    expect(message).toContain('https://docs.example.com/mail')
    expect(message).not.toMatch(/most likely|client-only|web mailbox|domain/)
  })

  it('tells the model the build\'s own explanation and link instead, when the build has one', async () => {
    state.docs = { url: 'https://docs.example.com/mail' }
    state.refusalText = { description: 'Your mailbox uses a client-only password. Enter it here.', url: 'https://help.example.com/client-password' }
    state.credential.mockRejectedValue(new OrgMailboxError('refused'))
    const [account] = await listMailAccounts({ organization: true })
    const message = await account.connection().catch((error: Error) => error.message)
    expect(message).toContain('"Your mailbox uses a client-only password. Enter it here."')
    expect(message).toContain('https://help.example.com/client-password')
    expect(message).not.toContain(DEFAULT_MAIL_REFUSAL_TEXT)
    expect(message).not.toContain('https://docs.example.com/mail')
  })

  it('saves the client password only after the server accepts it, trying the sign-in\'s name, the address and then its name', async () => {
    state.mailbox = { address: 'zhangsan@example.com', username: 'zsan01', ready: true }
    state.verify.mockResolvedValueOnce('refused').mockResolvedValueOnce('refused').mockResolvedValueOnce('ok')
    expect(await saveOrgMailboxClientPassword('client-secret')).toEqual({ ok: true })
    expect(state.verify.mock.calls.map(([connection]) => connection.username)).toEqual(['zsan01', 'zhangsan@example.com', 'zhangsan'])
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
    await expect(account.connection()).rejects.toThrow(/The password saved for zhangsan@example.com was refused/)
    await expect(account.connection()).rejects.toThrow(/click "Remove" next to zhangsan@example.com .* then enter the password their mail client uses for this mailbox/)
    expect(forgetOrgMailboxClientPassword()).toEqual({ ok: true })
    expect(state.saved).toBeUndefined()
  })

  it('asks for the client password at once after the saved one is removed, without trying the sign-in\'s first', () => {
    state.saved = { address: 'zhangsan@example.com', username: 'zhangsan', password: 'old-client' }
    expect(forgetOrgMailboxClientPassword()).toEqual({ ok: true })
    expect(state.refused).toHaveBeenCalledWith('zhangsan@example.com')
    expect(state.credential).not.toHaveBeenCalled()

    state.refused.mockReset()
    expect(forgetOrgMailboxClientPassword()).toEqual({ ok: true })
    expect(state.refused).not.toHaveBeenCalled()
  })

  it('drops a client password saved for an earlier person\'s mailbox', async () => {
    state.saved = { address: 'lisi@example.com', username: 'lisi', password: 'old-client' }
    await listMailAccounts({ organization: true })
    expect(state.saved).toBeUndefined()
    expect(state.refused).not.toHaveBeenCalled()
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
