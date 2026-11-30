/**
 * The Files panel shows what is on disk, and when it does not, the refresh
 * button or coming back to the window puts it right, as VS Code's explorer
 * does, instead of only a restart.
 *
 * The panel here is the real tree component over the real main-process cache
 * and the real directory scanner, on a temporary folder. What the OS watcher
 * reports is fed in as the worker would send it, so the order of events is
 * exact. React's hooks are replaced by a small runner and react-arborist by
 * its props, as in artifact-tree-failed-listing.test.ts.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { ArtifactTreeNode } from '../../../src/renderer/types'
import type { ProcessedFsEvent } from '../../../src/shared/protocol/file-watcher.protocol'

const env = vi.hoisted(() => {
  const listeners = {
    treeUpdate: new Set<(data: unknown) => void>(),
    changedBatch: new Set<(data: unknown) => void>(),
  }
  return {
    runner: null as any,
    contexts: new Map<unknown, unknown>(),
    listeners,
    fsEvents: null as null | ((spaceId: string, events: ProcessedFsEvent[]) => void),
    /** Main's broadcasts are lost on the way to the panel (a dropped frame). */
    dropBroadcasts: false,
    inFlight: new Set<Promise<unknown>>(),
    windowListeners: new Map<string, () => void>(),
    api: { isRemoteMode: () => false } as Record<string, any>,
    confirm: null as any,
  }
})

vi.mock('../../../src/main/foundation/window.service', () => ({
  getMainWindow: () => ({
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, data: unknown) => {
        if (env.dropBroadcasts) return
        const copy = JSON.parse(JSON.stringify(data))
        const set = channel === 'artifact:tree-update' ? env.listeners.treeUpdate : channel === 'artifact:changed-batch' ? env.listeners.changedBatch : null
        setTimeout(() => { for (const listener of set ?? []) listener(copy) }, 0)
      },
    },
  }),
}))
vi.mock('../../../src/main/http/websocket', () => ({ broadcastToAll: () => {} }))
vi.mock('../../../src/main/services/watcher-host.service', async () => {
  const scanner = await import('../../../src/worker/file-watcher/scanner')
  const rules = scanner.loadTreeIgnoreRules()
  return {
    retainSpaceWatcher: () => {},
    releaseSpaceWatcher: () => {},
    scanTreeViaWorker: async (_spaceId: string, dirPath: string, rootPath: string, depth: number) =>
      JSON.parse(JSON.stringify(await scanner.scanDirectoryTreeShallow(dirPath, rootPath, depth, rules))),
    refreshIgnoreRules: () => {},
    addFsEventsHandler: (cb: typeof env.fsEvents) => { env.fsEvents = cb; return () => {} },
    addFsEventsLostHandler: () => () => {},
    shutdown: async () => {},
  }
})

class Runner {
  values: unknown[] = []
  index = 0
  pending: Array<() => void> = []
  cleanups = new Map<number, () => void>()
  state(initial: unknown) {
    const index = this.index++
    if (!(index in this.values)) this.values[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [this.values[index], (update: unknown) => {
      this.values[index] = typeof update === 'function' ? (update as (value: unknown) => unknown)(this.values[index]) : update
    }]
  }
  ref(initial: unknown) {
    const index = this.index++
    this.values[index] ??= { current: initial }
    return this.values[index]
  }
  memo(compute: () => unknown, deps?: unknown[]) {
    const index = this.index++
    const previous = this.values[index] as { deps: unknown[]; value: unknown } | undefined
    if (deps && previous && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return previous.value
    const value = compute()
    this.values[index] = { deps, value }
    return value
  }
  effect(effect: () => void | (() => void), deps?: unknown[]) {
    const index = this.index++
    const previous = this.values[index] as unknown[] | undefined
    if (!deps || !previous || deps.some((dep, i) => !Object.is(dep, previous[i]))) {
      this.pending.push(() => {
        this.cleanups.get(index)?.()
        const cleanup = effect()
        if (typeof cleanup === 'function') this.cleanups.set(index, cleanup)
        else this.cleanups.delete(index)
      })
    }
    this.values[index] = deps
  }
  render<T>(component: () => T): T {
    this.index = 0
    this.pending = []
    env.runner = this
    const tree = component()
    for (const run of this.pending) run()
    return tree
  }
}

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => env.runner.state(initial),
  useRef: (initial: unknown) => env.runner.ref(initial),
  useMemo: (compute: () => unknown, deps?: unknown[]) => env.runner.memo(compute, deps),
  useCallback: (fn: unknown, deps?: unknown[]) => env.runner.memo(() => fn, deps),
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => env.runner.effect(effect, deps),
  useContext: (context: unknown) => env.contexts.get(context),
}))
vi.mock('react-arborist', () => ({ Tree: function Tree() { return null } }))
vi.mock('../../../src/renderer/api', () => ({ api: env.api }))
vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (text: string) => text }) }))
vi.mock('../../../src/renderer/stores/canvas.store', () => ({
  useCanvasStore: (select: (state: object) => unknown) => select({ openFile: vi.fn(), isOpen: true }),
}))
vi.mock('../../../src/renderer/stores/notification.store', () => ({ useNotificationStore: { getState: () => ({ show: vi.fn() }) } }))
vi.mock('../../../src/renderer/stores/space.store', () => ({ useSpaceStore: { getState: () => ({ openSpaceFolder: vi.fn() }) } }))
vi.mock('../../../src/renderer/stores/onboarding.store', () => ({
  useOnboardingStore: Object.assign((select: (state: object) => unknown) => select({ isActive: false }), { getState: () => ({}) }),
}))
vi.mock('../../../src/renderer/hooks/useConversationTouchedFiles', () => ({ useConversationTouchedFiles: () => new Map() }))
vi.mock('../../../src/renderer/hooks/useConfirmDialog', () => ({ useConfirmDialog: () => ({ showConfirm: env.confirm, DialogComponent: null }) }))
vi.mock('../../../src/renderer/services/artifact-space-holds', () => ({ holdArtifactSpace: () => () => {} }))
vi.mock('../../../src/renderer/services/artifact-download', () => ({ downloadArtifact: vi.fn() }))
vi.mock('../../../src/renderer/services/home-telemetry', () => ({ trackHome: vi.fn() }))
vi.mock('../../../src/renderer/utils/clipboard', () => ({ copyToClipboard: vi.fn() }))
vi.mock('../../../src/renderer/components/icons/ToolIcons', () => ({ FileIcon: () => null }))
vi.mock('../../../src/renderer/components/ui/ContextMenu', () => ({ ContextMenu: function ContextMenu() { return null } }))
vi.mock('../../../src/renderer/components/onboarding/onboardingData', () => ({ ONBOARDING_ARTIFACT_NAME: 'halo-intro.html' }))

import { Tree } from 'react-arborist'
import { ArtifactTree } from '../../../src/renderer/components/artifact/ArtifactTree'
import * as cache from '../../../src/main/services/artifact-cache.service'
import { createArtifactFromPath, createTreeNodeFromArtifact } from '../../../src/worker/file-watcher/scanner'

const SPACE = 'space-1'
let ROOT = ''
const at = (...parts: string[]) => path.join(ROOT, ...parts)
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

/** Every request in flight has answered and every message has been handled. */
async function settle() {
  for (let i = 0; i < 20; i++) {
    await tick()
    if (env.inFlight.size > 0) await Promise.allSettled(Array.from(env.inFlight))
  }
}

/** A renderer request answered by main: arguments and results cross as copies, later. */
function ipc<T>(handle: () => Promise<T>): Promise<T> {
  const call = (async () => {
    await tick()
    const result = await handle()
    await tick()
    return clone(result)
  })()
  env.inFlight.add(call)
  void call.finally(() => env.inFlight.delete(call))
  return call
}

/** The api the panel calls, answered as main's artifact service does. */
function wireApi() {
  Object.assign(env.api, {
    listArtifactsTree: vi.fn((spaceId: string) => ipc(async () => ({
      success: true, data: { workspaceRoot: ROOT, nodes: await cache.listArtifactsTree(spaceId, ROOT) },
    }))),
    loadArtifactChildren: vi.fn((spaceId: string, dirPath: string) => ipc(async () => {
      if (!fs.existsSync(dirPath)) return { success: true, data: [] }
      try {
        return { success: true, data: await cache.loadDirectoryChildren(spaceId, dirPath, ROOT) }
      } catch (error) {
        return { success: false, error: (error as Error).message }
      }
    })),
    reconcileArtifacts: vi.fn((spaceId: string) => ipc(async () => {
      await cache.reconcileLoadedDirs(spaceId, 'artifact-api')
      return { success: true }
    })),
    createArtifactFolder: vi.fn((_spaceId: string, parentPath: string, name: string) => ipc(async () => {
      const target = path.join(parentPath || ROOT, name)
      fs.mkdirSync(target)
      return { success: true, data: { path: target } }
    })),
    createArtifactFile: vi.fn((_spaceId: string, parentPath: string, name: string, content: string) => ipc(async () => {
      const target = path.join(parentPath || ROOT, name)
      fs.writeFileSync(target, content)
      return { success: true, data: { path: target } }
    })),
    renameArtifact: vi.fn((_spaceId: string, oldPath: string, newName: string) => ipc(async () => {
      fs.renameSync(oldPath, path.join(path.dirname(oldPath), newName))
      return { success: true }
    })),
    deleteArtifact: vi.fn((_spaceId: string, target: string) => ipc(async () => {
      fs.rmSync(target, { recursive: true })
      return { success: true }
    })),
    onArtifactTreeUpdate: (listener: (data: unknown) => void) => {
      env.listeners.treeUpdate.add(listener)
      return () => { env.listeners.treeUpdate.delete(listener) }
    },
    onArtifactChangedBatch: (listener: (data: unknown) => void) => {
      env.listeners.changedBatch.add(listener)
      return () => { env.listeners.changedBatch.delete(listener) }
    },
  })
}

type OsEvent = ['create' | 'update' | 'delete', string]

/**
 * The OS watcher reported these changes, one worker batch per array, and main
 * sent its next update (one flush for all of them).
 */
async function watcherReports(...batches: OsEvent[][]) {
  await watcherReportsWithoutWaiting(...batches)
  await settle()
}

/** As watcherReports, with the update delivered but requests in flight left running. */
async function watcherReportsWithoutWaiting(...batches: OsEvent[][]) {
  for (const batch of batches) {
    const events: ProcessedFsEvent[] = []
    for (const [kind, filePath] of batch) {
      const relativePath = path.relative(ROOT, filePath)
      const parentDir = path.dirname(filePath)
      if (kind === 'delete') {
        events.push({ changeType: 'unlink', filePath, relativePath, parentDir })
        continue
      }
      const artifact = await createArtifactFromPath(filePath, ROOT, SPACE, relativePath)
      if (!artifact) continue
      const changeType = kind === 'update' ? 'change' : artifact.type === 'folder' ? 'addDir' : 'add'
      const treeNode = createTreeNodeFromArtifact(artifact, relativePath.split(path.sep).length - 1)
      events.push({ changeType, filePath, relativePath, parentDir, artifact, treeNode })
    }
    env.fsEvents!(SPACE, clone(events))
  }
  cache.flushPendingBroadcasts()
  for (let i = 0; i < 5; i++) await tick()
}

function elements(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  if (Array.isArray(tree)) return tree.flatMap(elements)
  return [tree, ...[tree.props?.children].flat(Infinity).flatMap(elements)]
}

function findIn(nodes: ArtifactTreeNode[] | undefined, target: string): ArtifactTreeNode | undefined {
  for (const node of nodes ?? []) {
    if (node.path === target) return node
    const inside = findIn(node.children, target)
    if (inside) return inside
  }
  return undefined
}

/** The Files panel of SPACE, loaded; react-arborist's open state is kept here, by row id as it does. */
async function openFilesPanel() {
  const open = new Set<string>()
  const arborist = { isOpen: (id?: string) => !!id && open.has(id), deselectAll: () => {}, get: () => null }
  const runner = new Runner()
  const view = () => {
    const all = elements(runner.render(() => ArtifactTree({ spaceId: SPACE })))
    for (const element of all) {
      if (element.type?._context) env.contexts.set(element.type._context, element.props.value)
    }
    return all
  }
  const tree = () => view().find(element => element.type === Tree)
  view()
  await settle()
  tree().ref.current = arborist

  const find = (target: string) => findIn(tree().props.data, target)
  /** A NodeApi-like handle on a row, as react-arborist passes to the handlers and the row renderer. */
  const handle = (data: ArtifactTreeNode, parent: ArtifactTreeNode | null = null) => ({
    id: data.id, data, tree: arborist, isEditing: false, isSelected: false, isLeaf: data.type !== 'folder',
    parent: parent ? { id: parent.id, data: parent } : null,
    get isOpen() { return open.has(data.id) },
    open: () => { open.add(data.id) },
    close: () => { open.delete(data.id) },
    select: () => {}, deselect: () => {}, focus: () => {}, reset: () => {},
  })

  return {
    tree,
    find,
    /** What a person sees under a folder: 'closed', or the names of its rows. */
    shows(target: string): string[] | 'closed' | 'missing' {
      const node = find(target)
      if (!node) return 'missing'
      if (!open.has(node.id)) return 'closed'
      return (node.children ?? []).map(child => child.name).sort()
    },
    topLevel: () => (tree().props.data as ArtifactTreeNode[]).map(node => node.name),
    /** Click a folder's row, as a person expanding or collapsing it. */
    async click(target: string) {
      const row = new Runner().render(() => tree().props.children({ node: handle(find(target)!), style: {} }))
      elements(row).find(element => element.props?.draggable).props.onClick({ stopPropagation: () => {} })
      await settle()
    },
    /** New File / New Folder (toolbar or a folder's context menu, which opens the folder first). */
    async startCreate(type: 'file' | 'folder', inFolder?: string): Promise<ArtifactTreeNode> {
      const parent = inFolder ? find(inFolder)! : null
      if (parent) open.add(parent.id)
      const created = await tree().props.onCreate({
        parentId: parent?.id ?? null, parentNode: parent ? handle(parent) : null, index: 0, type: type === 'file' ? 'leaf' : 'internal',
      })
      await settle()
      return created
    },
    /** Type the name of the row being created (or renamed) and press Enter. */
    async submitName(row: ArtifactTreeNode, name: string, inFolder?: string) {
      const parent = inFolder ? find(inFolder)! : null
      await tree().props.onRename({ id: row.id, name, node: handle(row, parent) })
      await settle()
    },
    async create(type: 'file' | 'folder', name: string, inFolder?: string) {
      const row = await this.startCreate(type, inFolder)
      await this.submitName(row, name, inFolder)
      return row
    },
    async deleteRow(target: string) {
      const data = find(target)!
      await tree().props.onDelete({ ids: [data.id], nodes: [handle(data)] })
      await settle()
    },
    async refresh() {
      view().find(element => element.type === 'button' && element.props?.title === 'Refresh file tree').props.onClick()
      await settle()
    },
    async windowFocus() {
      env.windowListeners.get('focus')?.()
      await settle()
    },
  }
}

const listedDirs = () => env.api.loadArtifactChildren.mock.calls.map((call: unknown[]) => call[1])

beforeEach(async () => {
  vi.stubGlobal('window', {
    addEventListener: (type: string, listener: () => void) => { env.windowListeners.set(type, listener) },
    removeEventListener: (type: string) => { env.windowListeners.delete(type) },
  })
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 0))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  env.contexts.clear()
  env.listeners.treeUpdate.clear()
  env.listeners.changedBatch.clear()
  env.windowListeners.clear()
  env.inFlight.clear()
  env.dropBroadcasts = false
  env.confirm = vi.fn(async () => true)
  await cache.destroySpaceCache(SPACE)
  ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'halo-files-panel-')))
  fs.mkdirSync(at('docs'))
  fs.writeFileSync(at('docs', 'spec.md'), 'spec')
  fs.mkdirSync(at('empty'))
  fs.writeFileSync(at('readme.md'), 'readme')
  wireApi()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  fs.rmSync(ROOT, { recursive: true, force: true })
})

afterAll(async () => {
  await cache.destroySpaceCache(SPACE)
})

describe('a folder made with New Folder in the panel', () => {
  const X = () => at('协同管理台 3.0 增加搜索产品功能配置')

  it('shows the files the AI writes into it once expanded', async () => {
    const panel = await openFilesPanel()
    await panel.create('folder', '协同管理台 3.0 增加搜索产品功能配置')
    await watcherReports([['create', X()]])

    fs.writeFileSync(path.join(X(), 'spec.md'), '# spec')
    fs.writeFileSync(path.join(X(), 'review.md'), '# review')
    await watcherReports([['create', path.join(X(), 'spec.md')], ['create', path.join(X(), 'review.md')]])

    await panel.click(X())
    expect(panel.shows(X())).toEqual(['review.md', 'spec.md'])
  })

  it('is renamed, not copied, when renamed later', async () => {
    const panel = await openFilesPanel()
    await panel.create('folder', 'draft')
    await watcherReports([['create', at('draft')]])

    await panel.submitName(panel.find(at('draft'))!, 'final')

    expect(fs.readdirSync(ROOT).sort()).toEqual(['docs', 'empty', 'final', 'readme.md'])
  })

  it('is deleted to the Trash after confirmation when deleted later', async () => {
    const panel = await openFilesPanel()
    await panel.create('file', 'note.md')
    await watcherReports([['create', at('note.md')]])

    await panel.deleteRow(at('note.md'))

    expect(env.confirm).toHaveBeenCalledTimes(1)
    expect(env.api.deleteArtifact).toHaveBeenCalledWith(SPACE, at('note.md'))
    expect(fs.existsSync(at('note.md'))).toBe(false)
  })

  it('copies its path below the space folder, not a placeholder', async () => {
    const panel = await openFilesPanel()
    await panel.create('file', 'note.md', at('docs'))
    expect(panel.find(at('docs', 'note.md'))!.relativePath).toBe(path.join('docs', 'note.md'))
  })

  it('leaves no row behind when the disk refuses it', async () => {
    env.api.createArtifactFolder.mockImplementationOnce(() => ipc(async () => ({ success: false, error: 'EACCES: permission denied' })))
    const panel = await openFilesPanel()
    await panel.create('folder', 'locked')

    expect(panel.topLevel()).toEqual(['docs', 'empty', 'readme.md'])
  })
})

describe('New File in a closed folder', () => {
  it('keeps the files the folder already has', async () => {
    const panel = await openFilesPanel()
    const row = await panel.startCreate('file', at('docs'))

    expect(panel.find(at('docs'))!.children!.map(child => child.name)).toEqual(['', 'spec.md'])
    await panel.submitName(row, 'new.md', at('docs'))
    await watcherReports([['create', at('docs', 'new.md')]])

    expect(panel.shows(at('docs'))).toEqual(['new.md', 'spec.md'])
  })
})

describe('a row whose name is being typed', () => {
  it('stays while its folder gets an update', async () => {
    const panel = await openFilesPanel()
    const row = await panel.startCreate('file')

    fs.writeFileSync(at('ai.md'), 'x')
    await watcherReports([['create', at('ai.md')]])

    expect(panel.tree().props.data).toContain(row)
    expect(panel.topLevel()).toContain('ai.md')
  })
})

describe('an open folder deleted and made again by the AI', () => {
  it('shows the new files, even when both reach the panel in one update', async () => {
    const X = at('out')
    fs.mkdirSync(X)
    fs.writeFileSync(path.join(X, 'old.md'), 'old')
    const panel = await openFilesPanel()
    await panel.click(X)
    expect(panel.shows(X)).toEqual(['old.md'])

    fs.rmSync(X, { recursive: true })
    fs.mkdirSync(X)
    fs.writeFileSync(path.join(X, 'a.md'), 'a')
    fs.writeFileSync(path.join(X, 'b.md'), 'b')
    await watcherReports(
      [['delete', path.join(X, 'old.md')], ['delete', X]],
      [['create', X], ['create', path.join(X, 'a.md')], ['create', path.join(X, 'b.md')]],
    )

    expect(panel.shows(X)).toEqual(['a.md', 'b.md'])
  })
})

describe('expanding a folder while the top level changes', () => {
  it('shows the folder\'s files', async () => {
    const panel = await openFilesPanel()
    const answer = env.api.loadArtifactChildren.getMockImplementation()!
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    env.api.loadArtifactChildren.mockImplementationOnce((spaceId: string, dirPath: string) =>
      ipc(async () => { await held; return answer(spaceId, dirPath) }))

    const clicking = panel.click(at('docs'))
    await tick()
    fs.writeFileSync(at('notes.md'), 'n')
    await watcherReportsWithoutWaiting([['create', at('notes.md')]])
    expect(panel.topLevel()).toContain('notes.md')
    release()
    await clicking

    expect(panel.shows(at('docs'))).toEqual(['spec.md'])
  })
})

/** Holds the panel's next folder listing until the returned function is called. */
function holdNextListing(): () => void {
  const answer = env.api.loadArtifactChildren.getMockImplementation()!
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  env.api.loadArtifactChildren.mockImplementationOnce((spaceId: string, dirPath: string) =>
    ipc(async () => { await held; return answer(spaceId, dirPath) }))
  return release
}

describe('New File in a closed folder whose subfolder was left open', () => {
  it('lists that subfolder when a change fills the folder before its listing returns', async () => {
    fs.mkdirSync(at('docs', 'inner'))
    fs.writeFileSync(at('docs', 'inner', 'deep.md'), 'd')
    const panel = await openFilesPanel()
    await panel.click(at('docs'))
    await panel.click(at('docs', 'inner'))
    expect(panel.shows(at('docs', 'inner'))).toEqual(['deep.md'])
    await panel.click(at('docs'))

    const release = holdNextListing()
    const creating = panel.startCreate('file', at('docs'))
    await tick()
    fs.writeFileSync(at('docs', 'ai.md'), 'x')
    await watcherReportsWithoutWaiting([['create', at('docs', 'ai.md')]])
    release()
    await creating

    expect(panel.shows(at('docs', 'inner'))).toEqual(['deep.md'])
  })
})

describe('New Folder clicked twice while the folder is still being listed', () => {
  it('makes one row to name, not a second one left empty', async () => {
    const panel = await openFilesPanel()
    const release = holdNextListing()
    const first = panel.startCreate('folder', at('docs'))
    await tick()
    const second = panel.startCreate('folder', at('docs'))
    for (let i = 0; i < 5; i++) await tick()
    release()
    const [made, ignored] = await Promise.all([first, second])

    expect(made).toBeTruthy()
    expect(ignored).toBeNull()
    expect(panel.find(at('docs'))!.children!.map(child => child.name)).toEqual(['', 'spec.md'])
  })
})

describe('when the panel shows something else than the disk', () => {
  /** docs is open; a file then reaches main but main's update is lost on the way to the panel. */
  async function panelThatMissedAnUpdate() {
    const panel = await openFilesPanel()
    await panel.click(at('docs'))
    env.dropBroadcasts = true
    fs.writeFileSync(at('docs', 'new.md'), 'n')
    await watcherReports([['create', at('docs', 'new.md')]])
    env.dropBroadcasts = false
    expect(panel.shows(at('docs'))).toEqual(['spec.md'])
    return panel
  }

  it('the refresh button shows what is on disk', async () => {
    const panel = await panelThatMissedAnUpdate()
    await panel.refresh()
    expect(panel.shows(at('docs'))).toEqual(['new.md', 'spec.md'])
  })

  it('coming back to the window shows what is on disk', async () => {
    const panel = await panelThatMissedAnUpdate()
    await panel.windowFocus()
    expect(panel.shows(at('docs'))).toEqual(['new.md', 'spec.md'])
  })

  it('closing and opening an empty folder lists it again', async () => {
    const panel = await openFilesPanel()
    await panel.click(at('empty'))
    expect(panel.shows(at('empty'))).toEqual([])
    env.dropBroadcasts = true
    fs.writeFileSync(at('empty', 'late.md'), 'l')
    await watcherReports([['create', at('empty', 'late.md')]])
    env.dropBroadcasts = false

    await panel.click(at('empty'))
    await panel.click(at('empty'))
    expect(panel.shows(at('empty'))).toEqual(['late.md'])
  })
})

describe('coming back to the window when nothing changed', () => {
  it('lists only what the panel shows, re-renders nothing, and does not run again within 2 seconds', async () => {
    const panel = await openFilesPanel()
    await panel.click(at('docs'))
    const shown = panel.tree().props.data
    env.api.loadArtifactChildren.mockClear()

    await panel.windowFocus()
    expect(listedDirs().sort()).toEqual([ROOT, at('docs')].sort())
    expect(panel.tree().props.data).toBe(shown)

    env.api.loadArtifactChildren.mockClear()
    env.api.reconcileArtifacts.mockClear()
    await panel.windowFocus()
    expect(listedDirs()).toEqual([])
    expect(env.api.reconcileArtifacts).not.toHaveBeenCalled()
  })
})
