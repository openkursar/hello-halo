import fs from 'node:fs'
import path from 'node:path'
import { availableParallelism } from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import pinnedAsset from '../../scripts/lib/pinned-build-asset.cjs'

const root = import.meta.dirname
const cache = path.join(root, '.cache')
const host = `${process.platform}-${process.arch}`
const ffmpeg = {
  url: 'https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz',
  sha256: '8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac'
}
const zlib = {
  url: 'https://zlib.net/fossils/zlib-1.4.tar.gz',
  sha256: '02dd159783677a749c04adbdd02b55b8a2bcc7e054f51b76b549199a916ad584'
}
const zigHosts = {
  'darwin-arm64': ['aarch64-macos', '3cc2bab367e185cdfb27501c4b30b1b0653c28d9f73df8dc91488e66ece5fa6b'],
  'darwin-x64': ['x86_64-macos', '375b6909fc1495d16fc2c7db9538f707456bfc3373b14ee83fdd3e22b3d43f7f'],
  'linux-x64': ['x86_64-linux', '02aa270f183da276e5b5920b1dac44a63f1a49e55050ebde3aecc9eb82f93239'],
  'linux-arm64': ['aarch64-linux', '958ed7d1e00d0ea76590d27666efbf7a932281b3d7ba0c6b01b0ff26498f667f'],
  'win32-x64': ['x86_64-windows', '3a0ed1e8799a2f8ce2a6e6290a9ff22e6906f8227865911fb7ddedc3cc14cb0c']
}

function materialize(asset, work) {
  const destination = path.join(work, path.basename(asset.url))
  pinnedAsset.materializePinnedAsset({ ...asset, destination, cacheDirectory: path.join(cache, 'archives') }, (url, output) => {
    console.log(`[media-runtime] Downloading ${url}`)
    execFileSync('curl', ['-q', '--fail', '--silent', '--show-error', '--location', '--proto', '=https',
      '--proto-redir', '=https', '--connect-timeout', '15', '--max-time', '600', '--max-filesize', '104857600',
      '--output', output, '--', url], { stdio: 'inherit' })
  })
  return destination
}

function toolchain(work, target) {
  const [platform, sha256] = zigHosts[host]
  const directory = `zig-${platform}-0.15.2`
  const url = `https://ziglang.org/download/0.15.2/${directory}.${process.platform === 'win32' ? 'zip' : 'tar.xz'}`
  const archive = materialize({ url, sha256 }, work)
  execFileSync('tar', ['-xf', archive], { cwd: work })
  const libc = target === 'win32-x64' ? 'mingw/COPYING' : 'musl/COPYRIGHT'
  fs.copyFileSync(path.join(work, directory, 'lib', 'libc', libc), path.join(work, 'libc-LICENSE.txt'))
  fs.copyFileSync(path.join(work, directory, 'LICENSE'), path.join(work, 'zig-LICENSE.txt'))
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  return {
    ...process.env,
    [pathKey]: `${path.join(work, directory)}${path.delimiter}${process.env[pathKey]}`,
    ZIG_LOCAL_CACHE_DIR: path.join(work, 'zig-local'),
    ZIG_GLOBAL_CACHE_DIR: path.join(work, 'zig-global')
  }
}

function digest(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function prepare(target) {
  if (!Object.hasOwn(zigHosts, target)) throw new Error(`Unsupported FFmpeg target: ${target}`)
  const mac = target.startsWith('darwin-')
  const executable = target === 'win32-x64' ? 'ffmpeg.exe' : 'ffmpeg'
  const output = path.join(cache, target)
  const recipe = path.join(root, 'build.sh')
  const stamp = path.join(output, '.stamp')
  const files = [executable, 'COPYING.LGPLv2.1', 'NOTICE.txt', 'build.sh', path.basename(ffmpeg.url)]
  if (!mac) files.push('zlib-LICENSE.txt', 'zig-LICENSE.txt', 'libc-LICENSE.txt', path.basename(zlib.url))
  const inputs = [target, digest(fileURLToPath(import.meta.url)), digest(recipe)]
  const fingerprint = dir => JSON.stringify([...inputs, ...files.map(name => digest(path.join(dir, name)))])
  if (fs.existsSync(stamp) && files.every(name => fs.existsSync(path.join(output, name))) &&
      fs.readFileSync(stamp, 'utf8') === fingerprint(output)) return { output, executable, files }

  if (!Object.hasOwn(zigHosts, host) || (mac && process.platform !== 'darwin')) {
    throw new Error(`Prepare ${target} on a supported build host first (macOS required for Apple targets)`)
  }
  console.log(`[media-runtime] Building FFmpeg for ${target}`)
  fs.mkdirSync(cache, { recursive: true })
  const work = fs.mkdtempSync(path.join(cache, 'build-'))
  try {
    materialize(ffmpeg, work)
    if (!mac) materialize(zlib, work)
    fs.writeFileSync(path.join(work, 'build.sh'), fs.readFileSync(recipe, 'utf8').replaceAll('\r\n', '\n'))
    const env = mac ? process.env : toolchain(work, target)
    execFileSync('sh', ['build.sh', target, String(Math.min(6, availableParallelism()))], {
      env, cwd: work, stdio: ['ignore', 'pipe', 'inherit'], timeout: 1800000
    })
    const source = path.join(work, 'ffmpeg-8.1.4')
    fs.copyFileSync(path.join(source, executable), path.join(work, executable))
    fs.copyFileSync(path.join(source, 'COPYING.LGPLv2.1'), path.join(work, 'COPYING.LGPLv2.1'))
    if (!mac) fs.copyFileSync(path.join(source, 'zlib-1.4', 'LICENSE'), path.join(work, 'zlib-LICENSE.txt'))
    fs.writeFileSync(path.join(work, 'NOTICE.txt'), [
      'FFmpeg 8.1.4, Copyright (c) 2000-2026 the FFmpeg developers. https://ffmpeg.org/',
      'Separate executable, LGPL version 2.1 or later. See COPYING.LGPLv2.1.',
      'This software is based in part on the work of the Independent JPEG Group.',
      mac ? 'Uses system zlib.' : 'Includes zlib 1.4. See zlib-LICENSE.txt.',
      'Unmodified source archives and the build script accompany this executable.',
      `To rebuild, copy them into an empty directory and run: sh build.sh ${target}`,
      `Requires a POSIX shell, tar, GNU make and ${mac ? 'Apple Command Line Tools' : 'Zig 0.15.2 on PATH'}.`,
      ''
    ].join('\n'))
    const manifest = fingerprint(work)
    fs.mkdirSync(output, { recursive: true })
    for (const name of files) fs.renameSync(path.join(work, name), path.join(output, name))
    fs.writeFileSync(stamp, manifest)
    return { output, executable, files }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

export function installMediaRuntime(target, resourcesDir) {
  const { output, executable, files } = prepare(target)
  const destination = path.join(resourcesDir, 'media-runtime')
  fs.mkdirSync(destination, { recursive: true })
  for (const name of files) fs.copyFileSync(path.join(output, name), path.join(destination, name))
  const binary = path.join(destination, executable)
  fs.chmodSync(binary, 0o755)
  console.log(`[media-runtime] Installed ${target} FFmpeg and corresponding source`)
  return binary
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { output, executable } = prepare(process.argv[2] ?? host)
  console.log(`[media-runtime] Ready: ${path.join(output, executable)}`)
}
