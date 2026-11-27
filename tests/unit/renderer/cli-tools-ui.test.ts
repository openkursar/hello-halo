/**
 * Command-line tools on screen: store failures said in the person's language,
 * one install action shared by the store tab and the capability library that
 * answers on the clicked row without a confirmation, no signing note where no
 * store delivers tools, and one way out of each dialog.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CliToolsOverview, CliToolView } from '../../../src/shared/types/cli-tools'

const env = vi.hoisted(() => ({ runner: null as any, capabilities: { cliTools: false } as any, page: { storeSearchQuery: '' } }))
const api = vi.hoisted(() => ({
  storeGetCliCatalog: vi.fn(),
  storeInstallCliTool: vi.fn(),
  storeSyncCliCatalog: vi.fn(),
  storeGetSignInStatus: vi.fn(),
  storeEnsureSignedIn: vi.fn(),
  cliToolsOverview: vi.fn(),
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
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
  getCurrentLanguage: () => 'en',
}))
vi.mock('../../../src/renderer/hooks/useStoreCapabilities', () => ({ useStoreCapabilities: () => env.capabilities }))
vi.mock('../../../src/renderer/stores/notification.store', () => ({ useNotificationStore: (select: (s: { show: typeof toast }) => unknown) => select({ show: toast }) }))
vi.mock('../../../src/renderer/stores/apps-page.store', () => ({ useAppsPageStore: (select: (s: typeof env.page) => unknown) => select(env.page) }))

const { cliCatalogErrorText } = await import('../../../src/renderer/components/apps/cli-tools-labels')
const { CliToolsWall } = await import('../../../src/renderer/components/apps/CliToolsWall')
const { StoreCliTools } = await import('../../../src/renderer/components/store/StoreCliTools')
const { CliImportDialog, CliExternalDialog } = await import('../../../src/renderer/components/apps/CliToolDialogs')
const { ConfirmDialog } = await import('../../../src/renderer/components/ui/ConfirmDialog')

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

/** Expands function components (CliToolCard and friends) so their markup is part of the tree. */
function nodes(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  if (typeof tree.type === 'function' && tree.type.name === 'CliToolCard' || tree.type?.name === 'CliToolRow') {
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
const t = (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? ''))

const tool: CliToolView = {
  id: 'example.tool', name: 'Example Tool', current: '1.0.0', status: 'available', disabled: false, revoked: false, delisted: false,
  catalogUpdate: '1.1.0', hasPreset: false, adminManaged: false, commands: ['example'],
  versions: [{ version: '1.0.0', source: 'catalog', current: true, removable: false } as never],
}
const overview = (patch: Partial<CliToolsOverview> = {}): CliToolsOverview => ({
  available: true, tools: [tool], signature: 'off', pendingCleanup: 0, deliveryFailures: [], ...patch,
})

beforeEach(() => {
  vi.clearAllMocks()
  env.capabilities = { cliTools: false }
  api.cliToolsOverview.mockResolvedValue({ success: true, data: overview() })
  api.storeSyncCliCatalog.mockResolvedValue({ success: true, data: null })
})
afterEach(() => { env.runner = null })

describe('store failures about command-line tools', () => {
  it('are said in the person\'s language, never with the server\'s text', () => {
    expect(cliCatalogErrorText(t, 'CLI_VERSION_UNSUPPORTED')).toBe('This version does not run on this computer.')
    expect(cliCatalogErrorText(t, 'CLI_REVOKED')).toBe('Your administrator revoked this tool.')
    expect(cliCatalogErrorText(t, 'DIGEST_MISMATCH')).toBe('The package was changed after it was published, so it was not installed.')
    expect(cliCatalogErrorText(t, 'UNEXPECTED')).toBe('Couldn\'t reach the store. Try again.')
    expect(cliCatalogErrorText(t, undefined)).toBe('Couldn\'t reach the store. Try again.')
  })
})

describe('the store tab', () => {
  it('shows a failed list read by its code and asks for no sign-in', async () => {
    api.storeGetCliCatalog.mockResolvedValue({ success: false, error: 'Catalog schema 9 is not supported', code: 'CLI_CATALOG_INVALID' })
    const runner = new Runner()
    runner.render(() => StoreCliTools({}))
    await flush()
    const shown = renderToStaticMarkup(runner.render(() => StoreCliTools({})) as never)
    expect(shown).toContain('The store&#x27;s list of command-line tools could not be read.')
    expect(shown).not.toContain('Catalog schema 9')
    expect(api.storeGetSignInStatus).not.toHaveBeenCalled()
    expect(api.storeEnsureSignedIn).not.toHaveBeenCalled()
  })

  it('installs from the row and answers on that row, names first with the ID on hover', async () => {
    const listed = { id: 'example.tool', displayName: 'Example Tool', source: 'npm', revoked: false, latest: '1.1.0', installed: null,
      versions: [{ version: '1.1.0', size: 10, platforms: ['any'], supported: true, commands: ['example'] }] }
    api.storeGetCliCatalog.mockResolvedValue({ success: true, data: { tools: [listed] } })
    api.storeInstallCliTool.mockResolvedValue({ success: false, error: 'This CLI version does not support this device', code: 'CLI_VERSION_UNSUPPORTED' })
    const runner = new Runner()
    runner.render(() => StoreCliTools({}))
    await flush()
    const tree = nodes(runner.render(() => StoreCliTools({})))
    expect(tree.some(node => node.props?.title === 'example.tool' && text(node) === 'Example Tool')).toBe(true)
    expect(tree.some(node => text(node) === 'example.tool')).toBe(false)
    tree.find(node => node.type === 'button' && text(node) === 'Install').props.onClick()
    await flush()
    const after = nodes(runner.render(() => StoreCliTools({})))
    expect(api.storeInstallCliTool).toHaveBeenCalledWith({ id: 'example.tool', version: '1.1.0' })
    expect(after.find(node => node.props?.role === 'alert' && text(node) === 'This version does not run on this computer.')).toBeDefined()
    expect(toast).not.toHaveBeenCalled()
  })
})

describe('the capability library', () => {
  async function wall() {
    const runner = new Runner()
    runner.render(() => CliToolsWall())
    await flush()
    return { runner, render: () => nodes(runner.render(() => CliToolsWall())) }
  }

  it('updates without a confirmation and shows the result on the tool\'s card', async () => {
    api.storeInstallCliTool.mockResolvedValue({ success: true, data: {} })
    const { render } = await wall()
    render().find(node => node.type === 'button' && text(node).includes('Update')).props.onClick()
    expect(render().some(node => node.type === ConfirmDialog)).toBe(false)
    await flush()
    expect(api.storeInstallCliTool).toHaveBeenCalledWith({ id: 'example.tool', version: '1.1.0' })
    expect(render().find(node => node.props?.role === 'status' && text(node) === 'Example Tool 1.1.0 installed.')).toBeDefined()
    expect(toast).not.toHaveBeenCalled()
  })

  it('names a tool first, with its ID on hover only', async () => {
    const tree = (await wall()).render()
    expect(tree.some(node => node.type === 'h3' && node.props.title === 'example.tool')).toBe(true)
    expect(tree.some(node => text(node) === 'example.tool')).toBe(false)
  })

  it('says nothing about signatures where no store delivers tools, unless the keys are broken', async () => {
    api.cliToolsOverview.mockResolvedValueOnce({ success: true, data: overview({ tools: [] }) })
    let shown = renderToStaticMarkup((await wall()).render()[0] as never)
    expect(shown).not.toContain('publisher signatures')
    expect(shown).toContain('Import a command-line tool package, or add a program already on this computer.')
    env.capabilities = { cliTools: true }
    shown = renderToStaticMarkup((await wall()).render()[0] as never)
    expect(shown).toContain('publisher signatures')
    env.capabilities = { cliTools: false }
    api.cliToolsOverview.mockResolvedValue({ success: true, data: overview({ signature: 'broken' }) })
    shown = renderToStaticMarkup((await wall()).render()[0] as never)
    expect(shown).toContain('signing keys cannot be used')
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
    const external = renderToStaticMarkup(createElement(CliExternalDialog, {
      pick: { pickId: 'k', path: '/usr/local/bin/example', fileName: 'example', suggestedCommand: 'example', interpreter: 'direct' } as never,
      onClose: vi.fn(), onSubmit: vi.fn(),
    }))
    expect(external).not.toContain('>Cancel<')
    expect(external).toContain('Add program')
  })
})
