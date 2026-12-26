import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { installMediaRuntime } from '../../runtimes/media/build.mjs'
import distribution from '../../scripts/lib/distribution-scan.cjs'
import deployment from '../../scripts/lib/macho-deployment-target.cjs'

test('packaged decoder works offline through inherited descriptors only', async t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'halo media '))
  let fd
  t.after(() => {
    if (fd !== undefined) fs.closeSync(fd)
    fs.rmSync(dir, { force: true, recursive: true })
  })
  const resources = path.join(dir, 'Contents', 'Resources')
  const binary = installMediaRuntime(`${process.platform}-${process.arch}`, resources)
  distribution.assertDistribution(resources)
  if (process.platform === 'darwin') {
    assert.equal(deployment.assertMacOSDeploymentTargets(resources).length, 1)
    // The signer's binary detector also picks up the compressed LGPL source.
    const { walkAsync } = await import('@electron/osx-sign')
    const { build } = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url)))
    const signable = (await walkAsync(resources)).filter(file => !build.mac.signIgnore.some(pattern => file.match(pattern)))
    assert.deepEqual(signable, [binary])
  }
  const files = fs.readdirSync(path.dirname(binary))
  assert.ok(files.includes('COPYING.LGPLv2.1') && files.includes('build.sh') && files.some(name => /^ffmpeg-.*\.tar\.xz$/.test(name)))
  const env = { PATH: '', SystemRoot: process.env.SystemRoot }
  const protocols = execFileSync(binary, ['-hide_banner', '-protocols'], { env, encoding: 'utf8' })
  assert.match(protocols, /Input:\s+fd\s+pipe\s+Output:\s+fd\s+pipe\s*$/)

  const input = path.join(dir, 'tone.wav')
  const pcm = Buffer.from([0, 0, 10, 0, 80, 0, 100, 0])
  const header = Buffer.from('524946462c00000057415645666d74201000000001000100401f0000803e0000020010006461746108000000', 'hex')
  fs.writeFileSync(input, Buffer.concat([header, pcm]))
  fd = fs.openSync(input, 'r')
  const result = spawnSync(binary, ['-nostdin', '-protocol_whitelist', 'fd', '-i', 'fd:', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'], {
    env, stdio: [fd, 'pipe', 'pipe'], timeout: 10000
  })
  assert.equal(result.status, 0, result.stderr?.toString())
  assert.deepEqual(result.stdout, pcm)
})
