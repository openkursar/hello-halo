/**
 * Email MCP — mailboxes the tools can use.
 *
 * The caller supplies them each time a tool runs, so settings changed or a
 * sign-in that ended mid-conversation take effect on the next call. Only an
 * account's connection carries its password, and it is read when a connection
 * opens; nothing here keeps it.
 */

import { createHash } from 'crypto'
import type { EmailChannelConfig } from '../../../shared/types/notification-channels'
import { normalizeEmailChannelConfig } from '../../../shared/email-channel-config'

/** How one mailbox is reached. */
export interface MailConnection {
  /** The person's address: sender, and the {email} of a CalDAV URL. */
  address: string
  username: string
  password: string
  /** Always TLS. */
  imap: { host: string; port: number }
  smtp: { host: string; port: number; secure: boolean }
  /** CalDAV URL with {host}, {email} and {username} still in it. */
  caldavUrl?: string
  tlsCiphers?: string
  /** Refuse a server whose certificate does not verify. Settings people enter keep accepting any, as they always have. */
  verifyCertificate?: boolean
  /** Told to the model instead of the server's reply when the server refuses the password. */
  refusedPasswordHint?: string
  /** Told when the server refuses the password, so it is not tried again. */
  onPasswordRefused?: () => void
}

/** The error to raise when the server refused this mailbox's password. */
export function refusedPassword(connection: Pick<MailConnection, 'address' | 'refusedPasswordHint' | 'onPasswordRefused'>, detail: string): Error {
  connection.onPasswordRefused?.()
  return new Error(connection.refusedPasswordHint ?? `${connection.address} refused the sign-in: ${detail}`)
}

export interface EmailAccount {
  address: string
  /** Where it comes from, told to the model beside the address. */
  origin: string
  hasCalendar: boolean
  /** The server it signs in to, when known without the password. */
  serverHost?: string
  /** Changes with the connection settings, including the password; holds no secret. */
  revision: string
  connection(): Promise<MailConnection>
}

export interface EmailAccountSource {
  /** The mailboxes usable now, the person's own settings first. */
  list(): Promise<EmailAccount[]>
  /** Told to the model when there is none. */
  setupHint: string
}

export function addressKey(address: string): string {
  return address.trim().toLowerCase()
}

export function sameAddress(a: string, b: string): boolean {
  return addressKey(a) === addressKey(b)
}

export function connectionRevision(connection: Omit<MailConnection, 'password'>, password: string): string {
  const material = JSON.stringify([
    connection.address, connection.username, connection.imap, connection.smtp,
    connection.caldavUrl ?? '', connection.tlsCiphers ?? '',
    createHash('sha256').update(password).digest('hex'),
  ])
  return createHash('sha256').update(material).digest('hex').slice(0, 16)
}

/**
 * The account the email channel settings describe, or undefined when they are
 * off or incomplete. IMAP uses the SMTP host on port 993, and the username is
 * also the address, as the settings screen asks for them.
 */
export function accountFromChannel(
  raw: EmailChannelConfig | undefined,
  defaults: Pick<EmailChannelConfig, 'caldavUrl' | 'tlsCiphers'> | undefined,
  origin: string,
): EmailAccount | undefined {
  if (!raw?.enabled || !raw.smtp) return undefined
  const config = normalizeEmailChannelConfig({
    ...raw,
    // Settings made before these were seeded carry neither; the calendar tools need the URL.
    caldavUrl: raw.caldavUrl ?? defaults?.caldavUrl,
    tlsCiphers: raw.tlsCiphers ?? defaults?.tlsCiphers,
  })
  const { host, port, secure, user, password } = config.smtp
  if (!host || !user || !password || !Number.isInteger(port)) return undefined
  const settings: Omit<MailConnection, 'password'> = {
    address: user,
    username: user,
    imap: { host, port: 993 },
    smtp: { host, port, secure: !!secure },
    ...(config.caldavUrl ? { caldavUrl: config.caldavUrl } : {}),
    ...(config.tlsCiphers ? { tlsCiphers: config.tlsCiphers } : {}),
  }
  return {
    address: user,
    origin,
    hasCalendar: !!config.caldavUrl,
    serverHost: host,
    revision: connectionRevision(settings, password),
    connection: async () => ({ ...settings, password }),
  }
}

/** The CalDAV URL with its placeholders filled in. */
export function calendarUrl(connection: MailConnection): string {
  return (connection.caldavUrl ?? '')
    .replace(/\{host\}/g, connection.smtp.host)
    .replace(/\{email\}/g, connection.address)
    .replace(/\{username\}/g, connection.username)
}
