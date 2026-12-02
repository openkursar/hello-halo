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
 */

import { create } from 'zustand'
import { api } from '../api'
import { onServerUrlChange } from '../api/transport'
import type { CliCatalogTool } from '../../shared/store/store-types'
import type { CliToolsOverview } from '../../shared/types/cli-tools'

interface CliToolsState {
  overview: CliToolsOverview | null
  loadFailed: boolean
  /** Read the overview; concurrent callers share one read. */
  load: () => Promise<void>
  /** Applies only on the device it was taken from: one held across a device switch does nothing. */
  setOverview: (overview: CliToolsOverview) => void

  catalog: CliCatalogTool[] | null
  /** Why the last catalog read failed, as the store's code; null when it did not. */
  catalogError: string | null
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

/**
 * Taken when an action starts: the check says whether the client still shows
 * the same computer, so an answer arriving after a switch is neither announced
 * nor followed by another read.
 */
export function sameDeviceCheck(): () => boolean {
  const own = device
  return () => own === device
}

function deviceSetters(set: SetState, own: number): Setters {
  return {
    setOverview: overview => { if (own === device) set({ overview, loadFailed: false }) },
    setCatalogTool: tool => {
      if (own === device) set(state => ({ catalog: state.catalog?.map(item => (item.id === tool.id ? tool : item)) ?? state.catalog }))
    },
  }
}

export const useCliToolsStore = create<CliToolsState>(set => ({
  overview: null,
  loadFailed: false,
  load: () => {
    const own = device
    readingOverview ??= (async () => {
      try {
        const res = await api.cliToolsOverview()
        if (!res.success || !res.data) throw new Error(res.error)
        if (own === device) set({ overview: res.data, loadFailed: false })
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
  loadCatalog: () => {
    const own = device
    readingCatalog ??= (async () => {
      try {
        const res = await api.storeGetCliCatalog()
        if (own !== device) return
        if (res.success) set({ catalog: res.data?.tools ?? [], catalogError: null })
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

onServerUrlChange(() => {
  device++
  readingOverview = null
  readingCatalog = null
  useCliToolsStore.setState({ overview: null, loadFailed: false, catalog: null, catalogError: null, ...deviceSetters(useCliToolsStore.setState, device) })
})
