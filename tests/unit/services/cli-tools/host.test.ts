import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { generateKeyPairSync, sign } from 'crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { CliToolStore } from '../../../../src/main/services/cli-tools'
import { signedBundleBytes } from '../../../../src/main/services/cli-tools/contract/signature'
import { buildBundle, makeTempDir, nativeImage, removeTree, writePackage, type Files } from './helpers'

const ID = 'com.example.tool'

let dir: string
let root: string
let presetDir: string
let pkgs: string

type Host = typeof import('../../../../src/main/services/cli-tools/host')

/** A fresh module instance stands for a fresh app process. */
async function startHost(options: { presetDir?: string | null } = {}): Promise<Host> {
  vi.resetModules()
  const host = await import('../../../../src/main/services/cli-tools/host')
  host.initCliTools({
    root,
    runtimePath: process.execPath,
    presetDir: options.presetDir === undefined ? presetDir : options.presetDir,
  })
  return host
}

function directStore(): CliToolStore {
  return new CliToolStore({
    root,
    runtimePath: process.execPath,
    runtimeNodeVersion: process.versions.node,
    log: { log: () => undefined, error: () => undefined },
  })
}

function preset(version: string): string {
  const file = writePackage(pkgs, { version })
  const target = join(presetDir, `tool-${version}.hcli`)
  writeFileSync(target, readFileSync(file))
  return target
}

beforeEach(() => {
  dir = makeTempDir()
  root = join(dir, 'cli')
  presetDir = join(dir, 'preset')
  pkgs = join(dir, 'pkgs')
  mkdirSync(presetDir)
  mkdirSync(pkgs)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  removeTree(dir)
})

const launcherOf = (command = 'tool', id = ID) => join(root, 'tools', id, 'bin', process.platform === 'win32' ? `${command}.cmd` : command)

describe('cli-tools host: launchers and skills', () => {
  it('imports a bundled tool when prepared and gives it launchers at a fixed path', async () => {
    preset('1.0.0')
    const host = await startHost()
    await host.prepareCliTools()
    expect(existsSync(launcherOf())).toBe(true)
    const state = await directStore().readState()
    expect(state.tools[ID]).toMatchObject({ current: '1.0.0', installId: expect.stringMatching(/^[0-9a-f]{6}$/) })
    expect(state.tools[ID].versions['1.0.0'].source).toBe('preset')
    expect(existsSync(join(root, 'preset-stamp.json'))).toBe(true)
    expect(existsSync(join(root, 'views'))).toBe(false)
    expect(existsSync(join(root, 'locks'))).toBe(false)
  })

  it('keeps the launcher path across versions and writes no launcher without a runtime', async () => {
    preset('1.0.0')
    const host = await startHost()
    await host.prepareCliTools()
    await directStore().importPackage(writePackage(pkgs, { version: '2.0.0' }), { source: 'catalog' })
    expect(readFileSync(launcherOf(), 'utf-8')).toContain('2.0.0-')

    removeTree(root)
    vi.resetModules()
    const missing = await import('../../../../src/main/services/cli-tools/host')
    missing.initCliTools({ root, runtimePath: join(dir, 'missing-runtime'), presetDir })
    await missing.prepareCliTools()
    expect(existsSync(join(root, 'tools'))).toBe(false)
  })

  it('lists organization tools whose skill is installed, and drops them with their launchers', async () => {
    preset('1.0.0')
    const host = await startHost()
    await host.prepareCliTools()
    expect(host.peekOrganizationTools()).toEqual([])
    const { installId } = (await directStore().readInstallRecord(ID))!
    const skill = { name: 'halo-tool-com-example-tool', path: join(dir, 'skills', 'SKILL.md') }
    await host.recordCliToolSkill(ID, installId, skill)
    expect(host.peekOrganizationTools()).toEqual([{ toolId: ID, name: ID, skillName: skill.name }])
    expect((await directStore().readInstallRecord(ID))?.skill).toEqual(skill)

    await directStore().importPackage(writePackage(pkgs, { id: 'com.example.mine', commands: [{ name: 'mine', entry: 'bin/tool.js' }] }), { source: 'user-import' })
    const mine = (await directStore().readInstallRecord('com.example.mine'))!
    await host.recordCliToolSkill('com.example.mine', mine.installId, { name: 'mine-x', path: join(dir, 'mine') })
    expect(host.peekOrganizationTools().map(tool => tool.toolId)).toEqual([ID])
    expect(host.isCliToolUsable(ID)).toBe(true)
    expect(host.isCliToolUsable('com.example.mine')).toBe(true)

    await host.setCliToolDisabled(ID, true)
    await vi.waitFor(() => expect(host.peekOrganizationTools()).toEqual([]))
    expect(host.isCliToolUsable(ID)).toBe(false)
    expect(existsSync(launcherOf())).toBe(false)
  })

  it('says when the usable tools are known: after preparing, after finding nothing to prepare, and after a failed preparation, which keeps the last state\'s tools', async () => {
    preset('1.0.0')
    await (await startHost()).prepareCliTools()

    const failing = await startHost()
    expect(failing.isCliToolSnapshotPrepared()).toBe(false)
    expect(failing.isCliToolUsable(ID)).toBe(false)
    vi.spyOn(CliToolStore.prototype, 'syncLaunchers').mockRejectedValueOnce(new Error('disk full'))
    await failing.prepareCliTools()
    expect(failing.isCliToolSnapshotPrepared()).toBe(true)
    expect(failing.isCliToolUsable(ID)).toBe(true)

    removeTree(root)
    const empty = await startHost({ presetDir: null })
    await empty.prepareCliTools()
    expect(empty.isCliToolSnapshotPrepared()).toBe(true)
    expect(existsSync(root)).toBe(false)

    vi.resetModules()
    const uninitialized = await import('../../../../src/main/services/cli-tools/host')
    await uninitialized.prepareCliTools()
    expect(uninitialized.isCliToolSnapshotPrepared()).toBe(true)
  })
})

describe('cli-tools host: bundled tools across launches', () => {
  it('upgrades a bundled version without letting an older build roll back the live catalog', async () => {
    preset('1.0.0')
    await (await startHost()).prepareCliTools()
    rmPreset()
    preset('1.1.0')
    await (await startHost()).prepareCliTools()
    expect((await directStore().readState()).tools[ID].current).toBe('1.1.0')

    await directStore().importPackage(writePackage(pkgs, { version: '3.0.0' }), { source: 'catalog' })
    rmPreset()
    preset('2.0.0')
    await (await startHost()).prepareCliTools()
    const tool = (await directStore().readState()).tools[ID]
    expect(tool.current).toBe('3.0.0')
    expect(Object.keys(tool.versions).sort()).toEqual(['1.0.0', '1.1.0', '2.0.0', '3.0.0'])
  })

  it('retries a failed bundled package on the next launch and skips an unchanged directory', async () => {
    preset('1.0.0')
    writeFileSync(join(presetDir, 'broken.hcli'), 'not a zip')
    await (await startHost()).prepareCliTools()
    expect(existsSync(join(root, 'preset-stamp.json'))).toBe(false)
    expect((await directStore().readState()).tools[ID].current).toBe('1.0.0')

    rmPreset('broken.hcli')
    await (await startHost()).prepareCliTools()
    const stamp = readFileSync(join(root, 'preset-stamp.json'), 'utf-8')
    expect(JSON.parse(stamp).files).toHaveLength(1)

    const importSpy = vi.spyOn(CliToolStore.prototype, 'importPackage')
    await (await startHost()).prepareCliTools()
    expect(importSpy).not.toHaveBeenCalled()
  })

  it('decides activation from the version that was current before the import', async () => {
    const host = await startHost({ presetDir: null })
    const tool = (current: string | null, source: string, autoInstall = false) => ({
      tools: { [ID]: { current, revoked: false, versions: current ? { [current]: { source } } : {}, ...(autoInstall ? { autoInstall: true } : {}) } },
    }) as never
    expect(host.shouldActivatePreset({ tools: {} } as never, ID, '1.0.0')).toBe(true)
    expect(host.shouldActivatePreset(tool(null, 'preset'), ID, '1.0.0')).toBe(true)
    expect(host.shouldActivatePreset(tool('1.0.0', 'preset'), ID, '1.1.0')).toBe(true)
    expect(host.shouldActivatePreset(tool('1.0.0', 'user-import'), ID, '2.0.0')).toBe(false)
    expect(host.shouldActivatePreset(tool('1.0.0', 'catalog'), ID, '2.0.0')).toBe(false)
    // A newer installer overtakes an older delivered version, never a newer one.
    expect(host.shouldActivatePreset(tool('1.0.0', 'catalog', true), ID, '2.0.0')).toBe(true)
    expect(host.shouldActivatePreset(tool('3.0.0', 'catalog', true), ID, '2.0.0')).toBe(false)
  })
})

describe('cli-tools host: bundles shipped with the build', () => {
  function shipBundle(version: string, revision: number, skill: Files | null, options: { revoked?: boolean; listed?: boolean } = {}) {
    const { bytes, ref } = buildBundle({ hcli: writePackage(pkgs, { version }), revision, skill })
    writeFileSync(join(presetDir, `${ID}-${version}-r${revision}.zip`), bytes)
    const versions = options.listed === false ? [] : [{ version, bundle: { revision, sha256: ref.sha256, size: ref.size, url: '/x' } }]
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({
      schema: 'halo.cli.catalog/2', generatedAt: 'now',
      tools: [{ id: ID, source: 'builtin', revoked: options.revoked === true, latest: version, versions }],
    }))
  }

  it('imports a bundle the build catalog names, with its skill', async () => {
    shipBundle('1.0.0', 3, { 'SKILL.md': '---\ndescription: Bundled.\n---\nBundled text.\n' })
    await (await startHost()).prepareCliTools()
    const record = (await directStore().readState()).tools[ID].versions['1.0.0']
    expect(record).toMatchObject({ source: 'preset', bundle: { revision: 3 }, skill: { files: 1 } })
    const skill = await (await directStore().readCurrentToolSkills()).skills[0].describe()
    expect(skill.body).toContain('Bundled text.')
  })

  it('gives an earlier build\'s copy of the same version its skill without reinstalling it', async () => {
    const file = writePackage(pkgs, { version: '1.0.0' })
    writeFileSync(join(presetDir, 'tool-1.0.0.hcli'), readFileSync(file))
    await (await startHost()).prepareCliTools()
    const before = (await directStore().readState()).tools[ID].versions['1.0.0']
    expect(before.bundle).toBeUndefined()

    rmPreset()
    const { bytes, ref } = buildBundle({ hcli: file, revision: 2, skill: { 'SKILL.md': 'From the bundle.\n' } })
    writeFileSync(join(presetDir, `${ID}-1.0.0-r2.zip`), bytes)
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({
      schema: 'halo.cli.catalog/2', generatedAt: 'now',
      tools: [{ id: ID, source: 'builtin', revoked: false, latest: '1.0.0', versions: [{ version: '1.0.0', bundle: { revision: 2, sha256: ref.sha256, size: ref.size } }] }],
    }))
    await (await startHost()).prepareCliTools()
    const after = (await directStore().readState()).tools[ID].versions['1.0.0']
    expect(after).toMatchObject({ dir: before.dir, importedAt: before.importedAt, bundle: { revision: 2 }, skill: { files: 1 } })
  })

  it('refuses a bundle the build catalog does not name or revokes, and retries at the next launch', async () => {
    shipBundle('1.0.0', 1, null, { listed: false })
    await (await startHost()).prepareCliTools()
    expect((await directStore().readState()).tools[ID]).toBeUndefined()
    expect(existsSync(join(root, 'preset-stamp.json'))).toBe(false)

    rmPreset()
    shipBundle('1.0.0', 1, null, { revoked: true })
    await (await startHost()).prepareCliTools()
    expect((await directStore().readState()).tools[ID]).toBeUndefined()
  })
})

describe('cli-tools host: preparation progress', () => {
  it('names each bundled tool while it waits and installs, clears it once settled, and the overview does not wait', async () => {
    const { bytes, ref } = buildBundle({ hcli: writePackage(pkgs, { version: '1.0.0' }), revision: 1, skill: null })
    writeFileSync(join(presetDir, `${ID}-1.0.0-r1.zip`), bytes)
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({
      schema: 'halo.cli.catalog/2', generatedAt: 'now',
      tools: [{ id: ID, source: 'builtin', revoked: false, latest: '1.0.0', versions: [{ version: '1.0.0', bundle: { ...ref, url: '/x' } }] }],
    }))
    const host = await startHost()
    const seen: unknown[] = []
    host.onDidChangePreparation(() => seen.push(host.peekCliToolPreparation()))

    const early = await host.getCliToolsOverview()
    expect(early.preparation).toBeDefined()
    await host.prepareCliTools()
    expect(seen).toEqual([{ pending: { [ID]: 'waiting' } }, { pending: { [ID]: 'installing' } }, { pending: {} }, null])
    expect(host.peekCliToolPreparation()).toBeNull()
    const settled = await host.getCliToolsOverview()
    expect(settled.preparation).toBeUndefined()
    expect(settled.tools.map(tool => tool.id)).toEqual([ID])

    // A later launch with nothing to set up settles without naming any tool.
    const next = await startHost()
    const later: unknown[] = []
    next.onDidChangePreparation(() => later.push(next.peekCliToolPreparation()))
    await next.prepareCliTools()
    expect(later).toEqual([null])
  })
  it('reads the installed guide while preparation is blocked but does not mutate the tool', async () => {
    const guided = writePackage(pkgs, {
      manifest: { guide: 'guide/README.md' }, extra: { 'guide/README.md': 'Existing guide' },
    })
    await directStore().importPackage(guided, { source: 'user-import' })
    const host = await startHost()
    const { CliToolStore: HostStore } = await import('../../../../src/main/services/cli-tools/store')
    let release!: (value: number) => void
    vi.spyOn(HostStore.prototype, 'collectPendingCleanup').mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const mutation = host.setCliToolDisabled(ID, true)
    try {
      const guide = host.readCliToolGuide(ID)
      await expect(guide).resolves.toEqual({ guide: 'Existing guide', truncated: false })
      expect(host.isCliToolSnapshotPrepared()).toBe(false)
      expect((await directStore().readState()).tools[ID].disabled).toBeFalsy()
    } finally {
      release(0)
      await mutation
    }
    expect((await directStore().readState()).tools[ID].disabled).toBe(true)
  })

  it('keeps a tool pending until all of its bundled versions have finished', async () => {
    const versions = ['1.0.0', '2.0.0'].map(version => {
      const { ref, bytes } = buildBundle({ hcli: writePackage(pkgs, { version }), revision: 1, skill: null })
      writeFileSync(join(presetDir, `${ID}-${version}-r1.zip`), bytes)
      return { version, bundle: ref }
    })
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({
      schema: 'halo.cli.catalog/2', tools: [{ id: ID, source: 'builtin', revoked: false, versions }],
    }))
    const host = await startHost()
    const steps: unknown[] = []
    host.onDidChangePreparation(() => steps.push(host.peekCliToolPreparation()?.pending[ID]))
    await host.prepareCliTools()
    expect(steps).toEqual(['waiting', 'installing', 'waiting', 'installing', undefined, undefined])
  })

  it('queues all bundled tools with one change', async () => {
    const other = 'com.example.other'
    const one = buildBundle({ hcli: writePackage(pkgs, { version: '1.0.0' }), revision: 1, skill: null })
    const two = buildBundle({ hcli: writePackage(pkgs, { id: other, version: '1.0.0' }), revision: 1, skill: null })
    writeFileSync(join(presetDir, `${ID}-1.0.0-r1.zip`), one.bytes)
    writeFileSync(join(presetDir, `${other}-1.0.0-r1.zip`), two.bytes)
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({
      schema: 'halo.cli.catalog/2', generatedAt: 'now',
      tools: [ID, other].map((id, i) => ({
        id, source: 'builtin', revoked: false, latest: '1.0.0',
        versions: [{ version: '1.0.0', bundle: { ...[one, two][i].ref, url: '/x' } }],
      })),
    }))
    const host = await startHost()
    const seen: unknown[] = []
    host.onDidChangePreparation(() => seen.push(host.peekCliToolPreparation()))
    await host.prepareCliTools()
    expect(seen[0]).toEqual({ pending: { [ID]: 'waiting', [other]: 'waiting' } })
    expect(seen).toHaveLength(6)
  })

  it('lists only tools with no installed version, by the build\'s display name, while a newer build updates an installed one', async () => {
    const other = 'com.example.other'
    await directStore().importPackage(writePackage(pkgs, { version: '1.0.0' }), { source: 'preset' })
    const update = buildBundle({ hcli: writePackage(pkgs, { version: '2.0.0' }), revision: 1, skill: null })
    const arriving = buildBundle({ hcli: writePackage(pkgs, { id: other, version: '1.0.0' }), revision: 1, skill: null })
    writeFileSync(join(presetDir, `${ID}-2.0.0-r1.zip`), update.bytes)
    writeFileSync(join(presetDir, `${other}-1.0.0-r1.zip`), arriving.bytes)
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({
      schema: 'halo.cli.catalog/2', generatedAt: 'now',
      tools: [
        { id: ID, displayName: 'Example Tool', source: 'builtin', revoked: false, versions: [{ version: '2.0.0', bundle: { ...update.ref, url: '/x' } }] },
        { id: other, displayName: 'Other Tool', source: 'builtin', revoked: false, versions: [{ version: '1.0.0', bundle: { ...arriving.ref, url: '/x' } }] },
      ],
    }))
    const host = await startHost()
    const seen: unknown[] = []
    host.onDidChangePreparation(() => seen.push(host.peekCliToolPreparation()))
    await host.prepareCliTools()
    expect(seen).toEqual([
      { pending: { [other]: 'waiting' }, names: { [other]: 'Other Tool' } },
      { pending: { [other]: 'installing' }, names: { [other]: 'Other Tool' } },
      { pending: {} },
      null,
    ])
    const tools = (await directStore().readState()).tools
    expect(tools[ID].current).toBe('2.0.0')
    expect(tools[other].current).toBe('1.0.0')
  })

  it('lists no revoked tool, and imports a tool whose display name the build gives badly', async () => {
    const other = 'com.example.other'
    const revoked = buildBundle({ hcli: writePackage(pkgs, { version: '1.0.0' }), revision: 1, skill: null })
    const unnamed = buildBundle({ hcli: writePackage(pkgs, { id: other, version: '1.0.0' }), revision: 1, skill: null })
    writeFileSync(join(presetDir, `${ID}-1.0.0-r1.zip`), revoked.bytes)
    writeFileSync(join(presetDir, `${other}-1.0.0-r1.zip`), unnamed.bytes)
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({
      schema: 'halo.cli.catalog/2', generatedAt: 'now',
      tools: [
        { id: ID, source: 'builtin', revoked: true, versions: [{ version: '1.0.0', bundle: { ...revoked.ref, url: '/x' } }] },
        { id: other, displayName: 42, source: 'builtin', revoked: false, versions: [{ version: '1.0.0', bundle: { ...unnamed.ref, url: '/x' } }] },
      ],
    }))
    const host = await startHost()
    const seen: unknown[] = []
    host.onDidChangePreparation(() => seen.push(host.peekCliToolPreparation()))
    await host.prepareCliTools()
    expect(seen[0]).toEqual({ pending: { [other]: 'waiting' } })
    const tools = (await directStore().readState()).tools
    expect(tools[ID]).toBeUndefined()
    expect(tools[other].current).toBe('1.0.0')
  })
})

describe('cli-tools host: a bundle the version already took', () => {
  function shipBundle(bytes: Uint8Array, ref: { version: string; revision: number; sha256: string; size: number }) {
    rmPreset()
    writeFileSync(join(presetDir, `${ID}-${ref.version}-r${ref.revision}.zip`), bytes)
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({
      schema: 'halo.cli.catalog/2', generatedAt: 'now',
      tools: [{ id: ID, source: 'builtin', revoked: false, latest: ref.version, versions: [{ version: ref.version, bundle: { ...ref, url: '/x' } }] }],
    }))
  }

  /** A reinstalled build: the same files with new modification times. */
  function touchPresets() {
    const later = new Date(Date.now() + 60_000)
    for (const name of readdirSync(presetDir)) utimesSync(join(presetDir, name), later, later)
  }

  const importLogs = () => vi.mocked(console.log).mock.calls
    .map(call => call[0])
    .filter(message => message === '[CliTools] Imported package' || message === '[CliTools] Import matched an installed version')

  async function installed() {
    const file = writePackage(pkgs, { version: '1.0.0' })
    const built = buildBundle({ hcli: file, revision: 2 })
    shipBundle(built.bytes, built.ref)
    await (await startHost()).prepareCliTools()
    expect(importLogs()).toEqual(['[CliTools] Imported package'])
    expect(vi.mocked(console.log)).toHaveBeenCalledWith('[CliTools] Imported package', expect.objectContaining({
      stages: expect.objectContaining({ extract: expect.any(Number), publish: expect.any(Number), state: expect.any(Number) }),
    }))
    vi.mocked(console.log).mockClear()
    return { file, ...built, record: (await directStore().readState()).tools[ID].versions['1.0.0'] }
  }

  it('is not extracted again after a reinstall, and the stamp is renewed', async () => {
    const { record } = await installed()
    touchPresets()
    const stampBefore = readFileSync(join(root, 'preset-stamp.json'), 'utf-8')
    await (await startHost()).prepareCliTools()
    expect(importLogs()).toEqual([])
    expect((await directStore().readState()).tools[ID].versions['1.0.0']).toEqual(record)
    expect(readFileSync(join(root, 'preset-stamp.json'), 'utf-8')).not.toBe(stampBefore)
    expect(existsSync(launcherOf())).toBe(true)
  })

  it('is imported when the installed files are gone', async () => {
    const { record } = await installed()
    removeTree(join(root, 'skills', record.skill!.sha256))
    touchPresets()
    await (await startHost()).prepareCliTools()
    expect(importLogs()).toEqual(['[CliTools] Import matched an installed version'])
    expect(existsSync(join(root, 'skills', record.skill!.sha256))).toBe(true)

    vi.mocked(console.log).mockClear()
    removeTree(join(root, ...record.dir.split('/')))
    touchPresets()
    await (await startHost()).prepareCliTools()
    expect(importLogs()).toEqual(['[CliTools] Import matched an installed version'])
  })

  it('is imported when the stored skill no longer matches, which repairs it', async () => {
    const { record } = await installed()
    const skillDir = join(root, 'skills', record.skill!.sha256)
    chmodSync(skillDir, 0o755)
    chmodSync(join(skillDir, 'SKILL.md'), 0o644)
    writeFileSync(join(skillDir, 'SKILL.md'), 'Changed on disk.\n')
    touchPresets()
    await (await startHost()).prepareCliTools()
    expect(importLogs()).toEqual(['[CliTools] Import matched an installed version'])
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf-8')).not.toBe('Changed on disk.\n')
  })

  it('is imported when the build ships another bundle of the same version', async () => {
    const { file } = await installed()
    const next = buildBundle({ hcli: file, revision: 3, skill: { 'SKILL.md': 'Revised.\n' } })
    shipBundle(next.bytes, next.ref)
    await (await startHost()).prepareCliTools()
    expect(importLogs()).toEqual(['[CliTools] Import matched an installed version'])
    expect((await directStore().readState()).tools[ID].versions['1.0.0'].bundle).toEqual({ revision: 3, sha256: next.ref.sha256 })
  })

  it('does not let a stale preset roll back an installed skill revision', async () => {
    const { file, record } = await installed()
    const older = buildBundle({ hcli: file, revision: 1, skill: { 'SKILL.md': 'Earlier guide' } })
    shipBundle(older.bytes, older.ref)
    await (await startHost()).prepareCliTools()
    expect((await directStore().readState()).tools[ID].versions['1.0.0']).toEqual(record)
  })

  it('is still verified first: a bundle no longer trusted is refused', async () => {
    const trusted = signingKey('trusted')
    const signed = buildBundle({ hcli: writePackage(pkgs, { version: '1.0.0' }), sign: trusted.sign })
    shipBundle(signed.bytes, signed.ref)
    writeFileSync(join(presetDir, 'trusted-keys.json'), JSON.stringify({ schema: 'halo.cli.trust/1', keys: [trusted.entry] }))
    await (await startHost()).prepareCliTools()
    const before = await directStore().readState()
    expect(before.tools[ID].versions['1.0.0'].bundle?.sha256).toBe(signed.ref.sha256)

    writeFileSync(join(presetDir, 'trusted-keys.json'), JSON.stringify({ schema: 'halo.cli.trust/1', keys: [signingKey('other').entry] }))
    await (await startHost()).prepareCliTools()
    expect(vi.mocked(console.error)).toHaveBeenCalledWith(
      '[CliTools] Bundled tool not imported; the installed versions are unchanged',
      expect.objectContaining({ code: expect.stringMatching(/^SIGNATURE_/) }),
    )
    expect(await directStore().readState()).toEqual(before)
  })

  it('is installed again from the catalog when another version is current', async () => {
    preset('1.0.0')
    const host = await startHost()
    const { bytes, ref } = buildBundle({ hcli: writePackage(pkgs, { version: '1.1.0' }), revision: 4 })
    await host.installCatalogBundle(bytes, ref)
    await host.setCliToolCurrent(ID, '1.0.0')
    expect((await host.installCatalogBundle(bytes, ref)).current).toBe('1.1.0')
    expect((await host.readCliToolState())!.tools[ID].current).toBe('1.1.0')
  })
})

function signingKey(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    entry: { keyId, alg: 'ed25519', publicKey: Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url').toString('base64') },
    sign: (bundleJson: Uint8Array) => ({ alg: 'ed25519', keyId, value: sign(null, signedBundleBytes(bundleJson), privateKey).toString('base64') }),
  }
}

describe('cli-tools host: platform-specific catalog deliveries', () => {
  const nativePlatform = `${process.platform}-${process.arch}`
  const entry = process.platform === 'win32' ? 'bin/tool.exe' : 'bin/tool'
  const key = signingKey('partner')
  const nativeManifest = { runtime: { kind: 'binary' }, platforms: [nativePlatform] }
  const trust = JSON.stringify({ schema: 'halo.cli.trust/1', keys: [key.entry] })

  function binary(payload: Files, manifest: Record<string, unknown> = {}) {
    return writePackage(pkgs, { commands: [{ name: 'tool', entry }], payload, manifest: { ...nativeManifest, ...manifest } })
  }

  it('rechecks signatures and local executable integrity without extracting an identical archive for a skill revision', async () => {
    const host = await startHost()
    const archive = await import('../../../../src/main/services/cli-tools/contract/archive')
    const extract = vi.spyOn(archive, 'extractPackageArchive')
    writeFileSync(join(presetDir, 'trusted-keys.json'), trust)
    const image = nativeImage(process.platform, process.arch === 'arm64')
    const hcli = binary({ [entry]: image })
    const first = buildBundle({ hcli, sign: key.sign })
    await host.installCatalogBundle(first.bytes, { ...first.ref, nativePlatform })
    expect(extract).toHaveBeenCalledTimes(1)
    const before = (await host.readCliToolState())!.tools[ID]
    const second = buildBundle({ hcli, sign: key.sign, revision: 2, skill: { 'SKILL.md': 'Revised instructions' } })
    const revise = (bundle = second) => host.realignCatalogBundle(bundle.bytes, { ...bundle.ref, nativePlatform }, before)
    await expect(revise(buildBundle({ hcli, revision: 2 }))).rejects.toMatchObject({ code: 'SIGNATURE_MISSING' })
    expect(await revise()).toBe(true)
    expect((await host.readCliToolGuide(ID)).guide).toBe('Revised instructions')
    const after = (await host.readCliToolState())!.tools[ID]
    const record = after.versions['1.0.0']
    expect(record.importedAt).toBe(before.versions['1.0.0'].importedAt)
    expect(record.bundle?.revision).toBe(2)
    const path = join(root, record.dir, 'payload', entry)
    chmodSync(path, 0o755)
    image[image.length - 1] ^= 1
    writeFileSync(path, image)
    const third = buildBundle({ hcli, sign: key.sign, revision: 3 })
    await expect(host.realignCatalogBundle(third.bytes, { ...third.ref, nativePlatform }, after)).rejects.toMatchObject({ code: 'DIGEST_MISMATCH' })
    expect((await host.readCliToolState())!.tools[ID]).toEqual(after)
    expect(extract).toHaveBeenCalledTimes(1)
  })

  it('accepts an intact native catalog delivery without keys but never trusts a changed archive', async () => {
    const host = await startHost()
    const hcli = binary({ [entry]: nativeImage(process.platform, process.arch === 'arm64') })
    const { ref, bytes } = buildBundle({ hcli })
    const damaged = bytes.slice()
    damaged[0] ^= 1
    await expect(host.installCatalogBundle(damaged, { ...ref, nativePlatform })).rejects.toMatchObject({ code: 'DIGEST_MISMATCH' })
    expect((await host.installCatalogBundle(bytes, { ...ref, nativePlatform })).installed).toBe(true)
    writeFileSync(join(presetDir, 'trusted-keys.json'), JSON.stringify({ schema: 'halo.cli.trust/1', keys: [] }))
    expect((await host.installCatalogBundle(bytes, { ...ref, nativePlatform })).installed).toBe(false)
  })

  it('enforces the build trust file for native deliveries and never allows direct imports', async () => {
    const host = await startHost()
    const hcli = binary({ [entry]: nativeImage(process.platform, process.arch === 'arm64') })
    const signed = buildBundle({ hcli, sign: key.sign })
    const install = (bundle = signed) => host.installCatalogBundle(bundle.bytes, { ...bundle.ref, nativePlatform })
    const file = join(presetDir, 'trusted-keys.json')
    writeFileSync(file, '{')
    await expect(install()).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' })
    writeFileSync(file, trust)
    await expect(install(buildBundle({ hcli }))).rejects.toMatchObject({ code: 'SIGNATURE_MISSING' })
    await expect(install(buildBundle({ hcli, sign: signingKey('partner').sign }))).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' })
    await expect(host.installCatalogBundle(signed.bytes, signed.ref)).rejects.toMatchObject({ code: 'RUNTIME_KIND_UNSUPPORTED' })
    await expect(host.previewUserPackage(hcli)).rejects.toMatchObject({ code: 'RUNTIME_KIND_UNSUPPORTED' })
    for (const source of ['preset', 'catalog', 'user-import'] as const) {
      await expect(directStore().importPackage(hcli, {
        source, bundle: { revision: 1, sha256: signed.ref.sha256, skill: null },
      })).rejects.toMatchObject({ code: 'RUNTIME_KIND_UNSUPPORTED' })
    }
    expect((await host.readCliToolState())!.tools).toEqual({})
  })

  it('rejects signed scripts, extra files, incorrect platform, wrong layout and JS substitution without changing the current tool', async () => {
    const host = await startHost()
    writeFileSync(join(presetDir, 'trusted-keys.json'), trust)
    const js = buildBundle({ hcli: writePackage(pkgs, { version: '0.9.0' }), sign: key.sign })
    await host.installCatalogBundle(js.bytes, js.ref)
    const before = await host.readCliToolState()
    const payload = { [entry]: '#!/bin/sh\necho rejected\n'.repeat(10) }
    for (const [hcli, code] of [
      [binary(payload), 'PACKAGE_INVALID'],
      [binary({ ...payload, extra: 'unexpected' }), 'PACKAGE_INVALID'],
      [binary(payload, { platforms: ['any'] }), 'PLATFORM_UNSUPPORTED'],
      [binary(payload, { platforms: [nativePlatform, 'linux-x64'] }), 'PLATFORM_UNSUPPORTED'],
      [binary(payload, { commands: [{ name: 'different', entry }] }), 'MANIFEST_INVALID'],
      [binary(payload, { runtime: { kind: 'binary', minNode: '18' } }), 'MANIFEST_INVALID'],
      [writePackage(pkgs), 'MANIFEST_INVALID'],
    ]) {
      const { bytes, ref } = buildBundle({ hcli, sign: key.sign })
      await expect(host.installCatalogBundle(bytes, { ...ref, nativePlatform })).rejects.toMatchObject({ code })
    }
    expect(await host.readCliToolState()).toEqual(before)
    expect(readdirSync(join(root, 'downloads'))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('executes a signed native program directly and retires it with the skill and launchers', async () => {
    const host = await startHost()
    writeFileSync(join(presetDir, 'trusted-keys.json'), trust)
    const program = join(dir, 'echo')
    if (process.platform === 'darwin') {
      execFileSync('/usr/bin/clang', ['-x', 'c', '-', '-arch', process.arch === 'arm64' ? 'arm64' : 'x86_64', '-o', program], {
        input: '#include <stdio.h>\nint main(int n,char **v){for(int i=1;i<n;i++)printf("%s%s",v[i],i+1<n?" ":"\\n");return 0;}\n',
      })
    }
    const image = readFileSync(process.platform === 'darwin' ? program : '/bin/echo')
    const hcli = binary({ [entry]: image })
    const { bytes, ref } = buildBundle({ hcli, sign: key.sign })
    const install = () => host.installCatalogBundle(bytes, { ...ref, nativePlatform })
    expect((await install()).installed).toBe(true)
    const record = (await host.readCliToolState())!.tools[ID].versions['1.0.0']
    const executable = join(root, record.dir, 'payload', entry)
    const disk = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'))
    expect(disk.tools[ID].versions['1.0.0']).toMatchObject({ commands: [], nativeCommand: 'tool' })
    expect(statSync(executable).mode & 0o777).toBe(0o555)
    expect(readFileSync(launcherOf(), 'utf8')).not.toContain('ELECTRON_RUN_AS_NODE')
    const args = ['hello world', '$HOME', 'x;y']
    expect(execFileSync(launcherOf(), args, { encoding: 'utf8' })).toBe(`${args.join(' ')}\n`)
    const skill = await (await directStore().readCurrentToolSkills()).skills[0].describe()
    expect(skill.dependsOn).toEqual([launcherOf(), executable])
    expect(skill.body).toContain(launcherOf())
    expect((await install()).installed).toBe(false)
    await expect(host.installCatalogBundle(bytes, ref)).rejects.toMatchObject({ code: 'RUNTIME_KIND_UNSUPPORTED' })
    const next = buildBundle({ hcli: binary({ [entry]: image }, { version: '1.1.0' }), sign: key.sign })
    await host.installCatalogBundle(next.bytes, { ...next.ref, nativePlatform })
    expect(readFileSync(launcherOf(), 'utf8')).toContain('1.1.0-')
    expect(readFileSync(launcherOf(), 'utf8')).not.toContain(executable)
    await host.setCliToolCurrent(ID, '1.0.0')
    expect(readFileSync(launcherOf(), 'utf8')).toContain(executable)
    await host.setCliToolDisabled(ID, true)
    expect(existsSync(launcherOf())).toBe(false)
    const restarted = await startHost()
    await restarted.prepareCliTools()
    expect(existsSync(launcherOf())).toBe(false)
    await restarted.setCliToolDisabled(ID, false)
    expect(existsSync(launcherOf())).toBe(true)
    await restarted.applyCatalogRevocations({ [ID]: true })
    expect(existsSync(launcherOf())).toBe(false)
    await restarted.applyCatalogRevocations({ [ID]: false })
    expect(await restarted.removeCliTool(ID)).toEqual({ deferred: 1 })
    expect((await directStore().readCurrentToolSkills()).skills).toEqual([])
    expect(existsSync(launcherOf())).toBe(false)
    expect(existsSync(executable)).toBe(true)
    await (await startHost()).prepareCliTools()
    expect(existsSync(executable)).toBe(false)
  })
})

describe('cli-tools host: administrator catalog', () => {
  it('reports no state and refuses an install before the host is initialized', async () => {
    vi.resetModules()
    const bare = await import('../../../../src/main/services/cli-tools/host')
    expect(await bare.readCliToolState()).toBeNull()
    expect(await bare.applyCatalogRevocations({ [ID]: true })).toEqual([])
    const { bytes, ref } = buildBundle({ hcli: writePackage(pkgs, { version: '1.0.0' }) })
    await expect(bare.installCatalogBundle(bytes, ref)).rejects.toMatchObject({ code: 'RUNTIME_MISSING' })
  })

  it('installs a verified bundle as the current version over a bundled one', async () => {
    preset('1.0.0')
    const host = await startHost()
    const { bytes, ref } = buildBundle({ hcli: writePackage(pkgs, { version: '1.1.0' }), revision: 4 })
    const result = await host.installCatalogBundle(bytes, ref)
    expect(result).toMatchObject({ id: ID, version: '1.1.0' })

    const state = await host.readCliToolState()
    expect(state!.tools[ID].current).toBe('1.1.0')
    expect(state!.tools[ID].versions['1.1.0']).toMatchObject({ source: 'catalog', bundle: { revision: 4, sha256: ref.sha256 } })
    expect(state!.tools[ID].versions['1.0.0']).toBeTruthy()
    expect(readdirSync(join(root, 'downloads'))).toEqual([])
  })

  it('keeps a reused automatic copy when an explicit installation takes ownership', async () => {
    const host = await startHost()
    const builds = ['1.0.0', '2.0.0', '3.0.0', '4.0.0'].map(version => buildBundle({ hcli: writePackage(pkgs, { version }) }))
    await host.installCatalogBundle(builds[0].bytes, builds[0].ref)
    for (const build of builds.slice(1)) {
      const before = (await host.readCliToolState())!.tools[ID]
      expect(await host.realignCatalogBundle(build.bytes, build.ref, before)).toBe(true)
      if (build === builds[1]) await host.installCatalogBundle(build.bytes, build.ref)
    }
    const { versions } = (await host.readCliToolState())!.tools[ID]
    expect(versions['2.0.0'].autoCached).toBeUndefined()
    expect(versions['3.0.0'].autoCached).toBe(true)
    expect(versions['4.0.0'].autoCached).toBe(true)
  })

  it('leaves the installed versions untouched when the bundle differs from the catalog', async () => {
    preset('1.0.0')
    const host = await startHost()
    const { bytes, ref } = buildBundle({ hcli: writePackage(pkgs, { version: '1.1.0' }) })
    const before = await host.readCliToolState()

    await expect(host.installCatalogBundle(bytes, { ...ref, sha256: '0'.repeat(64) })).rejects.toMatchObject({ code: 'DIGEST_MISMATCH' })
    await expect(host.installCatalogBundle(bytes, { ...ref, revision: 2 })).rejects.toMatchObject({ code: 'PACKAGE_INVALID' })
    await expect(host.installCatalogBundle(bytes, { ...ref, version: '1.2.0' })).rejects.toMatchObject({ code: 'PACKAGE_INVALID' })
    const other = buildBundle({ hcli: writePackage(pkgs, { version: '1.1.0' }), id: 'com.example.other' })
    await expect(host.installCatalogBundle(other.bytes, other.ref)).rejects.toMatchObject({ code: 'PACKAGE_INVALID' })

    expect(await host.readCliToolState()).toEqual(before)
  })

  it('revokes only listed installed tools and takes their launchers away', async () => {
    preset('1.0.0')
    const host = await startHost()
    await host.prepareCliTools()
    expect(existsSync(launcherOf())).toBe(true)

    expect(await host.applyCatalogRevocations({ [ID]: true, 'com.example.absent': true })).toEqual([ID])
    expect(await host.applyCatalogRevocations({ [ID]: true })).toEqual([])
    expect((await host.readCliToolState())!.tools['com.example.absent']).toBeUndefined()
    expect(existsSync(launcherOf())).toBe(false)

    expect(await host.applyCatalogRevocations({ [ID]: false })).toEqual([ID])
    expect(existsSync(launcherOf())).toBe(true)
  })
})

function rmPreset(name?: string): void {
  for (const file of readdirSync(presetDir)) {
    if (!name || file === name) removeTree(join(presetDir, file))
  }
}

describe('cli-tools host: local management', () => {
  it('rejects a user import when a managed installation arrives after preview', async () => {
    const host = await startHost()
    const file = writePackage(pkgs, { version: '2.0.0' })
    const preview = await host.previewUserPackage(file)
    const shipped = buildBundle({ hcli: writePackage(pkgs) })
    await host.installCatalogBundle(shipped.bytes, shipped.ref)
    await expect(host.previewUserPackage(file)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
    await expect(host.importUserPackage(file, { archiveSha256: preview.archiveSha256, makeCurrent: true }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
    const tool = (await host.readCliToolState())!.tools[ID]
    expect(tool.current).toBe('1.0.0')
    expect(tool.versions['2.0.0']).toBeUndefined()
  })

  it('does not let a later build or catalog take over a local tool', async () => {
    const host = await startHost()
    const file = writePackage(pkgs)
    const preview = await host.previewUserPackage(file)
    await host.importUserPackage(file, { archiveSha256: preview.archiveSha256, makeCurrent: true })
    const shipped = buildBundle({ hcli: writePackage(pkgs, { version: '2.0.0' }) })
    await expect(host.installCatalogBundle(shipped.bytes, shipped.ref)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
    preset('1.5.0')
    const next = await startHost()
    await next.prepareCliTools()
    expect((await next.previewUserPackage(file)).sameVersion).toBe('identical')
    const overview = await next.getCliToolsOverview()
    expect(overview.tools[0].versions.map(v => v.source)).toEqual(['user-import'])
  })

  it('reads the guide of the current version for its detail: the bundle skill, else the package guide, without frontmatter or launcher paths', async () => {
    const host = await startHost({ presetDir: null })
    const plain = writePackage(pkgs, { version: '1.0.0' })
    let preview = await host.previewUserPackage(plain)
    await host.importUserPackage(plain, { archiveSha256: preview.archiveSha256, makeCurrent: true })
    expect(await host.readCliToolGuide(ID)).toEqual({ guide: null, truncated: false })

    const guided = writePackage(pkgs, {
      version: '1.1.0', manifest: { guide: 'guide/README.md' },
      extra: { 'guide/README.md': '---\ndescription: Use for example tickets.\n---\n# Example\nRun `tool --check` first.\n' },
    })
    preview = await host.previewUserPackage(guided)
    await host.importUserPackage(guided, { archiveSha256: preview.archiveSha256, makeCurrent: true })
    expect(await host.readCliToolGuide(ID)).toEqual({ guide: '# Example\nRun `tool --check` first.', truncated: false })

    await host.removeCliTool(ID)
    const { bytes, ref } = buildBundle({ hcli: writePackage(pkgs, { version: '1.2.0' }), skill: { 'SKILL.md': '---\ndescription: From the bundle.\n---\nBundle usage.\n' } })
    await host.installCatalogBundle(bytes, ref)
    const guide = await host.readCliToolGuide(ID)
    expect(guide).toEqual({ guide: 'Bundle usage.', truncated: false })
    expect(guide.guide).not.toContain(join(root, 'tools'))
    await expect(host.readCliToolGuide('com.example.missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('uses the package guide when the declared bundle guide is missing', async () => {
    const host = await startHost({ presetDir: null })
    const hcli = writePackage(pkgs, { manifest: { guide: 'guide/usage.md' }, extra: { 'guide/usage.md': 'Package usage' } })
    const { bytes, ref } = buildBundle({ hcli, skill: { 'SKILL.md': 'Bundle usage' } })
    await host.installCatalogBundle(bytes, ref)
    const record = (await host.readCliToolState())!.tools[ID].versions['1.0.0']
    removeTree(join(root, 'skills', record.skill!.sha256))
    expect(await host.readCliToolGuide(ID)).toEqual({ guide: 'Package usage', truncated: false })
  })

  it('reports a declared guide that cannot be read and retries from disk', async () => {
    const host = await startHost({ presetDir: null })
    const { bytes, ref } = buildBundle({ hcli: writePackage(pkgs), skill: { 'SKILL.md': 'Bundle usage' } })
    await host.installCatalogBundle(bytes, ref)
    const record = (await host.readCliToolState())!.tools[ID].versions['1.0.0']
    const folder = join(root, 'skills', record.skill!.sha256)
    removeTree(folder)
    await expect(host.readCliToolGuide(ID)).rejects.toThrow(/guide/i)
    mkdirSync(folder)
    writeFileSync(join(folder, 'SKILL.md'), 'Bundle usage')
    expect(await host.readCliToolGuide(ID)).toEqual({ guide: 'Bundle usage', truncated: false })
  })

  it('reclaims files deferred by an earlier process at the next start', async () => {
    const host = await startHost({ presetDir: null })
    const file = writePackage(pkgs)
    const preview = await host.previewUserPackage(file)
    await host.importUserPackage(file, { archiveSha256: preview.archiveSha256, makeCurrent: true })
    expect(existsSync(launcherOf())).toBe(true)
    expect(await host.removeCliTool(ID)).toEqual({ deferred: 1 })
    expect(readdirSync(join(root, 'store', ID))).toHaveLength(1)

    const next = await startHost({ presetDir: null })
    await next.prepareCliTools()
    expect(existsSync(join(root, 'store', ID)) ? readdirSync(join(root, 'store', ID)) : []).toEqual([])
    expect((await next.readCliToolState())?.pendingCleanup).toBeUndefined()
  })
})
