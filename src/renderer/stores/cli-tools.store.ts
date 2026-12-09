import { create } from 'zustand'
import { api } from '../api'
import { onServerUrlChange } from '../api/transport'
import type { CliCatalogTool } from '../../shared/store/store-types'
import type { CliToolsOverview, CliToolsPreparation } from '../../shared/types/cli-tools'

type ToolWrite = 'install' | 'change'

interface CliToolsState {
  writes: ReadonlyMap<string, ToolWrite>
  beginWrite: (id: string, kind: ToolWrite) => boolean
  endWrite: (id: string) => void
  overview: CliToolsOverview | null
  loadFailed: boolean
  load: () => Promise<void>
  setOverview: (overview: CliToolsOverview) => void
  catalog: CliCatalogTool[] | null
  catalogPreparation?: CliToolsPreparation
  catalogError: string | null
  loadCatalog: () => Promise<void>
  setCatalogTool: (tool: CliCatalogTool) => void
}

// A change during a read invalidates its answer and queues one fresh read, regardless of how many events arrive.
function sharedRead() {
  let revision = 0
  let pending: Promise<void> | undefined
  let again = false
  return {
    get active() { return !!pending },
    invalidate() { revision++; again = true },
    supersede() { revision++; again = false },
    read(fetch: (current: () => boolean) => Promise<void>) {
      if (!pending) {
        const run = async () => {
          do {
            again = false
            const own = revision
            await fetch(() => own === revision)
          } while (again)
          pending = undefined
        }
        pending = run()
      }
      return pending
    },
  }
}

let device = 0
let overviewReads = sharedRead()
let catalogReads = sharedRead()

export function sameDeviceCheck(): () => boolean {
  const own = device
  return () => own === device
}

type Setters = Pick<CliToolsState, 'setOverview' | 'setCatalogTool' | 'beginWrite' | 'endWrite'>
type SetState = (update: Partial<CliToolsState> | ((state: CliToolsState) => Partial<CliToolsState>)) => void

function deviceSetters(set: SetState, own: number): Setters {
  return {
    beginWrite: (id, kind) => {
      if (own !== device) return false
      const { writes, overview, catalogPreparation } = useCliToolsStore.getState()
      if (writes.has(id) || overview?.preparation?.pending[id] || catalogPreparation?.pending[id]) return false
      set({ writes: new Map(writes).set(id, kind) })
      return true
    },
    endWrite: id => {
      if (own !== device) return
      const writes = new Map(useCliToolsStore.getState().writes)
      writes.delete(id)
      set({ writes })
    },
    setOverview: overview => {
      if (own !== device) return
      overviewReads.supersede()
      set({ overview, loadFailed: false })
    },
    setCatalogTool: tool => {
      if (own !== device) return
      catalogReads.invalidate()
      set(state => ({ catalog: state.catalog?.map(item => item.id === tool.id ? tool : item) ?? state.catalog }))
    },
  }
}

export const useCliToolsStore = create<CliToolsState>(set => ({
  writes: new Map(),
  overview: null,
  loadFailed: false,
  load: () => overviewReads.read(async current => {
    try {
      const res = await api.cliToolsOverview()
      if (!res.success || !res.data) throw new Error(res.error)
      if (current()) set({ overview: res.data, loadFailed: false })
    } catch (error) {
      console.warn('[CliTools] Could not read the installed tools', error)
      if (current()) set({ loadFailed: true })
    }
  }),
  catalog: null,
  catalogError: null,
  loadCatalog: () => catalogReads.read(async current => {
    try {
      const res = await api.storeGetCliCatalog()
      if (!current()) return
      if (res.success) set({ catalog: res.data?.tools ?? [], catalogPreparation: res.data?.preparation, catalogError: null })
      else set({ catalogError: res.code ?? 'UNEXPECTED' })
    } catch (error) {
      console.warn('[CliTools] Could not read the store\'s command-line tools', error)
      if (current()) set({ catalogError: 'UNEXPECTED' })
    }
  }),
  ...deviceSetters(set, device),
}))

export function refreshCliToolPreparation(catalog: boolean): Promise<void> {
  const state = useCliToolsStore.getState()
  overviewReads.invalidate()
  if (!catalog && !catalogReads.active) return state.load()
  catalogReads.invalidate()
  return Promise.all([state.load(), state.loadCatalog()]).then(() => {})
}

onServerUrlChange(() => {
  device++
  overviewReads.supersede()
  catalogReads.supersede()
  overviewReads = sharedRead()
  catalogReads = sharedRead()
  useCliToolsStore.setState({ writes: new Map(), overview: null, loadFailed: false, catalog: null, catalogPreparation: undefined, catalogError: null, ...deviceSetters(useCliToolsStore.setState, device) })
})
