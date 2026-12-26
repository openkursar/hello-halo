import { useLayoutEffect } from 'react'
import { orgSignInOffered } from '../api/enterprise-identity.api'
import { isCapacitor } from '../api/transport'
import { useOrgSignInStore } from '../stores/org-sign-in.store'
import { useServerStore } from '../stores/server.store'
import { setCategoryScope, syncCategoryStorage } from '../stores/conversation-categories.store'

/** Browser origins and desktop profiles already have separate storage. Mobile can switch hosts in one origin. */
export function useCategoryIdentity(ready: boolean) {
  const offered = ready && orgSignInOffered()
  useLayoutEffect(() => {
    if (!ready) { setCategoryScope(''); return }
    const update = () => {
      const host = isCapacitor() ? useServerStore.getState().activeId : 'local'
      const { state, readFailed } = useOrgSignInStore.getState()
      const account = offered ? (!readFailed && state?.status === 'active' && !state.pendingSignOut && state.account?.username) : 'profile'
      setCategoryScope(host && account ? JSON.stringify([host, offered, account]) : '')
    }
    if (offered) useOrgSignInStore.getState().start()
    const offIdentity = offered ? useOrgSignInStore.subscribe(update) : undefined
    const offHost = isCapacitor() ? useServerStore.subscribe(update) : undefined
    window.addEventListener('storage', syncCategoryStorage)
    update()
    return () => {
      offIdentity?.()
      offHost?.()
      window.removeEventListener('storage', syncCategoryStorage)
      setCategoryScope('')
    }
  }, [ready, offered])
}
