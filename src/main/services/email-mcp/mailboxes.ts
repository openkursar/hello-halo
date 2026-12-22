/**
 * Email MCP — choosing the mailbox a tool call acts on.
 *
 * With one mailbox nothing has to be chosen. With several, a call names one by
 * address, or acts on a message whose id names it; a call that does neither is
 * refused with the list, so the model asks the person instead of guessing which
 * identity to read or send as.
 */

import { addressKey, sameAddress, type EmailAccount, type EmailAccountSource } from './accounts'
import { CalDavClient } from './caldav-client'
import { ImapClient } from './imap-client'
import { matchesMailbox, parseMessageId, type MessageRef } from './message-id'
import { SmtpClient } from './smtp-client'

/** A refusal the model can act on; its message is shown as the tool result. */
export class MailboxChoiceError extends Error {}

export interface Mailbox {
  account: EmailAccount
  imap: ImapClient
  smtp: SmtpClient
  caldav: CalDavClient
}

function describe(accounts: EmailAccount[]): string {
  return accounts.map(account => `- ${account.address} (${account.origin})`).join('\n')
}

export class Mailboxes {
  /** One IMAP connection per mailbox for the session, replaced when its settings change. */
  private readonly imapClients = new Map<string, { revision: string; client: ImapClient }>()

  constructor(private readonly source: EmailAccountSource) {}

  /** The mailbox for a call that is not about one message. */
  async select(address: string | undefined, purpose: 'mail' | 'calendar' = 'mail'): Promise<Mailbox> {
    const accounts = await this.source.list()
    if (accounts.length === 0) throw new MailboxChoiceError(this.source.setupHint)
    if (address?.trim()) {
      const account = accounts.find(candidate => sameAddress(candidate.address, address))
      if (!account) {
        throw new MailboxChoiceError(`No mailbox ${address.trim()} is set up. Available:\n${describe(accounts)}`)
      }
      if (purpose === 'calendar' && !account.hasCalendar) {
        throw new MailboxChoiceError(`No calendar is set up for ${account.address}.`)
      }
      return this.open(account)
    }
    const candidates = purpose === 'calendar' ? accounts.filter(account => account.hasCalendar) : accounts
    if (candidates.length === 1) return this.open(candidates[0])
    if (candidates.length === 0) {
      throw new MailboxChoiceError('No calendar is set up. A calendar needs a CalDAV URL in the email settings.')
    }
    throw new MailboxChoiceError(
      `Several mailboxes are set up; choose one with "account":\n${describe(candidates)}\n` +
      'If the request does not make clear which one, ask the user.'
    )
  }

  /** The mailbox a message id names, and where the message is in it. */
  async locate(id: string): Promise<{ mailbox: Mailbox; ref: MessageRef }> {
    const parsed = parseMessageId(id)
    if (!parsed) {
      console.warn('[EmailMCP] Cannot locate message: malformed email id')
      throw new MailboxChoiceError('Invalid email id. List or search again with email_list or email_search.')
    }
    const accounts = await this.source.list()
    const matches = accounts.filter(account => matchesMailbox(parsed, account.address))
    if (matches.length !== 1) {
      console.warn(`[EmailMCP] Cannot locate message: ${matches.length} matching mailboxes among ${accounts.length} available`)
      throw new MailboxChoiceError('The mailbox is no longer set up or the email id does not identify one available mailbox. List or search again.')
    }
    const [account] = matches
    return { mailbox: this.open(account), ref: { address: account.address, folder: parsed.folder, uid: parsed.uid } }
  }

  /** Several message ids, grouped by the mailbox and folder each names. */
  async locateMany(ids: string[]): Promise<Array<{ mailbox: Mailbox; folder: string; uids: number[] }>> {
    const groups = new Map<string, { mailbox: Mailbox; folder: string; uids: number[] }>()
    for (const id of ids) {
      const { mailbox, ref } = await this.locate(id)
      const key = `${addressKey(mailbox.account.address)}\u0000${ref.folder}`
      const group = groups.get(key) ?? { mailbox, folder: ref.folder, uids: [] }
      group.uids.push(ref.uid)
      groups.set(key, group)
    }
    return [...groups.values()]
  }

  private open(account: EmailAccount): Mailbox {
    const key = addressKey(account.address)
    let entry = this.imapClients.get(key)
    if (!entry || entry.revision !== account.revision) {
      if (entry) void entry.client.disconnect()
      entry = { revision: account.revision, client: new ImapClient(account.address, account.connection) }
      this.imapClients.set(key, entry)
    }
    return {
      account,
      imap: entry.client,
      smtp: new SmtpClient(account.connection),
      caldav: new CalDavClient(account.connection),
    }
  }
}
