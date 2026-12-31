/**
 * Unit tests for the CLI tool catalog backend (`halo.cli.catalog/2`).
 *
 * The source driver and the account token are stubbed; the cli-tools host is
 * real, on a temporary root, so the install path runs the same bundle checks
 * and publish steps a device does.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync, sign } from 'crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { EventEmitter } from 'events'
import type { RegistrySource } from '../../../src/shared/store/store-types'
import { buildBundle, defaultPayload, integrityOfFiles, makeTempDir, nativeImage, removeTree, writePackage, type BundleSpec, type Files } from '../services/cli-tools/helpers'
import { buildAsar } from '../services/cli-tools/asar-fixture'

vi.mock('../../../src/main/store/registry.service', () => ({ getPrimaryRegistry: vi.fn(() => null) }))
vi.mock('../../../src/main/store/adapters', () => ({ getAdapter: vi.fn(() => ({})) }))
vi.mock('../../../src/main/store/backend/identity', () => ({ getStoreIdentityToken: vi.fn(async () => 'tok') }))
const electron = vi.hoisted(() => ({ app: null as unknown, powerMonitor: null as unknown }))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('events')
  electron.app = new EventEmitter()
  electron.powerMonitor = new EventEmitter()
  return electron
})

const ID = 'com.example.tool'
const PRIMARY: RegistrySource = { id: 'official', name: 'Primary', url: 'http://reg.test', enabled: true, sourceType: 'dhp-v2' }

let dir: string
let pkgs: string
let stopSync: (() => void) | undefined

/** The source driver methods under test; any other method is absent. */
type Driver = Record<string, (...args: never[]) => unknown>

async function load(driver: Driver | null, presetDir: string | null = null) {
  vi.resetModules()
  const registry = await import('../../../src/main/store/registry.service')
  const adapters = await import('../../../src/main/store/adapters')
  const identity = await import('../../../src/main/store/backend/identity')
  vi.mocked(registry.getPrimaryRegistry).mockReturnValue(driver ? PRIMARY : null)
  // A driver declares command-line tools in its handshake unless the test says otherwise.
  vi.mocked(adapters.getAdapter).mockReturnValue((driver ? { serverFeatures: async () => ({ cliTools: true }), ...driver } : {}) as never)
  vi.mocked(identity.getStoreIdentityToken).mockResolvedValue('tok')
  const host = await import('../../../src/main/services/cli-tools/host')
  host.initCliTools({ root: join(dir, 'cli'), runtimePath: process.execPath, presetDir })
  const catalog = await import('../../../src/main/store/backend/cli-catalog')
  const sync = await import('../../../src/main/store/backend/cli-catalog-sync')
  stopSync = sync.stopCliCatalogSync
  return { catalog, sync, host, identity: vi.mocked(identity.getStoreIdentityToken) }
}

type Shipped = ReturnType<typeof buildBundle>

/** A bundle of a fresh package of `version`, or of `spec.hcli` when given. */
function bundleOf(version: string, spec: Partial<BundleSpec> = {}): Shipped {
  return buildBundle({ hcli: spec.hcli ?? writePackage(pkgs, { version }), ...spec })
}

const FAKE: Pick<Shipped, 'ref'> = { ref: { id: ID, version: '0.0.0', revision: 1, sha256: 'a'.repeat(64), size: 1 } }

function versionEntry(version: string, shipped: Pick<Shipped, 'ref'> = FAKE, overrides: Record<string, unknown> = {}) {
  const { revision, sha256, size } = shipped.ref
  return {
    version,
    platforms: ['any'],
    minNode: '22.14',
    sideEffects: 'read-only',
    auth: { method: 'none' },
    commands: ['tool'],
    publishedAt: '2026-11-19T08:00:00Z',
    bundle: { revision, sha256, size, url: `/clis/${ID}/${version}/bundles/${revision}.zip` },
    ...overrides,
  }
}

function catalogBody(tools: unknown[]) {
  return { schema: 'halo.cli.catalog/2', generatedAt: '2026-11-19T08:00:00Z', tools }
}

/** What the source driver answers for a catalog it serves. */
function served(tools: unknown[]) {
  return { status: 'ok', document: catalogBody(tools) }
}

function tool(versions: unknown[], overrides: Record<string, unknown> = {}) {
  return { id: ID, displayName: 'Example tool', source: 'partner', revoked: false, latest: '1.0.0', versions, ...overrides }
}

/** A driver download that serves each listed bundle by its URL. */
function downloads(...bundles: Shipped[]) {
  return vi.fn(async (_source: unknown, url: string) => {
    const found = bundles.find(b => url === `/clis/${b.ref.id}/${b.ref.version}/bundles/${b.ref.revision}.zip`)
    if (!found) throw new Error('This CLI version is no longer available from the store')
    return found.bytes
  })
}

async function skillBody(host: Awaited<ReturnType<typeof load>>['host'], id = ID): Promise<string> {
  const snapshot = await host.readCurrentToolSkills()
  return (await snapshot!.skills.find(skill => skill.toolId === id)!.describe()).body
}

beforeEach(() => {
  dir = makeTempDir()
  pkgs = join(dir, 'pkgs')
  mkdirSync(pkgs)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  stopSync?.()
  stopSync = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
  removeTree(dir)
})

describe('cli catalog: parsing', () => {
  it('drops malformed tools and versions instead of guessing', async () => {
    const { catalog } = await load(null)
    const good = versionEntry('1.0.0')
    const bundle = good.bundle
    const tools = catalog.parseCliCatalog(catalogBody([
      tool([good]),
      tool([good], { id: 'Bad ID' }),
      tool([{ ...good, bundle: { ...bundle, sha256: 'xyz' } }], { id: 'com.example.badsha' }),
      tool([{ ...good, bundle: { ...bundle, revision: 0 } }], { id: 'com.example.badrev' }),
      tool([{ ...good, version: '1.0' }], { id: 'com.example.badver' }),
      tool([{ ...good, bundle: { ...bundle, url: '' } }], { id: 'com.example.nourl' }),
      tool([{ ...good, bundle: undefined, downloadUrl: '/x' }], { id: 'com.example.oldshape' }),
      tool([good], { displayName: 'Duplicate' }),
    ]))
    // A tool keeps its entry (its revocation still applies) but malformed versions are dropped.
    expect(tools.map(t => t.id)).toEqual([ID, 'com.example.badsha', 'com.example.badrev', 'com.example.badver', 'com.example.nourl', 'com.example.oldshape'])
    expect(tools.slice(1).every(t => t.versions.length === 0)).toBe(true)
    expect(tools[0].displayName).toBe('Example tool')
  })

  it('refuses a body with an unknown schema, including the retired catalog/1', async () => {
    const { catalog } = await load(null)
    expect(() => catalog.parseCliCatalog({ schema: 'halo.cli.catalog/1', tools: [] })).toThrow('unsupported CLI catalog')
    expect(() => catalog.parseCliCatalog({ schema: 'other/1', tools: [] })).toThrow('unsupported CLI catalog')
    expect(() => catalog.parseCliCatalog(null)).toThrow('invalid CLI catalog')
  })

  it('falls back to the newest listed version when latest is not listed', async () => {
    const { catalog } = await load(null)
    const [parsed] = catalog.parseCliCatalog(catalogBody([
      tool([versionEntry('2.0.0'), versionEntry('1.0.0')], { latest: '9.9.9' }),
    ]))
    expect(parsed.latest).toBe('2.0.0')
  })
})

describe('cli catalog: native partner delivery', () => {
  const target = `${process.platform}-${process.arch}`
  const { bundle, version } = versionEntry('1.0.0')
  const native = {
    version, platforms: ['other-arch', target], minNode: '999.0.0',
    platformBundles: { 'other-arch': { ...bundle, url: '/other.zip' }, [target]: { ...bundle, url: '/local.zip' } },
  }

  it('retains only an approved, temporarily unavailable native installation without offering it for download', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const presetDir = join(dir, 'preset')
    mkdirSync(presetDir)
    writeFileSync(join(presetDir, 'trusted-keys.json'), JSON.stringify({
      schema: 'halo.cli.trust/1', keys: [{ keyId: 'k', alg: 'ed25519', publicKey: Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64') }],
    }))
    const entry = process.platform === 'win32' ? 'bin/tool.exe' : 'bin/tool'
    const signedNative = (version: string) => buildBundle({
      hcli: writePackage(pkgs, {
        version, commands: [{ name: 'tool', entry }], payload: { [entry]: nativeImage(process.platform, process.arch === 'arm64') },
        manifest: { runtime: { kind: 'binary' }, platforms: [target] },
      }),
      sign: bytes => ({
        alg: 'ed25519', keyId: 'k', value: sign(null, Buffer.concat([Buffer.from('halo.cli.bundle/1\n'), bytes]), privateKey).toString('base64'),
      }),
    })
    const shipped = signedNative(version)
    const available = { ...native, platformBundles: { [target]: versionEntry(version, shipped).bundle } }
    const unavailable = tool([], { latest: '', unavailableVersions: [version, '2.0.0'] })
    let tools = [tool([available])]
    const downloadCliPackage = downloads(shipped)
    const { catalog, host, sync } = await load({ fetchCliCatalog: async () => served(tools), downloadCliPackage }, presetDir)
    await catalog.installCliTool({ id: ID, version })
    const before = (await host.readCliToolState())!.tools[ID]
    const launchers = join(dir, 'cli', 'tools', ID)
    await host.recordCliToolSkill(ID, before.installId!, { name: 'tool', path: join(dir, 'skill') })
    expect(host.peekOrganizationTools()).toEqual([])
    expect(host.isCliToolUsable(ID)).toBe(true)
    tools = [unavailable]
    expect(await catalog.fetchCliCatalog()).toEqual({ tools: [] })
    expect(await sync.syncCliCatalogNow()).toEqual({ installed: [], failed: [], changed: 0, updates: 0 })
    await expect(catalog.installCliTool({ id: ID, version })).rejects.toMatchObject({ code: 'CLI_VERSION_UNAVAILABLE' })
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)
    expect((await host.readCliToolState())!.tools[ID]).toEqual(before)
    expect(await skillBody(host)).toContain('tool --check')
    expect(existsSync(launchers)).toBe(true)
    tools = [tool([], { latest: '2.0.0', unavailableVersions: ['2.0.0'] })]
    await catalog.fetchCliCatalog()
    expect(existsSync(launchers)).toBe(true)
    expect((await host.readCliToolState())!.tools[ID].current).toBe(version)
    tools = [tool([], { latest: '', unavailableVersions: ['2.0.0'] })]
    await catalog.fetchCliCatalog()
    expect((await host.readCliToolState())!.tools[ID]).toMatchObject({ delisted: true, versions: { [version]: { withdrawn: true } } })
    expect(existsSync(launchers)).toBe(false)
    tools = [unavailable]
    await catalog.fetchCliCatalog()
    expect(existsSync(launchers)).toBe(false)
    tools = [tool([available], { latest: '2.0.0', unavailableVersions: ['2.0.0'] })]
    await catalog.fetchCliCatalog()
    expect(existsSync(launchers)).toBe(false)
    tools = [tool([available])]
    await catalog.fetchCliCatalog()
    expect(existsSync(launchers)).toBe(true)

    const second = signedNative('2.0.0')
    await host.installCatalogBundle(second.bytes, { ...second.ref, nativePlatform: target })
    await host.setCliToolCurrent(ID, version)
    tools = [tool([], { latest: '', unavailableVersions: ['2.0.0'] })]
    await sync.syncCliCatalogNow()
    const mixed = (await host.readCliToolState())!.tools[ID]
    expect(mixed.versions[version].withdrawn).toBe(true)
    expect(mixed.versions['2.0.0'].withdrawn).toBeUndefined()
    expect(mixed.current).toBe(version)
    expect(mixed.delisted).toBeUndefined()
    expect(existsSync(launchers)).toBe(true)
    expect(await skillBody(host)).toContain('tool --check')
    tools = [{ ...unavailable, revoked: true }]
    await catalog.fetchCliCatalog()
    expect((await host.readCliToolState())!.tools[ID].revoked).toBe(true)
    expect(existsSync(launchers)).toBe(false)
    tools = [unavailable]
    await catalog.fetchCliCatalog()
    expect((await host.readCliToolState())!.tools[ID].revoked).toBe(true)
    expect(existsSync(launchers)).toBe(false)
  })

  it('waits for an unavailable native target, upgrades on recovery and rolls back to a local build only after withdrawal', async () => {
    const entry = process.platform === 'win32' ? 'bin/tool.exe' : 'bin/tool'
    const nativeBundle = (version: string) => buildBundle({
      hcli: writePackage(pkgs, {
        version, commands: [{ name: 'tool', entry }], payload: { [entry]: nativeImage(process.platform, process.arch === 'arm64') },
        manifest: { runtime: { kind: 'binary' }, platforms: [target] },
      }), skill: { 'SKILL.md': `Guide for ${version}` },
    })
    const v1 = nativeBundle('1.0.0')
    const v2 = nativeBundle('2.0.0')
    const listed = (shipped: Shipped) => ({
      version: shipped.ref.version, platforms: [target], platformBundles: { [target]: versionEntry(shipped.ref.version, shipped).bundle },
    })
    let record = tool([listed(v1)])
    const downloadCliPackage = downloads(v1, v2)
    const { catalog, host, sync } = await load({ fetchCliCatalog: async () => served([record]), downloadCliPackage })
    await sync.syncCliCatalogNow()
    expect(downloadCliPackage).not.toHaveBeenCalled()
    await catalog.installCliTool({ id: ID, version })
    const paused = tool([listed(v1)], { latest: '2.0.0', unavailableVersions: ['2.0.0'] })
    record = paused
    const view = (await catalog.fetchCliCatalog()).tools[0]
    expect(view.latest).toBe('')
    expect(view.versions.every(v => !v.supported)).toBe(true)
    await expect(catalog.installCliTool({ id: ID, version })).rejects.toMatchObject({ code: 'CLI_VERSION_UNAVAILABLE' })
    await sync.syncCliCatalogNow()
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)
    record = tool([listed(v1), listed(v2)], { latest: '2.0.0' })
    await sync.syncCliCatalogNow()
    expect(await skillBody(host)).toContain('Guide for 2.0.0')
    record = paused
    await sync.syncCliCatalogNow()
    expect((await host.readCliToolState())!.tools[ID].current).toBe('2.0.0')
    record = tool([listed(v1)])
    await sync.syncCliCatalogNow()
    expect(await skillBody(host)).toContain('Guide for 1.0.0')
    expect(downloadCliPackage).toHaveBeenCalledTimes(2)
    await host.removeCliTool(ID)
    await sync.syncCliCatalogNow()
    expect((await host.readCliToolState())!.tools[ID]).toBeUndefined()
  })

  it('does not extend a native retention exception to JS or let an invalid exception mask revocation', async () => {
    const shipped = bundleOf(version)
    let tools = [tool([versionEntry(version, shipped)])]
    const { catalog, host } = await load({ fetchCliCatalog: async () => served(tools), downloadCliPackage: downloads(shipped) })
    await catalog.installCliTool({ id: ID, version })
    const installed = (await host.readCliToolState())!.tools[ID]
    await host.recordCliToolSkill(ID, installed.installId!, { name: 'tool', path: join(dir, 'skill') })
    expect(host.peekOrganizationTools().map(t => t.toolId)).toEqual([ID])
    tools = [tool([], { unavailableVersions: [version] })]
    await catalog.fetchCliCatalog()
    expect((await host.readCliToolState())!.tools[ID].delisted).toBe(true)
    for (const list of [[version, 'bad'], [version, version], [version], Array.from({ length: 257 }, (_, i) => `${i}.0.0`)]) {
      const [parsed] = catalog.parseCliCatalog(catalogBody([tool([native], { unavailableVersions: list })]))
      expect(parsed.unavailableVersions).toBeUndefined()
    }
    tools = [tool([], { id: 'other', unavailableVersions: [null] }), tool([], { revoked: true })]
    await catalog.fetchCliCatalog()
    expect((await host.readCliToolState())!.tools[ID].revoked).toBe(true)
  })

  it('does not preload the tool and downloads only the local target on request', async () => {
    const download = vi.fn(async () => { throw new Error('test download stopped') })
    const { catalog, sync } = await load({ fetchCliCatalog: async () => served([tool([native])]), downloadCliPackage: download })
    const [parsed] = catalog.parseCliCatalog(catalogBody([tool([native])]))
    expect(parsed.versions[0].bundle.nativePlatform).toBe(target)
    expect(sync.planDelivery(parsed, undefined, undefined)).toBeNull()
    await sync.syncCliCatalogNow()
    const listing = await catalog.fetchCliCatalog()
    expect(listing.tools[0].versions[0].supported).toBe(true)
    expect(JSON.stringify(listing)).not.toContain('.zip')
    expect(download).not.toHaveBeenCalled()
    await expect(catalog.installCliTool({ id: ID, version })).rejects.toThrow('test download stopped')
    expect(download).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledWith(PRIMARY, '/local.zip', bundle.size)
  })

  it('does not substitute a foreign target, JS archive or automatic install for an explicit native choice', async () => {
    const { catalog } = await load(null)
    for (const item of [
      tool([native], { source: 'builtin' }), tool([native], { autoInstall: true }),
      tool([{ ...native, bundle }]), tool([{ ...native, platforms: ['any'] }]),
      tool([{ ...native, platformBundles: { 'other-arch': bundle } }]),
    ]) {
      expect(catalog.parseCliCatalog(catalogBody([item]))[0].versions).toEqual([])
    }
  })
})

describe('cli catalog: listing', () => {
  it('is empty without a catalog-capable source, with no request made', async () => {
    const { catalog, identity } = await load(null)
    expect(await catalog.fetchCliCatalog()).toEqual({ tools: [] })
    expect(identity).not.toHaveBeenCalled()
  })

  it('is empty when the source serves no catalog', async () => {
    const fetchCliCatalog = vi.fn(async () => ({ status: 'absent' }))
    const { catalog } = await load({ fetchCliCatalog })
    expect(await catalog.fetchCliCatalog()).toEqual({ tools: [] })
    expect(fetchCliCatalog).toHaveBeenCalledWith(PRIMARY, undefined)
  })

  it('reads the catalog without a store sign-in', async () => {
    const fetchCliCatalog = vi.fn(async () => ({ status: 'absent' }))
    const { catalog, identity } = await load({ fetchCliCatalog })
    identity.mockResolvedValue(null)
    expect(await catalog.fetchCliCatalog()).toEqual({ tools: [] })
    expect(fetchCliCatalog).toHaveBeenCalledWith(PRIMARY, undefined)
  })

  it('maps versions for the renderer without download paths or digests', async () => {
    const fetchCliCatalog = vi.fn(async () => served([
      tool([
        versionEntry('1.0.0'),
        versionEntry('0.9.0', FAKE, { platforms: ['plan9-mips'], sideEffects: 'sometimes', auth: { method: 'magic' } }),
      ]),
    ]))
    const { catalog } = await load({ fetchCliCatalog })
    const { tools } = await catalog.fetchCliCatalog()
    expect(tools).toHaveLength(1)
    expect(tools[0].installed).toBeNull()
    expect(tools[0].versions[0]).toEqual({
      version: '1.0.0',
      size: 1,
      platforms: ['any'],
      supported: true,
      minNode: '22.14',
      sideEffects: 'read-only',
      auth: 'none',
      commands: ['tool'],
      publishedAt: '2026-11-19T08:00:00Z',
    })
    expect(tools[0].versions[1].supported).toBe(false)
    expect(tools[0].versions[1].sideEffects).toBeUndefined()
    expect(tools[0].versions[1].auth).toBeUndefined()
    expect(JSON.stringify(tools)).not.toMatch(/bundles|sha256|revision/)
  })
})

describe('cli catalog: while bundled tools are set up', () => {
  it('lists at once without applying the catalog status, and applies it on the read after', async () => {
    const presetDir = join(dir, 'preset')
    mkdirSync(presetDir)
    const shipped = bundleOf('1.0.0')
    writeFileSync(join(presetDir, `${ID}-1.0.0-r1.zip`), shipped.bytes)
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify(catalogBody([
      { id: ID, source: 'builtin', revoked: false, latest: '1.0.0', versions: [{ version: '1.0.0', bundle: { ...shipped.ref, url: '/x' } }] },
    ])))
    const fetchCliCatalog = vi.fn(async () => served([tool([versionEntry('1.0.0', shipped)], { revoked: true })]))
    const { catalog, host } = await load({ fetchCliCatalog }, presetDir)

    const early = await catalog.fetchCliCatalog()
    expect(early.preparation).toBeDefined()
    expect(early.tools.map(t => t.id)).toEqual([ID])
    expect((await host.readCliToolState())!.tools[ID].revoked).toBeFalsy()

    const settled = await catalog.fetchCliCatalog()
    expect(settled.preparation).toBeUndefined()
    expect((await host.readCliToolState())!.tools[ID].revoked).toBe(true)
  })

  it('asks the store once while the tools are set up, a new store at once, and the store again after', async () => {
    const presetDir = join(dir, 'preset')
    mkdirSync(presetDir)
    const shipped = bundleOf('1.0.0')
    writeFileSync(join(presetDir, `${ID}-1.0.0-r1.zip`), shipped.bytes)
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify(catalogBody([
      { id: ID, source: 'builtin', revoked: false, latest: '1.0.0', versions: [{ version: '1.0.0', bundle: { ...shipped.ref, url: '/x' } }] },
    ])))
    const fetchCliCatalog = vi.fn(async () => served([tool([versionEntry('1.0.0', shipped)])]))
    const { catalog, host } = await load({ fetchCliCatalog }, presetDir)
    const { CliToolStore } = await import('../../../src/main/services/cli-tools/store')
    const registry = await import('../../../src/main/store/registry.service')
    let release!: (value: number) => void
    vi.spyOn(CliToolStore.prototype, 'collectPendingCleanup').mockImplementationOnce(() => new Promise(resolve => { release = resolve }))

    for (let i = 0; i < 3; i++) expect((await catalog.fetchCliCatalog()).preparation).toBeDefined()
    expect(fetchCliCatalog).toHaveBeenCalledTimes(1)
    vi.mocked(registry.getPrimaryRegistry).mockReturnValue({ ...PRIMARY, url: 'http://other.test' })
    expect((await catalog.fetchCliCatalog()).preparation).toBeDefined()
    expect(fetchCliCatalog).toHaveBeenCalledTimes(2)

    release(0)
    await host.prepareCliTools()
    expect((await catalog.fetchCliCatalog()).preparation).toBeUndefined()
    expect(fetchCliCatalog).toHaveBeenCalledTimes(3)
  })
})

describe('cli catalog: install and revocation', () => {
  it('does not download a bundle preparation installed after the request arrived', async () => {
    const presetDir = join(dir, 'preset')
    mkdirSync(presetDir)
    const shipped = bundleOf('1.0.0')
    const tools = [tool([versionEntry('1.0.0', shipped)], { source: 'builtin' })]
    writeFileSync(join(presetDir, `${ID}-1.0.0-r1.zip`), shipped.bytes)
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify(catalogBody(tools)))
    const downloadCliPackage = downloads(shipped)
    const { catalog, host } = await load({ fetchCliCatalog: async () => served(tools), downloadCliPackage }, presetDir)
    expect(host.peekCliToolPreparation()).toEqual({ pending: {} })
    const [first, second] = await Promise.all([1, 2].map(() => catalog.installCliTool({ id: ID, version: '1.0.0' })))
    expect(first.installed?.current).toBe('1.0.0')
    expect(second).toEqual(first)
    expect(downloadCliPackage).not.toHaveBeenCalled()
  })

  it.each(['revoked', 'changed size', 'corrupt preset'])('never reuses a preset if the catalog or verification refuses it: %s', async scenario => {
    const presetDir = join(dir, 'preset')
    mkdirSync(presetDir)
    const shipped = bundleOf('1.0.0')
    const entry = versionEntry('1.0.0', shipped)
    writeFileSync(join(presetDir, `${ID}-1.0.0-r1.zip`), scenario === 'corrupt preset' ? Buffer.from('invalid') : shipped.bytes)
    writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify(catalogBody([tool([entry], { source: 'builtin' })])))
    if (scenario === 'changed size') entry.bundle.size += 1
    const downloadCliPackage = downloads(shipped)
    const { catalog } = await load({ fetchCliCatalog: async () => served([tool([entry], { revoked: scenario === 'revoked' })]), downloadCliPackage }, presetDir)
    const install = catalog.installCliTool({ id: ID, version: '1.0.0' })
    if (scenario === 'corrupt preset') await expect(install).resolves.toMatchObject({ installed: { current: '1.0.0' } })
    else await expect(install).rejects.toThrow()
    expect(downloadCliPackage).toHaveBeenCalledTimes(scenario === 'corrupt preset' ? 1 : 0)
  })

  it('shares an identical download and import across clients, including a failed attempt, and allows retry', async () => {
    const shipped = bundleOf('1.0.0')
    let reject!: (e: Error) => void
    const downloadCliPackage = vi.fn().mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
      .mockResolvedValue(shipped.bytes)
    const { catalog, host } = await load({ fetchCliCatalog: async () => served([tool([versionEntry('1.0.0', shipped)])]), downloadCliPackage })
    await host.prepareCliTools()
    const { tools, source } = (await catalog.loadCatalog())!
    const [entry] = tools[0].versions
    const failed = Promise.allSettled([1, 2].map(() => catalog.downloadAndInstall(entry, source, new AbortController().signal)))
    reject(new Error('offline'))
    expect((await failed).map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)
    const [one, two] = await Promise.all([1, 2].map(() => catalog.installCliTool({ id: ID, version: '1.0.0' })))
    expect(downloadCliPackage).toHaveBeenCalledTimes(2)
    expect(one.installed?.current).toBe('1.0.0')
    expect(two).toEqual(one)
  })

  it('installs only the bundle the user asked for, with its skill, and keeps no download', async () => {
    const shipped = bundleOf('1.0.0', { skill: { 'SKILL.md': '---\ndescription: Example.\n---\nRun `tool --check`.\n', 'refs/a.md': 'a' } })
    const fetchCliCatalog = vi.fn(async () => served([tool([versionEntry('1.0.0', shipped)])]))
    const downloadCliPackage = downloads(shipped)
    const { catalog, host } = await load({ fetchCliCatalog, downloadCliPackage })

    await catalog.fetchCliCatalog()
    expect(downloadCliPackage).not.toHaveBeenCalled()

    const view = await catalog.installCliTool({ id: ID, version: '1.0.0' })
    expect(downloadCliPackage).toHaveBeenCalledWith(PRIMARY, `/clis/${ID}/1.0.0/bundles/1.zip`, shipped.ref.size)
    expect(view.installed).toEqual({ current: '1.0.0', versions: ['1.0.0'], revoked: false })
    const record = (await host.readCliToolState())!.tools[ID].versions['1.0.0']
    expect(record).toMatchObject({ source: 'catalog', bundle: { revision: 1, sha256: shipped.ref.sha256 }, skill: { files: 2 } })
    expect(await skillBody(host)).toContain('Run `tool --check`.')
    expect(existsSync(join(dir, 'cli', 'downloads'))).toBe(false)
  })

  it('downloads a prebuilt archive once, never falls back on damage, and leaves an existing loose installation alone', async () => {
    const version = '1.0.0'
    const original = bundleOf(version)
    const payload = defaultPayload(version)
    const packed = bundleOf(version, { hcli: writePackage(pkgs, {
      payload: {}, integrity: integrityOfFiles(payload), extra: { 'payload.asar': buildAsar(payload) },
    }) })
    const raw = versionEntry(version, original)
    const url = raw.bundle.url.replace('.zip', '.asar.zip')
    const both = { ...raw, asarBundle: { ...packed.ref, url } }
    let listed = raw
    let damaged = true
    const downloadCliPackage = vi.fn(async (_source: unknown, path: string) => path === url && !damaged ? packed.bytes : original.bytes)
    const { catalog, host, sync } = await load({ fetchCliCatalog: async () => served([tool([listed])]), downloadCliPackage })
    await catalog.installCliTool({ id: ID, version })
    listed = both
    await sync.syncCliCatalogNow()
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)
    expect((await host.readCliToolState())!.tools[ID].versions[version].asar).toBeUndefined()
    await host.removeCliTool(ID)
    await expect(catalog.installCliTool({ id: ID, version })).rejects.toMatchObject({ code: 'DIGEST_MISMATCH' })
    expect(downloadCliPackage).toHaveBeenCalledTimes(2)
    expect(downloadCliPackage).toHaveBeenLastCalledWith(PRIMARY, url, packed.ref.size)
    damaged = false
    await catalog.installCliTool({ id: ID, version })
    await sync.syncCliCatalogNow()
    expect(downloadCliPackage).toHaveBeenCalledTimes(3)
    expect((await host.readCliToolState())!.tools[ID].versions[version].asar).toBeDefined()
  })

  it('refuses a download that differs from the catalog and installs nothing', async () => {
    const shipped = bundleOf('1.0.0')
    const fetchCliCatalog = vi.fn(async () => served([tool([versionEntry('1.0.0', shipped)])]))
    const downloadCliPackage = vi.fn(async () => shipped.bytes.map((b, i) => (i === 0 ? b ^ 1 : b)))
    const { catalog, host } = await load({ fetchCliCatalog, downloadCliPackage })

    await expect(catalog.installCliTool({ id: ID, version: '1.0.0' })).rejects.toMatchObject({ code: 'DIGEST_MISMATCH' })
    expect((await host.readCliToolState())!.tools[ID]).toBeUndefined()
  })

  it('refuses a bundle whose CLI payload differs from its bundle.json', async () => {
    const shipped = bundleOf('1.0.0', { editJson: json => { (json.cli as Record<string, unknown>).integrity = `sha256-${'A'.repeat(43)}=` } })
    const fetchCliCatalog = vi.fn(async () => served([tool([versionEntry('1.0.0', shipped)])]))
    const { catalog, host } = await load({ fetchCliCatalog, downloadCliPackage: downloads(shipped) })

    await expect(catalog.installCliTool({ id: ID, version: '1.0.0' })).rejects.toMatchObject({ code: 'DIGEST_MISMATCH' })
    expect((await host.readCliToolState())!.tools[ID]).toBeUndefined()
  })

  it('refuses revoked, unlisted and unsupported versions before downloading', async () => {
    const body = catalogBody([
      tool([versionEntry('1.0.0')], { revoked: true }),
      tool([versionEntry('1.0.0', FAKE, { platforms: ['plan9-mips'] })], { id: 'com.example.other' }),
    ])
    const downloadCliPackage = vi.fn()
    const { catalog } = await load({ fetchCliCatalog: vi.fn(async () => ({ status: 'ok', document: body })), downloadCliPackage })

    await expect(catalog.installCliTool({ id: ID, version: '1.0.0' })).rejects.toMatchObject({ code: 'CLI_REVOKED' })
    await expect(catalog.installCliTool({ id: 'com.example.absent', version: '1.0.0' })).rejects.toMatchObject({ code: 'CLI_NOT_LISTED' })
    await expect(catalog.installCliTool({ id: 'com.example.other', version: '2.0.0' })).rejects.toMatchObject({ code: 'CLI_VERSION_UNAVAILABLE' })
    await expect(catalog.installCliTool({ id: 'com.example.other', version: '1.0.0' })).rejects.toMatchObject({ code: 'CLI_VERSION_UNSUPPORTED' })
    expect(downloadCliPackage).not.toHaveBeenCalled()
  })

  it('applies a revocation to the installed tool on the next read and keeps it out of new executions', async () => {
    const shipped = bundleOf('1.0.0')
    let revoked = false
    const fetchCliCatalog = vi.fn(async () => served([tool([versionEntry('1.0.0', shipped)], { revoked })]))
    const { catalog, sync, host } = await load({ fetchCliCatalog, downloadCliPackage: downloads(shipped) })
    await catalog.installCliTool({ id: ID, version: '1.0.0' })

    revoked = true
    await sync.requestCliCatalogSync('startup')
    expect((await host.readCliToolState())!.tools[ID].revoked).toBe(true)
    expect(existsSync(join(dir, 'cli', 'tools', ID))).toBe(false)

    revoked = false
    const { tools } = await catalog.fetchCliCatalog()
    expect(tools[0].installed?.revoked).toBe(false)
  })

  it('keeps the background sync silent when there is nothing to ask or the request fails', async () => {
    const quiet = await load(null)
    await expect(quiet.sync.requestCliCatalogSync('startup')).resolves.toBeNull()

    const fetchCliCatalog = vi.fn(async () => ({ status: 'absent' }))
    const signedOut = await load({ fetchCliCatalog })
    signedOut.identity.mockResolvedValue(null)
    await signedOut.sync.requestCliCatalogSync('startup')
    expect(fetchCliCatalog).toHaveBeenCalledTimes(1)
    expect(console.warn).not.toHaveBeenCalled()

    const failing = await load({ fetchCliCatalog: vi.fn(async () => { throw new Error('cli-catalog failed: 503') }) })
    await expect(failing.sync.requestCliCatalogSync('startup')).resolves.toBeNull()
    expect(console.warn).toHaveBeenCalledWith('[CliCatalog] Sync failed; installed tools unchanged', { trigger: 'startup', reason: 'cli-catalog failed: 503' })
    await expect(failing.sync.syncCliCatalogNow()).rejects.toThrow('503')
  })
})

describe('cli catalog: status and signatures', () => {
  it('marks an installed catalog tool delisted, flags withdrawn versions and updates without downloading', async () => {
    const shipped = bundleOf('1.0.0')
    let body = catalogBody([tool([versionEntry('1.0.0', shipped)])])
    const downloadCliPackage = downloads(shipped)
    const { catalog, host } = await load({ fetchCliCatalog: vi.fn(async () => ({ status: 'ok', document: body })), downloadCliPackage })
    await catalog.installCliTool({ id: ID, version: '1.0.0' })
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)

    body = catalogBody([tool([versionEntry('2.0.0')], { latest: '2.0.0' })])
    await catalog.fetchCliCatalog()
    let record = (await host.readCliToolState())!.tools[ID]
    expect(record.versions['1.0.0'].withdrawn).toBe(true)
    expect(record).not.toHaveProperty('catalogUpdate')
    expect(record.delisted).toBeUndefined()
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)

    body = catalogBody([])
    const { tools } = await catalog.fetchCliCatalog()
    expect(tools).toEqual([])
    record = (await host.readCliToolState())!.tools[ID]
    expect(record.delisted).toBe(true)
    expect(existsSync(join(dir, 'cli', 'tools', ID))).toBe(false)
  })

  it('does not delist anything when the catalog cannot be read', async () => {
    const shipped = bundleOf('1.0.0')
    let fail = false
    const fetchCliCatalog = vi.fn(async () => { if (fail) throw new Error('503'); return served([tool([versionEntry('1.0.0', shipped)])]) })
    const { catalog, sync, host } = await load({ fetchCliCatalog, downloadCliPackage: downloads(shipped) })
    await catalog.installCliTool({ id: ID, version: '1.0.0' })
    fail = true
    await sync.requestCliCatalogSync('startup')
    expect((await host.readCliToolState())!.tools[ID].delisted).toBeUndefined()
  })

  it('requires a valid bundle signature when the build ships keys', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const presetDir = join(dir, 'preset')
    mkdirSync(presetDir)
    writeFileSync(join(presetDir, 'trusted-keys.json'), JSON.stringify({
      schema: 'halo.cli.trust/1',
      keys: [{ keyId: 'k1', alg: 'ed25519', publicKey: Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url').toString('base64') }],
    }))
    const hcli = writePackage(pkgs, { version: '1.0.0' })
    const signer = (json: Uint8Array) => ({
      alg: 'ed25519', keyId: 'k1',
      value: sign(null, Buffer.concat([Buffer.from('halo.cli.bundle/1\n'), json]), privateKey).toString('base64'),
    })
    const unsigned = bundleOf('1.0.0', { hcli })
    const signed = bundleOf('1.0.0', { hcli, revision: 2, sign: signer })
    let listed = unsigned
    const { catalog, host } = await load({
      fetchCliCatalog: vi.fn(async () => served([tool([versionEntry('1.0.0', listed)])])),
      downloadCliPackage: downloads(unsigned, signed),
    }, presetDir)

    await expect(catalog.installCliTool({ id: ID, version: '1.0.0' })).rejects.toMatchObject({ code: 'SIGNATURE_MISSING' })
    expect((await host.readCliToolState())!.tools[ID]).toBeUndefined()

    listed = signed
    await catalog.installCliTool({ id: ID, version: '1.0.0' })
    expect((await host.readCliToolState())!.tools[ID].current).toBe('1.0.0')
  })
})

describe('cli catalog: skills arrive with bundles', () => {
  const skillText = (line: string): Files => ({ 'SKILL.md': `---\ndescription: ${line}\n---\n${line}\n` })

  it.each(['remove', 'switch', 'reinstall', 'revoke', 'explicit install'])('respects a concurrent %s while fetching a skill revision', async action => {
    const version = '1.0.0'
    const hcli = writePackage(pkgs, { version })
    const first = bundleOf(version, { hcli })
    const revised = bundleOf(version, { hcli, revision: 2, skill: skillText('Revised') })
    const other = bundleOf('0.9.0')
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<Uint8Array>()
    const downloadCliPackage = vi.fn(async () => { started.resolve(); return pending.promise })
    let revoked = false
    const { host, sync, catalog } = await load({
      fetchCliCatalog: async () => served([tool([versionEntry(version, revised), versionEntry('0.9.0', other)], { revoked })]),
      downloadCliPackage,
    })
    await host.installCatalogBundle(other.bytes, other.ref)
    await host.installCatalogBundle(first.bytes, first.ref)
    const syncResult = sync.syncCliCatalogNow()
    await started.promise
    let install: Promise<void> | undefined
    if (action === 'remove' || action === 'reinstall' || action === 'explicit install') await host.removeCliTool(ID)
    if (action === 'reinstall') await host.installCatalogBundle(first.bytes, first.ref)
    if (action === 'switch') await host.setCliToolCurrent(ID, '0.9.0')
    if (action === 'revoke') {
      revoked = true
      await catalog.fetchCliCatalog()
    }
    if (action === 'explicit install') {
      const { tools, source } = (await catalog.loadCatalog())!
      install = catalog.downloadAndInstall(tools[0].versions[0], source, new AbortController().signal)
    }
    const before = (await host.readCliToolState())!.tools[ID]
    pending.resolve(revised.bytes)
    const [result] = await Promise.all([syncResult, install])
    expect(result).toMatchObject({ changed: 0, installed: [], failed: [] })
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)
    const after = (await host.readCliToolState())!.tools[ID]
    if (action === 'explicit install') {
      expect(after.current).toBe(version)
      expect(await skillBody(host)).toContain('Revised')
    } else {
      expect(after).toEqual(before)
      if (action === 'remove' || action === 'revoke') expect(existsSync(join(dir, 'cli', 'tools', ID))).toBe(false)
    }
  })

  it.each(['uninstall during', 'reinstall during', 'uninstall after', 'remove version after'])('drops obsolete revision failures: %s a refused delivery', async action => {
    const version = '1.0.0'
    const first = bundleOf(version)
    const revised = bundleOf(version, { revision: 2 })
    const other = bundleOf('0.9.0')
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<Uint8Array>()
    const { host, sync, catalog } = await load({
      fetchCliCatalog: async () => served([tool([versionEntry(version, revised), versionEntry('0.9.0', other)])]),
      downloadCliPackage: () => { started.resolve(); return pending.promise },
    })
    await host.installCatalogBundle(first.bytes, first.ref)
    const run = sync.syncCliCatalogNow()
    await started.promise
    if (action.endsWith('during')) await host.removeCliTool(ID)
    if (action === 'reinstall during') await host.installCatalogBundle(first.bytes, first.ref)
    pending.resolve(Buffer.from('corrupt'))
    const result = await run
    if (action.endsWith('after')) {
      expect(result.failed).toEqual([{ id: ID, version }])
      expect((await host.getCliToolsOverview()).deliveryFailures).toHaveLength(1)
      if (action === 'remove version after') {
        await host.installCatalogBundle(other.bytes, other.ref)
        await host.removeCliToolVersion(ID, version)
      } else await host.removeCliTool(ID)
    } else expect(result.failed).toEqual([])
    expect((await host.readCliToolState())!.deliveryFailures).toBeUndefined()
    await catalog.fetchCliCatalog()
    expect((await host.getCliToolsOverview()).deliveryFailures).toEqual([])
  })

  it('cleans up a leftover failure after uninstall without hiding a refused administrator install', async () => {
    const version = '1.0.0'
    const admin = 'com.example.admin'
    const entry = versionEntry(version)
    const { host, catalog } = await load({
      fetchCliCatalog: async () => served([tool([entry]), tool([entry], { id: admin, source: 'builtin', autoInstall: true })]),
    })
    for (const id of [ID, admin]) {
      await host.recordCliDeliveryFailure(id, version, { bundle: entry.bundle.sha256, code: 'SIGNATURE_INVALID' })
    }
    await catalog.fetchCliCatalog()
    expect((await host.getCliToolsOverview()).deliveryFailures).toEqual([{ id: admin, version, code: 'SIGNATURE_INVALID' }])
  })

  it('does not publish a first install revoked during download or accept an older catalog response afterwards', async () => {
    const version = '1.0.0'
    const shipped = bundleOf(version)
    const answer = (revoked: boolean) => served([tool([versionEntry(version, shipped)], { revoked })])
    const stale = Promise.withResolvers<ReturnType<typeof answer>>()
    const reading = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<Uint8Array>()
    const fetchCliCatalog = vi.fn().mockResolvedValueOnce(answer(false))
      .mockImplementationOnce(() => { reading.resolve(); return stale.promise })
      .mockResolvedValueOnce(answer(true))
    const { host, catalog } = await load({ fetchCliCatalog, downloadCliPackage: () => { started.resolve(); return pending.promise } })
    const install = catalog.installCliTool({ id: ID, version })
    await started.promise
    const oldRead = catalog.fetchCliCatalog()
    await reading.promise
    expect((await catalog.fetchCliCatalog()).tools[0].revoked).toBe(true)
    stale.resolve(answer(false))
    expect((await oldRead).tools[0].revoked).toBe(true)
    pending.resolve(shipped.bytes)
    await expect(install).rejects.toMatchObject({ code: 'CLI_REVOKED' })
    expect((await host.readCliToolState())!.tools[ID]).toBeUndefined()
    expect(existsSync(join(dir, 'cli', 'tools', ID))).toBe(false)
    expect(fetchCliCatalog).toHaveBeenCalledTimes(3)
  })

  it('does not reapply stale flags after an unrelated install finishes', async () => {
    const first = bundleOf('1.0.0')
    const id = 'com.example.other'
    const other = buildBundle({ hcli: writePackage(pkgs, { id }) })
    let revoked = false
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<Uint8Array>()
    const { host, catalog } = await load({
      fetchCliCatalog: async () => served([tool([versionEntry('1.0.0', first)], { revoked }), tool([versionEntry('1.0.0', other)], { id })]),
      downloadCliPackage: () => { started.resolve(); return pending.promise },
    })
    await host.installCatalogBundle(first.bytes, first.ref)
    const install = catalog.installCliTool({ id, version: '1.0.0' })
    await started.promise
    revoked = true
    await catalog.fetchCliCatalog()
    pending.resolve(other.bytes)
    await install
    expect((await host.readCliToolState())!.tools[ID].revoked).toBe(true)
    expect(existsSync(join(dir, 'cli', 'tools', ID))).toBe(false)
  })

  it('takes a new revision of an installed version: the skill changes, the CLI is not reinstalled', async () => {
    const hcli = writePackage(pkgs, { version: '1.0.0' })
    const r1 = bundleOf('1.0.0', { hcli, skill: skillText('First text.') })
    const r2 = bundleOf('1.0.0', { hcli, revision: 2, skill: skillText('Second text.') })
    let listed = r1
    const downloadCliPackage = downloads(r1, r2)
    const { catalog, sync, host } = await load({ fetchCliCatalog: vi.fn(async () => served([tool([versionEntry('1.0.0', listed)])])), downloadCliPackage })
    await catalog.installCliTool({ id: ID, version: '1.0.0' })
    const before = (await host.readCliToolState())!.tools[ID].versions['1.0.0']
    expect(await skillBody(host)).toContain('First text.')

    // Nothing new: no download.
    expect((await sync.syncCliCatalogNow()).changed).toBe(0)
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)

    listed = r2
    const result = await sync.syncCliCatalogNow()
    expect(result.installed).toEqual([])
    expect(result.changed).toBeGreaterThan(0)
    const after = (await host.readCliToolState())!.tools[ID].versions['1.0.0']
    expect(after).toMatchObject({ dir: before.dir, importedAt: before.importedAt, bundle: { revision: 2 } })
    expect(await skillBody(host)).toContain('Second text.')
  })

  it('gives a copy shipped before bundles its skill without reinstalling it', async () => {
    const presetDir = join(dir, 'preset')
    mkdirSync(presetDir)
    const hcli = writePackage(pkgs, { version: '1.0.0' })
    writeFileSync(join(presetDir, 'tool-1.0.0.hcli'), readFileSync(hcli))
    const shipped = bundleOf('1.0.0', { hcli, revision: 3, skill: skillText('From the Registry.') })
    const { sync, host } = await load({
      fetchCliCatalog: vi.fn(async () => served([tool([versionEntry('1.0.0', shipped)], { source: 'builtin', autoInstall: true })])),
      downloadCliPackage: downloads(shipped),
    }, presetDir)
    await host.prepareCliTools()
    const before = (await host.readCliToolState())!.tools[ID].versions['1.0.0']
    expect(before.bundle).toBeUndefined()

    const result = await sync.syncCliCatalogNow()
    expect(result.installed).toEqual([])
    const after = (await host.readCliToolState())!.tools[ID].versions['1.0.0']
    expect(after).toMatchObject({ source: 'preset', dir: before.dir, bundle: { revision: 3 }, skill: { files: 1 } })
    expect(await skillBody(host)).toContain('From the Registry.')
  })
})

describe('cli catalog: revalidation', () => {
  it.each([true, false])('binds a concurrent 304 to its requested ETag and resolves conflicts once (original revocation: %s)', async original => {
    const shipped = bundleOf('1.0.0')
    const snapshot = (revoked: boolean) => ({
      ...served([tool([versionEntry('1.0.0', shipped)], { revoked })]), validator: revoked ? '"a"' : '"b"',
    })
    const first = Promise.withResolvers<ReturnType<typeof snapshot>>()
    const second = Promise.withResolvers<{ status: 'unchanged' }>()
    const sent = Promise.withResolvers<void>()
    const bothSent = Promise.withResolvers<void>()
    const fetchCliCatalog = vi.fn().mockResolvedValueOnce(snapshot(original))
      .mockImplementationOnce(() => { sent.resolve(); return first.promise })
      .mockImplementationOnce(() => { bothSent.resolve(); return second.promise })
      .mockResolvedValueOnce(original ? snapshot(true) : { status: 'unchanged' })
      .mockResolvedValue({ status: 'unchanged' })
    const { catalog, host } = await load({ fetchCliCatalog })
    await host.installCatalogBundle(shipped.bytes, shipped.ref)
    await catalog.fetchCliCatalog()
    const earlier = catalog.fetchCliCatalog()
    await sent.promise
    const later = catalog.fetchCliCatalog()
    await bothSent.promise
    first.resolve(snapshot(!original))
    expect((await earlier).tools[0].installed?.revoked).toBe(!original)
    second.resolve({ status: 'unchanged' })
    if (original) expect((await later).tools[0].installed?.revoked).toBe(true)
    else await expect(later).rejects.toMatchObject({ code: 'CLI_CATALOG_INVALID' })
    expect(existsSync(join(dir, 'cli', 'tools', ID))).toBe(false)
    await catalog.fetchCliCatalog()
    const tag = snapshot(original).validator
    expect(fetchCliCatalog.mock.calls.map(call => call[1])).toEqual([undefined, tag, tag, undefined, '"a"'])
  })

  it('sends the previous ETag and reuses the parsed catalog when it is unchanged', async () => {
    const fetchCliCatalog = vi.fn()
      .mockResolvedValueOnce({ status: 'ok', document: catalogBody([tool([versionEntry('1.0.0')])]), validator: '"v1"' })
      .mockResolvedValue({ status: 'unchanged' })
    const { catalog } = await load({ fetchCliCatalog })

    expect((await catalog.fetchCliCatalog()).tools.map(t => t.id)).toEqual([ID])
    expect((await catalog.fetchCliCatalog()).tools.map(t => t.id)).toEqual([ID])
    expect(fetchCliCatalog.mock.calls.map(call => call[1])).toEqual([undefined, '"v1"'])
  })

  it('refuses an unchanged answer to a read that sent no ETag', async () => {
    const fetchCliCatalog = vi.fn()
      .mockResolvedValueOnce(served([tool([versionEntry('1.0.0')])]))
      .mockResolvedValue({ status: 'unchanged' })
    const { catalog } = await load({ fetchCliCatalog })

    expect((await catalog.fetchCliCatalog()).tools.map(t => t.id)).toEqual([ID])
    await expect(catalog.fetchCliCatalog()).rejects.toMatchObject({ code: 'CLI_CATALOG_INVALID' })
    expect(fetchCliCatalog.mock.calls.map(call => call[1])).toEqual([undefined, undefined])
  })
})

describe('cli catalog: administrator delivery', () => {
  const delivered = (versions: unknown[], overrides: Record<string, unknown> = {}) =>
    tool(versions, { source: 'builtin', latest: '', autoInstall: versions.length > 0, ...overrides })

  function presetOf(version: string): string {
    const presetDir = join(dir, 'preset')
    mkdirSync(presetDir)
    writePackage(presetDir, { version })
    return presetDir
  }


  it('installs a delivered tool on sync and keeps it from being deleted', async () => {
    const shipped = bundleOf('1.0.0')
    const downloadCliPackage = downloads(shipped)
    const { sync, host } = await load({ fetchCliCatalog: vi.fn(async () => served([delivered([versionEntry('1.0.0', shipped)])])), downloadCliPackage })

    const changed = vi.fn()
    const subscription = host.onDidChangeCurrentTools(changed)
    const result = await sync.syncCliCatalogNow()
    subscription.dispose()
    expect(result.installed).toEqual([{ id: ID, version: '1.0.0' }])
    expect(result.failed).toEqual([])
    expect(changed.mock.calls).toEqual([[host.getPreparedCurrentToolsRevision()]])
    const record = (await host.readCliToolState())!.tools[ID]
    expect(record.current).toBe('1.0.0')
    expect(record.autoInstall).toBe(true)
    const view = (await host.getCliToolsOverview()).tools.find(t => t.id === ID)!
    expect(view.adminManaged).toBe(true)
    expect(view.versions[0]).not.toHaveProperty('removable')
    await expect(host.removeCliTool(ID)).rejects.toMatchObject({ code: 'ADMIN_MANAGED' })
    await expect(host.removeCliToolVersion(ID, '1.0.0')).rejects.toMatchObject({ code: 'ADMIN_MANAGED' })

    expect((await sync.syncCliCatalogNow()).installed).toEqual([])
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)
  })

  it('follows the sole partner target in either direction only after installation and keeps disabled tools disabled', async () => {
    const v1 = bundleOf('1.0.0', { skill: { 'SKILL.md': 'Original guide.' } })
    const v2 = bundleOf('2.0.0', { skill: { 'SKILL.md': 'New guide.' } })
    const versions = [versionEntry('2.0.0', v2), versionEntry('1.0.0', v1)]
    let latest = '1.0.0'
    const downloadCliPackage = downloads(v1, v2)
    const { catalog, sync, host } = await load({
      fetchCliCatalog: async () => served([tool(versions, { latest, autoInstall: true })]), downloadCliPackage,
    })
    expect((await sync.syncCliCatalogNow()).installed).toEqual([])
    expect(downloadCliPackage).not.toHaveBeenCalled()
    await expect(catalog.installCliTool({ id: ID, version: '2.0.0' })).rejects.toMatchObject({ code: 'CLI_VERSION_UNAVAILABLE' })
    await catalog.installCliTool({ id: ID, version: latest })
    latest = '2.0.0'
    await expect(catalog.installCliTool({ id: ID, version: '1.0.0' })).rejects.toMatchObject({ code: 'CLI_VERSION_UNAVAILABLE' })
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)
    expect((await sync.syncCliCatalogNow()).installed).toEqual([{ id: ID, version: latest }])
    expect(await skillBody(host)).toContain('New guide.')
    latest = '1.0.0'
    expect((await sync.syncCliCatalogNow()).changed).toBe(1)
    expect(await skillBody(host)).toContain('Original guide.')
    expect((await host.readCliToolState())!.tools[ID].current).toBe(latest)
    await host.setCliToolDisabled(ID, true)
    latest = '2.0.0'
    await sync.syncCliCatalogNow()
    expect((await host.readCliToolState())!.tools[ID]).toMatchObject({ current: latest, disabled: true })
    expect((await host.readCurrentToolSkills())!.skills).toEqual([])
    expect(existsSync(join(dir, 'cli', 'tools', ID))).toBe(false)
    await host.setCliToolDisabled(ID, false)
    expect(await skillBody(host)).toContain('New guide.')
    await host.removeCliTool(ID)
    await sync.syncCliCatalogNow()
    expect(downloadCliPackage).toHaveBeenCalledTimes(2)
    expect((await host.readCliToolState())!.tools[ID]).toBeUndefined()
  })

  it.each(['uninstall', 'reinstall', 'revoke', 'retarget', 'disable'])('respects a concurrent %s during a cross-version delivery', async action => {
    const v1 = bundleOf('1.0.0')
    const v2 = bundleOf('2.0.0')
    const versions = [versionEntry('2.0.0', v2), versionEntry('1.0.0', v1)]
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<Uint8Array>()
    let latest = '2.0.0'
    let revoked = false
    const { host, sync, catalog } = await load({
      fetchCliCatalog: async () => served([tool(versions, { latest, revoked })]),
      downloadCliPackage: () => { started.resolve(); return pending.promise },
    })
    await host.installCatalogBundle(v1.bytes, v1.ref)
    const run = sync.syncCliCatalogNow()
    await started.promise
    if (action === 'uninstall' || action === 'reinstall') await host.removeCliTool(ID)
    if (action === 'reinstall') await host.installCatalogBundle(v1.bytes, v1.ref)
    if (action === 'disable') await host.setCliToolDisabled(ID, true)
    if (action === 'retarget' || action === 'revoke') {
      latest = '1.0.0'
      revoked = action === 'revoke'
      await catalog.fetchCliCatalog()
    }
    const before = (await host.readCliToolState())!.tools[ID]
    pending.resolve(v2.bytes)
    const result = await run
    const after = (await host.readCliToolState())!.tools[ID]
    if (action === 'disable') {
      expect(after).toMatchObject({ current: '2.0.0', disabled: true })
      expect(existsSync(join(dir, 'cli', 'tools', ID))).toBe(false)
    } else {
      expect(after).toEqual(before)
      expect(result.installed).toEqual([])
    }
  })

  it('treats a repeated install as a no-op only for the exact current bundle', async () => {
    const first = bundleOf('1.0.0')
    const downloadCliPackage = vi.fn()
    let target = first
    const { host, catalog } = await load({
      fetchCliCatalog: async () => served([tool([versionEntry(target.ref.version, target)], { latest: target.ref.version })]),
      downloadCliPackage,
    })
    await host.installCatalogBundle(first.bytes, first.ref)
    const before = (await host.readCliToolState())!.tools[ID]
    const request = () => catalog.installCliTool({ id: ID, version: target.ref.version })
    expect((await request()).installed?.current).toBe('1.0.0')
    target = bundleOf('1.0.0', { revision: 2 })
    await expect(request()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
    target = bundleOf('2.0.0')
    await expect(request()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(downloadCliPackage).not.toHaveBeenCalled()
    const after = (await host.readCliToolState())!.tools[ID]
    expect(after.installId).toBe(before.installId)
    expect(after.current).toBe('1.0.0')
    expect(after.versions['1.0.0'].bundle).toEqual(before.versions['1.0.0'].bundle)
  })

  it.each(['removed during catalog read', 'installed during download', 'installed then removed during download'])('does not overwrite concurrent changes on first install: %s', async action => {
    const first = bundleOf('1.0.0')
    const next = bundleOf('2.0.0')
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<void>()
    const read = action === 'removed during catalog read'
    const pause = () => { started.resolve(); return pending.promise }
    const downloadCliPackage = vi.fn(async () => { if (!read) await pause(); return next.bytes })
    const { host, catalog } = await load({
      fetchCliCatalog: async () => {
        if (read) await pause()
        return served([tool([versionEntry('2.0.0', next), versionEntry('1.0.0', first)], { latest: '2.0.0' })])
      },
      downloadCliPackage,
    })
    if (read) await host.installCatalogBundle(first.bytes, first.ref)
    const request = catalog.installCliTool({ id: ID, version: '2.0.0' })
    await started.promise
    if (!read) await host.installCatalogBundle(first.bytes, first.ref)
    const removed = action !== 'installed during download'
    if (removed) await host.removeCliTool(ID)
    pending.resolve()
    await expect(request).rejects.toMatchObject({ code: removed ? 'NOT_FOUND' : 'VERSION_CONFLICT' })
    expect(downloadCliPackage).toHaveBeenCalledTimes(read ? 0 : 1)
    expect((await host.readCliToolState())!.tools[ID]?.current).toBe(removed ? undefined : '1.0.0')
  })

  it('does not lend a cancelled first-install write to a new install after removal', async () => {
    const first = bundleOf('1.0.0')
    const target = bundleOf('2.0.0')
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<Uint8Array>()
    const downloadCliPackage = vi.fn(async () => { started.resolve(); return pending.promise })
    const { host, catalog } = await load({
      fetchCliCatalog: async () => served([tool([versionEntry('2.0.0', target)], { latest: '2.0.0' })]), downloadCliPackage,
    })
    const obsolete = catalog.installCliTool({ id: ID, version: '2.0.0' })
    await started.promise
    await host.installCatalogBundle(first.bytes, first.ref)
    await host.removeCliTool(ID)
    const { tools, source } = (await catalog.loadCatalog())!
    const fresh = catalog.downloadAndInstall(tools[0].versions[0], source, new AbortController().signal)
    pending.resolve(target.bytes)
    await Promise.all([expect(obsolete).rejects.toMatchObject({ code: 'NOT_FOUND' }), fresh])
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)
    expect((await host.readCliToolState())!.tools[ID].current).toBe('2.0.0')
  })

  it.each(['target', 'package', 'source', 'network'])('ignores a stale delivery failure after a change of %s', async action => {
    const original = bundleOf('1.0.0')
    const current = versionEntry('1.0.0', original)
    const pending = Promise.withResolvers<Uint8Array>()
    const started = Promise.withResolvers<void>()
    let target = versionEntry('2.0.0', bundleOf('2.0.0'))
    let latest = '2.0.0'
    const { host, sync, catalog } = await load({
      fetchCliCatalog: async () => served([tool([target, current], { latest })]),
      downloadCliPackage: () => { started.resolve(); return pending.promise },
    })
    await host.installCatalogBundle(original.bytes, original.ref)
    const run = sync.syncCliCatalogNow()
    await started.promise
    if (action === 'source') {
      const registry = await import('../../../src/main/store/registry.service')
      vi.mocked(registry.getPrimaryRegistry).mockReturnValue({ ...PRIMARY, url: 'http://other.test' })
    } else if (action === 'package') {
      target = versionEntry('2.0.0', bundleOf('2.0.0', { revision: 2 }))
    } else latest = '1.0.0'
    await catalog.fetchCliCatalog()
    if (action === 'network') pending.reject(new Error('offline'))
    else pending.resolve(Buffer.from('corrupt'))
    const result = await run
    expect((await host.getCliToolsOverview()).deliveryFailures).toEqual([])
    expect(result.failed).toEqual([])
    expect((await host.readCliToolState())!.tools[ID].current).toBe('1.0.0')
  })

  it.each(['uninstall', 'reinstall', 'unchanged', 'unreadable state'])('counts a download timeout only for a relevant installation: %s', async action => {
    const first = bundleOf('1.0.0')
    const next = bundleOf('2.0.0')
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<Uint8Array>()
    const { host, sync } = await load({
      fetchCliCatalog: async () => served([tool([versionEntry('2.0.0', next), versionEntry('1.0.0', first)], { latest: '2.0.0' })]),
      downloadCliPackage: () => { started.resolve(); return pending.promise },
    })
    await host.installCatalogBundle(first.bytes, first.ref)
    const run = sync.syncCliCatalogNow()
    await started.promise
    if (action === 'uninstall' || action === 'reinstall') await host.removeCliTool(ID)
    if (action === 'reinstall') await host.installCatalogBundle(first.bytes, first.ref)
    const { CliToolStore } = await import('../../../src/main/services/cli-tools/store')
    if (action === 'unreadable state') vi.spyOn(CliToolStore.prototype, 'readState').mockRejectedValueOnce(new Error('state unavailable'))
    pending.reject(new Error('download timed out'))
    const result = await run
    const relevant = action === 'unchanged' || action === 'unreadable state'
    expect(result.failed).toEqual(relevant ? [{ id: ID, version: '2.0.0' }] : [])
    expect((await host.readCliToolState())!.deliveryFailures).toBeUndefined()
    expect(console.warn).toHaveBeenCalledTimes(relevant ? 1 : 0)
    if (relevant) expect(console.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      tool: `${ID}@2.0.0`, reason: 'download timed out',
      ...(action === 'unreadable state' ? { check: 'state unavailable' } : {}),
    }))
  })

  it('keeps the old version when a target fails, remembers the refusal and clears it on uninstall', async () => {
    const v1 = bundleOf('1.0.0')
    const v2 = bundleOf('2.0.0')
    const downloadCliPackage = vi.fn(async () => Buffer.from('corrupt'))
    const { host, sync, catalog } = await load({
      fetchCliCatalog: async () => served([tool([versionEntry('2.0.0', v2), versionEntry('1.0.0', v1)], { latest: '2.0.0' })]),
      downloadCliPackage,
    })
    await host.installCatalogBundle(v1.bytes, v1.ref)
    const before = (await host.readCliToolState())!.tools[ID]
    expect((await sync.syncCliCatalogNow()).failed).toEqual([{ id: ID, version: '2.0.0' }])
    await catalog.fetchCliCatalog()
    expect((await host.readCliToolState())!.tools[ID]).toEqual(before)
    expect((await host.getCliToolsOverview()).deliveryFailures).toHaveLength(1)
    await host.removeCliTool(ID)
    expect((await host.getCliToolsOverview()).deliveryFailures).toEqual([])
  })

  it('does not silently change a JS installation to native under the same tool ID', async () => {
    const js = bundleOf('1.0.0')
    const platform = `${process.platform}-${process.arch}`
    const entry = { version: '2.0.0', platforms: [platform], platformBundles: { [platform]: versionEntry('2.0.0').bundle } }
    const downloadCliPackage = vi.fn()
    const { host, sync } = await load({
      fetchCliCatalog: async () => served([tool([entry, versionEntry('1.0.0', js)], { latest: '2.0.0' })]), downloadCliPackage,
    })
    await host.installCatalogBundle(js.bytes, js.ref)
    await sync.syncCliCatalogNow()
    expect(downloadCliPackage).not.toHaveBeenCalled()
    expect((await host.readCliToolState())!.tools[ID].current).toBe('1.0.0')
  })

  it('clears only the failed target when a signed retry reuses unchanged installed metadata', async () => {
    const presetDir = join(dir, 'trust')
    mkdirSync(presetDir)
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const key = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64')
    writeFileSync(join(presetDir, 'trusted-keys.json'), JSON.stringify({ schema: 'halo.cli.trust/1', keys: [{ keyId: 'k', alg: 'ed25519', publicKey: key }] }))
    const signer = (bytes: Uint8Array) => ({
      alg: 'ed25519', keyId: 'k', value: sign(null, Buffer.concat([Buffer.from('halo.cli.bundle/1\n'), bytes]), privateKey).toString('base64'),
    })
    const v1 = bundleOf('1.0.0', { sign: signer })
    const v2 = bundleOf('2.0.0', { sign: signer })
    const downloadCliPackage = downloads(v1).mockResolvedValueOnce(Buffer.from('corrupt'))
    const { host, sync, catalog } = await load({
      fetchCliCatalog: async () => served([tool([versionEntry('1.0.0', v1), versionEntry('2.0.0', v2)])]), downloadCliPackage,
    }, presetDir)
    await host.installCatalogBundle(v1.bytes, v1.ref)
    await host.installCatalogBundle(v2.bytes, v2.ref)
    const before = (await host.readCliToolState())!.tools[ID].versions['1.0.0']
    expect((await sync.syncCliCatalogNow()).failed).toEqual([{ id: ID, version: '1.0.0' }])
    expect((await host.getCliToolsOverview()).deliveryFailures).toHaveLength(1)
    expect((await sync.syncCliCatalogNow()).failed).toEqual([])
    const installed = (await host.readCliToolState())!.tools[ID]
    expect(installed.current).toBe('1.0.0')
    expect(installed.versions['1.0.0']).toEqual(before)
    await catalog.fetchCliCatalog()
    expect((await host.getCliToolsOverview()).deliveryFailures).toEqual([])
  })

  it('revalidates a previous build under current trust before activating it', async () => {
    const presetDir = join(dir, 'trust')
    mkdirSync(presetDir)
    const v1 = bundleOf('1.0.0')
    const v2 = bundleOf('2.0.0')
    const downloadCliPackage = downloads(v1, v2)
    const { host, sync } = await load({
      fetchCliCatalog: async () => served([tool([versionEntry('1.0.0', v1)])]), downloadCliPackage,
    }, presetDir)
    await host.installCatalogBundle(v1.bytes, v1.ref)
    await host.installCatalogBundle(v2.bytes, v2.ref)
    const { publicKey } = generateKeyPairSync('ed25519')
    const key = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64')
    for (const trust of ['{', JSON.stringify({ schema: 'halo.cli.trust/1', keys: [{ keyId: 'k', alg: 'ed25519', publicKey: key }] })]) {
      writeFileSync(join(presetDir, 'trusted-keys.json'), trust)
      expect((await sync.syncCliCatalogNow()).failed).toEqual([{ id: ID, version: '1.0.0' }])
      expect((await host.readCliToolState())!.tools[ID].current).toBe('2.0.0')
    }
    expect(downloadCliPackage).toHaveBeenCalledTimes(2)
  })

  it('does not infer automatic ownership from a manually removed pending directory', async () => {
    const builds = ['1.0.0', '2.0.0', '3.0.0', '4.0.0'].map(version => bundleOf(version))
    const versions = builds.map(build => versionEntry(build.ref.version, build))
    let latest = '2.0.0'
    const { host, sync, catalog } = await load({
      fetchCliCatalog: async () => served([tool(versions, { latest })]), downloadCliPackage: downloads(...builds),
    })
    await catalog.installCliTool({ id: ID, version: latest })
    const two = (await host.readCliToolState())!.tools[ID].versions[latest].dir
    await host.removeCliTool(ID)
    expect((await host.readCliToolState())!.pendingCleanup).toContain(two)
    latest = '1.0.0'
    await catalog.installCliTool({ id: ID, version: latest })
    for (latest of ['2.0.0', '3.0.0', '4.0.0']) expect((await sync.syncCliCatalogNow()).failed).toEqual([])
    const state = (await host.readCliToolState())!
    expect(state.tools[ID].versions['2.0.0'].dir).toBe(two)
    expect(state.tools[ID].versions['2.0.0'].autoCached).toBeUndefined()
    expect(state.pendingCleanup).toBeUndefined()
  })

  it('retains automatic provenance when a retired copy is reused before restart', async () => {
    const builds = ['1.0.0', '2.0.0', '3.0.0', '4.0.0', '5.0.0'].map(version => bundleOf(version))
    const versions = builds.map(build => versionEntry(build.ref.version, build))
    let latest = '1.0.0'
    const { host, sync, catalog } = await load({
      fetchCliCatalog: async () => served([tool(versions, { latest })]), downloadCliPackage: downloads(...builds),
    })
    await catalog.installCliTool({ id: ID, version: latest })
    const change = async (version: string) => {
      latest = version
      expect((await sync.syncCliCatalogNow()).failed).toEqual([])
      return (await host.readCliToolState())!
    }
    const two = (await change('2.0.0')).tools[ID].versions['2.0.0'].dir
    await change('3.0.0')
    expect((await change('4.0.0')).pendingCleanup).toContain(two)
    expect((await change('2.0.0')).pendingCleanup).not.toContain(two)
    await change('4.0.0')
    const state = await change('5.0.0')
    expect(Object.keys(state.tools[ID].versions).sort()).toEqual(['1.0.0', '4.0.0', '5.0.0'])
    expect(state.pendingCleanup).toContain(two)
    expect(existsSync(join(dir, 'cli', two))).toBe(true)
  })

  it('retires only new automatic copies after a successful switch and cancels cleanup on rollback', async () => {
    const builds = ['1.0.0', '2.0.0', '3.0.0', '4.0.0'].map(version => bundleOf(version))
    const versions = builds.map(build => versionEntry(build.ref.version, build))
    let latest = '1.0.0'
    const fetchCliCatalog = async () => served([delivered(versions, { latest })])
    const downloadCliPackage = downloads(...builds)
    const presetDir = presetOf('0.9.0')
    const { sync, host } = await load({ fetchCliCatalog, downloadCliPackage }, presetDir)
    await host.installCatalogBundle(builds[0].bytes, builds[0].ref)
    const change = async (version: string) => { latest = version; return sync.syncCliCatalogNow() }
    await change('2.0.0')
    await change('3.0.0')
    const before = (await host.readCliToolState())!.tools[ID]
    expect(before.versions['1.0.0'].autoCached).toBeUndefined()
    expect(before.versions['2.0.0'].autoCached).toBe(true)
    const two = before.versions['2.0.0'].dir
    const three = before.versions['3.0.0'].dir
    downloadCliPackage.mockResolvedValueOnce(Buffer.from('bad download'))
    expect((await change('4.0.0')).failed).toEqual([{ id: ID, version: '4.0.0' }])
    const failed = (await host.readCliToolState())!
    expect(failed.tools[ID]).toEqual(before)
    expect(failed.pendingCleanup).toBeUndefined()
    expect((await change('4.0.0')).failed).toEqual([])
    const advanced = (await host.readCliToolState())!
    expect(Object.keys(advanced.tools[ID].versions).sort()).toEqual(['0.9.0', '1.0.0', '3.0.0', '4.0.0'])
    expect(advanced.pendingCleanup).toEqual([two])
    expect(existsSync(join(dir, 'cli', two))).toBe(true)
    expect((await change('2.0.0')).failed).toEqual([])
    const rollback = (await host.readCliToolState())!
    expect(rollback.tools[ID].current).toBe('2.0.0')
    expect(rollback.pendingCleanup).toEqual([three])
    expect(rollback.tools[ID].versions['4.0.0'].autoCached).toBe(true)
    const next = await load({ fetchCliCatalog, downloadCliPackage }, presetDir)
    await next.host.prepareCliTools()
    expect(existsSync(join(dir, 'cli', two))).toBe(true)
    expect(existsSync(join(dir, 'cli', three))).toBe(false)
    const restored = (await next.host.readCliToolState())!
    expect(restored.pendingCleanup).toBeUndefined()
    expect(restored.tools[ID].current).toBe('2.0.0')
    expect(restored.tools[ID].versions['0.9.0']).toEqual(before.versions['0.9.0'])
    expect(restored.tools[ID].versions['1.0.0']).toEqual(before.versions['1.0.0'])
  })

  it('can upgrade a preset, fall back to it and then take a lower live target', async () => {
    const shipped = bundleOf('2.0.0')
    const older = bundleOf('0.9.0')
    let body = catalogBody([delivered([versionEntry('2.0.0', shipped)])])
    const downloadCliPackage = downloads(shipped, older)
    const { sync, host } = await load({ fetchCliCatalog: vi.fn(async () => ({ status: 'ok', document: body })), downloadCliPackage }, presetOf('1.0.0'))

    expect((await sync.syncCliCatalogNow()).installed).toEqual([{ id: ID, version: '2.0.0' }])
    expect((await host.readCliToolState())!.tools[ID].current).toBe('2.0.0')

    // Every approved version withdrawn: the catalog no longer marks the tool, the device still does.
    body = catalogBody([delivered([])])
    const result = await sync.syncCliCatalogNow()
    expect(result.installed).toEqual([])
    let record = (await host.readCliToolState())!.tools[ID]
    expect(record.current).toBe('1.0.0')
    expect(record.versions['2.0.0'].withdrawn).toBe(true)
    expect(record.autoInstall).toBe(true)

    body = catalogBody([delivered([versionEntry('0.9.0', older)])])
    await sync.syncCliCatalogNow()
    record = (await host.readCliToolState())!.tools[ID]
    expect(record.current).toBe('0.9.0')
    expect(record.versions['1.0.0'].source).toBe('preset')
    expect(record.versions['2.0.0']).toBeUndefined()
    expect((await host.readCliToolState())!.pendingCleanup).toEqual([expect.stringContaining('/2.0.0-')])
    expect(downloadCliPackage).toHaveBeenCalledTimes(2)
  })

  it('remembers a refused bundle for background reads until the catalog changes it, retries it on Sync, and retries a network fault', async () => {
    const hcli = writePackage(pkgs, { version: '1.0.0' })
    const broken = bundleOf('1.0.0', { hcli, editJson: json => { (json.cli as Record<string, unknown>).integrity = `sha256-${'A'.repeat(43)}=` } })
    const fixed = bundleOf('1.0.0', { hcli, revision: 2 })
    let body = catalogBody([delivered([versionEntry('1.0.0', broken)])])
    const downloadCliPackage = downloads(broken, fixed)
    const { sync, host } = await load({ fetchCliCatalog: vi.fn(async () => ({ status: 'ok', document: body })), downloadCliPackage })
    vi.useFakeTimers({ toFake: ['Date'] })
    const later = (): void => { vi.setSystemTime(Date.now() + sync.CLI_CATALOG_FRESH_MS) }

    expect((await sync.requestCliCatalogSync('focus'))!.failed).toEqual([{ id: ID, version: '1.0.0' }])
    expect((await host.getCliToolsOverview()).deliveryFailures).toEqual([{ id: ID, name: 'Example tool', version: '1.0.0', code: 'DIGEST_MISMATCH' }])
    later()
    expect((await sync.requestCliCatalogSync('focus'))!.failed).toEqual([])
    expect(downloadCliPackage).toHaveBeenCalledTimes(1)
    // The user's Sync tries the remembered version once more.
    expect((await sync.syncCliCatalogNow()).failed).toEqual([{ id: ID, version: '1.0.0' }])
    expect(downloadCliPackage).toHaveBeenCalledTimes(2)

    body = catalogBody([delivered([versionEntry('1.0.0', fixed)])])
    downloadCliPackage.mockRejectedValueOnce(new Error('socket hang up'))
    later()
    expect((await sync.requestCliCatalogSync('focus'))!.failed).toEqual([{ id: ID, version: '1.0.0' }])
    expect((await host.getCliToolsOverview()).deliveryFailures).toEqual([])
    later()
    expect((await sync.requestCliCatalogSync('focus'))!.installed).toEqual([{ id: ID, version: '1.0.0' }])
    expect(downloadCliPackage).toHaveBeenCalledTimes(4)
  })

  it('names a refused delivery by the catalog\'s display name, and by its ID only when the catalog gives none', async () => {
    const shipped = bundleOf('1.0.0')
    const downloadCliPackage = vi.fn(async () => Buffer.from('corrupted on the way'))
    let body = catalogBody([delivered([versionEntry('1.0.0', shipped)], { displayName: 'Report Builder' })])
    const { sync, host } = await load({ fetchCliCatalog: vi.fn(async () => ({ status: 'ok', document: body })), downloadCliPackage })

    await sync.syncCliCatalogNow()
    expect((await host.getCliToolsOverview()).deliveryFailures).toEqual([{ id: ID, name: 'Report Builder', version: '1.0.0', code: 'DIGEST_MISMATCH' }])

    body = catalogBody([delivered([versionEntry('1.0.0', shipped)], { displayName: undefined })])
    await sync.syncCliCatalogNow()
    expect((await host.getCliToolsOverview()).deliveryFailures).toEqual([{ id: ID, version: '1.0.0', code: 'DIGEST_MISMATCH' }])
  })

  it('installs a remembered refusal on Sync once the bundle arrives intact, and clears the record', async () => {
    const shipped = bundleOf('1.0.0')
    const downloadCliPackage = downloads(shipped)
    downloadCliPackage.mockResolvedValueOnce(Buffer.from('corrupted on the way'))
    const body = catalogBody([delivered([versionEntry('1.0.0', shipped)])])
    const { sync, host } = await load({ fetchCliCatalog: vi.fn(async () => ({ status: 'ok', document: body })), downloadCliPackage })

    expect((await sync.requestCliCatalogSync('startup'))!.failed).toEqual([{ id: ID, version: '1.0.0' }])
    expect((await host.getCliToolsOverview()).deliveryFailures).toHaveLength(1)
    expect((await sync.syncCliCatalogNow()).installed).toEqual([{ id: ID, version: '1.0.0' }])
    expect((await host.getCliToolsOverview()).deliveryFailures).toEqual([])
  })

  it('reads on events only when due; the user\'s Sync always reads', async () => {
    const fetchCliCatalog = vi.fn(async () => served([]))
    const { sync } = await load({ fetchCliCatalog })
    vi.useFakeTimers({ toFake: ['Date'] })

    expect(await sync.requestCliCatalogSync('startup')).not.toBeNull()
    expect(await sync.requestCliCatalogSync('focus')).toBeNull()
    await sync.syncCliCatalogNow()
    vi.setSystemTime(Date.now() + sync.CLI_CATALOG_FRESH_MS)
    expect(await sync.requestCliCatalogSync('resume')).not.toBeNull()
    expect(fetchCliCatalog).toHaveBeenCalledTimes(3)
  })
})

describe('cli catalog: version order and what this device can install', () => {
  const elsewhere = process.platform === 'win32' ? 'linux-x64' : 'win32-x64'

  it('orders prereleases by number: rc.10 is delivered and offered over rc.9', async () => {
    const rc9 = bundleOf('1.0.0-rc.9')
    const rc10 = bundleOf('1.0.0-rc.10')
    let body = catalogBody([tool([versionEntry('1.0.0-rc.9', rc9)], { latest: '1.0.0-rc.9' })])
    const { catalog, sync, host } = await load({ fetchCliCatalog: vi.fn(async () => ({ status: 'ok', document: body })), downloadCliPackage: downloads(rc9, rc10) })

    const [listed] = catalog.parseCliCatalog(catalogBody([tool([versionEntry('1.0.0-rc.9'), versionEntry('1.0.0-rc.10')], { latest: '', source: 'builtin', autoInstall: true })]))
    expect(sync.planDelivery(listed, undefined, undefined)).toEqual({ action: 'install', version: '1.0.0-rc.10' })

    await catalog.installCliTool({ id: ID, version: '1.0.0-rc.9' })
    body = catalogBody([tool([versionEntry('1.0.0-rc.10', rc10), versionEntry('1.0.0-rc.9', rc9)], { latest: '1.0.0-rc.10' })])
    await sync.syncCliCatalogNow()
    expect((await host.readCliToolState())!.tools[ID].current).toBe('1.0.0-rc.10')
  })

  it('chooses the highest compatible target below the ceiling; revocation still reads every listed version', async () => {
    const shipped = bundleOf('1.0.0')
    const next = bundleOf('1.5.0')
    let body = catalogBody([tool([versionEntry('1.0.0', shipped)])])
    const { catalog, sync, host } = await load({ fetchCliCatalog: vi.fn(async () => ({ status: 'ok', document: body })), downloadCliPackage: downloads(shipped, next) })
    await catalog.installCliTool({ id: ID, version: '1.0.0' })

    body = catalogBody([tool([
      versionEntry('3.0.0', FAKE, { platforms: [elsewhere] }),
      versionEntry('2.0.0', FAKE, { minNode: '999' }),
      versionEntry('1.0.0', shipped),
    ], { latest: '3.0.0' })])
    expect((await sync.syncCliCatalogNow()).updates).toBe(0)
    let record = (await host.readCliToolState())!.tools[ID]
    expect(record).not.toHaveProperty('catalogUpdate')
    expect(record.versions['1.0.0'].withdrawn).toBeUndefined()

    body = catalogBody([tool([
      versionEntry('3.0.0', FAKE, { platforms: [elsewhere] }),
      versionEntry('4.0.0'),
      versionEntry('1.5.0', next),
      versionEntry('1.0.0', shipped),
    ], { latest: '3.0.0' })])
    const listing = (await catalog.fetchCliCatalog()).tools[0]
    expect(listing.latest).toBe('1.5.0')
    expect(listing.versions.filter(v => v.supported).map(v => v.version)).toEqual(['1.5.0'])
    await sync.syncCliCatalogNow()
    expect((await host.readCliToolState())!.tools[ID].current).toBe('1.5.0')

    body = catalogBody([tool([versionEntry('3.0.0', FAKE, { platforms: [elsewhere] })], { latest: '3.0.0', revoked: true })])
    await sync.syncCliCatalogNow()
    record = (await host.readCliToolState())!.tools[ID]
    expect(record.revoked).toBe(true)
    expect(record).not.toHaveProperty('catalogUpdate')
  })
})

describe('cli catalog: one switch', () => {
  const app = (): EventEmitter => electron.app as EventEmitter
  const powerMonitor = (): EventEmitter => electron.powerMonitor as EventEmitter

  // Earlier tests load the module several times; only the last copy is stopped.
  beforeEach(() => {
    app().removeAllListeners()
    powerMonitor().removeAllListeners()
  })

  it('never reads a store that does not declare command-line tools, and watches nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const fetchCliCatalog = vi.fn(async () => served([]))
    const serverFeatures = vi.fn(async () => ({ cliTools: false }))
    const { catalog, sync } = await load({ fetchCliCatalog, serverFeatures })

    expect(await sync.startCliCatalogSync()).toBeNull()
    expect(await sync.syncCliCatalogNow()).toEqual({ installed: [], failed: [], changed: 0, updates: 0 })
    expect(await catalog.fetchCliCatalog()).toEqual({ tools: [] })
    expect(fetchCliCatalog).not.toHaveBeenCalled()
    expect(app().listenerCount('browser-window-focus')).toBe(0)
    expect(powerMonitor().listenerCount('resume')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('makes no request at all without a catalog-capable driver', async () => {
    const serverFeatures = vi.fn(async () => ({ cliTools: true }))
    const { sync } = await load({ serverFeatures })
    expect(await sync.startCliCatalogSync()).toBeNull()
    expect(serverFeatures).not.toHaveBeenCalled()
    expect(app().listenerCount('browser-window-focus')).toBe(0)
  })

  it('keeps a declared catalog fresh on focus, wake and the backstop, and lets go when the store stops declaring it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let cliTools = true
    const fetchCliCatalog = vi.fn(async () => served([]))
    const { sync } = await load({ fetchCliCatalog, serverFeatures: async () => ({ cliTools }) })

    expect(await sync.startCliCatalogSync()).not.toBeNull()
    expect(app().listenerCount('browser-window-focus')).toBe(1)
    expect(powerMonitor().listenerCount('resume')).toBe(1)
    expect(vi.getTimerCount()).toBe(1)
    await sync.requestCliCatalogSync('page')
    expect(app().listenerCount('browser-window-focus')).toBe(1)

    cliTools = false
    expect(await sync.requestCliCatalogSync('page')).toBeNull()
    expect(app().listenerCount('browser-window-focus')).toBe(0)
    expect(powerMonitor().listenerCount('resume')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(fetchCliCatalog).toHaveBeenCalledTimes(1)
  })

  it('keeps watching when the store cannot be reached at launch, and reads the catalog at the first focus after it answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let reachable = false
    const fetchCliCatalog = vi.fn(async () => served([]))
    const serverFeatures = vi.fn(async () => (reachable ? { cliTools: true } : undefined))
    const { sync } = await load({ fetchCliCatalog, serverFeatures })

    expect(await sync.startCliCatalogSync()).toBeNull()
    expect(app().listenerCount('browser-window-focus')).toBe(1)
    expect(powerMonitor().listenerCount('resume')).toBe(1)
    expect(vi.getTimerCount()).toBe(1)

    // Still unreachable and backing off: a focus asks nothing of the catalog.
    expect(await sync.requestCliCatalogSync('focus')).toBeNull()

    reachable = true
    vi.advanceTimersByTime(sync.CLI_CATALOG_RETRY_MS)
    app().emit('browser-window-focus')
    await vi.waitFor(() => expect(fetchCliCatalog).toHaveBeenCalledTimes(1))
    expect(app().listenerCount('browser-window-focus')).toBe(1)
  })
})

describe('cli catalog: removing a tool takes its skill files', () => {
  it('deletes a removed version\'s stored skill at once, and the rest with the tool', async () => {
    const v1 = bundleOf('1.0.0', { skill: { 'SKILL.md': '---\ndescription: First.\n---\nOne.\n' } })
    const v2 = bundleOf('2.0.0', { skill: { 'SKILL.md': '---\ndescription: Second.\n---\nTwo.\n' } })
    let latest = '1.0.0'
    const versions = [versionEntry('2.0.0', v2), versionEntry('1.0.0', v1)]
    const { catalog, host, sync } = await load({ fetchCliCatalog: async () => served([tool(versions, { latest })]), downloadCliPackage: downloads(v1, v2) })
    await catalog.installCliTool({ id: ID, version: latest })
    latest = '2.0.0'
    expect((await sync.syncCliCatalogNow()).installed).toEqual([{ id: ID, version: latest }])
    const skills = join(dir, 'cli', 'skills')
    expect(readdirSync(skills)).toHaveLength(2)

    await host.removeCliToolVersion(ID, '1.0.0')
    expect(readdirSync(skills)).toEqual([(await host.readCliToolState())!.tools[ID].versions['2.0.0'].skill!.sha256])
    await host.removeCliTool(ID)
    expect(readdirSync(skills)).toEqual([])
  })
})
