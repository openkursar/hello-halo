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
  load: (afterChange?: boolean, source?: 'library' | 'store') => Promise<void>
  setOverview: (overview: CliToolsOverview) => void
  catalog: CliCatalogTool[] | null
  catalogPreparation?: CliToolsPreparation
  catalogError: string | null
  loadCatalog: (includeOverview?: boolean) => Promise<void>
  setCatalogTool: (tool: CliCatalogTool) => void
}

// A change during a read invalidates its answer and queues one fresh read, regardless of how many events arrive.
function sharedRead() {
  let revision = 0
  let pending: Promise<void> | undefined
  let again = false
  let nextRead: (current: () => boolean) => Promise<void>
  return {
    get active() { return !!pending },
    invalidate() { revision++; again = true },
    supersede() { revision++; again = false },
    read(fetch: (current: () => boolean) => Promise<void>) {
      nextRead = fetch
      if (!pending) {
        const run = async () => {
          do {
            again = false
            const own = revision
            await nextRead(() => own === revision)
          } while (again)
          pending = undefined
        }
        pending = run()
      }
      return pending
    },
  }
}

// A catalog read applies access changes. Only carry across fields that actually
// changed in the library while that read was in flight, never the whole overview.
function keepInstallationChanges(tools: CliCatalogTool[], before: CliCatalogTool[] | null, catalog: CliCatalogTool[] | null): CliCatalogTool[] {
  if (!before || !catalog || before === catalog) return tools
  const changes = new Map<string, { from: CliCatalogTool['installed']; to: CliCatalogTool['installed'] }>()
  // Catalog reads serialize; the library can replace rows but cannot reorder them.
  for (const [index, item] of catalog.entries()) {
    const prior = before[index]
    if (prior?.id === item.id && prior.installed !== item.installed) {
      changes.set(item.id, { from: prior.installed, to: item.installed })
    }
  }
  return tools.map(item => {
    const change = changes.get(item.id)
    if (!change) return item
    const { from, to } = change
    const incoming = item.installed
    if (!from || !to) return incoming?.current === from?.current ? { ...item, installed: to } : item
    if (!incoming) return item
    const installed = incoming.current === from.current && to.current !== from.current ? to : incoming
    const revoked = incoming.revoked === from.revoked ? to.revoked : incoming.revoked
    return { ...item, installed: { ...installed, revoked } }
  })
}

function withInstallations(catalog: CliCatalogTool[], overview: CliToolsOverview): CliCatalogTool[] {
  if (!catalog.length || !overview.available) return catalog
  const byId = new Map(overview.tools.map(tool => [tool.id, tool]))
  let result = catalog
  for (const [index, item] of catalog.entries()) {
    const local = byId.get(item.id)
    // A partial overview cannot establish removal or restore access.
    if (!local && overview.preparation) continue
    const revoked = !!local?.revoked || (!!overview.preparation && !!item.installed?.revoked)
    if (local?.current === item.installed?.current && revoked === !!item.installed?.revoked) continue
    if (result === catalog) result = catalog.slice()
    const installed = local ? { current: local.current, revoked, versions: local.versions.map(v => v.version) } : null
    result[index] = { ...item, installed }
  }
  return result
}

function applyOverview(overview: CliToolsOverview, baseline = useCliToolsStore.getState().catalog) {
  const { catalog: previous, loadCatalog } = useCliToolsStore.getState()
  let catalog = previous
  if (baseline && previous && !(catalogReads.active && overview.preparation)) {
    if (baseline === previous) catalog = withInstallations(previous, overview)
    else if (!overview.preparation) {
      catalog = keepInstallationChanges(previous, baseline, withInstallations(baseline, overview))
    }
  }
  const sameDevice = sameDeviceCheck()
  useCliToolsStore.setState({ overview, loadFailed: false, catalog })
  // After removal on any client, the old install target may predate a platform update.
  if (previous && catalog && previous !== catalog && sameDevice() &&
      previous.some((item, index) => item.installed && !catalog[index].installed)) {
    catalogReads.invalidate()
    void loadCatalog()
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
      applyOverview(overview)
    },
    setCatalogTool: tool => {
      if (own !== device) return
      catalogReads.invalidate()
      overviewReads.invalidate()
      set(state => ({ catalog: state.catalog?.map(item => item.id === tool.id ? tool : item) ?? state.catalog }))
    },
  }
}

export const useCliToolsStore = create<CliToolsState>(set => ({
  writes: new Map(),
  overview: null,
  loadFailed: false,
  load: (afterChange = false, source = 'library') => {
    if (afterChange) overviewReads.invalidate()
    return overviewReads.read(async current => {
      const baseline = useCliToolsStore.getState().catalog
      try {
        const res = await api.cliToolsOverview()
        if (!res.success || !res.data) throw new Error(res.error)
        if (!current()) return
        // Store reads supplement the catalog with descriptions, not installation or access decisions.
        if (source === 'store') set({ overview: res.data, loadFailed: false })
        else applyOverview(res.data, baseline)
      } catch (error) {
        console.warn('[CliTools] Could not read the installed tools', error)
        if (current()) set({ loadFailed: true })
      }
    })
  },
  catalog: null,
  catalogError: null,
  loadCatalog: includeOverview => catalogReads.read(async current => {
    if (includeOverview) void useCliToolsStore.getState().load(false, 'store')
    const baseline = useCliToolsStore.getState().catalog
    try {
      const res = await api.storeGetCliCatalog()
      if (!current()) return
      if (res.success) {
        const catalog = keepInstallationChanges(res.data?.tools ?? [], baseline, useCliToolsStore.getState().catalog)
        set({ catalog, catalogPreparation: res.data?.preparation, catalogError: null })
      } else set({ catalogError: res.code ?? 'UNEXPECTED' })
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
  return Promise.all([state.load(false, 'store'), state.loadCatalog()]).then(() => {})
}

onServerUrlChange(() => {
  device++
  overviewReads.supersede()
  catalogReads.supersede()
  overviewReads = sharedRead()
  catalogReads = sharedRead()
  useCliToolsStore.setState({ writes: new Map(), overview: null, loadFailed: false, catalog: null, catalogPreparation: undefined, catalogError: null, ...deviceSetters(useCliToolsStore.setState, device) })
})
