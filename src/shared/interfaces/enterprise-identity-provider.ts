/**
 * Contract between Halo and a build's organization sign-in provider (v2).
 *
 * A build that signs users in with an organization identity ships a module and
 * names it in product.json (`enterpriseIdentity.provider`). The module exports
 * a `get…Provider()` function returning this interface.
 *
 * The provider owns everything about signing in: its page (shown by Halo in an
 * isolated window), any QR code or phone confirmation, silent restore on load,
 * renewal, and the proof or ticket it receives. Halo only shows its state,
 * opens its page, and asks it for a short-lived credential for a named
 * audience, which goes to the bound tool's process and nowhere else.
 */

import type { OrgSignInRequest } from '../types/enterprise-identity'

export const ENTERPRISE_IDENTITY_CONTRACT_VERSION = 2

/** A capability the provider can grant, with its display name in the user's language. */
export interface OrgCapabilityInfo {
  id: string
  label: string
  /** One line under the label, such as what it opens; a string or `{ "en": …, "zh-CN": … }`. */
  description?: string | Record<string, string>
  /** What is needed to access this capability, shown only while signed out. */
  requirement?: string | Record<string, string>
  /** One of Halo's generic icon names ("server", "mail", "sparkles", "briefcase"); others show a neutral icon. */
  icon?: string
}

export interface OrgCapabilityState {
  status: 'ready' | 'expired'
  /** Epoch ms when it stops working, when known. */
  expiresAt?: number
}

export interface OrgProviderSnapshot {
  /**
   * 'restoring' while the provider is still recovering an earlier sign-in
   * after load. A provider holding a sign-in it can restore reports
   * 'restoring' from its first snapshot until the restore ends: a first
   * settled snapshot without capabilities reads as signed out, which signs
   * the model accounts that come with the sign-in out.
   */
  phase: 'restoring' | 'settled'
  /**
   * Opaque id of the signed-in person and session. A different value means a
   * different principal even under the same display name; Halo then withdraws
   * every credential of the previous one. A settled snapshot with any
   * capability must provide a non-empty subject. Stays in the main process.
   */
  subject?: string
  /** Display only; never given to the model. */
  account?: { displayName: string; username?: string }
  /**
   * How the person signed in, when the provider offers more than one way. The
   * label is display only; a valid `id` (1-32 of [A-Za-z0-9_-]; otherwise
   * ignored) is passed unverified with model account proofs, so the account's
   * server can tell the ways apart.
   */
  method?: { label: string | Record<string, string>; id?: string }
  /** Capabilities obtained in this or an earlier sign-in; an absent id was never obtained. */
  capabilities: Record<string, OrgCapabilityState>
}

/**
 * How one sign-in attempt ended. `{ alternative }` means the person chose one
 * of the alternatives Halo passed to `beginSignIn`; Halo runs that sign-in next.
 */
export type OrgSignInOutcome = 'succeeded' | 'cancelled' | 'expired' | 'failed' | { alternative: string }

/** A sign-in Halo can run instead, for people without the organization identity. */
export interface OrgSignInAlternative {
  /** Answered back unchanged in `{ alternative }`. */
  id: string
  label: string
  description?: string
}

export interface OrgSignInOptions extends OrgSignInRequest {
  /** Offer these beside the provider's own ways in; absent or empty offers none. */
  alternatives?: OrgSignInAlternative[]
}

export interface OrgSignInStart {
  flowId: string
  /** https page, or http on a loopback address, that Halo opens in an isolated window. */
  url: string
  /** Other https origins the page may take the window to, such as an identity provider's consent page. */
  origins?: string[]
}

export interface OrgToolCredential {
  token: string
  /** Epoch ms; Halo asks again before then while the capability lasts. */
  expiresAt: number
}

/**
 * A cookie that signs the person in to the organization's web pages in Halo's
 * built-in browser. Halo always sets it HttpOnly, so page scripts never read it.
 */
export interface OrgBrowserCookie {
  /** A host, or a parent domain such as ".example.com" to cover every subdomain. */
  domain: string
  name: string
  value: string
  /** Defaults to "/". */
  path?: string
  /** Sent over HTTPS only. Defaults to false: intranet sites are often plain HTTP. */
  secure?: boolean
  /** Epoch ms. Halo removes the cookie then and asks again before. */
  expiresAt: number
}

/**
 * The signed-in person's own mailbox on the organization's mail servers, which
 * the build names in product.json (`enterpriseIdentity.mail`).
 */
export interface OrgMailbox {
  /** The person's address; Halo sends from it and shows it. */
  address: string
  /** Sign-in name for those servers. */
  username: string
  password: string
  /** Epoch ms; the password is asked for again on the next connection after this. */
  expiresAt: number
}

export interface EnterpriseIdentityProvider {
  readonly contractVersion: typeof ENTERPRISE_IDENTITY_CONTRACT_VERSION
  /** Every capability this provider can grant, so "not obtained" differs from "not offered". */
  capabilityCatalog(): OrgCapabilityInfo[]
  snapshot(): OrgProviderSnapshot
  /** Fires whenever the snapshot may have changed. */
  onDidChange(listener: () => void): { dispose(): void }
  beginSignIn(options?: OrgSignInOptions): Promise<OrgSignInStart>
  /**
   * The outcome of one attempt. May be called any time after `beginSignIn`,
   * also after the attempt ended, and always answers the same outcome.
   */
  awaitSignIn(flowId: string): Promise<OrgSignInOutcome>
  cancelSignIn(flowId: string): Promise<void>
  /** Re-check the session, e.g. after the system wakes; the provider decides whether to go online. */
  verify?(): Promise<void>
  /** Whether `signOut('device')` (remove this device's binding) is supported. */
  readonly supportsDeviceUnbind?: boolean
  /** 'session' ends the sign-in; 'device' also removes this device's binding. */
  signOut(scope: 'session' | 'device'): Promise<void>
  /**
   * A credential for one audience; fails when its capability is not ready.
   * For a model account's audience (`enterpriseIdentity.modelAccounts`) it is
   * a proof exchanged once for the account's own token, and `expiresAt` is
   * when the sign-in ends, not when the proof stops being accepted: the
   * account's token is capped by it and renewed shortly before it.
   */
  issueCredential(audience: string): Promise<OrgToolCredential>
  /**
   * Variables every user session and the AI terminal receive while a capability
   * is ready, so any program — built in or installed by the user — can find the
   * organization's local access point the way it would on a managed computer.
   * Values must not be secrets: a variable may only point at something that
   * checks the current sign-in itself each time it is used.
   */
  sessionEnvironment?(): Record<string, string>
  /**
   * Cookies that keep the person signed in to the organization's web pages in
   * Halo's built-in browser while the sign-in lasts; [] when none apply now.
   * Asked again before the earliest one expires and whenever the signed-in
   * person or the ready capabilities change.
   */
  browserCookies?(): Promise<OrgBrowserCookie[]>
  /**
   * The person's mailbox while its capability is ready; null when this sign-in
   * carries none or its address is not known for certain. Asked when the
   * signed-in person or the ready capabilities change, and each time Halo opens
   * a mail connection. Answer from memory: Halo waits at most a few seconds and
   * treats a later answer as a failed read. Halo keeps only the address and
   * sign-in name; the password goes to that connection and nowhere else.
   */
  mailbox?(): Promise<OrgMailbox | null>
}
