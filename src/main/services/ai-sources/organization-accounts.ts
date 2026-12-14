import type { OrgAccountRef } from '../../../shared/org-account-identity'
import { getAISourceManager } from './manager'
import { getSubagentModelConfigurationSnapshot } from './subagent-models'

/**
 * The model accounts the organization manages, as last saved. Reads the sources
 * snapshot kept in memory, so it is safe on every turn; empty until the sources
 * have been read once.
 */
export function peekOrganizationModelAccounts(): readonly OrgAccountRef[] {
  return getSubagentModelConfigurationSnapshot()?.sources.filter(source => source.managedBy === 'organization') ?? []
}

/** The organization sign-in as its model accounts follow it; assembled at bootstrap, main process only. */
export interface OrganizationAccountsState {
  /** 'signed-out' from the moment a sign-out is asked for; 'unsettled' changes nothing. */
  status: 'active' | 'signed-out' | 'unsettled'
  /** Opaque; differs between two people signed in one after the other. */
  personKey?: string
  /** Whether each account's own capability works now, by AI source type. */
  modelReady: Readonly<Record<string, boolean>>
}

let last: OrganizationAccountsState | undefined

/**
 * Keeps the accounts that come with the organization sign-in in step with it:
 * each added in the background once its own capability is ready, all of them
 * logged out (removed) once the sign-in ends or another person signs in.
 */
export function followOrganizationSignIn(state: OrganizationAccountsState): void {
  if (state.status === 'unsettled') return
  const previous = last
  last = state
  const manager = getAISourceManager()
  if (state.status === 'signed-out') {
    // The first settled state also removes accounts an earlier run left behind.
    if (previous?.status !== 'signed-out') signOut()
    return
  }
  const otherPerson = previous?.status === 'active' && previous.personKey !== state.personKey
  if (otherPerson) signOut()
  const due = Object.keys(state.modelReady).filter(type => state.modelReady[type]
    && (otherPerson || previous?.status !== 'active' || !previous.modelReady[type]))
  if (!due.length) return
  // A sign-in after an earlier one lapsed may be someone else's, so these sign in again.
  manager.signInOrganizationAccounts(previous !== undefined, due).catch(error => {
    console.warn('[OrganizationAccounts] Sign-in of organization accounts failed', error)
  })

  function signOut(): void {
    manager.signOutOrganizationAccounts().catch(error => {
      console.warn('[OrganizationAccounts] Sign-out of organization accounts failed', error)
    })
  }
}
