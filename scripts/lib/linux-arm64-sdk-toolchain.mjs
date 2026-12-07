import fs from 'node:fs/promises'
import path from 'node:path'
import { createReadStream } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const target = 'aarch64-unknown-linux-gnu'
const release = '1.90.0'
const zigVersion = '0.15.2'
const registry = 'index.crates.io-1949cf8c6b5b557f'
const cratesIo = 'registry+https://github.com/rust-lang/crates.io-index'
const hostTriple = 'aarch64-apple-darwin'
const compilerCommits = {
  rustc: '1159e78c4747b02ef996e55082b704c09b970588',
  cargo: '840b83a10fb0e039a83f4d70ad032892c287570a',
}

async function verify(file, expected) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  if (hash.digest('hex') !== expected) throw new Error(`SHA-256 mismatch for ${path.basename(file)}`)
}

async function exists(file) {
  try { await fs.access(file); return true } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function extract({ url, sha256 }, archives, output) {
  const filename = path.basename(new URL(url).pathname)
  const cached = path.join(archives, filename)
  const local = path.join(output, filename)
  if (await exists(cached)) {
    await fs.copyFile(cached, local)
    await verify(local, sha256)
  } else {
    await run('/usr/bin/curl', ['-q', '--fail', '--silent', '--show-error', '--location', '--proto', '=https',
      '--proto-redir', '=https', '--connect-timeout', '15', '--max-time', '300', '--max-filesize', '67108864', '--output', local, '--', url])
    await verify(local, sha256)
    const temporary = `${cached}.${randomUUID()}.tmp`
    try {
      await fs.copyFile(local, temporary)
      await fs.rename(temporary, cached)
    } finally { await fs.rm(temporary, { force: true }) }
  }
  await run('/usr/bin/tar', ['-xf', local, '-C', output])
  await fs.unlink(local)
  return path.join(output, filename.replace(/\.tar\.xz$/, ''))
}

// Only the sparse registry index and locked crate archives can seed a build, never extracted source or Cargo configuration.
async function seedRegistry(seed, cargoHome, lock) {
  const destination = path.join(cargoHome, 'registry')
  const index = path.join('index', registry)
  const archives = path.join('cache', registry)
  await fs.mkdir(path.join(destination, index), { recursive: true })
  await fs.mkdir(path.join(destination, archives), { recursive: true })
  await fs.writeFile(path.join(destination, index, 'config.json'), JSON.stringify({ dl: 'https://static.crates.io/crates', api: 'https://crates.io' }))
  for (const entry of lock.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const field = name => entry.match(new RegExp(`^${name} = "([^"]+)"$`, 'm'))?.[1]
    const source = field('source')
    if (!source) continue
    const name = field('name'), version = field('version'), sha256 = field('checksum')
    if (source !== cratesIo || !/^[a-zA-Z0-9_-]+$/.test(name ?? '') || !/^[0-9][a-zA-Z0-9.+-]*$/.test(version ?? '') || !/^[0-9a-f]{64}$/.test(sha256 ?? '')) {
      throw new Error(`Expected a checksummed crates.io package in Cargo.lock: ${name}`)
    }
    const lower = name.toLowerCase()
    const prefix = lower.length < 3 ? `${lower.length}` : lower.length === 3 ? `3/${lower[0]}` : `${lower.slice(0, 2)}/${lower.slice(2, 4)}`
    const metadata = path.join(index, '.cache', prefix, lower)
    if (await exists(path.join(seed, metadata))) {
      const dest = path.join(destination, metadata)
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.copyFile(path.join(seed, metadata), dest)
    }
    const archive = path.join(archives, `${name}-${version}.crate`)
    if (await exists(path.join(seed, archive))) {
      const dest = path.join(destination, archive)
      await fs.copyFile(path.join(seed, archive), dest)
      await verify(dest, sha256)
    }
  }
}

export async function prepareLinuxArm64Toolchain({ sdk, cache, work }) {
  if (![sdk, cache, work].every(value => typeof value === 'string' && path.isAbsolute(value))) throw new Error('SDK, cache and work paths must be absolute')
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('The Linux ARM64 SDK producer requires an Apple Silicon Mac')
  const pin = await fs.readFile(path.join(sdk, 'rust-toolchain.toml'), 'utf8')
  if (!/^channel\s*=\s*"1\.90\.0"\s*$/m.test(pin)) throw new Error(`No pinned Linux ARM64 toolchain for this SDK; expected Rust ${release}`)
  const lock = await fs.readFile(path.join(sdk, 'Cargo.lock'), 'utf8')
  // Cargo searches the working directory's ancestors even with a private CARGO_HOME.
  for (let dir = await fs.realpath(sdk); ; dir = path.dirname(dir)) {
    for (const name of ['config', 'config.toml']) {
      const config = path.join(dir, '.cargo', name)
      if (await exists(config)) throw new Error(`Build outside directories with ambient Cargo configuration: ${config}`)
    }
    if (dir === path.dirname(dir)) break
  }
  const toolchain = `${release}-${hostTriple}`
  const binaries = {}
  for (const [binary, commit] of Object.entries(compilerCommits)) {
    const { stdout } = await run('rustup', ['which', '--toolchain', toolchain, binary], { cwd: sdk })
    const executable = stdout.trim()
    if (!path.isAbsolute(executable)) throw new Error(`rustup did not find the installed ${toolchain} ${binary}`)
    const info = (await run(executable, ['-vV'], { cwd: sdk })).stdout.trim().split('\n')
    if (!info.includes(`host: ${hostTriple}`) || !info.includes(`release: ${release}`) || !info.includes(`commit-hash: ${commit}`)) {
      throw new Error(`Unexpected ${binary} build; expected the official Rust ${toolchain} toolchain`)
    }
    binaries[binary] = executable
  }

  const output = path.join(work, 'toolchain')
  const cargoHome = path.join(work, 'cargo-home')
  const targetDir = path.join(work, 'target')
  for (const dir of [output, cargoHome, targetDir]) await fs.mkdir(dir, { mode: 0o700 })
  await seedRegistry(path.join(cache, 'cargo-registry'), cargoHome, lock)
  const archives = path.join(cache, 'archives')
  await fs.mkdir(archives, { recursive: true })
  const std = { url: `https://static.rust-lang.org/dist/2025-09-18/rust-std-${release}-${target}.tar.xz`, sha256: '4952abb7d9d3ed7cea4f7ea44dcb23dc67631fae4ac44a5f059b90a4b5e9223f' }
  const zig = { version: zigVersion, url: `https://ziglang.org/download/${zigVersion}/zig-aarch64-macos-${zigVersion}.tar.xz`, sha256: '3cc2bab367e185cdfb27501c4b30b1b0653c28d9f73df8dc91488e66ece5fa6b' }
  const stdRoot = await extract(std, archives, output)
  const zigRoot = await extract(zig, archives, output)
  const zigBinary = path.join(zigRoot, 'zig')
  if ((await run(zigBinary, ['version'])).stdout.trim() !== zigVersion) throw new Error('Unexpected Zig version in verified tool archive')
  const bin = path.join(output, 'bin')
  await fs.mkdir(bin)
  for (const [name, script] of [['arm64-cc', 'cc'], ['arm64-ar', 'cc'], ['sdk-rustc', 'rustc']]) {
    const dest = path.join(bin, name)
    await fs.copyFile(new URL(`./linux-arm64-sdk-${script}.sh`, import.meta.url), dest)
    await fs.chmod(dest, 0o755)
  }
  const env = {
    PATH: [bin, path.dirname(binaries.rustc), process.env.PATH].join(path.delimiter),
    CARGO: binaries.cargo, RUSTC: binaries.rustc, RUSTC_WRAPPER: path.join(bin, 'sdk-rustc'), RUSTUP_TOOLCHAIN: toolchain,
    CARGO_HOME: cargoHome, CARGO_TARGET_DIR: targetDir, CARGO_INCREMENTAL: '0', CARGO_REGISTRIES_CRATES_IO_PROTOCOL: 'sparse',
    HALO_CROSS_SYSROOT: path.join(stdRoot, `rust-std-${target}`), HALO_CROSS_ZIG: zigBinary, HALO_CROSS_WORK: work,
    ZIG_GLOBAL_CACHE_DIR: path.join(output, 'zig-cache'), ZIG_LOCAL_CACHE_DIR: path.join(output, 'zig-local-cache'),
    CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER: 'arm64-cc', CC_aarch64_unknown_linux_gnu: 'arm64-cc', AR_aarch64_unknown_linux_gnu: 'arm64-ar',
  }
  return { env, tools: { rust: { release, host: hostTriple, ...compilerCommits }, target, glibc: '2.28', std, zig } }
}
