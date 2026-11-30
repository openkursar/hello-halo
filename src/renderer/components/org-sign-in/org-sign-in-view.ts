import type { OrgCapabilityStatus, OrgSignInState } from '../../../shared/types/enterprise-identity'
import type { AISource, HaloConfig } from '../../types'

export type OrgIndicatorTone = 'hidden' | 'pending' | 'muted' | 'attention' | 'ok'
export type OrgSignInNotice = 'pending' | 'withdrawal' | 'incompatible' | 'temporary' | 'issue-failed' | 'read-failed'

export function orgSignInCardView(state: OrgSignInState | null, readFailed: boolean, desktop: boolean) {
  const available = state ? state.status !== 'unconfigured' : readFailed
  const signedIn = state?.status === 'active'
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
  const offerSignIn = available && !notice && (signedIn || state?.status === 'signed-out') &&
    (nothingWorks || expired.length > 0)
  return {
    available, signedIn, working, expired, nothingWorks, notice, offerRetry, offerSignIn,
    status: notice === 'withdrawal' ? 'withdrawal-pending' : state?.status ?? 'unavailable',
    tools: state?.boundTools ?? [],
  }
}

export type OrgModelAccountStatus = OrgCapabilityStatus | 'not-connected'

export interface OrgModelAccountRow {
  aiSourceType: string
  label: string
  /** Only `not-connected` is changed by retrying the account; the card's own actions cover the rest. */
  status: OrgModelAccountStatus
}

/**
 * Each model account the build names for the sign-in, in its order, read
 * against the accounts that came with the sign-in: connected once its account
 * holds its own token, not connected while its capability is ready but no
 * exchange has succeeded (there may be no account yet), and otherwise as its
 * capability stands.
 */
export function orgModelAccountRows(state: OrgSignInState | null, organizationAccounts: Pick<AISource, 'provider' | 'accessToken'>[]): OrgModelAccountRow[] {
  return (state?.modelAccounts ?? []).map(entry => {
    const account = organizationAccounts.find(item => item.provider === entry.aiSourceType)
    const capability = state?.capabilities.find(item => item.id === entry.capability)?.status ?? 'missing'
    const status = capability !== 'ready' ? capability : account?.accessToken ? 'ready' : 'not-connected'
    return { aiSourceType: entry.aiSourceType, label: entry.label, status }
  })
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

export function orgIndicatorView(state: OrgSignInState | null, desktop: boolean, readFailed = false, mailboxSetup?: string) {
  const view = orgSignInCardView(state, readFailed, desktop)
  const { working, expired, notice, nothingWorks } = view
  const tone: OrgIndicatorTone = !view.available ? 'hidden' : notice === 'pending' ? 'pending' :
    notice === 'withdrawal' || notice === 'issue-failed' ? 'attention' : notice ? 'muted' :
      nothingWorks || expired.length > 0 || mailboxSetup ? 'attention' : 'ok'
  const clickSignsIn = tone === 'attention' && !notice && nothingWorks && desktop && !state?.signingIn
  return { ...view, tone, clickSignsIn, mailboxSetup }
}
