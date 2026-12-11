import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { finished } from 'node:stream/promises'

const asar = createRequire(import.meta.url)('@electron/asar') as typeof import('@electron/asar')
const verifier = path.resolve(__dirname, '../../scripts/release/verify-artifact.mjs')
const checker = path.resolve(__dirname, '../check/binaries.mjs')
const targets = {
  linux: { dir: 'linux-unpacked', machine: 62, image: 'Halo-1.2.3-x64.AppImage' },
  'linux-arm64': { dir: 'linux-arm64-unpacked', machine: 183, image: 'Halo-1.2.3-arm64.AppImage' },
}

function elfHeader(machine: number) {
  const bytes = Buffer.alloc(64)
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1])
  bytes.writeUInt16LE(machine, 18)
  return bytes
}

describe('Linux artifact gate', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-linux-release-'))
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.2.3' }))
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      variant: 'test', product: 'product.json', repos: { main: '.' },
      expectedArtifacts: Object.fromEntries(Object.entries(targets).map(([key, target]) => [key, [target.image]])),
    }))
    fs.writeFileSync(path.join(dir, 'build-record.json'), JSON.stringify({ mode: 'dev' }))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  async function writeApp(key: keyof typeof targets) {
    const target = targets[key]
    const src = path.join(dir, `src-${key}`)
    const engine = path.join(src, 'node_modules/@hello-halo/agent-sdk')
    fs.mkdirSync(engine, { recursive: true })
    fs.writeFileSync(path.join(engine, 'package.json'), '{}')
    fs.writeFileSync(path.join(src, 'product.json'), '{}')
    const resources = path.join(dir, target.dir, 'resources')
    fs.mkdirSync(resources, { recursive: true })
    await finished(await asar.createPackage(src, path.join(resources, 'app.asar')))
    fs.writeFileSync(path.join(dir, target.dir, 'chrome_crashpad_handler'), elfHeader(target.machine))
    fs.writeFileSync(path.join(dir, target.image), elfHeader(target.machine))
  }

  function verify(platforms: string) {
    return spawnSync(process.execPath, [verifier, '--manifest', path.join(dir, 'manifest.json'), '--dist', dir, '--platforms', platforms], { encoding: 'utf8' })
  }

  it.each(['linux', 'linux-arm64'] as const)('records the expected AppImage for %s', async key => {
    await writeApp(key)
    const result = verify(key)
    const diagnostics = [result.error?.message, result.signal, result.stdout, result.stderr].filter(Boolean).join('\n')
    expect(result.status, diagnostics).toBe(0)
    const { artifacts } = JSON.parse(fs.readFileSync(path.join(dir, 'build-record.json'), 'utf8'))
    expect(artifacts).toEqual({ [targets[key].image]: createHash('sha256').update(elfHeader(targets[key].machine)).digest('hex') })
  })

  it('does not let x64 satisfy a multi-platform build missing the ARM64 app', async () => {
    await writeApp('linux')
    fs.writeFileSync(path.join(dir, targets['linux-arm64'].image), elfHeader(183))
    const result = verify('linux,linux-arm64')
    expect(result.status).toBe(1)
    expect(result.stdout, result.stderr).toMatch(/no packaged app found .* for linux-arm64/)
  })

  it.each(['chrome_crashpad_handler', 'custom-app-name', 'AppImage'])('rejects x64 bytes under the correct ARM64 %s name', async part => {
    await writeApp('linux-arm64')
    const target = targets['linux-arm64']
    fs.writeFileSync(part === 'AppImage' ? path.join(dir, target.image) : path.join(dir, target.dir, part), elfHeader(62))
    const result = verify('linux-arm64')
    expect(result.status).toBe(1)
    expect(result.stdout, result.stderr).toContain('expected arm64 ELF, found x64')
  })
})

describe('pre-pack platform selection', () => {
  it('requires the ARM64 native dependencies rather than checking host defaults', () => {
    const result = spawnSync(process.execPath, [checker, '--platform', 'linux-arm64'], { encoding: 'utf8' })
    for (const name of ['Linux arm64 cloudflared', 'Linux arm64 @parcel/watcher', 'Linux arm64 PDF canvas', 'Linux arm64 node-pty', 'linux-arm64 ripgrep', 'linux-arm64 better-sqlite3', 'Halo SDK engine']) {
      expect(result.stdout, result.stderr).toContain(name)
    }
    expect(result.stdout, result.stderr).not.toContain('Linux x64 cloudflared')
  })

  it.each([[], ['linux-ppc64']])('rejects an absent or unsupported platform value (%s)', (...values) => {
    const result = spawnSync(process.execPath, [checker, '--platform', ...values], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stdout, result.stderr).toContain('Invalid platform:')
  })
})
