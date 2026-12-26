/**
 * Production checklist §1 — single-machine team fundamentals (F1–F16), items 1.1.1–1.6.5.
 *
 * HTTP-driven, single real Halo node (no federation). Reuses the cluster
 * launcher with --nodes 1 purely for process isolation (own HOME/data dir/port),
 * NOT for multi-node behavior — see tests/decentralized/CHECKLIST-COVERAGE.md
 * for what this suite covers vs. what stays manual/renderer-layer.
 *
 * Run: node tests/decentralized/checklist-single-machine.mjs
 */

import { PROJECT_ROOT, clusterStart, clusterStop, apiOk, api, pollUntil, sleep, Reporter, latestRunEpochId } from './_lib.mjs'
import { checkedRunPath, declareClusterCases, isMain, startAcceptanceRun, requiredNativeIds } from './_acceptance.mjs'

export const acceptanceCases = declareClusterCases('single', import.meta.url, [
  { nativeId: '1.1.1', caseId: 'teams.cluster.create-team', title: 'A confirmed team appears with an assigned lead', nodes: 1 },
  { nativeId: '1.1.2', caseId: 'teams.cluster.reuse-member', title: 'An existing member can be reused without duplication', nodes: 1, requires: ['1.1.1'] },
  { nativeId: '1.1.3', caseId: 'teams.cluster.lead-and-roles', title: 'A created team has one usable lead and named roles', nodes: 1, requires: ['1.1.1'] },
  { nativeId: '1.1.4', caseId: 'teams.cluster.creation-boundaries', title: 'Unusual creation inputs neither crash the host nor create duplicate member names', nodes: 1 },
  { nativeId: '1.1.5', caseId: 'teams.cluster.multiple-teams', title: 'Multiple created teams retain separate member sets', nodes: 1 },
])

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const report = new Reporter()
if (process.argv.includes('--protocol-only')) {
  const run = report.run.bind(report)
  report.run = (id, body) => id.startsWith('1.1.')
    ? run(id, body)
    : Promise.resolve(report.skip(id, 'Not selected: this run covers creation and assembly only'))
}

let node

const NO_ASK_SUFFIX =
  ' Never ask the user anything, never escalate for clarification — work only with what you are given, ' +
  'make reasonable assumptions, then return a concise final answer and end your turn. Leave task archival to the person.'

async function newSpace(name) {
  return apiOk(node, 'POST', '/api/spaces', { name, icon: '🧪' })
}

async function createAiTeam({ name, goal, proposal, escalationRouting = 'lead' }) {
  const space = await newSpace(`${name} Space`)
  const team = await apiOk(node, 'POST', '/api/teams', {
    input: {
      name,
      goal,
      owningSpaceId: space.id,
      memberSourcing: 'ai',
      collabMode: 'structured',
      escalationRouting,
    },
    confirmedProposal: proposal,
  })
  return { spaceId: space.id, team }
}

async function detail(teamId) {
  return apiOk(node, 'GET', `/api/teams/${teamId}/detail`)
}

function statusOf(d, appId) {
  return d?.roster?.find?.((m) => m.appId === appId)?.status
}

async function waitIdle(teamId, timeoutMs = 240_000) {
  return pollUntil(
    async () => {
      const d = await detail(teamId)
      if (d?.team?.status === 'idle' || d?.team?.status === 'error') return d
      return null
    },
    { timeoutMs, intervalMs: 2000 },
  )
}

async function waitRunning(teamId, timeoutMs = 30_000) {
  return pollUntil(
    async () => {
      const d = await detail(teamId)
      return d?.team?.status === 'running' ? d : null
    },
    { timeoutMs, intervalMs: 1000 },
  )
}

async function main() {
  const value = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined
  if (process.argv.includes('--list')) { console.log(JSON.stringify(acceptanceCases)); return }
  const clusterDir = value('--cluster') ?? '.cluster-single'
  const acceptance = startAcceptanceRun({ root: PROJECT_ROOT, cases: acceptanceCases, selectionFile: value('--acceptance-selection'), eventFile: value('--acceptance-events') })
  if (acceptance) checkedRunPath(PROJECT_ROOT, clusterDir)
  const requested = value('--only')?.split(',').filter(Boolean)
    ?? (process.argv.includes('--protocol-only') ? acceptanceCases.map(test => test.cluster.nativeId) : null)
  if (process.argv.includes('--only') && !requested?.length) throw new Error('Select at least one scenario with --only')
  const selected = acceptance?.nativeIds ?? (requested ? requiredNativeIds(acceptanceCases, requested) : null)
  if (acceptance && (!requested || JSON.stringify([...requested].sort()) !== JSON.stringify([...selected].sort()))) throw new Error('Native cluster selection differs from its acceptance declaration')
  if (selected) {
    const run = report.run.bind(report)
    report.run = (id, body) => selected.includes(id) ? run(id, body) : Promise.resolve()
  }
  let failure
  try {
  const manifest = clusterStart({ nodes: 1, basePort: 3560, fresh: true, clusterDir })
  node = manifest.nodes[0]
  // ── 1.1 Creation & assembly ─────────────────────────────────────────────────────────
  let t111
  await report.run('1.1.1', async (mark) => {
    const { team } = await createAiTeam({
      name: 'T111-AutoBuild',
      goal: 'Draft a one-paragraph product blurb for a todo app.' + NO_ASK_SUFFIX,
      proposal: [
        { memberName: 'Writer', role: 'copywriter', responsibility: 'Write the blurb.' },
        { memberName: 'Reviewer', role: 'editor', responsibility: 'Review the blurb for clarity.' },
      ],
    })
    t111 = team
    const list = await apiOk(node, 'GET', '/api/teams')
    const found = list.find((x) => x.id === team.id)
    const assigned = team.leadAppId && found?.leadAppId === team.leadAppId &&
      found.localMembers.some(member => member.appId === team.leadAppId)
    mark(assigned ? 'PASS' : 'FAIL', `team in list=${!!found}, leadAppId=${team.leadAppId} assigned=${!!assigned}`)
  })

  let t112, reusedAppId
  await report.run('1.1.2', async (mark) => {
    // Reuse an AI-provisioned app from 1.1.1 as a manually-added member of a new team.
    const d = await detail(t111.id)
    const existingApp = d.members.find((m) => !m.isLead)
    reusedAppId = existingApp.appId
    const { team } = await createAiTeam({
      name: 'T112-ManualSeed',
      goal: 'Placeholder goal, manual member added after creation.' + NO_ASK_SUFFIX,
      proposal: [{ memberName: 'Solo', role: 'specialist', responsibility: 'Do nothing yet.' }],
    })
    t112 = team
    const before = await detail(team.id)
    const beforeCount = before.members.length
    const added = await apiOk(node, 'POST', `/api/teams/${team.id}/members`, { appId: reusedAppId, memberName: 'Reused', role: 'consultant' })
    const after = await detail(team.id)
    const noDup = after.members.filter((m) => m.appId === reusedAppId).length === 1
    mark(added && after.members.length === beforeCount + 1 && noDup ? 'PASS' : 'FAIL',
      `before=${beforeCount} after=${after.members.length} noDup=${noDup}`)
  })

  await report.run('1.1.3', async (mark) => {
    const d = await detail(t111.id)
    const leads = d.members.filter(member => member.isLead)
    const leadOk = leads.length === 1 && !!d.team.leadAppId && leads[0].appId === d.team.leadAppId
    const rolesOk = d.members.every(member => member.memberName?.trim() && member.role?.trim()) &&
      d.members.some(member => member.memberName === 'Writer' && member.role === 'copywriter') &&
      d.members.some(member => member.memberName === 'Reviewer' && member.role === 'editor')
    mark(leadOk && rolesOk ? 'PASS' : 'FAIL', `leadOk=${leadOk} rolesOk=${rolesOk} members=${d.members.length}`)
  })

  await report.run('1.1.4', async (mark) => {
    const notes = []
    // Empty goal
    const emptySpace = await newSpace('T114-Empty Space')
    const r1 = await api(node, 'POST', '/api/teams', {
      input: { name: 'T114-Empty', goal: '', owningSpaceId: emptySpace.id, memberSourcing: 'ai', collabMode: 'structured', escalationRouting: 'lead' },
      confirmedProposal: [{ memberName: 'X', role: 'r', responsibility: 'r' }],
    })
    notes.push(`emptyGoal:${r1.status}/${r1.json?.success}`)
    // Overlong goal + emoji
    const longGoal = '🎉'.repeat(50) + 'x'.repeat(5000)
    const longSpace = await newSpace('T114-Long Space')
    const r2 = await api(node, 'POST', '/api/teams', {
      input: { name: 'T114-Long🎉', goal: longGoal, owningSpaceId: longSpace.id, memberSourcing: 'ai', collabMode: 'structured', escalationRouting: 'lead' },
      confirmedProposal: [{ memberName: 'Y', role: 'r', responsibility: 'r' }],
    })
    notes.push(`longGoalEmoji:${r2.status}/${r2.json?.success}`)
    // Duplicate member names in the proposal
    const dupSpace = await newSpace('T114-Dup Space')
    const r3 = await api(node, 'POST', '/api/teams', {
      input: { name: 'T114-Dup', goal: 'dup member name test', owningSpaceId: dupSpace.id, memberSourcing: 'ai', collabMode: 'structured', escalationRouting: 'lead' },
      confirmedProposal: [
        { memberName: 'Same', role: 'r1', responsibility: 'r1' },
        { memberName: 'Same', role: 'r2', responsibility: 'r2' },
      ],
    })
    const replied = [r1, r2, r3].every(({ status, json }) =>
      (status === 200 && json?.success === true && json.data?.id) ||
      ((status === 200 || status === 400) && json?.success === false && json.error?.trim()))
    const created = await apiOk(node, 'GET', `/api/teams?spaceId=${dupSpace.id}`)
    let ghostFree = created.length === 0 && r3.json?.success === false
    if (r3.json?.success && created.length === 1 && created[0].id === r3.json.data?.id) {
      const d3 = await detail(created[0].id)
      const names = d3.members.map(member => member.memberName)
      ghostFree = names.length > 0 && new Set(names).size === names.length
    }
    notes.push(`dupNames:${r3.status}/${r3.json?.success} teams=${created.length} ghostFree=${ghostFree}`)
    mark(replied && ghostFree ? 'PASS' : 'FAIL', notes.join('; '))
  })

  await report.run('1.1.5', async (mark) => {
    const ids = []
    for (let i = 0; i < 5; i++) {
      const { team } = await createAiTeam({
        name: `T115-Bulk-${i}`,
        goal: `Bulk-create smoke test #${i}.` + NO_ASK_SUFFIX,
        proposal: [{ memberName: `M${i}`, role: 'r', responsibility: 'r' }],
      })
      ids.push(team.id)
    }
    const list = await apiOk(node, 'GET', '/api/teams')
    const allPresent = ids.every((id) => list.some((t) => t.id === id))
    // No cross-contamination: each team's detail only shows its own confirmed
    // member plus its own auto-provisioned Lead (createTeam always provisions
    // one Lead app in addition to the confirmed proposal — see service.ts
    // createTeam/provisionLead), never another team's members.
    const details = await Promise.all(ids.map((id) => detail(id)))
    const memberIds = details.flatMap(d => d.members.map(member => member.appId))
    const isolated = new Set(ids).size === ids.length && memberIds.every(Boolean) && new Set(memberIds).size === memberIds.length &&
      details.every((d, i) => d.team.id === ids[i] && d.members.length === 2 &&
        d.members.some(member => member.isLead && member.appId === d.team.leadAppId) &&
        d.members.some(member => !member.isLead && member.memberName === `M${i}`) &&
        d.members.every(member => !/^M\d+$/.test(member.memberName) || member.memberName === `M${i}`))
    mark(allPresent && isolated ? 'PASS' : 'FAIL', `allPresent=${allPresent} isolated=${isolated}`)
  })

  // ── 1.2 Run main flow ─────────────────────────────────────────────────────────
  let runTeam
  await report.run('1.2.1', async (mark) => {
    const { team } = await createAiTeam({
      name: 'T121-RunFlow',
      goal: 'Lead: split into two subtasks, assign one each, both write ONE short finding, then converge.' + NO_ASK_SUFFIX,
      proposal: [
        { memberName: 'Alpha', role: 'researcher', responsibility: 'Do subtask A, post ONE short finding.' },
        { memberName: 'Beta', role: 'researcher', responsibility: 'Do subtask B, post ONE short finding.' },
      ],
    })
    runTeam = team
    await apiOk(node, 'POST', `/api/teams/${team.id}/run`, {})
    const running = await waitRunning(team.id)
    const rested = running ? await waitIdle(team.id) : null
    const hasFindings = rested ? (await detail(team.id)).findings.length > 0 : false
    const epochs = await apiOk(node, 'GET', `/api/teams/${team.id}/epochs`)
    const retained = epochs.find(epoch => epoch.lifecycle === 'run')
    const board = retained ? await apiOk(node, 'GET', `/api/teams/${team.id}/epochs/${retained.id}/board`) : null
    const stillOpen = board?.epoch?.endedAt === null && board?.epoch?.workItem?.status === 'open'
    mark(running && rested?.team?.status === 'idle' && hasFindings && stillOpen ? 'PASS' : 'FAIL',
      `running=${!!running} rested=${rested?.team?.status} findings=${hasFindings} workStillOpen=${stillOpen}`)
  })

  await report.run('1.2.2', async (mark) => {
    // Backend proxy for the status panel: while running, at least one member was
    // 'working' at some point (task cards had real data), and after resting NO
    // member is left 'working' (matches the render-layer guard anchor).
    const d = await detail(runTeam.id)
    const noneWorking = d.roster.every((m) => m.status !== 'working')
    const hadTasks = d.tasks.length > 0
    mark(noneWorking && hadTasks ? 'PASS' : 'FAIL', `noneWorking=${noneWorking} tasks=${d.tasks.length}`)
  })

  const t123ref = {}
  await report.run('1.2.3', async (mark) => {
    const { team } = await createAiTeam({
      name: 'T123-Pause',
      goal: 'Work slowly: think for a bit, write a short note, then continue working on refinements indefinitely.' + NO_ASK_SUFFIX,
      proposal: [{ memberName: 'Slow', role: 'worker', responsibility: 'Keep refining a short note until the person pauses the work.' }],
    })
    const run = await apiOk(node, 'POST', `/api/teams/${team.id}/run`, {})
    const running = await waitRunning(team.id, 20_000)
    await sleep(3000)
    await apiOk(node, 'POST', `/api/teams/${team.id}/pause`, {})
    await sleep(1500)
    const d = await detail(team.id)
    const board = await apiOk(node, 'GET', `/api/teams/${team.id}/epochs/${run.epochId}/board`)
    const sealed = running && d.team.status === 'idle' && d.team.currentEpochId == null && board?.epoch.endReason === 'stopped'
    const noneWorking = d.roster.every((m) => m.status !== 'working')
    mark(sealed && noneWorking ? 'PASS' : 'FAIL', `status=${d.team.status} currentEpochId=${d.team.currentEpochId} noneWorking=${noneWorking}`)
    Object.assign(t123ref, { team })
  })

  await report.run('1.2.4', async (mark) => {
    const team = t123ref.team
    const before = await apiOk(node, 'GET', `/api/teams/${team.id}/epochs`)
    await apiOk(node, 'POST', `/api/teams/${team.id}/run`, {})
    const running = await waitRunning(team.id, 20_000)
    await sleep(2000)
    await apiOk(node, 'POST', `/api/teams/${team.id}/pause`, {})
    await sleep(1000)
    const after = await apiOk(node, 'GET', `/api/teams/${team.id}/epochs`)
    const newEpoch = running && after.length === before.length + 1 && new Set(after.map(epoch => epoch.id)).size === after.length
    const historyKept = before.length > 0 && before.every(previous => after.some(epoch => epoch.id === previous.id))
    mark(newEpoch && historyKept ? 'PASS' : 'FAIL', `before=${before.length} after=${after.length}`)
  })

  await report.run('1.2.5', async (mark) => {
    const space = await newSpace('T125-Free Space')
    const team = await apiOk(node, 'POST', '/api/teams', {
      input: {
        name: 'T125-Free', goal: 'Free-mode smoke test: each of you post one short finding.' + NO_ASK_SUFFIX,
        owningSpaceId: space.id, memberSourcing: 'ai', collabMode: 'free', escalationRouting: 'lead',
      },
      confirmedProposal: [
        { memberName: 'Free1', role: 'r', responsibility: 'Post one short finding.' },
        { memberName: 'Free2', role: 'r', responsibility: 'Post one short finding.' },
      ],
    })
    await apiOk(node, 'GET', `/api/teams/${team.id}/detail`)
    const noEdges = (await detail(team.id)).edges.length === 0
    await apiOk(node, 'POST', `/api/teams/${team.id}/run`, {})
    const rested = await waitIdle(team.id, 180_000)
    mark(noEdges && rested?.team.status === 'idle' ? 'PASS' : 'FAIL', `noEdgesInFreeMode=${noEdges} rested=${rested?.team?.status}`)
  })

  await report.run('1.2.6', async (mark) => {
    // No team-level sync/async execution-mode setting exists (see
    // CHECKLIST-COVERAGE.md) — this exercises the actual granularity that does
    // exist: per-edge `sync` flag toggled to false, then a run must still
    // converge (not deadlock waiting on a synchronous reply that was disabled).
    const { team } = await createAiTeam({
      name: 'T126-AsyncEdge',
      goal: 'Lead assigns one short task to Gamma and converges without waiting on it.' + NO_ASK_SUFFIX,
      proposal: [{ memberName: 'Gamma', role: 'worker', responsibility: 'Do a short task, report done.' }],
    })
    const d0 = await detail(team.id)
    const member = d0.members.find((m) => !m.isLead)
    await apiOk(node, 'PUT', `/api/teams/${team.id}/edges`, {
      edges: [{ teamId: team.id, fromAppId: d0.team.leadAppId, toAppId: member.appId, sync: false }],
    })
    await apiOk(node, 'POST', `/api/teams/${team.id}/run`, {})
    const rested = await waitIdle(team.id, 180_000)
    const asynchronous = rested?.edges.some(edge => edge.fromAppId === d0.team.leadAppId && edge.toAppId === member.appId && edge.sync === false)
    mark(asynchronous && rested.team.status === 'idle' ? 'PASS' : 'FAIL', `asyncEdge=${asynchronous} rested=${rested?.team?.status ?? 'timeout'}`)
  })

  await report.run('1.2.7', async (mark) => {
    const [a, b] = await Promise.all([
      createAiTeam({ name: 'T127-Parallel-A', goal: 'Post finding "PARALLEL-A-OK".' + NO_ASK_SUFFIX, proposal: [{ memberName: 'PA', role: 'r', responsibility: 'Post finding text exactly: PARALLEL-A-OK' }] }),
      createAiTeam({ name: 'T127-Parallel-B', goal: 'Post finding "PARALLEL-B-OK".' + NO_ASK_SUFFIX, proposal: [{ memberName: 'PB', role: 'r', responsibility: 'Post finding text exactly: PARALLEL-B-OK' }] }),
    ])
    await Promise.all([
      apiOk(node, 'POST', `/api/teams/${a.team.id}/run`, {}),
      apiOk(node, 'POST', `/api/teams/${b.team.id}/run`, {}),
    ])
    const [ra, rb] = await Promise.all([waitIdle(a.team.id, 180_000), waitIdle(b.team.id, 180_000)])
    const [da, db] = await Promise.all([detail(a.team.id), detail(b.team.id)])
    const hasBoth = da.findings.some(f => f.body.includes('PARALLEL-A-OK')) && db.findings.some(f => f.body.includes('PARALLEL-B-OK'))
    const noCross =
      da.findings.every((f) => !String(f.body).includes('PARALLEL-B-OK')) &&
      db.findings.every((f) => !String(f.body).includes('PARALLEL-A-OK'))
    mark(ra?.team.status === 'idle' && rb?.team.status === 'idle' && hasBoth && noCross ? 'PASS' : 'FAIL',
      `statusA=${ra?.team.status} statusB=${rb?.team.status} hasBoth=${hasBoth} noCross=${noCross}`)
  })

  // ── 1.3 Member collaboration & chat ─────────────────────────────────────────────────────
  // Every message below names the run it is about; none is chosen for the caller.
  let chatTeam, chatMemberAppId, chatRunEpochId
  await report.run('1.3.setup', async (mark) => {
    const { team } = await createAiTeam({
      name: 'T13-Chat',
      goal: 'Work slowly and keep refining until the person pauses the work.' + NO_ASK_SUFFIX,
      proposal: [{ memberName: 'Chatty', role: 'worker', responsibility: 'Keep working slowly; reply briefly to any direct message.' }],
    })
    chatTeam = team
    const d = await detail(team.id)
    chatMemberAppId = d.members.find((m) => !m.isLead).appId
    await apiOk(node, 'POST', `/api/teams/${team.id}/run`, {})
    const running = await waitRunning(team.id, 20_000)
    chatRunEpochId = await latestRunEpochId(node, team.id)
    mark(running && chatRunEpochId ? 'PASS' : 'FAIL', `running=${!!running} run=${chatRunEpochId}`)
  })

  await report.run('1.3.1', async (mark) => {
    const res = await apiOk(node, 'POST', `/api/teams/${chatTeam.id}/members/${chatMemberAppId}/send`, { message: 'PING-DURING-RUN', epochId: chatRunEpochId })
    mark(res?.ok && res.finalMessage ? 'PASS' : 'FAIL', JSON.stringify(res))
  })

  await report.run('1.3.2', async (mark) => {
    await apiOk(node, 'POST', `/api/teams/${chatTeam.id}/pause`, {})
    await sleep(1000)
    const { status, json } = await api(node, 'POST', `/api/teams/${chatTeam.id}/members/${chatMemberAppId}/send`, { message: 'PING-AFTER-SEAL', epochId: chatRunEpochId })
    const ok = status === 200 && json?.success !== false && json?.data?.ok
    mark(ok ? 'PASS' : 'FAIL', `status=${status} noEpochError=${json?.error !== 'No epoch available'}`)
  })

  await report.run('1.3.3', async (mark) => {
    // free mode, not structured: structured mode's auto-topology is a lead<->member
    // star (see 1.4.3), so a non-lead-to-non-lead team_send is correctly rejected
    // by assertCanContact (message-bus.ts) unless an explicit peer edge exists.
    // Free mode has no contact restriction, matching what this checklist item
    // actually exercises (peer-to-peer team_send, not topology/structure editing).
    const space = await newSpace('T133-TeamSend Space')
    const team = await apiOk(node, 'POST', '/api/teams', {
      input: { name: 'T133-TeamSend', goal: 'Alice must use the team_send tool to send the exact text "HELLO-FROM-ALICE" to Bob, then report done.' + NO_ASK_SUFFIX, owningSpaceId: space.id, memberSourcing: 'ai', collabMode: 'free', escalationRouting: 'lead' },
      confirmedProposal: [
        { memberName: 'Alice', role: 'sender', responsibility: 'Use team_send to message Bob with the exact text "HELLO-FROM-ALICE", wait for the send to complete, then report done.' },
        { memberName: 'Bob', role: 'receiver', responsibility: 'When you receive a team_send message, reply briefly acknowledging it.' },
      ],
    })
    await apiOk(node, 'POST', `/api/teams/${team.id}/run`, {})
    const rested = await waitIdle(team.id, 200_000)
    const d = await detail(team.id)
    const bob = d.members.find((m) => m.memberName === 'Bob')
    // Read the RUN's transcript explicitly: without ?epochId the route resolves
    // "the currently open run epoch", which no longer exists once the run has
    // rested — whether the unqualified read races the seal is model timing, not
    // the behavior under test (peer-to-peer team_send delivery).
    const epochs = await apiOk(node, 'GET', `/api/teams/${team.id}/epochs`)
    const runEpoch = epochs.find((e) => e.lifecycle === 'run')
    const bobHistory = await apiOk(
      node,
      'GET',
      `/api/teams/${team.id}/chat-messages?appId=${bob.appId}&epochId=${runEpoch?.id ?? ''}`,
    )
    const received = bobHistory.some(message => message.metadata?.fromMemberName === 'Alice' && message.content.includes('HELLO-FROM-ALICE'))
    mark(rested?.team.status === 'idle' && received ? 'PASS' : 'FAIL', `status=${rested?.team.status} received=${received}`)
  })

  await report.run('1.3.4', async (mark) => {
    const longText = 'x'.repeat(20_000)
    const r1 = await api(node, 'POST', `/api/teams/${chatTeam.id}/members/${chatMemberAppId}/send`, { message: longText, epochId: chatRunEpochId })
    const r2 = await api(node, 'POST', `/api/teams/${chatTeam.id}/members/${chatMemberAppId}/send`, {
      epochId: chatRunEpochId,
      message: 'describe this image',
      images: [{ data: 'aGVsbG8=', mediaType: 'image/png' }],
    })
    const noCrash = r1.status !== 0 && r1.status < 500 && r2.status !== 0 && r2.status < 500
    mark(noCrash ? 'PASS' : 'FAIL', `longText:${r1.status}/${r1.json?.success} image:${r2.status}/${r2.json?.success}`)
  })

  await report.run('1.3.5', async (mark) => {
    const sends = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        api(node, 'POST', `/api/teams/${chatTeam.id}/members/${chatMemberAppId}/send`, { message: `BURST-${i}`, epochId: chatRunEpochId })),
    )
    const allOk = sends.every((r) => r.status === 200 && r.json?.success !== false && r.json?.data?.ok)
    mark(allOk ? 'PASS' : 'FAIL', sends.map((r) => `${r.status}/${r.json?.data?.ok}`).join(','))
  })

  // ── 1.4 Blackboard / artifacts / structure ─────────────────────────────────────────────────
  await report.run('1.4.1', async (mark) => {
    const d = await detail(runTeam.id)
    const anyDone = d.tasks.some((t) => t.status === 'done')
    const hasFindings = d.findings.length > 0
    mark(anyDone && hasFindings ? 'PASS' : 'FAIL', `tasks=${JSON.stringify(d.tasks.map((t) => t.status))} findings=${d.findings.length}`)
  })

  await report.run('1.4.2', async (mark) => {
    const artifacts = await apiOk(node, 'GET', `/api/teams/${runTeam.id}/artifacts`)
    // Not every scenario produces a file artifact — assert the endpoint itself
    // works and returns member-attributable shape when non-empty.
    const shapeOk = Array.isArray(artifacts) && artifacts.every(group =>
      group.appId?.trim() && group.memberName?.trim() && group.epochId?.trim() &&
      Array.isArray(group.artifacts) && group.artifacts.length > 0 && group.artifacts.every(item => item.path?.trim()))
    mark(shapeOk ? 'PASS' : 'FAIL', `count=${artifacts.length}`)
  })

  await report.run('1.4.3', async (mark) => {
    const { team } = await createAiTeam({
      name: 'T143-Structure',
      goal: 'Post one short finding each.' + NO_ASK_SUFFIX,
      proposal: [
        { memberName: 'S1', role: 'r', responsibility: 'Post one short finding.' },
        { memberName: 'S2', role: 'r', responsibility: 'Post one short finding.' },
      ],
    })
    const d0 = await detail(team.id)
    const before = d0.edges.length
    await apiOk(node, 'POST', `/api/teams/${team.id}/members`, { appId: reusedAppId, memberName: 'AddedLater', role: 'r' })
    const d1 = await detail(team.id)
    // Structured mode auto-maintains lead->member edges when membership changes.
    const autoMaintained = d1.edges.some((e) => e.fromAppId === d1.team.leadAppId && e.toAppId === reusedAppId)
    mark(autoMaintained ? 'PASS' : 'FAIL', `before=${before} after=${d1.edges.length} autoMaintained=${autoMaintained}`)
  })

  await report.run('1.4.4', async (mark) => {
    const d = await detail(runTeam.id)
    const detailOk = d.members.length > 0 && d.members.length === d.roster.length && d.members.every(member =>
      member.memberName && member.role && d.roster.some(row => row.appId === member.appId && row.memberName === member.memberName))
    mark(detailOk ? 'PASS' : 'FAIL', `members=${d.members.length}`)
  })

  // ── 1.5 Failure & escalation ─────────────────────────────────────────────────────────
  await report.run('1.5.1+1.5.2', async (mark) => {
    const { team } = await createAiTeam({
      name: 'T15-Escalation',
      goal: 'The goal is intentionally ambiguous and underspecified — figure out the deliverable format.',
      escalationRouting: 'user',
      proposal: [{ memberName: 'Confused', role: 'lead-worker', responsibility: 'If the goal is unclear, escalate to the user asking exactly one clarifying question via report_to_user (type escalation). Do not guess.' }],
    })
    await apiOk(node, 'POST', `/api/teams/${team.id}/run`, {})
    // Slow model reasoning traces observed on this build can take several
    // minutes to reach the escalation decision — allow generous headroom.
    const d0 = await pollUntil(async () => {
      const d = await detail(team.id)
      return d.team.status === 'waiting_user' ? d : null
    }, { timeoutMs: 360_000, intervalMs: 3000 })
    if (!d0) { mark('FAIL', 'never reached waiting_user (escalation did not fire)'); return }
    // The entry is recorded under whichever app actually raised the escalation
    // (routeEscalation keys markEscalationToUser by fromAppId) — with
    // escalationRouting:'user' a non-lead member escalates directly, so search
    // every member's activity rather than assuming it lands on the lead.
    const allMembers = d0.members ?? (await detail(team.id)).members
    const activityPerMember = await Promise.all(
      allMembers.map(async (m) => ({ appId: m.appId, activity: await apiOk(node, 'GET', `/api/apps/${m.appId}/activity?limit=50`) })),
    )
    const noSaveFailure = activityPerMember.every(({ activity }) => !JSON.stringify(activity).includes('Failed to save report'))
    const owner = activityPerMember.find(({ activity }) => (activity ?? []).some((e) => e.type === 'escalation'))
    if (!owner) { mark('FAIL', `no escalation activity entry found on any member; noSaveFailure=${noSaveFailure}`); return }
    const entry = owner.activity.find((e) => e.type === 'escalation')
    // acceptDecision rejects a bare text reply when the entry has structured
    // questions; it requires one answer per question instead.
    const questions = entry.content?.questions
    const payload = questions?.length
      ? { answers: questions.map(() => ({ text: 'Use a plain markdown report.' })) }
      : { text: 'Use a plain markdown report.' }
    const respond = await apiOk(node, 'POST', `/api/apps/${owner.appId}/escalation/${entry.id}/respond`, payload)
    const resumed = await pollUntil(async () => {
      const d = await detail(team.id)
      return d.team.status !== 'waiting_user' ? d : null
    }, { timeoutMs: 240_000, intervalMs: 2000 })
    mark(noSaveFailure && respond && resumed ? 'PASS' : 'FAIL',
      `reachedWaitingUser=true noSaveFailure=${noSaveFailure} resumedStatus=${resumed?.team?.status}`)
  })

  await report.run('1.5.3', async (mark) => {
    const { team } = await createAiTeam({
      name: 'T153-PartialFail',
      goal: 'Lead assigns two subtasks: one to Good, one to Bad.' + NO_ASK_SUFFIX,
      proposal: [
        { memberName: 'Good', role: 'r', responsibility: 'Post one short finding, then report done.' },
        { memberName: 'Bad', role: 'r', responsibility: 'Attempt to call a tool named "definitely_nonexistent_tool_xyz" and report whatever happens.' },
      ],
    })
    await apiOk(node, 'POST', `/api/teams/${team.id}/run`, {})
    const rested = await waitIdle(team.id, 200_000)
    const d = await detail(team.id)
    const good = d.members.find(member => member.memberName === 'Good')
    const goodDone = !!good && d.tasks.some(task => task.assigneeAppId === good.appId && task.status === 'done')
    mark(rested?.team.status === 'idle' && goodDone ? 'PASS' : 'PARTIAL', `rested=${!!rested} goodTaskDone=${goodDone} (isolation of a failing tool call is not force-crashable via HTTP alone; this checks the team still converges)`)
  })

  // ── 1.6 History / triggers / IM ───────────────────────────────────────────────────
  await report.run('1.6.1', async (mark) => {
    const epochs = await apiOk(node, 'GET', `/api/teams/${runTeam.id}/epochs`)
    const first = epochs[0]
    const board = await apiOk(node, 'GET', `/api/teams/${runTeam.id}/epochs/${first.id}/board`)
    const member = (await detail(runTeam.id)).members.find((m) => !m.isLead)
    const transcript = await apiOk(node, 'GET', `/api/teams/${runTeam.id}/chat-messages?appId=${member.appId}&epochId=${first.id}`)
    mark(epochs.length > 0 && board?.epoch?.id === first.id && board.tasks.length > 0 && Array.isArray(transcript) && transcript.length > 0 ? 'PASS' : 'FAIL',
      `epochs=${epochs.length} boardTasks=${board?.tasks?.length} transcriptLen=${transcript?.length}`)
  })

  await report.run('1.6.2', async (mark) => {
    const { team } = await createAiTeam({
      name: 'T162-Schedule',
      goal: 'Post finding text exactly: SCHEDULED-RUN-FIRED.' + NO_ASK_SUFFIX,
      proposal: [{ memberName: 'Ticker', role: 'r', responsibility: 'Post finding text exactly: SCHEDULED-RUN-FIRED, then report done.' }],
    })
    const beforeEpochs = await apiOk(node, 'GET', `/api/teams/${team.id}/epochs`)
    const trigger = await apiOk(node, 'POST', `/api/teams/${team.id}/triggers`, { trigger: { sourceType: 'schedule', config: { every: '15s' }, enabled: true } })
    const fired = await pollUntil(async () => {
      const d = await detail(team.id)
      return (d.team.currentEpochId || d.findings.some((f) => String(f.body).includes('SCHEDULED-RUN-FIRED'))) ? d : null
    }, { timeoutMs: 90_000, intervalMs: 3000 })
    // Stop later schedule ticks before waiting on this run's model work.
    await apiOk(node, 'DELETE', `/api/teams/${team.id}/triggers/${trigger.id}`)
    const rested = fired ? await waitIdle(team.id, 120_000) : null
    // Team runs record "activity" in their own epoch/board history, NOT in the
    // generic app_runtime activity_entries table (that table is populated by
    // execute.ts for standalone runs and report-tool.ts for report_to_user —
    // a team turn that only publishes shared findings writes
    // neither). The correct proxy for "activity recorded" here is a new epoch.
    const afterEpochs = rested ? await apiOk(node, 'GET', `/api/teams/${team.id}/epochs`) : null
    const epochRecorded = afterEpochs?.length > beforeEpochs.length && afterEpochs.some(epoch =>
      epoch.triggerType === 'schedule' && !beforeEpochs.some(previous => previous.id === epoch.id))
    mark(fired && rested?.team.status === 'idle' && epochRecorded ? 'PASS' : 'FAIL', `fired=${!!fired} rested=${!!rested} epochRecorded=${epochRecorded} (before=${beforeEpochs.length} after=${afterEpochs?.length})`)
  })

  await report.run('1.6.3', async (mark) => {
    mark('SKIP', 'Team-as-IM-backend data plane requires a real IM provider webhook payload (WeCom signature, etc.); see CHECKLIST-COVERAGE.md §1 — teamId binding on an IM channel instance is a config-only check, not exercised here to stay within scope. Recommend one manual pass per IM brand shipped.')
  })

  await report.run('1.6.4', async (mark) => {
    const { team } = await createAiTeam({
      name: 'T164-Manage',
      goal: 'Post one short finding.' + NO_ASK_SUFFIX,
      proposal: [
        { memberName: 'M1', role: 'r', responsibility: 'Post one short finding, then report done.' },
        { memberName: 'M2', role: 'r', responsibility: 'Post one short finding, then report done.' },
      ],
    })
    await apiOk(node, 'PATCH', `/api/teams/${team.id}`, { name: 'T164-Renamed', goal: 'Renamed goal text.' })
    const d0 = await detail(team.id)
    const renameOk = d0.team.name === 'T164-Renamed'
    const newLead = d0.members.find((m) => !m.isLead)
    await apiOk(node, 'PATCH', `/api/teams/${team.id}`, { leadAppId: newLead.appId })
    const d1 = await detail(team.id)
    const leadChanged = d1.team.leadAppId === newLead.appId
    await apiOk(node, 'POST', `/api/teams/${team.id}/run`, {})
    const rested = await waitIdle(team.id, 180_000)
    mark(renameOk && leadChanged && rested?.team.status === 'idle' ? 'PASS' : 'FAIL', `renameOk=${renameOk} leadChanged=${leadChanged} restedAfterLeadChange=${!!rested}`)
  })

  await report.run('1.6.5', async (mark) => {
    const { team } = await createAiTeam({
      name: 'T165-DeleteMember',
      goal: 'Post one short finding.' + NO_ASK_SUFFIX,
      proposal: [
        { memberName: 'Keep', role: 'r', responsibility: 'Post one short finding, then report done.' },
        { memberName: 'Remove', role: 'r', responsibility: 'Post one short finding, then report done.' },
      ],
    })
    const d0 = await detail(team.id)
    const toRemove = d0.members.find((m) => m.memberName === 'Remove')
    await apiOk(node, 'DELETE', `/api/teams/${team.id}/members/${toRemove.appId}`)
    const d1 = await detail(team.id)
    const edgesClean = d1.edges.every((e) => e.toAppId !== toRemove.appId && e.fromAppId !== toRemove.appId)
    await apiOk(node, 'POST', `/api/teams/${team.id}/run`, {})
    const rested = await waitIdle(team.id, 150_000)
    const d2 = rested ? await detail(team.id) : null
    const noGhostDispatch = d2 ? d2.tasks.every((t) => t.assigneeAppId !== toRemove.appId) : false
    const removed = !d1.members.some(member => member.appId === toRemove.appId) && d1.members.length === d0.members.length - 1
    mark(removed && edgesClean && rested?.team.status === 'idle' && noGhostDispatch ? 'PASS' : 'FAIL',
      `edgesClean=${edgesClean} rested=${!!rested} noGhostDispatch=${noGhostDispatch}`)
  })

  const tally = report.tally()
  log(`\n=== §1 single-machine: ${tally.PASS}/${tally.total} PASS, ${tally.FAIL} FAIL, ${tally.PARTIAL} PARTIAL, ${tally.SKIP} SKIP ===`)
  if (tally.FAIL > 0 || tally.PARTIAL > 0 || tally.PASS === 0) process.exitCode = 1
  } catch (error) { failure = error; throw error }
  finally {
    try { clusterStop(clusterDir) }
    catch (error) { failure ??= error; throw error }
    finally { acceptance?.finish(report.records, failure) }
  }
}

if (isMain(import.meta.url)) main().catch(error => { console.error('[single-machine] FATAL:', error.stack ?? error.message); process.exitCode = 1 })
