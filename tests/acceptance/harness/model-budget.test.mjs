import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { prerequisiteFailures } from '../../../scripts/acceptance/lib/execution.mjs'

test('budget prerequisites require explicit Claude Code only for anthropic variants and the SDK only for halo', async context => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acceptance-model-budget-'))
  const previous = process.env.HALO_ACCEPTANCE_CLAUDE_CLI
  context.after(() => {
    if (previous === undefined) delete process.env.HALO_ACCEPTANCE_CLAUDE_CLI
    else process.env.HALO_ACCEPTANCE_CLAUDE_CLI = previous
    rmSync(root, { recursive: true, force: true })
  })
  const failures = engine => prerequisiteFailures(root, { variant: { engine } })
  const missingSdk = ['The application engine SDK import entry is not installed or built']
  delete process.env.HALO_ACCEPTANCE_CLAUDE_CLI
  assert.deepEqual(await failures('anthropic'), ['HALO_ACCEPTANCE_CLAUDE_CLI must name an explicit absolute external runtime path; personal PATH is not searched'])
  assert.deepEqual(await failures('halo'), missingSdk)
  process.env.HALO_ACCEPTANCE_CLAUDE_CLI = path.join(root, 'missing')
  assert.deepEqual(await failures('anthropic'), ['The configured external Claude Code artifact or identity receipt is unavailable or invalid'])
  assert.deepEqual(await failures('halo'), missingSdk)
  const project = path.resolve(import.meta.dirname, '../../..')
  const sdkOnly = await prerequisiteFailures(project, { requirements: ['halo-sdk'] })
  assert.deepEqual(await prerequisiteFailures(project, { variant: { engine: 'halo' } }), sdkOnly)
})

test('budget observation forwards engine inputs unchanged and retains only budget metadata', () => {
  const calls = []
  class Worker { postMessage(...args) { assert.equal(this, worker); calls.push(args); return 42 } }
  class ChildProcess { spawn(...args) { assert.equal(this, child); calls.push(args); return 43 } }
  const worker = new Worker()
  const child = new ChildProcess()
  const context = vm.createContext({
    process: { dlopen() { assert.fail('Worker and child-process observation must not load native addons') } },
    require(name) {
      if (name === 'node:worker_threads') return { Worker }
      if (name === 'node:child_process') return { ChildProcess }
      assert.fail(`Unexpected observer dependency: ${name}`)
    },
  })
  vm.runInContext(readFileSync(new URL('../../e2e/fixtures/model-budget-observer.cjs', import.meta.url), 'utf8'), context)
  const message = { type: 'request', method: 'create', value: { encoded: { options: { model: 'future', contextWindow: 200000, maxOutputTokens: 64000, apiKey: 'private', systemPrompt: 'private' } } } }
  const transfer = [new ArrayBuffer(8)]
  const options = { envPairs: ['CLAUDE_CODE_AUTO_COMPACT_WINDOW=128000', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000', 'API_KEY=private'] }
  const otherMessage = { ...message, method: 'send' }
  const partial = { envPairs: ['CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000', 'API_KEY=private'] }
  const original = structuredClone([[message, transfer], [options], [otherMessage], [partial]])
  assert.equal(worker.postMessage(message, transfer), 42)
  assert.equal(child.spawn(options), 43)
  assert.equal(worker.postMessage(otherMessage), 42)
  assert.equal(child.spawn(partial), 43)
  assert.deepEqual(calls, original)
  assert.equal(calls[0][0], message)
  assert.equal(calls[0][1], transfer)
  assert.equal(calls[1][0], options)
  assert.deepEqual(structuredClone(context.modelBudgetObservations), [
    { engine: 'halo', model: 'future', contextWindow: 200000, maxOutputTokens: 64000 },
    { engine: 'anthropic', contextWindow: 128000, maxOutputTokens: 32000 },
  ])
})
