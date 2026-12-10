/**
 * While the tools bundled with a build are set up at startup, the tool pages
 * show what is already installed at once and follow the setup: each report
 * of a change reads again what a page has read, one read at a time, and a
 * read that fails meanwhile is retried a few times. Pages no longer shown
 * stop following, and a switch to another computer drops what was followed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliToolsOverview, CliToolsPreparation } from '../../../src/shared/types/cli-tools'

const api = vi.hoisted(() => ({ cliToolsOverview: vi.fn(), storeGetCliCatalog: vi.fn(), onCliToolsChanged: vi.fn() }))
vi.mock('../../../src/renderer/api', () => ({ api }))
const reconnects = vi.hoisted(() => new Set<(isCurrent: () => boolean) => void>())
vi.mock('../../../src/renderer/api/transport', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/renderer/api/transport')>(),
  onWsAuthenticated: (callback: (isCurrent: () => boolean) => void) => { reconnects.add(callback); return () => { reconnects.delete(callback) } },
}))
vi.mock('../../../src/renderer/i18n', () => ({ default: { on: vi.fn() }, getCurrentLanguage: () => 'en' }))

const { setActiveServerUrl } = await import('../../../src/renderer/api/transport')
const { useCliToolsStore, followCliToolChanges } = await import('../../../src/renderer/stores/cli-tools.store')

const overview = (preparation?: CliToolsPreparation): CliToolsOverview => ({
  available: true, signature: 'off', deliveryFailures: [], tools: [], ...(preparation ? { preparation } : {}),
})
const settingUp: CliToolsPreparation = { pending: { 'example.tool': 'installing' } }
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

let changed: () => void = () => undefined
let unsubscribed = 0

beforeEach(() => {
  vi.resetAllMocks()
  setActiveServerUrl('https://a.test')
  useCliToolsStore.setState({ overview: null, loadFailed: false, preparing: null, unsettled: false, catalog: null, catalogError: null, catalogPreparing: null })
  unsubscribed = 0
  api.onCliToolsChanged.mockImplementation((callback: () => void) => { changed = callback; return () => { unsubscribed++ } })
})
afterEach(() => { vi.useRealTimers() })

describe('command-line tools while the bundled tools are set up', () => {
  it('holds which tools are still being set up, from the overview and the catalog alike', async () => {
    api.cliToolsOverview.mockResolvedValue({ success: true, data: overview(settingUp) })
    api.storeGetCliCatalog.mockResolvedValue({ success: true, data: { tools: [], preparation: { pending: {} } } })
    await useCliToolsStore.getState().load()
    await useCliToolsStore.getState().loadCatalog()
    expect(useCliToolsStore.getState().preparing).toEqual({ 'example.tool': 'installing' })
    // Settling with nothing to import holds no change back.
    expect(useCliToolsStore.getState().catalogPreparing).toBeNull()
    useCliToolsStore.getState().setOverview(overview())
    expect(useCliToolsStore.getState().preparing).toBeNull()
  })

  it('holds changes back while a build updates tools already installed, though none is named', async () => {
    const updating: CliToolsPreparation = { pending: {}, importing: true }
    api.cliToolsOverview.mockResolvedValue({ success: true, data: overview(updating) })
    api.storeGetCliCatalog.mockResolvedValue({ success: true, data: { tools: [], preparation: updating } })
    await useCliToolsStore.getState().load()
    await useCliToolsStore.getState().loadCatalog()
    expect(useCliToolsStore.getState().preparing).toEqual({})
    expect(useCliToolsStore.getState().catalogPreparing).toEqual({})
  })

  it('reads again once a setup that named nothing settles, if a page opened before it did', async () => {
    api.cliToolsOverview.mockResolvedValueOnce({ success: true, data: overview({ pending: {} }) }).mockResolvedValue({ success: true, data: overview() })
    await useCliToolsStore.getState().load()
    expect(useCliToolsStore.getState().preparing).toBeNull()
    const stop = followCliToolChanges()
    await flush()
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(2)
    expect(useCliToolsStore.getState().unsettled).toBe(false)
    stop()
  })

  it('reads again what was read when a change is reported, and only while a page follows', async () => {
    api.cliToolsOverview.mockResolvedValueOnce({ success: true, data: overview(settingUp) }).mockResolvedValue({ success: true, data: overview() })
    api.storeGetCliCatalog.mockResolvedValue({ success: true, data: { tools: [] } })
    await useCliToolsStore.getState().load()
    const stop = followCliToolChanges()
    changed()
    await flush()
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(2)
    expect(api.storeGetCliCatalog).not.toHaveBeenCalled()
    expect(useCliToolsStore.getState().preparing).toBeNull()
    stop()
    expect(unsubscribed).toBe(1)
  })

  it('shares one subscription among pages and keeps it until the last one leaves', () => {
    const stopWall = followCliToolChanges()
    const stopDetail = followCliToolChanges()
    expect(api.onCliToolsChanged).toHaveBeenCalledTimes(1)
    stopWall()
    stopWall()
    expect(unsubscribed).toBe(0)
    stopDetail()
    expect(unsubscribed).toBe(1)
  })

  it('answers changes reported during a read with one more read, never joining a read that predates them', async () => {
    const stop = followCliToolChanges()
    const before = deferred<unknown>()
    api.cliToolsOverview.mockReturnValueOnce(before.promise).mockResolvedValue({ success: true, data: overview() })
    void useCliToolsStore.getState().load()
    changed()
    changed()
    changed()
    await flush()
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(1)
    before.resolve({ success: true, data: overview(settingUp) })
    await flush()
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(2)
    expect(useCliToolsStore.getState().preparing).toBeNull()
    stop()
  })

  it('retries a failed read a few times while tools are being set up, keeping what is shown', async () => {
    vi.useFakeTimers()
    api.cliToolsOverview.mockResolvedValueOnce({ success: true, data: overview(settingUp) })
    await useCliToolsStore.getState().load()
    const stop = followCliToolChanges()
    api.cliToolsOverview.mockResolvedValue({ success: false, error: 'offline' })
    changed()
    await flush()
    expect(useCliToolsStore.getState().preparing).toEqual({ 'example.tool': 'installing' })
    for (const delay of [2000, 4000, 6000]) {
      const calls = api.cliToolsOverview.mock.calls.length
      await vi.advanceTimersByTimeAsync(delay)
      expect(api.cliToolsOverview.mock.calls.length).toBe(calls + 1)
    }
    const calls = api.cliToolsOverview.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.cliToolsOverview.mock.calls.length).toBe(calls)
    stop()
  })

  it('stops retrying when the page is left', async () => {
    vi.useFakeTimers()
    api.cliToolsOverview.mockResolvedValueOnce({ success: true, data: overview(settingUp) }).mockResolvedValue({ success: false, error: 'offline' })
    await useCliToolsStore.getState().load()
    const stop = followCliToolChanges()
    changed()
    await flush()
    stop()
    const calls = api.cliToolsOverview.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.cliToolsOverview.mock.calls.length).toBe(calls)
  })

  it('reads again when a page opens while a reported setup may have ended unseen', async () => {
    api.cliToolsOverview.mockResolvedValueOnce({ success: true, data: overview(settingUp) }).mockResolvedValue({ success: true, data: overview() })
    api.storeGetCliCatalog.mockResolvedValue({ success: true, data: { tools: [] } })
    await useCliToolsStore.getState().load()
    useCliToolsStore.setState({ catalog: [], catalogPreparing: { 'example.tool': 'waiting' } })
    const stop = followCliToolChanges()
    await flush()
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(2)
    expect(api.storeGetCliCatalog).toHaveBeenCalledTimes(1)
    expect(useCliToolsStore.getState().preparing).toBeNull()
    expect(useCliToolsStore.getState().catalogPreparing).toBeNull()
    stop()
  })

  it('reads nothing when a page opens with nothing being set up', async () => {
    api.cliToolsOverview.mockResolvedValue({ success: true, data: overview() })
    await useCliToolsStore.getState().load()
    const stop = followCliToolChanges()
    await flush()
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(1)
    stop()
  })

  it('reads again after a remote connection is restored during setup, until the page is left', async () => {
    api.cliToolsOverview.mockResolvedValue({ success: true, data: overview() })
    const stop = followCliToolChanges()
    expect(reconnects.size).toBe(1)
    useCliToolsStore.setState({ preparing: { 'example.tool': 'installing' }, unsettled: true })
    for (const reconnected of reconnects) reconnected(() => true)
    await flush()
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(1)
    expect(useCliToolsStore.getState().preparing).toBeNull()
    for (const reconnected of reconnects) reconnected(() => true)
    await flush()
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(1)
    stop()
    expect(reconnects.size).toBe(0)
  })

  it('clears the catalog\'s setup report once the overview reports none, even if the catalog read failed', async () => {
    useCliToolsStore.setState({ catalogError: 'UNEXPECTED', catalogPreparing: { 'example.tool': 'installing' }, unsettled: true })
    api.cliToolsOverview.mockResolvedValue({ success: true, data: overview() })
    await useCliToolsStore.getState().load()
    expect(useCliToolsStore.getState().catalogPreparing).toBeNull()
  })

  it('answers a change reported on the new computer while a round for the old one was still waiting', async () => {
    const stop = followCliToolChanges()
    const before = deferred<unknown>()
    api.cliToolsOverview.mockReturnValueOnce(before.promise).mockResolvedValue({ success: true, data: overview(settingUp) })
    void useCliToolsStore.getState().load()
    changed()
    await flush()
    setActiveServerUrl('https://b.test')
    changed()
    before.resolve({ success: true, data: overview() })
    await flush()
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(2)
    expect(useCliToolsStore.getState().preparing).toEqual({ 'example.tool': 'installing' })
    stop()
  })

  it('drops what was being set up on another computer', async () => {
    api.cliToolsOverview.mockResolvedValue({ success: true, data: overview(settingUp) })
    await useCliToolsStore.getState().load()
    setActiveServerUrl('https://b.test')
    expect(useCliToolsStore.getState().preparing).toBeNull()
    expect(useCliToolsStore.getState().catalogPreparing).toBeNull()
  })
})
