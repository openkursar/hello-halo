const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { verifyLinuxPty } = require('../../scripts/lib/node-pty-prebuild.cjs')

const root = path.resolve(__dirname, '../..')
const input = path.join(root, 'resources/prebuilds/node-pty/linux-x64/pty.node')

test('ARM64 PTY uses its own reviewed bytes and cannot substitute for x64', t => {
  const arm = path.join(root, 'resources/prebuilds/node-pty/linux-arm64/pty.node')
  verifyLinuxPty(arm, root, 'arm64')
  assert.throws(() => verifyLinuxPty(input, root, 'arm64'), /linux-arm64/)
  assert.throws(() => verifyLinuxPty(arm, root, 'x64'), /linux-x64/)
  assert.throws(() => verifyLinuxPty(arm, root, 'arm'), /Unsupported/)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-arm64-pty-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const bytes = fs.readFileSync(arm)
  const file = path.join(dir, 'pty.node')
  bytes[bytes.length - 1] ^= 1
  fs.writeFileSync(file, bytes)
  assert.throws(() => verifyLinuxPty(file, root, 'arm64'), /SHA-256/)
})

test('Linux PTY matches its pinned npm version, architecture and digest', () => {
  verifyLinuxPty(input, root)
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-prebuild-'))
  try {
    const file = path.join(fixture, 'pty.node')
    const bytes = fs.readFileSync(input)
    assert.throws(() => verifyLinuxPty(file, root), /ENOENT/)
    bytes[bytes.length - 1] ^= 1
    fs.writeFileSync(file, bytes)
    assert.throws(() => verifyLinuxPty(file, root), /SHA-256/)
    bytes.writeUInt16LE(183, 18)
    fs.writeFileSync(file, bytes)
    assert.throws(() => verifyLinuxPty(file, root), /linux-x64/)
    const manifest = path.join(fixture, 'node_modules/node-pty/package.json')
    fs.mkdirSync(path.dirname(manifest), { recursive: true })
    fs.writeFileSync(manifest, JSON.stringify({ version: '0.0.0' }))
    assert.throws(() => verifyLinuxPty(input, fixture), /version|requires node-pty/)
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true })
  }
})
