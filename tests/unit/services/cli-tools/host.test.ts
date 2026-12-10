import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync, sign } from 'crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { CliToolStore } from '../../../../src/main/services/cli-tools'
import { signedBundleBytes } from '../../../../src/main/services/cli-tools/contract/signature'
import { buildBundle, makeTempDir, removeTree, writePackage, type Files } from './helpers'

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
    await directStore().importPackage(writePackage(pkgs, { version: '2.0.0' }), { source: 'user-import' })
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
  it('upgrades a bundled version but keeps a version the user chose', async () => {
    preset('1.0.0')
    await (await startHost()).prepareCliTools()
    rmPreset()
    preset('1.1.0')
    await (await startHost()).prepareCliTools()
    expect((await directStore().readState()).tools[ID].current).toBe('1.1.0')

    await directStore().importPackage(writePackage(pkgs, { version: '3.0.0' }), { source: 'user-import' })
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
    expect(seen).toEqual([
      { pending: {}, importing: true },
      { pending: { [ID]: 'waiting' }, importing: true },
      { pending: { [ID]: 'installing' }, importing: true },
      { pending: {}, importing: true },
      null,
    ])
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
  it('queues all bundled tools with one change', async () => {
    const other = 'com.example.other'
    const one = buildBundle({ hcli: writePackage(pkgs, { version: '1.0.0' }), revision: 1, skill: null })
    const two = buildBundle({ hcli: writePackage(pkgs, { id: other, version: '1.0.0' }), revision: 1, skill: null })
    writeFileSync(join(presetDir, `${ID}-1.0.0-r1.zip`), one.bytes)
    writeFileSync(join(presetDir, `${other}-1.0.0-r1.zip`), two.bytes)
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({
      schema: 'halo.cli.catalog/2', generatedAt: 'now',
      tools: [ID, other].map((id, i) => ({
        id, source: 'builtin', revoked: false, latest: '1.0.0', ...(i === 1 ? { displayName: 'Other Tool' } : {}),
        versions: [{ version: '1.0.0', bundle: { ...[one, two][i].ref, url: '/x' } }],
      })),
    }))
    const host = await startHost()
    const seen: unknown[] = []
    host.onDidChangePreparation(() => seen.push(host.peekCliToolPreparation()))
    await host.prepareCliTools()
    expect(seen[1]).toEqual({ pending: { [ID]: 'waiting', [other]: 'waiting' }, names: { [other]: 'Other Tool' }, importing: true })
    expect(seen).toHaveLength(7)
  })

  it('names only the tools with no installed version when a newer build ships them again', async () => {
    const other = 'com.example.other'
    const ship = (version: string) => {
      rmPreset()
      mkdirSync(presetDir, { recursive: true })
      const one = buildBundle({ hcli: writePackage(pkgs, { version }), revision: 1, skill: null })
      const two = buildBundle({ hcli: writePackage(pkgs, { id: other, version: '1.0.0' }), revision: 1, skill: null })
      const shipped = version === '1.0.0' ? [[ID, one]] as const : [[ID, one], [other, two]] as const
      for (const [id, bundle] of shipped) writeFileSync(join(presetDir, `${id}-${bundle.ref.version}-r1.zip`), bundle.bytes)
      writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({
        schema: 'halo.cli.catalog/2', generatedAt: 'now',
        tools: shipped.map(([id, bundle]) => ({
          id, source: 'builtin', revoked: false, latest: bundle.ref.version,
          versions: [{ version: bundle.ref.version, bundle: { ...bundle.ref, url: '/x' } }],
        })),
      }))
    }
    ship('1.0.0')
    await (await startHost()).prepareCliTools()

    ship('1.1.0')
    const host = await startHost()
    const seen: unknown[] = []
    host.onDidChangePreparation(() => seen.push(host.peekCliToolPreparation()))
    await host.prepareCliTools()
    expect(seen[1]).toEqual({ pending: { [other]: 'waiting' }, importing: true })
    expect(seen.every(step => step === null || !(ID in (step as { pending: object }).pending))).toBe(true)
    expect((await host.readCliToolState())?.tools[ID].current).toBe('1.1.0')
  })

  function shipCatalog(entries: Array<{ id: string; version: string; revoked?: boolean }>) {
    const versions = new Map<string, Array<{ version: string; bundle: object }>>()
    for (const { id, version } of entries) {
      const { bytes, ref } = buildBundle({ hcli: writePackage(pkgs, { id, version }), revision: 1, skill: null })
      writeFileSync(join(presetDir, `${id}-${version}-r1.zip`), bytes)
      versions.set(id, [...(versions.get(id) ?? []), { version, bundle: { ...ref, url: '/x' } }])
    }
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({
      schema: 'halo.cli.catalog/2', generatedAt: 'now',
      tools: [...versions].map(([id, list]) => ({
        id, source: 'builtin', revoked: entries.some(e => e.id === id && e.revoked), latest: list[list.length - 1].version, versions: list,
      })),
    }))
  }

  it('holds changes while a newer build updates tools already installed, though it names none', async () => {
    shipCatalog([{ id: ID, version: '1.0.0' }])
    await (await startHost()).prepareCliTools()

    rmPreset()
    mkdirSync(presetDir, { recursive: true })
    shipCatalog([{ id: ID, version: '1.1.0' }])
    const host = await startHost()
    const seen: unknown[] = []
    host.onDidChangePreparation(() => seen.push(host.peekCliToolPreparation()))
    await host.prepareCliTools()
    expect(seen).toEqual([{ pending: {}, importing: true }, null])
    expect((await host.readCliToolState())?.tools[ID].current).toBe('1.1.0')
  })

  it('names a tool shipped as several bundles from its first to its last, and never one the build catalog revokes', async () => {
    const revoked = 'com.example.revoked'
    shipCatalog([{ id: ID, version: '1.0.0' }, { id: ID, version: '1.1.0' }, { id: revoked, version: '1.0.0', revoked: true }])
    const host = await startHost()
    const seen: Array<{ pending: Record<string, string> } | null> = []
    host.onDidChangePreparation(() => seen.push(host.peekCliToolPreparation()))
    await host.prepareCliTools()
    expect(seen.map(step => step?.pending[ID] ?? null)).toEqual([null, 'waiting', 'installing', null, null])
    expect(seen.every(step => !step || !(revoked in step.pending))).toBe(true)
  })
})

describe('cli-tools host: the build catalog', () => {
  it('ignores a display name it cannot show without refusing the catalog', async () => {
    const { readPresetCatalog } = await import('../../../../src/main/services/cli-tools/contract/preset-catalog')
    const bundle = { revision: 1, sha256: 'a'.repeat(64), size: 1, url: '/x' }
    const file = join(presetDir, 'catalog.json')
    writeFileSync(file, JSON.stringify({
      schema: 'halo.cli.catalog/2', generatedAt: 'now',
      tools: [
        { id: ID, displayName: '   ', source: 'builtin', revoked: false, latest: '1.0.0', versions: [{ version: '1.0.0', bundle }] },
        { id: 'com.example.other', displayName: 7, source: 'builtin', revoked: false, latest: '1.0.0', versions: [{ version: '1.0.0', bundle }] },
        { id: 'com.example.named', displayName: ' Named ', source: 'builtin', revoked: false, latest: '1.0.0', versions: [{ version: '1.0.0', bundle }] },
      ],
    }))
    const catalog = await readPresetCatalog(file)
    expect(catalog.displayName(ID)).toBeUndefined()
    expect(catalog.displayName('com.example.other')).toBeUndefined()
    expect(catalog.displayName('com.example.named')).toBe('Named')
    expect(catalog.bundle(`${ID}-1.0.0-r1.zip`)).toMatchObject({ id: ID, version: '1.0.0' })
    expect(catalog.bundle('com.example.other-1.0.0-r1.zip')).toMatchObject({ id: 'com.example.other' })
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
  it('previews against what is installed and imports without preempting the current choice', async () => {
    preset('1.0.0')
    const host = await startHost()
    const file = writePackage(pkgs, { version: '2.0.0' })
    const preview = await host.previewUserPackage(file)
    expect(preview).toMatchObject({
      id: ID,
      version: '2.0.0',
      existing: { current: '1.0.0', currentSource: 'preset' },
      sameVersion: null,
      clashes: { tool: null },
    })
    expect((await host.readCliToolState())!.tools[ID].versions['2.0.0']).toBeUndefined()

    await host.importUserPackage(file, { archiveSha256: preview.archiveSha256, makeCurrent: false })
    let state = await host.readCliToolState()
    expect(state!.tools[ID].current).toBe('1.0.0')
    expect(state!.tools[ID].versions['2.0.0'].source).toBe('user-import')

    await host.setCliToolCurrent(ID, '2.0.0')
    state = await host.readCliToolState()
    expect(state!.tools[ID].current).toBe('2.0.0')

    // A later bundled upgrade does not take over the user's choice.
    preset('1.5.0')
    const next = await startHost()
    await next.prepareCliTools()
    expect((await next.readCliToolState())!.tools[ID].current).toBe('2.0.0')

    const same = await next.previewUserPackage(file)
    expect(same.sameVersion).toBe('identical')
    const overview = await next.getCliToolsOverview()
    expect(overview).toMatchObject({ available: true, signature: 'off' })
    expect(overview.tools[0].versions.map(v => v.source)).toEqual(['user-import', 'preset', 'preset'])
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
