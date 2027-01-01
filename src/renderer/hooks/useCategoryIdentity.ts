import { useLayoutEffect } from 'react'
import { orgSignInOffered } from '../api/enterprise-identity.api'
import { api } from '../api'
import { isCapacitor, isElectron, onWsAuthenticated, sendWsMessage } from '../api/transport'
import { useOrgSignInStore } from '../stores/org-sign-in.store'
import { useServerStore } from '../stores/server.store'
import { applyConversationStar, refreshConversationStars } from '../stores/chat.store'
import { refreshCategories, setCategoryScope, subscribeCategoryStars, syncCategoryStorage, watchCategoryViews } from '../stores/conversation-categories.store'

export function useCategoryIdentity(ready: boolean) {
  const offered = ready && orgSignInOffered()
  useLayoutEffect(() => {
    if (!ready) { setCategoryScope(''); return }
    const update = () => {
      const host = isCapacitor() ? useServerStore.getState().activeId : 'local'
      const { state, readFailed } = useOrgSignInStore.getState()
      const available = !offered || (!readFailed && state?.status === 'active' && !state.pendingSignOut)
      setCategoryScope(host && available ? host : '')
    }
    if (offered) useOrgSignInStore.getState().start()
    const offIdentity = offered ? useOrgSignInStore.subscribe(update) : undefined
    const offHost = isCapacitor() ? useServerStore.subscribe(update) : undefined
    const offStars = subscribeCategoryStars(applyConversationStar, refreshConversationStars)
    const offChanges = api.onConversationCategoriesChanged(refreshCategories)
    window.addEventListener('storage', syncCategoryStorage)
    const resume = () => { if (!document.hidden) refreshCategories() }
    document.addEventListener('visibilitychange', resume)
    if (isElectron()) watchCategoryViews(spaces => {
      void api.setCategoryViews(spaces).catch(() => console.warn('[Categories] Desktop subscription failed'))
    })
    const offReconnect = onWsAuthenticated(isCurrent => {
      watchCategoryViews(spaces => {
        if (isCurrent()) sendWsMessage('category-views', { spaces })
      })
      refreshConversationStars()
    })
    update()
    return () => {
      offChanges()
      offReconnect()
      offStars()
      offIdentity?.()
      offHost?.()
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('storage', syncCategoryStorage)
      setCategoryScope('')
      watchCategoryViews(undefined)
    }
  }, [ready, offered])
}
