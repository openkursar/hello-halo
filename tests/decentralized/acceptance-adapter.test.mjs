import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { discoverClusterTests, executeClusterTests, clusterEnvironment, preserveClusterDiagnostics } from '../../scripts/acceptance/adapters/cluster.mjs'
import { clusterDetached, requiredNativeIds, startAcceptanceRun, checkedRunPath } from './_acceptance.mjs'
import { execute } from '../../scripts/acceptance/lib/process.mjs'
import { instanceKey, loadCatalog, variantsFor } from '../../scripts/acceptance/lib/catalog.mjs'
import { api, apiOk, assertConsistentBoard, assertConsistentRoster, detailOnAll, hasDispatchReplies, presenceOnAll, Reporter } from './_lib.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

test('driver discovery lists real declarations without starting nodes', async () => {
  const cases = await discoverClusterTests(root)
  const catalog = await loadCatalog(root)
  const expected = catalog.cases.filter(scenario => ['teams.cluster', 'offices.cluster'].includes(scenario.storyId)
    && scenario.automation === 'automated' && scenario.evidence === 'integration')
    .flatMap(scenario => variantsFor(scenario).map(variant => `${scenario.mode}:${instanceKey(scenario.id, variant)}`))
  assert.ok(expected.length > 0)
  assert.ok(cases.every(item => item.executor === 'cluster' && item.bindings.length === 1 && item.bindings[0].evidence === 'integration'))
  const actual = cases.flatMap(item => item.bindings.map(binding => `${binding.mode}:${instanceKey(binding.caseId, binding.variant)}`))
  assert.deepEqual(actual.sort(), expected.sort())
  for (const file of new Set(cases.map(item => item.file))) {
    const lines = (await fs.readFile(path.join(root, file), 'utf8')).split('\n')
    for (const item of cases.filter(item => item.file === file)) {
      assert.ok(lines[item.line - 1]?.includes(`'${item.cluster.nativeId}'`), `Wrong source location for ${item.id}`)
    }
    const result = spawnSync(process.execPath, [file, '--list'], { cwd: root, encoding: 'utf8', timeout: 3000 })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), cases.filter(item => item.file === file))
    assert.doesNotMatch(result.stdout, /Starting \d+ node/)
  }
})

test('selection expands declared prerequisites and refuses unknown cases', async () => {
  const cases = await discoverClusterTests(root)
  const federation = cases.filter(item => item.cluster.suite === 'federation')
  assert.deepEqual(requiredNativeIds(federation, ['M2']), ['M1', 'M2'])
  assert.deepEqual(requiredNativeIds(federation, ['E3']), ['E1', 'E3'])
  assert.throws(() => requiredNativeIds(federation, ['does-not-exist']), /Unknown/)
  await assert.rejects(executeClusterTests(root, [{ ...cases[0], bindings: [] }], {}), /changed cluster selection/)
})

test('cluster outputs must be ignored by the project itself, not an enclosing checkout', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'halo-cluster-path-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const repository = await fs.realpath(directory)
  const result = spawnSync('git', ['init', '--quiet'], { cwd: repository, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  await fs.writeFile(path.join(repository, '.gitignore'), '/output/\n')
  const report = path.join(repository, 'tests/decentralized/RESULTS.md')
  assert.throws(() => checkedRunPath(repository, report), /not ignored/)
  const run = path.join(repository, 'output/run/events.jsonl')
  assert.equal(checkedRunPath(repository, run), run)
  const archive = path.join(repository, 'output/archive')
  await fs.mkdir(archive, { recursive: true })
  assert.throws(() => checkedRunPath(archive, path.join(archive, 'tests/decentralized/RESULTS.md')), /not ignored/)
  assert.throws(() => checkedRunPath(root, path.join(root, 'tests/decentralized/RESULTS.md')), /not ignored/)
})

test('protocol mode prevents .env credentials and signed-in sources from entering nodes', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'halo-cluster-environment-'))
  try {
    await fs.writeFile(path.join(directory, '.env.local'), 'HALO_TEST_MODEL_API_KEY=must-not-load\nHALO_TEST_SIGNED_IN_SOURCE=must-not-load\nHALO_TEST_EXTRA_TOKEN=must-not-load\n')
    const environment = await clusterEnvironment(directory, 'none', { OPENAI_API_KEY: 'must-not-load', HALO_TEST_API_KEY: 'must-not-load' })
    for (const name of ['OPENAI_API_KEY', 'HALO_TEST_API_KEY', 'HALO_TEST_MODEL_API_KEY', 'HALO_TEST_SIGNED_IN_SOURCE', 'HALO_TEST_EXTRA_TOKEN']) assert.equal(environment[name], '')
    assert.equal(environment.HALO_TEST_API_URL, 'http://127.0.0.1:1')
    assert.equal(environment.HALO_TEST_SDK_ENGINE, 'halo')
    const scripted = await clusterEnvironment(directory, 'scripted', { HALO_TEST_API_KEY: 'must-not-load', HALO_TEST_SIGNED_IN_SOURCE: 'must-not-load' })
    assert.equal(scripted.HALO_TEST_API_KEY, '')
    assert.equal(scripted.HALO_TEST_SIGNED_IN_SOURCE, '')
    assert.equal(scripted.HALO_ACCEPTANCE_MODE, 'deterministic')
    await assert.rejects(clusterEnvironment(directory, 'live', { HALO_TEST_API_URL: 'https://example.com', HALO_TEST_API_KEY: 'unbrokered' }), /budget broker/)
    const brokered = await clusterEnvironment(directory, 'live', { HALO_ACCEPTANCE_MODE: 'brokered-live', HALO_TEST_API_URL: 'http://127.0.0.1:9999', HALO_TEST_API_KEY: 'local-broker-client', HALO_TEST_MODEL: 'test-model', HALO_TEST_PROVIDER: 'anthropic' })
    assert.equal(brokered.HALO_TEST_API_KEY, 'local-broker-client')
    assert.equal(brokered.HALO_TEST_MODEL_API_KEY, '')
    assert.equal(brokered.HALO_TEST_API_TYPE, 'anthropic_passthrough')
  } finally { await fs.rm(directory, { recursive: true, force: true }) }
})

test('partial native results fail and missing prerequisite results never become passes', async () => {
  const cases = await discoverClusterTests(root)
  const selected = cases.find(item => item.cluster.nativeId === 'M2')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'halo-cluster-events-'))
  const oldExitCode = process.exitCode
  try {
    const selectionFile = path.join(directory, 'selection.json')
    const eventFile = path.join(directory, 'events.jsonl')
    const environment = { HALO_ACCEPTANCE_CLUSTER_RUN: '1', HALO_ACCEPTANCE_MODE: 'deterministic' }
    await fs.writeFile(selectionFile, JSON.stringify([selected]))
    const run = startAcceptanceRun({ root, cases, selectionFile, eventFile, environment })
    run.finish([{ id: 'M1', status: 'PASS', evidence: 'created' }, { id: 'M2', status: 'PARTIAL', evidence: 'rename did not converge' }])
    const events = (await fs.readFile(eventFile, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(events.find(event => event.type === 'test').status, 'failed')
    assert.deepEqual(events.find(event => event.type === 'test').bindings, selected.bindings)
    const missing = path.join(directory, 'missing.jsonl')
    startAcceptanceRun({ root, cases, selectionFile, eventFile: missing, environment }).finish([{ id: 'M2', status: 'PASS', evidence: 'renamed' }])
    const incomplete = (await fs.readFile(missing, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(incomplete.filter(event => event.type === 'test').length, 0)
    assert.ok(incomplete.some(event => event.type === 'error'))
    const duplicate = path.join(directory, 'duplicate.jsonl')
    startAcceptanceRun({ root, cases, selectionFile, eventFile: duplicate, environment }).finish([
      { id: 'M1', status: 'PASS', evidence: 'created' },
      { id: 'M2', status: 'PASS', evidence: 'renamed' },
      { id: 'M2', status: 'PASS', evidence: 'another completion' },
    ])
    const ambiguous = (await fs.readFile(duplicate, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(ambiguous.map(event => event.type), ['begin', 'error', 'end'])
    assert.equal(ambiguous.at(-1).status, 'failed')
  } finally { process.exitCode = oldExitCode; await fs.rm(directory, { recursive: true, force: true }) }
})

test('acceptance descendants stay in the owned process group and are removed on timeout', { skip: process.platform === 'win32' }, async () => {
  assert.equal(clusterDetached({}), true)
  assert.equal(clusterDetached({ HALO_ACCEPTANCE_CLUSTER_RUN: '1' }), false)
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'halo-cluster-process-'))
  try {
    const pidFile = path.join(directory, 'descendant.pid')
    const fixture = path.join(directory, 'parent.mjs')
    await fs.writeFile(fixture, `import { spawn } from 'node:child_process'; import fs from 'node:fs'; import { clusterDetached } from ${JSON.stringify(new URL('./_acceptance.mjs', import.meta.url).href)}; const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: clusterDetached(), stdio: 'ignore' }); fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); setInterval(() => {}, 1000);`)
    const result = await execute(root, [fixture], { environment: { HALO_ACCEPTANCE_CLUSTER_RUN: '1' }, timeoutMs: 1500 })
    assert.equal(result.timedOut, true)
    assert.equal(result.cleanupFailed, false)
    const pid = Number(await fs.readFile(pidFile, 'utf8'))
    const status = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
    assert.ok(status.status !== 0 || status.stdout.trim().startsWith('Z'), 'The owned descendant must no longer be running')
  } finally { await fs.rm(directory, { recursive: true, force: true }) }
})


test('cluster diagnostics retain node process facts and redact credentials before profile removal', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'halo-cluster-diagnostics-'))
  try {
    const profiles = path.join(directory, 'profiles'), destination = path.join(directory, 'diagnostics')
    await fs.mkdir(path.join(profiles, 'node-1', '.halo', 'logs'), { recursive: true })
    await fs.writeFile(path.join(profiles, 'nodes.json'), JSON.stringify({ nodes: [{ index: 1, pid: 1234, ready: true, identityId: 'fixture-node', port: 12345, token: 'fixture-node-secret' }], model: { apiKey: 'never-copy-manifest' } }))
    await fs.writeFile(path.join(profiles, 'node-1', 'node.log'), 'process ready\nprivate fixture-node-secret\nprovider fixture-provider-secret\n')
    await fs.writeFile(path.join(profiles, 'node-1', '.halo', 'logs', 'main.log'), 'provider retry: HTTP 500\n')
    await preserveClusterDiagnostics(directory, profiles, destination, { FIXTURE_API_KEY: 'fixture-provider-secret' })
    const log = await fs.readFile(path.join(destination, 'node-1-process.log'), 'utf8')
    assert.match(log, /process ready/)
    assert.doesNotMatch(log, /fixture-node-secret|fixture-provider-secret/)
    const summary = await fs.readFile(path.join(destination, 'processes.json'), 'utf8')
    assert.doesNotMatch(summary, /secret|apiKey|token/)
    assert.equal(JSON.parse(summary).nodes[0].pid, 1234)
    assert.equal(JSON.parse(summary).logs.length, 2)
  } finally { await fs.rm(directory, { recursive: true, force: true }) }
})

test('lookups distinguish confirmed absence from transport, HTTP, application and response-shape failures', async t => {
  const node = { index: 1, baseUrl: 'http://127.0.0.1:1' }
  let respond
  t.mock.method(globalThis, 'fetch', () => respond())
  const lookup = () => apiOk(node, 'GET', '/api/teams/office')
  for (respond of [
    () => { throw new Error('connection refused') },
    () => Response.json({ success: true, data: null }, { status: 503 }),
    () => Response.json({ success: false, data: { members: [] } }),
    () => Response.json({ success: true }),
    () => new Response('not JSON'),
  ]) {
    await assert.rejects(lookup(), /node-1 GET/)
    assert.equal((await detailOnAll([node], 'office'))[0].detail, null)
    assert.ok((await presenceOnAll([node], 'office'))[0].error)
  }
  respond = () => Response.json({ success: true, data: null })
  assert.equal(await lookup(), null)
  respond = () => Response.json({ success: true })
  assert.deepEqual(await apiOk(node, 'DELETE', '/api/teams/office'), { success: true })
})

test('roster and board convergence need every replica, the same records and a single authority', () => {
  const detail = { team: { leadAppId: 'lead' }, members: [{ appId: 'lead' }, { appId: 'worker' }], edges: [], tasks: [{ id: 'a' }, { id: 'b' }], findings: [{ id: 'finding' }] }
  const nodes = [{ index: 1 }, { index: 2 }]
  const first = { node: nodes[0], detail }
  const second = { node: nodes[1], detail: { ...detail, members: [...detail.members].reverse(), tasks: [...detail.tasks].reverse() } }
  const presence = nodes.map(node => ({ node, presence: { authority: { isSelf: node.index === 1 } } }))
  assert.ok(assertConsistentRoster([first, second]).ok)
  assert.ok(assertConsistentBoard([first, second], presence).ok)
  const missing = { node: nodes[1], detail: null, error: 'unavailable' }
  assert.equal(assertConsistentRoster([first, missing]).ok, false)
  assert.equal(assertConsistentBoard([first, missing], presence).ok, false)
  assert.equal(assertConsistentRoster([first, { ...second, detail: { ...detail, members: [detail.members[0]] } }]).ok, false)
  for (const change of [{ tasks: [{ id: 'a' }, { id: 'a' }] }, { findings: [{ id: 'other' }] }, { tasks: [], findings: [] }]) {
    assert.equal(assertConsistentBoard([first, { ...second, detail: { ...detail, ...change } }], presence).ok, false)
  }
  assert.equal(assertConsistentBoard([first, second], presence.slice(0, 1)).ok, false)
  presence[1].presence.authority.isSelf = true
  assert.equal(assertConsistentBoard([first, second], presence).ok, false)
})

test('concurrent delivery preserves every input and pairs each completed send with its own later reply', () => {
  const inputs = ['first', 'second', 'third']
  const [first, second, third] = inputs.map(content => ({ role: 'user', content }))
  const reply = { role: 'assistant', content: 'received' }
  const done = { ok: true, finalMessage: reply.content }
  const receipts = [done, { ok: true, delivery: 'mid_turn', finalMessage: null }, { ok: true, delivery: 'queued', finalMessage: null }]
  const tags = ['[a]', '[b]', '[c]']
  const combined = { ...reply, content: '[a] [c] [b]' }
  const busy = [{ ...done, finalMessage: combined.content }, ...receipts.slice(1)]
  assert.ok(hasDispatchReplies([first, third, second, combined], inputs, busy, tags))
  const merged = inputs.map(() => ({ ok: true, finalMessage: combined.content }))
  assert.ok(hasDispatchReplies([first, second, third, combined], inputs, merged, tags))
  assert.ok(hasDispatchReplies([first, { ...reply, content: 'received\n' }], ['first'], [done]))
  const blocks = inputs.map(() => ({ ok: true, finalMessage: '[a]\n\n[c]\n\n[b]' }))
  assert.ok(hasDispatchReplies([first, second, third, { ...reply, content: '[a][c][b]' }], inputs, blocks, tags))
  assert.equal(hasDispatchReplies([first, second, third, { ...reply, content: '[a][b][c]' }], inputs, blocks, tags), false)
  assert.equal(hasDispatchReplies([first, second, third, combined], inputs, merged, ['[a]', '[b]', '[other]']), false)
  assert.equal(hasDispatchReplies([first, second, third, combined], inputs, [done, ...merged.slice(1)], tags), false)
  assert.equal(hasDispatchReplies([first, third, second, reply], inputs, receipts, tags), false)
  assert.equal(hasDispatchReplies([first, third, combined, second, reply], inputs, busy, tags), false)
  assert.equal(hasDispatchReplies([first, third, second, { ...combined, metadata: { ending: 'stopped' } }], inputs, busy, tags), false)
  assert.ok(hasDispatchReplies([first, reply, third, second, reply], inputs, [done, done, receipts[2]]))
  assert.equal(hasDispatchReplies([first, second, third, reply], inputs, [done, done, done]), false)
  for (const transcript of [
    [first, reply], [first, first, second, third, reply], [first, second, reply, third],
    [first, second, third, { ...reply, error: true }], [first, second, third, { ...reply, source: 'push' }],
    [reply, first, second, third, { ...reply, content: 'unrelated' }],
  ]) assert.equal(hasDispatchReplies(transcript, inputs, receipts), false)
})

test('a check returning without a verdict or throwing after success cannot be recorded as passed', async () => {
  const reporter = new Reporter()
  await reporter.run('empty', async () => {})
  await reporter.run('failure', async mark => { mark('PASS', 'started'); throw new Error('cleanup failed') })
  assert.deepEqual(reporter.records.map(record => [record.id, record.status]), [['empty', 'FAIL'], ['failure', 'FAIL']])
})

test('transport failures retain the concrete cause instead of becoming an undifferentiated fetch failure', async () => {
  const previous = globalThis.fetch
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }) }
  try {
    const result = await api({ baseUrl: 'http://127.0.0.1:1', token: 'fixture' }, 'POST', '/api/fixture', {})
    assert.equal(result.error, 'fetch failed [UND_ERR_HEADERS_TIMEOUT]')
    assert.equal(result.causeCode, 'UND_ERR_HEADERS_TIMEOUT')
  } finally { globalThis.fetch = previous }
})
