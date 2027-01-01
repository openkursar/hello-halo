import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CliToolStore } from '../../../../src/main/services/cli-tools'
import { readBundle } from '../../../../src/main/services/cli-tools/contract/bundle'
import { physicalFiles } from '../../../../src/main/services/cli-tools/physical-files'
import { buildAsar } from './asar-fixture'
import { buildBundle, integrityOfFiles, makeTempDir, writePackage, type Files, type PackageSpec } from './helpers'

const id = 'com.example.tool'
const commands = [{ name: 'tool', entry: 'bin/run.cjs' }, { name: 'module', entry: 'bin/entry.mjs' }, { name: 'bare', entry: 'bin/cli' }]
const payload = {
  'bin/run.cjs': `const fs = require('node:fs'); const p = require('node:path');
    const helper = p.resolve(__dirname, '../../helpers/test.cjs');
    console.log(JSON.stringify([require('dep'), fs.readFileSync(p.join(__dirname,'../data/sample.txt'),'utf8'),
      fs.existsSync(helper) ? require(helper) : null, ...process.argv.slice(2)]))`,
  'bin/entry.mjs': `console.log(JSON.stringify((await import('../data/' + process.argv[2] + '.mjs')).default))`,
  'bin/cli': `#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))`,
  'node_modules/dep/package.json': '{"main":"lib.cjs"}',
  'node_modules/dep/lib.cjs': 'module.exports = 42',
  'data/sample.txt': 'hello', 'data/sample.mjs': 'export default 123',
}
let dir: string
let root: string
const fs = physicalFiles()

beforeEach(() => {
  dir = realpathSync(makeTempDir())
  root = join(dir, 'client')
})

afterEach(async () => {
  async function unlock(path: string) {
    const stat = await fs.lstat(path)
    await fs.chmod(path, stat.isDirectory() ? 0o755 : 0o644)
    if (stat.isDirectory()) for (const name of await fs.readdir(path)) await unlock(join(path, name))
  }
  await unlock(dir)
  await fs.rm(dir, { recursive: true, force: true })
})

function store(helper?: string) {
  if (helper) writeFileSync(join(dir, 'test.cjs'), `module.exports = ${JSON.stringify(helper)}`)
  return new CliToolStore({ root, runtimePath: process.execPath, runtimeNodeVersion: process.versions.node,
    supportFiles: helper ? { productDir: dir, files: [{ source: 'test.cjs', target: 'helpers/test.cjs' }] } : undefined })
}

function pack(version = '1.0.0', files: Files = payload, override: PackageSpec = {}) {
  const hcli = writePackage(dir, { version, commands, payload: {}, integrity: integrityOfFiles(files),
    extra: { 'payload.asar': buildAsar(files) }, ...override })
  const { bytes, ref } = buildBundle({ hcli })
  return { hcli, bytes, ref: { ...ref, asar: true as const } }
}

async function verified(pkg = pack()) {
  return readBundle(pkg.bytes, pkg.ref, { mode: 'off', keys: new Map() })
}

function launch(name: string, ...args: string[]) {
  const bin = join(root, 'tools', id, 'bin')
  const output = process.platform === 'win32'
    ? execFileSync('cmd.exe', ['/d', '/c', `${name}.cmd`, ...args], { cwd: bin, encoding: 'utf8' })
    : execFileSync(join(bin, name), args, { cwd: dir, encoding: 'utf8' })
  return JSON.parse(output)
}

it('runs the physical archive directly with CJS, dynamic ESM, extensionless entries, resources and sibling support', async () => {
  const cli = store('first')
  const pkg = pack()
  const result = await cli.importBundle(await verified(pkg), 'catalog', true)
  expect(result.integrity).toBe(integrityOfFiles(payload))
  const record = (await cli.readState()).tools[id].versions[result.version]
  const archive = join(root, record.dir, 'payload.asar')
  expect((await fs.lstat(archive)).isFile()).toBe(true)
  expect((await fs.lstat(archive)).mode & 0o200).toBe(0)
  expect(existsSync(join(root, record.dir, 'payload'))).toBe(false)
  expect(await cli.verifyVersion(id, result.version)).toBe(true)
  expect(launch('tool', 'hello world')).toEqual([42, 'hello', 'first', 'hello world'])
  expect(launch('module', 'sample')).toBe(123)
  expect(launch('bare', 'ok')).toEqual(['ok'])
  const changed = store('second')
  await changed.syncLaunchers()
  expect(launch('tool')).toEqual([42, 'hello', 'second'])
  expect(await changed.removeTool(id)).toEqual({ deferred: 1 })
  await store().collectPendingCleanup()
  expect(existsSync(join(root, record.dir))).toBe(false)
})

it('keeps the active version on damaged rollback and refuses a different payload of the same version', async () => {
  const cli = store()
  const first = await verified()
  await cli.importBundle(first, 'catalog', true)
  await cli.importBundle(await verified(pack('2.0.0')), 'catalog', true)
  const tool = (await cli.readState()).tools[id]
  const archive = join(root, tool.versions['1.0.0'].dir, 'payload.asar')
  await fs.chmod(archive, 0o644)
  const bytes = await fs.readFile(archive)
  bytes[bytes.length - 1] ^= 1
  await fs.writeFile(archive, bytes)
  expect(await cli.verifyVersion(id, '1.0.0')).toBe(false)
  await expect(cli.importBundle(first, 'catalog', true)).rejects.toMatchObject({ code: 'DIGEST_MISMATCH' })
  await expect(cli.importBundle(await verified(pack('2.0.0', { ...payload, extra: 'changed' })), 'catalog', true))
    .rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
  expect((await cli.readState()).tools[id].current).toBe('2.0.0')
})

it('accepts only catalog-selected archives and checks entries and original integrity before publication', async () => {
  const cli = store()
  const pkg = pack()
  await expect(cli.previewPackage(pkg.hcli)).rejects.toMatchObject({ code: 'PACKAGE_INVALID' })
  await expect(cli.importBundle({ ...await verified(pkg) }, 'catalog', true)).rejects.toMatchObject({ code: 'PACKAGE_INVALID' })
  for (const [override, code] of [
    [{ commands: [{ name: 'tool', entry: 'missing.js' }] }, 'MANIFEST_INVALID'],
    [{ integrity: integrityOfFiles({}) }, 'DIGEST_MISMATCH'],
    [{ payload: { 'bin/injected.js': '' } }, 'PACKAGE_INVALID'],
  ] satisfies Array<[PackageSpec, string]>) {
    const candidate = pack('1.0.0', payload, override)
    await expect(cli.importBundle(await verified(candidate), 'catalog', true)).rejects.toMatchObject({ code })
  }
  expect((await cli.readState()).tools).toEqual({})
})

it('prepares an offline archive once and preserves the installation on restart', async () => {
  const pkg = pack()
  const presetDir = join(dir, 'presets')
  mkdirSync(presetDir)
  writeFileSync(join(presetDir, `${id}-1.0.0-r1.zip`), pkg.bytes)
  writeFileSync(join(presetDir, 'catalog.json'), JSON.stringify({ schema: 'halo.cli.catalog/2', tools: [
    { id, source: 'builtin', revoked: false, versions: [{ version: '1.0.0', bundle: pkg.ref }] },
  ] }))
  async function boot() {
    vi.resetModules()
    const host = await import('../../../../src/main/services/cli-tools')
    host.initCliTools({ root, presetDir, runtimePath: process.execPath })
    await host.prepareCliTools()
    return (await host.readCliToolState())!.tools[id].versions['1.0.0']
  }
  const record = await boot()
  expect(record.asar).toBeDefined()
  expect(await boot()).toEqual(record)
  expect(launch('tool')).toEqual([42, 'hello', null])
})
