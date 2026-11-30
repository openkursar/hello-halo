import type { OrgCapabilityStatus, OrgSignInState } from '../../../shared/types/enterprise-identity'
import type { AISource, HaloConfig } from '../../types'

export type OrgIndicatorTone = 'hidden' | 'pending' | 'muted' | 'attention' | 'ok'
export type OrgSignInNotice = 'pending' | 'withdrawal' | 'incompatible' | 'temporary' | 'issue-failed' | 'read-failed'

/** The organization's model account signed in through its own login, which holds its own token. */
export function orgAccountSignedInDirectly(account: Pick<AISource, 'signedInWith' | 'accessToken'> | undefined): boolean {
  return account?.signedInWith === 'direct' && !!account.accessToken
}

/** The model account that came with the organization sign-in, if any. */
export function orgModelAccount(config: Pick<HaloConfig, 'aiSources'> | null | undefined): AISource | undefined {
  return config?.aiSources?.sources?.find(source => source.managedBy === 'organization')
}

/** The organization's model account, when it is signed in through its own login. */
export function directOrgAccount(config: Pick<HaloConfig, 'aiSources'> | null | undefined): AISource | undefined {
  return config?.aiSources?.sources?.find(source => source.managedBy === 'organization' && orgAccountSignedInDirectly(source))
}

/**
 * `direct`: the organization's model account is signed in through its own
 * login, which counts as signed in while the organization itself is not.
 */
export function orgSignInCardView(state: OrgSignInState | null, readFailed: boolean, desktop: boolean, direct = false) {
  const available = state ? state.status !== 'unconfigured' : readFailed
  const companySignedIn = state?.status === 'active'
  const signedIn = companySignedIn || direct
  const working = state?.capabilities.filter(c => c.status === 'ready') ?? []
  const expired = state?.capabilities.filter(c => c.status === 'expired') ?? []
  const nothingWorks = state?.status === 'signed-out' || working.length === 0
  const notice: OrgSignInNotice | null = state?.withdrawalPending ? 'withdrawal'
    : state?.status === 'unavailable' ? (state.unavailableReason ?? 'temporary')
      : readFailed ? 'read-failed'
        : state?.credentialFailed ? 'issue-failed'
          : state?.status === 'loading' || state?.status === 'restoring' ? 'pending' : null
  const offerRetry = available && (notice === 'read-failed' || (desktop &&
    (notice === 'withdrawal' || notice === 'temporary' || notice === 'issue-failed')))
  // A capability missing while others work is not part of this sign-in; signing in again would not add it.
  const offerSignIn = available && !notice && (companySignedIn || state?.status === 'signed-out' && !direct) &&
    (nothingWorks || expired.length > 0)
  // Signed in through the account alone; signing out of it is how another way of signing in is chosen.
  const signedInDirectly = direct && !companySignedIn
  return {
    available, signedIn, signedInDirectly, working, expired, nothingWorks, notice, offerRetry, offerSignIn,
    status: notice === 'withdrawal' ? 'withdrawal-pending' : state?.status ?? 'unavailable',
    tools: state?.boundTools ?? [],
  }
}

export type OrgModelAccountStatus = OrgCapabilityStatus | 'not-connected'

export interface OrgModelAccountRow {
  aiSourceType: string
  label: string
  status: OrgModelAccountStatus
  /** What retrying does: sign the account in again, or sign in to the organization again (desktop only). */
  retry?: 'connect' | 'sign-in'
}

/**
 * The model account that came with the sign-in, listed beside the capabilities
 * when the build names it: connected once it holds its own token, otherwise
 * as its capability stands. Before a first exchange succeeds there is no
 * account yet, and the first named one is listed as not connected.
 */
export function orgModelAccountRow(state: OrgSignInState | null, account: Pick<AISource, 'provider' | 'accessToken' | 'signedInWith'> | undefined, desktop = false): OrgModelAccountRow | undefined {
  const entry = account
    ? state?.modelAccounts?.find(item => item.aiSourceType === account.provider)
    : state?.modelAccounts?.[0]
  if (!entry) return undefined
  const capability = state?.capabilities.find(item => item.id === entry.capability)?.status ?? 'missing'
  const status = orgAccountSignedInDirectly(account) ? 'ready'
    : capability !== 'ready' ? capability : account?.accessToken ? 'ready' : 'not-connected'
  // A capability left out of the sign-in, or no sign-in at all, is not something a retry changes.
  const retry = status === 'not-connected' ? 'connect' : status === 'expired' && desktop ? 'sign-in' : undefined
  return { aiSourceType: entry.aiSourceType, label: entry.label, status, ...(retry && { retry }) }
}

/**
 * Where the sign-in appears among the AI model accounts: its own card once
 * there is anything to show or manage, otherwise an option among the logins
 * (desktop only, where signing in is possible).
 */
export function orgSettingsPlacement(state: OrgSignInState | null, readFailed: boolean, desktop: boolean, hasAccount: boolean): 'card' | 'option' | 'none' {
  if (hasAccount || state?.withdrawalPending) return 'card'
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

export function orgIndicatorView(state: OrgSignInState | null, desktop: boolean, readFailed = false, mailboxSetup?: string, direct = false) {
  const view = orgSignInCardView(state, readFailed, desktop, direct)
  const { working, expired, notice, nothingWorks } = view
  const tone: OrgIndicatorTone = !view.available ? 'hidden' : notice === 'pending' ? 'pending' :
    notice === 'withdrawal' || notice === 'issue-failed' ? 'attention' : notice ? 'muted' : view.signedInDirectly ? 'ok' :
      nothingWorks || expired.length > 0 || mailboxSetup ? 'attention' : 'ok'
  const clickSignsIn = tone === 'attention' && !notice && nothingWorks && desktop && !state?.signingIn
  return { ...view, tone, clickSignsIn, mailboxSetup }
}
