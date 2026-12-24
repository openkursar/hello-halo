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

  it.each([false, true])('keeps the store usable through removal (catalog finishes late: %s)', async late => {
    const old = deferred<unknown>()
    const available = catalogTool('shared.id', '1.0.0')
    const installed = { ...available, installed: { current: '1.0.0', versions: ['1.0.0'], revoked: false } }
    const removal = deferred<unknown>()
    useCliToolsStore.setState({ catalog: [installed], overview: overview('shared.id') })
    api.cliToolsRemoveTool.mockReturnValueOnce(removal.promise)
    const removing = useCliToolActions(overview('shared.id').tools[0]).removeTool()
    await flush()
    const refreshed = deferred<unknown>()
    api.storeGetCliCatalog.mockReturnValueOnce(old.promise).mockReturnValueOnce(refreshed.promise)
    const pending = useCliToolsStore.getState().loadCatalog()
    const answer = { success: true, data: { tools: [installed] } }
    if (!late) { old.resolve(answer); await pending }
    removal.resolve({ success: true, data: { ok: true, data: overview('remaining') } })
    expect(await removing).toBe(true)
    const afterRemoval = useCliToolsStore.getState().catalog
    if (late) { old.resolve(answer); await flush() }
    const beforeRefresh = useCliToolsStore.getState().catalog
    const target = catalogTool('shared.id', '2.0.0')
    refreshed.resolve({ success: true, data: { tools: [target] } })
    await pending
    await flush()
    expect(afterRemoval).toEqual([available])
    expect(beforeRefresh).toEqual([available])
    expect(useCliToolsStore.getState().catalog).toEqual([target])
    expect(api.storeGetCliCatalog).toHaveBeenCalledTimes(2)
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

describe('the store detail after a library refresh', () => {
  const id = 'shared.id'
  const installed = (current: string) => ({ ...catalogTool(id, current), installed: { current, versions: [current], revoked: false } })
  const local = (current: string) => {
    const result = overview(id)
    result.tools[0].current = current
    return { success: true, data: result }
  }

  it.each([
    { revoked: true, cached: true, libraryFirst: true },
    { revoked: false, cached: true, libraryFirst: true },
    { revoked: true, cached: false, libraryFirst: true },
    { revoked: false, cached: false, libraryFirst: true },
    { revoked: true, cached: true, libraryFirst: false },
    { revoked: false, cached: true, libraryFirst: false },
  ])('keeps catalog revocation $revoked when switching to the library (cached: $cached, library first: $libraryFirst)', async ({ revoked, cached, libraryFirst }) => {
    const entry = (revoked: boolean) => ({ ...installed('1.0.0'), revoked, installed: { ...installed('1.0.0').installed, revoked } })
    const original = local('1.0.0')
    original.data.tools[0].revoked = !revoked
    useCliToolsStore.setState({ catalog: cached ? [entry(!revoked)] : null })
    const directory = deferred<unknown>()
    const library = deferred<unknown>()
    api.storeGetCliCatalog.mockReturnValueOnce(directory.promise)
    api.cliToolsOverview.mockResolvedValueOnce(original).mockReturnValueOnce(library.promise)
    const { loadCatalog, load } = useCliToolsStore.getState()
    const pending = loadCatalog(true)
    await flush()
    const reading = load()
    if (libraryFirst) { library.resolve(original); await reading }
    directory.resolve({ success: true, data: { tools: [entry(revoked)] } })
    await pending
    if (!libraryFirst) { library.resolve(original); await reading }
    expect(useCliToolsStore.getState().catalog?.[0].installed?.revoked).toBe(revoked)
    expect(api.storeGetCliCatalog).toHaveBeenCalledTimes(1)
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])('does not transfer a version change to another tool or to an unchanged access flag (preparing: %s)', async preparing => {
    const first = installed('1.0.0')
    const second = { ...installed('1.0.0'), id: 'other.id' }
    useCliToolsStore.setState({ catalog: [first, second] })
    const directory = deferred<unknown>()
    api.storeGetCliCatalog.mockReturnValueOnce(directory.promise)
    const pending = useCliToolsStore.getState().loadCatalog()
    const snapshot = local('2.0.0')
    snapshot.data.tools.push(overview(second.id).tools[0])
    if (preparing) snapshot.data.preparation = { pending: {} }
    api.cliToolsOverview.mockResolvedValueOnce(snapshot)
    await useCliToolsStore.getState().load()
    const revoked = [first, second].map(item => ({ ...item, revoked: true, installed: { ...item.installed, revoked: true } }))
    directory.resolve({ success: true, data: { tools: revoked.reverse() } })
    await pending
    const catalog = useCliToolsStore.getState().catalog!
    expect(catalog.map(item => item.installed?.revoked)).toEqual([true, true])
    if (!preparing) expect(catalog.find(item => item.id === id)?.installed?.current).toBe('2.0.0')
    expect(api.storeGetCliCatalog).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('keeps a version change without undoing a catalog revocation that arrived during its read (sync: %s)', async afterChange => {
    const entry = installed('1.0.0')
    useCliToolsStore.setState({ catalog: [entry] })
    const afterSync = deferred<unknown>()
    api.cliToolsOverview.mockReturnValueOnce(afterSync.promise)
    const { load, loadCatalog } = useCliToolsStore.getState()
    const reading = load(afterChange)
    const revoked = { ...entry, revoked: true, installed: { ...entry.installed, revoked: true } }
    api.storeGetCliCatalog.mockResolvedValueOnce({ success: true, data: { tools: [revoked] } })
    await loadCatalog()
    afterSync.resolve(local('2.0.0'))
    await reading
    expect(useCliToolsStore.getState().catalog?.[0].installed).toMatchObject({ current: '2.0.0', revoked: true })
    expect(api.storeGetCliCatalog).toHaveBeenCalledTimes(1)
  })

  it.each([['1.0.0', '2.0.0'], ['2.0.0', '1.0.0']])('keeps the observed change from %s to %s even after a late catalog response', async (from, to) => {
    const old = deferred<unknown>()
    useCliToolsStore.setState({ catalog: [installed(from)] })
    api.storeGetCliCatalog.mockReturnValueOnce(old.promise)
    const pending = useCliToolsStore.getState().loadCatalog()
    api.cliToolsOverview.mockResolvedValueOnce(local(to))
    await useCliToolsStore.getState().load()
    const afterRefresh = useCliToolsStore.getState().catalog
    old.resolve({ success: true, data: { tools: [installed(from), catalogTool('other', '1.0.0')] } })
    await pending
    expect(afterRefresh?.[0].installed?.current).toBe(to)
    const catalog = useCliToolsStore.getState().catalog
    expect(catalog?.[0].installed?.current).toBe(to)
    expect(catalog?.[1].id).toBe('other')
    expect(api.storeGetCliCatalog).toHaveBeenCalledTimes(1)
  })

  it('does not restore a revoked installation from an incomplete preparation snapshot', async () => {
    const entry = installed('1.0.0')
    entry.installed.revoked = true
    useCliToolsStore.setState({ catalog: [entry] })
    const snapshot = overview(id)
    api.cliToolsOverview.mockResolvedValueOnce({ success: true, data: { ...snapshot, preparation: { pending: {} } } })
    await useCliToolsStore.getState().load()
    expect(useCliToolsStore.getState().catalog?.[0].installed?.revoked).toBe(true)
    api.cliToolsOverview.mockResolvedValueOnce({ success: true, data: snapshot })
    await useCliToolsStore.getState().load()
    expect(useCliToolsStore.getState().catalog?.[0].installed?.revoked).toBe(false)
    expect(api.storeGetCliCatalog).not.toHaveBeenCalled()
  })

  it('keeps a confirmed first install while the library still has an incomplete overview', async () => {
    useCliToolsStore.setState({ catalog: [catalogTool(id, '1.0.0')] })
    useCliToolsStore.getState().setCatalogTool(installed('1.0.0'))
    api.cliToolsOverview.mockResolvedValueOnce({ success: true, data: { ...overview('other'), preparation: { pending: {} } } })
    await useCliToolsStore.getState().load()
    expect(useCliToolsStore.getState().catalog?.[0].installed?.current).toBe('1.0.0')
    expect(api.storeGetCliCatalog).not.toHaveBeenCalled()
  })

  it.each([true, false])('recognizes removal on another client only from a complete overview (catalog first: %s)', async catalogFirst => {
    const entry = installed('1.0.0')
    const before = deferred<unknown>()
    const removed = deferred<unknown>()
    const refreshed = deferred<unknown>()
    const state = useCliToolsStore.getState()
    useCliToolsStore.setState({ catalog: [entry] })
    const target = catalogTool(id, '2.0.0')
    api.storeGetCliCatalog.mockReturnValueOnce(before.promise).mockReturnValueOnce(refreshed.promise)
    const pending = state.loadCatalog()
    api.cliToolsOverview
      .mockResolvedValueOnce({ success: true, data: { ...overview('other'), available: false } })
      .mockResolvedValueOnce({ success: true, data: { ...overview('other'), preparation: { pending: {} } } })
      .mockReturnValueOnce(removed.promise)
    await state.load()
    const unavailable = useCliToolsStore.getState().catalog
    await state.load()
    const preparing = useCliToolsStore.getState().catalog
    const reading = state.load()
    const original = { success: true, data: { tools: [installed('1.0.0')] } }
    if (catalogFirst) { before.resolve(original); await pending }
    removed.resolve({ success: true, data: overview('other') })
    await reading
    const complete = useCliToolsStore.getState().catalog
    if (!catalogFirst) before.resolve(original)
    refreshed.resolve({ success: true, data: { tools: [target] } })
    await pending
    await flush()
    expect(unavailable).toEqual([entry])
    expect(preparing).toEqual([entry])
    expect(complete?.[0].installed).toBeNull()
    expect(useCliToolsStore.getState().catalog).toEqual([target])
    expect(api.storeGetCliCatalog).toHaveBeenCalledTimes(2)
  })

  it('refreshes one stale target after an upgrade and removal on another client, not on every read', async () => {
    const cached = installed('1.0.0')
    const second = { ...installed('1.0.0'), id: 'other.id' }
    useCliToolsStore.setState({ catalog: [cached, second] })
    const upgraded = local('2.0.0')
    upgraded.data.tools.push(overview('other.id').tools[0])
    const removed = { success: true, data: overview('remaining') }
    api.cliToolsOverview.mockResolvedValueOnce(upgraded).mockResolvedValue(removed)
    const target = catalogTool(id, '2.0.0')
    api.storeGetCliCatalog.mockResolvedValue({ success: true, data: { tools: [target] } })
    const { load } = useCliToolsStore.getState()
    await load()
    expect(useCliToolsStore.getState().catalog?.[0].installed?.current).toBe('2.0.0')
    expect(api.storeGetCliCatalog).not.toHaveBeenCalled()
    await load()
    await flush()
    await load()
    expect(useCliToolsStore.getState().catalog).toEqual([target])
    expect(api.storeGetCliCatalog).toHaveBeenCalledTimes(1)
  })

  it('retains a loaded list after a toggle and does not refresh it for an unrelated removal', async () => {
    const catalog = [installed('1.0.0')]
    useCliToolsStore.setState({ catalog })
    const toggled = overview(id)
    toggled.tools[0].disabled = true
    useCliToolsStore.getState().setOverview(toggled)
    expect(useCliToolsStore.getState().catalog).toBe(catalog)
    api.cliToolsRemoveTool.mockResolvedValueOnce({ success: true, data: { ok: true, data: toggled } })
    expect(await useCliToolActions(overview('external.other').tools[0]).removeTool()).toBe(true)
    expect(useCliToolsStore.getState().catalog).toBe(catalog)
    expect(api.storeGetCliCatalog).not.toHaveBeenCalled()
  })

  it('does not let a late overview reverse a newer catalog installation', async () => {
    const old = deferred<unknown>()
    api.cliToolsOverview.mockReturnValueOnce(old.promise)
    const pending = useCliToolsStore.getState().load()
    api.storeGetCliCatalog.mockResolvedValueOnce({ success: true, data: { tools: [installed('2.0.0')] } })
    await useCliToolsStore.getState().loadCatalog()
    old.resolve(local('1.0.0'))
    await pending
    expect(useCliToolsStore.getState().catalog?.[0].installed?.current).toBe('2.0.0')
  })

  it('uses store overview reads only for local details, then accepts an independent library update', async () => {
    const current = installed('2.0.0')
    current.installed.revoked = true
    useCliToolsStore.setState({ catalog: [current] })
    const { load } = useCliToolsStore.getState()
    api.cliToolsOverview.mockResolvedValueOnce(local('1.0.0')).mockResolvedValueOnce(local('3.0.0'))
    await load(false, 'store')
    expect(useCliToolsStore.getState().overview?.tools[0].current).toBe('1.0.0')
    expect(useCliToolsStore.getState().catalog?.[0].installed).toEqual(current.installed)
    await load()
    expect(useCliToolsStore.getState().catalog?.[0].installed).toMatchObject({ current: '3.0.0', revoked: false })
    expect(api.storeGetCliCatalog).not.toHaveBeenCalled()
  })

  it('uses the library result for a changed sync that invalidates a pending store overview', async () => {
    const old = deferred<unknown>()
    useCliToolsStore.setState({ catalog: [installed('1.0.0')] })
    api.cliToolsOverview.mockReturnValueOnce(old.promise).mockResolvedValueOnce(local('2.0.0'))
    const { load } = useCliToolsStore.getState()
    const pending = load(false, 'store')
    const synced = load(true)
    old.resolve(local('1.0.0'))
    await Promise.all([pending, synced])
    expect(useCliToolsStore.getState().catalog?.[0].installed?.current).toBe('2.0.0')
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])('shares the pending overview unless sync changed tools (changed: %s)', async changed => {
    const old = deferred<unknown>()
    const catalog = [installed('1.0.0')]
    useCliToolsStore.setState({ catalog })
    api.cliToolsOverview.mockReturnValueOnce(old.promise).mockResolvedValueOnce(local('2.0.0'))
    const { load } = useCliToolsStore.getState()
    const pending = load()
    const synced = load(changed)
    old.resolve(local('1.0.0'))
    await Promise.all([pending, synced])
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(changed ? 2 : 1)
    expect(api.storeGetCliCatalog).not.toHaveBeenCalled()
    expect(useCliToolsStore.getState().catalog?.[0].installed?.current).toBe(changed ? '2.0.0' : '1.0.0')
    if (!changed) expect(useCliToolsStore.getState().catalog).toBe(catalog)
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
