import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parsePaths, distributionHash } from '../../scripts/build-linux-arm64-sdk.mjs'

test('requires two separate, explicit release locations and never replaces an existing output', t => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-producer-')))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const output = path.join(parent, 'new')
  const cache = path.join(parent, 'cache')
  const paths = (out, dir) => parsePaths(['--output', out, '--cache', dir])
  assert.deepEqual(paths(output, cache), { output, cache })
  assert.throws(() => paths('relative', cache), /absolute/)
  assert.throws(() => paths(cache, cache), /separate/)
  assert.throws(() => paths(output, path.resolve('src')), /outside/)
  fs.mkdirSync(cache)
  assert.throws(() => paths(path.join(cache, 'result'), cache), /separate/)
  fs.symlinkSync(cache, output)
  assert.throws(() => paths(output, cache), /already exists/)
})

test('distribution digest binds paths and contents but not root location or timestamps', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-digest-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const left = path.join(root, 'left'), right = path.join(root, 'right')
  fs.mkdirSync(left)
  fs.writeFileSync(path.join(left, 'first'), 'bytes')
  fs.cpSync(left, right, { recursive: true })
  const expected = distributionHash(left)
  assert.equal(distributionHash(right), expected)
  fs.renameSync(path.join(right, 'first'), path.join(right, 'second'))
  assert.notEqual(distributionHash(right), expected)
  fs.symlinkSync(path.join(left, 'first'), path.join(right, 'first'))
  assert.throws(() => distributionHash(right), /Unexpected entry/)
})
