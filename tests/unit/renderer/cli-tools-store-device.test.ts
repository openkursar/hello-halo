/**
 * A phone or remote client switching from one computer to another must not
 * keep showing, or acting on, the first computer's command-line tools: the
 * lists, the reads in flight and the tool picked in the store are dropped,
 * and whatever the first computer still answers is ignored — neither
 * announced nor followed by another read. On one computer concurrent reads
 * still share a single request and actions are answered as before.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliToolsOverview, CliToolView } from '../../../src/shared/types/cli-tools'
import type { CliCatalogTool } from '../../../src/shared/store/store-types'

const api = vi.hoisted(() => ({ cliToolsOverview: vi.fn(), storeGetCliCatalog: vi.fn(), cliToolsRemoveTool: vi.fn(), storeInstallCliTool: vi.fn() }))
const toast = vi.hoisted(() => vi.fn())
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => [initial, () => {}],
  useRef: (initial: unknown) => ({ current: initial }),
  useCallback: (fn: unknown) => fn,
}))
vi.mock('../../../src/renderer/api', () => ({ api }))
vi.mock('../../../src/renderer/i18n', () => ({ default: { on: vi.fn() }, getCurrentLanguage: () => 'en', useTranslation: () => ({ t: (s: string) => s }) }))
vi.mock('../../../src/renderer/stores/app.store', () => ({ useAppStore: { getState: () => ({ navigate: vi.fn() }) } }))
vi.mock('../../../src/renderer/stores/apps.store', () => ({ useAppsStore: { getState: () => ({}) } }))
vi.mock('../../../src/renderer/stores/notification.store', () => ({ useNotificationStore: (select: (s: { show: typeof toast }) => unknown) => select({ show: toast }) }))
vi.mock('../../../src/renderer/hooks/useConfirmDialog', () => ({ useConfirmDialog: () => ({ showConfirm: async () => true, DialogComponent: null }) }))
// The real store and device logic; only the React binding reads the current state directly.
vi.mock('../../../src/renderer/stores/cli-tools.store', async original => {
  const real = await original<typeof import('../../../src/renderer/stores/cli-tools.store')>()
  const bound = Object.assign((select: (state: unknown) => unknown) => select(real.useCliToolsStore.getState()), real.useCliToolsStore)
  return { ...real, useCliToolsStore: bound }
})

const { setActiveServerUrl } = await import('../../../src/renderer/api/transport')
const { useCliToolsStore, refreshCliToolPreparation } = await import('../../../src/renderer/stores/cli-tools.store')
const { useAppsPageStore } = await import('../../../src/renderer/stores/apps-page.store')
const { useCliToolActions } = await import('../../../src/renderer/hooks/useCliToolActions')
const { useCliToolInstall } = await import('../../../src/renderer/hooks/useCliToolInstall')

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
const overview = (id: string): CliToolsOverview => ({
  available: true, signature: 'off', deliveryFailures: [],
  tools: [{ id, name: id, current: '1.0.0', status: 'available', disabled: false, revoked: false, delisted: false, hasPreset: false, adminManaged: false, commands: [id], versions: [] }],
})
const catalogTool = (id: string, latest: string): CliCatalogTool => ({ id, displayName: id, source: 'npm', revoked: false, latest, installed: null, versions: [] })
const shownIds = () => useCliToolsStore.getState().overview?.tools.map(tool => tool.id)
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve() }

beforeEach(() => {
  vi.resetAllMocks()
  setActiveServerUrl('https://a.test')
  useCliToolsStore.setState({ overview: null, loadFailed: false, catalog: null, catalogError: null })
})

describe('command-line tools across a device switch', () => {
  it('drops the first computer\'s list and ignores its late answer', async () => {
    const fromA = deferred<unknown>()
    api.cliToolsOverview.mockReturnValueOnce(fromA.promise).mockResolvedValueOnce({ success: true, data: overview('only-on-B') })
    const readA = useCliToolsStore.getState().load()
    setActiveServerUrl('https://b.test')
    const readB = useCliToolsStore.getState().load()
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(2)
    await readB
    fromA.resolve({ success: true, data: overview('only-on-A') })
    await readA
    expect(shownIds()).toEqual(['only-on-B'])
  })

  it('shows the failure, not the first computer\'s tools, when the second cannot be read', async () => {
    api.cliToolsOverview.mockResolvedValueOnce({ success: true, data: overview('only-on-A') }).mockResolvedValueOnce({ success: false, error: 'offline' })
    await useCliToolsStore.getState().load()
    expect(shownIds()).toEqual(['only-on-A'])
    setActiveServerUrl('https://b.test')
    expect(useCliToolsStore.getState().overview).toBeNull()
    await useCliToolsStore.getState().load()
    expect(useCliToolsStore.getState().overview).toBeNull()
    expect(useCliToolsStore.getState().loadFailed).toBe(true)
  })

  it('ignores a management answer from the first computer that arrives after the switch', () => {
    const setOverviewOnA = useCliToolsStore.getState().setOverview
    const setCatalogToolOnA = useCliToolsStore.getState().setCatalogTool
    setActiveServerUrl('https://b.test')
    useCliToolsStore.getState().setOverview(overview('only-on-B'))
    useCliToolsStore.setState({ catalog: [catalogTool('shared.id', '2.0.0')] })
    setOverviewOnA(overview('only-on-A'))
    setCatalogToolOnA(catalogTool('shared.id', '1.0.0'))
    expect(shownIds()).toEqual(['only-on-B'])
    expect(useCliToolsStore.getState().catalog?.[0].latest).toBe('2.0.0')
  })

  it('drops the store catalog and ignores the first computer\'s late catalog', async () => {
    const fromA = deferred<unknown>()
    api.storeGetCliCatalog.mockReturnValueOnce(fromA.promise).mockResolvedValueOnce({ success: true, data: { tools: [catalogTool('on-B', '1.0.0')] } })
    useCliToolsStore.setState({ catalog: [catalogTool('on-A', '1.0.0')] })
    const readA = useCliToolsStore.getState().loadCatalog()
    setActiveServerUrl('https://b.test')
    expect(useCliToolsStore.getState().catalog).toBeNull()
    await useCliToolsStore.getState().loadCatalog()
    fromA.resolve({ success: true, data: { tools: [catalogTool('on-A', '1.0.0')] } })
    await readA
    expect(useCliToolsStore.getState().catalog?.map(tool => tool.id)).toEqual(['on-B'])
  })

  it('forgets the tool picked in the store on the first computer', () => {
    useAppsPageStore.setState({ storeCliOpen: true, storeCliSelectedId: 'shared.id' })
    setActiveServerUrl('https://b.test')
    expect(useAppsPageStore.getState().storeCliSelectedId).toBeNull()
    expect(useAppsPageStore.getState().storeCliOpen).toBe(true)
  })

  it('on one computer, still reads once for concurrent callers and keeps applying answers', async () => {
    const fromA = deferred<unknown>()
    api.cliToolsOverview.mockReturnValueOnce(fromA.promise)
    const first = useCliToolsStore.getState().load()
    const second = useCliToolsStore.getState().load()
    expect(second).toBe(first)
    fromA.resolve({ success: true, data: overview('only-on-A') })
    await first
    await flush()
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(1)
    expect(shownIds()).toEqual(['only-on-A'])
    useCliToolsStore.getState().setOverview(overview('changed-on-A'))
    expect(shownIds()).toEqual(['changed-on-A'])
  })
})

describe('changes during preparation', () => {
  it('drops both stale answers and coalesces a burst into one fresh read per list', async () => {
    const local = deferred<unknown>()
    const catalog = deferred<unknown>()
    api.cliToolsOverview.mockReturnValueOnce(local.promise).mockResolvedValueOnce({ success: true, data: overview('ready') })
    api.storeGetCliCatalog.mockReturnValueOnce(catalog.promise).mockResolvedValueOnce({ success: true, data: { tools: [catalogTool('ready', '2')] } })
    const seen: string[] = []
    const off = useCliToolsStore.subscribe(s => seen.push(...(s.catalog ?? []).map(t => t.id), ...(s.overview?.tools ?? []).map(t => t.id)))
    const reads = Array.from({ length: 6 }, () => refreshCliToolPreparation(true))
    local.resolve({ success: true, data: overview('stale') })
    catalog.resolve({ success: true, data: { tools: [catalogTool('stale', '1')] } })
    await Promise.all(reads)
    off()
    expect(seen).not.toContain('stale')
    expect(shownIds()).toEqual(['ready'])
    expect(useCliToolsStore.getState().catalog?.[0].id).toBe('ready')
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(2)
    expect(api.storeGetCliCatalog).toHaveBeenCalledTimes(2)
  })

  it('protects only the target tool and ignores releases from a previous computer', () => {
    const { beginWrite, endWrite, setOverview } = useCliToolsStore.getState()
    setOverview({ ...overview('ready'), preparation: { pending: { bundled: 'installing' } } })
    expect(beginWrite('bundled', 'install')).toBe(false)
    expect(beginWrite('other', 'install')).toBe(true)
    expect(beginWrite('other', 'change')).toBe(false)
    setActiveServerUrl('https://b.test')
    const onB = useCliToolsStore.getState()
    expect(onB.beginWrite('other', 'change')).toBe(true)
    endWrite('other')
    expect(onB.beginWrite('other', 'install')).toBe(false)
    onB.endWrite('other')
  })
})

describe('an action the first computer answers after the switch', () => {
  const tool = overview('only-on-A').tools[0] as CliToolView

  it('removing a tool is not announced and changes nothing shown', async () => {
    const answer = deferred<unknown>()
    api.cliToolsRemoveTool.mockReturnValueOnce(answer.promise)
    const removing = useCliToolActions(tool).removeTool()
    await flush()
    expect(api.cliToolsRemoveTool).toHaveBeenCalledWith({ id: 'only-on-A' })
    setActiveServerUrl('https://b.test')
    answer.resolve({ success: true, data: { ok: true, data: overview('left-on-A') } })
    expect(await removing).toBe(false)
    expect(toast).not.toHaveBeenCalled()
    expect(useCliToolsStore.getState().overview).toBeNull()
  })

  it('an install reports nothing and reads nothing more', async () => {
    const answer = deferred<unknown>()
    api.storeInstallCliTool.mockReturnValueOnce(answer.promise)
    const onInstalled = vi.fn()
    const installing = useCliToolInstall('shared.id', onInstalled).install({ id: 'shared.id', name: 'Shared' }, '1.0.0')
    setActiveServerUrl('https://b.test')
    answer.resolve({ success: true, data: catalogTool('shared.id', '1.0.0') })
    expect(await installing).toBe(false)
    expect(onInstalled).not.toHaveBeenCalled()
  })

  it('on one computer, the same removal and install are answered as before', async () => {
    api.cliToolsRemoveTool.mockResolvedValueOnce({ success: true, data: { ok: true, data: overview('left-on-A') } })
    expect(await useCliToolActions(tool).removeTool()).toBe(true)
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: '{{name}} removed.', variant: 'success' }))
    expect(shownIds()).toEqual(['left-on-A'])
    api.storeInstallCliTool.mockResolvedValueOnce({ success: true, data: catalogTool('shared.id', '1.0.0') })
    const onInstalled = vi.fn()
    expect(await useCliToolInstall('shared.id', onInstalled).install({ id: 'shared.id', name: 'Shared' }, '1.0.0')).toBe(true)
    expect(onInstalled).toHaveBeenCalledWith(catalogTool('shared.id', '1.0.0'))
  })
})
