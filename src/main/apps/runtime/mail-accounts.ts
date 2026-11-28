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
 * - Each failed try of the sign-in's password counts toward locking the
 *   person's domain account, so until its server has accepted it once in this
 *   run, one connection at a time checks it, across every conversation and
 *   automation, the others wait for that answer, and a password the check did
 *   not confirm is never used for a real connection.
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
import type { NotificationChannelsConfig } from '../../../shared/types/notification-channels'

export interface MailAccountScope {
  /** The turn serves the owner, so the organization mailbox may be used. */
  organization: boolean
}

type ServerSettings = Omit<MailConnection, 'address' | 'username' | 'password'>

/** Client passwords the server refused since they were saved; never tried again. */
const refusedClientPasswords = new Set<string>()

/** Organization mailboxes, by revision, whose server accepted the sign-in's password in this run. */
const acceptedSignIns = new Set<string>()
/** The last try of the sign-in's password queued for a mailbox, by revision. */
const signInTries = new Map<string, Promise<unknown>>()

function orgRevision(address: string, settings: ServerSettings): string {
  // The password rotates under the sign-in; only the mailbox and its servers decide the connection.
  return connectionRevision({ address, username: '', ...settings }, '')
}

/** Runs tries of one mailbox's sign-in password one after another. */
function oneAtATime<T>(revision: string, task: () => Promise<T>): Promise<T> {
  const previous = signInTries.get(revision) ?? Promise.resolve()
  const run = previous.then(task)
  const settled = run.catch(() => undefined)
  signInTries.set(revision, settled)
  void settled.then(() => { if (signInTries.get(revision) === settled) signInTries.delete(revision) })
  return run
}

/**
 * Until the server has accepted the sign-in's password, each connection reads
 * it and checks it in turn, and only an accepted password is handed on: after
 * a refusal the next one is turned away by the sign-in itself; when the server
 * could not be reached, this call fails and the next one checks again.
 */
function firstSignIn(
  revision: string,
  open: () => Promise<MailConnection>,
  hints: { refused: string; unreachable: string },
): Promise<MailConnection> {
  return oneAtATime(revision, async () => {
    const connection = await open()
    if (acceptedSignIns.has(revision)) return connection
    const result = await verifyMailSignIn(connection).catch(() => 'unreachable' as const)
    if (result === 'ok') {
      acceptedSignIns.add(revision)
      return connection
    }
    if (result === 'refused') {
      connection.onPasswordRefused?.()
      throw new Error(hints.refused)
    }
    throw new Error(hints.unreachable)
  })
}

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

const SETTINGS_PLACE = 'under Settings → Message Channels → Email in the Halo desktop app'

function signInRefusedHint(address: string, name: string): string {
  return `${address} does not accept the password from ${name}, most likely because this mailbox has a client-only password turned on ` +
    '(people often turn it on to read work mail on their phone, or IT set it up for them). Explain this in plain words and offer the two ways out: ' +
    `(1) enter that client password next to ${address} ${SETTINGS_PLACE}; or ` +
    '(2) remove the client password in the web mailbox\'s settings, then press "I removed it, reconnect" in the same place.' +
    guide() + ' Do not try this mailbox again until the user has done one of these.'
}

function clientRefusedHint(address: string): string {
  return `The client password saved for ${address} was refused; it may have been changed. ` +
    `Ask the user to click "Remove" next to ${address} ${SETTINGS_PLACE}, then enter their current client password there.` + guide()
}

/** A client password saved for an earlier person's mailbox is of no use to anyone now. */
function forgetEarlierClientPassword(address: string): void {
  const saved = getConfig().organizationMailbox
  if (!saved || sameAddress(saved.address, address)) return
  saveConfig({ organizationMailbox: undefined })
  console.log('[Runtime][Mail] Removed the client password saved for a previous organization mailbox')
}

async function organizationAccount(): Promise<EmailAccount | undefined> {
  const servers = getEnterpriseMailConfig()
  if (!servers) return undefined
  const mailbox = await resolveOrgMailbox()
  if (!mailbox) return undefined
  const name = signInName()
  const { address } = mailbox
  forgetEarlierClientPassword(address)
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
  const revision = orgRevision(address, settings)
  const open = async (): Promise<MailConnection> => {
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
      onPasswordRefused: () => {
        acceptedSignIns.delete(revision)
        reportOrgMailboxRefused(address)
      },
    }
  }
  return {
    ...base,
    revision,
    connection: () => (acceptedSignIns.has(revision) ? open() : firstSignIn(revision, open, {
      refused: refusedHint,
      unreachable: `The mail server for ${address} could not be reached just now. Tell the user plainly; trying again later may work.`,
    })),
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
  const own = ownAccount()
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

/** What the person's own email settings bring the email tools, from the settings given. */
export interface OwnMailSettings {
  mailbox: boolean
  calendar: boolean
}

export function ownMailSettings(channels: NotificationChannelsConfig | undefined): OwnMailSettings {
  const own = accountFromChannel(channels?.email, getServiceDefaults()?.email, 'set up in Halo settings')
  return { mailbox: !!own, calendar: !!own?.hasCalendar }
}

/**
 * Whether the person has a mailbox the email tools could use: their own email
 * settings, or a build whose organization sign-in brings one. Reads settings
 * only; nothing is loaded or signed in to.
 */
export function offersMailbox(own: OwnMailSettings = ownMailSettings(getConfig().notificationChannels)): boolean {
  return !!getEnterpriseMailConfig() || own.mailbox
}

function ownAccount(): EmailAccount | undefined {
  return accountFromChannel(getConfig().notificationChannels?.email, getServiceDefaults()?.email, 'set up in Halo settings')
}

/**
 * Whether the calendar tools come with the email tools, by one rule for every
 * entry: some mailbox the turn may use has a calendar. From the listed
 * mailboxes when a turn has them; otherwise ({@link calendarOfferedNow}) from
 * the settings and the sign-in as they stand, without loading anything.
 */
export function calendarOffered(accounts: EmailAccount[]): boolean {
  return accounts.some(account => account.hasCalendar)
}

export function calendarOfferedNow(scope: MailAccountScope, own: OwnMailSettings = ownMailSettings(getConfig().notificationChannels)): boolean {
  if (own.calendar) return true
  return scope.organization && !!getEnterpriseMailConfig()?.caldavUrl && !!peekEnterpriseIdentityState().mailbox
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

async function signedInMailbox(): Promise<{ address: string; username: string; settings: ServerSettings } | undefined> {
  const servers = getEnterpriseMailConfig()
  const mailbox = servers ? await resolveOrgMailbox() : undefined
  return servers && mailbox ? { address: mailbox.address, username: mailbox.username, settings: serverSettings(servers) } : undefined
}

/**
 * Saves the mailbox's client password once the server accepts it. Mail
 * servers take the sign-in's own name, the whole address or its name as the
 * sign-in name; they are tried in that order and the one that works is kept.
 */
export async function saveOrgMailboxClientPassword(password: unknown): Promise<OrgMailboxActionResult> {
  if (typeof password !== 'string' || !password || password.length > 1024 || /[\u0000\r\n]/.test(password)) {
    return { ok: false, reason: 'refused' }
  }
  const mailbox = await signedInMailbox()
  if (!mailbox) return { ok: false, reason: 'unavailable' }
  const { address, settings } = mailbox
  const names = [...new Set([mailbox.username, address, address.split('@')[0]])]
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

/**
 * Removes the saved client password. A mailbox that had one does not take the
 * sign-in's, so it asks for the current client password at once instead of
 * spending a failed login on the person's domain account first.
 */
export function forgetOrgMailboxClientPassword(): OrgMailboxActionResult {
  const saved = getConfig().organizationMailbox
  if (saved) {
    saveConfig({ organizationMailbox: undefined })
    console.log('[Runtime][Mail] Removed the client password for the organization mailbox')
    if (typeof saved.address === 'string') reportOrgMailboxRefused(saved.address)
  }
  return { ok: true }
}

/** The person removed the mailbox's client password: try the sign-in's once more. */
export async function reconnectOrgMailbox(): Promise<OrgMailboxActionResult> {
  const mailbox = await signedInMailbox()
  if (!mailbox) {
    console.warn('[Runtime][Mail] Reconnect found no signed-in mailbox')
    return { ok: false, reason: 'unavailable' }
  }
  const { address, settings } = mailbox
  const revision = orgRevision(address, settings)
  return oneAtATime(revision, async (): Promise<OrgMailboxActionResult> => {
    retryOrgMailbox()
    let credential
    try {
      credential = await getOrgMailboxCredential()
    } catch (error) {
      console.warn(`[Runtime][Mail] Reconnect got no credential: ${error instanceof OrgMailboxError ? error.reason : 'unavailable'}`)
      return { ok: false, reason: 'unavailable' }
    }
    const result = await verifyMailSignIn({ address, username: credential.username, password: credential.password, ...settings })
    if (result === 'refused') {
      acceptedSignIns.delete(revision)
      reportOrgMailboxRefused(address)
      return { ok: false, reason: 'refused' }
    }
    if (result === 'ok') acceptedSignIns.add(revision)
    return result === 'ok' ? { ok: true } : { ok: false, reason: 'unreachable' }
  })
}
