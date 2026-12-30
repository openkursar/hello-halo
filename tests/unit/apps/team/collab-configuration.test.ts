import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { buildTeamSessionKey } from '../../../../src/shared/apps/im-keys'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import { migrations as teamMigrations } from '../../../../src/main/apps/team/migrations'
import { migrations as managerMigrations } from '../../../../src/main/apps/manager/migrations'
import { TeamStore } from '../../../../src/main/apps/team/store'
import { AppManagerStore } from '../../../../src/main/apps/manager/store'
import { createAppManagerService } from '../../../../src/main/apps/manager/service'
import { createTeamService } from '../../../../src/main/apps/team/service'
import { createMessageBus } from '@hello-halo/agent-sdk/collaboration'
import { createWorkMembership } from '../../../../src/main/apps/runtime/team/membership'
import type { ParticipantSource } from '../../../../src/main/apps/team/participant-service'

vi.mock('../../../../src/main/http/websocket', () => ({ broadcastToAll: vi.fn() }))
vi.mock('../../../../src/main/foundation/window.service', () => ({ sendToRenderer: vi.fn() }))

let f: ReturnType<typeof fixture>
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'halo-save-collaboration-'))
  const database = createDatabaseManager(join(directory, 'state.db')), db = database.getAppDatabase()
  database.runMigrations(db, 'app_manager', managerMigrations)
  database.runMigrations(db, 'app_team', teamMigrations)
  const store = new TeamStore(db)
  const appManager = createAppManagerService({ store: new AppManagerStore(db), getSpacePath: () => directory,
    getAppDataPath: id => join(directory, 'apps', id), getGlobalAppDir: () => join(directory, 'global') })
  const runtime = {
    bus: createMessageBus({ store: createWorkMembership(store), hooks: { isBusy: () => false, wakeTarget: async () => {} } }),
    getObservableStatus: () => 'idle', getMemberStatus: () => 'idle', getMemberBusy: () => [],
    checks: { viewForTeam: () => [], cancelById: vi.fn() },
    sealEpoch: vi.fn(async () => {}), stopMemberTurn: vi.fn(async () => true),
    teamFolders: { remove: vi.fn(async () => {}) },
    ensureConversationEpoch(teamId: string, chatKey: string) {
      const old = store.getOpenConversationEpoch(teamId, chatKey)
      if (old) return old
      const epoch = { id: randomUUID(), teamId, chatKey, lifecycle: 'conversation' as const,
        startedAt: Date.now(), endedAt: null, endReason: null, summary: null }
      store.insertEpoch(epoch); return epoch
    },
  }
  const deps = { store, appManager, getRuntime: () => runtime as never,
    spaces: { spaceExists: () => true, createMemberSpace: ({ owningSpaceId }: { owningSpaceId: string }) => owningSpaceId },
    listArtifacts: async () => [], proposeMembersFromGoal: async () => [] }
  const service = createTeamService(deps)
  const source: ParticipantSource = { modelSelection: { modelSourceId: 'source', modelId: 'model' }, engineId: 'halo',
    environment: { spaceId: 'space', spacePath: directory, workDir: directory, memoryDir: join(directory, 'private') },
    permissions: { granted: ['ai-browser'], denied: ['email'] } }
  return { directory, database, db, store, appManager, runtime, deps, service, source }
}
beforeEach(() => { f = fixture() })
afterEach(() => { vi.restoreAllMocks(); f.database.closeAll(); rmSync(f.directory, { recursive: true, force: true }) })
async function sourceWork() {
  const work = await f.service.ensureCollaboration({ owningSpaceId: 'space', conversationId: 'original-chat', title: 'Research' })
  f.service.participants.beginRequest('original-chat', 'original-request')
  const caller = { teamId: work.team.id, epochId: work.epochId, callerAppId: work.team.leadAppId! }
  const first = await f.service.participants.spawn(caller, { name: 'Reviewer', prompt: 'PRIVATE ASSIGNMENT: inspect original.md, not a saved persona.' }, f.source)
  const second = await f.service.participants.spawn(caller, { name: 'Tester', prompt: 'PRIVATE ASSIGNMENT: run initial tests.' }, f.source)
  return { ...work, caller, members: [first, second] }
}

describe('team identity ownership', () => {
  async function retired(name: string) {
    const id = await f.appManager.install('space', { spec_version: '1', name, version: '1', author: 'Fixture',
      description: 'Fixture', type: 'automation', system_prompt: 'Old persona' }, { preference: 'original' })
    await f.appManager.uninstall(id)
    return f.appManager.getApp(id)!
  }

  it.each([
    ['worker registration', 'INSERT ON team_members WHEN NEW.is_lead = 0'],
    ['lead assignment', 'UPDATE OF lead_app_id ON teams'],
    ['lead registration', 'INSERT ON team_members WHEN NEW.is_lead = 1'],
  ])('rolls back unregistered people when %s fails repeatedly', async (_stage, event) => {
    const worker = await retired('Research · Reviewer')
    const lead = await retired('Research Lead')
    const create = () => f.service.createTeam({
      name: 'Research', goal: 'Review', owningSpaceId: 'space',
      memberSourcing: 'ai', collabMode: 'structured', escalationRouting: 'user', members: [],
    }, [{ memberName: 'Reviewer', role: 'Review', responsibility: 'Check findings' }])
    f.db.exec(`CREATE TEMP TRIGGER reject_write BEFORE ${event} BEGIN SELECT RAISE(ABORT, 'registration failed'); END`)
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(create()).rejects.toThrow('registration failed')
      expect(f.store.listTeams()).toHaveLength(0)
      expect(f.appManager.listApps()).toHaveLength(2)
    }
    f.db.exec('DROP TRIGGER reject_write')
    const team = await create()
    await f.service.dissolveTeam(team.id)
    expect(f.appManager.listApps()).toHaveLength(2)
    expect(f.appManager.getApp(worker.id)).toEqual(worker)
    expect(f.appManager.getApp(lead.id)).toEqual(lead)
  })

  it('removes only the new worker and lead and leaves the original available for reinstall', async () => {
    const old = await retired('Research · Reviewer')
    const lead = await retired('Research Lead')
    const memory = join(f.appManager.getAppWorkDir(old.id), 'memory', 'notes.md')
    writeFileSync(memory, 'Original notes')
    const neighbor = await f.appManager.install('space', { ...old.spec, name: 'Research · Reviewer 2' })
    const team = await f.service.createTeam({
      name: 'Research', goal: 'Review', owningSpaceId: 'space',
      memberSourcing: 'ai', collabMode: 'structured', escalationRouting: 'user', members: [],
    }, [{ memberName: 'Reviewer', role: 'Review', responsibility: 'Check findings' }])
    const worker = f.store.listMembersByTeam(team.id).find(member => !member.isLead)!
    expect(f.appManager.getApp(worker.appId)).toMatchObject({ specId: 'Research · Reviewer 3', spec: { name: 'Research · Reviewer 3' } })
    expect(f.appManager.getApp(team.leadAppId!)?.spec.name).toBe('Research Lead 2')
    expect(readdirSync(join(f.appManager.getAppWorkDir(worker.appId), 'memory'))).toEqual([])
    await f.service.removeMember(team.id, worker.appId)
    expect(f.appManager.getApp(worker.appId)).toBeNull()
    await f.service.dissolveTeam(team.id)
    expect(f.appManager.getApp(team.leadAppId!)).toBeNull()
    expect(f.appManager.getApp(neighbor)?.status).toBe('active')
    expect(f.appManager.getApp(lead.id)).toEqual(lead)
    expect(f.appManager.getApp(old.id)).toEqual(old)
    expect(await f.appManager.install('space', old.spec)).toBe(old.id)
    expect(readFileSync(memory, 'utf8')).toBe('Original notes')
  })

  it('keeps a retired identity even when the name was absent from the save preview', async () => {
    const work = await sourceWork()
    const old = await retired(`Research · ${work.members[0].memberName}`)
    vi.spyOn(f.appManager, 'listApps').mockReturnValueOnce([])
    const saved = await f.service.saveCollab(work.team.id)
    const members = f.store.listMembersByTeam(saved.id)
    expect(members.some(member => member.appId === old.id)).toBe(false)
    await f.service.dissolveTeam(saved.id)
    for (const member of members) expect(f.appManager.getApp(member.appId)).toBeNull()
    expect(f.appManager.getApp(old.id)).toEqual(old)
  })

  it('leaves no extra leads after repeated repair failures and a retry', async () => {
    const { team } = await f.service.ensureCollaboration({ owningSpaceId: 'space', conversationId: 'original-chat', title: 'Research' })
    f.store.clearEphemeral(team.id)
    const old = await retired(`${team.name} Lead`)
    const coordinator = vi.spyOn(f.store, 'setCoordinatorConversation')
    for (let attempt = 0; attempt < 2; attempt++) {
      coordinator.mockImplementationOnce(() => { throw new Error('repair failed') })
      await expect(f.service.prepareTeam(team.id)).rejects.toThrow('repair failed')
      expect(f.appManager.listApps()).toEqual([old])
    }
    await f.service.prepareTeam(team.id)
    const id = f.store.getTeamById(team.id)!.leadAppId!
    expect(f.appManager.getApp(id)?.spec.name).toBe(`${team.name} Lead 2`)
    expect(f.appManager.getApp(old.id)).toEqual(old)
  })
})

describe('saving scoped collaboration configuration', () => {
  it('exposes a member-private scope to its local owner but never saves it as an explicit team', async () => {
    const parent = await sourceWork()
    const conversationId = buildTeamSessionKey(parent.members[0].appId, parent.team.id, parent.epochId)
    const work = await f.service.ensureCollaboration({ owningSpaceId: 'space', conversationId, title: 'Internal inspection' })
    expect(f.service.getCollaborationScope(conversationId)?.team.id).toBe(work.team.id)
    expect(f.service.getCollabForConversation(conversationId)?.teamId).toBe(work.team.id)
    await expect(f.service.saveCollab(work.team.id)).rejects.toThrow('internal assistants')
    expect(f.appManager.listApps()).toEqual([])
  })
  it('creates new installed identities, preserves source work and copies no history, memory or current assignment', async () => {
    const work = await sourceWork()
    const original = f.store.participants.getExecution(work.team.id, work.epochId, work.members[0].appId)!
    writeFileSync(join(original.environment.memoryDir, 'private-memory.txt'), 'PRIVATE MEMORY')
    f.store.insertFinding({ id: 'original-finding', teamId: work.team.id, epochId: work.epochId, authorAppId: work.members[0].appId, body: 'PRIVATE RESULT', ref: null, createdAt: 1 })
    const saved = await f.service.saveCollab(work.team.id)
    const members = f.store.listMembersByTeam(saved.id)
    expect(members).toHaveLength(3)
    expect(members.every(member => !work.members.some(original => original.appId === member.appId))).toBe(true)
    for (const member of members.filter(member => !member.isLead)) {
      const app = f.appManager.getApp(member.appId)!
      expect(app.userOverrides).toMatchObject({ engineId: 'halo', modelSourceId: 'source', modelId: 'model', memory: { enabled: false }, spaceMemoryAccess: false })
      expect(app.permissions).toEqual({ granted: ['ai-browser'], denied: ['email'] })
      if (app.spec.type !== 'automation') throw new Error('Expected an installed digital human')
      expect(app.spec.system_prompt).not.toContain('PRIVATE ASSIGNMENT')
      expect(readdirSync(join(f.appManager.getAppWorkDir(member.appId), 'memory'))).toEqual([])
    }
    expect(f.appManager.getApp(saved.leadAppId!)?.userOverrides).toMatchObject({ engineId: 'halo', modelSourceId: 'source', modelId: 'model' })
    expect(f.store.listEpochsByTeam(saved.id)).toEqual([])
    expect(f.store.listFindingsByTeam(saved.id)).toEqual([])
    expect(f.store.participants.list(work.team.id, work.epochId)).toHaveLength(2)
    expect(readFileSync(join(original.environment.memoryDir, 'private-memory.txt'), 'utf8')).toBe('PRIVATE MEMORY')
    expect(f.store.getTeamById(work.team.id)).toMatchObject({ ephemeral: true, coordinatorConversationId: 'original-chat', savedTeamId: saved.id })
    expect(f.store.getEpochById(work.epochId)?.endedAt).toBeNull()
  })

  it('reads only the coordinator-bound work, coalesces concurrent saves and reuses the link after service reconstruction', async () => {
    const work = await sourceWork()
    f.store.insertEpoch({ id: 'unrelated', teamId: work.team.id, startedAt: 2, endedAt: null, endReason: null, summary: null, lifecycle: 'conversation', chatKey: 'other' })
    f.store.participants.insert({ ...work.members[0], appId: 'foreign-work-member', epochId: 'unrelated' }, {
      ...f.store.participants.getExecution(work.team.id, work.epochId, work.members[0].appId)!, prompt: 'Wrong scope',
    })
    f.store.updateTeamCurrentEpoch(work.team.id, 'unrelated')
    const first = f.service.saveCollab(work.team.id)
    expect(f.service.saveCollab(work.team.id)).toBe(first)
    const saved = await first
    expect(f.store.listMembersByTeam(saved.id)).toHaveLength(3)
    const restored = createTeamService(f.deps)
    expect((await restored.saveCollab(work.team.id)).id).toBe(saved.id)
    expect(f.appManager.listApps()).toHaveLength(3)
  })

  it.each(['profile', 'link'])('rolls back new installations on %s failure and permits a clean retry', async stage => {
    const work = await sourceWork()
    if (stage === 'profile') vi.spyOn(f.appManager, 'updateOverrides').mockImplementationOnce(() => { throw new Error('save failed') })
    else vi.spyOn(f.store, 'attachSavedTeam').mockImplementationOnce(() => { throw new Error('save failed') })
    await expect(f.service.saveCollab(work.team.id)).rejects.toThrow('save failed')
    expect(f.appManager.listApps()).toEqual([])
    expect(f.store.listTeams()).toHaveLength(1)
    expect(f.store.participants.list(work.team.id, work.epochId)).toHaveLength(2)
    expect(f.store.getEpochById(work.epochId)?.endedAt).toBeNull()
    await expect(f.service.saveCollab(work.team.id)).resolves.toMatchObject({ ephemeral: false })
    expect(f.appManager.listApps()).toHaveLength(3)
  })

  it('does not resurrect a same-name uninstalled person or reuse their private data', async () => {
    const work = await sourceWork()
    const oldId = await f.appManager.install('space', { spec_version: '1', name: `Research · ${work.members[0].memberName}`,
      version: '1', author: 'Fixture', description: 'Fixture', type: 'automation', system_prompt: 'Old persona' }, {})
    await f.appManager.uninstall(oldId)
    const saved = await f.service.saveCollab(work.team.id)
    expect(f.store.listMembersByTeam(saved.id).some(member => member.appId === oldId)).toBe(false)
    expect(f.appManager.getApp(oldId)?.status).toBe('uninstalled')
  })

  it('preserves current source denials instead of granting permissions revoked since creation', async () => {
    const parent = await f.appManager.install('space', { spec_version: '1', name: 'Source', version: '1', author: 'Fixture', description: 'Fixture', type: 'automation', system_prompt: 'Source' }, {})
    f.appManager.grantPermission(parent, 'ai-browser')
    f.source.sourceAppId = parent
    const work = await sourceWork()
    f.appManager.revokePermission(parent, 'ai-browser')
    const saved = await f.service.saveCollab(work.team.id)
    for (const member of f.store.listMembersByTeam(saved.id).filter(member => !member.isLead)) {
      expect(f.appManager.getApp(member.appId)?.permissions).toEqual({ granted: [], denied: ['email', 'ai-browser'] })
    }
  })
})
