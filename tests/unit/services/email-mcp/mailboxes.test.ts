/**
 * The email tools work with every mailbox the caller lists. One mailbox needs
 * no choosing; with several, a call names one or acts on a message whose id
 * names it, and a call that does neither is refused with the list so the model
 * asks instead of picking an identity.
 */

import { describe, expect, it, vi } from 'vitest'

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn(async () => ({ messageId: 'fixture' })) }))
vi.mock('nodemailer', () => ({ createTransport: () => ({ sendMail }) }))

vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({
  tool: (name: string, _description: string, _schema: unknown, handler: (input: unknown) => unknown) => ({ name, handler }),
  createSdkMcpServer: (options: { name: string; tools: Array<{ name: string }> }) => ({ type: 'sdk', name: options.name, tools: options.tools }),
}))

import { accountFromChannel, type EmailAccount, type EmailAccountSource, type MailConnection } from '../../../../src/main/services/email-mcp/accounts'
import { Mailboxes, MailboxChoiceError } from '../../../../src/main/services/email-mcp/mailboxes'
import { ImapClient } from '../../../../src/main/services/email-mcp/imap-client'
import { formatMessageId, parseMessageId } from '../../../../src/main/services/email-mcp/message-id'
import { createEmailMcpServer } from '../../../../src/main/services/email-mcp'
import type { EmailChannelConfig } from '../../../../src/shared/types/notification-channels'

function account(address: string, extra: Partial<EmailAccount> = {}): EmailAccount {
  return {
    address,
    origin: `origin of ${address}`,
    hasCalendar: false,
    revision: 'r1',
    connection: async (): Promise<MailConnection> => ({
      address, username: address, password: 'p',
      imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465, secure: true },
    }),
    ...extra,
  }
}

function source(accounts: EmailAccount[]): EmailAccountSource & { accounts: EmailAccount[] } {
  const value = { accounts, list: async () => value.accounts, setupHint: 'Add a mailbox in Settings.' }
  return value
}

describe('message ids', () => {
  it('survive address masking and a new session with reordered mailboxes and changed credentials', async () => {
    const ref = { address: 'me@example.com', folder: 'INBOX/项目/2026', uid: 4021 }
    const id = formatMessageId(ref).replace('me@example.com', 'm***@example.com')
    const mail = new Mailboxes(source([account('other@example.com'), account('ME@example.com', { revision: 'r2' })]))
    const located = await mail.locate(id)
    expect(located.mailbox.account.address).toBe('ME@example.com')
    expect(located.ref).toEqual({ ...ref, address: 'ME@example.com' })
    expect(id).not.toContain('@')
  })

  it('reject altered ids and revoked or ambiguous mailboxes, even after using a cached connection', async () => {
    const ref = { address: 'me@example.com', folder: 'Projects/owner@example.com', uid: 4021 }
    const id = formatMessageId(ref)
    const accounts = source([account(ref.address)])
    const mail = new Mailboxes(accounts)
    expect((await mail.locate(id)).ref).toEqual(ref)
    expect(id).not.toContain('@')
    await expect(mail.locate(id + '1')).rejects.toThrow('List or search again')
    accounts.accounts.push(account('ME@example.com'))
    await expect(mail.locate(id)).rejects.toThrow('List or search again')
    accounts.accounts = [account('other@example.com')]
    await expect(mail.locate(id)).rejects.toThrow('List or search again')
    await expect(mail.locate('m***@example.com/INBOX/4021')).rejects.toThrow('List or search again')
  })

  it('refuse a bare UID or anything that does not name a mailbox', () => {
    expect(parseMessageId('4021')).toBeNull()
    expect(parseMessageId('INBOX/4021')).toBeNull()
    expect(parseMessageId('me@example.com/4021')).toBeNull()
    expect(parseMessageId('me@example.com/INBOX/0')).toBeNull()
    expect(parseMessageId('me@example.com/INBOX/abc')).toBeNull()
  })

  it('keep legacy bare account names distinct from ids with an invalid version, folder or UID', async () => {
    const mail = new Mailboxes(source([account('zhangsan')]))
    const ref = { address: 'zhangsan', folder: 'INBOX/Work', uid: 7 }
    expect((await mail.locate('zhangsan/INBOX/Work/7')).ref).toEqual(ref)
    expect((await mail.locate(formatMessageId(ref))).ref).toEqual(ref)
    for (const invalid of ['m2.0123456789abcdef.SU5CT1g.7', 'm1.0123456789abcdef._w.7', 'm1.0123456789abcdef.SU5CT1g.4294967296']) {
      expect(parseMessageId(invalid)).toBeNull()
    }
  })
})

describe('choosing a mailbox', () => {
  it('explains how to add one when there is none', async () => {
    await expect(new Mailboxes(source([])).select(undefined)).rejects.toThrow('Add a mailbox in Settings.')
  })

  it('needs no choice with one mailbox', async () => {
    const mail = new Mailboxes(source([account('me@example.com')]))
    expect((await mail.select(undefined)).account.address).toBe('me@example.com')
  })

  it('refuses a call that does not say which of several, listing them', async () => {
    const mail = new Mailboxes(source([account('me@qq.com'), account('me@work.example')]))
    const refusal = await mail.select(undefined).catch(error => error)
    expect(refusal).toBeInstanceOf(MailboxChoiceError)
    expect(refusal.message).toContain('- me@qq.com (origin of me@qq.com)')
    expect(refusal.message).toContain('- me@work.example (origin of me@work.example)')
    expect(refusal.message).toContain('ask the user')
  })

  it('takes the named one, whatever its case, and refuses one that is not set up', async () => {
    const mail = new Mailboxes(source([account('me@qq.com'), account('me@work.example')]))
    expect((await mail.select('ME@Work.Example')).account.address).toBe('me@work.example')
    await expect(mail.select('other@example.com')).rejects.toThrow('No mailbox other@example.com is set up')
  })

  it('chooses among the mailboxes with a calendar for calendar calls', async () => {
    const mail = new Mailboxes(source([account('me@qq.com'), account('me@work.example', { hasCalendar: true })]))
    expect((await mail.select(undefined, 'calendar')).account.address).toBe('me@work.example')
    await expect(mail.select('me@qq.com', 'calendar')).rejects.toThrow('No calendar is set up for me@qq.com')
  })

  it('acts on the mailbox a message id names, and says so when it is gone', async () => {
    const accounts = source([account('me@qq.com'), account('me@work.example')])
    const mail = new Mailboxes(accounts)
    const { mailbox, ref } = await mail.locate('me@work.example/INBOX/12')
    expect(mailbox.account.address).toBe('me@work.example')
    expect(ref).toEqual({ address: 'me@work.example', folder: 'INBOX', uid: 12 })
    accounts.accounts = [account('me@qq.com')]
    await expect(mail.locate('me@work.example/INBOX/12')).rejects.toThrow('no longer set up')
    await expect(mail.locate('12')).rejects.toThrow('List or search again')
  })

  it('groups several ids by mailbox and folder', async () => {
    const mail = new Mailboxes(source([account('me@qq.com'), account('me@work.example')]))
    const groups = await mail.locateMany([
      'me@qq.com/INBOX/1',
      formatMessageId({ address: 'me@work.example', folder: 'INBOX', uid: 1 }),
      formatMessageId({ address: 'me@qq.com', folder: 'INBOX', uid: 3 }),
      formatMessageId({ address: 'me@qq.com', folder: 'Sent', uid: 1 }),
    ])
    expect(groups.map(group => [group.mailbox.account.address, group.folder, group.uids])).toEqual([
      ['me@qq.com', 'INBOX', [1, 3]],
      ['me@work.example', 'INBOX', [1]],
      ['me@qq.com', 'Sent', [1]],
    ])
  })

  it('keeps one connection per mailbox until its settings change', async () => {
    const accounts = source([account('me@qq.com')])
    const mail = new Mailboxes(accounts)
    const first = (await mail.select(undefined)).imap
    expect((await mail.select(undefined)).imap).toBe(first)
    accounts.accounts = [account('me@qq.com', { revision: 'r2' })]
    expect((await mail.select(undefined)).imap).not.toBe(first)
  })
})

describe('the account in the email settings', () => {
  const settings = (smtp: Partial<EmailChannelConfig['smtp']> = {}, extra: Partial<EmailChannelConfig> = {}): EmailChannelConfig => ({
    enabled: true,
    smtp: { host: 'smtp.example.com', port: 465, secure: true, user: 'me@example.com', password: 'old', ...smtp },
    defaultTo: '',
    ...extra,
  })

  it('exists only when the settings are on and complete', () => {
    expect(accountFromChannel(undefined, undefined, 'mine')).toBeUndefined()
    expect(accountFromChannel(settings({}, { enabled: false }), undefined, 'mine')).toBeUndefined()
    expect(accountFromChannel(settings({ password: '' }), undefined, 'mine')).toBeUndefined()
    expect(accountFromChannel(settings({ host: '' }), undefined, 'mine')).toBeUndefined()
  })

  it('logs in to IMAP on the SMTP host and takes the calendar URL the build seeds', async () => {
    const own = accountFromChannel(settings(), { caldavUrl: 'https://{host}/dav/{email}/' }, 'mine')!
    expect(own).toMatchObject({ address: 'me@example.com', origin: 'mine', hasCalendar: true })
    expect(await own.connection()).toMatchObject({
      username: 'me@example.com', password: 'old', imap: { host: 'smtp.example.com', port: 993 }, caldavUrl: 'https://{host}/dav/{email}/',
    })
  })

  it('reconnects after a changed password without the password in its revision', () => {
    const before = accountFromChannel(settings(), undefined, 'mine')!
    const after = accountFromChannel(settings({ password: 'new' }), undefined, 'mine')!
    expect(after.revision).not.toBe(before.revision)
    expect(before.revision).not.toContain('old')
  })
})

describe('the email tools', () => {
  type Tool = { name: string; handler: (input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }
  const toolsOf = (accounts: EmailAccount[], calendar = true) =>
    (createEmailMcpServer(source(accounts), { calendar }) as unknown as { tools: Tool[] }).tools
  const EMAIL_TOOLS = [
    'email_list', 'email_read', 'email_search', 'email_send', 'email_reply', 'email_forward', 'email_move',
    'email_mark', 'email_delete', 'email_folders', 'email_attachment_download',
  ]

  it('come with the calendar tools only when some mailbox has a calendar', () => {
    expect(toolsOf([]).map(tool => tool.name)).toEqual([...EMAIL_TOOLS, 'calendar_list', 'calendar_create', 'calendar_delete'])
    expect(toolsOf([], false).map(tool => tool.name)).toEqual(EMAIL_TOOLS)
  })

  it.each(['email_reply', 'email_forward'])('%s uses the original mailbox, and stops if it is revoked', async name => {
    const ref = { address: 'me@work.example', folder: 'Projects/Work', uid: 7 }
    const accounts = [account('me@example.com'), account(ref.address)]
    const tool = toolsOf(accounts).find(item => item.name === name)!
    const input = { email_id: formatMessageId(ref), body: 'Noted', to: 'recipient@example.com' }
    const raw = vi.spyOn(ImapClient.prototype, 'getRawMessage').mockResolvedValue({
      envelope: { from: [{ address: 'sender@example.com' }], subject: 'Review' },
      source: Buffer.from('Subject: Review\r\n\r\nHello'),
    })
    sendMail.mockClear()
    try {
      expect((await tool.handler(input)).isError).toBeFalsy()
      expect(raw).toHaveBeenCalledWith(ref)
      expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
        from: expect.stringContaining(`<${ref.address}>`), to: name === 'email_reply' ? 'sender@example.com' : input.to,
      }))
      accounts.pop()
      expect((await tool.handler(input)).isError).toBe(true)
      expect(raw).toHaveBeenCalledTimes(1)
      expect(sendMail).toHaveBeenCalledTimes(1)
    } finally { raw.mockRestore() }
  })

  it('refuse to send from one of several mailboxes nobody named', async () => {
    const send = toolsOf([account('me@qq.com'), account('me@work.example')]).find(tool => tool.name === 'email_send')!
    const result = await send.handler({ to: 'boss@work.example', subject: 'Weekly report', body: '...' })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/^Several mailboxes are set up/)
    expect(result.content[0].text).toContain('me@work.example')
  })
})
