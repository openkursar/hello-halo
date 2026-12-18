import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import linuxElf from './linux-elf.cjs'

const run = promisify(execFile)
const triples = { 'linux-arm64': 'aarch64-unknown-linux-gnu', 'darwin-arm64': 'aarch64-apple-darwin' }
const filename = platform => `halo-sdk.${platform}.node`
const readJson = async file => JSON.parse(await readFile(file, 'utf8'))

function expectFiles(label, actual, expected) {
  if (JSON.stringify([...actual].sort()) !== JSON.stringify([...expected].sort())) {
    throw new Error(`${label}: expected ${expected.join(', ')}; found ${actual.join(', ')}`)
  }
}

async function outputFiles(root, parent = '') {
  const files = []
  for (const entry of await readdir(path.join(root, parent), { withFileTypes: true })) {
    const file = path.posix.join(parent, entry.name)
    if (entry.isDirectory()) files.push(...await outputFiles(root, file))
    else if (entry.isFile()) files.push(file)
    else throw new Error(`Unexpected non-regular SDK output: ${file}`)
  }
  return files
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function hasLoadableMarker(bytes, buildId) {
  // Appending the expected ID to an old ELF must not relabel the library.
  const start = Number(bytes.readBigUInt64LE(32))
  const size = bytes.readUInt16LE(54)
  const count = bytes.readUInt16LE(56)
  if (size !== 56 || start + size * count > bytes.length) return false
  for (let i = 0; i < count; i++) {
    const header = start + i * size
    if (bytes.readUInt32LE(header) !== 1) continue // PT_LOAD
    const offset = Number(bytes.readBigUInt64LE(header + 8))
    const end = offset + Number(bytes.readBigUInt64LE(header + 32))
    if (end <= bytes.length && bytes.subarray(offset, end).includes(buildId)) return true
  }
  return false
}

function compareVersion(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0)
    if (difference) return difference
  }
  return 0
}

async function versionNeeds(file) {
  // Both Apple LLVM and GNU objdump report the dynamic loader's version needs here.
  const { stdout, stderr } = await run('objdump', ['-p', file], { env: { ...process.env, LC_ALL: 'C' } })
  if (stderr.trim()) throw new Error(`objdump could not verify ${file}: ${stderr.trim()}`)
  const table = stdout.split(/^Version References:\s*$/mi)[1]?.trim()
  const maxima = { GLIBC: null, GLIBCXX: null }
  const limits = { GLIBC: '2.28', GLIBCXX: '3.4.25' }
  for (const line of table?.split('\n') ?? []) {
    if (/^\s*required from \S+:\s*$/i.test(line)) continue
    const name = /^\s*0x[\da-f]+\s+0x[\da-f]+\s+\d+\s+(\S+)\s*$/i.exec(line)?.[1]
    if (!name) throw new Error(`Unrecognized ELF version requirement: ${line}`)
    const [family, version] = name.split('_')
    if (!Object.hasOwn(limits, family)) continue
    if (!/^\d+(?:\.\d+)+$/.test(version) || name !== `${family}_${version}` || compareVersion(version, limits[family]) > 0) {
      throw new Error(`SDK requires ${name}; Linux ARM64 baseline is ${family}_${limits[family]}`)
    }
    if (!maxima[family] || compareVersion(version, maxima[family]) > 0) maxima[family] = version
  }
  if (!maxima.GLIBC) throw new Error('No GLIBC requirement found in ELF version needs')
  return { glibcMax: maxima.GLIBC, glibcxxMax: maxima.GLIBCXX }
}

export async function verifyLinuxSdkDist({ sdk, directory, buildId, host }) {
  if (typeof buildId !== 'string' || !/^[0-9a-f]{64}$/.test(buildId) || typeof host !== 'boolean') {
    throw new Error('SDK verification requires the source buildId and an explicit host flag')
  }
  const platforms = host ? ['darwin-arm64', 'linux-arm64'] : ['linux-arm64']
  const files = platforms.map(platform => `native/${filename(platform)}`)
  const inventory = (await outputFiles(directory))
  expectFiles('SDK native files on disk', inventory.filter(file => file.endsWith('.node')), files)

  const { distributionState } = await import(pathToFileURL(path.resolve(sdk, 'scripts/build-distribution.mjs')).href)
  const state = await distributionState(sdk, { directory, platform: 'linux-arm64' })
  if (!state.complete) throw new Error(state.reason)
  const native = await readJson(path.join(directory, 'native/build-info.json'))
  if (native.buildId !== buildId) throw new Error(`SDK buildId does not match source: ${native.buildId}`)
  expectFiles('SDK build-info platforms', native.artifacts.map(item => item.platform), platforms)
  for (const item of native.artifacts) {
    if (item.target !== triples[item.platform] || item.filename !== filename(item.platform)) {
      throw new Error(`Incorrect SDK target or filename for ${item.platform}`)
    }
  }
  const runtime = await readJson(path.join(directory, 'runtime-manifest.json'))
  const retained = new Set(inventory.map(file => `dist/${file}`))
  for (const record of [...runtime.runtime, ...runtime.declarations]) {
    if (!retained.has(record.path)) throw new Error(`Invalid SDK runtime record: ${record.path}`)
    if (digest(await readFile(path.join(directory, record.path.slice(5)))) !== record.sha256) {
      throw new Error(`SDK runtime checksum mismatch: ${record.path}`)
    }
  }
  expectFiles('SDK runtime manifest native assets', runtime.assets.filter(file => file.endsWith('.node')), files.map(file => `dist/${file}`))
  for (const asset of ['dist/native/build-info.json', 'dist/native/THIRD-PARTY-NOTICES.txt']) {
    if (!runtime.assets.includes(asset)) throw new Error(`Missing SDK runtime manifest asset: ${asset}`)
  }

  const file = path.resolve(directory, 'native', filename('linux-arm64'))
  const bytes = await readFile(file)
  if (bytes.length < 64 || linuxElf.linuxElfArch(bytes) !== 'arm64' || bytes.readUInt16LE(16) !== 3) {
    throw new Error('SDK Linux binary must be an AArch64 ELF64 little-endian shared library')
  }
  if (!hasLoadableMarker(bytes, buildId)) throw new Error('SDK Linux binary lacks the source buildId marker in a loadable segment')
  const sha256 = digest(bytes)
  if (sha256 !== native.artifacts.find(item => item.platform === 'linux-arm64').sha256) throw new Error('SDK Linux SHA-256 mismatch')
  const versions = await versionNeeds(file)

  if (host) {
    if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Verifying the host SDK requires Darwin arm64 Node')
    const { stdout } = await run(process.execPath, ['-e', 'process.stdout.write(require(process.argv[1]).runtimeInfo())', path.resolve(directory, 'native', filename('darwin-arm64'))])
    const info = JSON.parse(stdout)
    const { version } = await readJson(path.join(sdk, 'package.json'))
    if (info.implementation !== native.implementation || info.abiVersion !== native.abiVersion || info.version !== version ||
        info.targetArch !== 'aarch64' || info.targetOs !== 'macos' || info.buildId !== buildId) {
      throw new Error('Darwin SDK runtimeInfo does not match its source, target and ABI')
    }
  }
  return { buildId, target: triples['linux-arm64'], sha256, bytes: bytes.length, ...versions }
}
