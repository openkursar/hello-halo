import type { OrgCapabilityStatus, OrgModelAccountView, OrgSignInState } from '../../../shared/types/enterprise-identity'
import { resolveLocalizedText } from '../../../shared/types/ai-sources'
import type { AISource, HaloConfig } from '../../types'

export type OrgIndicatorTone = 'hidden' | 'pending' | 'muted' | 'attention' | 'ok'
export type OrgSignInNotice = 'pending' | 'withdrawal' | 'sign-out-failed' | 'incompatible' | 'temporary' | 'issue-failed' | 'read-failed'

function signOutNotice(state: OrgSignInState | null) {
  return state?.withdrawalPending ? 'withdrawal' : state?.pendingSignOut ? 'sign-out-failed' : null
}

export function orgEntryLabel(state: OrgSignInState | null, language: string, name: string): string {
  return (state?.entryLabel && resolveLocalizedText(state.entryLabel, language)) || name
}

/** Only an account issued for the same reported login can supply a missing display name. */
export function orgAccountLabel(state: OrgSignInState | null, accounts: AISource[]): string | undefined {
  const account = state?.account
  const direct = state?.status !== 'active' ? accounts.find(orgAccountSignedInDirectly)?.user : undefined
  const login = account?.username?.trim() || direct?.uid?.trim()
  let name = account?.displayName?.trim() || direct?.name?.trim()
  if (account && login && (!name || name === login)) {
    name = accounts.find(source => !source.signedInWith && source.user?.uid === login)?.user?.name?.trim() || name
  }
  if (!login || !name || login === name || name.startsWith(`${login}(`) || name.startsWith(`${login}（`)) return name || login
  return `${login}(${name})`
}

/** The organization's model account signed in through the account's own login, which holds its own token. */
export function orgAccountSignedInDirectly(account: Pick<AISource, 'signedInWith' | 'accessToken'> | undefined): boolean {
  return account?.signedInWith === 'direct' && !!account.accessToken
}

/**
 * The model account the organization card presents: once the sign-in has ended
 * only one signed in with its own login, even before the sign-out's removal of
 * the others reaches this view.
 */
export function orgCardAccount<T extends Pick<AISource, 'signedInWith' | 'accessToken'>>(state: OrgSignInState | null, account: T | undefined): T | undefined {
  return state?.status === 'signed-out' && !orgAccountSignedInDirectly(account) ? undefined : account
}

/**
 * `direct`: the model account is signed in through its own login, which counts
 * as signed in while the organization itself is not.
 */
export function orgSignInCardView(state: OrgSignInState | null, readFailed: boolean, desktop: boolean, direct = false) {
  const available = state ? state.status !== 'unconfigured' : readFailed
  const organizationSignedIn = state?.status === 'active'
  const signedIn = organizationSignedIn || direct
  const working = state?.capabilities.filter(c => c.status === 'ready') ?? []
  const expired = state?.capabilities.filter(c => c.status === 'expired') ?? []
  const nothingWorks = state?.status === 'signed-out' || working.length === 0
  const notice: OrgSignInNotice | null = signOutNotice(state) ?? (
    state?.status === 'unavailable' ? (state.unavailableReason ?? 'temporary')
      : readFailed ? 'read-failed'
        : state?.credentialFailed ? 'issue-failed'
          : state?.status === 'loading' || state?.status === 'restoring' ? 'pending' : null
  )
  const offerRetry = available && (notice === 'read-failed' || (desktop &&
    (notice === 'withdrawal' || notice === 'sign-out-failed' || notice === 'temporary' || notice === 'issue-failed')))
  // A capability missing while others work is not part of this sign-in; signing in again would not add it.
  const offerSignIn = available && !notice && (organizationSignedIn || state?.status === 'signed-out') &&
    (nothingWorks || expired.length > 0)
  // Signed in through the account alone; the organization's sign-in still lands on the same account.
  const signedInDirectly = direct && !organizationSignedIn
  return {
    available, signedIn, signedInDirectly, working, expired, nothingWorks, notice, offerRetry, offerSignIn,
    status: notice === 'withdrawal' ? 'withdrawal-pending' : notice === 'sign-out-failed' ? notice : state?.status ?? 'unavailable',
    tools: state?.boundTools ?? [],
  }
}

export type OrgModelAccountStatus = OrgCapabilityStatus | 'not-connected'

export interface OrgModelAccountRow extends Pick<OrgModelAccountView, 'aiSourceType' | 'label' | 'description' | 'signedOutDescription' | 'requirement' | 'icon'> {
  /** Only `not-connected` is changed by retrying the account; the card's own actions cover the rest. */
  status: OrgModelAccountStatus
}

/** A row's one-line description in the reader's language; empty when the build gives none. */
export function orgDescription(text: string | Record<string, string> | undefined, language: string): string {
  return text ? resolveLocalizedText(text, language).trim() : ''
}

/**
 * Each model account the build names for the sign-in, in its order, read
 * against the accounts that came with the sign-in: connected once its account
 * holds its own token or is signed in with its own login, not connected while
 * its capability is ready but no exchange has succeeded (there may be no
 * account yet), and otherwise as its capability stands.
 */
export function orgModelAccountRows(
  state: OrgSignInState | null,
  organizationAccounts: Pick<AISource, 'provider' | 'accessToken' | 'signedInWith'>[]
): OrgModelAccountRow[] {
  return (state?.modelAccounts ?? []).map(entry => {
    const account = organizationAccounts.find(item => item.provider === entry.aiSourceType)
    const capability = state?.capabilities.find(item => item.id === entry.capability)?.status ?? 'missing'
    const status = orgAccountSignedInDirectly(account) ? 'ready'
      : capability !== 'ready' ? capability : account?.accessToken ? 'ready' : 'not-connected'
    return {
      aiSourceType: entry.aiSourceType, label: entry.label, status,
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.signedOutDescription ? { signedOutDescription: entry.signedOutDescription } : {}),
      ...(entry.requirement ? { requirement: entry.requirement } : {}),
      ...(entry.icon ? { icon: entry.icon } : {}),
    }
  })
}

/**
 * Where the sign-in appears among the AI model accounts: its own card once
 * there is anything to show or manage, otherwise an option among the logins
 * (desktop only, where signing in is possible).
 */
export function orgSettingsPlacement(state: OrgSignInState | null, readFailed: boolean, desktop: boolean, hasAccount: boolean): 'card' | 'option' | 'none' {
  if (hasAccount || signOutNotice(state)) return 'card'
  if (!state) return readFailed ? 'card' : 'none'
  switch (state.status) {
    case 'active':
    case 'restoring':
    case 'unavailable':
      return 'card'
    case 'signed-out':
      return desktop ? 'option' : 'none'
    default:
      return 'none'
  }
}

/**
 * What the organization entry on the first-run model choice offers. It keeps
 * its place in every state and reads the state as the settings card does;
 * `direct` offers the login it stands for as itself, since the sign-in cannot
 * work in this version.
 */
export type OrgSetupEntry =
  | { kind: 'checking' | 'signing-in' | 'sign-in' | 'direct' }
  | { kind: 'signed-in'; account?: string }
  | { kind: 'retry'; notice: OrgSignInNotice }

export function orgSetupEntryView(state: OrgSignInState | null, readFailed: boolean): OrgSetupEntry {
  if (!state && !readFailed) return { kind: 'checking' }
  if (state?.status === 'unconfigured') return { kind: 'direct' }
  const unfinished = signOutNotice(state)
  if (unfinished) return { kind: 'retry', notice: unfinished }
  if (state?.signingIn) return { kind: 'signing-in' }
  const view = orgSignInCardView(state, readFailed, true)
  if (view.notice === 'pending') return { kind: 'checking' }
  if (view.notice === 'incompatible') return { kind: 'direct' }
  if (view.signedIn && !view.nothingWorks) return { kind: 'signed-in', account: state?.account?.displayName }
  if (view.offerRetry && view.notice) return { kind: 'retry', notice: view.notice }
  return { kind: 'sign-in' }
}

/**
 * Where the organization option goes among the logins shown: the place of the
 * first login it stands for, or first when it stands for none.
 */
export function organizationOptionIndex<T extends { organizationSignIn?: true }>(all: T[], shown: T[]): number {
  const replaced = all.findIndex(provider => provider.organizationSignIn)
  return replaced < 0 ? 0 : shown.filter(provider => all.indexOf(provider) < replaced).length
}

/** "A, B and C" in the reader's language. */
export function joinLabels(labels: string[], language: string): string {
  try {
    return new Intl.ListFormat(language, { style: 'long', type: 'conjunction' }).format(labels)
  } catch {
    return labels.join(', ')
  }
}

/** Element id of the work mailbox's row in Settings. */
export const WORK_MAILBOX_ANCHOR = 'work-mailbox'

/** A client password is saved for the signed-in mailbox (settings mask its value; only its presence is read). */
export function orgMailboxUsesClientPassword(state: OrgSignInState | null, config: Pick<HaloConfig, 'organizationMailbox'> | null | undefined): boolean {
  const saved = config?.organizationMailbox
  const address = state?.mailbox?.address
  return !!(saved?.password && address && saved.address?.toLowerCase() === address.toLowerCase())
}

/** The mail capability whose mailbox asks for its own client password and has none saved yet. */
export function orgMailboxSetupCapability(state: OrgSignInState | null, config: Pick<HaloConfig, 'organizationMailbox'> | null | undefined): string | undefined {
  return state?.status === 'active' && state.mailbox?.status === 'refused' && !orgMailboxUsesClientPassword(state, config)
    ? state.mailbox.capability
    : undefined
}

/** The mail capability this sign-in does not include, which the person can still set up by hand. */
export function orgMailByHandCapability(state: OrgSignInState | null, direct = false): string | undefined {
  const id = state?.mailCapability
  return (state?.status === 'active' || (direct && state?.status === 'signed-out')) && id && state.capabilities.find(capability => capability.id === id)?.status === 'missing'
    ? id
    : undefined
}

/**
 * The model account signing in would bring to someone with no AI source yet,
 * while signing in is what this desktop offers; otherwise nothing.
 */
export function orgFirstModelOffer(state: OrgSignInState | null, readFailed: boolean, desktop: boolean, hasSources: boolean): OrgModelAccountView | undefined {
  if (!desktop || hasSources || !state || orgSignInCardView(state, readFailed, desktop).notice) return undefined
  const account = state.modelAccounts?.[0]
  if (state.status === 'signed-out') return account
  // When the grant is already ready, the model account's exchange needs Retry, not another sign-in.
  return state.status === 'active' && account && state.capabilities.some(c => c.id === account.capability && c.status !== 'ready')
    ? account : undefined
}

export function orgIndicatorView(state: OrgSignInState | null, desktop: boolean, readFailed = false, mailboxSetup?: string, direct = false) {
  const view = orgSignInCardView(state, readFailed, desktop, direct)
  const { expired, notice, nothingWorks } = view
  const tone: OrgIndicatorTone = !view.available ? 'hidden' : notice === 'pending' ? 'pending' :
    notice === 'withdrawal' || notice === 'sign-out-failed' || notice === 'issue-failed' ? 'attention' : notice ? 'muted' : view.signedInDirectly ? 'ok' :
      nothingWorks || expired.length > 0 || mailboxSetup ? 'attention' : 'ok'
  return { ...view, tone, mailboxSetup }
}
