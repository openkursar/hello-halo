/**
 * Command-line tools as Halo shows them: the tools installed on this device
 * (the management overview) and those the store offers (its catalog). Each is
 * read once and shared by the walls, the details and the list beside a
 * detail, so opening a tool reads nothing again. A management action answers
 * the new overview, and an install the tool's new catalog entry, which replace
 * what is held here.
 *
 * Both belong to the device being shown. When a phone or remote client
 * switches to another computer they are dropped, and a read or an answer still
 * pending from the previous computer is ignored.
 *
 * While a tool page is shown (`followCliToolChanges`), what has been read is
 * read again on `cli-tools:changed`, which reports the bundled tools being set
 * up at startup.
 */

import { create } from 'zustand'
import { api } from '../api'
import { onServerUrlChange, onWsAuthenticated } from '../api/transport'
import type { CliCatalogTool } from '../../shared/store/store-types'
import { preparingTools } from '../services/cli-tool-preparation'
import type { CliToolPreparationStep, CliToolsOverview } from '../../shared/types/cli-tools'

type Preparing = Record<string, CliToolPreparationStep> | null

interface CliToolsState {
  overview: CliToolsOverview | null
  loadFailed: boolean
  /** Bundled tools still being set up, as the overview reported; null when none is. Changing tools waits meanwhile. */
  preparing: Preparing
  /** What is held was read before this device finished preparing its tools, so it is read again once that settles. */
  unsettled: boolean
  /** Read the overview; concurrent callers share one read. */
  load: () => Promise<void>
  /** Applies only on the device it was taken from: one held across a device switch does nothing. */
  setOverview: (overview: CliToolsOverview) => void

  catalog: CliCatalogTool[] | null
  /** Why the last catalog read failed, as the store's code; null when it did not. */
  catalogError: string | null
  /** `preparing` as the catalog reported it. */
  catalogPreparing: Preparing
  /** Read the store's catalog; concurrent callers share one read and a failure keeps the last list. */
  loadCatalog: () => Promise<void>
  /** Applies only on the device it was taken from, like `setOverview`. */
  setCatalogTool: (tool: CliCatalogTool) => void
}

type Setters = Pick<CliToolsState, 'setOverview' | 'setCatalogTool'>
type SetState = (update: Partial<CliToolsState> | ((state: CliToolsState) => Partial<CliToolsState>)) => void

let device = 0
let readingOverview: Promise<void> | null = null
let readingCatalog: Promise<void> | null = null
let followers = 0
let stopFollowing: (() => void) | null = null
let refreshing = false
let refreshAgain = false
let failedRefreshes = 0
let retryTimer: ReturnType<typeof setTimeout> | null = null

const PREPARATION_RETRIES = 3

/**
 * Taken when an action starts: the check says whether the client still shows
 * the same computer, so an answer arriving after a switch is neither announced
 * nor followed by another read.
 */
export function sameDeviceCheck(): () => boolean {
  const own = device
  return () => own === device
}

/** The overview speaks for the whole device: once its preparation has settled, the catalog's report is stale too. */
function overviewState(overview: CliToolsOverview): Partial<CliToolsState> {
  const unsettled = overview.preparation !== undefined
  return { overview, loadFailed: false, preparing: preparingTools(overview.preparation), unsettled, ...(unsettled ? {} : { catalogPreparing: null }) }
}

function deviceSetters(set: SetState, own: number): Setters {
  return {
    setOverview: overview => { if (own === device) set(overviewState(overview)) },
    setCatalogTool: tool => {
      if (own === device) set(state => ({ catalog: state.catalog?.map(item => (item.id === tool.id ? tool : item)) ?? state.catalog }))
    },
  }
}

export const useCliToolsStore = create<CliToolsState>(set => ({
  overview: null,
  loadFailed: false,
  preparing: null,
  unsettled: false,
  load: () => {
    const own = device
    readingOverview ??= (async () => {
      try {
        const res = await api.cliToolsOverview()
        if (!res.success || !res.data) throw new Error(res.error)
        if (own === device) set(overviewState(res.data))
      } catch (error) {
        console.warn('[CliTools] Could not read the installed tools', error)
        if (own === device) set({ loadFailed: true })
      } finally {
        if (own === device) readingOverview = null
      }
    })()
    return readingOverview
  },

  catalog: null,
  catalogError: null,
  catalogPreparing: null,
  loadCatalog: () => {
    const own = device
    readingCatalog ??= (async () => {
      try {
        const res = await api.storeGetCliCatalog()
        if (own !== device) return
        if (res.success) {
          const preparation = res.data?.preparation
          set(state => ({
            catalog: res.data?.tools ?? [], catalogError: null, catalogPreparing: preparingTools(preparation),
            unsettled: state.unsettled || preparation !== undefined,
          }))
        }
        else set({ catalogError: res.code ?? 'UNEXPECTED' })
      } catch (error) {
        console.warn('[CliTools] Could not read the store\'s command-line tools', error)
        if (own === device) set({ catalogError: 'UNEXPECTED' })
      } finally {
        if (own === device) readingCatalog = null
      }
    })()
    return readingCatalog
  },
  ...deviceSetters(set, device),
}))

function clearRetry(): void {
  if (retryTimer) clearTimeout(retryTimer)
  retryTimer = null
  failedRefreshes = 0
}

/**
 * Read again what has been read, one round at a time: changes reported during
 * a round are answered by a single round after it. A failed round while tools
 * are still being set up is retried a few times, since no further change may
 * be reported to recover it.
 */
async function refreshAfterChange(): Promise<void> {
  if (refreshing) {
    refreshAgain = true
    return
  }
  refreshing = true
  const own = device
  try {
    do {
      // A read already in flight may predate the change; wait for it, then read anew.
      await Promise.all([readingOverview, readingCatalog])
      if (own !== device) return
      refreshAgain = false
      const before = useCliToolsStore.getState()
      const catalogRead = before.catalog !== null || before.catalogError !== null
      await Promise.all([before.load(), catalogRead ? before.loadCatalog() : undefined])
      if (own !== device) return
      const after = useCliToolsStore.getState()
      const failed = after.loadFailed || (catalogRead && after.catalogError !== null)
      if (!failed) clearRetry()
      else if (!refreshAgain && after.unsettled && failedRefreshes < PREPARATION_RETRIES && followers > 0) {
        failedRefreshes++
        if (retryTimer) clearTimeout(retryTimer)
        retryTimer = setTimeout(() => { retryTimer = null; void refreshAfterChange() }, failedRefreshes * 2000)
      }
    } while (refreshAgain && own === device)
  } finally {
    refreshing = false
    // A change reported on the new device while this round was still waiting.
    if (own !== device && refreshAgain) void refreshAfterChange()
  }
}

/** A page opened, or a connection restored, while tools were being set up may have missed the change ending it. */
function refreshIfUnsettled(): void {
  if (useCliToolsStore.getState().unsettled) void refreshAfterChange()
}

/** Follow `cli-tools:changed` until the returned function is called; overlapping followers share one subscription. */
export function followCliToolChanges(): () => void {
  if (followers++ === 0) {
    const stopChanges = api.onCliToolsChanged(() => void refreshAfterChange())
    // An already authenticated connection calls back at once; the read below covers it.
    let subscribing = true
    const stopReconnects = onWsAuthenticated(isCurrent => { if (!subscribing && isCurrent()) refreshIfUnsettled() })
    subscribing = false
    stopFollowing = () => { stopChanges(); stopReconnects() }
    refreshIfUnsettled()
  }
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    if (--followers > 0) return
    stopFollowing?.()
    stopFollowing = null
    clearRetry()
  }
}

onServerUrlChange(() => {
  device++
  readingOverview = null
  readingCatalog = null
  refreshAgain = false
  clearRetry()
  useCliToolsStore.setState({
    overview: null, loadFailed: false, preparing: null, unsettled: false, catalog: null, catalogError: null, catalogPreparing: null,
    ...deviceSetters(useCliToolsStore.setState, device),
  })
})
