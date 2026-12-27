#!/usr/bin/env node
/**
 * Decentralized office — backend consistency scenario runner (HTTP-driven).
 *
 * Stands up a real N-node cluster via scripts/cluster/launch-nodes.mjs, then
 * executes the scenarios catalogued in SCENARIOS.md (categories A–L). After each
 * action it pulls state from EVERY relevant node and asserts cross-node
 * agreement (SCENARIOS.md §1.1). Read-only + fault injection only; no product
 * code is touched. Always stops the cluster in finally.
 *
 * Usage:
 *   node tests/decentralized/run-scenarios.mjs --all
 *   node tests/decentralized/run-scenarios.mjs --only A1,B1,D1
 *   node tests/decentralized/run-scenarios.mjs --all --no-start   (use a running cluster)
 *   node tests/decentralized/run-scenarios.mjs --all --nodes 5
 */

import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { participantScenarioIds, startParticipantModel, runParticipantScenarios } from './participant-scenarios.mjs'
import { checkedRunPath, declareClusterCases, isMain, startAcceptanceRun } from './_acceptance.mjs'
import {
  PROJECT_ROOT,
  clusterStart,
  clusterStop,
  loadManifest,
  api,
  apiOk,
  pollUntil,
  sleep,
  createOffice,
  members,
  firstNonLeadAppId,
  mintInvite,
  joinOffice,
  prepareJoiner,
  detailOnAll,
  presenceOnAll,
  assertConsistentRoster,
  assertConsistentBoard,
  chatOnAll,
  hasDispatchReplies,
  killNode,
  reviveNode,
  Reporter,
} from './_lib.mjs'

export const acceptanceCases = declareClusterCases('federation', import.meta.url, [
  { nativeId: 'P1', caseId: 'offices.cluster.scoped-participant', title: 'A remote member keeps its local assistant private and shares its own summary', mode: 'scripted' },
  { nativeId: 'P2', caseId: 'offices.cluster.scoped-participant-cancel', title: 'A parent stops its internal assistant without a late wake and continues new human work', mode: 'scripted', variant: { action: 'stop' } },
  { nativeId: 'P3', caseId: 'offices.cluster.scoped-participant-cancel', title: 'Deleting a shared team closes internal helpers and preserves independent digital humans', mode: 'scripted', variant: { action: 'delete' } },
  { nativeId: 'A1', caseId: 'offices.cluster.independent-identities', title: 'Independent nodes expose distinct identities and working endpoints' },
  { nativeId: 'A2', caseId: 'offices.cluster.identity-restart', title: 'A restarted node retains its identity' },
  { nativeId: 'A3', caseId: 'offices.cluster.profile-isolation', title: 'Node ports and data directories remain isolated' },
  { nativeId: 'B1', caseId: 'offices.cluster.join-roster', title: 'An invited member joins a roster shared by both nodes' },
  { nativeId: 'B2', caseId: 'offices.cluster.stable-invite', title: 'Repeated invitation creation retains the same invitation' },
  { nativeId: 'B3', caseId: 'offices.cluster.revoked-invite', title: 'Revoking an invite blocks new joins without removing seated members' },
  { nativeId: 'B5', caseId: 'offices.cluster.five-node-roster', title: 'Five joined nodes converge on the same roster', nodes: 5 },
  { nativeId: 'B6', caseId: 'offices.cluster.invalid-dotted-credential', title: 'An invalid dotted credential is rejected without blocking the host' },
  { nativeId: 'C1', caseId: 'offices.cluster.member-offline', title: 'A killed member owner is marked offline' },
  { nativeId: 'C4', caseId: 'offices.cluster.member-rejoin', title: 'A restarted member owner rejoins its office' },
  { nativeId: 'C5', caseId: 'offices.cluster.host-restart', title: 'A restarted host restores its office' },
  { nativeId: 'C6', caseId: 'offices.cluster.minority-pauses', title: 'A survivor without quorum does not appoint itself authority', nodes: 2 },
  { nativeId: 'C6b', caseId: 'offices.cluster.owner-takes-back', title: 'A returning creator takes its office back from the elected survivor' },
  { nativeId: 'D1', caseId: 'offices.cluster.lead-propagation', title: 'Changing the lead propagates to joined nodes' },
  { nativeId: 'D2', caseId: 'offices.cluster.member-addition', title: 'Adding a member propagates to joined nodes' },
  { nativeId: 'D3', caseId: 'offices.cluster.member-removal', title: 'Removing a member propagates to joined nodes' },
  { nativeId: 'D4', caseId: 'offices.cluster.reporting-lines', title: 'Reporting lines converge across nodes' },
  { nativeId: 'D5', caseId: 'offices.cluster.concurrent-roster', title: 'Concurrent lead and reporting-line changes both converge' },
  { nativeId: 'E1', caseId: 'offices.cluster.shared-run', title: 'Starting work shares the active run identity', mode: 'live' },
  { nativeId: 'E3', caseId: 'offices.cluster.shared-activity', title: 'Run activity is visible consistently across nodes', mode: 'live', requires: ['E1'] },
  { nativeId: 'E4', caseId: 'offices.cluster.run-settles', title: 'Completing a run clears working state across nodes', mode: 'live', requires: ['E1'] },
  { nativeId: 'F1', caseId: 'offices.cluster.board-replication', title: 'Work records converge without duplicate task identities', mode: 'live', requires: ['E1'] },
  { nativeId: 'G1', caseId: 'offices.cluster.owner-history', title: 'Every participating node can read a remote member transcript', mode: 'live' },
  { nativeId: 'G2', caseId: 'offices.cluster.reply-persistence', title: 'A newly delivered message and real reply persist consistently', mode: 'live' },
  { nativeId: 'G3', caseId: 'offices.cluster.offline-history', title: 'An offline history owner produces a prompt readable result or unavailable response' },
  { nativeId: 'G4', caseId: 'offices.cluster.history-isolation', title: 'A nonmember transcript request is refused' },
  { nativeId: 'H1', caseId: 'offices.cluster.host-to-member', title: 'A host request reaches a remote member and returns a consistent reply', mode: 'live' },
  { nativeId: 'H2', caseId: 'offices.cluster.member-to-host', title: 'A joined node can contact a host-owned member', mode: 'live' },
  { nativeId: 'H3', caseId: 'offices.cluster.member-to-member', title: 'A joined node can contact another joined node member', mode: 'live' },
  { nativeId: 'H4', caseId: 'offices.cluster.contact-after-completion', title: 'A member remains contactable after the previous run completes', mode: 'live' },
  { nativeId: 'H6', caseId: 'offices.cluster.own-history', title: 'A joined node reads its own member transcript', mode: 'live' },
  { nativeId: 'H7', caseId: 'offices.cluster.dispatch-receipt', title: 'A remote send receives a bounded backend acknowledgement', mode: 'live' },
  { nativeId: 'I1', caseId: 'offices.cluster.kick-member', title: 'Removing a remote member converges in the host roster' },
  { nativeId: 'I2', caseId: 'offices.cluster.leave-office', title: 'Leaving an office removes the joined membership' },
  { nativeId: 'I3', caseId: 'offices.cluster.dissolve-office', title: 'Dissolving an office removes its joined copies' },
  { nativeId: 'I5', caseId: 'offices.cluster.dissolve-keeps-local', title: 'Dissolving an office preserves the joined node local teams' },
  { nativeId: 'K1', caseId: 'offices.cluster.concurrent-dispatch', title: 'Concurrent requests produce distinct consistent replies', mode: 'live' },
  { nativeId: 'K3', caseId: 'offices.cluster.five-node-consistency', title: 'A five-node office retains a consistent roster', nodes: 5 },
  { nativeId: 'K7', caseId: 'offices.cluster.office-isolation', title: 'Separate offices do not share member identities' },
  { nativeId: 'L1', caseId: 'offices.cluster.multiple-offices', title: 'Multiple offices on one host keep distinct replicas' },
  { nativeId: 'L2', caseId: 'offices.cluster.remote-lead', title: 'A remote member can become lead consistently' },
  { nativeId: 'M1', caseId: 'offices.cluster.task-creation', title: 'A task created by a joined node is replicated office-wide' },
  { nativeId: 'M2', caseId: 'offices.cluster.task-rename', title: 'A task rename converges across nodes', requires: ['M1'] },
  { nativeId: 'M3', caseId: 'offices.cluster.task-end', title: 'Shared archives preserve the actor and leave other tasks open' },
])

function parseArgs(argv) {
  const args = { only: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--all') args.all = true
    else if (a === '--no-start') args.noStart = true
    else if (a === '--only') args.only = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--nodes') args.nodes = Number(argv[++i])
    else if (a === '--cluster') args.cluster = argv[++i]
    else if (a === '--list') args.list = true
    else if (a === '--results') args.results = argv[++i]
    else if (a === '--acceptance-selection') args.acceptanceSelection = argv[++i]
    else if (a === '--acceptance-events') args.acceptanceEvents = argv[++i]
  }
  return args
}

const ARGS = parseArgs(process.argv.slice(2))
const CLUSTER_DIR = ARGS.cluster || '.cluster'
const NODE_COUNT = ARGS.nodes || 5
const want = (id) => ARGS.all || !ARGS.only || ARGS.only.includes(id)

const reporter = new Reporter()

/** Presence convergence: wait until host sees >= n nodes for the office. */
async function waitPresence(host, officeId, n, timeoutMs = 30_000) {
  return pollUntil(
    async () => {
      const { json } = await api(host, 'GET', `/api/teams/${officeId}/federation/presence`)
      const nodes = json?.data?.nodes ?? []
      return nodes.length >= n ? json.data : null
    },
    { timeoutMs, intervalMs: 1500 },
  )
}

async function dispatchAndRead(sender, readers, officeId, appId, epochId, label) {
  const message = `[${label} ${randomUUID()}] Please acknowledge briefly.`
  const sent = await api(sender, 'POST', `/api/teams/${officeId}/members/${appId}/send`, { message, epochId })
  const receipt = sent.json?.data
  if (sent.status !== 200 || sent.json?.success !== true || receipt?.ok !== true) {
    return { ok: false, why: `send status=${sent.status} reason=${receipt?.reason ?? sent.json?.error}` }
  }
  const rows = await pollUntil(async () => {
    const chats = await chatOnAll(readers, officeId, appId, epochId)
    if (chats.length !== readers.length || chats.some(chat => chat.status !== 200 || chat.error || !Array.isArray(chat.messages))) return null
    const signatures = chats.map(chat => JSON.stringify(chat.messages.map(row => [row.role, row.content])))
    if (!signatures.every(signature => signature === signatures[0])) return null
    return chats.every(chat => hasDispatchReplies(chat.messages, [message], [receipt])) ? chats[0].messages.length : null
  }, { timeoutMs: 90_000, intervalMs: 3000 })
  return { ok: !!rows, why: rows ? `matched input and reply across ${readers.length} readers (${rows} messages)` : 'no consistent reply to the current message' }
}

/** Build a host office and have `joiners` join it. Returns { officeId, inviteToken, inviteJti, broughtAppIds }. */
async function buildOffice(host, joiners, label) {
  const { team } = await createOffice(host, {
    spaceName: `Host Space ${label}`,
    teamName: `Office ${label}`,
    // Self-contained, non-blocking task: this suite tests the federation transport,
    // not the model's ability to do open-ended work. A member that asks for
    // clarification would escalate and stall the scenario, so the goal/role tell
    // every member to answer trivially and never escalate.
    goal: 'Connectivity smoke test only. When contacted, reply with ONE short sentence (e.g. a fun fact). Never ask the user anything; no clarification is ever needed.',
    proposal: [{ memberName: 'Analyst', role: 'analyst', responsibility: 'When you receive any message, reply with a single short sentence. Never ask for clarification, never escalate.' }],
  })
  const officeId = team.id
  const inv = await mintInvite(host, officeId)
  if (!inv?.success) throw new Error(`invite mint failed: ${inv?.error}`)
  const broughtAppIds = []
  const localTeamIds = []
  for (const j of joiners) {
    const { bringAppId, localTeamId } = await joinOffice(j, host, officeId, inv.data.token, label)
    broughtAppIds.push(bringAppId)
    localTeamIds.push(localTeamId)
  }
  if (!await waitPresence(host, officeId, joiners.length + 1)) throw new Error(`Office ${label} did not reach the required node count`)
  return { officeId, inviteToken: inv.data.token, inviteJti: inv.data.jti, broughtAppIds, localTeamIds }
}

async function main() {
  if (ARGS.list) { console.log(JSON.stringify(acceptanceCases)); return }
  const acceptance = startAcceptanceRun({ root: PROJECT_ROOT, cases: acceptanceCases, selectionFile: ARGS.acceptanceSelection, eventFile: ARGS.acceptanceEvents })
  if (acceptance) {
    if (ARGS.noStart || ARGS.all || !ARGS.results || !ARGS.cluster) throw new Error('Acceptance cluster runs require isolated output and explicit selection')
    checkedRunPath(PROJECT_ROOT, ARGS.results)
    checkedRunPath(PROJECT_ROOT, ARGS.cluster)
    if (JSON.stringify([...ARGS.only ?? []].sort()) !== JSON.stringify([...acceptance.nativeIds].sort())) throw new Error('Native cluster selection differs from its acceptance declaration')
  }
  const failures = []
  let manifest
  let participantModel
  let ownsCluster = false
  try {
    const scripted = ARGS.only?.filter(id => participantScenarioIds.includes(id)) ?? []
    if (scripted.length) {
      if (ARGS.only.some(id => !participantScenarioIds.includes(id)) || !ARGS.results || ARGS.noStart) {
        throw new Error('Scripted participant checks require their own fresh cluster selection and an explicit results directory.')
      }
      checkedRunPath(PROJECT_ROOT, ARGS.results)
      participantModel = await startParticipantModel(path.join(path.dirname(path.resolve(ARGS.results)), 'participant-model'))
    }
    if (ARGS.noStart) {
      manifest = loadManifest(CLUSTER_DIR)
    } else {
      clusterStop(CLUSTER_DIR)
      ownsCluster = true
      manifest = clusterStart({ nodes: NODE_COUNT, fresh: true, clusterDir: CLUSTER_DIR })
    }

    const hasModel = !!manifest.model?.hasKey
    const allNodes = manifest.nodes.filter(n => n.ready)
    console.log(`\n=== Cluster: ${allNodes.length} ready node(s), model key=${hasModel} ===\n`)
    if (allNodes.length < 2) throw new Error('Need at least 2 ready nodes')
    if (acceptance && acceptance.tests.some(test => test.cluster.nodes !== allNodes.length)) {
      throw new Error(`Expected ${acceptance.tests[0].cluster.nodes} ready nodes, got ${allNodes.length}`)
    }

    const [host, ...joiners] = allNodes
    await categoryA(allNodes)
    await categoryB(host, joiners[0], allNodes)
    await categoryCD(host, joiners, allNodes)
    await categoryEF(host, joiners, hasModel)
    await categoryG(host, joiners[0], hasModel)
    await categoryH(host, joiners, hasModel)
    await categoryI(host, joiners[0])
    await categoryJ(host, joiners[0])
    await categoryK(host, joiners, hasModel)
    await categoryL(host, joiners)
    await categoryM(host, joiners)
    await runParticipantScenarios({ host, joiners, fixture: participantModel, buildOffice, reporter, want })
  } catch (error) {
    failures.push(error)
  } finally {
    if (manifest) {
      try { writeResults(manifest, !!manifest.model?.hasKey) } catch (error) { failures.push(error) }
    }
    if (ownsCluster) {
      try { clusterStop(CLUSTER_DIR) } catch (error) { failures.push(error) }
    }
    try { await participantModel?.close() } catch (error) { failures.push(error) }
  }
  const failure = failures.length > 1 ? new AggregateError(failures, 'Cluster run and cleanup failed') : failures[0]
  acceptance?.finish(reporter.records, failure)
  if (failure) throw failure
}

// ── A. Cluster & identity ────────────────────────────────────────────────────
async function categoryA(nodes) {
  if (want('A1')) {
    const statuses = await Promise.all(nodes.map((n) => api(n, 'GET', '/api/remote/status')))
    const all200 = statuses.every(s => s.status === 200 && s.json?.success === true && s.json.data?.active === true)
    const ids = nodes.map((n) => n.identityId)
    const ports = nodes.map((n) => n.port)
    const uniqIds = ids.every(Boolean) && new Set(ids).size === ids.length
    const uniqPorts = ports.every(Number.isInteger) && new Set(ports).size === ports.length
    // SCENARIOS uses /api/health; the actual liveness endpoint is /api/remote/status.
    const ok = nodes.length >= 3 && all200 && uniqIds && uniqPorts
    reporter[ok ? 'pass' : 'fail']('A1', `${nodes.length} nodes status=${all200 ? 'all200' : 'NOT all 200'}, uniqueIds=${uniqIds}, uniquePorts=${uniqPorts}`)
  }

  if (want('A2')) {
    // Restart node-2 and confirm identityId is stable (node-identity.json persists).
    const target = nodes[1]
    const before = target.identityId
    killNode(target)
    await sleep(2000)
    const pid = await reviveNode(target, CLUSTER_DIR)
    if (!pid) {
      reporter.fail('A2', 'node did not come back up after revive')
    } else {
      const idFile = path.resolve(PROJECT_ROOT, CLUSTER_DIR, `node-${target.index}`, '.halo', 'node-identity.json')
      let after = null
      try {
        after = JSON.parse(fs.readFileSync(idFile, 'utf-8'))?.id
      } catch {}
      const ok = after && after === before
      reporter[ok ? 'pass' : 'fail']('A2', `identity before=${before} after=${after}`)
    }
  }

  if (want('A3')) {
    const ports = nodes.map((n) => n.port)
    const dirs = nodes.map((n) => n.dataDir)
    const uniqPorts = ports.every(Number.isInteger) && new Set(ports).size === ports.length
    const uniqDirs = dirs.every(Boolean) && new Set(dirs.map(dir => fs.realpathSync(dir))).size === dirs.length
    const ok = nodes.length >= 3 && uniqPorts && uniqDirs
    reporter[ok ? 'pass' : 'fail']('A3', `${nodes.length} nodes, uniquePorts=${uniqPorts}, isolatedDataDirs=${uniqDirs}`)
  }
}

// ── B. Office create / invite / join ─────────────────────────────────────────
async function categoryB(host, joiner, allNodes) {
  let office
  if (want('B1') || want('B5')) {
    const partis = want('B5') ? allNodes.slice(1, 5) : [joiner]
    office = await buildOffice(host, partis, 'B')
    const details = await detailOnAll([host, ...partis], office.officeId)
    const r = assertConsistentRoster(details, { expectMembers: 2 + partis.length })
    const hasRemote = office.broughtAppIds.every(id => details[0].detail?.members?.some(m => m.origin === 'remote' && m.appId === id))
    if (want('B1')) reporter[r.ok && hasRemote ? 'pass' : 'fail']('B1', `${r.evidence}; host sees all invited members=${hasRemote}`)
    if (want('B5')) reporter[r.ok && hasRemote && details.length === 5 ? 'pass' : 'fail']('B5', `${details.length} nodes: ${r.evidence}; all invited members=${hasRemote}`)
  }

  if (want('B2')) {
    // Invite stability: re-minting returns the same token/jti.
    const { team } = await createOffice(host, { spaceName: 'B2 Space', teamName: 'B2 Office', goal: 'g', proposal: [{ memberName: 'A', role: 'analyst', responsibility: 'r' }] })
    const i1 = await mintInvite(host, team.id)
    const i2 = await mintInvite(host, team.id)
    const same = i1?.success && i2?.success && i1.data?.jti && i1.data.token && i1.data.jti === i2.data?.jti && i1.data.token === i2.data.token
    reporter[same ? 'pass' : 'fail']('B2', `same nonempty invitation and identifier=${!!same}`)
  }

  if (want('B3')) {
    const off = await buildOffice(host, [joiner], 'B3')
    await apiOk(host, 'DELETE', `/api/teams/${off.officeId}/invite/${off.inviteJti}`)
    const j2 = allNodes[2]
    if (!j2) {
      reporter.skip('B3', 'need a 3rd node to test post-revoke join')
    } else {
      const { bringAppId } = await prepareJoiner(j2, 'B3b')
      const join = await api(j2, 'POST', `/api/teams/${off.officeId}/join`, {
        serverUrl: host.baseUrl, inviteToken: off.inviteToken, bringAppIds: [bringAppId],
      })
      const rejected = join.status === 200 && join.json?.success === false && ['AUTH_REJECTED', 'CREDENTIAL_INVALID'].includes(join.json.error)
      const det = await detailOnAll([host, joiner], off.officeId)
      const stillSeated = assertConsistentRoster(det).ok && det[0].detail.members.some(m => m.origin === 'remote' && m.appId === off.broughtAppIds[0])
        && !det[0].detail.members.some(m => m.appId === bringAppId)
      reporter[rejected && stillSeated ? 'pass' : 'fail']('B3', `revokedJoinRejected=${rejected} status=${join.status}; seatedMemberRetained=${stillSeated}`)
    }
  }

  if (want('B4')) {
    // One-time/concurrent reuse: default invites are reusable (B2), so a true
    // one-time link cannot be minted from this HTTP surface. Honest SKIP.
    reporter.skip('B4', 'no one-time invite option on POST /invite (default invites are reusable per B2); cannot drive single-use semantics over HTTP')
  }

  if (want('B6')) {
    // A PIN containing "." must not be misclassified as an office-member
    // credential and lock the node out. Node PINs are "HaloNode-N-Aa1!" (no
    // dot), so probe the auth path directly: a "." bearer that is NOT a valid
    // office credential must 401, not wedge the server.
    const bad = { ...host, token: 'has.dot.token' }
    const r = await api(bad, 'GET', '/api/teams')
    const stillAlive = (await api(host, 'GET', '/api/teams')).status === 200
    const ok = (r.status === 401 || r.status === 403) && stillAlive
    reporter[ok ? 'pass' : 'partial']('B6', `dotToken status=${r.status}, nodeStillServes=${stillAlive} (note: cannot drive a real custom-PIN login over this harness; auth-path probe only)`)
  }

  if (want('B7') || want('B8')) {
    // Verifying 401/403 here needs a real office-credential bearer, but the
    // invite token authenticates WS join, not HTTP; minting an HTTP
    // office-member bearer is not exposed by this harness.
    reporter.skip('B7', 'office-member HTTP bearer not mintable via harness (PIN-only auth available); cannot exercise dual-credential 401/403 matrix')
    reporter.skip('B8', 'WS office-scope event filtering requires a WS office-credential client; not drivable from this HTTP harness')
  }
  return office
}

// ── C. Presence/offline/restart + D. Roster consistency ──────────────────────
function hasOnlyEdge(detail, edge) {
  return detail?.edges?.length === 1 && detail.edges[0].fromAppId === edge.fromAppId && detail.edges[0].toAppId === edge.toAppId
}

async function categoryCD(host, joiners, allNodes) {
  const joiner = joiners[0]

  // Shared office for C/D with 2 joiners where available.
  const dParts = joiners.slice(0, 2)
  let office = null
  if (['C1', 'C4', 'C6', 'D1', 'D2', 'D3', 'D4', 'D5'].some(want)) {
    office = await buildOffice(host, dParts, 'CD')
  }

  if (want('D1')) {
    // Change lead on host; every joiner's /detail reflects new lead.
    const hostMembers = await members(host, office.officeId)
    const newLead = hostMembers.find(m => m.origin !== 'remote' && !m.isLead)
    if (!newLead) throw new Error('No alternative host member available for a lead change')
    await apiOk(host, 'PATCH', `/api/teams/${office.officeId}`, { leadAppId: newLead.appId })
    const conv = await pollUntil(async () => {
      const det = await detailOnAll([host, ...dParts], office.officeId)
      const leads = det.map((d) => d.detail?.team?.leadAppId)
      return leads.every((l) => l === newLead.appId) ? det : null
    }, { timeoutMs: 15_000, intervalMs: 1000 })
    if (conv) {
      reporter.pass('D1', `all nodes converged to new lead=${newLead.appId}`)
    } else {
      const det = await detailOnAll([host, ...dParts], office.officeId)
      reporter.fail('D1', `lead not converged: ${det.map((d) => `n${d.node.index}=${d.detail?.team?.leadAppId}`).join(' | ')} expected=${newLead.appId}`)
    }
  }

  if (want('D2')) {
    // Host adds an AI member; all nodes' rosters converge to include it.
    const before = (await members(host, office.officeId)).length
    // Add by provisioning a 2nd local member on host and POST /members.
    const { team: extra } = await createOffice(host, { spaceName: 'D2 extra', teamName: 'D2 extra', goal: 'g', proposal: [{ memberName: 'Extra', role: 'analyst', responsibility: 'r' }] })
    const extraAppId = await firstNonLeadAppId(host, extra.id)
    const add = await api(host, 'POST', `/api/teams/${office.officeId}/members`, { appId: extraAppId, memberName: 'Extra', role: 'analyst' })
    if (add.status !== 200 || add.json?.success !== true || !extraAppId) {
      reporter.partial('D2', `addMember responded status=${add.status} err=${add.json?.error}; member-add path may require local-app linkage`)
    } else {
      const conv = await pollUntil(async () => {
        const det = await detailOnAll([host, ...dParts], office.officeId)
        const r = assertConsistentRoster(det, { expectMembers: before + 1 })
        return r.ok && r.perNode.every(row => row.members.includes(extraAppId)) ? r : null
      }, { timeoutMs: 12_000 })
      reporter[conv ? 'pass' : 'fail']('D2', conv ? conv.evidence : `roster did not converge to ${before + 1} members`)
    }
  }

  if (want('D3')) {
    // Host removes the remote-owned member brought by joiner-A; all converge.
    const hostMs = await members(host, office.officeId)
    const remote = hostMs.find((m) => m.origin === 'remote')
    if (!remote) {
      reporter.fail('D3', 'the invited member is missing before removal')
    } else {
      const before = hostMs.length
      const del = await api(host, 'DELETE', `/api/teams/${office.officeId}/members/${remote.appId}`)
      const conv = await pollUntil(async () => {
        const det = await detailOnAll([host, ...dParts], office.officeId)
        const r = assertConsistentRoster(det, { expectMembers: before - 1 })
        const gone = det.every((d) => !(d.detail?.members ?? []).some((m) => m.appId === remote.appId))
        return del.status === 200 && del.json?.success === true && r.ok && gone ? r : null
      }, { timeoutMs: 12_000 })
      reporter[conv ? 'pass' : 'fail']('D3', conv ? `removed ${remote.appId}; ${conv.evidence}` : `removal of ${remote.appId} did not converge (del status=${del.status})`)
    }
  }

  if (want('D4')) {
    // Host changes edges; all nodes' edge sets agree.
    const hostMs = await members(host, office.officeId)
    if (hostMs.length < 2) {
      reporter.skip('D4', 'need >=2 members to set an edge')
    } else {
      const edge = { fromAppId: hostMs[0].appId, toAppId: hostMs[1].appId, sync: false }
      await apiOk(host, 'PUT', `/api/teams/${office.officeId}/edges`, { edges: [edge] })
      const conv = await pollUntil(async () => {
        const det = await detailOnAll([host, ...dParts], office.officeId)
        return det.every(({ detail }) => hasOnlyEdge(detail, edge))
      }, { timeoutMs: 12_000 })
      reporter[conv ? 'pass' : 'fail']('D4', conv ? 'the requested edge reached every node' : 'nodes did not converge on the requested edge')
    }
  }

  if (want('D5')) {
    // Concurrent writes: host changes lead while joiner-A changes... joiners
    // cannot mutate team meta (PATCH on a shadow office). We instead fire two
    // concurrent host-side mutations (lead + edges) and assert deterministic
    // convergence with neither silently dropped.
    const hostMs = await members(host, office.officeId)
    if (hostMs.length < 2) {
      reporter.skip('D5', 'need >=2 members')
    } else {
      const lead = hostMs.find(member => !member.isLead).appId
      const edge = { fromAppId: hostMs[1].appId, toAppId: hostMs[0].appId, sync: false }
      await Promise.all([
        apiOk(host, 'PATCH', `/api/teams/${office.officeId}`, { leadAppId: lead }),
        apiOk(host, 'PUT', `/api/teams/${office.officeId}/edges`, { edges: [edge] }),
      ])
      const conv = await pollUntil(async () => {
        const det = await detailOnAll([host, ...dParts], office.officeId)
        const leadOk = det.every((d) => d.detail?.team?.leadAppId === lead)
        const edgeOk = det.every(({ detail }) => hasOnlyEdge(detail, edge))
        const r = assertConsistentRoster(det)
        return leadOk && edgeOk && r.ok ? det : null
      }, { timeoutMs: 12_000 })
      reporter[conv ? 'pass' : 'partial']('D5', conv ? 'both concurrent writes applied and converged; no silent drop' : 'concurrent lead+edge writes did not both converge (edge push to joiners may be missing)')
    }
  }

  if (want('C1')) {
    // Kill joiner-A; host /detail marks that node/member offline within ~13-15s.
    const victim = dParts[0]
    if (!killNode(victim)) throw new Error('Could not stop the member owner')
    const offline = await pollUntil(async () => {
      const { json } = await api(host, 'GET', `/api/teams/${office.officeId}/federation/presence`)
      const node = (json?.data?.nodes ?? []).find((n) => n.identity === victim.identityId || n.nodeId === victim.identityId)
      return node?.status === 'offline' ? node : null
    }, { timeoutMs: 20_000, intervalMs: 1500 })
    reporter[offline ? 'pass' : 'fail']('C1', offline ? `victim node marked ${offline.status} in presence` : 'victim was not confirmed offline within 20s')
    // revive for downstream
    await reviveNode(victim, CLUSTER_DIR)
    await sleep(3000)
  }

  if (want('C2')) {
    reporter.skip('C2', 'WS-link jitter (dropLink/restoreLink) not faithfully reproducible over loopback; SCENARIOS §0.2 marks link-loss as non-faithful')
  }
  if (want('C3')) {
    reporter.skip('C3', 'heartbeat-stall-on-live-socket requires injecting a frozen renderer/heartbeat; not drivable at HTTP layer')
  }

  if (want('C4')) {
    // Kill + revive joiner; it should auto re-join (office-recovery) and roster
    // recovers. Uses a dedicated office to avoid interference.
    const off = await buildOffice(host, [joiner], 'C4')
    const before = (await members(host, off.officeId)).map(member => member.appId)
    if (!killNode(joiner)) throw new Error('Could not stop the rejoining member owner')
    const left = await pollUntil(async () => {
      const presence = await apiOk(host, 'GET', `/api/teams/${off.officeId}/federation/presence`)
      return presence.nodes.some(node => node.nodeId === joiner.identityId && node.status !== 'online')
    }, { timeoutMs: 20_000 })
    const revived = await reviveNode(joiner, CLUSTER_DIR)
    const recovered = left && revived && await pollUntil(async () => {
      const presence = await apiOk(host, 'GET', `/api/teams/${off.officeId}/federation/presence`)
      const online = presence.nodes.filter(node => node.status === 'online').length
      const roster = assertConsistentRoster(await detailOnAll([host, joiner], off.officeId), { expectMembers: before.length })
      return online >= 2 && roster.ok && before.every(id => roster.perNode[0].members.includes(id)) ? { online, cnt: before.length } : null
    }, { timeoutMs: 45_000, intervalMs: 2000 })
    reporter[recovered ? 'pass' : 'fail']('C4', recovered ? `joiner auto-rejoined: ${recovered.online} online, roster=${recovered.cnt}` : 'joiner did not auto-rejoin within 45s after revive')
  }

  if (want('C5')) {
    // Kill+revive host; host auto re-hosts, joiner reconnects.
    const off = await buildOffice(host, [joiner], 'C5')
    killNode(host)
    await sleep(3000)
    const pid = await reviveNode(host, CLUSTER_DIR)
    const recovered = pid
      ? await pollUntil(async () => {
          const { json } = await api(host, 'GET', `/api/teams/${off.officeId}/federation/presence`)
          const online = (json?.data?.nodes ?? []).filter((n) => n.status === 'online').length
          return json?.data?.role === 'host' && online >= 2 ? online : null
        }, { timeoutMs: 45_000, intervalMs: 2000 })
      : null
    reporter[recovered ? 'pass' : 'fail']('C5', recovered ? `host auto re-hosted, ${recovered} nodes online` : 'host did not re-host / joiner did not reconnect within 45s')
  }

  if (want('C6')) {
    // Kill host (no revive); joiner honestly pauses, no split-brain / self-promote.
    const off = await buildOffice(host, [joiner], 'C6')
    if (!killNode(host)) throw new Error('Could not stop the office authority')
    // The survivor must actually observe the outage; a missing response is not a vote.
    const pres = await pollUntil(async () => {
      const view = await apiOk(joiner, 'GET', `/api/teams/${off.officeId}/federation/presence`)
      const peer = view?.nodes.find(node => node.nodeId === host.identityId)
      return peer?.status === 'offline' || view?.authority?.isSelf === true ? view : null
    }, { timeoutMs: 25000, intervalMs: 1000 })
    const ok = pres?.role === 'joined' && pres.authority?.isSelf === false
    reporter[ok ? 'pass' : 'fail']('C6', `confirmed outage without self-promotion=${ok}; role=${pres?.role} selfAuthority=${pres?.authority?.isSelf}`)
    // revive host for downstream categories
    await reviveNode(host, CLUSTER_DIR)
    await sleep(4000)
  }

  if (want('C6b')) {
    if (joiners.length < 2) {
      reporter.skip('C6b', 'needs a host and two joiners')
    } else {
      await ownerTakesBack(host, joiners.slice(0, 2))
    }
  }

  if (want('C7')) {
    reporter.skip('C7', '>24h offline rejoin needs clock injection; shared wall clock on one machine (SCENARIOS §0.3)')
  }
}

/**
 * C6b, on the local network only: the creator goes away, the two survivors elect
 * one of themselves and keep working, the creator comes back. Nobody else is
 * restarted. The creator must hold the office again, both survivors must follow
 * it, and a conversation opened on either side while apart must reach every node.
 */
async function ownerTakesBack(host, survivors) {
  const off = await buildOffice(host, survivors, 'C6b')
  const presence = async (node) => (await api(node, 'GET', `/api/teams/${off.officeId}/federation/presence`)).json?.data
  const hasConversation = async (node, epochId) => {
    const r = await api(node, 'GET', `/api/teams/${off.officeId}/conversations`)
    return r.status === 200 && r.json?.success && (r.json.data ?? []).some((c) => c.epochId === epochId)
  }
  const everyNodeHas = async (epochId) => (await Promise.all([host, ...survivors].map((n) => hasConversation(n, epochId)))).every(Boolean)

  killNode(host)
  const awayAt = Date.now()
  const elected = await pollUntil(async () => {
    for (const s of survivors) if ((await presence(s))?.authority?.isSelf) return s
    return null
  }, { timeoutMs: 90_000, intervalMs: 2000 })
  if (!elected) {
    reporter.fail('C6b', 'no survivor was elected within 90s of the host going away')
    await reviveNode(host, CLUSTER_DIR)
    await sleep(4000)
    return
  }
  const electedAfter = Date.now() - awayAt
  const awayOpen = await api(elected, 'POST', `/api/teams/${off.officeId}/conversations`, { title: 'Opened while the host was away' })
  const awayEpoch = awayOpen.json?.data?.epochId
  const awayReplicated = awayEpoch
    ? await pollUntil(async () => ((await Promise.all(survivors.map((s) => hasConversation(s, awayEpoch)))).every(Boolean) ? true : null), { timeoutMs: 20_000, intervalMs: 1500 })
    : null

  const backAt = Date.now()
  await reviveNode(host, CLUSTER_DIR)
  const followed = await pollUntil(async () => {
    const own = await presence(host)
    if (own?.role !== 'host' || !own.authority?.isSelf) return null
    const views = await Promise.all(survivors.map(presence))
    return views.every((v) => v?.authority?.authorityNodeId === host.identityId && !v.authority.isSelf) ? own : null
  }, { timeoutMs: 120_000, intervalMs: 2000 })
  const followedAfter = Date.now() - backAt
  const hostHasAway = awayEpoch ? await pollUntil(async () => ((await hasConversation(host, awayEpoch)) ? true : null), { timeoutMs: 20_000, intervalMs: 1500 }) : null
  const backOpen = followed ? await api(host, 'POST', `/api/teams/${off.officeId}/conversations`, { title: 'Opened after the host came back' }) : null
  const backEpoch = backOpen?.json?.data?.epochId
  const backEverywhere = backEpoch ? await pollUntil(async () => ((await everyNodeHas(backEpoch)) ? true : null), { timeoutMs: 30_000, intervalMs: 1500 }) : null

  const ok = Boolean(followed && awayReplicated && hostHasAway && backEverywhere)
  reporter[ok ? 'pass' : 'fail'](
    'C6b',
    `elected=node-${elected.index} after ${electedAfter}ms; host back and followed=${Boolean(followed)} after ${followedAfter}ms ` +
      `term=${followed?.authority?.term ?? '?'}; away record on survivors=${Boolean(awayReplicated)} on host=${Boolean(hostHasAway)}; ` +
      `record after return on every node=${Boolean(backEverywhere)}`
  )
}

// ── E. Run + run-state, F. Blackboard replication ────────────────────────────
async function categoryEF(host, joiners, hasModel) {
  const ids = ['E1', 'E2', 'E3', 'E4', 'E5', 'F1', 'F2', 'F3']
  if (!ids.some(want)) return
  if (!hasModel) {
    for (const id of ids) if (want(id)) reporter.skip(id, '[no-model-ok skipped: no key] run requires a live model')
    return
  }
  const parts = joiners.slice(0, Math.min(2, joiners.length))
  const office = await buildOffice(host, parts, 'EF')
  const marker = `record-${randomUUID()}`
  const instructions = []
  if (want('E3') || want('F1')) instructions.push(`Create a task using team_post_task with title "${marker}" assigned to Analyst.`)
  if (want('F1')) instructions.push(`Use team_post_finding to publish this routing fact: "Analyst owns ${marker}."`)
  if (want('E3')) instructions.push(`Use team_send to ask Analyst to confirm ownership of ${marker}, including the identifier in the message.`)
  const request = instructions.length ? { instruction: instructions.join(' ') } : undefined
  let run
  if (['E1', 'E2', 'E3', 'E4', 'F1'].some(want)) {
    run = await apiOk(host, 'POST', `/api/teams/${office.officeId}/run`, request)
    if (!run?.epochId) throw new Error('The office did not start a run')
  }
  const hasTask = detail => detail?.boardEpochId === run.epochId && detail.tasks?.some(task =>
    task.epochId === run.epochId && task.title === marker && detail.members.some(member => member.appId === task.assigneeAppId && member.memberName === 'Analyst'))

  if (want('E1')) {
    const conv = await pollUntil(async () => {
      const det = await detailOnAll([host, ...parts], office.officeId)
      const running = det.every(({ detail }) => detail?.team?.status === 'running' && detail.team.currentEpochId === run.epochId)
      const epochs = await Promise.all([host, ...parts].map(node => apiOk(node, 'GET', `/api/teams/${office.officeId}/epochs`)))
      const epochSame = run.epochId && epochs.every(list => list[0]?.id === run.epochId && list[0].lifecycle === 'run')
      return running && epochSame ? { epoch: run.epochId } : null
    }, { timeoutMs: 25_000, intervalMs: 1500 })
    reporter[conv ? 'pass' : 'fail']('E1', conv ? `all nodes status=running, epoch=${conv.epoch} byte-identical` : 'run-state/epoch did not agree across nodes')
  }

  if (want('E2') || want('E3')) {
    let working = false
    let sourceActivity = false
    let activity = false
    await pollUntil(async () => {
      const det = await detailOnAll([host, ...parts], office.officeId)
      working ||= det.every(({ detail }) => detail?.roster?.some(member => member.status === 'working'))
      if (want('E3')) {
        const signatures = det.map(({ detail }) => {
          if (!hasTask(detail) || !detail.activities?.some(entry => entry.epochId === run.epochId && entry.kind === 'message' &&
            entry.status === 'sent' && entry.body?.includes(marker) && detail.members.some(member => member.appId === entry.targetAppId && member.memberName === 'Analyst'))) return null
          const ids = detail.activities.map(entry => entry.id).sort()
          const tasks = detail.tasks.map(task => task.id).sort()
          return [...ids, ...tasks].every(Boolean) ? JSON.stringify([ids, tasks]) : null
        })
        sourceActivity ||= !!signatures[0]
        activity ||= !!signatures[0] && signatures.every(signature => signature === signatures[0])
      }
      return (!want('E2') || working) && (!want('E3') || activity)
    }, { timeoutMs: 40_000, intervalMs: 2000 })
    if (want('E2')) reporter[working ? 'pass' : 'partial']('E2', `working member visible on every node=${working}`)
    if (want('E3')) reporter[activity ? 'pass' : sourceActivity ? 'fail' : 'partial']('E3',
      sourceActivity ? `current task and directed activity agree across nodes=${activity}` : 'no marked task and directed message on the host')
  }

  if (want('F1')) {
    const populated = detail => hasTask(detail) && detail.findings?.some(row => row.epochId === run.epochId && row.body?.includes(marker))
    let sourceBoard = false
    let last
    const ready = await pollUntil(async () => {
      const det = await detailOnAll([host, ...parts], office.officeId)
      sourceBoard ||= !!populated(det[0]?.detail)
      if (!sourceBoard || !det.every(({ detail }) => populated(detail))) return false
      const pres = await presenceOnAll([host, ...parts], office.officeId)
      last = assertConsistentBoard(det, pres)
      return last.ok
    }, { timeoutMs: 40_000, intervalMs: 2000 })
    reporter[ready ? 'pass' : sourceBoard ? 'fail' : 'partial']('F1', last?.evidence ??
      (sourceBoard ? 'not every node received the marked task and finding' : 'no marked task and finding on the host'))
  }

  if (want('E4')) {
    // Wait for quiescence auto-seal: team.status → idle on all nodes.
    const idle = await pollUntil(async () => {
      const det = await detailOnAll([host, ...parts], office.officeId)
      return det.every(({ detail }) => detail?.team?.status === 'idle' && detail.roster?.length > 0 &&
        detail.roster.every(member => member.status && member.status !== 'working'))
    }, { timeoutMs: 180_000, intervalMs: 5000 })
    reporter[idle ? 'pass' : 'fail']('E4', idle ? 'all teams are idle without working members' : 'not all teams and members rested within 180s')
  }

  if (want('E5')) {
    reporter.skip('E5', 'requires a running task owned by a killed joiner mid-run; timing-fragile under shared-CPU model contention, not deterministic at HTTP layer')
  }
  if (want('F2')) {
    reporter.skip('F2', 'hot-standby inheritance (M2 replication) needs >=2 standbys + authority handover, not faithfully reproducible on loopback (SCENARIOS §0.2)')
  }
  if (want('F3')) {
    reporter.skip('F3', 'replication_log fid idempotency on replay is internal DB state not exposed over HTTP')
  }
}

// ── G. Owner-served history / persistence ────────────────────────────────────
async function categoryG(host, joiner, hasModel) {
  if (!['G1', 'G2', 'G3', 'G4'].some(want)) return
  const office = await buildOffice(host, [joiner], 'G')
  const hostMs = await members(host, office.officeId)
  const remote = hostMs.find((m) => m.origin === 'remote')
  let historyEpochId = null

  if (want('G1')) {
    if (!hasModel) {
      reporter.skip('G1', 'needs a live model to start a run')
    } else if (!remote) {
      reporter.fail('G1', 'no remote-owned member present')
    } else {
      const readers = [host, joiner]
      const empty = await apiOk(host, 'POST', `/api/teams/${office.officeId}/conversations`, { title: 'Empty member history' })
      const readable = await pollUntil(async () => {
        const chats = await chatOnAll(readers, office.officeId, remote.appId, empty.epochId)
        return chats.length === readers.length && chats.every(chat => chat.status === 200 && !chat.error && Array.isArray(chat.messages) && !chat.messages.length)
      })
      historyEpochId = (await apiOk(host, 'POST', `/api/teams/${office.officeId}/run`)).epochId
      const result = await dispatchAndRead(host, readers, office.officeId, remote.appId, historyEpochId, 'Owner history')
      await apiOk(host, 'POST', `/api/teams/${office.officeId}/pause`)
      reporter[readable && result.ok ? 'pass' : 'fail']('G1', `empty history readable=${!!readable}; ${result.why}`)
    }
  }

  if (want('G2')) {
    if (!hasModel) {
      reporter.skip('G2', '[no-model-ok skipped: no key] needs a real reply to persist')
    } else if (!remote) {
      reporter.fail('G2', 'no remote member')
    } else {
      historyEpochId = (await apiOk(host, 'POST', `/api/teams/${office.officeId}/run`)).epochId
      const result = await dispatchAndRead(host, [host, joiner], office.officeId, remote.appId, historyEpochId, 'Persistent reply')
      reporter[result.ok ? 'pass' : 'fail']('G2', result.why)
    }
  }

  if ((want('G3') || want('G4')) && !historyEpochId) {
    const conversation = await apiOk(host, 'POST', `/api/teams/${office.officeId}/conversations`, { title: 'History access check' })
    historyEpochId = conversation.epochId
    if (!historyEpochId) throw new Error('A real conversation is required to test office history access')
  }

  if (want('G3')) {
    if (!remote) {
      reporter.fail('G3', 'no remote member')
    } else {
      // Kill the OWNER (joiner) then GET its history from host. With the owner
      // gone the host must NOT hang: the multi-replica read path serves the
      // local copy instantly (stale-flagged once presence confirms the owner
      // offline; fresh-flagged in the pre-confirm window — either way the
      // transcript is served), or, with no replica at all, returns a neutral
      // error. A ~15s hang is the only real failure here.
      const route = `/api/teams/${office.officeId}/chat-messages?appId=${remote.appId}&epochId=${historyEpochId}`
      const online = await pollUntil(async () => Array.isArray(await apiOk(host, 'GET', route)))
      if (!online || !killNode(joiner)) throw new Error('Could not establish the transition from readable history to an offline owner')
      await sleep(2000)
      const t0 = Date.now()
      const r = await api(host, 'GET', route)
      const dt = Date.now() - t0
      const quick = dt < 12_000
      const replicaServed = r.status === 200 && r.json?.success === true && Array.isArray(r.json.data) && r.json.data.length > 0
      const neutral = r.status === 502 && r.json?.success === false && /history is temporarily unavailable/i.test(r.json.error)
      reporter[quick && (replicaServed || neutral) ? 'pass' : 'fail'](
        'G3',
        `owner-down history fetch took ${dt}ms status=${r.status} rows=${r.json?.data?.length} stale=${r.json && r.json.stale} (expect <12s + local replica or neutral)`
      )
      await reviveNode(joiner, CLUSTER_DIR)
      await sleep(3000)
    }
  }

  if (want('G4')) {
    // Cross-office isolation: request a member of THIS office but using another
    // office's id, or a non-member appId → reject (no transcript leak).
    const own = hostMs.find(member => member.origin !== 'remote')
    const history = await apiOk(host, 'GET', `/api/teams/${office.officeId}/chat-messages?appId=${own.appId}&epochId=${historyEpochId}`)
    const r = await api(host, 'GET', `/api/teams/${office.officeId}/chat-messages?appId=not-a-real-app-id&epochId=${historyEpochId}`)
    const rejected = Array.isArray(history) && r.status === 404 && r.json?.success === false && /not a member/i.test(r.json.error) && r.json.data === undefined
    reporter[rejected ? 'pass' : 'fail']('G4', `non-member appId history request status=${r.status} rejected=${rejected}`)
  }
}

// ── H. Cross-member dispatch / chat (four directions) ────────────────────────
async function categoryH(host, joiners, hasModel) {
  const ids = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7']
  if (!ids.some(want)) return
  if (!hasModel) {
    for (const id of ids) if (want(id)) reporter.skip(id, '[no-model-ok skipped: no key] dispatch needs a live model to produce a reply')
    return
  }
  const parts = joiners.slice(0, Math.min(2, joiners.length))
  const office = await buildOffice(host, parts, 'H')
  const { epochId: runEpochId } = await apiOk(host, 'POST', `/api/teams/${office.officeId}/run`)
  const synchronized = await pollUntil(async () => {
    const epochs = await Promise.all(parts.map(node => apiOk(node, 'GET', `/api/teams/${office.officeId}/epochs`)))
    return epochs.every(list => list.some(epoch => epoch.id === runEpochId))
  })
  if (!synchronized) throw new Error('The dispatch run did not reach every participating node')
  const hostMs = await members(host, office.officeId)
  const remoteA = hostMs.find(m => m.origin === 'remote' && m.appId === office.broughtAppIds[0])
  const localHost = hostMs.find(m => m.origin !== 'remote' && !m.isLead)

  function dispatchAndCheck(senderNode, targetAppId, label) {
    return dispatchAndRead(senderNode, [host, ...parts], office.officeId, targetAppId, runEpochId, label)
  }

  if (want('H1')) {
    if (!remoteA) reporter.fail('H1', 'no joiner-owned member')
    else { const r = await dispatchAndCheck(host, remoteA.appId, 'H1 host→joiner'); reporter[r.ok ? 'pass' : 'fail']('H1', r.why) }
  }
  if (want('H2')) {
    // joiner → host-owned member. Sender = joiner A node.
    if (!localHost) reporter.fail('H2', 'no host-owned non-lead member')
    else { const r = await dispatchAndCheck(parts[0], localHost.appId, 'H2 joiner→host'); reporter[r.ok ? 'pass' : 'fail']('H2', r.why) }
  }
  if (want('H3')) {
    if (parts.length < 2) reporter.skip('H3', 'need 2 joiners for joiner-A → joiner-B dispatch')
    else {
      const targetB = hostMs.find(m => m.origin === 'remote' && m.appId === office.broughtAppIds[1])
      if (!targetB) reporter.fail('H3', 'second joiner member not found')
      else { const r = await dispatchAndCheck(parts[0], targetB.appId, 'H3 jA→jB'); reporter[r.ok ? 'pass' : 'fail']('H3', r.why) }
    }
  }
  if (want('H7')) {
    if (!remoteA) reporter.fail('H7', 'the invited member is absent')
    else {
      // The send response can wait for the model. Time receipt on the receiving node instead.
      const message = `Receipt probe ${randomUUID()}`
      const t0 = Date.now()
      const pending = api(host, 'POST', `/api/teams/${office.officeId}/members/${remoteA.appId}/send`, { message, epochId: runEpochId })
      const received = await pollUntil(async () => {
        const [owner] = await chatOnAll([parts[0]], office.officeId, remoteA.appId, runEpochId)
        return owner.status === 200 && !owner.error && Array.isArray(owner.messages) &&
          owner.messages.some(row => row.role === 'user' && row.content === message)
      }, { timeoutMs: 20_000, intervalMs: 250 })
      const elapsed = Date.now() - t0
      const send = await pending
      const accepted = send.status === 200 && send.json?.success === true && send.json.data?.ok === true
      reporter[accepted && received && elapsed < 20_000 ? 'pass' : 'fail']('H7',
        `owner receipt observed=${!!received} elapsed=${elapsed}ms send accepted=${accepted} status=${send.status}`)
    }
  }
  if (want('H4')) {
    // After epoch seal, a send naming that run must still get a reply (not dropped as epoch-sealed).
    if (!remoteA) reporter.fail('H4', 'the invited member is absent')
    else {
      await apiOk(host, 'POST', `/api/teams/${office.officeId}/pause`)
      const paused = await apiOk(host, 'GET', `/api/teams/${office.officeId}/epochs/${runEpochId}/board`)
      if (paused?.epoch?.id !== runEpochId || !paused.epoch.endedAt) throw new Error('The run was not sealed before contact')
      const r = await dispatchAndCheck(host, remoteA.appId, 'H4 post-seal')
      reporter[r.ok ? 'pass' : 'fail']('H4', `post-seal dispatch: ${r.why}`)
    }
  }
  if (want('H5')) {
    reporter.skip('H5', 'in-agent team_send tool dispatch is driven by the model from inside a run, not directly invokable over the HTTP control plane')
  }
  if (want('H6')) {
    // Joiner sees its OWN member's execution + retained transcript after run.
    if (!remoteA || parts.length < 1) reporter.fail('H6', 'the invited member is absent')
    else {
      const result = await dispatchAndRead(host, [parts[0]], office.officeId, remoteA.appId, runEpochId, 'Owned transcript')
      reporter[result.ok ? 'pass' : 'fail']('H6', result.why)
    }
  }
}

// ── I. Governance: kick / leave / dissolve ───────────────────────────────────
async function categoryI(host, joiner) {
  if (!['I1', 'I2', 'I3', 'I4', 'I5'].some(want)) return

  if (want('I1') || want('I4')) {
    const off = await buildOffice(host, [joiner], 'I1')
    const remote = (await members(host, off.officeId)).find((m) => m.origin === 'remote')
    await apiOk(host, 'DELETE', `/api/teams/${off.officeId}/members/${remote.appId}`)
    const conv = await pollUntil(async () => {
      const det = await detailOnAll([host], off.officeId)
      const roster = assertConsistentRoster(det)
      return roster.ok && !roster.perNode[0].members.includes(remote.appId)
    }, { timeoutMs: 12_000 })
    if (want('I1')) reporter[conv ? 'pass' : 'fail']('I1', conv ? 'kicked member removed from host roster' : 'no confirmed removal from host roster')
    if (want('I4')) {
      // Joiner now has no member in this office → the PERSISTED join-conn must
      // be cleared so the next start does not auto-rejoin an office that kicked
      // it (case ③ kicked-empty). The live presence/socket may legitimately
      // linger for the session — the guard is the persisted record, so read the
      // joiner's joined_office_connections row directly (same machine).
      await sleep(3000)
      const { execFileSync } = await import('child_process')
      let persisted = 'query-failed'
      try {
        persisted = execFileSync('/usr/bin/sqlite3', [
          `${joiner.dataDir}/halo.db`,
          `SELECT COUNT(*) FROM joined_office_connections WHERE office_id = '${off.officeId}';`,
        ], { encoding: 'utf-8' }).trim()
      } catch (err) {
        persisted = `query-failed: ${err.message}`
      }
      const { json } = await api(joiner, 'GET', `/api/teams/${off.officeId}/federation/presence`)
      reporter[persisted === '0' ? 'pass' : 'fail']('I4',
        `post-kick persisted join-conn rows=${persisted} (expect 0 → no auto-rejoin on next start); live presence=${json?.data ? json.data.role : 'null'}`)
    }
  }

  if (want('I2')) {
    const off = await buildOffice(host, [joiner], 'I2')
    await apiOk(joiner, 'POST', `/api/teams/${off.officeId}/leave`)
    const conv = await pollUntil(async () => {
      const det = await detailOnAll([host], off.officeId)
      const noRemote = assertConsistentRoster(det).ok && det[0].detail.members.every(m => m.origin !== 'remote' && m.appId !== off.broughtAppIds[0])
      const presence = await apiOk(joiner, 'GET', `/api/teams/${off.officeId}/federation/presence`)
      const team = await apiOk(joiner, 'GET', `/api/teams/${off.officeId}`)
      return noRemote && presence === null && team === null
    }, { timeoutMs: 15_000 })
    reporter[conv ? 'pass' : 'fail']('I2', conv ? 'joiner left; both views consistent' : 'leave did not converge on both sides')
  }

  if (want('I3') || want('I5')) {
    const off = await buildOffice(host, [joiner], 'I3')
    const teamPath = `/api/teams/${off.officeId}`
    const joined = await pollUntil(async () => (await apiOk(joiner, 'GET', teamPath))?.id === off.officeId)
    if (!joined) throw new Error('No joined replica was observed before dissolution')
    await apiOk(host, 'DELETE', teamPath)
    const removed = await pollUntil(async () => {
      const copies = await Promise.all([apiOk(host, 'GET', teamPath), apiOk(joiner, 'GET', teamPath), apiOk(joiner, 'GET', `${teamPath}/federation/presence`)])
      return copies.every(copy => copy === null)
    }, { timeoutMs: 15000 })
    if (want('I3')) reporter[removed ? 'pass' : 'fail']('I3', `dissolution confirmed on both nodes=${!!removed}`)
    if (want('I5')) {
      const localTeams = await apiOk(joiner, 'GET', '/api/teams')
      const stillHasLocal = localTeams.some(team => team.id === off.localTeamIds[0] && team.localMembers.some(member => member.appId === off.broughtAppIds[0]))
      reporter[stillHasLocal && removed ? 'pass' : 'fail']('I5', `original local team and member intact=${stillHasLocal}, office removed=${!!removed}`)
    }
  }
}

// ── J. Security / scope ──────────────────────────────────────────────────────
async function categoryJ(host, joiner) {
  if (want('J1')) {
    reporter.skip('J1', 'fromNode spoof rejection is a WS-frame-level check; requires a raw WS client forging frames, not reachable via HTTP control plane')
  }
  if (want('J2')) {
    reporter.skip('J2', "empty-identity ('') sentinel join-admission is internal to the WS join handshake; not observable/injectable via HTTP")
  }
  if (want('J3')) {
    // Narrow scope on invite should currently be rejected (OFFICE_SCOPE_NOT_SUPPORTED).
    const { team } = await createOffice(host, { spaceName: 'J3', teamName: 'J3', goal: 'g', proposal: [{ memberName: 'A', role: 'analyst', responsibility: 'r' }] })
    const inv = await mintInvite(host, team.id, { scope: { visibility: 'assigned', discoverable: false, canContact: 'lead-only' } })
    const rejected = inv?.success === false && /SCOPE|SUPPORT/i.test(String(inv?.error ?? ''))
    if (inv?.success === false) reporter[rejected ? 'pass' : 'partial']('J3', `narrow scope rejected: ${inv.error}`)
    else reporter.partial('J3', `narrow-scope invite was ACCEPTED (success=${inv?.success}); expected OFFICE_SCOPE_NOT_SUPPORTED gate`)
  }
  if (want('J4')) {
    reporter.skip('J4', 'narrow-scope end-to-end enforcement gated on device-key (D10 deferred) per SCENARIOS J4')
  }
}

// ── K. Concurrency / stress ──────────────────────────────────────────────────
async function categoryK(host, joiners, hasModel) {
  if (want('K1')) {
    if (!hasModel) reporter.skip('K1', '[no-model-ok skipped: no key] concurrent dispatch needs a live model')
    else {
      const off = await buildOffice(host, [joiners[0]], 'K1')
      const { epochId: runEpochId } = await apiOk(host, 'POST', `/api/teams/${off.officeId}/run`)
      const remote = (await members(host, off.officeId)).find(m => m.origin === 'remote' && m.appId === off.broughtAppIds[0])
      if (!remote || !runEpochId) throw new Error('Concurrent dispatch requires a joined member and a run')
      const tags = Array.from({ length: 50 }, (_, i) => `[${i}-${randomUUID().slice(0, 6)}]`)
      const inputs = tags.map(tag => `Acknowledge ${tag} in your reply. If several requests arrived, include each tag.`)
      const t0 = Date.now()
      const sends = await Promise.all(inputs.map(message =>
        api(host, 'POST', `/api/teams/${off.officeId}/members/${remote.appId}/send`, { message, epochId: runEpochId })))
      const elapsedMs = Date.now() - t0
      const receipts = sends.map(send => send.status === 200 && send.json?.success === true ? send.json.data : null)
      const accepted = receipts.filter(receipt => receipt?.ok === true).length
      const alive = Array.isArray(await apiOk(host, 'GET', '/api/teams'))
      // The owner may display an in-flight reply before its replicas do.
      const IDLE_WAIT_MS = 300_000
      const idle = accepted === inputs.length && await pollUntil(async () => {
        const det = await detailOnAll([host, joiners[0]], off.officeId)
        return det.every(d => d.detail?.roster?.some(m => m.appId === remote.appId && m.status === 'idle'))
          ? true : null
      }, { timeoutMs: IDLE_WAIT_MS, intervalMs: 5000 })
      let last
      const settled = idle && await pollUntil(async () => {
        const chats = await chatOnAll([host, joiners[0]], off.officeId, remote.appId, runEpochId)
        if (chats.length !== 2 || chats.some(chat => chat.status !== 200 || chat.error || !Array.isArray(chat.messages))) return null
        const sigs = chats.map(chat => JSON.stringify(chat.messages.map(message => [message.role, message.content])))
        const consistent = sigs[0] === sigs[1] && chats.every(chat => hasDispatchReplies(chat.messages, inputs, receipts, tags))
        const stable = consistent && sigs[0] === last
        last = consistent ? sigs[0] : undefined
        return stable
      }, { timeoutMs: 120_000, intervalMs: 5000 })
      const joined = receipts.filter(receipt => receipt?.delivery === 'mid_turn' || receipt?.delivery === 'queued').length
      reporter[alive && settled ? 'pass' : 'fail']('K1',
        `accepted=${accepted}/${inputs.length} queuedOrMidTurn=${joined} idle=${!!idle} ` +
        `allInputsAndRepliesConsistent=${!!settled} elapsed=${elapsedMs}ms alive=${alive}`)
    }
  }
  if (want('K2')) {
    reporter.skip('K2', 'super-long transcript GET needs a long real run to build volume; covered functionally by G1/G2, perf/OOM not asserted at HTTP layer')
  }
  if (want('K3')) {
    if (joiners.length < 4) reporter.skip('K3', 'need host+4 (5 nodes)')
    else {
      const off = await buildOffice(host, joiners.slice(0, 4), 'K3')
      const det = await detailOnAll([host, ...joiners.slice(0, 4)], off.officeId)
      const r = assertConsistentRoster(det, { expectMembers: 6 })
      const joined = r.ok && off.broughtAppIds.every(id => r.perNode[0].members.includes(id))
      reporter[joined ? 'pass' : 'fail']('K3', `5-node office roster: ${r.evidence}; all invited members=${joined}`)
    }
  }
  if (want('K4')) {
    // Rapid join/leave churn; roster must end consistent with no zombies.
    const off = await buildOffice(host, [], 'K4')
    const j = joiners[0]
    let lastErr = null
    for (let i = 0; i < 8; i++) {
      try {
        const inv = await mintInvite(host, off.officeId)
        await joinOffice(j, host, off.officeId, inv.data.token, `K4-${i}`)
        await sleep(800)
        await apiOk(j, 'POST', `/api/teams/${off.officeId}/leave`)
        await sleep(800)
      } catch (err) {
        lastErr = err.message
      }
    }
    await sleep(3000)
    const det = await detailOnAll([host], off.officeId)
    const r = assertConsistentRoster(det)
    const remoteCount = (det[0].detail?.members ?? []).filter((m) => m.origin === 'remote').length
    reporter[r.ok && !lastErr && remoteCount === 0 ? 'pass' : 'fail']('K4', `after 8 join/leave cycles: ${r.evidence}; lingering remote members=${remoteCount} (expect 0)${lastErr ? `; lastErr=${lastErr}` : ''}`)
  }
  if (want('K5')) {
    reporter.skip('K5', 'host+9 (10 nodes) exceeds this run’s cluster size; would need --nodes 10 and heavy CPU; not run by default')
  }
  if (want('K6')) {
    reporter.skip('K6', 'run-time repeated kill/revive of a member-owner is timing-fragile under shared-CPU model contention (same class as E5)')
  }
  if (want('K7')) {
    // Multi-office isolation on one host instance: two offices don't cross-pollute.
    const offA = await buildOffice(host, [joiners[0]], 'K7A')
    const offB = await buildOffice(host, joiners[1] ? [joiners[1]] : [], 'K7B')
    const detA = await detailOnAll([host, joiners[0]], offA.officeId)
    const detB = await detailOnAll(joiners[1] ? [host, joiners[1]] : [host], offB.officeId)
    const aMembers = new Set((detA[0].detail?.members ?? []).map((m) => m.appId))
    const bMembers = new Set((detB[0].detail?.members ?? []).map((m) => m.appId))
    const overlap = [...aMembers].filter((id) => bMembers.has(id))
    const intact = assertConsistentRoster(detA).ok && assertConsistentRoster(detB).ok &&
      offA.broughtAppIds.every(id => aMembers.has(id)) && offB.broughtAppIds.every(id => bMembers.has(id))
    reporter[intact && overlap.length === 0 ? 'pass' : 'fail']('K7', `two offices intact=${intact}: A=${aMembers.size} B=${bMembers.size} members, overlap=${overlap.length}`)
  }
}

// ── L. Multi-team / multi-role ───────────────────────────────────────────────
async function categoryL(host, joiners) {
  if (want('L1')) {
    if (joiners.length < 2) reporter.skip('L1', 'need 2 joiners')
    else {
      const offA = await buildOffice(host, [joiners[0]], 'L1A')
      const offB = await buildOffice(host, [joiners[1]], 'L1B')
      const detA = await detailOnAll([host, joiners[0]], offA.officeId)
      const detB = await detailOnAll([host, joiners[1]], offB.officeId)
      const rA = assertConsistentRoster(detA)
      const rB = assertConsistentRoster(detB)
      const aIds = new Set((detA[0].detail?.members ?? []).map((m) => m.appId))
      const bIds = new Set((detB[0].detail?.members ?? []).map((m) => m.appId))
      const noCross = [...aIds].every((id) => !bIds.has(id))
      reporter[rA.ok && rB.ok && noCross ? 'pass' : 'fail']('L1', `two offices each consistent (A:${rA.ok} B:${rB.ok}), no cross-pollution=${noCross}`)
    }
  }
  if (want('L2')) {
    // Lead is a remote (joiner) member: set leadAppId to the brought member.
    const off = await buildOffice(host, [joiners[0]], 'L2')
    const remote = (await members(host, off.officeId)).find((m) => m.origin === 'remote')
    if (!remote) reporter.fail('L2', 'the invited member is missing before lead promotion')
    else {
      const patch = await api(host, 'PATCH', `/api/teams/${off.officeId}`, { leadAppId: remote.appId })
      const conv = await pollUntil(async () => {
        const det = await detailOnAll([host, joiners[0]], off.officeId)
        return patch.status === 200 && patch.json?.success === true && assertConsistentRoster(det).ok &&
          det.every(d => d.detail.team.leadAppId === remote.appId && d.detail.members.some(member => member.appId === remote.appId && member.isLead))
      }, { timeoutMs: 12_000 })
      reporter[conv ? 'pass' : 'fail']('L2', conv ? `remote member promoted to lead, converged on both nodes` : `remote-lead did not converge (patch status=${patch.status})`)
    }
  }
  if (want('L3')) {
    reporter.skip('L3', 'same digital human as lead in A + member in B requires sharing one appId across two offices; harness provisions distinct members per office, cannot reuse identity this way over HTTP')
  }
  if (want('L4')) {
    reporter.skip('L4', 'chained re-invite (B invites C) requires a joiner to mint an invite for an office it joined; invite minting is host/authority-only on this surface')
  }
}

// ── M. Office-shared conversations (会话联邦化 · AC-S1) ───────────────────────
// A conversation created on ANY node must appear — same epoch, same label — in
// every node's session list, WITHOUT a run first (the P-1 fix). Backend-only:
// the conversation epoch replicates over the existing authority single-writer +
// replication plane, so no model reply is required.
async function categoryM(host, joiners) {
  if (want('M3')) {
    const [starter, peer] = joiners
    if (!peer) return reporter.fail('M3', 'need two joined nodes')
    const { officeId } = await buildOffice(host, [starter, peer], 'End')
    const path = `/api/teams/${officeId}/conversations`
    const nodes = [host, starter, peer]
    const actors = [starter, peer, host]
    const ids = []
    for (let i = 0; i <= actors.length; i++) {
      const open = await api(starter, 'POST', path, { title: `Shared draft ${i}` })
      const id = open.json?.data?.epochId
      if (!id || ids.includes(id)) return reporter.fail('M3', 'could not create distinct tasks')
      ids.push(id)
    }
    const ends = []
    const converged = count => pollUntil(async () => {
      const lists = await Promise.all(nodes.map(async node => (await api(node, 'GET', path)).json?.data))
      return ids.every((id, i) => {
        const rows = lists.map(list => list?.find(item => item.epochId === id))
        if (i >= count) return rows.every(row => row && !row.completed && !row.finishedAt)
        const at = ends[i] ?? rows[0]?.finishedAt
        if (!at || !rows.every((row, j) => row?.endedManually && row.completed && row.finishedAt === at && !!row.endedByMe === (nodes[j] === actors[i]))) return false
        ends[i] = at
        return true
      })
    }, { timeoutMs: 15000 })
    if (!await converged(0)) return reporter.fail('M3', 'joined tasks did not replicate')
    for (const [i, actor] of actors.entries()) {
      const result = await api(actor, 'DELETE', `${path}/${ids[i]}`)
      if (!result.json?.success || !await converged(i + 1)) return reporter.fail('M3', `archive ${i} did not converge: ${result.json?.error ?? result.status}`)
    }
    reporter.pass('M3', 'three actors credited across three nodes; unrelated task stayed open')
  }
  if (!['M1', 'M2'].some(want)) return
  if (joiners.length < 1) { reporter.skip('M1', 'need >=1 joiner'); return }
  const joiner = joiners[0]
  const office = await buildOffice(host, [joiner], 'M')
  const nodes = [host, joiner]

  const listConversations = async (node) => {
    const r = await api(node, 'GET', `/api/teams/${office.officeId}/conversations`)
    return r.status === 200 && r.json?.success ? (r.json.data ?? []) : null
  }

  let epochId
  if (want('M1') || want('M2')) {
    // Open a native session ON THE JOINER (a non-authority node), before any run.
    const open = await api(joiner, 'POST', `/api/teams/${office.officeId}/conversations`, { title: 'Cross-node topic' })
    if (open.status === 200 && open.json?.success === true) epochId = open.json.data?.epochId
    if (!epochId) {
      reporter.fail('M1', `open-conversation on joiner failed status=${open.status} err=${open.json?.error}`)
    } else {
      // Every node's session list must converge on the SAME conversation.
      const converged = await pollUntil(async () => {
        const lists = await Promise.all(nodes.map(listConversations))
        if (lists.some((l) => l == null)) return null
        const present = lists.every(list => list.some(item => item.epochId === epochId && item.label === 'Cross-node topic'))
        return present ? lists : null
      }, { timeoutMs: 20_000, intervalMs: 1500 })
      reporter[converged ? 'pass' : 'fail'](
        'M1',
        converged
          ? `conversation created on joiner (pre-run) is office-wide consistent (${nodes.length} nodes)`
          : `conversation did not replicate to all nodes epoch=${epochId}`
      )
    }
  }

  if (want('M2')) {
    // Rename on the HOST → the new label must converge on the joiner too.
    if (!epochId) {
      reporter.fail('M2', 'no conversation to rename (M1 prerequisite)')
    } else {
      await apiOk(host, 'PATCH', `/api/teams/${office.officeId}/conversations/${epochId}`, { title: 'Renamed on host' })
      const converged = await pollUntil(async () => {
        const lists = await Promise.all(nodes.map(listConversations))
        return lists.every(list => list?.some(item => item.epochId === epochId && item.label === 'Renamed on host'))
      }, { timeoutMs: 15_000, intervalMs: 1500 })
      reporter[converged ? 'pass' : 'fail']('M2', converged ? 'rename on host converged on the joiner' : 'rename did not converge')
    }
  }
}

// ── Results output ────────────────────────────────────────────────────────────
function writeResults(manifest, hasModel) {
  const t = reporter.tally()
  const missing = ARGS.only?.filter(id => !reporter.records.some(record => record.id === id)) ?? []
  if (missing.length || !t.total) {
    console.error(`No result for requested scenarios: ${missing.join(', ') || 'empty selection'}`)
    process.exitCode = 1
  }
  const lines = []
  lines.push('# Decentralized Office · Backend Consistency Test Results (RESULTS)')
  lines.push('')
  lines.push(`> Run at ${new Date().toISOString()} · cluster=${manifest.nodes.filter((n) => n.ready).length} ready node(s) · model key present=${hasModel}`)
  lines.push(`> Spec: SCENARIOS.md · Driver: run-scenarios.mjs · HTTP/backend-only, real multi-process cluster.`)
  lines.push('')
  lines.push('## Summary')
  lines.push('')
  lines.push(`| Total | ✅ PASS | ❌ FAIL | ⚠️ PARTIAL | ⏭️ SKIP |`)
  lines.push(`|---|---|---|---|---|`)
  lines.push(`| ${t.total} | ${t.PASS} | ${t.FAIL} | ${t.PARTIAL} | ${t.SKIP} |`)
  lines.push('')
  const fails = reporter.records.filter((r) => r.status === 'FAIL')
  const partials = reporter.records.filter((r) => r.status === 'PARTIAL')
  if (fails.length) {
    lines.push('### ❌ FAILs (real cross-node disagreements — investigate)')
    lines.push('')
    for (const r of fails) lines.push(`- **${r.id}** — ${r.evidence}`)
    lines.push('')
  }
  if (partials.length) {
    lines.push('### ⚠️ PARTIALs (incomplete / weak signal)')
    lines.push('')
    for (const r of partials) lines.push(`- **${r.id}** — ${r.evidence}`)
    lines.push('')
  }
  lines.push('## Per-scenario')
  lines.push('')
  lines.push('| ID | Status | Evidence |')
  lines.push('|---|---|---|')
  const icon = { PASS: '✅', FAIL: '❌', PARTIAL: '⚠️', SKIP: '⏭️' }
  for (const r of reporter.records) {
    lines.push(`| ${r.id} | ${icon[r.status]} ${r.status} | ${String(r.evidence).replace(/\|/g, '\\|')} |`)
  }
  lines.push('')
  const out = ARGS.results ? path.resolve(ARGS.results) : path.join(PROJECT_ROOT, 'tests/decentralized/RESULTS.md')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, lines.join('\n'))
  console.log(`\n=== TALLY: total=${t.total} PASS=${t.PASS} FAIL=${t.FAIL} PARTIAL=${t.PARTIAL} SKIP=${t.SKIP} ===`)
  console.log(`=== Wrote ${out} ===`)
  if (t.FAIL > 0 || t.PARTIAL > 0 || t.PASS === 0) process.exitCode = 1
}

if (isMain(import.meta.url)) main().catch((err) => {
  console.error('[run-scenarios] FATAL:', err)
  process.exitCode = 1
})
