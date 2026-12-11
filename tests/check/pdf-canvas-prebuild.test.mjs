import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { installLinuxArm64Canvas } from '../../scripts/lib/pdf-canvas-prebuild.mjs'

const parent = 'node_modules/pdfjs-dist/node_modules/@napi-rs/canvas'
const target = `${parent}-linux-arm64-gnu`
const name = '@napi-rs/canvas-linux-arm64-gnu'
const binary = 'skia.linux-arm64-gnu.node'

function fixture(t, { machine = 183, installed = '1.0.9', corrupt = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-canvas-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const version = '1.0.9'
  fs.mkdirSync(path.join(root, parent), { recursive: true })
  fs.mkdirSync(path.join(root, 'package'))
  const addon = Buffer.alloc(64)
  addon.writeUInt32BE(0x7f454c46)
  addon[4] = 2
  addon[5] = 1
  addon.writeUInt16LE(3, 16)
  addon.writeUInt16LE(machine, 18)
  fs.writeFileSync(path.join(root, 'package', binary), addon)
  fs.writeFileSync(path.join(root, 'package/package.json'), JSON.stringify({ name, version, main: binary }))
  const archive = path.join(root, 'canvas.tgz')
  execFileSync('tar', ['-czf', archive, '-C', root, 'package'])
  const integrity = `sha512-${createHash('sha512').update(fs.readFileSync(archive)).digest('base64')}`
  if (corrupt) fs.appendFileSync(archive, 'changed after pinning')
  const parentPackage = { name: '@napi-rs/canvas', version, optionalDependencies: { [name]: version } }
  fs.writeFileSync(path.join(root, parent, 'package.json'), JSON.stringify({ ...parentPackage, version: installed }))
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ packages: {
    [parent]: parentPackage,
    [target]: { version, integrity, resolved: pathToFileURL(archive).href },
  } }))
  return { root, addon, archive }
}

test('locked PDF canvas installs next to its parent and can be restored offline', t => {
  const { root, addon, archive } = fixture(t)
  const file = path.join(root, target, binary)
  installLinuxArm64Canvas(root)
  assert.deepEqual(fs.readFileSync(file), addon)
  fs.unlinkSync(archive)
  fs.unlinkSync(file)
  installLinuxArm64Canvas(root)
  assert.deepEqual(fs.readFileSync(file), addon)
})

for (const [label, options, error] of [
  ['wrong parent version', { installed: '1.0.8' }, /versions or integrity/],
  ['different archive bytes', { corrupt: true }, /Lockfile integrity mismatch/],
  ['x64 payload in the ARM64 package', { machine: 62 }, /Invalid native package/],
]) {
  test(`PDF canvas rejects ${label} without installing it`, t => {
    const { root } = fixture(t, options)
    assert.throws(() => installLinuxArm64Canvas(root), error)
    assert.equal(fs.existsSync(path.join(root, target)), false)
  })
}
