import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { prepareLinuxArm64Toolchain } from '../../scripts/lib/linux-arm64-sdk-toolchain.mjs'

const mac = process.platform === 'darwin' && process.arch === 'arm64'
const cache = process.env.HALO_TEST_TOOLCHAIN_CACHE
const triple = 'aarch64-unknown-linux-gnu'
const registry = 'index.crates.io-1949cf8c6b5b557f'
const release = '[toolchain]\nchannel = "1.90.0"\n'

async function fixture(t) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'halo toolchain '))
  t.after(() => fs.rm(work, { recursive: true, force: true }))
  const sdk = path.join(work, 'source'), cache = path.join(work, 'cache')
  await fs.mkdir(sdk)
  await fs.mkdir(path.join(cache, 'archives'), { recursive: true })
  await fs.writeFile(path.join(sdk, 'rust-toolchain.toml'), release)
  await fs.writeFile(path.join(sdk, 'Cargo.lock'), 'version = 4\n')
  return { work, cache, sdk }
}

test('requires absolute paths before reading or modifying the build environment', async () => {
  await assert.rejects(prepareLinuxArm64Toolchain({ sdk: '.', cache: '.', work: '.' }), /absolute/)
})

test('refuses an SDK Rust version without a pinned tool archive', { skip: !mac }, async t => {
  const dirs = await fixture(t)
  await fs.writeFile(path.join(dirs.sdk, 'rust-toolchain.toml'), release.replace('1.90.0', '1.91.0'))
  await assert.rejects(prepareLinuxArm64Toolchain(dirs), /expected Rust 1\.90\.0/)
  await assert.rejects(fs.access(path.join(dirs.work, 'toolchain')), { code: 'ENOENT' })
})

test('refuses ambient Cargo configuration outside the source snapshot', { skip: !mac }, async t => {
  const dirs = await fixture(t)
  await fs.mkdir(path.join(dirs.work, '.cargo'))
  await fs.writeFile(path.join(dirs.work, '.cargo/config.toml'), '[build]\n')
  await assert.rejects(prepareLinuxArm64Toolchain(dirs), /ambient Cargo configuration/)
  await assert.rejects(fs.access(path.join(dirs.work, 'toolchain')), { code: 'ENOENT' })
})

test('compiler wrapper refuses a conflicting clang target in either format', () => {
  const wrapper = new URL('../../scripts/lib/linux-arm64-sdk-cc.sh', import.meta.url)
  for (const args of [['--target=x86_64-linux-gnu'], ['-target', 'x86_64-linux-gnu']]) {
    assert.throws(() => execFileSync('/bin/bash', [fileURLToPath(wrapper), ...args], { stdio: 'pipe' }), /Unexpected Linux ARM64 compiler target/)
  }
})

test('refuses corrupt seeded crate bytes before extracting or downloading any tools', { skip: !mac || !cache }, async t => {
  const dirs = await fixture(t)
  const seed = path.join(dirs.cache, 'cargo-registry', 'cache', registry)
  await fs.mkdir(seed, { recursive: true })
  await fs.writeFile(path.join(seed, 'example-1.0.0.crate'), 'corrupt')
  await fs.writeFile(path.join(dirs.sdk, 'Cargo.lock'), `version = 4\n[[package]]\nname = "example"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${'0'.repeat(64)}"\n`)
  await assert.rejects(prepareLinuxArm64Toolchain(dirs), /SHA-256 mismatch for example-1\.0\.0\.crate/)
  assert.deepEqual(await fs.readdir(path.join(dirs.work, 'toolchain')), [])
})

test('refuses a corrupt cached tool without downloading a replacement or executing it', { skip: !mac || !cache }, async t => {
  const dirs = await fixture(t)
  const filename = `rust-std-1.90.0-${triple}.tar.xz`
  await fs.writeFile(path.join(dirs.cache, 'archives', filename), 'corrupt')
  await assert.rejects(prepareLinuxArm64Toolchain(dirs), /SHA-256 mismatch for rust-std/)
  assert.equal(await fs.readFile(path.join(dirs.cache, 'archives', filename), 'utf8'), 'corrupt')
})

test('produces identical linked Linux ARM64 bytes in two fresh directories, including paths with spaces', { skip: !mac || !cache }, async t => {
  const builds = []
  for (let i = 0; i < 2; i++) {
    const dirs = await fixture(t)
    const { env, tools } = await prepareLinuxArm64Toolchain({ ...dirs, cache })
    assert.ok(!JSON.stringify(tools).includes(dirs.work))
    const options = { cwd: dirs.sdk, env: { HOME: dirs.work, TMPDIR: dirs.work, ...env }, stdio: 'pipe' }
    await fs.writeFile(path.join(dirs.sdk, 'sample.c'), 'const char *c_source(void) { return __FILE__; }\n')
    await fs.writeFile(path.join(dirs.sdk, 'lib.rs'), 'extern "C" { fn c_source() -> *const u8; }\n#[no_mangle] pub unsafe extern "C" fn sample() -> *const u8 { c_source() }\n')
    await fs.writeFile(path.join(dirs.sdk, 'Cargo.toml'), '[package]\nname = "sample"\nversion = "0.1.0"\n[lib]\npath = "lib.rs"\ncrate-type = ["cdylib"]\n')
    execFileSync('arm64-cc', [`--target=${triple}`, '-c', path.join(dirs.sdk, 'sample.c'), '-o', 'sample.o'], options)
    execFileSync('arm64-ar', ['rcs', 'libsample_c.a', 'sample.o'], options)
    execFileSync(env.CARGO, ['generate-lockfile', '--offline'], options)
    execFileSync(env.CARGO, ['rustc', '--locked', '--offline', '--target', triple, '--release', '--', '-L', '.', '-l', 'static=sample_c'], options)
    const bytes = await fs.readFile(path.join(env.CARGO_TARGET_DIR, triple, 'release/libsample.so'))
    assert.equal(bytes.readUInt32BE(0), 0x7f454c46)
    assert.equal(bytes.readUInt16LE(18), 183)
    assert.equal(bytes.includes(Buffer.from(dirs.work)), false)
    assert.ok(bytes.includes(Buffer.from('/build/halo/source/sample.c')))
    builds.push(createHash('sha256').update(bytes).digest('hex'))
  }
  assert.equal(builds[0], builds[1])
})
