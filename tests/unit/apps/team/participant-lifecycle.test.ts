import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, realpath, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../src/main/platform/store/types'
import { TeamStore } from '../../../../src/main/apps/team/store'
import { MIGRATION_NAMESPACE, migrations } from '../../../../src/main/apps/team/migrations'
import { createParticipantService, type ParticipantSource } from '../../../../src/main/apps/team/participant-service'
import { createWorkMembership } from '../../../../src/main/apps/runtime/team/membership'
import { createMessageBus, type TeamDelivery } from '@hello-halo/agent-sdk/collaboration'
import { buildTeamSessionKey, spaceCoordinatorAppId } from '../../../../src/shared/apps/team-types'
import { validateWakeAdmission } from '../../../../src/main/apps/runtime/federation/wake-admission'
import { setSdkFrameObserver, type DelegationUsage } from '../../../../src/main/services/agent/sdk-frame-observer'

let directory: string
let db: DatabaseManager
let store: TeamStore
beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'halo-participant-lifecycle-')))
  db = createDatabaseManager(join(directory, 'state.db'))
  db.runMigrations(db.getAppDatabase(), MIGRATION_NAMESPACE, migrations)
  store = new TeamStore(db.getAppDatabase())
  store.insertTeam({ id: 'team', name: 'Team', owningSpaceId: 'space', goal: '', leadAppId: 'lead', memberSourcing: 'manual',
    collabMode: 'free', escalationRouting: 'user', status: 'idle', currentEpochId: null, createdAt: 1, updatedAt: 1 })
  store.insertEpoch({ id: 'work', teamId: 'team', startedAt: 1, endedAt: null, endReason: null, summary: null, lifecycle: 'conversation' })
  for (const appId of ['lead', 'peer']) store.addMember({ teamId: 'team', appId, memberName: appId, role: appId,
    isLead: appId === 'lead', aiProvisioned: false, addedAt: 1 })
})
afterEach(async () => { db.closeAll(); await rm(directory, { recursive: true, force: true }) })

const caller = { teamId: 'team', epochId: 'work', callerAppId: 'lead' }
const sourceId = buildTeamSessionKey('lead', 'team', 'work')
const spaceConversation = 'space-conversation'
const spaceCaller = { teamId: 'space-team', epochId: 'space-work', callerAppId: spaceCoordinatorAppId(spaceConversation) }

function spaceFixture(limit?: number) {
  store.insertTeam({ ...store.getTeamById('team')!, id: spaceCaller.teamId, name: 'Space collaboration',
    leadAppId: spaceCaller.callerAppId, ephemeral: true, coordinatorConversationId: spaceConversation })
  store.insertEpoch({ ...store.getEpochById('work')!, id: spaceCaller.epochId, teamId: spaceCaller.teamId })
  store.addMember({ teamId: spaceCaller.teamId, appId: spaceCaller.callerAppId, memberName: 'lead', role: '',
    isLead: true, isSystemCoordinator: true, aiProvisioned: false, addedAt: 1 })
  const f = fixture({ limit })
  f.service.beginRequest(spaceConversation, 'space-request')
  return { ...f, spawn: (name: string, from = spaceCaller) => f.spawn(name, from) }
}

function fixture(options: { limit?: number; onCreated?: () => Promise<void> } = {}) {
  const busy = new Set<string>()
  const deliveries: Array<{ key: string; deliveries: readonly TeamDelivery[] }> = []
  const bus = createMessageBus({ store: createWorkMembership(store), hooks: {
    isBusy: key => busy.has(key),
    wakeTarget: async request => { busy.add(request.sessionKey); deliveries.push({ key: request.sessionKey, deliveries: request.deliveries! }) },
  } })
  const stop = vi.fn(async ({ appId, teamId, epochId }) => {
    const key = buildTeamSessionKey(appId, teamId, epochId)
    const active = busy.delete(key)
    const last = deliveries.findLast(delivery => delivery.key === key)
    if (last) bus.completeTurn({ sessionKey: key, trigger: last.deliveries[0].trigger, outcome: { kind: 'error', message: 'stopped' }, sealPending: true })
    return active
  })
  const runtime = { bus, stopMemberTurn: stop, discardReports: vi.fn() }
  const service = createParticipantService({ store, getRuntime: () => runtime, maxMembersPerRequest: options.limit ?? 4, onCreated: options.onCreated })
  const source: ParticipantSource = { modelSelection: { modelSourceId: 'fixture', modelId: 'fixture' }, engineId: 'halo',
    environment: { spaceId: 'space', spacePath: directory, workDir: directory, memoryDir: directory }, permissions: { granted: [], denied: [] } }
  service.beginRequest(sourceId, 'request-one')
  return { service, source, bus, stop, busy, deliveries, runtime,
    spawn: (name: string, from = caller) => service.spawn(from, { name, prompt: `Work as ${name}.` }, source) }
}

describe('collaboration request lifecycle', () => {
  it('keeps the direct parent and root work across nested and parallel spawns, never in a participant record', async () => {
    const f = fixture()
    let generation = 1
    const root = { rootActivityId: 'root', parentActivityId: 'root', parentExecutionId: 'root-run',
      team: { key: 'team', formal: true }, epochId: 'work', teamTaskId: 'task' }
    const live = new Map<string, DelegationUsage>([[sourceId, root]])
    setSdkFrameObserver({ generation: () => generation, captureDelegation: key => live.get(key),
      opened: vi.fn(), frame: vi.fn(), ended: vi.fn() })
    try {
      const [a, b] = await Promise.all([f.spawn('first'), f.spawn('second')])
      const key = (id: string) => buildTeamSessionKey(id, 'team', 'work')
      const assignment = (id: string) => store.participants.getExecution('team', 'work', id)!.requestId!
      live.delete(sourceId)
      expect(f.service.delegationUsage(key(a.appId), assignment(a.appId))).toEqual(root)
      expect(f.service.delegationUsage(key(b.appId), assignment(a.appId))).toBeUndefined()
      const direct = { ...root, parentActivityId: 'first', parentExecutionId: 'first-run' }
      live.set(key(a.appId), direct)
      const child = await f.spawn('nested', { ...caller, callerAppId: a.appId })
      const id = assignment(child.appId)
      expect(f.service.delegationUsage(key(child.appId), id)).toEqual(direct)
      expect(store.participants.getExecution('team', 'work', child.appId)).not.toHaveProperty('parentExecutionId')
      expect(f.deliveries.map(delivery => JSON.stringify(delivery)).join('')).not.toContain('first-run')
      generation++
      expect(f.service.delegationUsage(key(child.appId), id)).toBeUndefined()
    } finally { setSdkFrameObserver() }
  })

  it('fences idle-source descendants and awaits an allocation already publishing before workspace maintenance settles', async () => {
    let release!: () => void
    const publishing = new Promise<void>(resolve => { release = resolve })
    const f = fixture({ onCreated: () => publishing })
    f.source.sourceAppId = 'lead'
    const allocation = f.spawn('pending')
    const refused = expect(allocation).rejects.toThrow(/identity is retained/)
    await vi.waitFor(() => expect(store.participants.list('team', 'work')).toHaveLength(1))
    const lease = f.service.beginMaintenance({ appIds: ['lead'] })
    let settled = false
    const drained = lease.drain().then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    await expect(f.spawn('too-late')).rejects.toMatchObject({ code: 'workspace_changing' })
    expect(() => f.service.beginRequest(sourceId, 'new-request')).toThrow(/changing workspace/)
    release()
    await refused; await drained
    const member = store.participants.list('team', 'work')[0]
    expect(lease.actorIds).toContain(member.appId)
    expect(f.stop.mock.calls.map(([input]) => input.appId)).toEqual([member.appId])
    expect(f.deliveries).toHaveLength(0)
    lease.release()
    f.service.beginRequest(sourceId, 'fresh-owner-request')
  })

  it('retains the handle and reports failure when the initial assignment is undelivered', async () => {
    const f = fixture()
    vi.spyOn(f.bus, 'send').mockResolvedValue({ messageId: 'not-delivered', delivery: 'undelivered' })
    await expect(f.spawn('offline')).rejects.toMatchObject({ code: 'participant_retained' })
    const members = store.participants.list('team', 'work')
    expect(members).toHaveLength(1)
    expect(store.participants.getExecution('team', 'work', members[0].appId)?.prompt).toBe('Work as offline.')
    expect(f.deliveries).toHaveLength(0)
  })

  it('keeps an unnamed assignment out of the shared participant profile', async () => {
    const f = fixture()
    const assignment = 'Inspect the confidential source note, keeping its content in this assignment.'
    const member = await f.service.spawn(caller, { prompt: assignment }, f.source)
    expect(member.role).toBe('Collaborator')
    expect(member.memberName).toBe(`collaborator-${member.appId.slice(0, 8)}`)
    expect(JSON.stringify(store.participants.get(member.teamId, member.epochId, member.appId))).not.toContain(assignment)
    expect(store.participants.getExecution(member.teamId, member.epochId, member.appId)?.prompt).toBe(assignment)
  })

  it('rejects reserved and occupied names before creating workspaces or spending slots', async () => {
    const f = spaceFixture(2)
    const { teamId, epochId } = spaceCaller
    for (const name of [' lead ', 'all']) {
      await expect(f.spawn(name)).rejects.toMatchObject({ code: 'reserved_name' })
    }
    expect(await readdir(directory)).not.toContain('collaboration')
    const occupied = await f.spawn(' 评审 ')
    expect(occupied.memberName).toBe('评审')
    await expect(f.spawn('评审')).rejects.toMatchObject({ code: 'name_taken' })
    await expect(f.spawn(occupied.appId)).rejects.toMatchObject({ code: 'name_taken' })
    const second = await f.spawn('  ')
    expect(second.memberName).toBe('collaborator')
    expect(await readdir(join(directory, 'collaboration'))).toEqual([occupied.appId, second.appId].sort())
    expect(f.bus.resolveMemberAppId(teamId, '评审', epochId)).toBe(occupied.appId)
    expect(f.bus.resolveMemberAppId(teamId, occupied.appId, epochId)).toBe(occupied.appId)
  })

  it('cleans up and returns the slot if a teammate takes the name during workspace preparation', async () => {
    const f = spaceFixture(1)
    const { teamId, epochId } = spaceCaller
    const reserve = store.requests.reserve
    vi.spyOn(store.requests, 'reserve').mockImplementationOnce((...args) => {
      queueMicrotask(() => store.addMember({ teamId, appId: 'peer', memberName: 'reviewer', role: 'reviewer',
        isLead: false, aiProvisioned: false, addedAt: 1 }))
      return reserve(...args)
    })
    await expect(f.spawn('reviewer')).rejects.toMatchObject({ code: 'name_taken' })
    expect(store.participants.list(teamId, epochId)).toEqual([])
    expect(await readdir(join(directory, 'collaboration'))).toEqual([])
    expect(f.deliveries).toHaveLength(0)
    await expect(f.spawn('tester')).resolves.toMatchObject({ memberName: 'tester' })
  })

  it('serializes same-name creation within one work scope and leaves other scopes independent', async () => {
    const f = spaceFixture()
    const { teamId, epochId } = spaceCaller
    const [winner, duplicate] = await Promise.allSettled([f.spawn('reviewer'), f.spawn('reviewer')])
    expect(winner).toMatchObject({ status: 'fulfilled', value: { memberName: 'reviewer' } })
    expect(duplicate).toMatchObject({ status: 'rejected', reason: { code: 'name_taken' } })
    store.insertEpoch({ ...store.getEpochById(epochId)!, id: 'next-work', startedAt: 2 })
    const next = await f.spawn('reviewer', { ...spaceCaller, epochId: 'next-work' })
    const [original] = store.participants.list(teamId, epochId)
    expect(f.bus.resolveMemberAppId(teamId, 'reviewer', epochId)).toBe(original.appId)
    expect(f.bus.resolveMemberAppId(teamId, 'reviewer', 'next-work')).toBe(next.appId)
    expect(next.appId).not.toBe(original.appId)
  })

  it('keeps an existing suffixed collaborator and a new short name independently addressable', async () => {
    const f = spaceFixture()
    const { teamId, epochId, callerAppId } = spaceCaller
    const legacy = { teamId, epochId, appId: 'ab12cd34-0000-4000-8000-000000000000', parentAppId: callerAppId,
      memberName: 'reviewer-ab12cd34', role: 'reviewer', addedAt: 1, aiProvisioned: false, isLead: false, isTemporary: true as const }
    store.participants.insert(legacy)
    const current = await f.spawn('reviewer')
    const restoredBus = createMessageBus({ store: createWorkMembership(new TeamStore(db.getAppDatabase())),
      hooks: { isBusy: () => false, wakeTarget: async () => {} } })
    expect(restoredBus.resolveMemberAppId(teamId, legacy.memberName, epochId)).toBe(legacy.appId)
    expect(restoredBus.resolveMemberAppId(teamId, current.memberName, epochId)).toBe(current.appId)
  })

  it('shares creation budgets with nested members, renews only for real source input, and survives service reconstruction', async () => {
    const f = fixture({ limit: 2 })
    const first = await f.spawn('first')
    const childCaller = { ...caller, callerAppId: first.appId }
    await f.spawn('nested', childCaller)
    await expect(f.spawn('extra')).rejects.toThrow(/creation limit/)
    f.service.beginRequest(sourceId, 'request-two')
    await expect(f.spawn('old-nested', childCaller)).rejects.toThrow(/creation limit/)
    await f.spawn('fresh')
    expect(store.participants.list('team', 'work')).toHaveLength(3)
    const restored = createParticipantService({ store: new TeamStore(db.getAppDatabase()), getRuntime: () => f.runtime, maxMembersPerRequest: 2 })
    await restored.spawn(caller, { prompt: 'One remaining creation.' }, f.source)
    await expect(restored.spawn(caller, { name: 'one-too-many', prompt: 'Must not reset the budget.' }, f.source)).rejects.toThrow(/creation limit/)
  })

  it('invalidates an allocation awaiting publication before a group has dispatched, and returns its retained handle', async () => {
    let release!: () => void
    const published = new Promise<void>(resolve => { release = resolve })
    const f = fixture({ onCreated: () => published })
    const pending = f.spawn('waiting')
    const refused = expect(pending).rejects.toThrow(/identity is retained/)
    await vi.waitFor(() => expect(store.participants.list('team', 'work')).toHaveLength(1))
    await f.service.stopSource(sourceId)
    f.service.beginRequest(sourceId, 'request-two')
    release(); await refused
    expect(f.deliveries).toHaveLength(0)
    const member = store.participants.list('team', 'work')[0]
    expect(store.participants.getExecution('team', 'work', member.appId)?.stopped).toBe(true)
    const next = f.service.continueTarget(caller, member.appId)
    await f.bus.send({ ...caller, fromAppId: 'lead', to: member.appId, message: 'New instruction.', requestId: next })
    expect(f.deliveries).toHaveLength(1)
    expect(f.deliveries[0].deliveries[0].envelope.body).toBe('New instruction.')
  })

  it('rejects cancelled local work after reconstruction and keeps private participants outside federation', async () => {
    const f = fixture()
    const member = await f.spawn('worker')
    const id = store.participants.getExecution('team', 'work', member.appId)!.requestId!
    const stale = f.service.capture({ ...caller, callerAppId: member.appId, requestId: id })
    const report = f.service.reportGuard('team', 'work', id)
    await f.service.stopSource(sourceId)
    f.service.beginRequest(sourceId, 'request-two')
    const freshId = f.service.continueTarget(caller, member.appId)
    expect(() => stale()).toThrow(/stopped/)
    expect(report()).toBe(false)
    const restored = createParticipantService({ store: new TeamStore(db.getAppDatabase()), getRuntime: () => f.runtime })
    expect(restored.requestAllowed(id)).toBe(false)
    expect(restored.requestAllowed(freshId)).toBe(true)
    const admission = validateWakeAdmission({ officeId: 'team', outerOfficeId: 'team', correlationId: 'late', fromNode: 'owner', selfNodeId: 'owner', authorityNodeId: 'owner', store,
      request: { appId: member.appId, spaceId: 'space', conversationId: buildTeamSessionKey(member.appId, 'team', 'work'), message: 'Late network assignment.',
        teamContext: { teamId: 'team', epochId: 'work', fromAppId: 'lead', correlationId: 'late', wait: false, requestId: id } } })
    expect(admission).toEqual({ ok: false, reason: 'wake-metadata-pending', metadataPending: true })
  })

  it('cancels queued and returned unread work, then resumes only the explicit new assignment', async () => {
    const f = fixture()
    const member = await f.spawn('worker')
    const targetKey = buildTeamSessionKey(member.appId, 'team', 'work')
    const old = f.deliveries[0].deliveries
    await f.bus.send({ teamId: 'team', epochId: 'work', fromAppId: 'lead', to: member.appId, message: 'Old queued work.' })
    await f.service.stop(caller, member.appId)
    const next = f.service.continueTarget(caller, member.appId)
    f.bus.returnDeliveries(targetKey, old)
    await f.bus.send({ teamId: 'team', epochId: 'work', fromAppId: 'lead', to: member.appId, message: 'New work only.', requestId: next })
    expect(f.deliveries).toHaveLength(2)
    expect(f.deliveries[1].deliveries.map(delivery => delivery.envelope.body)).toEqual(['New work only.'])
  })

  it('does not close the lead running team_stop all, or renew the budget through a member resume', async () => {
    const f = fixture({ limit: 1 })
    const member = await f.spawn('worker')
    const leadCheck = f.service.capture(caller)
    await f.service.stop(caller, 'all')
    expect(f.stop.mock.calls.some(([input]) => input.appId === 'lead')).toBe(false)
    expect(() => leadCheck()).not.toThrow()
    const id = f.service.continueTarget(caller, member.appId)
    expect(f.service.adoptRequest({ ...caller, callerAppId: member.appId }, id, { appId: 'lead' })).toBe(id)
    await expect(f.service.spawn({ ...caller, callerAppId: member.appId, requestId: id }, { prompt: 'No extra quota.' }, f.source)).rejects.toThrow(/creation limit/)
  })

  it('refuses remote conditional stops before cancelling any local or remote assignment', async () => {
    const f = fixture()
    const local = await f.spawn('local')
    store.addMember({ teamId: 'team', appId: 'remote', memberName: 'remote', role: '', isLead: false,
      aiProvisioned: false, addedAt: 1, origin: 'remote', ownerNodeId: 'other-machine' })
    const remoteKey = buildTeamSessionKey('remote', 'team', 'work')
    store.requests.track(remoteKey, 'remote-assignment', { appId: 'lead' })
    const remoteFence = f.service.recipientFence({ teamId: 'team', epochId: 'work', appId: 'remote' })
    const localCheck = f.service.capture({ ...caller, callerAppId: local.appId })
    await expect(f.service.stop(caller, 'remote')).rejects.toMatchObject({ code: 'remote_stop_unsupported' })
    await expect(f.service.stop(caller, 'all')).rejects.toMatchObject({ code: 'remote_stop_unsupported' })
    expect(f.service.requestAllowed('remote-assignment')).toBe(true)
    expect(f.service.recipientFence({ teamId: 'team', epochId: 'work', appId: 'remote' })).toBe(remoteFence)
    expect(() => localCheck()).not.toThrow()
    expect(store.participants.getExecution('team', 'work', local.appId)?.stopped).not.toBe(true)
    expect(f.stop).not.toHaveBeenCalled()
    expect(await f.service.stop(caller, local.appId)).toEqual([{ member: local.appId, stopped: true, pending: false }])
  })

  it('a guest driving a lead cannot control owner work or remote members through its title', async () => {
    const f = fixture()
    const ownerWork = await f.spawn('owner')
    const guest = { ...caller, origin: 'guest' as const, requestId: 'guest-request' }
    await expect(f.service.stop(guest, ownerWork.appId)).rejects.toThrow(/may stop/)
    const helper = await f.service.spawn(guest, { prompt: 'Guest work.' }, f.source)
    await expect(f.service.stop(guest, helper.appId)).resolves.toHaveLength(1)
    expect(store.participants.getExecution('team', 'work', ownerWork.appId)?.stopped).not.toBe(true)
  })

  it('fences the first source allocation even when no collaboration group existed at stop time', async () => {
    const f = fixture()
    f.service.beginRequest('new-space-chat', 'first-request')
    const current = f.service.captureSource('new-space-chat')
    await f.service.stopSource('new-space-chat')
    f.service.beginRequest('new-space-chat', 'second-request')
    expect(() => current()).toThrow(/stopped/)
    expect(() => f.service.captureSource('new-space-chat')()).not.toThrow()
  })

  it('cancels executed and queued source requests together before accepting a later human request', async () => {
    const f = fixture()
    await f.spawn('first')
    f.service.beginRequest(sourceId, 'queued-request')
    await f.service.stopSource(sourceId)
    f.service.beginRequest(sourceId, 'resumed-request')
    f.service.sourceRequestId(sourceId)
    expect(f.service.requestAllowed('request-one/late-network-branch')).toBe(false)
    expect(f.service.requestAllowed('queued-request')).toBe(false)
    expect(f.service.requestAllowed('resumed-request')).toBe(true)
  })

  it('permits ordinary peer replies and lets a peer wake a stopped recipient as new work', async () => {
    const f = fixture()
    const member = await f.spawn('worker')
    const child = { ...caller, callerAppId: member.appId }
    expect(f.service.continueTarget(child, 'lead')).toMatch(/^request-one\//)
    expect(f.service.continueTarget(child, 'peer')).toMatch(/^request-one\//)
    f.service.markStopped({ ...caller, callerAppId: 'peer' })
    const next = f.service.continueTarget(child, 'peer')
    expect(next).toMatch(/^request-one\//)
    expect(f.service.adoptRequest({ ...caller, callerAppId: 'peer' }, next, { appId: member.appId })).toBe(next)
    expect(f.service.sourceState(buildTeamSessionKey('peer', 'team', 'work'))).toEqual({ requestId: next, stopped: false })
    expect(store.requests.assignment(buildTeamSessionKey('peer', 'team', 'work'))).toEqual({ requestId: next })
  })

  it('a member stop cancels its branch without cancelling a sibling sharing the same request budget', async () => {
    const f = fixture()
    const first = await f.spawn('first')
    const second = await f.spawn('second')
    const firstId = store.participants.getExecution('team', 'work', first.appId)!.requestId!
    const secondId = store.participants.getExecution('team', 'work', second.appId)!.requestId!
    f.service.adoptRequest({ ...caller, callerAppId: first.appId }, firstId)
    await f.service.stopSource(buildTeamSessionKey(first.appId, 'team', 'work'))
    expect(f.service.requestAllowed(firstId)).toBe(false)
    expect(f.service.requestAllowed(secondId)).toBe(true)
    expect(f.service.requestAllowed('request-one')).toBe(true)
  })

  it('a newer owner input revokes a prepared controller stop before interruption or unread-input withdrawal', async () => {
    const f = fixture()
    const member = await f.spawn('worker')
    const targetKey = buildTeamSessionKey(member.appId, 'team', 'work')
    const assignment = store.requests.current(targetKey)!
    await f.bus.send({ teamId: 'team', epochId: 'work', fromAppId: 'lead', to: member.appId, message: 'Old unread instruction.', requestId: assignment })
    const prepared = f.service.prepareControlledStop({ teamId: 'team', epochId: 'work', appId: member.appId }, { appId: 'lead', requestId: assignment })
    expect(prepared.isCurrent(member.appId)).toBe(true)
    f.service.beginRequest(targetKey, 'new-owner-input')
    await f.bus.send({ teamId: 'team', epochId: 'work', fromAppId: null, to: member.appId, message: 'New human instruction.', requestId: 'new-owner-input' })
    expect(prepared.isCurrent(member.appId)).toBe(false)
    const old = f.deliveries[0].deliveries[0]
    f.busy.delete(targetKey)
    f.bus.completeTurn({ sessionKey: targetKey, trigger: old.trigger, outcome: { kind: 'error', message: 'Old assignment ended.' } })
    await vi.waitFor(() => expect(f.deliveries).toHaveLength(2))
    expect(f.deliveries[1].deliveries.map(item => item.envelope.body)).toEqual(['New human instruction.'])
    await expect(f.service.stop(caller, member.appId)).rejects.toThrow(/currently control/)
    expect(f.service.requestAllowed('new-owner-input')).toBe(true)
  })

  it('sending another model assignment does not seize control from the current human turn', async () => {
    const f = fixture()
    const member = await f.spawn('worker')
    const targetKey = buildTeamSessionKey(member.appId, 'team', 'work')
    f.service.beginRequest(targetKey, 'owner-work')
    f.service.continueTarget(caller, member.appId)
    expect(store.requests.assignment(targetKey)).toEqual({ requestId: 'owner-work' })
    await expect(f.service.stop(caller, member.appId)).rejects.toThrow(/currently control/)
  })

  it('persists controller identity and refuses a forged or differently privileged stop', async () => {
    const f = fixture()
    const member = await f.spawn('worker')
    const target = { teamId: 'team', epochId: 'work', appId: member.appId }
    const id = store.requests.current(buildTeamSessionKey(member.appId, 'team', 'work'))!
    const restored = createParticipantService({ store: new TeamStore(db.getAppDatabase()), getRuntime: () => f.runtime })
    expect(() => restored.prepareControlledStop(target, { appId: 'peer', requestId: id })).toThrow(/no longer controlled/)
    expect(() => restored.prepareControlledStop(target, { appId: 'lead', requestId: id, origin: 'guest' })).toThrow(/no longer controlled/)
    expect(restored.prepareControlledStop(target, { appId: 'lead', requestId: id }).appIds).toEqual([member.appId])
  })

  it('does not persist unused source endpoints or ordinary user messages', async () => {
    const f = fixture()
    f.service.registerSource('ordinary')
    f.service.beginRequest('ordinary', 'ordinary-input')
    expect(f.service.hasSource('ordinary')).toBe(true)
    expect(store.requests.current('ordinary')).toBeNull()
    await f.service.stopSource('ordinary')
    expect(store.requests.current('ordinary')).toBeNull()
    expect(f.service.sourceState('ordinary').stopped).toBe(true)
  })

  it('accepts a coordinator reply without letting the child claim the source controller', async () => {
    const f = fixture()
    const coordinator = spaceCoordinatorAppId('conversation')
    store.insertTeam({ id: 'source-team', name: '', owningSpaceId: 'space', goal: '', leadAppId: coordinator,
      coordinatorConversationId: 'conversation', ephemeral: true, memberSourcing: 'manual', collabMode: 'free',
      escalationRouting: 'user', status: 'idle', currentEpochId: null, createdAt: 1, updatedAt: 1 })
    store.insertEpoch({ id: 'source-work', teamId: 'source-team', startedAt: 1, endedAt: null, endReason: null, summary: null, lifecycle: 'conversation' })
    store.addMember({ teamId: 'source-team', appId: coordinator, memberName: 'lead', role: '', isLead: true, aiProvisioned: false, addedAt: 1 })
    const lead = { teamId: 'source-team', epochId: 'source-work', callerAppId: coordinator }
    f.service.beginRequest('conversation', 'source-request')
    const member = await f.service.spawn(lead, { prompt: 'Research.' }, f.source)
    const child = { ...lead, callerAppId: member.appId }
    const reply = f.service.continueTarget(child, coordinator)
    expect(f.service.adoptRequest(lead, reply, { appId: member.appId })).toBe('source-request')
    expect(store.requests.assignment('conversation')).toEqual({ requestId: 'source-request' })
    expect(store.requests.assignment(buildTeamSessionKey(coordinator, 'source-team', 'source-work'))).toBeNull()
    await expect(f.service.stop(child, coordinator)).rejects.toThrow(/currently control/)
    await f.service.stopSource('conversation')
    f.service.beginRequest('conversation', 'source-request-two')
    await expect(f.service.spawn(lead, { name: 'fresh-researcher', prompt: 'Fresh research.' }, f.source)).resolves.toMatchObject({ isTemporary: true })
  })

  it('refuses an App identity collision before creating workspace directories', async () => {
    const f = fixture()
    const guarded = createParticipantService({ store, getRuntime: () => f.runtime, identityExists: () => true })
    await expect(guarded.spawn(caller, { prompt: 'Research.' }, f.source)).rejects.toThrow(/already in use/)
    expect(store.participants.list('team', 'work')).toEqual([])
    expect(await readdir(directory)).not.toContain('collaboration')
  })


  it('refuses an unsupported remote stop after assigning work without changing its controller', async () => {
    const f = fixture()
    store.addMember({ teamId: 'team', appId: 'remote', memberName: 'remote', role: '', isLead: false,
      aiProvisioned: false, addedAt: 1, ownerNodeId: 'other-node', origin: 'remote' })
    const assignment = f.service.continueTarget(caller, 'remote')
    await expect(f.service.stop(caller, 'remote')).rejects.toMatchObject({ code: 'remote_stop_unsupported' })
    expect(store.requests.assignment(buildTeamSessionKey('remote', 'team', 'work'))).toEqual({
      requestId: assignment, controller: { appId: 'lead' },
    })
    expect(f.service.requestAllowed(assignment)).toBe(true)
    expect(f.stop).not.toHaveBeenCalled()
  })


  it('does not swallow a second human stop while the first owner response is delayed', async () => {
    const f = fixture()
    await f.spawn('worker')
    const releases: Array<() => void> = []
    f.runtime.stopMemberTurn = vi.fn((_input: unknown) => new Promise<boolean>(resolve => { releases.push(() => resolve(true)) }))
    const first = f.service.stopSource(sourceId)
    f.service.beginRequest(sourceId, 'request-two')
    const second = f.service.stopSource(sourceId)
    expect(f.service.requestAllowed('request-two')).toBe(false)
    for (const release of releases) release()
    await Promise.all([first, second])
    expect(f.service.requestAllowed('request-one')).toBe(false)
  })


  it('stopping one assignment preserves its sibling report guard', async () => {
    const f = fixture()
    const left = await f.spawn('left')
    const right = await f.spawn('right')
    const leftToken = store.participants.getExecution('team', 'work', left.appId)!.requestId!
    const rightToken = store.participants.getExecution('team', 'work', right.appId)!.requestId!
    const leftReport = f.service.reportGuard('team', 'work', leftToken)
    const rightReport = f.service.reportGuard('team', 'work', rightToken)
    await f.service.stop(caller, left.appId)
    expect(leftReport()).toBe(false)
    expect(rightReport()).toBe(true)
    expect(f.runtime.discardReports).not.toHaveBeenCalled()
  })


  it('keeps a sibling reply on the receiver assignment and does not transfer its controller', async () => {
    const f = fixture()
    const left = await f.spawn('left')
    const right = await f.spawn('right')
    const leftCaller = { ...caller, callerAppId: left.appId }
    const rightCaller = { ...caller, callerAppId: right.appId }
    const rightKey = buildTeamSessionKey(right.appId, 'team', 'work')
    const previous = store.requests.assignment(rightKey)!
    const localReply = f.service.continueTarget(leftCaller, right.appId)
    expect(localReply.startsWith(`${store.participants.getExecution('team', 'work', left.appId)!.requestId}/`)).toBe(true)
    expect(f.service.adoptRequest(rightCaller, localReply, { appId: left.appId })).toBe(previous.requestId)
    const remoteReply = `${store.participants.getExecution('team', 'work', left.appId)!.requestId}/remote-reply`
    expect(f.service.adoptRequest(rightCaller, remoteReply, { appId: left.appId })).toBe(previous.requestId)
    expect(store.requests.assignment(rightKey)).toEqual(previous)
    await expect(f.service.stop(caller, right.appId)).resolves.toHaveLength(1)
  })


  it('guards a delayed source stop against a new owner assignment and leaves unrelated human work alone', async () => {
    const f = fixture()
    const member = await f.spawn('worker')
    const target = { teamId: 'team', epochId: 'work', appId: member.appId }
    const targetKey = buildTeamSessionKey(member.appId, 'team', 'work')
    const old = store.requests.current(targetKey)!
    const prepared = f.service.prepareSourceStop(target, old)
    f.service.beginRequest(targetKey, 'owner-independent')
    expect(prepared.isCurrent(member.appId)).toBe(false)
    expect(() => f.service.prepareSourceStop(target, old)).toThrow(/no longer controlled/)
    f.stop.mockClear()
    await f.service.stopSource(sourceId)
    expect(f.stop).not.toHaveBeenCalled()
    expect(f.service.requestAllowed('owner-independent')).toBe(true)
    expect(store.participants.getExecution('team', 'work', member.appId)?.stopped).toBe(false)
  })


  it('a stopped collaborator takes a fresh remote message as new work without reviving old deliveries', async () => {
    const f = fixture()
    const member = await f.spawn('worker')
    const targetCaller = { ...caller, callerAppId: member.appId }
    const previous = store.participants.getExecution('team', 'work', member.appId)!.requestId!
    f.service.markStopped(targetCaller)
    const fence = f.service.recipientFence({ teamId: 'team', epochId: 'work', appId: member.appId })
    expect(f.service.adoptRequest(targetCaller, previous, { appId: 'lead' })).toBe(false)
    expect(f.service.adoptRequest(targetCaller, 'fresh-remote/branch', { appId: 'peer' })).toBe('fresh-remote/branch')
    expect(store.requests.assignment(buildTeamSessionKey(member.appId, 'team', 'work'))).toEqual({ requestId: 'fresh-remote/branch', controller: { appId: 'lead' } })
    expect(store.participants.getExecution('team', 'work', member.appId)).toMatchObject({ requestId: 'fresh-remote/branch', stopped: false })
    expect(f.service.adoptRequest(targetCaller, previous, { appId: 'lead' })).toBe(false)
    expect(f.service.recipientFence({ teamId: 'team', epochId: 'work', appId: member.appId })).toBe(fence)
  })

})

describe('a stop ends the running work without locking the conversation', () => {
  const reviewerKey = buildTeamSessionKey('reviewer', 'team', 'work')
  const peer = { ...caller, callerAppId: 'peer' }
  const reviewer = { ...caller, callerAppId: 'reviewer' }
  const tester = { ...caller, callerAppId: 'tester' }

  /** The lead assigns the peer, the peer hands a review to the reviewer, then the lead stops the peer. */
  async function stoppedHandOff() {
    for (const appId of ['reviewer', 'tester']) {
      store.addMember({ teamId: 'team', appId, memberName: appId, role: appId, isLead: false, aiProvisioned: false, addedAt: 1 })
    }
    const f = fixture()
    const assignment = f.service.continueTarget(caller, 'peer')
    expect(f.service.adoptRequest(peer, assignment, { appId: 'lead' })).toBe(assignment)
    const review = f.service.continueTarget({ ...peer, requestId: assignment }, 'reviewer')
    expect(f.service.adoptRequest(reviewer, review, { appId: 'peer' })).toBe(review)
    expect(store.requests.assignment(reviewerKey)).toEqual({ requestId: review })
    await f.service.stop(caller, 'peer')
    expect(f.service.requestAllowed(review)).toBe(false)
    return { f, assignment, review }
  }

  it('lets the lead wake a member stopped in the middle of work a peer handed it', async () => {
    const { f } = await stoppedHandOff()
    const next = f.service.continueTarget(caller, 'reviewer')
    await f.bus.send({ teamId: 'team', epochId: 'work', fromAppId: 'lead', to: 'reviewer', message: 'Review it again.', requestId: next })
    expect(f.deliveries.at(-1)?.key).toBe(reviewerKey)
    expect(f.service.adoptRequest(reviewer, next, { appId: 'lead' })).toBe(next)
    expect(store.requests.assignment(reviewerKey)).toEqual({ requestId: next, controller: { appId: 'lead' } })
    expect(() => f.service.capture({ ...reviewer, requestId: next })()).not.toThrow()
  })

  it('lets any teammate wake that member, without making the teammate its controller', async () => {
    const { f } = await stoppedHandOff()
    const next = f.service.continueTarget(tester, 'reviewer')
    await f.bus.send({ teamId: 'team', epochId: 'work', fromAppId: 'tester', to: 'reviewer', message: 'Please review the fix.', requestId: next })
    expect(f.deliveries.at(-1)?.key).toBe(reviewerKey)
    expect(f.service.adoptRequest(reviewer, next, { appId: 'tester' })).toBe(next)
    expect(store.requests.assignment(reviewerKey)).toEqual({ requestId: next })
    expect(() => f.service.capture({ ...reviewer, requestId: next })()).not.toThrow()
    await expect(f.service.stop(tester, 'reviewer')).rejects.toMatchObject({ code: 'stop_forbidden' })
  })

  it('reports a member as stopped from the stop until its next work starts, before and after a restart', async () => {
    store.addMember({ teamId: 'team', appId: 'tester', memberName: 'tester', role: 'tester', isLead: false, aiProvisioned: false, addedAt: 1 })
    const f = fixture()
    const target = { teamId: 'team', epochId: 'work', appId: 'peer' }
    const assignment = f.service.continueTarget(caller, 'peer')
    expect(f.service.adoptRequest(peer, assignment, { appId: 'lead' })).toBe(assignment)
    expect(f.service.isWorkStopped(target)).toBe(false)
    await f.service.stop(caller, 'peer')
    expect(f.service.isWorkStopped(target)).toBe(true)
    const next = f.service.continueTarget(tester, 'peer')
    expect(f.service.isWorkStopped(target)).toBe(true)
    expect(f.service.adoptRequest(peer, next, { appId: 'tester' })).toBe(next)
    expect(f.service.isWorkStopped(target)).toBe(false)
    await f.service.stop(caller, 'peer')
    const restored = createParticipantService({ store: new TeamStore(db.getAppDatabase()), getRuntime: () => f.runtime })
    expect(restored.isWorkStopped(target)).toBe(true)
    restored.beginWake(target)
    expect(restored.isWorkStopped(target)).toBe(false)
  })

  it('keeps a stop that is still being applied aimed at the turn it ends when a teammate messages the member', async () => {
    store.addMember({ teamId: 'team', appId: 'tester', memberName: 'tester', role: 'tester', isLead: false, aiProvisioned: false, addedAt: 1 })
    const f = fixture()
    const member = await f.spawn('worker')
    const target = { teamId: 'team', epochId: 'work', appId: member.appId }
    const running = store.requests.current(buildTeamSessionKey(member.appId, 'team', 'work'))!
    const prepared = f.service.prepareControlledStop(target, { appId: 'lead', requestId: running })
    const next = f.service.continueTarget(tester, member.appId)
    expect(prepared.isCurrent(member.appId)).toBe(true)
    await f.bus.send({ teamId: 'team', epochId: 'work', fromAppId: 'tester', to: member.appId, message: 'New request.', requestId: next })
    expect(prepared.isCurrent(member.appId)).toBe(true)
    expect(f.service.adoptRequest({ ...caller, callerAppId: member.appId }, next, { appId: 'tester' })).toBe(next)
    expect(prepared.isCurrent(member.appId)).toBe(false)
  })

  it('still discards what the stopped work had in flight, before and after the member wakes again', async () => {
    const { f, assignment, review } = await stoppedHandOff()
    expect(f.service.adoptRequest(reviewer, review, { appId: 'peer' })).toBe(false)
    expect(f.service.adoptRequest(reviewer, `${review}/late-reply`, { appId: 'peer' })).toBe(false)
    expect(() => f.service.continueTarget({ ...peer, requestId: assignment }, 'reviewer')).toThrow(/stopped/)
    const next = f.service.continueTarget(tester, 'reviewer')
    expect(f.service.adoptRequest(reviewer, next, { appId: 'tester' })).toBe(next)
    expect(f.service.adoptRequest(reviewer, review, { appId: 'peer' })).toBe(false)
    expect(f.service.adoptRequest(reviewer, `${review}/late-reply`, { appId: 'peer' })).toBe(false)
  })

  it('refuses a late reply to stopped work even when the stop could not cancel its request', async () => {
    store.addMember({ teamId: 'team', appId: 'reviewer', memberName: 'reviewer', role: 'reviewer', isLead: false, aiProvisioned: false, addedAt: 1 })
    const f = fixture()
    store.requests.begin(reviewerKey, 'owner-work')
    const restored = createParticipantService({ store: new TeamStore(db.getAppDatabase()), getRuntime: () => f.runtime })
    await restored.stopSource(reviewerKey)
    expect(restored.requestAllowed('owner-work')).toBe(true)
    expect(restored.adoptRequest(reviewer, 'owner-work/late-reply', { appId: 'peer' })).toBe(false)
    expect(restored.adoptRequest(reviewer, 'owner-work', { appId: 'lead' })).toBe(false)
    expect(restored.adoptRequest(reviewer, 'new-work/branch', { appId: 'peer' })).toBe('new-work/branch')
  })

  it('starts new work when a check wakes a lead whose conversation a person stopped', async () => {
    const f = fixture()
    const member = await f.spawn('worker')
    const killed = f.service.capture(caller)
    await f.service.stopSource(sourceId)
    expect(() => f.service.capture(caller)).toThrow(/stopped/)
    f.service.beginWake({ teamId: 'team', epochId: 'work', appId: 'lead' })
    expect(() => killed()).toThrow(/stopped/)
    expect(() => f.service.capture(caller)()).not.toThrow()
    const next = f.service.continueTarget(caller, member.appId)
    expect(f.service.requestAllowed(next)).toBe(true)
    await f.bus.send({ teamId: 'team', epochId: 'work', fromAppId: 'lead', to: member.appId, message: 'Pick up the next item.', requestId: next })
    expect(f.deliveries.at(-1)?.deliveries[0].envelope.body).toBe('Pick up the next item.')
  })

  it('starts new work when a check wakes a member whose stopped work outlived a restart', async () => {
    store.addMember({ teamId: 'team', appId: 'reviewer', memberName: 'reviewer', role: 'reviewer', isLead: false, aiProvisioned: false, addedAt: 1 })
    const f = fixture()
    const assignment = f.service.continueTarget(caller, 'reviewer')
    expect(f.service.adoptRequest(reviewer, assignment, { appId: 'lead' })).toBe(assignment)
    await f.service.stop(caller, 'reviewer')
    const restored = createParticipantService({ store: new TeamStore(db.getAppDatabase()), getRuntime: () => f.runtime })
    expect(() => restored.capture(reviewer)).toThrow(/stopped/)
    restored.beginWake({ teamId: 'team', epochId: 'work', appId: 'reviewer' })
    expect(() => restored.capture(reviewer)()).not.toThrow()
    expect(restored.requestAllowed(assignment)).toBe(false)
  })

  it('leaves running work alone when a check wakes a conversation that was never stopped', async () => {
    const f = fixture()
    await f.spawn('worker')
    const running = f.service.capture(caller)
    const before = f.service.requestId(caller)
    f.service.beginWake({ teamId: 'team', epochId: 'work', appId: 'lead' })
    expect(f.service.requestId(caller)).toBe(before)
    expect(() => running()).not.toThrow()
  })

  it('starts new work when a check wakes a lead that a person stopped before a restart', async () => {
    const f = fixture()
    await f.service.stopSource(sourceId)
    const restored = createParticipantService({ store: new TeamStore(db.getAppDatabase()), getRuntime: () => f.runtime })
    expect(() => restored.capture(caller)).toThrow(/stopped/)
    restored.beginWake({ teamId: 'team', epochId: 'work', appId: 'lead' })
    expect(() => restored.capture(caller)()).not.toThrow()
    expect(restored.requestAllowed('request-one')).toBe(false)
  })

  it.each(['a teammate', 'a check'] as const)('releases the private collaboration of a member that %s wakes after a stop', async (waker) => {
    const peerKey = buildTeamSessionKey('peer', 'team', 'work')
    const privateLead = spaceCoordinatorAppId(peerKey)
    store.insertTeam({ ...store.getTeamById('team')!, id: 'private', name: 'Private', leadAppId: privateLead, ephemeral: true, coordinatorConversationId: peerKey })
    store.insertEpoch({ ...store.getEpochById('work')!, id: 'private-work', teamId: 'private' })
    store.addMember({ teamId: 'private', appId: privateLead, memberName: 'lead', role: '', isLead: true, isSystemCoordinator: true, aiProvisioned: false, addedAt: 1 })
    const coordinator = { teamId: 'private', epochId: 'private-work', callerAppId: privateLead }
    const f = fixture()
    const assignment = f.service.continueTarget(caller, 'peer')
    expect(f.service.adoptRequest(peer, assignment, { appId: 'lead' })).toBe(assignment)
    expect(() => f.service.capture(coordinator)()).not.toThrow()
    await f.service.stop(caller, 'peer')
    expect(() => f.service.capture(coordinator)).toThrow(/stopped/)
    if (waker === 'a teammate') {
      store.addMember({ teamId: 'team', appId: 'tester', memberName: 'tester', role: 'tester', isLead: false, aiProvisioned: false, addedAt: 1 })
      const next = f.service.continueTarget(tester, 'peer')
      expect(f.service.adoptRequest(peer, next, { appId: 'tester' })).toBe(next)
    } else f.service.beginWake({ teamId: 'team', epochId: 'work', appId: 'peer' })
    expect(() => f.service.capture(coordinator)()).not.toThrow()
  })

  it('keeps the lead able to stop a member it assigned after a teammate woke it from a stop', async () => {
    store.addMember({ teamId: 'team', appId: 'tester', memberName: 'tester', role: 'tester', isLead: false, aiProvisioned: false, addedAt: 1 })
    const f = fixture()
    const assignment = f.service.continueTarget(caller, 'peer')
    expect(f.service.adoptRequest(peer, assignment, { appId: 'lead' })).toBe(assignment)
    await f.service.stop(caller, 'peer')
    const next = f.service.continueTarget(tester, 'peer')
    expect(f.service.adoptRequest(peer, next, { appId: 'tester' })).toBe(next)
    expect(store.requests.assignment(buildTeamSessionKey('peer', 'team', 'work'))).toEqual({ requestId: next, controller: { appId: 'lead' } })
    await expect(f.service.stop(tester, 'peer')).rejects.toMatchObject({ code: 'stop_forbidden' })
    await expect(f.service.stop(caller, 'peer')).resolves.toHaveLength(1)
    expect(f.service.requestAllowed(next)).toBe(false)
  })

  it('lets a person stop a space helper that a check woke after an earlier stop', async () => {
    const f = spaceFixture()
    const helper = await f.spawn('helper')
    await f.service.stop(spaceCaller, helper.appId)
    f.service.beginWake({ teamId: spaceCaller.teamId, epochId: spaceCaller.epochId, appId: helper.appId })
    const renewed = f.service.requestId({ ...spaceCaller, callerAppId: helper.appId })
    expect(f.service.requestAllowed(renewed)).toBe(true)
    f.stop.mockClear()
    await f.service.stopSource(spaceConversation)
    expect(f.service.requestAllowed(renewed)).toBe(false)
    expect(f.stop.mock.calls.map(([input]) => input.appId)).toEqual([helper.appId])
  })

  it.each(['its own helper', 'a helper of its helper'] as const)('lets a person stopping the lead also stop %s that a check woke after an earlier stop', async (depth) => {
    const f = fixture()
    const first = await f.spawn('first')
    const firstCaller = { ...caller, callerAppId: first.appId }
    const helper = depth === 'its own helper' ? first
      : await f.service.spawn({ ...firstCaller, requestId: f.service.requestId(firstCaller) }, { name: 'nested', prompt: 'Nested work.' }, f.source)
    const parentCaller = depth === 'its own helper' ? caller : { ...firstCaller, requestId: f.service.requestId(firstCaller) }
    await f.service.stop(parentCaller, helper.appId)
    f.service.beginWake({ teamId: 'team', epochId: 'work', appId: helper.appId })
    const renewed = f.service.requestId({ ...caller, callerAppId: helper.appId })
    expect(f.service.requestAllowed(renewed)).toBe(true)
    f.stop.mockClear()
    await f.service.stopSource(sourceId)
    expect(f.service.requestAllowed(renewed)).toBe(false)
    expect(f.stop.mock.calls.map(([input]) => input.appId)).toContain(helper.appId)
  })

  it('records the lead’s new assignment for a remote member that a stop of the lead’s work had marked', async () => {
    store.addMember({ teamId: 'team', appId: 'remote', memberName: 'remote', role: '', isLead: false,
      aiProvisioned: false, addedAt: 1, origin: 'remote', ownerNodeId: 'other-machine' })
    const remoteKey = buildTeamSessionKey('remote', 'team', 'work')
    const f = fixture()
    f.service.continueTarget(caller, 'remote')
    await f.service.stopSource(sourceId)
    expect(f.service.sourceState(remoteKey).stopped).toBe(true)
    f.service.beginRequest(sourceId, 'request-two')
    const next = f.service.continueTarget(caller, 'remote')
    expect(store.requests.assignment(remoteKey)).toEqual({ requestId: next, controller: { appId: 'lead' } })
    expect(f.service.sourceState(remoteKey).stopped).toBe(false)
  })
})
