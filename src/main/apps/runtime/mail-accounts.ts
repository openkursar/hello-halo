/**
 * apps/runtime -- Mailboxes the email tools may use
 *
 * One composition for every chat entry: the person's own email settings, and
 * the mailbox an organization sign-in brings. The two meet only here, so the
 * email tools stay unaware of sign-ins and the sign-in stays unaware of email.
 *
 * - The same mailbox is listed once and the person's own settings win, since
 *   they chose that password.
 * - The organization mailbox is the owner's own identity, so a turn serving
 *   anyone else never receives it.
 * - Its password is read from the sign-in for each connection and not kept.
 *   While the sign-in is lapsed it is still listed and answers "sign in
 *   again", so another mailbox is never used in its place without a word.
 * - A mailbox with its own client password refuses the sign-in's. The person
 *   can save that client password for it, or remove it from the mailbox and
 *   reconnect; until then the sign-in's password is not tried again.
 */

import { getConfig, saveConfig } from '../../foundation/config.service'
import { getEnterpriseMailConfig, getNotifyChannelsConfig, getServiceDefaults, type EnterpriseMailConfig } from '../../foundation/product-config'
import {
  getOrgMailboxCredential,
  OrgMailboxError,
  peekEnterpriseIdentityState,
  reportOrgMailboxRefused,
  resolveOrgMailbox,
  retryOrgMailbox,
} from '../../services/enterprise-identity'
import {
  accountFromChannel,
  connectionRevision,
  sameAddress,
  verifyMailSignIn,
  type EmailAccount,
  type EmailAccountSource,
  type MailConnection,
} from '../../services/email-mcp'
import type { OrgMailboxActionResult, OrgMailboxClientPassword } from '../../../shared/types/enterprise-identity'

export interface MailAccountScope {
  /** The turn serves the owner, so the organization mailbox may be used. */
  organization: boolean
}

type ServerSettings = Omit<MailConnection, 'address' | 'username' | 'password'>

/** Client passwords the server refused since they were saved; never tried again. */
const refusedClientPasswords = new Set<string>()

function signInName(): string {
  return peekEnterpriseIdentityState().name || 'the organization sign-in'
}

function guide(): string {
  const url = getNotifyChannelsConfig()?.email?.docs?.url
  return url ? ` Share this guide with them: ${url}` : ''
}

function serverSettings(servers: EnterpriseMailConfig): ServerSettings {
  return {
    imap: servers.imap,
    smtp: servers.smtp,
    // The sign-in's password is the person's domain password: it goes only to a server that proves who it is.
    verifyCertificate: true,
    ...(servers.caldavUrl ? { caldavUrl: servers.caldavUrl } : {}),
    ...(servers.tlsCiphers ? { tlsCiphers: servers.tlsCiphers } : {}),
  }
}

function savedClientPassword(address: string): OrgMailboxClientPassword | undefined {
  const saved = getConfig().organizationMailbox
  return saved && typeof saved.password === 'string' && saved.password && sameAddress(saved.address, address) ? saved : undefined
}

function signInRefusedHint(address: string, name: string): string {
  return `${address} does not accept the password from ${name} because this mailbox has a client-only password turned on ` +
    '(people often turn it on to read work mail on their phone, or IT set it up for them). Explain this in plain words and offer the two ways out: ' +
    `(1) enter that client password next to ${address} under Settings → Message Channels → Email; or ` +
    '(2) remove the client password in the web mailbox\'s settings, then press "Reconnect" in the same place.' +
    guide() + ' Do not try this mailbox again until the user has done one of these.'
}

function clientRefusedHint(address: string): string {
  return `The client password saved for ${address} was refused; it may have been changed. ` +
    `Ask the user to enter the current one next to ${address} under Settings → Message Channels → Email.` + guide()
}

async function organizationAccount(): Promise<EmailAccount | undefined> {
  const servers = getEnterpriseMailConfig()
  if (!servers) return undefined
  const mailbox = await resolveOrgMailbox()
  if (!mailbox) return undefined
  const name = signInName()
  const { address } = mailbox
  const settings = serverSettings(servers)
  const base = { address, origin: `work mailbox from ${name}`, hasCalendar: !!servers.caldavUrl }

  const client = savedClientPassword(address)
  if (client) {
    const revision = connectionRevision({ address, username: client.username, ...settings }, client.password)
    const hint = clientRefusedHint(address)
    return {
      ...base,
      revision,
      connection: async (): Promise<MailConnection> => {
        if (refusedClientPasswords.has(revision)) throw new Error(hint)
        return {
          address, username: client.username, password: client.password, ...settings,
          refusedPasswordHint: hint,
          onPasswordRefused: () => refusedClientPasswords.add(revision),
        }
      },
    }
  }

  const refusedHint = signInRefusedHint(address, name)
  return {
    ...base,
    // The password rotates under the sign-in; only the mailbox and its servers decide the connection.
    revision: connectionRevision({ address, username: '', ...settings }, ''),
    connection: async (): Promise<MailConnection> => {
      let credential
      try {
        credential = await getOrgMailboxCredential()
      } catch (error) {
        const reason = error instanceof OrgMailboxError ? error.reason : 'unavailable'
        console.warn(`[Runtime][Mail] Organization mailbox cannot connect: ${reason}`)
        if (reason === 'refused') throw new Error(refusedHint)
        throw new Error(reason === 'expired'
          ? `The ${name} sign-in behind ${address} has expired. Ask the user to sign in again in Settings; do not use another mailbox instead unless they say so.`
          : `${address} is no longer available because the ${name} sign-in changed. Ask the user to check the sign-in in Settings.`)
      }
      if (!sameAddress(credential.address, address)) {
        throw new Error(`${address} is no longer the signed-in mailbox. List the mailboxes again.`)
      }
      return {
        address, username: credential.username, password: credential.password, ...settings,
        refusedPasswordHint: refusedHint,
        onPasswordRefused: () => reportOrgMailboxRefused(address),
      }
    },
  }
}

/**
 * Whether the person's own settings are the organization mailbox: the same
 * address, or the same server signed in by the address's name alone (the mail
 * settings have long accepted a bare name there).
 */
function isSameMailbox(own: EmailAccount, organization: EmailAccount, servers: EnterpriseMailConfig | undefined): boolean {
  if (sameAddress(own.address, organization.address)) return true
  if (!servers || own.address.includes('@') || !own.serverHost) return false
  const host = own.serverHost.toLowerCase()
  const onServer = host === servers.smtp.host.toLowerCase() || host === servers.imap.host.toLowerCase()
  return onServer && sameAddress(own.address, organization.address.split('@')[0])
}

/** The mailboxes a turn may use, the person's own first; never throws. */
export async function listMailAccounts(scope: MailAccountScope): Promise<EmailAccount[]> {
  const own = accountFromChannel(
    getConfig().notificationChannels?.email,
    getServiceDefaults()?.email,
    'set up in Halo settings',
  )
  let organization: EmailAccount | undefined
  if (scope.organization) {
    try {
      organization = await organizationAccount()
    } catch (error) {
      console.warn('[Runtime][Mail] Organization mailbox unavailable:', error instanceof Error ? error.message : String(error))
    }
  }
  const accounts = own ? [own] : []
  if (organization && !(own && isSameMailbox(own, organization, getEnterpriseMailConfig()))) accounts.push(organization)
  return accounts
}

export function mailAccountSource(scope: MailAccountScope): EmailAccountSource {
  const offersOrganization = scope.organization && !!getEnterpriseMailConfig()
  return {
    list: () => listMailAccounts(scope),
    setupHint:
      'No mailbox is set up. Tell the user they can add their email account under Settings → Message Channels → Email' +
      (offersOrganization ? `, or sign in with ${signInName()} to use their work mailbox.` : '.'),
  }
}

// ── What the person does when the work mailbox asks for its own password ──

async function signedInMailbox(): Promise<{ address: string; settings: ServerSettings } | undefined> {
  const servers = getEnterpriseMailConfig()
  const mailbox = servers ? await resolveOrgMailbox() : undefined
  return servers && mailbox ? { address: mailbox.address, settings: serverSettings(servers) } : undefined
}

/**
 * Saves the mailbox's client password once the server accepts it. Mail
 * servers take either the whole address or its name as the sign-in name;
 * the one that works is kept.
 */
export async function saveOrgMailboxClientPassword(password: unknown): Promise<OrgMailboxActionResult> {
  if (typeof password !== 'string' || !password || password.length > 1024 || /[\u0000\r\n]/.test(password)) {
    return { ok: false, reason: 'refused' }
  }
  const mailbox = await signedInMailbox()
  if (!mailbox) return { ok: false, reason: 'unavailable' }
  const { address, settings } = mailbox
  const names = [...new Set([address, address.split('@')[0]])]
  for (const username of names) {
    const result = await verifyMailSignIn({ address, username, password, ...settings })
    if (result === 'unreachable') return { ok: false, reason: 'unreachable' }
    if (result === 'ok') {
      saveConfig({ organizationMailbox: { address, username, password } })
      console.log('[Runtime][Mail] Saved the client password for the organization mailbox')
      return { ok: true }
    }
  }
  return { ok: false, reason: 'refused' }
}

export function forgetOrgMailboxClientPassword(): OrgMailboxActionResult {
  if (getConfig().organizationMailbox) {
    saveConfig({ organizationMailbox: undefined })
    console.log('[Runtime][Mail] Removed the client password for the organization mailbox')
  }
  return { ok: true }
}

/** The person removed the mailbox's client password: try the sign-in's once more. */
export async function reconnectOrgMailbox(): Promise<OrgMailboxActionResult> {
  const mailbox = await signedInMailbox()
  if (!mailbox) return { ok: false, reason: 'unavailable' }
  retryOrgMailbox()
  let credential
  try {
    credential = await getOrgMailboxCredential()
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
  const result = await verifyMailSignIn({
    address: mailbox.address, username: credential.username, password: credential.password, ...mailbox.settings,
  })
  if (result === 'refused') {
    reportOrgMailboxRefused(mailbox.address)
    return { ok: false, reason: 'refused' }
  }
  return result === 'ok' ? { ok: true } : { ok: false, reason: 'unreachable' }
}
