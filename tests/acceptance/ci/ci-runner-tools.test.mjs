import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { build } from 'esbuild'
import { parse } from 'yaml'
import { cleanEnvironment, prerequisiteFailures } from '../../../scripts/acceptance/lib/execution.mjs'

const workflow = parse(fs.readFileSync(new URL('./runner-tools.yml', import.meta.url), 'utf8'))
const acceptance = parse(fs.readFileSync(new URL('./acceptance.yml', import.meta.url), 'utf8'))
const job = workflow.jobs['claude-code']
const install = job.steps[0]
const supported = process.platform === 'darwin' && process.arch === 'arm64'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

test('the installed Claude Code is the version Halo recommends and has verified on macOS arm64, pinned by checksum', async () => {
  // The legacy facade also loads Electron services; only the provider policy is host-independent.
  const policy = path.resolve(import.meta.dirname, '../../../src/main/services/external-runtime/providers/claude-code/policy.ts')
  const { outputFiles } = await build({ entryPoints: [policy], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
  const { RECOMMENDED_VERSION, isVerifiedRuntime, OFFICIAL_SOURCE } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
  assert.equal(job.env.CLAUDE_CODE_VERSION, RECOMMENDED_VERSION)
  assert.equal(isVerifiedRuntime(job.env.CLAUDE_CODE_VERSION, 'native', 'darwin', 'arm64'), true)
  assert.match(job.env.CLAUDE_CODE_SHA256, /^[a-f0-9]{64}$/)
  assert.equal(job.env.CLAUDE_CODE_RELEASES, 'https://downloads.claude.ai/claude-code-releases')
  assert.equal(job.env.CLAUDE_CODE_RELEASES, OFFICIAL_SOURCE.baseUrl)
})

test('the maintenance workflow is manual, read-only, uses no secret or account, and installs outside the system and the runner account home', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch'])
  assert.equal(workflow.on.workflow_dispatch, null)
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.equal(job['runs-on'], acceptance.jobs.acceptance['runs-on'])
  assert.equal(job.steps.length, 1)
  assert.equal(job.env.HALO_CI_TOOLS_ROOT, "${{ vars.HALO_CI_TOOLS_ROOT || '/Users/Shared/halo-ci-tools' }}")
  const text = JSON.stringify(workflow)
  assert.equal(/secrets\.|github\.token|ANTHROPIC|login|\/\.claude|~\/|\$HOME/i.test(text), false)
  assert.equal(/sudo|npm |brew /.test(install.run), false)
})

test('acceptance runs require the explicitly configured Claude Code executable even when one is on PATH', async context => {
  assert.equal(acceptance.jobs.acceptance.steps.find(step => step.id === 'execute').env.HALO_ACCEPTANCE_CLAUDE_CLI, '${{ vars.HALO_ACCEPTANCE_CLAUDE_CLI }}')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-claude-cli-'))
  const previous = { PATH: process.env.PATH, HALO_ACCEPTANCE_CLAUDE_CLI: process.env.HALO_ACCEPTANCE_CLAUDE_CLI }
  context.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const executable = path.join(directory, process.platform === 'win32' ? 'claude.exe' : 'claude')
  fs.writeFileSync(executable, 'inert readiness fixture', { mode: 0o700 })
  process.env.PATH = directory
  const check = value => {
    process.env.HALO_ACCEPTANCE_CLAUDE_CLI = cleanEnvironment({ HALO_ACCEPTANCE_CLAUDE_CLI: value }).HALO_ACCEPTANCE_CLAUDE_CLI
    assert.equal(process.env.HALO_ACCEPTANCE_CLAUDE_CLI, value)
    return prerequisiteFailures(directory, { variant: { engine: 'anthropic' } })
  }
  for (const value of ['', path.basename(executable)]) {
    assert.deepEqual(await check(value), ['HALO_ACCEPTANCE_CLAUDE_CLI must name an explicit absolute external runtime path; personal PATH is not searched'])
  }
  const unavailable = ['The configured external Claude Code artifact or identity receipt is unavailable or invalid']
  assert.deepEqual(await check(path.join(directory, 'missing')), unavailable)
  assert.deepEqual(await check(directory), ['HALO_ACCEPTANCE_CLAUDE_CLI must name a regular executable file'])
  assert.deepEqual(await check(executable), [])
  if (process.platform !== 'win32') {
    fs.chmodSync(executable, 0o600)
    assert.deepEqual(await check(executable), unavailable)
  }
})

const version = '2.1.310'

async function installer(context, { altered = false, manifestChecksum, existing, reported = version, guard = '' } = {}) {
  const executable = Buffer.from(`#!/bin/sh\n${guard}echo "${reported} (Claude Code)"\n`)
  const body = altered ? Buffer.concat([executable, Buffer.from('# altered\n')]) : executable
  const requests = []
  const server = http.createServer((request, response) => {
    requests.push(request.url)
    if (request.url === `/${version}/manifest.json`) response.end(JSON.stringify({ version, platforms: { 'darwin-arm64': { checksum: manifestChecksum ?? sha256(executable), size: body.length } } }))
    else if (request.url === `/${version}/darwin-arm64/claude`) response.end(body)
    else { response.statusCode = 404; response.end() }
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-runner-tools-'))
  context.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const tools = path.join(root, 'tools')
  const home = path.join(root, 'runner-home')
  fs.mkdirSync(home)
  fs.writeFileSync(path.join(home, 'runner-marker'), 'not an empty home')
  const binary = path.join(tools, 'claude-code', version, 'claude')
  if (existing !== undefined) { fs.mkdirSync(path.dirname(binary), { recursive: true }); fs.writeFileSync(binary, existing, { mode: 0o755 }) }
  const run = async (overrides = {}) => {
    const output = path.join(root, 'output'), summary = path.join(root, 'summary')
    fs.rmSync(output, { force: true })
    const child = spawn('bash', ['-c', install.run], { cwd: root, env: {
      HOME: home, PATH: '/usr/bin:/bin', RUNNER_TEMP: root, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
      CLAUDE_CODE_VERSION: version, CLAUDE_CODE_SHA256: sha256(executable), CLAUDE_CODE_RELEASES: `http://127.0.0.1:${server.address().port}`, HALO_CI_TOOLS_ROOT: tools, ...overrides,
    }, stdio: ['ignore', 'pipe', 'pipe'] })
    let log = ''
    child.stdout.on('data', chunk => { log += chunk })
    child.stderr.on('data', chunk => { log += chunk })
    const [status] = await once(child, 'close')
    return { status, log, output: fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '' }
  }
  const leftovers = () => fs.existsSync(path.join(tools, 'claude-code')) ? fs.readdirSync(path.join(tools, 'claude-code')) : []
  return { run, binary, tools, leftovers, requests }
}

test('the pinned executable is downloaded once, verified and reused without replacement', { skip: !supported }, async context => {
  const selected = await installer(context)
  const first = await selected.run()
  assert.equal(first.status, 0, first.log)
  assert.equal(first.output.trim(), `path=${selected.binary}`)
  assert.equal(fs.statSync(selected.binary).mode & 0o777, 0o755)
  assert.deepEqual(selected.leftovers(), [version])
  const stamp = fs.statSync(selected.binary).mtimeMs
  const firstRequests = [`/${version}/manifest.json`, `/${version}/darwin-arm64/claude`]
  assert.deepEqual(selected.requests, firstRequests)
  const second = await selected.run()
  assert.equal(second.status, 0, second.log)
  assert.match(second.log, /Already installed/)
  assert.deepEqual(selected.requests, [...firstRequests, `/${version}/manifest.json`])
  assert.equal(second.output, first.output)
  assert.equal(fs.statSync(selected.binary).mtimeMs, stamp)
})

test('a checksum that differs from the pin, in the manifest or in the downloaded bytes, installs nothing', { skip: !supported }, async context => {
  const manifestMoved = await installer(context, { manifestChecksum: 'f'.repeat(64) })
  const moved = await manifestMoved.run()
  assert.equal(moved.status, 1)
  assert.match(moved.log, /differs from the pinned one/)
  assert.deepEqual(manifestMoved.leftovers(), [])
  assert.deepEqual(manifestMoved.requests, [`/${version}/manifest.json`])
  const bytesChanged = await installer(context, { altered: true })
  const altered = await bytesChanged.run()
  assert.equal(altered.status, 1)
  assert.match(altered.log, /does not match the pinned checksum/)
  assert.deepEqual(bytesChanged.leftovers(), [])
})

test('an executable that reports another version is refused before it is published', { skip: !supported }, async context => {
  const selected = await installer(context, { reported: '2.1.89' })
  const result = await selected.run()
  assert.equal(result.status, 1)
  assert.match(result.log, /reports '2\.1\.89 /)
  assert.deepEqual(selected.leftovers(), [])
})

test('an existing file or directory that is not the pinned executable is never replaced', { skip: !supported }, async context => {
  const different = await installer(context, { existing: 'something else' })
  const result = await different.run()
  assert.equal(result.status, 1)
  assert.match(result.log, /does not match the pinned checksum; nothing was changed/)
  assert.equal(fs.readFileSync(different.binary, 'utf8'), 'something else')
  const empty = await installer(context)
  fs.mkdirSync(path.dirname(empty.binary), { recursive: true })
  const blocked = await empty.run()
  assert.equal(blocked.status, 1)
  assert.match(blocked.log, /exists without an executable/)
})

test('the version check runs the executable in an empty environment', { skip: !supported }, async context => {
  const selected = await installer(context, { guard: `
    [ "$#" -eq 1 ] && [ "$1" = --version ] || { echo 'unexpected arguments'; exit 0; }
    [ -z "$PROBE_LEAK" ] || { echo 'leaked environment'; exit 0; }
    [ -d "$HOME" ] && [ -z "$(ls -A "$HOME")" ] || { echo 'expected an empty home'; exit 0; }
  ` })
  const result = await selected.run({ PROBE_LEAK: 'present' })
  assert.equal(result.status, 0, result.log)
  assert.deepEqual(selected.leftovers(), [version])
})

test('a tools directory containing a parent reference is refused by the check itself, before any request', { skip: !supported }, async context => {
  const selected = await installer(context)
  const resolvable = `${selected.tools}/../${path.basename(selected.tools)}`
  fs.mkdirSync(selected.tools, { recursive: true })
  const result = await selected.run({ HALO_CI_TOOLS_ROOT: resolvable })
  assert.equal(result.status, 1)
  assert.match(result.log, /unsupported characters/)
  assert.deepEqual(selected.requests, [])
  assert.deepEqual(selected.leftovers(), [])
})

test('an unwritable tools directory stops the run before any request and changes nothing', { skip: !supported || process.getuid?.() === 0 }, async context => {
  const selected = await installer(context)
  fs.mkdirSync(selected.tools, { recursive: true })
  fs.chmodSync(selected.tools, 0o555)
  try {
    const present = await selected.run()
    assert.equal(present.status, 1)
    assert.match(present.log, /is not writable by the runner account; nothing was changed/)
    assert.deepEqual(selected.requests, [])
    const absent = await selected.run({ HALO_CI_TOOLS_ROOT: path.join(selected.tools, 'inner') })
    assert.equal(absent.status, 1)
    assert.match(absent.log, /its parent is not writable/)
    assert.deepEqual(selected.requests, [])
  } finally { fs.chmodSync(selected.tools, 0o755) }
})

test('an unsupported pin or tools directory is refused before any request', { skip: !supported }, async context => {
  const selected = await installer(context)
  for (const overrides of [
    { CLAUDE_CODE_VERSION: 'latest' }, { CLAUDE_CODE_VERSION: '' },
    { CLAUDE_CODE_SHA256: 'ABC' }, { CLAUDE_CODE_SHA256: 'a'.repeat(63) },
    { HALO_CI_TOOLS_ROOT: 'relative/tools' }, { HALO_CI_TOOLS_ROOT: `${selected.tools}/../sibling` },
    { HALO_CI_TOOLS_ROOT: `${selected.tools} with spaces` },
  ]) {
    const result = await selected.run(overrides)
    assert.equal(result.status, 1, JSON.stringify(overrides))
    assert.deepEqual(selected.requests, [], JSON.stringify(overrides))
    assert.deepEqual(selected.leftovers(), [])
  }
})
