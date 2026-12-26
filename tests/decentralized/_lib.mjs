/**
 * Helper library for the decentralized office backend consistency suite.
 *
 * Everything here is HTTP/process-level: no product code is imported. The suite
 * drives the real built nodes launched by scripts/cluster/launch-nodes.mjs and
 * asserts that backend state agrees ACROSS nodes after each action (the core
 * principle in SCENARIOS.md §1.1). See run-scenarios.mjs for the scenarios.
 */

import { spawn, spawnSync } from 'child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'url'
import crypto from 'crypto'
import path from 'path'
import fs from 'fs'
import { clusterDetached } from './_acceptance.mjs'
import { prepareNodeEntry, waitHiddenNodeReady } from '../../scripts/cluster/node-bootstrap.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const PROJECT_ROOT = path.resolve(__dirname, '../..')
const LAUNCHER = path.join(PROJECT_ROOT, 'scripts/cluster/launch-nodes.mjs')

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── Cluster lifecycle (delegates to launch-nodes.mjs) ────────────────────────

export function clusterStop(clusterDir = '.cluster') {
  if (!fs.existsSync(path.resolve(PROJECT_ROOT, clusterDir, 'nodes.json'))) return
  const result = spawnSync(process.execPath, [LAUNCHER, 'stop', '--cluster', clusterDir], {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    timeout: 20000,
  })
  if (result.error || result.status !== 0) throw new Error(`Cluster stop failed (${result.error?.code ?? result.signal ?? result.status})`)
}

/**
 * Pre-seed a PLAINTEXT node identity file so the node's ensureLocalIdentity()
 * takes the load-from-file fast path and never calls Electron safeStorage.
 *
 * Why: on macOS, first-run identity generation encrypts the private key via the
 * OS keychain (safeStorage), which BLOCKS on a keychain prompt that a hidden,
 * GPU-disabled window cannot answer — so a --fresh node hangs forever right
 * after "[FederationStore] Initialized", before the HTTP server ever starts.
 * The product reads decryptString(), which returns a non-ENCRYPTED_PREFIX value
 * as-is, so a plaintext PKCS8 key seeded from Node is loaded verbatim with no
 * keychain access. This mirrors how the launcher pre-seeds config.json.
 */
function seedNodeIdentity(clusterDir, index) {
  const haloDir = path.resolve(PROJECT_ROOT, clusterDir, `node-${index}`, '.halo')
  fs.mkdirSync(haloDir, { recursive: true })
  const file = path.join(haloDir, 'node-identity.json')
  if (fs.existsSync(file)) return // keep a stable identity across restarts
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' })
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const der = publicKey.export({ type: 'spki', format: 'der' })
  const digest = crypto.createHash('sha256').update(der).digest('base64url')
  const id = `id_${digest.slice(0, 32)}`
  fs.writeFileSync(
    file,
    JSON.stringify({ id, displayName: `cluster-node-${index}`, publicKey: publicKeyPem, privateKey: privateKeyPem }, null, 2),
  )
}

/**
 * Keep the previous run's cluster dir as `<dir>.prev` (one generation) so a red
 * run can still be diffed after the next one starts. Nodes left over from that
 * run are stopped first: a straggler still writing into its data dir is what
 * made an in-place wipe fail with ENOTEMPTY. The rename moves the tree in one
 * step; only the older generation is deleted, with retries.
 */
function retirePreviousRun(clusterDir, dirAbs) {
  if (fs.existsSync(path.join(dirAbs, 'nodes.json'))) clusterStop(clusterDir)
  const prev = `${dirAbs}.prev`
  fs.rmSync(prev, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  try {
    fs.renameSync(dirAbs, prev)
  } catch {
    fs.rmSync(dirAbs, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}

export function clusterStart({ nodes = 5, basePort = 3460, fresh = true, clusterDir = '.cluster', quiet = false } = {}) {
  // Manual fresh: wipe ourselves so we can pre-seed identities into node dirs
  // BEFORE the launcher spawns the processes (the launcher's own --fresh would
  // delete our seeded files). We then call the launcher WITHOUT --fresh.
  const dirAbs = path.resolve(PROJECT_ROOT, clusterDir)
  if (fresh && fs.existsSync(dirAbs)) retirePreviousRun(clusterDir, dirAbs)
  for (let i = 1; i <= nodes; i++) seedNodeIdentity(clusterDir, i)

  const args = [LAUNCHER, 'start', '--nodes', String(nodes), '--base-port', String(basePort), '--cluster', clusterDir]
  const res = spawnSync('node', args, { cwd: PROJECT_ROOT, stdio: quiet ? 'pipe' : 'inherit', timeout: 5 * 60_000 })
  // exit code 2 = some node not ready; we still read the manifest and let the
  // runner decide. Non-2 non-0 is a hard launcher failure.
  if (res.status !== 0 && res.status !== 2) {
    throw new Error(`launch-nodes start failed (exit ${res.status})`)
  }
  return loadManifest(clusterDir)
}

export function loadManifest(clusterDir = '.cluster') {
  const file = path.resolve(PROJECT_ROOT, clusterDir, 'nodes.json')
  if (!fs.existsSync(file)) throw new Error(`No manifest at ${file}`)
  return JSON.parse(fs.readFileSync(file, 'utf-8'))
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

/**
 * Bearer-authenticated HTTP call to one node. Returns { status, json } so a
 * caller can assert on status codes (e.g. 401/403 scope checks) without throwing.
 * Network failure (node down) returns { status: 0, json: null, error }.
 */
export async function api(node, method, apiPath, body) {
  try {
    const res = await fetch(`${node.baseUrl}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${node.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    let json = null
    try {
      json = await res.json()
    } catch {
      /* non-JSON body */
    }
    return { status: res.status, json }
  } catch (err) {
    const causeCode = typeof err.cause?.code === 'string' && /^[A-Z0-9_]+$/.test(err.cause.code) ? err.cause.code : undefined
    return { status: 0, json: null, error: `${err.message}${causeCode ? ` [${causeCode}]` : ''}`, ...(causeCode ? { causeCode } : {}) }
  }
}

/** A successful lookup can return null. Only acknowledgements may omit data. */
export async function apiOk(node, method, apiPath, body) {
  const { status, json, error } = await api(node, method, apiPath, body)
  if (status === 0) throw new Error(`node-${node.index} ${method} ${apiPath} transport: ${error}`)
  if (status < 200 || status >= 300 || json?.success !== true || (method === 'GET' && !Object.hasOwn(json, 'data'))) {
    throw new Error(`node-${node.index} ${method} ${apiPath} → ${json?.error ?? 'invalid API response'} (status ${status})`)
  }
  return Object.hasOwn(json, 'data') ? json.data : json
}

/** Poll fn() until it returns truthy, or timeout. Returns the truthy value or null. */
export async function pollUntil(fn, { timeoutMs = 20_000, intervalMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch {
      /* keep polling */
    }
    await sleep(intervalMs)
  }
  return null
}

// ── Office construction helpers (mirror demo-federation.mjs) ──────────────────

export async function createOffice(node, { spaceName, teamName, goal, proposal }) {
  const space = await apiOk(node, 'POST', '/api/spaces', { name: spaceName, icon: '🏢' })
  const team = await apiOk(node, 'POST', '/api/teams', {
    input: {
      name: teamName,
      goal,
      owningSpaceId: space.id,
      memberSourcing: 'ai',
      collabMode: 'structured',
      escalationRouting: 'lead',
    },
    confirmedProposal: proposal,
  })
  return { spaceId: space.id, team }
}

export async function members(node, teamId) {
  const detail = await apiOk(node, 'GET', `/api/teams/${teamId}/detail`)
  return detail?.members ?? []
}

export async function firstNonLeadAppId(node, teamId) {
  const ms = await members(node, teamId)
  const nonLead = ms.find((m) => !m.isLead) ?? ms[0]
  return nonLead?.appId ?? null
}

export async function mintInvite(node, teamId, body = {}) {
  const { status, json } = await api(node, 'POST', `/api/teams/${teamId}/invite`, body)
  if (status !== 200 || !json || typeof json.success !== 'boolean') throw new Error(`Invalid invite response: status=${status}`)
  return json
}

/**
 * Drive a joiner node to provision one local member and join `officeId`.
 * Returns the brought appId. Throws on join failure.
 */
export async function joinOffice(joiner, host, officeId, inviteToken, label) {
  const { bringAppId, localTeamId } = await prepareJoiner(joiner, label)
  const data = await apiOk(joiner, 'POST', `/api/teams/${officeId}/join`, {
    serverUrl: host.baseUrl,
    inviteToken,
    bringAppIds: [bringAppId],
  })
  return { bringAppId, localTeamId, data }
}

export async function prepareJoiner(joiner, label) {
  const { team } = await createOffice(joiner, {
    spaceName: `Joiner ${joiner.index} Space ${label ?? ''}`,
    teamName: `Joiner ${joiner.index} Bench ${label ?? ''}`,
    // Non-blocking specialist: replies trivially when contacted, never escalates,
    // so a federation scenario is never stalled by a member asking for clarification.
    goal: 'Connectivity smoke test only. When contacted, reply with ONE short sentence. Never ask anything; no clarification is needed.',
    proposal: [
      { memberName: `Specialist ${joiner.index}`, role: 'specialist', responsibility: 'When you receive any message, reply with a single short sentence. Never ask for clarification, never escalate.' },
    ],
  })
  const bringAppId = await firstNonLeadAppId(joiner, team.id)
  if (!bringAppId) throw new Error(`node-${joiner.index}: no local member to bring`)
  return { bringAppId, localTeamId: team.id }
}

// ── Cross-node consistency reads + assertions ──────────────────────────────

async function readOnAll(nodes, route, field) {
  return Promise.all(nodes.map(async node => {
    const { status, json, error } = await api(node, 'GET', route)
    const ok = status === 200 && json?.success === true && Object.hasOwn(json, 'data')
    return { node, status, [field]: ok ? json.data : null, error: ok ? null : error ?? json?.error ?? 'invalid API response' }
  }))
}

export function detailOnAll(nodes, teamId) {
  return readOnAll(nodes, `/api/teams/${teamId}/detail`, 'detail')
}

export function presenceOnAll(nodes, teamId) {
  return readOnAll(nodes, `/api/teams/${teamId}/federation/presence`, 'presence')
}

/** Stable signature of a node's roster: sorted member appIds + lead + sorted edges. */
function rosterSignature(detail) {
  if (!detail) return null
  const ms = (detail.members ?? []).map((m) => m.appId).sort()
  const lead = detail.team?.leadAppId ?? null
  const edges = (detail.edges ?? [])
    .map((e) => `${e.from ?? e.fromAppId ?? ''}->${e.to ?? e.toAppId ?? ''}`)
    .sort()
  return JSON.stringify({ ms, lead, edges })
}

/**
 * Assert every node's roster agrees on {member set, lead, edges}. `nodes` may be
 * a subset (only those expected to share the office). Returns
 * { ok, evidence, perNode:[{index, members, lead}] }.
 */
export function assertConsistentRoster(details, { expectMembers } = {}) {
  const perNode = []
  if (!details.length) return { ok: false, evidence: 'no nodes to compare', perNode }
  for (const { node, detail, error } of details) {
    const lead = detail?.team?.leadAppId
    if (error || !Array.isArray(detail?.members) || !Array.isArray(detail.edges)) {
      return { ok: false, evidence: `node-${node.index} unavailable roster: ${error ?? 'missing members or edges'}`, perNode }
    }
    const members = detail.members.map(member => member.appId).sort()
    if (!lead || !members.includes(lead) || members.some(id => !id) || new Set(members).size !== members.length) {
      return { ok: false, evidence: `node-${node.index} invalid member identities or lead`, perNode }
    }
    perNode.push({ index: node.index, members, lead })
  }
  const sigs = details.map((d) => rosterSignature(d.detail))
  const allSame = sigs.every((s) => s === sigs[0])
  let ok = allSame
  let evidence = allSame
    ? `all ${details.length} nodes agree: ${perNode[0].members.length} members, lead=${perNode[0].lead}`
    : `roster mismatch: ${perNode.map((p) => `n${p.index}=[${p.members.join(',')}] lead=${p.lead}`).join(' | ')}`
  if (ok && expectMembers != null && perNode[0].members.length !== expectMembers) {
    ok = false
    evidence = `expected ${expectMembers} members, got ${perNode[0].members.length} (${perNode[0].members.join(',')})`
  }
  return { ok, evidence, perNode }
}

/**
 * Assert board (tasks/findings) agreement across nodes: same task-id set, no
 * duplicate task ids within any node, committedWriteAuthority ≤ 1 (single
 * authority — derived from presence authority.isSelf count).
 */
export function assertConsistentBoard(details, presences) {
  if (!details.length) return { ok: false, evidence: 'no board data' }
  let baseline
  for (const { node, detail, error } of details) {
    if (error || !Array.isArray(detail?.tasks) || !Array.isArray(detail.findings)) {
      return { ok: false, evidence: `node-${node.index} unavailable board` }
    }
    const tasks = detail.tasks.map(task => task.id).sort()
    const findings = detail.findings.map(finding => finding.id).sort()
    for (const ids of [tasks, findings]) {
      if (ids.some(id => !id) || new Set(ids).size !== ids.length) {
        return { ok: false, evidence: `node-${node.index} missing or duplicate board identities` }
      }
    }
    if (!tasks.length && !findings.length) return { ok: false, evidence: `node-${node.index} empty board` }
    const signature = JSON.stringify({ tasks, findings })
    baseline ??= signature
    if (signature !== baseline) return { ok: false, evidence: `node-${node.index} task or finding identities differ` }
  }
  const authority = new Map(presences.map(row => [row.node.index, row.presence?.authority?.isSelf]))
  if (presences.length !== details.length || details.some(row => typeof authority.get(row.node.index) !== 'boolean')) {
    return { ok: false, evidence: 'missing authority observation' }
  }
  const count = [...authority.values()].filter(Boolean).length
  return { ok: count <= 1, evidence: `task and finding identities agree across ${details.length} nodes; authoritySelf=${count}` }
}

/**
 * The team's newest run. A member message, transcript read or stop names the
 * conversation it is for; none is chosen on the caller's behalf.
 */
export async function latestRunEpochId(node, teamId) {
  const epochs = await apiOk(node, 'GET', `/api/teams/${teamId}/epochs`)
  return epochs.find((e) => e.lifecycle === 'run')?.id ?? null
}

/** Open a one-to-one conversation with a member, for a script that has no run to talk in. */
export async function openMemberConversation(node, teamId, memberAppId) {
  return (await apiOk(node, 'POST', `/api/teams/${teamId}/conversations`, { memberAppId })).epochId
}

// The receipt separates trimmed text blocks with blank lines. The journal can concatenate them.
function matchesReceipt(content, receipt) {
  if (typeof receipt !== 'string' || !receipt.trim()) return false
  let rest = content.trim()
  for (const block of receipt.trim().split(/\r?\n\r?\n/)) {
    if (!rest.startsWith(block.trim())) return false
    rest = rest.slice(block.trim().length).trimStart()
  }
  return rest.length === 0
}

export function hasDispatchReplies(messages, inputs, receipts, tags) {
  if (!inputs.length || inputs.length !== receipts.length || new Set(inputs).size !== inputs.length) return false
  if (tags && (tags.length !== inputs.length || new Set(tags).size !== inputs.length || tags.some(tag => !tag))) return false
  const replies = messages.flatMap((row, index) =>
    row.role === 'assistant' && row.source !== 'push' && !row.error && !row.ending && !row.metadata?.ending &&
      typeof row.content === 'string' && row.content.trim() ? [{ index, content: row.content }] : [])
  const used = new Set()
  return inputs.every((input, i) => {
    const isInput = row => row.role === 'user' && row.content === input
    const at = messages.findIndex(isInput)
    const receipt = receipts[i]
    if (at < 0 || messages.findLastIndex(isInput) !== at || receipt?.ok !== true) return false
    const answers = reply => reply.index > at && (!tags || reply.content.includes(tags[i]))
    if (receipt.delivery === 'queued' || receipt.delivery === 'mid_turn') {
      return receipt.finalMessage === null && replies.some(answers)
    }
    if (receipt.delivery !== undefined) return false
    // A remote turn can return the same text to several callers. Require a distinct acknowledgement for each.
    const reply = replies.find(row => answers(row) && matchesReceipt(row.content, receipt.finalMessage) && (tags || !used.has(row.index)))
    if (!reply) return false
    used.add(reply.index)
    return true
  })
}

/** GET /chat-messages for one member, in one conversation, from every node; returns per-node transcripts. */
export async function chatOnAll(nodes, teamId, appId, epochId) {
  if (!appId || !epochId) throw new Error('Reading a transcript requires a member and a conversation')
  const query = new URLSearchParams({ appId, epochId })
  return readOnAll(nodes, `/api/teams/${teamId}/chat-messages?${query}`, 'messages')
}

/**
 * The built app entry the suite spawns directly (revive/restore paths).
 * electron-vite has emitted both extensions across versions; take whichever the
 * current build produced, and fail loudly when neither exists — spawning
 * Electron with an undefined entry produces an unrelated, confusing error.
 */
export function appEntryPath() {
  const candidates = ['index.cjs', 'index.mjs'].map((name) => path.join(PROJECT_ROOT, 'out/main', name))
  const appEntry = candidates.find((candidate) => fs.existsSync(candidate))
  if (!appEntry) {
    throw new Error(`Built app not found (checked ${candidates.join(', ')}). Run "npm run build" first.`)
  }
  return appEntry
}

// ── Fault injection (process level) ──────────────────────────────────────────

export function killNode(node) {
  try {
    process.kill(node.pid, 'SIGKILL')
    return true
  } catch {
    return false
  }
}

/**
 * Revive a previously-killed node by re-spawning the built app with the SAME
 * isolated HOME/HALO_DATA_DIR, so it restores its identity + auto-rejoins. The
 * launcher's seedNodeConfig already wrote config.json under nodeDir/.halo, and
 * --fresh is NOT used so on-disk state (identity, join-conn) survives.
 * Returns the new pid (the node object's pid is updated in place).
 */
export async function reviveNode(node, clusterDir = '.cluster') {
  const manifestFile = path.resolve(PROJECT_ROOT, clusterDir, 'nodes.json')
  const manifest = loadManifest(clusterDir)
  const recorded = manifest.nodes.find(entry => entry.index === node.index)
  if (!recorded || recorded.pid !== node.pid) throw new Error('The node to revive does not match its cluster manifest')
  const appEntry = appEntryPath()
  const nodeDir = path.resolve(PROJECT_ROOT, clusterDir, `node-${node.index}`)
  const out = fs.openSync(node.logFile ?? path.join(nodeDir, 'node.log'), 'a')
  const electronBinary = (await import('electron')).default
  const { ELECTRON_RUN_AS_NODE: _ignored, ...cleanEnv } = process.env
  const child = spawn(electronBinary, [prepareNodeEntry(appEntry, nodeDir)], {
    cwd: PROJECT_ROOT,
    detached: clusterDetached(),
    stdio: ['ignore', out, out],
    env: {
      ...cleanEnv,
      HOME: nodeDir,
      USERPROFILE: nodeDir,
      HALO_DATA_DIR: path.join(nodeDir, '.halo'),
      HALO_E2E_TEST: '1',
      ELECTRON_DISABLE_GPU: '1',
    },
  })
  try { await once(child, 'spawn') }
  finally { fs.closeSync(out) }
  const staged = `${manifestFile}.${crypto.randomUUID()}.tmp`
  try {
    recorded.pid = child.pid
    fs.writeFileSync(staged, JSON.stringify(manifest, null, 2), { flag: 'wx' })
    fs.renameSync(staged, manifestFile)
  } catch (error) {
    try {
      if (clusterDetached()) process.kill(-child.pid, 'SIGKILL')
      else child.kill('SIGKILL')
    } catch (stopError) {
      if (stopError.code !== 'ESRCH') console.error(`[cluster] Unrecorded revived node could not be stopped: pid=${child.pid}, code=${stopError.code ?? 'unknown'}`)
    }
    throw new Error('Could not record the revived cluster process', { cause: error })
  } finally {
    fs.rmSync(staged, { force: true })
  }
  child.unref()
  node.pid = child.pid
  // Stop commands also run in another process, so the manifest must follow a revival.
  const manifestPath = path.resolve(PROJECT_ROOT, clusterDir, 'nodes.json')
  try {
    const manifest = loadManifest(clusterDir)
    const recorded = manifest.nodes.find(entry => entry.index === node.index)
    if (!recorded) throw new Error(`Revived node-${node.index} is absent from the cluster manifest`)
    recorded.pid = node.pid
    const temporary = `${manifestPath}.tmp`
    fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2))
    fs.renameSync(temporary, manifestPath)
  } catch (error) {
    if (process.platform === 'win32') child.kill('SIGTERM')
    else process.kill(-child.pid, 'SIGTERM')
    throw error
  }
  const startupDeadline = Date.now() + 60000
  const ok = await pollUntil(
    async () => {
      const r = await api(node, 'GET', '/api/teams')
      return r.status === 200
    },
    { timeoutMs: Math.max(1, startupDeadline - Date.now()), intervalMs: 1000 },
  )
  if (ok) await waitHiddenNodeReady(nodeDir, node.pid, appEntry, startupDeadline)
  return ok ? node.pid : null
}

// ── Reporting harness ─────────────────────────────────────────────────────────

export class Reporter {
  constructor() {
    this.records = []
  }
  add(id, status, evidence, extra = {}) {
    this.records.push({ id, status, evidence, ...extra })
    const icon = { PASS: '✅', FAIL: '❌', PARTIAL: '⚠️', SKIP: '⏭️' }[status] ?? '?'
    console.log(`${icon} ${id}: ${status} — ${evidence}`)
  }
  pass(id, ev, x) { this.add(id, 'PASS', ev, x) }
  fail(id, ev, x) { this.add(id, 'FAIL', ev, x) }
  partial(id, ev, x) { this.add(id, 'PARTIAL', ev, x) }
  skip(id, ev, x) { this.add(id, 'SKIP', ev, x) }

  /** Wrap a scenario body so a throw becomes a FAIL instead of aborting the run. */
  async run(id, fn) {
    const verdicts = []
    try {
      await fn((status, evidence, extra) => { verdicts.push({ status, evidence, extra }) })
      if (verdicts.length !== 1) throw new Error(`expected one verdict, received ${verdicts.length}`)
      const { status, evidence, extra } = verdicts[0]
      if (!['PASS', 'FAIL', 'PARTIAL', 'SKIP'].includes(status)) throw new Error(`unknown verdict: ${status}`)
      this.add(id, status, evidence, extra)
    } catch (err) {
      this.add(id, 'FAIL', `threw: ${err.message}`)
    }
  }

  tally() {
    const t = { PASS: 0, FAIL: 0, PARTIAL: 0, SKIP: 0 }
    for (const r of this.records) t[r.status] = (t[r.status] ?? 0) + 1
    return { total: this.records.length, ...t }
  }
}
