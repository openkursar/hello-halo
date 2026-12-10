/**
 * Organization sign-in — what the renderer sees (see
 * services/enterprise-identity/DESIGN.md). Never carries a proof, ticket or
 * credential.
 */

export type OrgSignInStatus =
  /** The build has no organization sign-in. Nothing is shown. */
  | 'unconfigured'
  /** The provider is being loaded. */
  | 'loading'
  /** The provider could not be loaded or speaks another contract version. */
  | 'unavailable'
  /** The provider is recovering an earlier sign-in; not yet known whether it holds. */
  | 'restoring'
  | 'signed-out'
  /** At least one capability was obtained; see each capability's own status. */
  | 'active'

export interface OrgSignInRequest {
  /** Offer a choice without starting a method automatically. */
  chooseMethod?: boolean
}

export type OrgCapabilityStatus = 'ready' | 'expired' | 'missing'

export interface OrgCapabilityView {
  id: string
  label: string
  status: OrgCapabilityStatus
  expiresAt?: number
  /** Each client resolves these in its own interface language. */
  description?: string | Record<string, string>
  requirement?: string | Record<string, string>
  /** A generic icon name; see `OrgCapabilityInfo.icon`. */
  icon?: string
}

export interface OrgBoundToolView {
  toolId: string
  capability: string
  access: 'ready' | 'none' | 'maybe-still-valid'
}

/** A model account that comes with the sign-in, as the sign-in lists it. */
export interface OrgModelAccountView {
  aiSourceType: string
  label: string
  /** The capability the account comes with. */
  capability: string
  /** Each client resolves these in its own interface language. */
  description?: string | Record<string, string>
  requirement?: string | Record<string, string>
  /** Shown in place of `description` while signed out. */
  signedOutDescription?: string | Record<string, string>
  /** The alternative's name when this account is signed in on its own. */
  directSignInLabel?: string | Record<string, string>
  icon?: string
}

export interface OrgSignInState {
  status: OrgSignInStatus
  /** Display name of the sign-in, chosen by the build. */
  name?: string
  /** Each client resolves the composer label in its own interface language. */
  entryLabel?: string | Record<string, string>
  account?: { displayName: string; username?: string }
  /** How the person signed in, when the provider names it. */
  method?: { label: string | Record<string, string> }
  /** Every capability the provider offers, in its order. */
  capabilities: OrgCapabilityView[]
  /** Model accounts the build names for the sign-in to list, in its order. */
  modelAccounts?: OrgModelAccountView[]
  boundTools: OrgBoundToolView[]
  /** A sign-in window is open. */
  signingIn: boolean
  /** Whether "remove this device" is offered. */
  canUnbindDevice: boolean
  /** A bound tool has no valid issued credential after an issue failure. */
  credentialFailed?: boolean
  /** The last sign-out did not complete. Retry must finish this scope before another login. */
  pendingSignOut?: 'session' | 'device'
  /** Earlier credentials could not be isolated from their launchers. */
  withdrawalPending?: true
  unavailableReason?: 'incompatible' | 'temporary'
  /**
   * The person's own mailbox that came with the sign-in. `expired` until they
   * sign in again; `refused` when its server wants the mailbox's own client
   * password, until they sign in again or set the mailbox up themselves.
   */
  mailbox?: { address: string; status: 'ready' | 'expired' | 'refused'; capability: string; refusal?: OrgMailboxRefusalHelp }
  /** The capability the build offers the mailbox under, also when this sign-in does not include it. */
  mailCapability?: string
}

/**
 * What the settings row and the AI say when the mail server does not accept
 * the sign-in and the build gives no explanation of its own. The row shows it
 * through `t()` with this exact text.
 */
export const DEFAULT_MAIL_REFUSAL_TEXT =
  'The mail server did not accept your organization sign-in. If your mailbox has a separate password for mail clients, enter it here.'

/**
 * The build's own explanation for a mail server that does not accept the
 * sign-in (`enterpriseIdentity.mail.refusal`), localized like other product
 * texts; Halo's generic sentence is used without it.
 */
export interface OrgMailboxRefusalHelp {
  description: string | Record<string, string>
  docs?: { url: string; label?: string | Record<string, string> }
}

/**
 * The client password a person saved for the mailbox that comes with their
 * sign-in, used in place of the sign-in's password when that mailbox asks for
 * its own (stored in config as `organizationMailbox`).
 */
export interface OrgMailboxClientPassword {
  address: string
  /** The sign-in name the server accepted with it. */
  username: string
  password: string
}

/** Why a work mailbox action did not complete. */
export type OrgMailboxActionResult =
  | { ok: true }
  | { ok: false; reason: 'refused' | 'unreachable' | 'unavailable' }

/** `{ alternative }`: the person chose to sign in to that model account directly instead. */
export type OrgSignInResult = 'succeeded' | 'cancelled' | 'expired' | 'failed' | 'busy' | { alternative: string }

/** Ready, expired or missing capability counts, for compact displays. */
export function summarizeOrgSignIn(state: OrgSignInState): { ready: number; attention: number } {
  let ready = 0
  let attention = 0
  for (const capability of state.capabilities) {
    if (capability.status === 'ready') ready++
    else attention++
  }
  return { ready, attention }
}
