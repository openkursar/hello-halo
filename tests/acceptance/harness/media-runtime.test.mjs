import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { prerequisiteFailures } from '../../../scripts/acceptance/lib/execution.mjs'
import { prepareMediaRuntime, mediaRuntimeIdentity } from '../../../scripts/acceptance/lib/media-runtime.mjs'

const source = { requirements: ['media-runtime'], testIds: ['source-test'] }

async function fixture(context) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acceptance-media-'))
  context.after(() => fs.rm(root, { recursive: true, force: true }))
  const output = path.join(root, 'output')
  const recipe = path.join(root, 'runtimes/media/build.mjs')
  await fs.mkdir(path.dirname(recipe), { recursive: true })
  const prepare = cases => prepareMediaRuntime(root, cases, { output, timeoutMs: 10000, environment: { PATH: '' } })
  return { root, recipe, prepare }
}

test('only unblocked, bound source media cases require the checkout decoder', async context => {
  const { root, prepare } = await fixture(context)
  assert.deepEqual(await prerequisiteFailures(root, source), [])
  await assert.rejects(prerequisiteFailures(root, { requirements: ['media-runtime', 'packaged-app'] }), /bundled decoder/)
  assert.equal(await prepare([
    { ...source, blockedReason: 'Missing engine' }, { ...source, testIds: [] },
    { requirements: ['packaged-app'], testIds: ['package-test'] }, { requirements: [], testIds: ['other'] },
  ]), undefined)
})

test('a clean checkout prepares once without PATH and records the exact decoder bytes', async context => {
  const { root, recipe, prepare } = await fixture(context)
  await fs.writeFile(recipe, `
    import fs from 'node:fs'
    const dir = 'runtimes/media/.cache/' + process.platform + '-' + process.arch
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(dir + (process.platform === 'win32' ? '/ffmpeg.exe' : '/ffmpeg'), 'fixture', { mode: 0o755, flag: 'wx' })
  `)
  const identity = await prepare([source, { ...source, testIds: ['second'] }])
  assert.deepEqual(await mediaRuntimeIdentity(root), identity)
  await fs.writeFile(path.join(root, identity.path), 'changed')
  assert.notEqual((await mediaRuntimeIdentity(root)).sha256, identity.sha256)
})

test('a failed or incomplete preparation cannot start the media suite', async context => {
  const { recipe, prepare } = await fixture(context)
  await fs.writeFile(recipe, 'process.exit(2)')
  await assert.rejects(prepare([source]), /decoder preparation failed/)
  await fs.writeFile(recipe, '')
  await assert.rejects(prepare([source]), { code: 'ENOENT' })
})
