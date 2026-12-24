/**
 * Command-line tools on screen, drawn like skills and MCP servers: a card says
 * what a tool is and whether it runs, with no status or delivery pills; the
 * detail holds the commands and the guide. The store tab installs from a
 * detail. Failures are said in the person's language where they happened.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CliToolsOverview, CliToolView, CliToolVersionView } from '../../../src/shared/types/cli-tools'
import type { CliCatalogTool } from '../../../src/shared/store/store-types'

const env = vi.hoisted(() => ({
  runner: null as any,
  capabilities: { cliTools: false } as any,
  electron: true,
  page: { storeSearchQuery: '', setStoreCliSelectedId: (() => {}) as (id: string | null) => void },
  cli: {} as any,
  /** Which computer the client shows; bumped to stand for a switch. */
  device: 0,
}))
const api = vi.hoisted(() => ({
  storeGetCliCatalog: vi.fn(),
  storeInstallCliTool: vi.fn(),
  storeSyncCliCatalog: vi.fn(),
  storeGetSignInStatus: vi.fn(),
  storeEnsureSignedIn: vi.fn(),
  cliToolsOverview: vi.fn(),
  cliToolsGuide: vi.fn(),
  cliToolsSetDisabled: vi.fn(),
  cliToolsReconfirmExternal: vi.fn(),
}))
const toast = vi.hoisted(() => vi.fn())

vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return {
    ...react,
    useState: (initial: any) => env.runner ? env.runner.state(initial) : react.useState(initial),
    useEffect: (effect: () => void, deps: unknown[]) => env.runner ? env.runner.effect(effect, deps) : react.useEffect(effect, deps),
    useCallback: (fn: unknown, deps: unknown[]) => env.runner ? fn : react.useCallback(fn as never, deps),
    useRef: (initial: unknown) => env.runner ? { current: initial } : react.useRef(initial),
  }
})
vi.mock('../../../src/renderer/api', () => ({ api }))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => env.electron, onServerUrlChange: vi.fn() }))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
  getCurrentLanguage: () => 'en',
}))
vi.mock('../../../src/renderer/hooks/useCliToolPreparationUpdates', () => ({ useCliToolPreparationUpdates: vi.fn() }))
vi.mock('../../../src/renderer/hooks/useStoreCapabilities', () => ({ useStoreCapabilities: () => env.capabilities }))
vi.mock('../../../src/renderer/stores/notification.store', () => ({ useNotificationStore: (select: (s: { show: typeof toast }) => unknown) => select({ show: toast }) }))
vi.mock('../../../src/renderer/stores/apps-page.store', () => ({ useAppsPageStore: (select: (s: typeof env.page) => unknown) => select(env.page) }))
vi.mock('../../../src/renderer/stores/cli-tools.store', () => ({
  useCliToolsStore: (select: (s: any) => unknown) => select(env.cli),
  sameDeviceCheck: () => { const own = env.device; return () => own === env.device },
}))
vi.mock('../../../src/renderer/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: function MarkdownRenderer() { return null } }))

const labels = await import('../../../src/renderer/services/cli-tools-labels')
const { CliToolsWall } = await import('../../../src/renderer/components/apps/CliToolsWall')
const { CliToolDetail } = await import('../../../src/renderer/components/apps/CliToolDetail')
const { StoreCliTools } = await import('../../../src/renderer/components/store/StoreCliTools')
const { StoreCliToolDetail } = await import('../../../src/renderer/components/store/StoreCliToolDetail')
const { CliImportDialog, CliExternalDialog } = await import('../../../src/renderer/components/apps/CliToolDialogs')
const { ConfirmDialog } = await import('../../../src/renderer/components/ui/ConfirmDialog')
const { Disclosure } = await import('../../../src/renderer/components/ui/Disclosure')
const { MarkdownRenderer } = await import('../../../src/renderer/components/chat/MarkdownRenderer')

class Runner {
  values: any[] = []
  effects = new Map<number, unknown[]>()
  index = 0
  state(initial: any) {
    const index = this.index++
    if (!(index in this.values)) this.values[index] = typeof initial === 'function' ? initial() : initial
    return [this.values[index], (update: any) => { this.values[index] = typeof update === 'function' ? update(this.values[index]) : update }]
  }
  effect(callback: () => void, deps: unknown[]) {
    const index = this.index++
    const previous = this.effects.get(index)
    if (previous && deps.every((dep, i) => dep === previous[i])) return
    this.effects.set(index, deps)
    callback()
  }
  render(component: () => unknown) {
    this.index = 0
    env.runner = this
    return component()
  }
}

const EXPANDED = new Set(['CliToolCard', 'ToolDetail', 'PreparationBadge', 'PreparationNotice', 'ToolReadRetry'])
/** Expands the function components under test so their markup is part of the tree. */
function nodes(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  if (typeof tree.type === 'function' && EXPANDED.has(tree.type.name)) {
    const saved = env.runner.index
    const out = [tree, ...nodes(tree.type(tree.props))]
    env.runner.index = saved
    return out
  }
  return [tree, ...nodes(tree.props?.children)]
}
function text(node: any): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  return node && typeof node === 'object' ? text(node.props?.children) : ''
}
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const t = (value: string, values?: Record<string, unknown>) => value.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? ''))

function version(patch: Partial<CliToolVersionView>): CliToolVersionView {
  return { version: '1.0.0', source: 'catalog', current: true, commands: ['example'], importedAt: '', inUse: false, ...patch }
}
function tool(patch: Partial<CliToolView> = {}): CliToolView {
  return {
    id: 'example.tool', name: 'Example Tool', current: '1.0.0', status: 'available', disabled: false, revoked: false, delisted: false,
    hasPreset: false, adminManaged: true, commands: ['example'], versions: [version({})],
    skill: { name: 'halo-example-example-tool', description: 'Handles example tickets', source: 'admin' }, ...patch,
  }
}
const overview = (patch: Partial<CliToolsOverview> = {}): CliToolsOverview => ({
  available: true, tools: [tool()], signature: 'off', deliveryFailures: [], ...patch,
})
const catalogTool = (patch: Partial<CliCatalogTool> = {}): CliCatalogTool => ({
  id: 'example.tool', displayName: 'Example Tool', source: 'npm', revoked: false, latest: '1.1.0', installed: null,
  versions: [{ version: '1.1.0', size: 6_000_000, platforms: ['any'], supported: true, commands: ['example'], sideEffects: 'read-only' }], ...patch,
})

beforeEach(() => {
  vi.clearAllMocks()
  env.capabilities = { cliTools: false }
  env.electron = true
  env.device = 0
  env.page = { storeSearchQuery: '', setStoreCliSelectedId: vi.fn() }
  env.cli = {
    writes: new Map<string, string>(),
    beginWrite(id: string, kind: string) {
      if (env.cli.writes.has(id) || env.cli.overview?.preparation?.pending[id] || env.cli.catalogPreparation?.pending[id]) return false
      env.cli.writes.set(id, kind)
      return true
    },
    endWrite(id: string) { env.cli.writes.delete(id) },
    overview: overview(), loadFailed: false, load: vi.fn(async () => {}), setOverview: vi.fn((next: CliToolsOverview) => { env.cli.overview = next }),
    catalog: null, catalogError: null, loadCatalog: vi.fn(async () => {}), setCatalogTool: vi.fn(),
  }
  api.storeSyncCliCatalog.mockResolvedValue({ success: true, data: null })
  api.cliToolsGuide.mockResolvedValue({ success: true, data: { ok: true, data: { guide: '# Example\nRun it.', truncated: false } } })
})
afterEach(() => { env.runner = null; vi.unstubAllGlobals() })

describe('display rules', () => {
  it('call every tool that came with Halo built in, and others by where they came from', () => {
    expect(labels.toolSourceLabel(t, tool())).toBe('Built-in')
    expect(labels.toolSourceLabel(t, tool({ adminManaged: false, hasPreset: true, versions: [version({ source: 'preset' })] }))).toBe('Built-in')
    expect(labels.toolSourceLabel(t, tool({ adminManaged: false }))).toBe('Store')
    expect(labels.toolSourceLabel(t, tool({ adminManaged: false, versions: [version({ source: 'user-import' })] }))).toBe('Imported by you')
    expect(labels.toolSourceLabel(t, tool({ adminManaged: false, versions: [version({ source: 'external', version: 'external' })] }))).toBe('Program on this computer')
  })

  it('does not guess a target from history when the catalog has no usable target', () => {
    const entry = catalogTool()
    for (const latest of ['', '1.2.0']) {
      expect(labels.catalogToolPresentation({ ...entry, latest }).target).toBeUndefined()
    }
    const old = { ...entry.versions[0], version: '1.0.0' }
    expect(labels.catalogToolPresentation({ ...entry, versions: [{ ...entry.versions[0], supported: false }, old] }).target).toBeUndefined()
    expect(labels.catalogToolPresentation({ ...entry, versions: [old, ...entry.versions] }).target?.version).toBe(entry.latest)
  })

  it('name only a problem the user may act on, never the normal state', () => {
    expect(labels.toolProblem(t, tool())).toBeNull()
    expect(labels.toolProblem(t, tool({ status: 'disabled', disabled: true }))).toBeNull()
    expect(labels.toolProblem(t, tool({ status: 'revoked' }))?.text).toBe('Revoked')
    expect(labels.toolProblem(t, tool({ status: 'external-changed' }))?.tone).toBe('warning')
  })

  it('say a store failure in the person\'s language, never with the server\'s text', () => {
    expect(labels.cliCatalogErrorText(t, 'CLI_VERSION_UNSUPPORTED')).toBe('This version does not run on this computer.')
    expect(labels.cliCatalogErrorText(t, 'CLI_REVOKED')).toBe('Your administrator revoked this tool.')
    expect(labels.cliCatalogErrorText(t, 'DIGEST_MISMATCH')).toBe('The package was changed after it was published.')
    expect(labels.cliCatalogErrorText(t, 'UNEXPECTED')).toBe('Couldn\'t reach the store. Try again.')
    expect(labels.cliCatalogErrorText(t, undefined)).toBe('Couldn\'t reach the store. Try again.')
  })
})

describe('the capability library wall', () => {
  const onOpen = vi.fn()
  const onBrowseStore = vi.fn()
  async function wall() {
    const runner = new Runner()
    runner.render(() => CliToolsWall({ onOpen, onBrowseStore }))
    await flush()
    return () => nodes(runner.render(() => CliToolsWall({ onOpen, onBrowseStore })))
  }
  const card = (tree: any[]) => tree.find(node => node.props?.['data-testid'] === 'cli-tool-example.tool')

  it('draws a card like a skill\'s: name with its ID on hover, commands, what it is for, source and version, no status pills', async () => {
    const tree = (await wall())()
    expect(tree.some(node => node.type === 'h3' && node.props.title === 'example.tool' && text(node) === 'Example Tool')).toBe(true)
    const shown = text(card(tree))
    expect(shown).toContain('example')
    expect(shown).toContain('Handles example tickets')
    expect(shown).toContain('Built-in')
    expect(shown).toContain('v1.0.0')
    for (const noise of ['Available', 'Delivered by your administrator', 'Can be disabled, not removed.', 'Details', 'Installed versions', 'Set as current']) {
      expect(shown).not.toContain(noise)
    }
    expect(tree.some(node => node.type === Disclosure)).toBe(false)
    expect(text(tree[0])).not.toContain('A change applies to the next command')
    expect(text(tree[0])).not.toContain('Command-line tools on this computer')
  })

  it('opens the detail from the card and turns the tool off from its quick switch', async () => {
    api.cliToolsSetDisabled.mockResolvedValue({ success: true, data: { ok: true, data: overview({ tools: [tool({ disabled: true, status: 'disabled' })] }) } })
    const render = await wall()
    card(render()).props.onClick()
    expect(onOpen).toHaveBeenCalledWith('example.tool')
    render().find(node => node.type === 'button' && node.props['aria-label'] === 'Disable').props.onClick()
    await flush()
    expect(api.cliToolsSetDisabled).toHaveBeenCalledWith({ id: 'example.tool', disabled: true })
    expect(text(card(render()))).toContain('Disabled')
  })

  it('offers delete only for a tool the user brought', async () => {
    let tree = (await wall())()
    expect(tree.some(node => node.type === 'button' && node.props['aria-label'] === 'More')).toBe(false)
    env.cli.overview = overview({ tools: [tool({ adminManaged: false, versions: [version({ source: 'user-import' })] })] })
    tree = (await wall())()
    expect(tree.some(node => node.type === 'button' && node.props['aria-label'] === 'More')).toBe(true)
  })

  it('closes the More menu with Esc and puts focus back on its button; Enter and Space on the card still open it', async () => {
    const listeners: Record<string, (event: unknown) => void> = {}
    vi.stubGlobal('document', { addEventListener: (type: string, listener: (event: unknown) => void) => { listeners[type] = listener }, removeEventListener: vi.fn() })
    env.cli.overview = overview({ tools: [tool({ adminManaged: false, versions: [version({ source: 'user-import' })] })] })
    const render = await wall()
    const more = (tree: any[]) => tree.find(node => node.type === 'button' && node.props['aria-label'] === 'More')
    const toolbar = render().find(node => node.type === 'div' && /group-focus-within/.test(node.props.className ?? ''))
    // Keys typed on the toolbar must reach the document, where the open menu listens for Esc.
    expect(toolbar.props.onKeyDown).toBeUndefined()
    more(render()).props.onClick()
    const open = render()
    expect(more(open).props['aria-expanded']).toBe(true)
    const focus = vi.fn()
    more(open).ref.current = { focus }
    listeners.keydown({ key: 'Escape', stopPropagation: vi.fn() })
    expect(more(render()).props['aria-expanded']).toBe(false)
    expect(focus).toHaveBeenCalled()

    const cardNode = card(render())
    const pressed = (key: string, target: unknown) => cardNode.props.onKeyDown({ key, target, currentTarget: cardNode, preventDefault: vi.fn() })
    pressed('Enter', more(render()))
    pressed(' ', more(render()))
    expect(onOpen).not.toHaveBeenCalled()
    pressed('Enter', cardNode)
    pressed(' ', cardNode)
    expect(onOpen).toHaveBeenCalledTimes(2)
  })

  it('asks before deleting a tool, saying what will be removed', async () => {
    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    env.cli.overview = overview({ tools: [tool({ adminManaged: false, versions: [version({ source: 'user-import' })] })] })
    const render = await wall()
    render().find(node => node.type === 'button' && node.props['aria-label'] === 'More').props.onClick()
    render().find(node => node.type === 'button' && text(node) === 'Delete').props.onClick()
    expect(render().find(node => node.type === ConfirmDialog)?.props.message).toBe('This removes the tool and its skill from Halo. Files you added from your computer are not deleted.')
    env.cli.overview = overview({ tools: [tool({ adminManaged: false, versions: [version({ source: 'external', version: 'external' })] })] })
    const external = await wall()
    external().find(node => node.type === 'button' && node.props['aria-label'] === 'More').props.onClick()
    external().find(node => node.type === 'button' && text(node) === 'Delete').props.onClick()
    expect(external().find(node => node.type === ConfirmDialog)?.props.message)
      .toBe('Only the registration is removed. The program file on your computer is not deleted.')
  })

  it('offers no manual update even when an older server still advertises one', async () => {
    env.cli.overview = overview({ tools: [{ ...tool({ adminManaged: false }), catalogUpdate: '1.1.0' } as CliToolView] })
    const shown = text(card((await wall())()))
    expect(shown).toContain('v1.0.0')
    expect(shown).not.toMatch(/Update|1\.1\.0/)
    expect(api.storeInstallCliTool).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
  })

  it('adds from one menu on the desktop and goes to the store like the skill wall', async () => {
    env.capabilities = { cliTools: true }
    let tree = (await wall())()
    expect(tree.map(text).join('|')).toContain('Import a tool package')
    expect(tree.map(text).join('|')).toContain('Add a program on this computer')
    tree.find(node => node.type === 'button' && node.props['aria-label'] === 'Install from Marketplace').props.onClick()
    expect(onBrowseStore).toHaveBeenCalled()
    expect(tree.some(node => node.type === 'button' && node.props['aria-label'] === 'Refresh')).toBe(true)
    env.electron = false
    tree = (await wall())()
    expect(tree.map(text).join('|')).not.toContain('Import a tool package')
  })

  it('marks a failed delivery on that tool\'s card, and names it on the wall only for a tool not installed here', async () => {
    env.cli.overview = overview({ deliveryFailures: [
      { id: 'example.tool', version: '2.0.0', code: 'SIGNATURE_INVALID' },
      { id: 'example.reports', name: 'Report Builder', version: '3.0.0', code: 'DIGEST_MISMATCH' },
    ] })
    const tree = (await wall())()
    expect(text(card(tree))).toContain('Needs attention')
    const page = nodes(tree.find(node => node.props?.['data-testid'] === 'cli-delivery-failures'))
    const named = page.find(node => node.props?.title === 'example.reports')
    expect(text(named)).toBe('Report Builder 3.0.0 from your administrator was not installed: The package was changed after it was published.')
    expect(page.map(text).join(' ')).not.toContain('2.0.0')
  })

  it('keeps a forced refresh when no tool is installed and the store offers a catalog, on the desktop and remotely', async () => {
    env.cli.overview = overview({ tools: [], deliveryFailures: [{ id: 'example.reports', name: 'Report Builder', version: '3.0.0', code: 'DIGEST_MISMATCH' }] })
    const refresh = (tree: any[]) => tree.find(node => node.type === 'button' && text(node) === 'Refresh')
    expect(refresh((await wall())())).toBeUndefined()
    env.capabilities = { cliTools: true }
    for (const electron of [true, false]) {
      env.electron = electron
      api.storeSyncCliCatalog.mockClear()
      const render = await wall()
      expect(text(render()[0])).toContain('No command-line tools yet')
      refresh(render()).props.onClick()
      await flush()
      expect(api.storeSyncCliCatalog).toHaveBeenCalledWith({ force: true })
      expect(api.storeSyncCliCatalog).toHaveBeenCalledTimes(2)
    }
  })

  describe('a catalog sync answered after the client switched to another computer', () => {
    const synced = { success: true, data: { installed: [], changed: 0, failed: [], updates: 0 } }
    async function syncBoth(switchComputers: boolean) {
      env.capabilities = { cliTools: true }
      env.cli.overview = overview({ tools: [] })
      const answers: Array<(value: unknown) => void> = []
      api.storeSyncCliCatalog.mockImplementation(() => new Promise(resolve => { answers.push(resolve) }))
      const runner = new Runner()
      const render = () => nodes(runner.render(() => CliToolsWall({ onOpen, onBrowseStore })))
      render()
      render().find(node => node.type === 'button' && text(node) === 'Refresh').props.onClick()
      expect(api.storeSyncCliCatalog).toHaveBeenLastCalledWith({ force: true })
      if (switchComputers) env.device++
      answers.forEach(answer => answer(synced))
      await flush()
    }

    it('is not announced and reads nothing more', async () => {
      await syncBoth(true)
      expect(toast).not.toHaveBeenCalled()
      expect(env.cli.load).toHaveBeenCalledTimes(1)
    })

    it('on one computer, is announced and reads the list again as before', async () => {
      await syncBoth(false)
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Command-line tools are up to date.' }))
      expect(env.cli.load).toHaveBeenCalledTimes(3)
    })
  })

  it('searches like the skill wall, by name, command or purpose, and clears an empty result', async () => {
    env.cli.overview = overview({ tools: [tool(), tool({ id: 'example.other', name: 'Other Tool', commands: ['other'], skill: undefined })] })
    const render = await wall()
    const input = () => render().find(node => node.type === 'input' && node.props['aria-label'] === 'Search command-line tools')
    const cards = () => render().filter(node => /^cli-tool-/.test(node.props?.['data-testid'] ?? '')).map(node => node.props['data-testid'])
    expect(cards()).toEqual(['cli-tool-example.tool', 'cli-tool-example.other'])
    input().props.onChange({ target: { value: 'EXAMPLE TICKETS' } })
    expect(cards()).toEqual(['cli-tool-example.tool'])
    input().props.onChange({ target: { value: 'other' } })
    expect(cards()).toEqual(['cli-tool-example.other'])
    input().props.onChange({ target: { value: 'nothing like it' } })
    expect(cards()).toEqual([])
    render().find(node => node.type === 'button' && text(node) === 'Clear search').props.onClick()
    expect(input().props.value).toBe('')
    expect(cards()).toHaveLength(2)
  })

  it('keeps search, navigation and unrelated tools available while guarding a pending card, including its open menu', async () => {
    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    env.capabilities = { cliTools: true }
    env.cli.overview = overview({ tools: [tool({ adminManaged: false }), tool({ id: 'other.tool' })] })
    const render = await wall()
    render().find(node => node.props?.['aria-label'] === 'More').props.onClick()
    env.cli.overview.preparation = { pending: { 'example.tool': 'waiting', 'incoming.tool': 'installing' } }
    const tree = render()
    expect(tree.some(node => node.props?.['data-testid'] === 'cli-tools-preparing')).toBe(true)
    expect(tree.some(node => node.props?.['data-testid'] === 'cli-tool-arriving-incoming.tool')).toBe(true)
    expect(tree.filter(node => node.props?.['aria-label'] === 'Disable').map(node => node.props.disabled)).toEqual([true, false])
    expect(tree.find(node => node.type === 'button' && text(node) === 'Delete')?.props.disabled).toBe(true)
    expect(tree.some(node => node.type === 'span' && text(node) === 'Waiting to install')).toBe(true)
    card(tree).props.onClick()
    expect(onOpen).toHaveBeenCalledWith('example.tool')
    tree.find(node => node.props?.['aria-label'] === 'Search command-line tools').props.onChange({ target: { value: 'incoming' } })
    expect(card(render())).toBeUndefined()
    render().find(node => node.props?.['data-testid'] === 'cli-tool-arriving-incoming.tool').props.onClick()
    expect(onOpen).toHaveBeenCalledWith('incoming.tool')
    const detail = new Runner()
    const opened = () => nodes(detail.render(() => CliToolDetail({ toolId: 'incoming.tool' })))
    expect(opened().some(node => node.type === 'h2' && text(node) === 'incoming.tool')).toBe(true)
    expect(opened().some(node => node.type === 'span' && text(node) === 'Installing')).toBe(true)
    expect(api.cliToolsGuide).not.toHaveBeenCalled()
    env.cli.overview.tools.push(tool({ id: 'incoming.tool' }))
    delete env.cli.overview.preparation
    expect(opened().some(node => text(node) === 'Usage guide')).toBe(true)
    expect(api.cliToolsGuide).toHaveBeenCalledWith({ id: 'incoming.tool' })
    expect(render().some(node => node.props?.['data-testid'] === 'cli-tools-preparing')).toBe(false)
  })

  it('shows an arriving tool by the name the build gives it, and finds it by that name', async () => {
    env.capabilities = { cliTools: true }
    env.cli.overview = overview({ tools: [], preparation: { pending: { 'incoming.tool': 'waiting' }, names: { 'incoming.tool': 'Incoming Tool' } } })
    const render = await wall()
    const arriving = () => render().find(node => node.props?.['data-testid'] === 'cli-tool-arriving-incoming.tool')
    expect(nodes(arriving()).some(node => node.type === 'span' && text(node) === 'Incoming Tool')).toBe(true)
    render().find(node => node.props?.['aria-label'] === 'Search command-line tools').props.onChange({ target: { value: 'incoming tool' } })
    expect(arriving()).toBeDefined()
    const detail = new Runner()
    const opened = nodes(detail.render(() => CliToolDetail({ toolId: 'incoming.tool' })))
    expect(opened.some(node => node.type === 'h2' && text(node) === 'Incoming Tool')).toBe(true)
  })

  it('names broken signing keys on the wall', async () => {
    env.cli.overview = overview({ signature: 'broken' })
    const shown = renderToStaticMarkup((await wall())()[0] as never)
    expect(shown).toContain('Command-line tools from the store cannot be installed because the signing keys cannot be used')
  })
})

describe('a tool\'s detail', () => {
  async function detail(toolId = 'example.tool') {
    const runner = new Runner()
    runner.render(() => nodes(CliToolDetail({ toolId })))
    await flush()
    return () => nodes(runner.render(() => CliToolDetail({ toolId })))
  }
  const words = (tree: any[]) => tree.map(text).join('|')

  it('distinguishes a rejected revision of an installed version from a failed new install', async () => {
    env.cli.overview = overview({ deliveryFailures: ['1.0.0', '2.0.0'].map(version => ({ id: 'example.tool', version, code: 'DIGEST_MISMATCH' as const })) })
    const shown = words((await detail())())
    expect(shown).toContain('Update failed for 1.0.0. The installed copy is unchanged:')
    expect(shown).toContain('Version 2.0.0 from your administrator was not installed:')
  })

  it('shows the commands and the guide the AI reads, read when it opens', async () => {
    const tree = (await detail())()
    expect(api.cliToolsGuide).toHaveBeenCalledWith({ id: 'example.tool' })
    expect(words(tree)).toContain('Commands')
    expect(words(tree)).toContain('Handles example tickets')
    expect(tree.find(node => node.type === MarkdownRenderer)?.props.content).toBe('# Example\nRun it.')
  })

  it('keeps a built-in tool\'s versions to itself, whatever is installed beside the current one', async () => {
    env.cli.overview = overview({ tools: [tool({ adminManaged: false, hasPreset: true, versions: [
      version({ version: '1.1.5-halo.4', source: 'preset' }), version({ version: '1.1.5-halo.3', source: 'preset', current: false, inUse: true }),
    ] })] })
    const shown = words((await detail())())
    expect(shown).not.toContain('Versions')
    expect(shown).not.toContain('Set as current')
    expect(shown).not.toContain('In use by a running command')
    expect(shown).not.toContain('|Delete|')
  })

  it('shows the registered path and lets the user re-confirm a changed standalone program', async () => {
    env.cli.overview = overview({ tools: [tool({ current: 'external', status: 'external-changed', adminManaged: false, versions: [
      version({ version: 'external', source: 'external', external: { path: '/work/tool.js', interpreter: 'halo-node', registeredAt: '', changed: 'modified' } }),
    ] })] })
    const tree = (await detail())()
    expect(words(tree)).toContain('/work/tool.js')
    expect(words(tree)).toContain('Not managed by Halo')
    expect(words(tree)).not.toMatch(/Versions|Set as current|vexternal/)
    api.cliToolsReconfirmExternal.mockResolvedValueOnce({ success: true, data: { ok: true, data: overview() } })
    tree.find(node => node.type === 'button' && text(node) === 'Re-confirm').props.onClick()
    await flush()
    expect(api.cliToolsReconfirmExternal).toHaveBeenCalledWith({ id: 'example.tool' })
  })

  it.each(['catalog', 'user-import'] as const)('manages the whole %s tool without exposing old versions', async source => {
    env.cli.overview = overview({ tools: [tool({ adminManaged: false, versions: [
      version({ source }), version({ source, version: '1.1.0', current: false }),
      version({ source: 'external', version: 'external', current: false, external: { path: '/old/tool', interpreter: null, registeredAt: '' } }),
    ] })] })
    const tree = (await detail())()
    expect(words(tree)).toContain('v1.0.0')
    expect(words(tree)).not.toMatch(/Versions|Set as current|Update to|1\.1\.0|\/old\/tool/)
    expect(tree.filter(node => node.type === 'button' && text(node) === 'Delete')).toHaveLength(1)
  })

  it('says when a tool brings no guide, and offers a retry when the guide cannot be read', async () => {
    api.cliToolsGuide.mockResolvedValueOnce({ success: true, data: { ok: true, data: { guide: null, truncated: false } } })
    const noGuide = words((await detail())())
    expect(noGuide).toContain('The AI learns this tool\'s commands from the tool\'s own help.')
    expect(noGuide).not.toContain('--help')
    api.cliToolsGuide.mockResolvedValueOnce({ success: true, data: { ok: false, code: 'UNEXPECTED', message: 'disk' } })
    const tree = (await detail())()
    expect(words(tree)).toContain('Could not read the usage guide.')
    expect(words(tree)).not.toContain('disk')
  })

  it('offers the retry, not the no-guide line, when a declared guide cannot be read, and shows it once a retry reads it', async () => {
    api.cliToolsGuide.mockResolvedValueOnce({ success: false, error: 'Error: the usage guide could not be read' })
    const render = await detail()
    const shown = words(render())
    expect(shown).toContain('Could not read the usage guide.')
    expect(shown).not.toContain('own help')
    render().find(node => node.type === 'button' && text(node) === 'Retry').props.onClick()
    render()
    await flush()
    expect(api.cliToolsGuide).toHaveBeenCalledTimes(2)
    expect(render().find(node => node.type === MarkdownRenderer)?.props.content).toBe('# Example\nRun it.')
  })

  it('renders nothing once the tool is gone, so the page returns to the wall', () => {
    env.cli.overview = overview({ tools: [] })
    expect(CliToolDetail({ toolId: 'example.tool' })).toBeNull()
  })
})

describe('the store tab', () => {
  function storeTab() {
    const runner = new Runner()
    return (reloadKey = 0) => nodes(runner.render(() => StoreCliTools({ reloadKey })))
  }

  it.each([
    { revoked: true, refresh: false }, { revoked: false, refresh: false },
    { revoked: true, refresh: true }, { revoked: false, refresh: true },
  ])('uses the catalog decision after parallel reads (revoked: $revoked, refresh during read: $refresh)', async ({ revoked, refresh }) => {
    const { useCliToolsStore } = await vi.importActual<typeof import('../../../src/renderer/stores/cli-tools.store')>('../../../src/renderer/stores/cli-tools.store')
    const entry = (revoked: boolean) => catalogTool({ revoked, installed: { current: '1.0.0', versions: ['1.0.0'], revoked } })
    useCliToolsStore.setState({ catalog: [entry(!revoked)] })
    let respond!: (value: unknown) => void
    api.storeGetCliCatalog.mockReturnValueOnce(new Promise(resolve => { respond = resolve }))
    api.cliToolsOverview.mockResolvedValue({ success: true, data: overview({ tools: [tool({ revoked: !revoked })] }) })
    env.cli = useCliToolsStore.getState()
    const render = storeTab()
    render()
    await flush()
    const reloadKey = refresh ? 1 : 0
    if (refresh) {
      env.cli = useCliToolsStore.getState()
      render(reloadKey)
      await flush()
    }
    respond({ success: true, data: { tools: [entry(revoked)] } })
    await flush()
    env.cli = useCliToolsStore.getState()
    const card = render(reloadKey).find(node => node.props?.['data-testid'] === 'store-cli-tool-example.tool')
    expect(text(card).includes('Revoked')).toBe(revoked)
    expect(env.cli.catalog[0].installed.revoked).toBe(revoked)
    expect(api.storeGetCliCatalog).toHaveBeenCalledTimes(1)
    expect(api.cliToolsOverview).toHaveBeenCalledTimes(1)
  })

  it('shows a failed list read by its code and asks for no sign-in', () => {
    env.cli.catalogError = 'CLI_CATALOG_INVALID'
    const shown = renderToStaticMarkup(storeTab()()[0] as never)
    expect(shown).toContain('The store&#x27;s list of command-line tools could not be read.')
    expect(api.storeGetSignInStatus).not.toHaveBeenCalled()
    expect(api.storeEnsureSignedIn).not.toHaveBeenCalled()
  })

  it('browses cards like the store\'s others: one version, what an installed tool does, no size and no install button', () => {
    env.cli.catalog = [catalogTool({ installed: { current: '1.1.0', versions: ['1.1.0'], revoked: false } })]
    const tree = storeTab()()
    const card = tree.find(node => node.props?.['data-testid'] === 'store-cli-tool-example.tool')
    const shown = text(card)
    expect(shown).toContain('Handles example tickets')
    expect(shown).toContain('Read-only')
    expect(shown).toContain('Installed')
    expect(shown.match(/1\.1\.0/g)).toHaveLength(1)
    expect(shown).not.toMatch(/MB/)
    expect(nodes(card).some(node => node.type === 'button')).toBe(false)
    expect(tree.map(text).join(' ')).not.toContain('Approved by your administrator')
    card.props.onClick()
    expect(env.page.setStoreCliSelectedId).toHaveBeenCalledWith('example.tool')
    expect(renderToStaticMarkup(tree[0] as never)).toContain('grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4')
  })

  it('keeps the list when a later read fails, and says so with a retry', () => {
    env.cli.catalog = [catalogTool()]
    env.cli.catalogError = 'UNEXPECTED'
    const tree = storeTab()()
    const alert = tree.find(node => node.props?.role === 'alert')
    expect(text(alert)).toContain('Couldn\'t reach the store. Try again.')
    nodes(alert).find(node => node.type === 'button' && text(node) === 'Retry').props.onClick()
    expect(env.cli.loadCatalog).toHaveBeenCalled()
    expect(tree.some(node => node.props?.['data-testid'] === 'store-cli-tool-example.tool')).toBe(true)
  })

  it.each([
    { state: 'restored after sync', catalog: true, installed: false, revoked: false },
    { state: 'revoked after sync', catalog: false, installed: true, revoked: true },
    { state: 'revoked while preparing', catalog: true, installed: false, preparing: true, revoked: true },
    { state: 'not restored while preparing', catalog: false, installed: true, preparing: true, revoked: true },
    { state: 'native delivery paused', catalog: false, installed: true, paused: true, revoked: true },
    { state: 'not installed', catalog: true, installed: null, revoked: true },
  ])('shows consistent access on the card and detail when $state', ({ catalog, installed, preparing, paused, revoked }) => {
    env.cli.catalog = [catalogTool({
      revoked: catalog,
      ...(paused ? { source: 'partner', latest: '' } : {}),
      installed: installed === null ? null : { current: '1.0.0', versions: ['1.0.0'], revoked: installed },
    })]
    if (preparing) env.cli.catalogPreparation = { pending: { other: 'waiting' } }
    const card = storeTab()().find(node => node.props?.['data-testid'] === 'store-cli-tool-example.tool')
    const detail = nodes(new Runner().render(() => StoreCliToolDetail({ toolId: 'example.tool' })))
    expect(text(card).includes('Revoked')).toBe(revoked)
    expect(text(detail[0]).includes('Revoked by your administrator. It can no longer be run.')).toBe(revoked)
    expect(detail.find(node => node.type === 'button' && text(node) === (revoked ? 'Revoked' : 'Installed'))?.props.disabled).toBe(true)
    expect(detail.some(node => node.type === 'button' && text(node) === 'Install')).toBe(false)
  })

  it.each(['1.0.0', '1.2.0'])('shows installed %s while a different store target is pending', current => {
    env.cli.catalog = [catalogTool({ installed: { current, versions: [current], revoked: false } })]
    const card = storeTab()().find(node => node.props?.['data-testid'] === 'store-cli-tool-example.tool')
    const detail = nodes(new Runner().render(() => StoreCliToolDetail({ toolId: 'example.tool' })))
    for (const shown of [text(card), text(detail[0])]) {
      expect(shown).toContain('Installed')
      expect(shown).toContain(`v${current}`)
      expect(shown).not.toMatch(/Update|1\.1\.0/)
    }
    expect(detail.find(node => node.type === 'button' && text(node) === 'Installed')?.props.disabled).toBe(true)
    expect(detail.some(node => node.type === 'button' && text(node) === 'Install')).toBe(false)
  })
})

describe('a store tool\'s detail', () => {
  it('installs without a confirmation and answers there, in the person\'s language', async () => {
    env.cli.catalog = [catalogTool()]
    api.storeInstallCliTool.mockResolvedValue({ success: false, error: 'This CLI version does not support this device', code: 'CLI_VERSION_UNSUPPORTED' })
    const runner = new Runner()
    const render = () => nodes(runner.render(() => StoreCliToolDetail({ toolId: 'example.tool' })))
    render().find(node => node.type === 'button' && text(node) === 'Install').props.onClick()
    await flush()
    expect(api.storeInstallCliTool).toHaveBeenCalledWith({ id: 'example.tool', version: '1.1.0' })
    expect(render().find(node => node.props?.role === 'alert' && text(node) === 'This version does not run on this computer.')).toBeDefined()
    expect(toast).not.toHaveBeenCalled()
  })

  it('keeps a pending catalog entry browsable and withholds installation only for that tool', () => {
    env.cli.catalog = [catalogTool(), catalogTool({ id: 'other.tool' })]
    env.cli.catalogPreparation = { pending: { 'example.tool': 'installing' } }
    const list = nodes(new Runner().render(() => StoreCliTools({})))
    list.find(node => node.props?.['data-testid'] === 'store-cli-tool-example.tool').props.onClick()
    expect(env.page.setStoreCliSelectedId).toHaveBeenCalledWith('example.tool')
    const detail = (toolId: string) => nodes(new Runner().render(() => StoreCliToolDetail({ toolId })))
    expect(detail('example.tool').some(node => node.type === 'span' && text(node) === 'Installing')).toBe(true)
    expect(detail('example.tool').some(node => node.type === 'button' && text(node) === 'Install')).toBe(false)
    expect(detail('other.tool').find(node => node.type === 'button' && text(node) === 'Install')?.props.disabled).toBe(false)
    const installed = nodes(new Runner().render(() => CliToolDetail({ toolId: 'example.tool' })))
    expect(installed.find(node => node.type === 'button' && text(node) === 'Disable')?.props.disabled).toBe(true)
    expect(installed.some(node => text(node) === 'Usage guide')).toBe(true)
  })

  it('does not submit a second install or a conflicting toggle after navigating between the card and detail', async () => {
    env.cli.overview = overview({ tools: [tool({ adminManaged: false })] })
    env.cli.catalog = [catalogTool()]
    let finish!: () => void
    api.storeInstallCliTool.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ success: true, data: catalogTool() }) }))
    const detail = new Runner()
    const store = () => nodes(detail.render(() => StoreCliToolDetail({ toolId: 'example.tool' })))
    const install = store().find(node => node.type === 'button' && text(node) === 'Install')
    const wall = new Runner()
    const library = () => nodes(wall.render(() => CliToolsWall({ onOpen: vi.fn(), onBrowseStore: vi.fn() })))
    const toggle = library().find(node => node.props?.['aria-label'] === 'Disable')
    install.props.onClick()
    install.props.onClick()
    toggle.props.onClick()
    expect(api.storeInstallCliTool).toHaveBeenCalledTimes(1)
    expect(api.cliToolsSetDisabled).not.toHaveBeenCalled()
    expect(library().find(node => node.props?.['aria-label'] === 'Disable')?.props.disabled).toBe(true)
    expect(library().some(node => node.type === 'span' && text(node) === 'Installing')).toBe(true)
    finish()
    await flush()
    expect(library().find(node => node.props?.['aria-label'] === 'Disable')?.props.disabled).toBe(false)
  })

  it('offers no action for an installed current tool and goes back to the store', () => {
    env.cli.catalog = [catalogTool({ installed: { current: '1.1.0', versions: ['1.1.0'], revoked: false } })]
    const runner = new Runner()
    const tree = nodes(runner.render(() => StoreCliToolDetail({ toolId: 'example.tool' })))
    expect(tree.find(node => node.type === 'button' && text(node) === 'Installed')?.props.disabled).toBe(true)
    expect(tree.some(node => node.type === 'button' && text(node) === 'Install')).toBe(false)
  })
})

describe('recovering a stale preparation snapshot', () => {
  const id = 'example.tool'
  const preparation = { pending: { [id]: 'installing' as const } }
  const pages = {
    library: () => CliToolsWall({ onOpen: vi.fn(), onBrowseStore: vi.fn() }),
    'library detail': () => CliToolDetail({ toolId: id }),
    marketplace: () => StoreCliTools({}),
    'marketplace detail': () => StoreCliToolDetail({ toolId: id }),
  }

  it.each(Object.entries(pages))('keeps the %s open and guarded, and retries only the failed reads', async (page, component) => {
    env.cli.overview = overview({ preparation })
    const market = page.includes('marketplace')
    if (market) {
      env.cli.catalog = [catalogTool()]
      env.cli.catalogPreparation = preparation
    }
    const runner = new Runner()
    const render = () => nodes(runner.render(component))
    render()
    await flush()
    env.cli.loadFailed = true
    env.cli.catalogError = market ? 'UNEXPECTED' : null
    const stale = render()
    expect(stale.some(node => node.type === 'span' && text(node) === 'Installing')).toBe(true)
    const alert = stale.find(node => node.props?.role === 'alert')
    env.cli.load.mockClear()
    env.cli.loadCatalog.mockClear()
    api.storeSyncCliCatalog.mockClear()
    nodes(alert).find(node => node.type === 'button' && text(node) === 'Retry').props.onClick()
    expect(env.cli.load).toHaveBeenCalledTimes(1)
    expect(env.cli.loadCatalog).toHaveBeenCalledTimes(market ? 1 : 0)
    expect(api.storeSyncCliCatalog).not.toHaveBeenCalled()
    expect(render().some(node => node.type === 'span' && text(node) === 'Installing')).toBe(true)
    env.cli.loadFailed = false
    env.cli.catalogError = null
    env.cli.overview = overview()
    env.cli.catalogPreparation = undefined
    expect(render().some(node => node.props?.role === 'alert')).toBe(false)
    expect(render().some(node => node.type === 'span' && text(node) === 'Installing')).toBe(false)
  })

  it('offers a read-only retry in an arriving detail even before a tool record exists', () => {
    env.cli.overview = overview({ tools: [], preparation })
    env.cli.loadFailed = true
    const tree = nodes(new Runner().render(() => CliToolDetail({ toolId: id })))
    tree.find(node => node.type === 'button' && text(node) === 'Retry').props.onClick()
    expect(env.cli.load).toHaveBeenCalledOnce()
    expect(api.cliToolsGuide).not.toHaveBeenCalled()
    expect(env.cli.loadCatalog).not.toHaveBeenCalled()
  })
})

describe('the import and add-program dialogs', () => {
  it('leave by the close button alone, with technical details folded', () => {
    const preview = {
      previewId: 'p', fileName: 'example-1.0.0.hcli', id: 'example.tool', name: 'Example Tool', version: '1.0.0',
      commands: [{ name: 'example', clash: null }], platforms: ['any'], archiveBytes: 10, payloadBytes: 20, files: 2,
      skill: { name: 'example-example.tool-1', description: 'Runs the example', source: 'package' }, existing: null, sameVersion: null,
    } as never
    const imported = renderToStaticMarkup(createElement(CliImportDialog, { preview, onClose: vi.fn(), onConfirm: vi.fn() }))
    expect(imported).not.toContain('>Cancel<')
    expect(imported).not.toContain('example-1.0.0.hcli')
    expect(imported).toContain('Details')
    expect(imported).not.toContain('publisher signatures')
    // Without the organization's publisher keys, the build cannot speak of an organization.
    expect(imported).toContain('Halo cannot confirm who published this package.')
    expect(imported).not.toContain('your organization')
    const withKeys = renderToStaticMarkup(createElement(CliImportDialog, { preview, publisherKeys: true, onClose: vi.fn(), onConfirm: vi.fn() }))
    expect(withKeys).toContain('Not signed by your organization.')
    const external = renderToStaticMarkup(createElement(CliExternalDialog, {
      pick: { pickId: 'k', path: '/usr/local/bin/example', fileName: 'example', suggestedCommand: 'example', interpreter: 'direct' } as never,
      onClose: vi.fn(), onSubmit: vi.fn(),
    }))
    expect(external).not.toContain('>Cancel<')
    expect(external).toContain('Add a program on this computer')
  })

  it('warns before replacing an imported copy and blocks taking over another source', () => {
    const preview = {
      previewId: 'p', fileName: 'example.hcli', id: 'example.tool', name: 'Example Tool', version: '2.0.0',
      commands: [], platforms: ['any'], archiveBytes: 10, payloadBytes: 20, files: 2,
      skill: { name: 'example', description: 'Runs the example', source: 'package' as const }, sameVersion: null,
    }
    for (const currentSource of ['catalog', 'preset', 'external', 'user-import'] as const) {
      const tree = nodes(new Runner().render(() => CliImportDialog({
        preview: { ...preview, existing: { current: '1.0.0', currentSource } }, onClose: vi.fn(), onConfirm: vi.fn(),
      })))
      expect(tree.some(node => node.type === 'input' && node.props.type === 'checkbox')).toBe(false)
      const blocked = currentSource !== 'user-import'
      expect(tree.find(node => node.type === 'button' && text(node) === 'Trust and import')?.props.disabled).toBe(blocked)
      expect(text(tree[0])).toContain(blocked ? 'cannot replace a tool from another source' : 'replace the copy you imported (v1.0.0)')
    }
  })

  it('describes the shared unsigned store policy only when checks are off', () => {
    const preview = {
      previewId: 'p', fileName: 'example-1.0.0.hcli', id: 'example.tool', name: 'Example Tool', version: '1.0.0',
      commands: [{ name: 'example', clash: null }], platforms: ['any'], archiveBytes: 10, payloadBytes: 20, files: 2,
      skill: { name: 'example-example.tool-1', description: 'Runs the example', source: 'package' }, existing: null, sameVersion: null,
    } as never
    const runner = new Runner()
    const details = (signatureUnchecked: boolean) => nodes(runner.render(() => CliImportDialog({ preview, signatureUnchecked, onClose: vi.fn(), onConfirm: vi.fn() })))
      .find(node => node.type === Disclosure)
    expect(text(details(true))).toContain('store tools against the store record, not a publisher signature')
    expect(text(details(false))).not.toContain('publisher signature')
  })
})
