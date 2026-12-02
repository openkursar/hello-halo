/**
 * Store View
 *
 * Main container for the App Store tab. Handles layout coordination
 * between the header (search/filter), grid/detail views, and install dialog.
 */

import { useEffect, useRef, useState } from 'react'
import { AlertCircle } from 'lucide-react'
import { api } from '../../api'
import { useAppsPageStore } from '../../stores/apps-page.store'
import { useStoreRevalidation } from '../../hooks/useStoreRevalidation'
import { currentShell, takeEntry } from '../../services/home-telemetry'
import { StoreHeader } from './StoreHeader'
import { StoreCategoryBar } from './StoreCategoryBar'
import { StoreGrid } from './StoreGrid'
import { StoreDiscover } from './StoreDiscover'
import { StoreDetail } from './StoreDetail'
import { StoreMine } from './StoreMine'
import { StoreCliTools } from './StoreCliTools'
import { StoreCliToolDetail } from './StoreCliToolDetail'
import { StoreSkeletonGrid } from './StoreSkeletonGrid'
import { useTranslation } from '../../i18n'

export function StoreView() {
  const { t } = useTranslation()
  const storeLoading = useAppsPageStore(state => state.storeLoading)
  const storeError = useAppsPageStore(state => state.storeError)
  const storeSelectedSlug = useAppsPageStore(state => state.storeSelectedSlug)
  const storeMineOpen = useAppsPageStore(state => state.storeMineOpen)
  const storeCliOpen = useAppsPageStore(state => state.storeCliOpen)
  const storeCliSelectedId = useAppsPageStore(state => state.storeCliSelectedId)
  const storeApps = useAppsPageStore(state => state.storeApps)
  const storeTypeFilter = useAppsPageStore(state => state.storeTypeFilter)
  const storeSearchQuery = useAppsPageStore(state => state.storeSearchQuery)
  const loadStoreApps = useAppsPageStore(state => state.loadStoreApps)
  const checkUpdates = useAppsPageStore(state => state.checkUpdates)
  const didInitRef = useRef(false)
  const [cliReloadKey, setCliReloadKey] = useState(0)

  // Only while the store is the view in front of the user — a background tab has
  // nothing to keep fresh.
  useStoreRevalidation(!storeSelectedSlug && !storeMineOpen && !storeCliOpen)

  // Store funnel: entering the store and every tab switch.
  useEffect(() => {
    void api.trackEvent('store.view', { tab: storeTypeFilter ?? 'discover', entry: takeEntry(), shell: currentShell() })
  }, [storeTypeFilter])

  // Load store apps and update badges on mount.
  // Skip the load if one is already in flight — this happens when an external
  // caller (e.g. openMarketplaceFilteredBy from Home or empty-state CTAs) has
  // already kicked off a fetch before StoreView mounted. The in-flight call
  // is the authoritative one; firing a second request here would double the
  // network traffic for no benefit.
  useEffect(() => {
    if (didInitRef.current) return
    didInitRef.current = true

    if (storeApps.length === 0 && !storeLoading) {
      void loadStoreApps()
    }
    void checkUpdates()
  }, [storeApps.length, storeLoading, loadStoreApps, checkUpdates])

  // Command-line tools tab: its own catalog, so no category bar and no store
  // loading or error states.
  if (storeCliOpen && !storeSelectedSlug && !storeMineOpen) {
    if (storeCliSelectedId) {
      return (
        <div className="flex-1 flex flex-col overflow-hidden">
          <StoreCliToolDetail toolId={storeCliSelectedId} />
        </div>
      )
    }
    return (
      <div className="flex-1 flex flex-col overflow-hidden">
        <StoreHeader onRefresh={() => setCliReloadKey(key => key + 1)} />
        <div className="flex-1 overflow-y-auto bg-muted/20">
          <StoreCliTools reloadKey={cliReloadKey} />
        </div>
      </div>
    )
  }

  // Error state
  if (storeError && !storeLoading && storeApps.length === 0) {
    return (
      <div className="flex-1 flex flex-col">
        <StoreHeader />
        <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8 text-center">
          <div className="w-12 h-12 rounded-xl bg-red-500/10 flex items-center justify-center">
            <AlertCircle className="w-6 h-6 text-red-400" />
          </div>
          <div>
            <p className="text-sm font-medium text-foreground">
              {t('Failed to load store')}
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              {storeError}
            </p>
          </div>
          <button
            onClick={() => loadStoreApps()}
            className="px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 transition-colors"
          >
            {t('Retry')}
          </button>
        </div>
      </div>
    )
  }

  // Loading state (initial load only) — skeleton grid over a bare spinner so
  // the first paint reads as content arriving.
  if (storeLoading && storeApps.length === 0) {
    return (
      <div className="flex-1 flex flex-col">
        <StoreHeader />
        <div className="flex-1 overflow-y-auto bg-muted/20">
          <StoreSkeletonGrid />
        </div>
      </div>
    )
  }

  // Detail view
  if (storeSelectedSlug) {
    return (
      <div className="flex-1 flex flex-col overflow-hidden">
        <StoreDetail />
      </div>
    )
  }

  // My Publications second-level view
  if (storeMineOpen) {
    return <StoreMine />
  }

  const showDiscover = storeTypeFilter === null && !storeSearchQuery

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <StoreHeader />
      {showDiscover ? (
        <div className="flex-1 overflow-y-auto bg-muted/20">
          <StoreDiscover />
        </div>
      ) : (
        // Category bar stays fixed; only the grid scrolls beneath it. Searching
        // from Discover leaves the type filter null, so the bar renders nothing
        // and the scroll area has to supply the gap it would have provided.
        <div className="flex-1 flex flex-col overflow-hidden bg-muted/20">
          <StoreCategoryBar />
          <div className={`flex-1 overflow-y-auto ${storeTypeFilter === null ? 'pt-3' : ''}`}>
            <StoreGrid />
          </div>
        </div>
      )}
    </div>
  )
}
