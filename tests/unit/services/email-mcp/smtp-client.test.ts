import { beforeEach, describe, expect, it, vi } from 'vitest'

const transport = vi.hoisted(() => ({ fail: undefined as Record<string, unknown> | undefined }))
vi.mock('nodemailer', () => ({
  createTransport: () => ({
    sendMail: async () => {
      if (transport.fail) throw Object.assign(new Error('Invalid login'), transport.fail)
      return { messageId: 'm' }
    },
  }),
}))

import { SmtpClient } from '../../../../src/main/services/email-mcp/smtp-client'

const connection = {
  address: 'zhangsan@example.com', username: 'zhangsan', password: 'fixture-password',
  imap: { host: 'mail.example.com', port: 993 }, smtp: { host: 'mail.example.com', port: 465, secure: true },
}
const message = { to: 'a@example.com', subject: 's', body: 'b', isHtml: false }

beforeEach(() => {
  transport.fail = undefined
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

describe('a send the mail server refuses to sign in', () => {
  it('keeps the server\'s own reply so the person can see why', async () => {
    transport.fail = { code: 'EAUTH', response: '535 5.7.8 Authentication credentials invalid' }
    const refused = vi.fn()
    const client = new SmtpClient(async () => ({ ...connection, onPasswordRefused: refused }))
    await expect(client.send(message)).rejects.toThrow('zhangsan@example.com refused the sign-in: 535 5.7.8 Authentication credentials invalid')
    expect(refused).toHaveBeenCalledTimes(1)
  })

  it('tells the model what to ask instead, when the mailbox supplies that', async () => {
    transport.fail = { code: 'EAUTH', response: '535 5.7.8 Authentication credentials invalid' }
    const client = new SmtpClient(async () => ({ ...connection, refusedPasswordHint: 'Ask for the client password.' }))
    await expect(client.send(message)).rejects.toThrow('Ask for the client password.')
  })

  it('passes other failures through unchanged', async () => {
    transport.fail = { code: 'ECONNECTION' }
    const refused = vi.fn()
    const client = new SmtpClient(async () => ({ ...connection, onPasswordRefused: refused }))
    await expect(client.send(message)).rejects.toThrow('Invalid login')
    expect(refused).not.toHaveBeenCalled()
  })
})
