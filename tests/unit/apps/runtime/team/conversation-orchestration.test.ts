/**
 * Orchestration tests for the conversation/outcome layer:
 *   - ensureConversationEpoch: creates a per-chat epoch, reuses the open one, and
 *     publishes an epoch mutation (replication capture).
 *   - getMemberBusy: reflects the open epochs a member is actively serving.
 *   - run outcome classification on seal (output / no_action / failed / escalation).
 *   - a pending escalation keeps a member waiting_user AFTER a run is sealed (P0-5).
 *
 * The bus is real; the session layer is a controllable mock.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const { broadcastToAll, sendToRenderer } = vi.hoisted(() => ({
  broadcastToAll: vi.fn(),
  sendToRenderer: vi.fn(),
}))
vi.mock('../../../../../src/main/http/websocket', () => ({ broadcastToAll }))
vi.mock('../../../../../src/main/foundation/window.service', () => ({ sendToRenderer }))

import { createDatabaseManager } from '../../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../../src/main/platform/store/types'
import { TeamStore } from '../../../../../src/main/apps/team/store'
import { migrations as managerMigrations } from '../../../../../src/main/apps/manager/migrations'
import { migrations as runtimeMigrations } from '../../../../../src/main/apps/runtime/migrations'
import { ActivityStore } from '../../../../../src/main/apps/runtime/store'
import { createTeamService, type TeamServiceDeps } from '../../../../../src/main/apps/team/service'
import { MIGRATION_NAMESPACE, migrations } from '../../../../../src/main/apps/team/migrations'
import { createMessageBus } from '../../../../../src/main/apps/runtime/team/message-bus'
import type { MessageBus } from '../../../../../src/main/apps/runtime/team/message-bus'
import { createOrchestration } from '../../../../../src/main/apps/runtime/team/orchestration'
import { createTeamUsageObservers } from '../../../../../src/main/apps/runtime/team/usage'
import type { Orchestration, OrchestrationSessionDeps } from '../../../../../src/main/apps/runtime/team/orchestration'
import type { TeamEpoch } from '../../../../../src/shared/apps/team-types'
import { buildTeamSessionKey, nativeConversationChatKey, memberChatKey } from '../../../../../src/shared/apps/im-keys'
import type { Team, TeamMember } from '../../../../../src/main/apps/team/types'

const TEAM_ID = 'team-1'
const LEAD_APP = 'app-lead'
const RESEARCHER_APP = 'app-researcher'
const SPACE = 'space-a'

function seedTeam(store: TeamStore): void {
  const now = Date.now()
  const team: Team = {
    id: TEAM_ID, name: 'Team', owningSpaceId: SPACE, goal: 'g', leadAppId: LEAD_APP,
    memberSourcing: 'manual', collabMode: 'free', escalationRouting: 'user',
    status: 'idle', currentEpochId: null, createdAt: now, updatedAt: now,
  }
  store.insertTeam(team)
  const members: TeamMember[] = [
    { teamId: TEAM_ID, appId: LEAD_APP, memberName: 'lead', role: 'Lead', isLead: true, aiProvisioned: false, addedAt: now },
    { teamId: TEAM_ID, appId: RESEARCHER_APP, memberName: 'researcher', role: 'R', isLead: false, aiProvisioned: false, addedAt: now },
  ]
  for (const m of members) store.addMember(m)
}

function makeSession(active: Set<string>): OrchestrationSessionDeps {
  return {
    sendAppChatMessage: vi.fn(async () => ({ finalMessage: null })),
    isSessionActive: (key) => active.has(key),
    // Nothing here exercises mid-turn delivery; declining keeps every send on
    // the wake/mailbox path these tests are about.
    injectIntoSession: () => false,
    closeTeamSession: vi.fn(async () => {}),
    stopTeamSession: async () => false,
    getMemberSpaceId: () => SPACE,
  }
}

describe('conversation + outcome orchestration', () => {
  let dbManager: DatabaseManager
  let store: TeamStore
  let bus: MessageBus
  let active: Set<string>
  const epochMutations: TeamEpoch[] = []
  const profilePublishes: { teamId: string; appId: string }[] = []
  const record = vi.fn()
  const { onEpochEnded } = createTeamUsageObservers(record)

  function expectEndFact(epochId: string) {
    const { endedAt, endReason, outcome } = store.getEpochById(epochId)!
    expect(record).toHaveBeenCalledWith({
      kind: 'epoch_ended', eventId: `team-end:${epochId}:${endedAt}`, occurredAt: endedAt,
      context: { workKind: 'team', team: { key: TEAM_ID }, trigger: 'system', initiator: 'system', channel: 'internal', epochId },
      payload: { epochId, endReason, outcome },
    })
  }

  function build(pending?: Set<string>, lifecycle?: {
    send?: OrchestrationSessionDeps['sendAppChatMessage']
    closeSession?: OrchestrationSessionDeps['closeTeamSession']
    onTaskClosed?: (teamId: string, epochId: string) => void
    onEpochArchived?: (teamId: string, epochId: string, reason: string) => void
    closePrivateCollaborations?: (teamId: string, epochId: string) => Promise<void>
  }): Orchestration {
    active = new Set<string>()
    const session = makeSession(active)
    if (lifecycle?.send) session.sendAppChatMessage = lifecycle.send
    if (lifecycle?.closeSession) session.closeTeamSession = lifecycle.closeSession
    let orch: Orchestration
    bus = createMessageBus({
      store,
      hooks: { wakeTarget: (p) => orch.wakeTarget(p), isBusy: (k) => orch.isBusy(k) },
    })
    orch = createOrchestration({
      store, bus, session,
      onTaskClosed: lifecycle?.onTaskClosed,
      onEpochArchived: lifecycle?.onEpochArchived,
      closePrivateCollaborations: lifecycle?.closePrivateCollaborations,
      onEpochMutation: (e) => epochMutations.push(e),
      onEpochEnded,
      hasPendingEscalation: (appId) => pending?.has(appId) ?? false,
      onMemberProfileChanged: (teamId, appId) => profilePublishes.push({ teamId, appId }),
    })
    return orch
  }

  beforeEach(() => {
    dbManager = createDatabaseManager(':memory:')
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
    store = new TeamStore(db)
    seedTeam(store)
    epochMutations.length = 0
    record.mockReset()
    profilePublishes.length = 0
    broadcastToAll.mockClear()
    sendToRenderer.mockClear()
  })

  afterEach(() => { dbManager.closeAll() })

  it('accepts human follow-ups on ended and finished work but not a background wake', () => {
    const orch = build()
    const ended = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('ended-by-hand'))
    store.updateWorkItem(ended.id, { status: 'completed', endedBy: 'owner' })
    store.endEpoch(ended.id, Date.now(), 'ended', null)
    expect(orch.noteEpochTurn(TEAM_ID, ended.id, false)).toBe(false)
    expect(store.getEpochById(ended.id)?.workItem?.status).toBe('completed')
    expect(orch.noteEpochTurn(TEAM_ID, ended.id, true)).toBe(true)
    expect(store.getEpochById(ended.id)?.workItem?.status).toBe('open')

    const finished = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('finished'))
    store.updateWorkItem(finished.id, { status: 'completed' })
    store.endEpoch(finished.id, Date.now(), 'completed', null)
    expect(orch.noteEpochTurn(TEAM_ID, finished.id, true)).toBe(true)
  })

  function archiveService(orch: Orchestration) {
    return createTeamService({ store, getRuntime: () => orch, getViewerIdentity: () => 'host',
      appManager: {}, spaces: {} } as unknown as TeamServiceDeps)
  }

  it.each(['children', 'session'])('retries failed %s cleanup through archive without rewriting the end', async stage => {
    const children = vi.fn(async () => {})
    const closeSession = vi.fn(async () => {})
    const closed = vi.fn()
    const orch = build(undefined, { closeSession, closePrivateCollaborations: children, onTaskClosed: closed })
    const service = archiveService(orch)
    const { id } = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('retry'), 'Title', 'starter')
    const persist = vi.spyOn(store, 'endEpoch')
    const failing = stage === 'children' ? children : closeSession
    failing.mockRejectedValueOnce(new Error('busy'))
    await expect(service.archiveConversation(TEAM_ID, id)).rejects.toThrow()
    const first = store.getEpochById(id)!
    expect(first.workItem?.endedBy).toBe('host')
    expect(first.endedAt).not.toBeNull()
    expect(closed).toHaveBeenCalledWith(TEAM_ID, id)
    const check = () => service.archiveConversation(TEAM_ID, id, first.endedAt!)
    await expect(service.archiveConversation(TEAM_ID, id, first.endedAt! + 1)).rejects.toThrow('changed')
    await Promise.all([check(), service.archiveConversation(TEAM_ID, id)])
    await check()
    expect(store.getEpochById(id)).toEqual(first)
    expect(persist).toHaveBeenCalledTimes(1)
    expectEndFact(id)
    expect(record).toHaveBeenCalledOnce()
    expect(children).toHaveBeenCalledTimes(2)
    expect(closed).toHaveBeenCalledTimes(2)
    expect(closeSession).toHaveBeenCalledTimes(stage === 'children' ? 2 : 4)
  })

  it.each(['children', 'session'])('withdraws durable decisions despite %s failure and rechecks after restart', async stage => {
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, 'app_manager', managerMigrations)
    dbManager.runMigrations(db, 'app_runtime', runtimeMigrations)
    db.prepare(`INSERT INTO installed_apps(id, spec_id, space_id, spec_json, installed_at) VALUES (?, 'spec', ?, '{"type":"automation"}', 1)`).run(LEAD_APP, SPACE)
    let activity = new ActivityStore(db)
    function ask(entryId: string, epochId: string) {
      activity.insertRun({ runId: entryId, appId: LEAD_APP, sessionKey: entryId, status: 'waiting_user', triggerType: 'manual', startedAt: Date.now() })
      activity.insertEntry({ id: entryId, appId: LEAD_APP, runId: entryId, type: 'escalation', ts: Date.now(),
        content: { summary: 'Proceed?', teamContext: { teamId: TEAM_ID, epochId } } })
    }
    const onTaskClosed = (teamId: string, epochId: string) => activity.closeTaskEscalations(teamId, epochId)
    const fail = vi.fn(async () => {}).mockRejectedValueOnce(new Error('busy'))
    const orch = build(undefined, { onTaskClosed, ...(stage === 'children' ? { closePrivateCollaborations: fail } : { closeSession: fail }) })
    const { id } = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('restart'), 'Task', 'starter')
    ask('original', id)
    ask('other', 'another-task')
    await expect(archiveService(orch).archiveConversation(TEAM_ID, id)).rejects.toThrow()
    const recorded = store.getEpochById(id)!
    expect(activity.getEntry('original')?.content.resolution?.reason).toBe('task_closed')
    expect(() => activity.acceptDecision(LEAD_APP, 'original', { ts: 1, text: 'yes' })).toThrow(/closed/)
    ask('late', id)

    store = new TeamStore(db)
    activity = new ActivityStore(db)
    epochMutations.length = 0
    const children = vi.fn(async () => {}).mockRejectedValueOnce(new Error('still busy'))
    const closeSession = vi.fn(async () => {})
    const restarted = build(undefined, { onTaskClosed, closeSession, closePrivateCollaborations: children })
    const service = archiveService(restarted)
    const check = () => service.archiveConversation(TEAM_ID, id, recorded.endedAt!)
    await expect(service.archiveConversation(TEAM_ID, id, recorded.endedAt! + 1)).rejects.toThrow('changed')
    expect(children).not.toHaveBeenCalled()
    await expect(check()).rejects.toThrow('still busy')
    expect(activity.getEntry('late')?.content.resolution?.reason).toBe('task_closed')
    const checks = Promise.all([check(), check()])
    expect(restarted.noteEpochTurn(TEAM_ID, id, true)).toBe(false)
    await checks
    await check()
    expect(children).toHaveBeenCalledTimes(2)
    expect(closeSession).toHaveBeenCalledTimes(2)
    expect(store.getEpochById(id)).toEqual(recorded)
    expect(epochMutations).toEqual([])
    expect(restarted.noteEpochTurn(TEAM_ID, id, true)).toBe(true)
    ask('new', id)
    await expect(check()).rejects.toThrow('changed')
    expect(activity.getAllPendingEscalations().map(row => row.id).sort()).toEqual(['new', 'other'])
    expect(closeSession).toHaveBeenCalledTimes(2)
  })

  it('refuses an archive retry after the owner reopened the work', async () => {
    const children = vi.fn(async () => {}).mockRejectedValueOnce(new Error('busy'))
    const closeSession = vi.fn(async () => {})
    const orch = build(undefined, { closeSession, closePrivateCollaborations: children })
    const service = archiveService(orch)
    const { id } = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('reopened'))
    await expect(service.archiveConversation(TEAM_ID, id)).rejects.toThrow('busy')
    const end = store.getEpochById(id)!.endedAt!
    expect(orch.noteEpochTurn(TEAM_ID, id, true)).toBe(true)
    await expect(service.archiveConversation(TEAM_ID, id, end)).rejects.toThrow('changed')
    await expect(service.archiveConversation(TEAM_ID, id)).rejects.toThrow('changed')
    await expect(service.archiveConversation(TEAM_ID, id, end)).rejects.toThrow('changed')
    expect(store.getEpochById(id)?.endedAt).toBeNull()
    expect(closeSession).not.toHaveBeenCalled()
  })

  it('ending one of two active tasks lets the same member finish the other and return its reply', async () => {
    const running = new Map<string, (reply: string) => void>()
    const orch = build(undefined, {
      send: request => new Promise(resolve => {
        running.set(request.teamContext.epochId, reply => {
          running.delete(request.teamContext.epochId)
          resolve({ finalMessage: reply })
        })
      }),
      closeSession: async (appId, teamId, epochId) => {
        if (appId === RESEARCHER_APP && teamId === TEAM_ID) running.get(epochId)?.('Stopped')
      },
    })
    const first = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('first'))
    const second = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('second'))
    const ask = (epochId: string, wait: boolean) => bus.send({ teamId: TEAM_ID, epochId, fromAppId: null, to: 'researcher', message: 'Report', wait })
    await ask(first.id, false)
    const reply = ask(second.id, true)
    await vi.waitFor(() => expect(running.size).toBe(2))
    await archiveService(orch).archiveConversation(TEAM_ID, first.id)
    expect([...running.keys()]).toEqual([second.id])
    running.get(second.id)!('Second report')
    expect(await reply).toMatchObject({ message: 'Second report' })
    await vi.waitFor(() => expect(orch.getActiveEpochIds(TEAM_ID).size).toBe(0))
  })

  it('publishes only the reopened run on its first human follow-up', async () => {
    const orch = build()
    const run = await orch.startEpoch(TEAM_ID)
    await archiveService(orch).archiveConversation(TEAM_ID, run.id)
    epochMutations.length = 0
    expect(orch.noteEpochTurn(TEAM_ID, run.id, true)).toBe(true)
    expect(epochMutations).toMatchObject([{
      id: run.id, firstHumanTurnAt: expect.any(Number), endedAt: null, endReason: null,
      workItem: { status: 'open', endedBy: null },
    }])
  })

  it.each(['before cleanup', 'children', 'session'])('stops stale teardown when a replicated reopen arrives during %s', async stage => {
    const closed = vi.fn()
    const children = vi.fn(async () => { if (stage === 'children') reopen() })
    const closeSession = vi.fn(async () => { if (stage === 'session') reopen() })
    const orch = build(undefined, { closeSession, onTaskClosed: closed, closePrivateCollaborations: children })
    const { id } = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('peer-reopen'))
    store.updateWorkItem(id, { status: 'completed', endedBy: 'host' })
    store.endEpoch(id, Date.now(), 'ended', null)
    const ended = store.getEpochById(id)!
    function reopen() {
      const item = ended.workItem!
      store.upsertEpoch({ ...ended, endedAt: null, endReason: null,
        workItem: { ...item, status: 'open', endedBy: null, updatedAt: item.updatedAt + 1 } })
    }
    const closing = orch.closeEpochResources(TEAM_ID, id)
    if (stage === 'before cleanup') reopen()
    await expect(closing).rejects.toThrow(/changed/)
    expect(children).toHaveBeenCalledTimes(stage === 'before cleanup' ? 0 : 1)
    expect(closeSession).toHaveBeenCalledTimes(stage === 'session' ? 1 : 0)
    expect(closed).not.toHaveBeenCalled()
    expect(orch.noteEpochTurn(TEAM_ID, id)).toBe(true)
  })

  it('awaits private assistant teardown before releasing a completed parent and retries failures', async () => {
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const children = vi.fn(async (): Promise<void> => { await blocked; throw new Error('Private session busy') })
    const closeSession = vi.fn(async () => {})
    const closed = vi.fn()
    const orch = build(undefined, { closeSession, onTaskClosed: closed, closePrivateCollaborations: children })
    const epoch = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('private-close'))
    store.updateWorkItem(epoch.id, { status: 'completed' })
    const first = orch.closeEpochResources(TEAM_ID, epoch.id)
    await Promise.resolve()
    expect(children).toHaveBeenCalledWith(TEAM_ID, epoch.id)
    expect(closeSession).not.toHaveBeenCalled()
    expect(orch.noteEpochTurn(TEAM_ID, epoch.id, true)).toBe(false)
    release()
    await expect(first).rejects.toThrow('Private session busy')
    expect(closeSession).not.toHaveBeenCalled()
    expect(closed).not.toHaveBeenCalled()
    children.mockImplementation(async () => {})
    await orch.closeEpochResources(TEAM_ID, epoch.id)
    expect(closeSession).toHaveBeenCalledTimes(2)
    expect(closed).toHaveBeenCalledOnce()
  })

  it('archives the parent after all private sessions close even if name removal must be retried', async () => {
    const order: string[] = []
    const onTeamDeleted = vi.fn(async (teamId: string): Promise<void> => {
      order.push(`barrier:${teamId}`)
      throw new Error('USAGE_LEDGER_NOT_WRITABLE')
    })
    const orch = build(undefined, {
      closeSession: async (_appId, teamId) => { order.push(`close:${teamId}`) },
      onTaskClosed: teamId => order.push(`closed:${teamId}`),
      onEpochArchived: teamId => order.push(`archive:${teamId}`),
      closePrivateCollaborations: (teamId, epochId) => service.disposePrivateCollaborations(teamId, epochId),
    })
    const service = createTeamService({
      store, onTeamDeleted, appManager: { getApp: () => null } as never,
      spaces: { spaceExists: () => true, createMemberSpace: () => SPACE },
      listArtifacts: async () => [], proposeMembersFromGoal: async () => [],
      getRuntime: () => ({
        bus, ensureConversationEpoch: orch.ensureConversationEpoch, getObservableStatus: () => 'idle',
        closeEpochResources: (teamId: string, epochId: string) => orch.closeEpochResources(teamId, epochId, { disposing: true }),
        teamFolders: { remove: vi.fn() },
      }) as never,
    })
    const parent = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('private-deletion'))
    const child = await service.ensureCollaboration({ owningSpaceId: SPACE, title: 'Private review',
      conversationId: buildTeamSessionKey(LEAD_APP, TEAM_ID, parent.id) })
    store.addMember({ teamId: child.team.id, appId: 'helper', memberName: 'helper', role: '', isLead: false, aiProvisioned: false, addedAt: 1 })
    const nested = await service.ensureCollaboration({ owningSpaceId: SPACE, title: 'Nested review',
      conversationId: buildTeamSessionKey('helper', child.team.id, child.epochId) })
    store.updateWorkItem(parent.id, { status: 'completed' })
    await orch.sealConversationEpoch(TEAM_ID, parent.id, 'completed')
    expect(order).toEqual([`close:${nested.team.id}`, `closed:${nested.team.id}`, `barrier:${nested.team.id}`,
      `close:${child.team.id}`, `close:${child.team.id}`, `closed:${child.team.id}`,
      `close:${TEAM_ID}`, `close:${TEAM_ID}`, `closed:${TEAM_ID}`, `archive:${TEAM_ID}`])
    expect(store.getTeamById(nested.team.id)).not.toBeNull()
    expect(store.getTeamById(child.team.id)).not.toBeNull()
    await expect(service.dissolveTeam(TEAM_ID)).rejects.toThrow(/retained/)
    expect(store.getTeamById(TEAM_ID)).not.toBeNull()
    expect(store.getTeamById(child.team.id)).not.toBeNull()
    onTeamDeleted.mockResolvedValue(undefined)
    await service.disposePrivateCollaborations(TEAM_ID, parent.id)
    expect(store.getTeamById(nested.team.id)).toBeNull()
    expect(store.getTeamById(child.team.id)).toBeNull()
    expect(store.getEpochById(parent.id)?.endReason).toBe('completed')
  })

  it('disposal closes resources and decisions without rewriting history or re-entering descendant disposal', async () => {
    const children = vi.fn(async () => {})
    const closeSession = vi.fn(async () => {})
    const closed = vi.fn()
    const orch = build(undefined, { closeSession, onTaskClosed: closed, closePrivateCollaborations: children })
    const epoch = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('dispose'))
    store.updateWorkItem(epoch.id, { status: 'completed' })
    store.endEpoch(epoch.id, 20, 'completed', 'Published result', 'output')
    const history = store.getEpochById(epoch.id)
    epochMutations.length = 0
    closeSession.mockRejectedValueOnce(new Error('Session busy'))
    await expect(orch.closeEpochResources(TEAM_ID, epoch.id, { disposing: true })).rejects.toThrow(/retained/)
    expect(store.getEpochById(epoch.id)).toEqual(history)
    expect(closed).toHaveBeenCalledWith(TEAM_ID, epoch.id)
    await orch.closeEpochResources(TEAM_ID, epoch.id, { disposing: true })
    expect(children).not.toHaveBeenCalled()
    expect(closed).toHaveBeenCalledWith(TEAM_ID, epoch.id)
    expect(epochMutations).toEqual([])
    expect(store.getEpochById(epoch.id)).toEqual(history)
  })

  it('disposal closes decisions in open work without requiring a business seal', async () => {
    const closed = vi.fn()
    const orch = build(undefined, { onTaskClosed: closed })
    const epoch = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('dispose-open'))
    const history = store.getEpochById(epoch.id)
    await orch.closeEpochResources(TEAM_ID, epoch.id, { disposing: true })
    expect(closed).toHaveBeenCalledWith(TEAM_ID, epoch.id)
    expect(store.getEpochById(epoch.id)).toEqual(history)
  })

  it('replicated closure coalesces local teardown and closes decisions created while sessions stop without publishing', async () => {
    let release!: () => void
    const stopping = new Promise<void>(resolve => { release = resolve })
    const pending = new Set<string>()
    const closed = vi.fn(() => pending.clear())
    const closeSession = vi.fn(async () => {
      await stopping
      pending.add(RESEARCHER_APP)
    })
    const orch = build(pending, { closeSession, onTaskClosed: closed })
    const epoch = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('replicated-close'))
    store.updateWorkItem(epoch.id, { status: 'completed' })
    store.endEpoch(epoch.id, Date.now(), 'completed', null)
    epochMutations.length = 0
    const first = orch.closeEpochResources(TEAM_ID, epoch.id)
    const second = orch.closeEpochResources(TEAM_ID, epoch.id)
    expect(first).toBe(second)
    expect(orch.noteEpochTurn(TEAM_ID, epoch.id, true)).toBe(false)
    release()
    await first
    expect(pending.size).toBe(0)
    expect(closed).toHaveBeenCalledTimes(1)
    expect(closeSession).toHaveBeenCalledTimes(store.listMembersByTeam(TEAM_ID).length)
    expect(epochMutations).toHaveLength(0)
    expect(record).not.toHaveBeenCalled()
    expect(orch.noteEpochTurn(TEAM_ID, epoch.id, true)).toBe(true)
  })

  it('resource teardown preserves unanswered decisions while business archival closes them afterwards', async () => {
    const closed = vi.fn()
    const orch = build(undefined, { onTaskClosed: closed })
    const epoch = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('decision-life'))
    await orch.sealConversationEpoch(TEAM_ID, epoch.id, 'stopped')
    expect(closed).not.toHaveBeenCalled()
    store.updateWorkItem(epoch.id, { status: 'completed' })
    await orch.sealConversationEpoch(TEAM_ID, epoch.id, 'completed')
    expect(closed).toHaveBeenCalledWith(TEAM_ID, epoch.id)
  })

  it('normal open turns do not publish or broadcast task refreshes', () => {
    const orch = build()
    const epoch = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('quiet'))
    epochMutations.length = 0
    broadcastToAll.mockClear()
    sendToRenderer.mockClear()
    for (let index = 0; index < 20; index++) expect(orch.noteEpochTurn(TEAM_ID, epoch.id)).toBe(true)
    expect(epochMutations).toHaveLength(0)
    expect(broadcastToAll).not.toHaveBeenCalled()
    expect(sendToRenderer).not.toHaveBeenCalled()
  })

  it('clear creates a fresh context while resource pause can reuse its context', async () => {
    const orch = build()
    const key = nativeConversationChatKey('clear')
    const epoch = orch.ensureConversationEpoch(TEAM_ID, key)
    await orch.sealConversationEpoch(TEAM_ID, epoch.id, 'stopped')
    expect(orch.ensureConversationEpoch(TEAM_ID, key).id).toBe(epoch.id)
    await orch.sealConversationEpoch(TEAM_ID, epoch.id, 'cleared')
    expect(orch.noteEpochTurn(TEAM_ID, epoch.id, true)).toBe(false)
    const fresh = orch.ensureConversationEpoch(TEAM_ID, key)
    expect(fresh.id).not.toBe(epoch.id)
    expect(buildTeamSessionKey(LEAD_APP, TEAM_ID, fresh.id)).not.toBe(buildTeamSessionKey(LEAD_APP, TEAM_ID, epoch.id))
  })

  it('only human turns reopen an explicitly completed task and publish once', async () => {
    const orch = build()
    const epoch = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('archive'))
    store.updateWorkItem(epoch.id, { status: 'completed' })
    await orch.sealConversationEpoch(TEAM_ID, epoch.id, 'completed')
    epochMutations.length = 0
    expect(orch.noteEpochTurn(TEAM_ID, epoch.id)).toBe(false)
    expect(store.getEpochById(epoch.id)!.workItem!.status).toBe('completed')
    expect(orch.noteEpochTurn(TEAM_ID, epoch.id, true)).toBe(true)
    expect(store.getEpochById(epoch.id)!.workItem!.status).toBe('open')
    expect(epochMutations).toHaveLength(1)
    orch.noteEpochTurn(TEAM_ID, epoch.id, true)
    expect(epochMutations).toHaveLength(1)
  })

  it('ensureConversationEpoch creates one per chat, reuses it, and publishes a mutation', () => {
    const orch = build()
    const key = nativeConversationChatKey('u1')
    const e1 = orch.ensureConversationEpoch(TEAM_ID, key, 'My session')
    expect(e1.lifecycle).toBe('conversation')
    expect(e1.title).toBe('My session')
    // Reuse: same chat → same epoch (never a second context).
    const e2 = orch.ensureConversationEpoch(TEAM_ID, key)
    expect(e2.id).toBe(e1.id)
    // It does NOT occupy the run pointer.
    expect(store.getCurrentEpochForTeam(TEAM_ID)).toBeNull()
    // Replication capture fired for the new epoch.
    expect(epochMutations.some((e) => e.id === e1.id)).toBe(true)
  })

  it('auto-names an untitled native conversation from the person\u2019s first message', () => {
    const orch = build()
    const convo = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('u1'))
    expect(convo.title).toBeNull()
    // A bus-delivered turn must NOT name it — its input is a relayed envelope.
    orch.maybeAutoNameConversation(TEAM_ID, convo.id, false, '[Team message from Researcher] look at this')
    expect(store.getEpochById(convo.id)?.title).toBeNull()
    // The person's first message names it (whitespace collapsed).
    orch.maybeAutoNameConversation(TEAM_ID, convo.id, true, '  Who should we\n watch this week?  ')
    expect(store.getEpochById(convo.id)?.title).toBe('Who should we watch this week?')
    // A later message does NOT rename it (title set = only the first names).
    orch.maybeAutoNameConversation(TEAM_ID, convo.id, true, 'a follow-up')
    expect(store.getEpochById(convo.id)?.title).toBe('Who should we watch this week?')
  })

  it('names a conversation the person started with a NON-lead member', () => {
    const orch = build()
    const convo = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('u2'))
    // The Conversation tab lets the user pick who to talk to, so keying naming on
    // the lead left these threads unnamed until a teammate envelope named them.
    orch.maybeAutoNameConversation(TEAM_ID, convo.id, true, 'Can you check the build?')
    expect(store.getEpochById(convo.id)?.title).toBe('Can you check the build?')
  })

  it('does not auto-name a member direct chat (it labels by member name)', () => {
    const orch = build()
    const convo = orch.ensureConversationEpoch(TEAM_ID, memberChatKey(RESEARCHER_APP))
    orch.maybeAutoNameConversation(TEAM_ID, convo.id, true, 'hello there')
    expect(store.getEpochById(convo.id)?.title).toBeNull()
  })

  it('stamps last activity monotonically as turns enter an epoch', () => {
    const orch = build()
    const convo = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('u3'))
    const created = store.getEpochById(convo.id)!.lastActivityAt
    expect(created).toBe(convo.startedAt)

    const later = convo.startedAt + 60_000
    store.touchEpoch(convo.id, later)
    expect(store.getEpochById(convo.id)!.lastActivityAt).toBe(later)

    // A stamp from the past never pulls it backwards — including the one
    // noteEpochTurn writes with the current clock.
    store.touchEpoch(convo.id, convo.startedAt - 10_000)
    orch.noteEpochTurn(TEAM_ID, convo.id)
    expect(store.getEpochById(convo.id)!.lastActivityAt).toBe(later)
  })

  it('getMemberBusy lists the open epochs a member is actively serving, with labels', () => {
    const orch = build()
    const convo = orch.ensureConversationEpoch(TEAM_ID, memberChatKey(RESEARCHER_APP))
    // Not serving anything yet.
    expect(orch.getMemberBusy(RESEARCHER_APP, TEAM_ID)).toEqual([])
    // Mark the researcher's session for this conversation active.
    orch.noteEpochTurn(TEAM_ID, convo.id, true)
    active.add(buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, convo.id))
    const busy = orch.getMemberBusy(RESEARCHER_APP, TEAM_ID)
    expect(busy).toHaveLength(1)
    expect(busy[0].epochId).toBe(convo.id)
    expect(busy[0].kind).toBe('conversation')
    // A member direct-chat labels as the member's name (main-side resolved).
    expect(busy[0].label).toBe('researcher')
  })

  it('publishes the first live participation once, survives a store reload and never reopens a closed run', async () => {
    const orch = build()
    const run = await orch.startEpoch(TEAM_ID)
    const home = (reader: TeamStore) => reader.listNativeTaskEpochs(SPACE, [LEAD_APP], 10).map(row => row.id)
    expect(home(store)).toEqual([])
    epochMutations.length = 0
    orch.noteLiveHumanInput(TEAM_ID, run.id)
    orch.noteLiveHumanInput(TEAM_ID, run.id)
    expect(epochMutations).toHaveLength(1)
    expect(epochMutations[0].firstHumanTurnAt).toEqual(expect.any(Number))
    expect(home(new TeamStore(dbManager.getAppDatabase()))).toEqual([run.id])
    const directory = mkdtempSync(join(tmpdir(), 'halo-live-participation-'))
    const replica = createDatabaseManager(join(directory, 'state.db'))
    try {
      const db = replica.getAppDatabase()
      replica.runMigrations(db, MIGRATION_NAMESPACE, migrations)
      const peer = new TeamStore(db)
      seedTeam(peer)
      peer.upsertEpoch(epochMutations[0])
      expect(home(peer)).toEqual([run.id])
      replica.closeAll()
      expect(home(new TeamStore(replica.getAppDatabase()))).toEqual([run.id])
    } finally {
      replica.closeAll()
      rmSync(directory, { recursive: true, force: true })
    }
    await orch.sealEpoch(TEAM_ID, 'completed')
    const closed = store.getEpochById(run.id)
    orch.noteLiveHumanInput(TEAM_ID, run.id)
    expect(store.getEpochById(run.id)).toEqual(closed)
  })

  it('seals the conversation it was given, leaving an open run untouched', async () => {
    // Guards against sealing the team's current run instead of the
    // conversation the tool call was actually made from.
    const orch = build()
    const run = await orch.startEpoch(TEAM_ID)
    const convo = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('u1'))

    await orch.sealConversationEpoch(TEAM_ID, convo.id, 'completed', 'chat done')

    expect(store.getEpochById(convo.id)?.endedAt).not.toBeNull()
    expect(store.getEpochById(convo.id)?.summary).toBe('chat done')
    // The run is still the team's live instance.
    expect(store.getEpochById(run.id)?.endedAt).toBeNull()
    const team = store.getTeamById(TEAM_ID)!
    expect(team.currentEpochId).toBeNull()
    expect(team.status).toBe('idle')
  })

  it('ignores a second seal of an already-sealed conversation', async () => {
    const orch = build()
    const convo = orch.ensureConversationEpoch(TEAM_ID, nativeConversationChatKey('u1'))

    await orch.sealConversationEpoch(TEAM_ID, convo.id, 'completed', 'first')
    await orch.sealConversationEpoch(TEAM_ID, convo.id, 'stopped', 'second')

    const sealed = store.getEpochById(convo.id)!
    expect(sealed.endReason).toBe('completed')
    expect(sealed.summary).toBe('first')
    expect(sealed.outcome).toBeNull()
    expectEndFact(convo.id)
    expect(record).toHaveBeenCalledTimes(1)
  })

  it('classifies a produced run as "output" on seal', async () => {
    const orch = build()
    const epoch = await orch.startEpoch(TEAM_ID)
    store.insertTask({
      id: 't1', teamId: TEAM_ID, epochId: epoch.id, title: 'brief', assigneeAppId: RESEARCHER_APP,
      status: 'done', resultRef: 'brief.md', note: null, parentId: null,
      createdByAppId: LEAD_APP, createdAt: Date.now(), updatedAt: Date.now(),
    })
    await orch.sealEpoch(TEAM_ID, 'completed')
    expect(store.getEpochById(epoch.id)?.outcome).toBe('output')
    expectEndFact(epoch.id)
  })

  it('classifies a silent run as "no_action", and an errored run as "failed"', async () => {
    const orch = build()
    const e1 = await orch.startEpoch(TEAM_ID)
    await orch.sealEpoch(TEAM_ID, 'completed')
    expect(store.getEpochById(e1.id)?.outcome).toBe('no_action')
    expectEndFact(e1.id)

    const e2 = await orch.startEpoch(TEAM_ID)
    await orch.sealEpoch(TEAM_ID, 'error')
    expect(store.getEpochById(e2.id)?.outcome).toBe('failed')
    expectEndFact(e2.id)
  })

  it('a pending escalation keeps the member waiting_user AFTER the run is sealed (P0-5)', async () => {
    const pending = new Set<string>([RESEARCHER_APP])
    record.mockImplementationOnce(() => { throw new Error('observation unavailable') })
    const orch = build(pending)
    const epoch = await orch.startEpoch(TEAM_ID)
    // With a persisted escalation, the seal classifies as 'escalation'…
    await orch.sealEpoch(TEAM_ID, 'completed')
    const sealed = store.getEpochById(epoch.id)!
    expect(sealed.outcome).toBe('escalation')
    expectEndFact(epoch.id)
    expect(epochMutations).toContainEqual(sealed)
    // …and the member still reads waiting_user even though no epoch is open.
    expect(store.getCurrentEpochForTeam(TEAM_ID)).toBeNull()
    expect(orch.getMemberStatus(RESEARCHER_APP)).toBe('waiting_user')
  })

  it('reads "waiting on its owner" from the member row, so every machine shows it', async () => {
    const orch = build()
    await orch.startEpoch(TEAM_ID)

    // The owner's machine recorded the question; on any other machine this row
    // is the replicated copy. Either way the office must read it as blocked on
    // a person rather than as an idle member.
    store.updateMemberFields(TEAM_ID, RESEARCHER_APP, { awaitingDecision: true })

    expect(orch.getMemberStatus(RESEARCHER_APP)).toBe('waiting_user')
    // The run's opening wake is still in flight; let it land before the db closes.
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

  it('marks a member whose question is on the record, whatever path its turn took', () => {
    // The turn that asked may have been started by a teammate on another
    // machine, by an IM message, or by a person typing — none of those routes an
    // escalation, so the fact has to be derived rather than pushed.
    const pending = new Set<string>([RESEARCHER_APP])
    const orch = build(pending)

    orch.reconcileAwaitingDecision(RESEARCHER_APP)

    expect(store.getMember(TEAM_ID, RESEARCHER_APP)?.awaitingDecision).toBe(true)
    expect(profilePublishes).toContainEqual({ teamId: TEAM_ID, appId: RESEARCHER_APP })
  })

  it('publishes nothing when the answer has not changed', () => {
    const pending = new Set<string>([RESEARCHER_APP])
    const orch = build(pending)

    orch.reconcileAwaitingDecision(RESEARCHER_APP)
    profilePublishes.length = 0
    // Runs on every turn end — a second look at an unchanged fact must cost the
    // office nothing.
    orch.reconcileAwaitingDecision(RESEARCHER_APP)

    expect(profilePublishes).toEqual([])
  })

  it('clears the mark once the question leaves the record', () => {
    const pending = new Set<string>([RESEARCHER_APP])
    const orch = build(pending)
    orch.reconcileAwaitingDecision(RESEARCHER_APP)
    profilePublishes.length = 0

    pending.delete(RESEARCHER_APP)
    orch.reconcileAwaitingDecision(RESEARCHER_APP)

    expect(store.getMember(TEAM_ID, RESEARCHER_APP)?.awaitingDecision).toBe(false)
    expect(profilePublishes).toContainEqual({ teamId: TEAM_ID, appId: RESEARCHER_APP })
  })

  it('marks lead and non-lead alike — the escalation preference is not a second rule here', () => {
    // The preference shapes the prompt, it does not decide who answers. Reading
    // it here once gave the persisted mark and the live status opposite answers
    // for the same member: the office saw idle while its own screen said waiting.
    store.updateTeamFields(TEAM_ID, { escalationRouting: 'lead' })
    const pending = new Set<string>([RESEARCHER_APP, LEAD_APP])
    const orch = build(pending)

    orch.reconcileAwaitingDecision(RESEARCHER_APP)
    orch.reconcileAwaitingDecision(LEAD_APP)

    expect(store.getMember(TEAM_ID, RESEARCHER_APP)?.awaitingDecision).toBe(true)
    expect(store.getMember(TEAM_ID, LEAD_APP)?.awaitingDecision).toBe(true)
    // The persisted mark and the live projection must never disagree.
    expect(orch.getMemberStatus(RESEARCHER_APP)).toBe('waiting_user')
  })

  it('never writes the mark for a member another machine owns', () => {
    // That row is a replica of a fact only its owner can observe; writing it
    // here would fight the owner over it.
    const REMOTE_APP = 'app-remote'
    store.addMember({
      teamId: TEAM_ID, appId: REMOTE_APP, memberName: 'remote', role: 'R', isLead: false,
      aiProvisioned: false, addedAt: Date.now(), origin: 'remote', ownerNodeId: 'node-b',
    })
    const orch = build(new Set<string>([REMOTE_APP]))

    orch.reconcileAwaitingDecision(REMOTE_APP)

    expect(store.getMember(TEAM_ID, REMOTE_APP)?.awaitingDecision).toBe(false)
    expect(profilePublishes).toEqual([])
  })

  it('clears it when the person answers, and tells the office', async () => {
    const orch = build()
    const epoch = await orch.startEpoch(TEAM_ID)
    store.updateMemberFields(TEAM_ID, RESEARCHER_APP, { awaitingDecision: true })
    profilePublishes.length = 0

    await orch.resumeFromEscalation({ teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, response: 'yes' })

    expect(store.getMember(TEAM_ID, RESEARCHER_APP)?.awaitingDecision).toBe(false)
    expect(profilePublishes).toContainEqual({ teamId: TEAM_ID, appId: RESEARCHER_APP })
    // The answer wakes the member; let that turn settle before the db closes.
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

})
