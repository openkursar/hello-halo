import { api } from '../../api'
import { orgSignInOffered } from '../../api/enterprise-identity.api'
import { useOrgSignInStore } from '../../stores/org-sign-in.store'

/**
 * Signs in to the store's identity; `force` when the store refused the current
 * token. An identity that comes with the organization sign-in is signed in
 * through it.
 */
export async function signInToStore(force = false): Promise<boolean> {
  const first = await api.storeEnsureSignedIn(force)
  if (first.success && first.data) return true
  if (!orgSignInOffered()) return false
  const status = await api.storeGetSignInStatus()
  if (!status.success || status.data !== 'organization') return false
  const result = await useOrgSignInStore.getState().signIn()
  if (result !== 'succeeded' && typeof result !== 'object') return false
  const again = await api.storeEnsureSignedIn()
  return !!(again.success && again.data)
}
