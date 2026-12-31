/**
 * Unit tests for apps/team service (lifecycle + orchestration)
 *
 * Covers the service layer over a REAL in-memory TeamStore, with the App
 * Manager, the team runtime, and the space/artifact helpers mocked:
 *   - createTeam manual: attaches existing apps, provisions a lead, default
 *     structured edges (lead→member sync)
 *   - createTeam AI: caps the confirmed proposal at AI_MEMBER_HARD_LIMIT,
 *     installs member apps with aiProvisioned=true in the owning space
 *   - dissolve orphan cleanup: AI members + provisioned lead removed, manual
 *     members kept (and apps referenced by another team kept)
 *   - collabMode switch clears / regenerates edges
 *   - run/pause delegate to runtime.startEpoch / sealEpoch
 *   - every mutation emits team:updated on both transports
 *
 * The event emitters are mocked so emissions can be asserted without Electron.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const { broadcastToAll, sendToRenderer } = vi.hoisted(() => ({
  broadcastToAll: vi.fn(),
  sendToRenderer: vi.fn(),
}))
vi.mock('../../../../src/main/http/websocket', () => ({ broadcastToAll }))
vi.mock('../../../../src/main/foundation/window.service', () => ({ sendToRenderer }))

import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../src/main/platform/store/types'
import { TeamStore } from '../../../../src/main/apps/team/store'
import { MIGRATION_NAMESPACE, migrations } from '../../../../src/main/apps/team/migrations'
import { createTeamService, parseProposedMembers } from '../../../../src/main/apps/team/service'
import type { TeamServiceDeps } from '../../../../src/main/apps/team/service'
import { AI_MEMBER_HARD_LIMIT, spaceCoordinatorAppId } from '../../../../src/shared/apps/team-types'
import type {
  CreateTeamInput,
  ProposedMember,
  TeamEpoch,
} from '../../../../src/shared/apps/team-types'

const SPACE_A = 'space-a'

// ============================================
// Mock App Manager
// ============================================

interface FakeApp {
  id: string
  spaceId: string | null
  /** Kept whole (not just the name) so tests can assert what was provisioned. */
  spec: { name: string; system_prompt?: string }
}

function makeAppManager() {
  const apps = new Map<string, FakeApp>()
  let counter = 0

  const install = vi.fn(async (spaceId: string | null, spec: FakeApp['spec']) => {
    const id = `app-${++counter}`
    apps.set(id, { id, spaceId, spec: { ...spec } })
    return id
  })
  const getApp = vi.fn((appId: string) => apps.get(appId) ?? null)
  const uninstall = vi.fn(async () => {})
  const deleteApp = vi.fn(async (appId: string) => {
    apps.delete(appId)
  })

  // Pre-seed a couple of "existing" apps for manual membership.
  apps.set('existing-1', { id: 'existing-1', spaceId: SPACE_A, spec: { name: 'Researcher' } })
  apps.set('existing-2', { id: 'existing-2', spaceId: SPACE_A, spec: { name: 'Tester' } })

  const listApps = vi.fn(({ spaceId }: { spaceId?: string } = {}) => [...apps.values()].filter(app => spaceId === undefined || app.spaceId === spaceId))

  return { apps, install, getApp, uninstall, deleteApp, listApps, listAppLocations: (spaceId?: string) => listApps({ spaceId }) }
}

// ============================================
// Mock Runtime
// ============================================

function makeRuntime(store: TeamStore) {
  let epochCounter = 0
  const startEpoch = vi.fn(async (teamId: string): Promise<TeamEpoch> => {
    return {
      id: `epoch-${++epochCounter}`,
      teamId,
      startedAt: Date.now(),
      endedAt: null,
      endReason: null,
      summary: null,
    lifecycle: 'run',
    chatKey: null,
    }
  })
  const sealEpoch = vi.fn(async () => {})
  const blackboard = {
    postTask: vi.fn(),
    updateTask: vi.fn(),
    postFinding: vi.fn(),
    readBoard: vi.fn(() => ({ tasks: [], findings: [], roster: [] })),
  }
  return {
    bus: { cancelSession: vi.fn(), continueSession: vi.fn() } as never,
    stopMemberTurn: vi.fn(async () => false),
    isMemberReachable: vi.fn((_appId: string, _teamId: string) => true),
    isMemberStopReachable: vi.fn((_appId: string, _teamId: string) => true),
    closeEpochResources: vi.fn(async (_teamId: string, _epochId: string) => {}),
    sealConversationEpoch: vi.fn(async (_teamId: string, _epochId: string, _reason?: string) => {}),
    blackboard,
    checks: { viewForTeam: () => [], cancelById: vi.fn() } as never,
    startEpoch,
    sealEpoch,
    captureReport: vi.fn(),
    buildPromptContext: vi.fn(),
    // No live sessions in these tests, so the office reads exactly as stored and
    // every member reads idle. Individual tests override to simulate a live turn.
    getObservableStatus: vi.fn((teamId: string) => store.getTeamById(teamId)?.status ?? 'idle'),
    getMemberStatus: vi.fn((_appId: string): 'idle' | 'working' | 'waiting_user' | 'error' => 'idle'),
  teamFolders: {
    forMember: () => null,
    sharedDir: (teamId: string, epochId: string) => `/halo/team-work/${teamId}/${epochId}`,
    remove: vi.fn(async () => {}),
    prune: vi.fn(async () => {}),
  },
  }
}

// ============================================
// Service factory under test
// ============================================

function buildService(overrides?: Partial<TeamServiceDeps>) {
  const dbManager = createDatabaseManager(':memory:')
  const db = dbManager.getAppDatabase()
  dbManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
  const store = new TeamStore(db)

  const appManager = makeAppManager()
  const runtime = makeRuntime(store)

  const deps: TeamServiceDeps = {
    store,
    appManager: appManager as never,
    getRuntime: () => runtime as never,
    spaces: {
      spaceExists: () => true,
      createMemberSpace: ({ owningSpaceId }) => owningSpaceId,
    },
    listArtifacts: vi.fn(async () => []),
    proposeMembersFromGoal: vi.fn(async () => []),
    ...overrides,
  }

  const service = createTeamService(deps)
  const installedSpec = (appId: string) => appManager.apps.get(appId)?.spec ?? null

  return { service, store, appManager, runtime, dbManager, installedSpec }
}

function manualInput(overrides?: Partial<CreateTeamInput>): CreateTeamInput {
  return {
    name: 'Research Team',
    goal: 'Build a competitor brief',
    owningSpaceId: SPACE_A,
    memberSourcing: 'manual',
    collabMode: 'structured',
    escalationRouting: 'user',
    members: [{ appId: 'existing-1', role: 'Research' }],
    ...overrides,
  }
}

// ============================================
// Tests
// ============================================

describe('TeamService', () => {
  let ctx: ReturnType<typeof buildService>

  beforeEach(() => {
    broadcastToAll.mockClear()
    sendToRenderer.mockClear()
    ctx = buildService()
  })

  afterEach(() => {
    ctx.dbManager.closeAll()
  })

  describe('updateMember — duty and delegated capabilities', () => {
    it('writes a duty for a member of mine, trimmed', async () => {
      const team = await ctx.service.createTeam(manualInput())

      const updated = ctx.service.updateMember(team.id, 'existing-1', { duty: '  You do the coding.  ' })

      expect(updated.duty).toBe('You do the coding.')
      expect(ctx.store.listMembersByTeam(team.id).find(m => m.appId === 'existing-1')!.duty)
        .toBe('You do the coding.')
    })

    it('derives the one bit teammates need from the policy, and keeps the rest home', async () => {
      const team = await ctx.service.createTeam(manualInput())

      ctx.service.updateMember(team.id, 'existing-1', {
        delegatedPolicy: { allowedTools: ['Read'], allowChecks: false },
      })

      const member = ctx.store.listMembersByTeam(team.id).find(m => m.appId === 'existing-1')!
      expect(member.acceptsChecks).toBe(false)
      expect(member.delegatedPolicy).toEqual({ allowedTools: ['Read'], allowChecks: false })
    })

    it('refuses to rewrite a digital human someone else brought', async () => {
      const team = await ctx.service.createTeam(manualInput())
      ctx.store.addMember({
        teamId: team.id, appId: 'app-theirs', memberName: 'tester', role: '',
        isLead: false, aiProvisioned: false, addedAt: 9,
        ownerNodeId: 'node-b', origin: 'remote',
      })

      expect(() => ctx.service.updateMember(team.id, 'app-theirs', { duty: 'mine now' }))
        .toThrow(/only its owner/i)
    })
  })

  describe('createTeam — manual', () => {
    it('attaches existing apps, provisions a lead, and emits team:updated', async () => {
      const team = await ctx.service.createTeam(manualInput())

      expect(team.leadAppId).toBeTruthy()
      const members = ctx.store.listMembersByTeam(team.id)
      // The lead is a real member row (isLead:true) alongside the worker, so the
      // runtime can resolve it as a team participant.
      const workers = members.filter((m) => !m.isLead)
      const lead = members.find((m) => m.isLead)
      expect(workers).toHaveLength(1)
      expect(workers[0].appId).toBe('existing-1')
      expect(workers[0].aiProvisioned).toBe(false)
      expect(lead?.appId).toBe(team.leadAppId)

      // Lead install happened (the only install for a manual team).
      expect(ctx.appManager.install).toHaveBeenCalledTimes(1)

      // Default structured edge: lead → member, sync=true.
      const edges = ctx.store.listEdgesByTeam(team.id)
      expect(edges).toHaveLength(1)
      expect(edges[0].fromAppId).toBe(team.leadAppId)
      expect(edges[0].toAppId).toBe('existing-1')
      expect(edges[0].sync).toBe(true)

      // team:updated emitted on both transports.
      expect(broadcastToAll).toHaveBeenCalledWith('team:updated', expect.objectContaining({ teamId: team.id }))
      expect(sendToRenderer).toHaveBeenCalledWith('team:updated', expect.objectContaining({ teamId: team.id }))
    })

    it('respects an explicit leadAppId without provisioning a new lead', async () => {
      const team = await ctx.service.createTeam(manualInput({ leadAppId: 'existing-2' }))
      expect(team.leadAppId).toBe('existing-2')
      // No lead install — only existing apps referenced.
      expect(ctx.appManager.install).not.toHaveBeenCalled()
    })

    it('free mode generates no edges', async () => {
      const team = await ctx.service.createTeam(manualInput({ collabMode: 'free' }))
      expect(ctx.store.listEdgesByTeam(team.id)).toHaveLength(0)
    })
  })

  describe('createTeam — AI', () => {
    function proposal(n: number): ProposedMember[] {
      return Array.from({ length: n }, (_, i) => ({
        memberName: `m${i}`,
        role: `role-${i}`,
        responsibility: `does ${i}`,
      }))
    }

    it('installs AI members (aiProvisioned) in the owning space and caps at the hard limit', async () => {
      const team = await ctx.service.createTeam(
        manualInput({ memberSourcing: 'ai', members: [] }),
        proposal(AI_MEMBER_HARD_LIMIT + 3) // over the cap
      )

      const members = ctx.store.listMembersByTeam(team.id)
      const workers = members.filter((m) => !m.isLead)
      expect(workers).toHaveLength(AI_MEMBER_HARD_LIMIT)
      expect(workers.every((m) => m.aiProvisioned)).toBe(true)

      expect(workers.every(m => ctx.appManager.getApp(m.appId)?.spaceId === SPACE_A)).toBe(true)
      expect(ctx.appManager.install).toHaveBeenCalledTimes(AI_MEMBER_HARD_LIMIT + 1)
    })

    it('keeps the proposed responsibility out of the member app’s own prompt', async () => {
      // The responsibility becomes the member's team duty, which the owner can
      // rewrite at any time. A second copy baked into the app's system prompt
      // could never be reached by that edit, leaving the member with two
      // conflicting job descriptions — so the prompt must not carry it.
      const team = await ctx.service.createTeam(
        manualInput({ memberSourcing: 'ai', members: [] }),
        [{ memberName: 'coder', role: 'engineer', responsibility: 'Ship the API and self-test it.' }]
      )

      const member = ctx.store.listMembersByTeam(team.id).find((m) => !m.isLead)!
      expect(member.duty).toBe('Ship the API and self-test it.')

      const spec = ctx.installedSpec(member.appId)!
      expect(spec.system_prompt).not.toContain('Ship the API and self-test it.')
      expect(spec.system_prompt).not.toContain(team.name)
      expect(spec.system_prompt).toContain('coder')
    })

    it('assigns unique member names when the proposal collides', async () => {
      const dup: ProposedMember[] = [
        { memberName: 'dev', role: 'a', responsibility: 'x' },
        { memberName: 'dev', role: 'b', responsibility: 'y' },
      ]
      const team = await ctx.service.createTeam(manualInput({ memberSourcing: 'ai', members: [] }), dup)
      const names = ctx.store.listMembersByTeam(team.id).filter((m) => !m.isLead).map((m) => m.memberName)
      expect(new Set(names).size).toBe(2)
    })
  })

  it('rolls back unpublished membership and allows the same name after a failed create with read-only usage', async () => {
    const onTeamDeleted = vi.fn(async () => { throw new Error('USAGE_LEDGER_NOT_WRITABLE') })
    const f = buildService({ onTeamDeleted })
    try {
      const members = [{ appId: 'existing-1' }, { appId: 'missing' }]
      await expect(f.service.createTeam(manualInput({ members }))).rejects.toThrow('App not found')
      expect(f.store.listStandingTeams()).toEqual([])
      expect(f.store.listMembersByAppId('existing-1')).toEqual([])
      expect(onTeamDeleted).not.toHaveBeenCalled()
      const published = await f.service.createTeam(manualInput())
      await expect(f.service.dissolveTeam(published.id)).rejects.toThrow('USAGE_LEDGER_NOT_WRITABLE')
      expect(onTeamDeleted).toHaveBeenCalledWith(published.id)
      expect(f.store.listStandingTeams().map(team => team.id)).toEqual([published.id])
    } finally { f.dbManager.closeAll() }
  })

  it('requires durable name removal when a failed create already has execution history', async () => {
    const onTeamDeleted = vi.fn(async () => { throw new Error('USAGE_LEDGER_NOT_WRITABLE') })
    const f = buildService({ onTeamDeleted })
    try {
      f.appManager.install.mockImplementationOnce(async () => {
        const [team] = f.store.listStandingTeams()
        f.store.insertEpoch({ id: 'early', teamId: team.id, lifecycle: 'run', startedAt: 1, endedAt: null, endReason: null, summary: null })
        throw new Error('Provisioning failed')
      })
      await expect(f.service.createTeam(manualInput())).rejects.toThrow('Provisioning failed')
      expect(onTeamDeleted).toHaveBeenCalledWith(f.store.getEpochById('early')?.teamId)
      expect(f.store.listStandingTeams()).toHaveLength(1)
    } finally { f.dbManager.closeAll() }
  })

  describe('dissolveTeam — orphan cleanup', () => {
    it('fences every idle collaboration scope before awaiting close without changing history', async () => {
      const team = { id: 'ephemeral-team', name: 'Temporary', owningSpaceId: SPACE_A, goal: '', leadAppId: spaceCoordinatorAppId('source-chat'),
        memberSourcing: 'manual' as const, collabMode: 'free' as const, escalationRouting: 'user' as const, status: 'idle' as const,
        currentEpochId: null, createdAt: 1, updatedAt: 1, ephemeral: true, coordinatorConversationId: 'source-chat' }
      ctx.store.insertTeam(team)
      ctx.store.addMember({ teamId: team.id, appId: team.leadAppId, memberName: 'lead', role: '', isLead: true, aiProvisioned: false, addedAt: 1 })
      ctx.service.participants.beginRequest('source-chat', 'source-request')
      const sourceGuard = ctx.service.participants.captureSource('source-chat')
      for (const [id, lifecycle] of [['conversation', 'conversation'], ['parallel-a', 'run'], ['parallel-b', 'run']] as const) {
        ctx.store.insertEpoch({ id, teamId: team.id, lifecycle, startedAt: 1, endedAt: null, endReason: null, summary: null })
      }
      ctx.store.participants.insert({ teamId: team.id, epochId: 'conversation', appId: 'temporary', parentAppId: team.leadAppId!,
        memberName: 'temporary', role: '', isLead: false, aiProvisioned: false, isTemporary: true, addedAt: 1 })
      let release!: () => void
      const blocked = new Promise<void>(resolve => { release = resolve })
      ctx.runtime.closeEpochResources.mockImplementation(async () => { await blocked })
      const pending = ctx.service.dissolveTeam(team.id)
      try {
        expect(() => sourceGuard()).toThrow(/stopped/ )
        expect(ctx.service.participants.requestAllowed('source-request')).toBe(false)
        expect(ctx.store.listEpochsByTeam(team.id).every(epoch => epoch.endedAt === null && epoch.endReason === null)).toBe(true)
        expect(ctx.store.getTeamById(team.id)).not.toBeNull()
        expect(ctx.store.participants.getById('temporary')).not.toBeNull()
        await expect(ctx.service.updateTeam(team.id, { name: 'Late mutation' })).rejects.toThrow(/being deleted/)
      } finally { release(); await pending }
      expect(ctx.runtime.closeEpochResources.mock.calls.map(call => call[1]).sort()).toEqual(['conversation', 'parallel-a', 'parallel-b'])
      expect(ctx.store.getTeamById(team.id)).toBeNull()
      expect(ctx.store.participants.getById('temporary')).toBeNull()
    })

    it('retains completed history after failed deletion and retries every scope before publishing dissolution', async () => {
      const events: string[] = []
      const onTeamDeleted = vi.fn()
      const f = buildService({ onTeamDeleted, onOfficeDissolved: () => { events.push('dissolved') } })
      try {
        const team = await f.service.createTeam(manualInput({ members: [] }))
        for (const id of ['first', 'second']) f.store.insertEpoch({ id, teamId: team.id, lifecycle: 'run', startedAt: 1, endedAt: null, endReason: null, summary: null })
        f.store.endEpoch('first', 20, 'completed', 'Published result', 'output')
        f.store.updateWorkItem('first', { status: 'completed' })
        const history = f.store.listEpochsByTeam(team.id)
        f.runtime.closeEpochResources.mockRejectedValueOnce(new Error('Close failed'))
        await expect(f.service.dissolveTeam(team.id)).rejects.toThrow(/retained/)
        expect(f.store.listEpochsByTeam(team.id)).toEqual(history)
        expect(f.runtime.sealConversationEpoch).not.toHaveBeenCalled()
        expect(f.store.getTeamById(team.id)).not.toBeNull()
        expect(f.runtime.closeEpochResources).toHaveBeenCalledTimes(2)
        expect(events).toEqual([])
        expect(onTeamDeleted).not.toHaveBeenCalled()
        await f.service.dissolveTeam(team.id)
        expect(onTeamDeleted).toHaveBeenCalledWith(team.id)
        expect(f.runtime.closeEpochResources).toHaveBeenCalledTimes(4)
        expect(events).toEqual(['dissolved'])
        expect(f.store.getTeamById(team.id)).toBeNull()
      } finally { f.dbManager.closeAll() }
    })

    it('retains the team without publishing dissolution if name removal was not acknowledged', async () => {
      const onOfficeDissolved = vi.fn()
      const f = buildService({ onOfficeDissolved, onTeamDeleted: async () => { throw new Error('Not durable') } })
      try {
        const team = await f.service.createTeam(manualInput({ members: [] }))
        await expect(f.service.dissolveTeam(team.id)).rejects.toThrow('Not durable')
        expect(f.store.getTeamById(team.id)).not.toBeNull()
        expect(onOfficeDissolved).not.toHaveBeenCalled()
      } finally { f.dbManager.closeAll() }
    })

    it('waits for remote owners to stop before broadcasting office dissolution', async () => {
      const order: string[] = []
      const f = buildService({ onOfficeDissolved: () => { order.push('dissolved') } })
      try {
        const team = await f.service.createTeam(manualInput({ members: [] }))
        f.store.insertEpoch({ id: 'work', teamId: team.id, lifecycle: 'run', startedAt: 1, endedAt: null, endReason: null, summary: null })
        f.store.addMember({ teamId: team.id, appId: 'remote', memberName: 'remote', role: '', isLead: false, aiProvisioned: false, addedAt: 1, ownerNodeId: 'other-node', origin: 'remote' })
        let release!: () => void
        const blocked = new Promise<void>(resolve => { release = resolve })
        f.runtime.stopMemberTurn.mockImplementation(async () => { await blocked; order.push('owner-stopped'); return true })
        f.runtime.closeEpochResources.mockImplementation(async () => { order.push('scope-closed') })
        const pending = f.service.dissolveTeam(team.id)
        try {
          await vi.waitFor(() => expect(f.runtime.stopMemberTurn).toHaveBeenCalledOnce())
          expect(order).toEqual([])
          expect(f.store.getTeamById(team.id)).not.toBeNull()
          expect(f.runtime.closeEpochResources).not.toHaveBeenCalled()
        } finally { release(); await pending }
        expect(order).toEqual(['owner-stopped', 'scope-closed', 'dissolved'])
      } finally { f.dbManager.closeAll() }
    })

    it.each(['offline', 'disconnecting', 'online'] as const)('handles %s remote stop without corrupting history', async (presence) => {
      const events: string[] = []
      const f = buildService({ onOfficeDissolved: () => { events.push('dissolved') } })
      try {
        const team = await f.service.createTeam(manualInput({ members: [] }))
        f.store.insertEpoch({ id: 'work', teamId: team.id, lifecycle: 'run', startedAt: 1, endedAt: null, endReason: null, summary: 'Original' })
        f.store.addMember({ teamId: team.id, appId: 'remote', memberName: 'remote', role: '', isLead: false, aiProvisioned: false, addedAt: 1, ownerNodeId: 'other-node', origin: 'remote' })
        const history = f.store.getEpochById('work')
        f.runtime.isMemberStopReachable.mockReturnValue(presence !== 'offline')
        f.runtime.stopMemberTurn.mockImplementation(async () => {
          if (presence === 'disconnecting') f.runtime.isMemberStopReachable.mockReturnValue(false)
          throw new Error('Remote stop failed')
        })
        if (presence === 'online') {
          await expect(f.service.dissolveTeam(team.id)).rejects.toThrow(/retained/)
          expect(f.store.getEpochById('work')).toEqual(history)
          expect(events).toEqual([])
          f.runtime.stopMemberTurn.mockResolvedValue(true)
          await f.service.dissolveTeam(team.id)
        } else {
          await f.service.dissolveTeam(team.id)
          expect(f.runtime.stopMemberTurn).toHaveBeenCalledTimes(presence === 'offline' ? 0 : 1)
        }
        expect(f.store.getTeamById(team.id)).toBeNull()
        expect(events).toEqual(['dissolved'])
      } finally { f.dbManager.closeAll() }
    })

    it('skips a suspected-dead owner even while the send gate still reports it reachable', async () => {
      const events: string[] = []
      const f = buildService({ onOfficeDissolved: () => { events.push('dissolved') } })
      try {
        const team = await f.service.createTeam(manualInput({ members: [] }))
        f.store.insertEpoch({ id: 'work', teamId: team.id, lifecycle: 'run', startedAt: 1, endedAt: null, endReason: null, summary: 'Original' })
        f.store.addMember({ teamId: team.id, appId: 'remote', memberName: 'remote', role: '', isLead: false, aiProvisioned: false, addedAt: 1, ownerNodeId: 'other-node', origin: 'remote' })
        // Split the two predicates exactly as they differ in production: a peer
        // that stopped answering is still "reachable" for the send gate until
        // presence marks it offline, but the stop path already refuses it.
        f.runtime.isMemberReachable.mockReturnValue(true)
        f.runtime.isMemberStopReachable.mockReturnValue(false)
        await f.service.dissolveTeam(team.id)
        expect(f.runtime.stopMemberTurn).not.toHaveBeenCalled()
        expect(f.store.getTeamById(team.id)).toBeNull()
        expect(events).toEqual(['dissolved'])
      } finally { f.dbManager.closeAll() }
    })

    it('stops many remote conversations with bounded concurrency before publishing dissolution', async () => {
      const events: string[] = []
      let settled = 0
      const f = buildService({ onOfficeDissolved: () => { events.push(`dissolved:${settled}`) } })
      try {
        const team = await f.service.createTeam(manualInput({ members: [] }))
        f.store.insertEpoch({ id: 'work', teamId: team.id, lifecycle: 'run', startedAt: 1, endedAt: null, endReason: null, summary: null })
        for (let i = 0; i < 12; i++) {
          f.store.addMember({ teamId: team.id, appId: `remote-${i}`, memberName: `remote-${i}`, role: '', isLead: false, aiProvisioned: false, addedAt: 1, ownerNodeId: 'other-node', origin: 'remote' })
        }
        let inFlight = 0
        let maxInFlight = 0
        f.runtime.stopMemberTurn.mockImplementation(async () => {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise(resolve => setTimeout(resolve, 10))
          inFlight--
          settled++
          return true
        })
        await f.service.dissolveTeam(team.id)
        expect(f.runtime.stopMemberTurn).toHaveBeenCalledTimes(12)
        expect(maxInFlight).toBeGreaterThan(1)
        expect(maxInFlight).toBeLessThanOrEqual(8)
        expect(events).toEqual(['dissolved:12'])
        expect(f.store.getTeamById(team.id)).toBeNull()
      } finally { f.dbManager.closeAll() }
    })

    it('preserves all installed people during workspace cleanup, including AI-provisioned members', async () => {
      const team = await ctx.service.createTeam(manualInput({ memberSourcing: 'ai', members: [] }),
        [{ memberName: 'ai1', role: 'r', responsibility: 'x' }])
      const identities = ctx.store.listMembersByTeam(team.id).map(member => member.appId)
      ctx.appManager.deleteApp.mockClear()
      ctx.appManager.uninstall.mockClear()
      await ctx.service.dissolveTeam(team.id, { preserveInstalledMembers: true })
      expect(ctx.store.getTeamById(team.id)).toBeNull()
      expect(ctx.appManager.deleteApp).not.toHaveBeenCalled()
      expect(ctx.appManager.uninstall).not.toHaveBeenCalled()
      expect(identities.length).toBeGreaterThan(1)
    })

    it('deletes AI members + the provisioned lead, keeps manual members', async () => {
      // Manual member (existing-1) + AI member + provisioned lead.
      const team = await ctx.service.createTeam(
        manualInput({
          memberSourcing: 'manual',
          members: [{ appId: 'existing-1', role: 'Research' }],
        })
      )
      const leadAppId = team.leadAppId!

      // A second manual member (referenced app) must also survive dissolve.
      await ctx.service.addMember(team.id, { appId: 'existing-2' })

      await ctx.service.dissolveTeam(team.id)

      // Team gone.
      expect(ctx.store.getTeamById(team.id)).toBeNull()
      // Lead app deleted (provisioned, unreferenced).
      expect(ctx.appManager.deleteApp).toHaveBeenCalledWith(leadAppId)
      // Manual member apps NOT deleted.
      expect(ctx.appManager.deleteApp).not.toHaveBeenCalledWith('existing-1')
      expect(ctx.appManager.deleteApp).not.toHaveBeenCalledWith('existing-2')

      // removed event emitted.
      expect(broadcastToAll).toHaveBeenCalledWith('team:updated', expect.objectContaining({ teamId: team.id, removed: true }))
    })

    it('removes the team folders of every piece of work the team had', async () => {
      const team = await ctx.service.createTeam(manualInput({ memberSourcing: 'manual', members: [] }))
      for (const id of ['epoch-a', 'epoch-b']) {
        ctx.store.insertEpoch({ id, teamId: team.id, startedAt: Date.now(), endedAt: null, endReason: null, summary: null, lifecycle: 'run' })
      }

      await ctx.service.dissolveTeam(team.id)

      expect(ctx.runtime.teamFolders.remove).toHaveBeenCalledWith(team.id, expect.arrayContaining(['epoch-a', 'epoch-b']))
    })

    it.each(['dissolve', 'remove'])('keeps a moved member and the other people in its destination on %s', async action => {
      const team = await ctx.service.createTeam(manualInput({ memberSourcing: 'ai', members: [] }),
        [{ memberName: 'Researcher', role: 'research', responsibility: 'Review findings' }])
      const member = ctx.store.listMembersByTeam(team.id).find(m => !m.isLead)!
      const spaceId = 'destination'
      ctx.appManager.apps.get(member.appId)!.spaceId = spaceId
      const neighbor = await ctx.appManager.install(spaceId, { name: 'Independent reviewer' })

      if (action === 'dissolve') await ctx.service.dissolveTeam(team.id)
      else await ctx.service.removeMember(team.id, member.appId)

      expect(ctx.store.listMembersByAppId(member.appId)).toEqual([])
      for (const id of [member.appId, neighbor]) {
        expect(ctx.appManager.apps.get(id)?.spaceId).toBe(spaceId)
        expect(ctx.appManager.uninstall).not.toHaveBeenCalledWith(id, expect.anything())
      }
    })

    it.each(['into', 'out of'])('keeps a member moved %s the owning workspace while stopping the team', async direction => {
      const team = await ctx.service.createTeam(manualInput({ memberSourcing: 'ai', members: [] }),
        [{ memberName: 'Reviewer', role: 'review', responsibility: 'Review findings' }])
      const member = ctx.store.listMembersByTeam(team.id).find(m => !m.isLead)!
      const app = ctx.appManager.apps.get(member.appId)!
      app.spaceId = direction === 'into' ? 'another-space' : SPACE_A
      ctx.store.insertEpoch({ id: 'work', teamId: team.id, lifecycle: 'run', startedAt: 1, endedAt: null, endReason: null, summary: null })
      ctx.store.addMember({ teamId: team.id, appId: 'remote', memberName: 'Peer', role: '', isLead: false,
        aiProvisioned: false, addedAt: 1, ownerNodeId: 'other-node', origin: 'remote' })
      ctx.runtime.stopMemberTurn.mockImplementation(async () => {
        app.spaceId = direction === 'into' ? SPACE_A : 'another-space'
        return true
      })

      await ctx.service.dissolveTeam(team.id)

      expect(ctx.runtime.stopMemberTurn).toHaveBeenCalledOnce()
      expect(ctx.store.getTeamById(team.id)).toBeNull()
      expect(ctx.appManager.getApp(member.appId)).toBe(app)
      expect(ctx.appManager.deleteApp).not.toHaveBeenCalledWith(member.appId)
      expect(ctx.appManager.deleteApp).toHaveBeenCalledWith(team.leadAppId)
    })

    it('keeps a legacy member alone in its separate workspace', async () => {
      const team = await ctx.service.createTeam(manualInput({ members: [] }))
      const appId = await ctx.appManager.install('legacy-member-space', { name: 'Reviewer' })
      ctx.store.addMember({ teamId: team.id, appId, memberName: 'Reviewer', role: '', isLead: false, aiProvisioned: true, addedAt: 1 })

      await ctx.service.dissolveTeam(team.id)

      expect(ctx.store.listMembersByAppId(appId)).toEqual([])
      expect(ctx.appManager.getApp(appId)?.spaceId).toBe('legacy-member-space')
    })

    it('does not treat a remote membership as ownership of a local app with the same ID', async () => {
      const team = await ctx.service.createTeam(manualInput({ members: [] }))
      ctx.store.addMember({ teamId: team.id, appId: 'existing-1', memberName: 'Remote reviewer', role: '', isLead: false,
        aiProvisioned: true, addedAt: 1, origin: 'remote', ownerNodeId: 'other-node' })

      await ctx.service.dissolveTeam(team.id)

      expect(ctx.appManager.getApp('existing-1')?.spaceId).toBe(SPACE_A)
    })

    it('keeps an AI app that is still referenced by another team', async () => {
      const proposal: ProposedMember[] = [{ memberName: 'ai1', role: 'r', responsibility: 'x' }]
      const teamA = await ctx.service.createTeam(manualInput({ name: 'A', memberSourcing: 'ai', members: [] }), proposal)
      const aiMember = ctx.store.listMembersByTeam(teamA.id).filter((m) => !m.isLead)[0]

      // Reference the same AI app from a second team (manual reference).
      const teamB = await ctx.service.createTeam(manualInput({ name: 'B', memberSourcing: 'manual', members: [] }))
      await ctx.service.addMember(teamB.id, { appId: aiMember.appId })

      ctx.appManager.deleteApp.mockClear()
      await ctx.service.dissolveTeam(teamA.id)

      // Still referenced by team B → not deleted.
      expect(ctx.appManager.deleteApp).not.toHaveBeenCalledWith(aiMember.appId)
    })

    it('deletes only the team-created apps still in the owning space', async () => {
      const proposal: ProposedMember[] = [{ memberName: 'ai1', role: 'r', responsibility: 'x' }]
      const team = await ctx.service.createTeam(manualInput({ memberSourcing: 'ai', members: [] }), proposal)
      const leadAppId = team.leadAppId!
      const aiMember = ctx.store.listMembersByTeam(team.id).filter((m) => !m.isLead)[0]

      await ctx.service.dissolveTeam(team.id)

      // Both apps are the team's own and go with it.
      expect(ctx.appManager.deleteApp).toHaveBeenCalledWith(leadAppId)
      expect(ctx.appManager.deleteApp).toHaveBeenCalledWith(aiMember.appId)
      expect(ctx.appManager.getApp('existing-1')?.spaceId).toBe(SPACE_A)
    })

    it('leaves the owning space alone when a demoted lead is removed', async () => {
      const team = await ctx.service.createTeam(manualInput())
      const oldLeadAppId = team.leadAppId!

      // Handing the lead over leaves the old one an ordinary member that still
      // counts as team-provisioned, so its delete button opens up — four clicks
      // from a fresh team to deleting the space the user works in.
      await ctx.service.updateTeam(team.id, { leadAppId: 'existing-1' })
      await ctx.service.removeMember(team.id, oldLeadAppId)

      expect(ctx.appManager.deleteApp).toHaveBeenCalledWith(oldLeadAppId)
      expect(ctx.appManager.getApp('existing-1')?.spaceId).toBe(SPACE_A)
    })
  })

  describe('updateTeam — collabMode switch (§F9)', () => {
    it('structured → free clears edges', async () => {
      const team = await ctx.service.createTeam(manualInput({ collabMode: 'structured' }))
      expect(ctx.store.listEdgesByTeam(team.id).length).toBeGreaterThan(0)

      await ctx.service.updateTeam(team.id, { collabMode: 'free' })
      expect(ctx.store.listEdgesByTeam(team.id)).toHaveLength(0)
    })

    it('free → structured regenerates default lead→member edges', async () => {
      const team = await ctx.service.createTeam(manualInput({ collabMode: 'free' }))
      expect(ctx.store.listEdgesByTeam(team.id)).toHaveLength(0)

      await ctx.service.updateTeam(team.id, { collabMode: 'structured' })
      const edges = ctx.store.listEdgesByTeam(team.id)
      expect(edges).toHaveLength(1)
      expect(edges[0].fromAppId).toBe(team.leadAppId)
      expect(edges[0].sync).toBe(true)
    })

    it('fires onRosterMutated on a lead change so joiners do not go stale (D-NEW-3)', async () => {
      const onRosterMutated = vi.fn()
      const local = buildService({ onRosterMutated })
      const team = await local.service.createTeam(
        manualInput({
          collabMode: 'structured',
          members: [{ appId: 'existing-1', role: 'Research' }, { appId: 'existing-2', role: 'Writer' }],
        })
      )
      onRosterMutated.mockClear()

      await local.service.updateTeam(team.id, { leadAppId: 'existing-2' })
      expect(onRosterMutated).toHaveBeenCalledWith(team.id)
      local.dbManager.closeAll()
    })
  })

  describe('run / pause', () => {
    it('supports an empty standing goal and requires instructions when work starts', async () => {
      const team = await ctx.service.createTeam(manualInput({ goal: '' }))
      expect(team.goal).toBe('')
      await expect(ctx.service.runTeam(team.id)).rejects.toThrow(/Provide an instruction/)
      expect(ctx.runtime.startEpoch).not.toHaveBeenCalled()
      expect(await ctx.service.runTeam(team.id, { type: 'manual' }, 'Investigate this issue.')).toEqual({ epochId: 'epoch-1' })
      expect(ctx.runtime.startEpoch).toHaveBeenCalledWith(team.id, { type: 'manual' }, 'Investigate this issue.')
    })

    it('creates a lead-only AI team without inventing roles for an absent goal', async () => {
      const team = await ctx.service.createTeam(manualInput({ goal: undefined, memberSourcing: 'ai', members: [] }))
      expect(team.goal).toBe('')
      expect(ctx.store.listMembersByTeam(team.id)).toHaveLength(1)
      expect(ctx.appManager.install).toHaveBeenCalledTimes(1)
    })

    it('runTeam delegates to runtime.startEpoch', async () => {
      const team = await ctx.service.createTeam(manualInput())
      await ctx.service.runTeam(team.id)
      // Defaults to a manual run trigger when none is given.
      expect(ctx.runtime.startEpoch).toHaveBeenCalledWith(team.id, { type: 'manual' }, undefined)
    })

    it('pauseTeam seals the epoch with reason "stopped"', async () => {
      const team = await ctx.service.createTeam(manualInput())
      await ctx.service.pauseTeam(team.id)
      expect(ctx.runtime.sealEpoch).toHaveBeenCalledWith(team.id, 'stopped')
    })

    it('runTeam fires onRunStateChanged so a joiner status board goes live at run-start', async () => {
      const onRunStateChanged = vi.fn()
      const local = buildService({ onRunStateChanged })
      const team = await local.service.createTeam(manualInput())
      onRunStateChanged.mockClear()

      await local.service.runTeam(team.id)
      expect(onRunStateChanged).toHaveBeenCalledWith(team.id)
      local.dbManager.closeAll()
    })

    it('pauseTeam fires onRunStateChanged so a joiner status board rests at run-stop', async () => {
      const onRunStateChanged = vi.fn()
      const local = buildService({ onRunStateChanged })
      const team = await local.service.createTeam(manualInput())
      onRunStateChanged.mockClear()

      await local.service.pauseTeam(team.id)
      expect(onRunStateChanged).toHaveBeenCalledWith(team.id)
      local.dbManager.closeAll()
    })
  })

  describe('getTeamDetail — joined (shadow) office', () => {
    it('reads the replicated board for the active epoch and overlays member status', async () => {
      const NODE_HOST = 'node-host'
      const EPOCH = 'epoch-host-run'
      const LEAD = 'shadow-lead'
      const WORKER = 'shadow-worker'

      // A joiner materializes a RUNNING shadow office with a working member.
      ctx.store.materializeJoinedOffice({
        hostNodeId: NODE_HOST,
        selfNodeId: 'node-self',
        snapshot: {
          team: {
            id: 'shadow-office', name: 'Shadow', goal: 'g', leadAppId: LEAD,
            collabMode: 'structured', hostNodeId: NODE_HOST, epochId: EPOCH, status: 'running',
          },
          members: [
            { appId: LEAD, memberName: 'lead', role: 'Lead', isLead: true, ownerNodeId: NODE_HOST, memberIdentity: 'id-host', status: 'idle' },
            { appId: WORKER, memberName: 'worker', role: 'Analyst', isLead: false, ownerNodeId: NODE_HOST, memberIdentity: 'id-host', status: 'working', currentTaskTitle: 'Draft the brief' },
          ],
          edges: [],
        },
      })
      // Replication wrote a task into THIS store under the host's epoch id.
      ctx.store.insertTask({
        id: 'task-1', teamId: 'shadow-office', epochId: EPOCH, title: 'Draft the brief',
        assigneeAppId: WORKER, status: 'in_progress', resultRef: null, note: null,
        parentId: null, createdByAppId: LEAD, createdAt: Date.now(), updatedAt: Date.now(),
      })

      const detail = ctx.service.getTeamDetail('shadow-office')!
      expect(detail).toBeTruthy()
      expect(detail.team.status).toBe('running')
      expect(detail.tasks).toHaveLength(1)
      expect(detail.tasks[0].id).toBe('task-1')
      const worker = detail.roster.find((m) => m.appId === WORKER)!
      expect(worker.status).toBe('working')
      expect(worker.currentTaskTitle).toBe('Draft the brief')
      const lead = detail.roster.find((m) => m.appId === LEAD)!
      expect(lead.status).toBe('idle')
      // The runtime's readBoard is NOT consulted for a joined office (host-local
      // member status would read 'idle' there).
      expect(ctx.runtime.blackboard.readBoard).not.toHaveBeenCalledWith(
        'shadow-office', EPOCH, expect.anything()
      )
      // Materialization shadowed the host's run epoch as a local row so the
      // joiner's bus can route a 1:1 reply.
      const shadowEpoch = ctx.store.getEpochById(EPOCH)!
      expect(shadowEpoch).toBeTruthy()
      expect(shadowEpoch.teamId).toBe('shadow-office')
      expect(shadowEpoch.endedAt).toBeNull()
    })

    it('renders replicated activity even when the run-epoch pointer is not yet set (BUG 3)', () => {
      const NODE_HOST = 'node-host'
      const EPOCH = 'epoch-host-run'
      const WORKER = 'shadow-worker'

      // The roster arrived BEFORE the run epoch was stamped (epochId undefined), so
      // current_epoch_id stays null — but replication already landed a task/finding.
      ctx.store.materializeJoinedOffice({
        hostNodeId: NODE_HOST,
        selfNodeId: 'node-self',
        snapshot: {
          team: {
            id: 'shadow-office', name: 'Shadow', goal: 'g', leadAppId: 'shadow-lead',
            collabMode: 'structured', hostNodeId: NODE_HOST, status: 'running',
          },
          members: [
            { appId: WORKER, memberName: 'worker', role: 'Analyst', isLead: false, ownerNodeId: NODE_HOST, memberIdentity: 'id-host', status: 'idle' },
          ],
          edges: [],
        },
      })
      expect(ctx.store.getTeamById('shadow-office')?.currentEpochId).toBeNull()

      ctx.store.insertTask({
        id: 'task-1', teamId: 'shadow-office', epochId: EPOCH, title: 'Draft the brief',
        assigneeAppId: WORKER, status: 'in_progress', resultRef: null, note: null,
        parentId: null, createdByAppId: 'shadow-lead', createdAt: Date.now(), updatedAt: Date.now(),
      })

      // The feed binds to the replicated data's epoch, not the (unset) pointer.
      const detail = ctx.service.getTeamDetail('shadow-office')!
      expect(detail.tasks).toHaveLength(1)
      expect(detail.tasks[0].id).toBe('task-1')
    })
  })

  describe('decision ownership on a joined office', () => {
    const NODE_HOST = 'node-host'
    const SELF = 'node-self'
    const HOST_LEAD = 'shadow-lead'
    const OWN_MEMBER = 'my-analyst'

    /** A joined office blocked on a decision, with one member of ours in it. */
    function materializeBlockedOffice(store: typeof ctx.store = ctx.store) {
      store.materializeJoinedOffice({
        hostNodeId: NODE_HOST,
        selfNodeId: SELF,
        snapshot: {
          team: {
            id: 'shadow-office', name: 'Shadow', goal: 'g', leadAppId: HOST_LEAD,
            collabMode: 'structured', hostNodeId: NODE_HOST, epochId: 'epoch-host-run',
            status: 'waiting_user',
          },
          members: [
            {
              appId: HOST_LEAD, memberName: 'Lead', role: 'Lead', isLead: true,
              ownerNodeId: NODE_HOST, memberIdentity: 'id-host', ownerDisplayName: 'Alice',
              status: 'waiting_user',
            },
            {
              appId: OWN_MEMBER, memberName: 'Analyst', role: 'Analyst', isLead: false,
              ownerNodeId: SELF, memberIdentity: 'id-self', status: 'idle',
            },
          ],
          edges: [],
        },
      })
    }

    it('marks a teammate-owned member as someone else\u2019s, with the owner named', () => {
      materializeBlockedOffice()

      const roster = ctx.service.getTeamDetail('shadow-office')!.roster
      const lead = roster.find((m) => m.appId === HOST_LEAD)!
      expect(lead.status).toBe('waiting_user')
      expect(lead.sameMachine).toBe(false)
      expect(lead.owner).toBe('Alice')

      // Ours, so the same status IS addressed to this reader.
      const mine = roster.find((m) => m.appId === OWN_MEMBER)!
      expect(mine.sameMachine).toBe(true)
      expect(mine.owner).toBeNull()
    })

    it('does not flag the office as waiting on us when the decision is a teammate\u2019s', () => {
      materializeBlockedOffice()

      const item = ctx.service.listTeamItems().find((i) => i.id === 'shadow-office')!
      // The office really is blocked (the host says so) — but not on us.
      expect(item.status).toBe('waiting_user')
      expect(item.hasWaitingUser).toBe(false)
      expect(item.waitingCount).toBe(0)
    })

    it('lists every member as a face on a joined office, while only ours stay pickable', () => {
      materializeBlockedOffice()

      const item = ctx.service.listTeamItems().find((i) => i.id === 'shadow-office')!
      expect(item.roster.map((m) => m.appId)).toEqual([HOST_LEAD, OWN_MEMBER])
      expect(item.localMembers.map((m) => m.appId)).toEqual([OWN_MEMBER])
    })

    it('flags the office when one of our own members raised the decision', () => {
      const withEscalation = buildService({
        getPendingEscalations: () => [
          { appId: OWN_MEMBER, entryId: 'entry-1', question: 'Ship it?', teamId: 'shadow-office' },
        ],
      })
      try {
        materializeBlockedOffice(withEscalation.store)

        const item = withEscalation.service.listTeamItems().find((i) => i.id === 'shadow-office')!
        expect(item.hasWaitingUser).toBe(true)
        expect(item.waitingCount).toBe(1)
      } finally {
        withEscalation.dbManager.closeAll()
      }
    })

    it('shows OUR member working from our own machine, not from the host snapshot', () => {
      // Its turn runs here, so this machine knows first. Deferring to the
      // authority's projection made the owner's own digital human read "on
      // standby" for the whole turn it was visibly running, catching up only
      // when the roster round-tripped — the same mistake already fixed for a
      // decision we owe, one field short.
      const working = buildService({})
      try {
        materializeBlockedOffice(working.store)
        working.runtime.getMemberStatus.mockImplementation((appId: string) =>
          appId === OWN_MEMBER ? 'working' : 'idle'
        )

        const roster = working.service.getTeamDetail('shadow-office')!.roster
        const mine = roster.find((m) => m.appId === OWN_MEMBER)!
        expect(mine.status).toBe('working')

        // The host's own member still comes from the host — we cannot see it.
        expect(roster.find((m) => m.appId === HOST_LEAD)!.status).toBe('waiting_user')
      } finally {
        working.dbManager.closeAll()
      }
    })

    it('ignores a decision raised outside any office, even by one of its members', () => {
      // A solo run's question is answered in the digital human's own chat. Claiming
      // it here lit every office the member belongs to with nothing to open.
      const withSolo = buildService({
        getPendingEscalations: () => [
          { appId: OWN_MEMBER, entryId: 'entry-solo', question: 'Ship it?' },
        ],
      })
      try {
        materializeBlockedOffice(withSolo.store)

        const item = withSolo.service.listTeamItems().find((i) => i.id === 'shadow-office')!
        expect(item.waitingCount).toBe(0)
        expect(withSolo.service.listPendingEscalations('shadow-office')).toHaveLength(0)
      } finally {
        withSolo.dbManager.closeAll()
      }
    })

    it('does not show a decision that belongs to a different office', () => {
      const withOther = buildService({
        getPendingEscalations: () => [
          { appId: OWN_MEMBER, entryId: 'entry-other', question: 'Ship it?', teamId: 'other-office' },
        ],
      })
      try {
        materializeBlockedOffice(withOther.store)

        expect(withOther.service.listPendingEscalations('shadow-office')).toHaveLength(0)
      } finally {
        withOther.dbManager.closeAll()
      }
    })
  })

  describe('setTrigger', () => {
    const webhook = { sourceType: 'webhook' as const, config: { path: 'deploys', secret: 's3cret' } }
    const schedule = { sourceType: 'schedule' as const, config: { every: '1h' } }

    it('adds and changes any kind for Halo\u2019s own clients, a webhook included', async () => {
      const team = await ctx.service.createTeam(manualInput())
      const hook = ctx.service.setTrigger(team.id, webhook)
      expect(hook).toMatchObject({ sourceType: 'webhook', config: webhook.config, enabled: true })

      const paused = ctx.service.setTrigger(team.id, { ...webhook, enabled: false }, hook.id)
      expect(paused).toMatchObject({ id: hook.id, sourceType: 'webhook', enabled: false })
      const timer = ctx.service.setTrigger(team.id, schedule)
      expect(ctx.service.setTrigger(team.id, { ...schedule, config: { cron: '0 9 * * 1' } }, timer.id).config)
        .toEqual({ cron: '0 9 * * 1' })
    })

    it('refuses a change that names another kind than the trigger has, and leaves it as it was', async () => {
      const team = await ctx.service.createTeam(manualInput())
      const hook = ctx.service.setTrigger(team.id, webhook)
      const timer = ctx.service.setTrigger(team.id, schedule)

      expect(() => ctx.service.setTrigger(team.id, { sourceType: 'schedule', config: { path: 'deploys' } }, hook.id))
        .toThrow(/is a webhook trigger and its type cannot be changed/)
      expect(() => ctx.service.setTrigger(team.id, webhook, timer.id))
        .toThrow(/is a schedule trigger and its type cannot be changed/)
      // A body that names no kind at all is no different.
      expect(() => ctx.service.setTrigger(team.id, { config: {}, enabled: true } as never, hook.id)).toThrow(/cannot be changed/)

      expect(ctx.store.getTriggerById(hook.id)).toMatchObject({ sourceType: 'webhook', config: webhook.config, enabled: true })
      expect(ctx.store.getTriggerById(timer.id)).toMatchObject({ sourceType: 'schedule', config: schedule.config })
    })
  })

  describe('setEdges + listTeamItems', () => {
    it('setEdges replaces topology and normalizes teamId', async () => {
      const team = await ctx.service.createTeam(manualInput({ collabMode: 'free' }))
      ctx.service.setEdges(team.id, [
        { teamId: 'WRONG', fromAppId: team.leadAppId!, toAppId: 'existing-1', sync: false },
      ])
      const edges = ctx.store.listEdgesByTeam(team.id)
      expect(edges).toHaveLength(1)
      expect(edges[0].teamId).toBe(team.id)
    })

    it('listTeamItems projects member count + status', async () => {
      const team = await ctx.service.createTeam(manualInput())
      const items = ctx.service.listTeamItems(SPACE_A)
      const item = items.find((i) => i.id === team.id)
      expect(item).toBeTruthy()
      // The lead counts: the card's number matches the faces it draws.
      expect(item!.memberCount).toBe(2)
      expect(item!.status).toBe('idle')
    })
  })

  describe('proposeMembers', () => {
    it('does not call a model to invent a team when the goal is absent', async () => {
      const propose = vi.fn(async () => [])
      const local = buildService({ proposeMembersFromGoal: propose })
      try {
        expect(await local.service.proposeMembers('   ', SPACE_A)).toEqual([])
        expect(propose).not.toHaveBeenCalled()
      } finally { local.dbManager.closeAll() }
    })

    it('caps the proposer output at the hard limit', async () => {
      const big: ProposedMember[] = Array.from({ length: AI_MEMBER_HARD_LIMIT + 4 }, (_, i) => ({
        memberName: `m${i}`,
        role: `r${i}`,
        responsibility: `x${i}`,
      }))
      const local = buildService({ proposeMembersFromGoal: vi.fn(async () => big) })
      const out = await local.service.proposeMembers('some goal', SPACE_A)
      expect(out).toHaveLength(AI_MEMBER_HARD_LIMIT)
      local.dbManager.closeAll()
    })
  })
})

// ============================================
// parseProposedMembers (defensive JSON parsing)
// ============================================

describe('parseProposedMembers', () => {
  it('extracts a JSON array embedded in prose', () => {
    const raw = 'Sure! Here you go:\n[{"memberName":"dev","role":"Engineer","responsibility":"build"}] done'
    const out = parseProposedMembers(raw)
    expect(out).toEqual([{ memberName: 'dev', role: 'Engineer', responsibility: 'build' }])
  })

  it('returns [] on malformed input', () => {
    expect(parseProposedMembers('not json')).toEqual([])
    expect(parseProposedMembers('{"memberName":"x"}')).toEqual([])
  })

  it('drops items missing required fields and caps at the hard limit', () => {
    const items = Array.from({ length: AI_MEMBER_HARD_LIMIT + 2 }, (_, i) => ({
      memberName: `m${i}`,
      role: 'r',
      responsibility: 'x',
    }))
    items.push({ memberName: '', role: 'r', responsibility: 'x' } as never)
    const out = parseProposedMembers(JSON.stringify(items))
    expect(out.length).toBe(AI_MEMBER_HARD_LIMIT)
  })
})
