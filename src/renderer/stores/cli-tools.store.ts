/**
 * Command-line tools as Halo shows them: the tools installed on this device
 * (the management overview) and those the store offers (its catalog). Each is
 * read once and shared by the walls, the details and the list beside a
 * detail, so opening a tool reads nothing again. A management action answers
 * the new overview, and an install the tool's new catalog entry, which replace
 * what is held here.
 */

import { create } from 'zustand'
import { api } from '../api'
import type { CliCatalogTool } from '../../shared/store/store-types'
import type { CliToolsOverview } from '../../shared/types/cli-tools'

interface CliToolsState {
  overview: CliToolsOverview | null
  loadFailed: boolean
  /** Read the overview; concurrent callers share one read. */
  load: () => Promise<void>
  setOverview: (overview: CliToolsOverview) => void

  catalog: CliCatalogTool[] | null
  /** Why the last catalog read failed, as the store's code; null when it did not. */
  catalogError: string | null
  /** Read the store's catalog; concurrent callers share one read and a failure keeps the last list. */
  loadCatalog: () => Promise<void>
  setCatalogTool: (tool: CliCatalogTool) => void
}

let readingOverview: Promise<void> | null = null
let readingCatalog: Promise<void> | null = null

export const useCliToolsStore = create<CliToolsState>(set => ({
  overview: null,
  loadFailed: false,
  load: () => {
    readingOverview ??= (async () => {
      try {
        const res = await api.cliToolsOverview()
        if (!res.success || !res.data) throw new Error(res.error)
        set({ overview: res.data, loadFailed: false })
      } catch (error) {
        console.warn('[CliTools] Could not read the installed tools', error)
        set({ loadFailed: true })
      } finally {
        readingOverview = null
      }
    })()
    return readingOverview
  },
  setOverview: overview => set({ overview, loadFailed: false }),

  catalog: null,
  catalogError: null,
  loadCatalog: () => {
    readingCatalog ??= (async () => {
      try {
        const res = await api.storeGetCliCatalog()
        if (res.success) set({ catalog: res.data?.tools ?? [], catalogError: null })
        else set({ catalogError: res.code ?? 'UNEXPECTED' })
      } catch (error) {
        console.warn('[CliTools] Could not read the store\'s command-line tools', error)
        set({ catalogError: 'UNEXPECTED' })
      } finally {
        readingCatalog = null
      }
    })()
    return readingCatalog
  },
  setCatalogTool: tool => set(state => ({ catalog: state.catalog?.map(item => (item.id === tool.id ? tool : item)) ?? state.catalog })),
}))
