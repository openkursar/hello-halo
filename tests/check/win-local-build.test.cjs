'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const root = path.resolve(__dirname, '../..')
const { scripts } = require('../../package.json')
const variant = 'halo-local/test-product'
const trace = "require('node:fs').appendFileSync(require('node:path').join(process.cwd(), 'trace.jsonl'), JSON.stringify(event) + '\\n')"

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-build-win-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const write = (rel, contents) => {
    const dest = path.join(directory, rel)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, typeof contents === 'string' ? contents : JSON.stringify(contents))
  }
  for (const file of ['build-win-local.mjs', 'package-win-local.cjs', 'product-source.mjs']) {
    write(`scripts/${file}`, fs.readFileSync(path.join(root, 'scripts', file), 'utf8'))
  }
  write('package.json', { scripts: {
    'build:win': scripts['build:win'],
    'build:win-x64': scripts['build:win-x64'],
    'prepare-variant': 'node unexpected-parent-prepare.cjs',
    'bump-rc': 'node bump.cjs',
    build: 'node compile.cjs',
  } })
  write('bump.cjs', `const event = 'bump'; ${trace}`)
  write('compile.cjs', `const event = 'compile'; ${trace}`)
  write('unexpected-parent-prepare.cjs', `const event = 'wrong package'; ${trace}`)
  write('scripts/prepare-binaries.mjs', "import { appendFileSync } from 'node:fs'; appendFileSync('trace.jsonl', JSON.stringify({ binaries: process.argv.slice(2) }) + '\\n')")
  write('scripts/lib/halo-sdk-build.cjs', `exports.buildHaloSdk = (_root, { targets }) => { const event = { sdk: targets }; ${trace} }`)
  write('node_modules/electron-builder/index.js', `
    exports.Arch = { x64: 1 };
    exports.Platform = { WINDOWS: { createTarget: (_type, arch) => new Map([['windows', arch]]) } };
    exports.build = ({ targets, publish, config }) => {
      const event = { packaging: [...targets], publish, config, signingEnv: [process.env.WIN_CSC_LINK ?? null, process.env.HALO_UPDATE_SIGNING_KEY ?? null] };
      ${trace}
    };
  `)
  write(`${variant}/build.local.json`, { electronBuilder: 'electron-builder.fixture.cjs', prepare: 'prepare-variant' })
  write(`${variant}/electron-builder.fixture.cjs`, 'module.exports = {}')
  write(`${variant}/product.fixture.json`, { name: 'Fixture', dataFolderName: 'fixture' })
  write(`${variant}/prepare.cjs`, "require('node:fs').appendFileSync('../../trace.jsonl', JSON.stringify('prepare') + '\\n')")
  const run = (name = 'build:win') => {
    const env = { ...process.env, HALO_PRODUCT_SOURCE: `${variant}/product.fixture.json`, WIN_CSC_LINK: 'sentinel', HALO_UPDATE_SIGNING_KEY: 'sentinel' }
    const options = { cwd: directory, env, encoding: 'utf8', timeout: 20000 }
    return process.env.npm_execpath
      ? spawnSync(process.execPath, [process.env.npm_execpath, 'run', name], options)
      : spawnSync('npm', ['run', name], { ...options, shell: process.platform === 'win32' })
  }
  const events = () => {
    const file = path.join(directory, 'trace.jsonl')
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  }
  return { write, run, events }
}

for (const name of ['build:win', 'build:win-x64']) {
  test(`${name} builds the Windows SDK before packaging without signing or publishing`, t => {
    const { write, run, events } = fixture(t)
    write(`${variant}/package.json`, { scripts: { 'prepare-variant': 'node prepare.cjs' } })
    const result = run(name)
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    const steps = events()
    const sdk = steps.findIndex(step => step.sdk?.includes('win32-x64'))
    const packaging = steps.findIndex(step => step.packaging)
    assert.ok(sdk >= 0 && sdk < packaging, JSON.stringify(steps))
    assert.equal(steps[0], 'prepare')
    assert.deepEqual(steps[packaging].packaging, [['windows', 1]])
    assert.equal(steps[packaging].publish, 'never')
    assert.ok(steps[packaging].config.extends.endsWith(`${path.sep}electron-builder.fixture.cjs`))
    assert.equal(steps[packaging].config.win.signExecutable, false)
    assert.equal(steps[packaging].config.afterAllArtifactBuild, null)
    assert.deepEqual(steps[packaging].signingEnv, [null, null])
  })
}

test('a product cannot run a parent package prepare script or use an undeclared script', t => {
  const { write, run, events } = fixture(t)
  const missingManifest = run()
  assert.equal(missingManifest.status, 1)
  assert.match(missingManifest.stderr, /requires its own .*package\.json/)
  assert.deepEqual(events(), [])
  write(`${variant}/package.json`, { scripts: {} })
  const missingScript = run()
  assert.equal(missingScript.status, 1)
  assert.match(missingScript.stderr, /Prepare script "prepare-variant" must be declared/)
  assert.deepEqual(events(), [])
})
