import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import linuxElf from './linux-elf.cjs'

const parent = 'node_modules/pdfjs-dist/node_modules/@napi-rs/canvas'
const target = `${parent}-linux-arm64-gnu`
const name = '@napi-rs/canvas-linux-arm64-gnu'
const binary = 'skia.linux-arm64-gnu.node'

export function installLinuxArm64Canvas(projectRoot) {
  const { packages } = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package-lock.json'), 'utf8'))
  const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, parent, 'package.json'), 'utf8'))
  const locked = packages[target]
  if (!locked || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(locked.integrity) ||
      !packages[parent] || manifest.name !== '@napi-rs/canvas' || manifest.version !== packages[parent].version ||
      manifest.optionalDependencies?.[name] !== locked.version || packages[parent].optionalDependencies?.[name] !== locked.version) {
    throw new Error(`Installed PDF canvas and locked ${name} versions or integrity do not match`)
  }

  const temp = fs.mkdtempSync(path.join(projectRoot, 'node_modules/.canvas-'))
  try {
    // Keep the original tarball so repeat preparation can verify the lock and run offline.
    const tarball = path.join(projectRoot, 'node_modules/.cache/halo-native', `canvas-${locked.integrity.slice(7).replaceAll('/', '_')}.tgz`)
    const archive = fs.existsSync(tarball) ? tarball : path.join(temp, 'canvas.tgz')
    if (archive !== tarball) {
      execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', '--output', archive, '--', locked.resolved])
    }
    const digest = createHash('sha512').update(fs.readFileSync(archive)).digest('base64')
    if (`sha512-${digest}` !== locked.integrity) throw new Error(`Lockfile integrity mismatch for ${name}@${locked.version}: ${archive}`)
    execFileSync('tar', ['-xzf', archive, '-C', temp])
    const extracted = path.join(temp, 'package')
    const pkg = JSON.parse(fs.readFileSync(path.join(extracted, 'package.json'), 'utf8'))
    const header = Buffer.alloc(64)
    const fd = fs.openSync(path.join(extracted, binary), 'r')
    try {
      if (pkg.name !== name || pkg.version !== locked.version || pkg.main !== binary ||
          fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
          linuxElf.linuxElfArch(header) !== 'arm64' || header.readUInt16LE(16) !== 3) {
        throw new Error(`Invalid native package ${name}@${locked.version}`)
      }
    } finally {
      fs.closeSync(fd)
    }
    if (archive !== tarball) {
      fs.mkdirSync(path.dirname(tarball), { recursive: true })
      fs.renameSync(archive, tarball)
    }
    fs.cpSync(extracted, path.join(projectRoot, target), { recursive: true })
    return `${name}@${locked.version}`
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
