import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { prepareLinuxArm64Toolchain } from './lib/linux-arm64-sdk-toolchain.mjs'
import { verifyLinuxSdkDist } from './lib/linux-arm64-sdk-dist.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const sdkPath = 'src/sdk/halo-sdk'
const projectSdk = path.join(root, sdkPath)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const text = (cmd, args, options = {}) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8', ...options }).trim()
const run = (cmd, args, cwd, env) => execFileSync(cmd, args, { cwd, env, stdio: 'inherit' })

export function parsePaths(args) {
  const { values } = parseArgs({ args, options: { output: { type: 'string' }, cache: { type: 'string' } } })
  if (!values.output || !values.cache || !path.isAbsolute(values.output) || !path.isAbsolute(values.cache)) {
    throw new Error('Usage: node scripts/build-linux-arm64-sdk.mjs --output <new absolute directory> --cache <absolute directory>')
  }
  const destination = absolute => {
    const resolved = path.resolve(absolute)
    const parent = fs.realpathSync(path.dirname(resolved))
    return path.join(parent, path.basename(resolved))
  }
  const output = destination(values.output)
  const cache = destination(values.cache)
  const inside = (child, parent) => child === parent || child.startsWith(`${parent}${path.sep}`)
  if ([cache, output].some(dir => dir === path.parse(dir).root || inside(dir, fs.realpathSync(root))) || inside(cache, output) || inside(output, cache)) {
    throw new Error('SDK output and cache must be separate paths outside the client checkout')
  }
  if (fs.lstatSync(output, { throwIfNoEntry: false })) throw new Error(`SDK output already exists: ${output}`)
  const existing = fs.lstatSync(cache, { throwIfNoEntry: false })
  if (existing && !existing.isDirectory()) throw new Error('SDK cache must be a directory, not a symlink or file')
  return { output, cache }
}

function cleanSource() {
  if (text('git', ['status', '--porcelain', '--untracked-files=all', '--', sdkPath])) {
    throw new Error('SDK sources must match the selected Git revision before producing release inputs')
  }
  const commit = text('git', ['rev-parse', 'HEAD'])
  return { commit, tree: text('git', ['rev-parse', `${commit}:${sdkPath}`]) }
}

export function distributionHash(directory) {
  const digest = createHash('sha256')
  function visit(dir, prefix) {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name)
      const local = prefix + name
      const stat = fs.lstatSync(file)
      if (stat.isDirectory()) visit(file, `${local}/`)
      else if (stat.isFile()) digest.update(`${local}\0${hash(fs.readFileSync(file))}\n`)
      else throw new Error(`Unexpected entry in SDK distribution: ${local}`)
    }
  }
  visit(directory, '')
  return digest.digest('hex')
}

async function produce({ output, cache }) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Use a native arm64 Node on an Apple Silicon Mac')
  const { commit, tree } = cleanSource()
  fs.mkdirSync(cache, { recursive: true })
  const work = fs.mkdtempSync(path.join(path.dirname(output), 'halo-sdk-build-'))
  try {
    const sdk = path.join(work, 'source')
    fs.mkdirSync(sdk)
    const archive = path.join(work, 'sdk.tar')
    execFileSync('git', ['archive', '--format=tar', `--output=${archive}`, tree], { cwd: root })
    execFileSync('tar', ['-xf', archive, '-C', sdk])
    const require = createRequire(path.join(sdk, 'package.json'))
    const { sourceIdentity } = require('./scripts/source-identity.cjs')
    const buildId = sourceIdentity(sdk)
    const { env: toolEnv, tools } = await prepareLinuxArm64Toolchain({ sdk, cache, work })
    const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'DEVELOPER_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []))
    Object.assign(env, {
      LC_ALL: 'C', TMPDIR: fs.mkdtempSync(path.join(work, 'tmp-')), npm_config_cache: path.join(cache, 'npm'),
      npm_config_userconfig: path.join(work, 'user.npmrc'), npm_config_globalconfig: path.join(work, 'global.npmrc'), ...toolEnv,
    })
    run('npm', ['ci', '--include=dev', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'], sdk, env)
    const staging = path.join(work, 'result')
    fs.mkdirSync(staging)
    const build = targets => run(process.execPath, ['scripts/build.mjs'], sdk, { ...env, HALO_SDK_NATIVE_TARGETS: targets })
    build('linux-arm64')
    const releaseDist = path.join(staging, 'dist')
    fs.renameSync(path.join(sdk, 'dist'), releaseDist)
    const linux = await verifyLinuxSdkDist({ sdk, directory: releaseDist, buildId, host: false })
    build('linux-arm64,darwin-arm64')
    const hostDir = path.join(sdk, 'dist')
    const host = await verifyLinuxSdkDist({ sdk, directory: hostDir, buildId, host: true })
    if (linux.sha256 !== host.sha256) throw new Error('Host test and package builds contain different Linux SDK libraries')
    const receipt = {
      version: 1, commit, sdkTree: tree, buildId, platform: 'linux-arm64',
      cargoLockSha256: hash(fs.readFileSync(path.join(sdk, 'Cargo.lock'))),
      npmLockSha256: hash(fs.readFileSync(path.join(sdk, 'package-lock.json'))),
      node: process.version, npm: text('npm', ['--version'], { cwd: sdk, env }), tools,
      linux: { ...linux, distSha256: distributionHash(releaseDist) },
      host: { ...host, distSha256: distributionHash(hostDir) },
    }
    fs.writeFileSync(path.join(staging, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)
    const { acquireBuildLock, createStagingDirectory, publishDistribution } = await import(pathToFileURL(path.join(sdk, 'scripts/build-distribution.mjs')))
    const lock = await acquireBuildLock(projectSdk)
    try {
      if (cleanSource().commit !== commit || sourceIdentity(projectSdk) !== buildId) throw new Error('SDK checkout changed while building')
      fs.mkdirSync(output) // Reserve exclusively; a receipt is installed only after both distributions pass.
      const candidate = await createStagingDirectory(projectSdk)
      try {
        fs.cpSync(hostDir, candidate, { recursive: true })
        if (distributionHash(candidate) !== receipt.host.distSha256) throw new Error('Host SDK copy changed before installation')
        await publishDistribution(projectSdk, candidate)
        fs.renameSync(releaseDist, path.join(output, 'dist'))
        fs.renameSync(path.join(staging, 'receipt.json'), path.join(output, 'receipt.json'))
      } finally { fs.rmSync(candidate, { recursive: true, force: true }) }
    } finally { await lock.release() }
    console.log(`[linux-arm64-sdk] Verified ${buildId}; release SDK and receipt: ${output}`)
  } finally { fs.rmSync(work, { recursive: true, force: true }) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await produce(parsePaths(process.argv.slice(2))) }
  catch (error) { console.error(`[linux-arm64-sdk] ${error.message}`); process.exitCode = 1 }
}
