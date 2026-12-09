import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { verifyLinuxSdkDist } from '../../scripts/lib/linux-arm64-sdk-dist.mjs'

const sdk = fileURLToPath(new URL('../../src/sdk/halo-sdk/', import.meta.url))
const buildId = 'ab'.repeat(32)
const filename = 'halo-sdk.linux-arm64.node'
const target = 'aarch64-unknown-linux-gnu'
const binary = `native/${filename}`
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const prebuild = new URL('../../resources/prebuilds/node-pty/linux-arm64/pty.node', import.meta.url)

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'halo-sdk-verify-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const put = async (file, data) => {
    const destination = path.join(directory, file)
    await mkdir(path.dirname(destination), { recursive: true })
    await writeFile(destination, data)
  }
  const pkg = JSON.parse(await readFile(path.join(sdk, 'package.json'), 'utf8'))
  const entries = new Set(['dist/native/binding.js', 'dist/worker/entry.js'])
  for (const match of JSON.stringify(pkg.exports).matchAll(/"\.\/(dist\/[^"\\]+)"/g)) entries.add(match[1])
  const records = []
  for (const file of entries) {
    await put(file.slice(5), 'x')
    records.push({ path: file, sha256: digest('x'), bytes: 1 })
  }
  const runtime = { version: 1, entryPoints: ['dist/index.js'], runtime: records.filter(r => r.path.endsWith('.js')),
    declarations: records.filter(r => r.path.endsWith('.d.ts')),
    assets: ['dist/native/build-info.json', 'dist/native/THIRD-PARTY-NOTICES.txt', `dist/${binary}`] }
  await put('runtime-manifest.json', JSON.stringify(runtime))
  await put('native/THIRD-PARTY-NOTICES.txt', 'Fixture notices')
  const bytes = await readFile(prebuild)
  // Reuse a real shared library and its version-needs table; no foreign code is executed.
  const marker = bytes.indexOf('SetupExitCallback(Napi::Env, Napi::Function, pid_t)::<lambda()>')
  assert.ok(marker > 0)
  bytes.write(buildId, marker)
  const artifact = { filename, platform: 'linux-arm64', target, sha256: digest(bytes) }
  const native = { abiVersion: 1, implementation: 'rust', buildId, artifacts: [artifact] }
  const writeBinary = async data => {
    artifact.sha256 = digest(data)
    await put(binary, data)
    await put('native/build-info.json', JSON.stringify(native))
  }
  await writeBinary(bytes)
  const verify = (options = {}) => verifyLinuxSdkDist({ sdk, directory, host: false, buildId, ...options })
  return { verify, directory, put, bytes, writeBinary, runtime, native, artifact, marker }
}

test('reports Linux-only bytes, identity and actual version needs, not unrelated text', async t => {
  const f = await fixture(t)
  const bytes = Buffer.concat([f.bytes, Buffer.from('GLIBC_2.40 GLIBCXX_3.4.35')])
  await f.writeBinary(bytes)
  assert.deepEqual(await f.verify(), { buildId, target, bytes: bytes.length, sha256: digest(bytes), glibcMax: '2.28', glibcxxMax: '3.4.22' })
  await assert.rejects(f.verify({ host: true }), /SDK native files on disk.*darwin-arm64/)
})

for (const [before, after, expected] of [
  ['GLIBC_2.28', 'GLIBC_2.29', /GLIBC_2.29/],
  ['GLIBCXX_3.4.22', 'GLIBCXX_3.4.26', /GLIBCXX_3.4.26/],
]) {
  test(`rejects a version need beyond ${before.split('_')[0]} baseline`, async t => {
    const f = await fixture(t)
    const offset = f.bytes.indexOf(`${before}\0`)
    assert.ok(offset > 0)
    f.bytes.write(after, offset)
    await f.writeBinary(f.bytes)
    await assert.rejects(f.verify(), expected)
  })
}

test('rejects the wrong ELF machine even with matching manifest and checksum', async t => {
  const f = await fixture(t)
  f.bytes.writeUInt16LE(62, 18)
  await f.writeBinary(f.bytes)
  await assert.rejects(f.verify(), /AArch64 ELF64/)
})

test('rejects stale source in manifest or ELF despite appended expected ID', async t => {
  const f = await fixture(t)
  await assert.rejects(f.verify({ buildId: 'cd'.repeat(32) }), /buildId does not match source/)
  f.bytes.fill(0, f.marker, f.marker + buildId.length)
  await f.writeBinary(Buffer.concat([f.bytes, Buffer.from(buildId)]))
  await assert.rejects(f.verify(), /source buildId marker in a loadable segment/)
})

test('rejects target substitution, extra files and incomplete native records', async t => {
  const f = await fixture(t)
  f.artifact.target = 'aarch64-unknown-linux-musl'
  await f.put('native/build-info.json', JSON.stringify(f.native))
  await assert.rejects(f.verify(), /Incorrect SDK target/)
  f.artifact.target = target
  await f.put('native/build-info.json', JSON.stringify(f.native))
  await f.put('worker/extra.node', 'unexpected')
  await assert.rejects(f.verify(), /SDK native files on disk.*worker\/extra.node/)
  await rm(path.join(f.directory, 'worker/extra.node'))
  await f.put('runtime-manifest.json', JSON.stringify({ ...f.runtime, assets: f.runtime.assets.slice(0, -1) }))
  await assert.rejects(f.verify(), /runtime manifest native assets/)
  await f.put('runtime-manifest.json', JSON.stringify(f.runtime))
  await rm(path.join(f.directory, 'native/THIRD-PARTY-NOTICES.txt'))
  await assert.rejects(f.verify(), /incomplete.*THIRD-PARTY-NOTICES/)
})

test('checks compiler record hashes and SDK exported entries', async t => {
  const f = await fixture(t)
  for (const file of ['index.d.ts', 'index.js']) {
    await f.put(file, 'y')
    await assert.rejects(f.verify(), /SDK runtime checksum mismatch/)
    await f.put(file, 'x')
  }
  await rm(path.join(f.directory, 'native/collaboration.js'))
  await assert.rejects(f.verify(), /incomplete.*native\/collaboration.js/)
})
