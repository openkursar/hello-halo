/**
 * A phone or remote client switching from one computer to another must not
 * keep showing, or acting on, the first computer's command-line tools: the
 * lists, the reads in flight and the tool picked in the store are dropped,
 * and whatever the first computer still answers is ignored. On one computer
 * concurrent reads still share a single request.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliToolsOverview } from '../../../src/shared/types/cli-tools'
import type { CliCatalogTool } from '../../../src/shared/store/store-types'

const api = vi.hoisted(() => ({ cliToolsOverview: vi.fn(), storeGetCliCatalog: vi.fn() }))
vi.mock('../../../src/renderer/api', () => ({ api }))
vi.mock('../../../src/renderer/i18n', () => ({ default: { on: vi.fn() }, getCurrentLanguage: () => 'en', useTranslation: () => ({ t: (s: string) => s }) }))
vi.mock('../../../src/renderer/stores/app.store', () => ({ useAppStore: { getState: () => ({ navigate: vi.fn() }) } }))
vi.mock('../../../src/renderer/stores/apps.store', () => ({ useAppsStore: { getState: () => ({}) } }))

const { setActiveServerUrl } = await import('../../../src/renderer/api/transport')
const { useCliToolsStore } = await import('../../../src/renderer/stores/cli-tools.store')
const { useAppsPageStore } = await import('../../../src/renderer/stores/apps-page.store')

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
