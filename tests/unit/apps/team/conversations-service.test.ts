/**
 * Service-level tests for the conversation surface + pending-escalation
 * aggregation:
 *   - listConversations projects open conversation epochs with resolved labels,
 *     kinds, readonly flags, and active/waiting state.
 *   - openConversation mints a native session; renameConversation relabels it.
 *   - getTeamDetail carries pendingEscalations; listTeamItems counts waiting.
 *
 * A REAL in-memory TeamStore backs the runtime mock so epoch lifecycle is
 * exercised end-to-end; the App Manager + emitters are mocked.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const { broadcastToAll, sendToRenderer } = vi.hoisted(() => ({
  broadcastToAll: vi.fn(),
  sendToRenderer: vi.fn(),
}))
vi.mock('../../../../src/main/http/websocket', () => ({ broadcastToAll }))
vi.mock('../../../../src/main/foundation/window.service', () => ({ sendToRenderer }))

import { randomUUID } from 'crypto'
import { TopologyError } from '@hello-halo/agent-sdk/collaboration'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../src/main/platform/store/types'
import { TeamStore } from '../../../../src/main/apps/team/store'
import { MIGRATION_NAMESPACE, migrations } from '../../../../src/main/apps/team/migrations'
import { createTeamService } from '../../../../src/main/apps/team/service'
import type { TeamServiceDeps, PendingEscalationRecord } from '../../../../src/main/apps/team/service'
import type { Team, TeamMember, TeamEpoch, RosterBusyEntry, EpochEndReason } from '../../../../src/shared/apps/team-types'
import { nativeConversationChatKey, memberChatKey, spaceCollabChatKey } from '../../../../src/shared/apps/im-keys'

const SPACE = 'space-a'
const TEAM_ID = 'team-1'
const LEAD_APP = 'lead-app'
const MEMBER_APP = 'member-app'

function seedTeam(store: TeamStore): void {
  const now = Date.now()
  const team: Team = {
    id: TEAM_ID, name: 'Team', owningSpaceId: SPACE, goal: 'g', leadAppId: LEAD_APP,
    memberSourcing: 'manual', collabMode: 'free', escalationRouting: 'user',
    status: 'idle', currentEpochId: null, createdAt: now, updatedAt: now,
  }
  store.insertTeam(team)
  const members: TeamMember[] = [
    { teamId: TEAM_ID, appId: LEAD_APP, memberName: 'Lead', role: 'Lead', isLead: true, aiProvisioned: false, addedAt: now },
    { teamId: TEAM_ID, appId: MEMBER_APP, memberName: 'Alice', role: 'R', isLead: false, aiProvisioned: false, addedAt: now },
  ]
  for (const m of members) store.addMember(m)
}

/** Minimal runtime mock backed by the real store for epoch lifecycle. */
function makeRuntime(store: TeamStore, busyByApp: Map<string, RosterBusyEntry[]>) {
  return {
    bus: {
      resolveMemberAppId: vi.fn((_teamId: string, target: string) => target),
      assertCanContact: vi.fn(),
      send: vi.fn(async () => ({ messageId: 'delivery-1', delivery: 'queued' })),
    },
    blackboard: { postTask: vi.fn(), updateTask: vi.fn(), postFinding: vi.fn(), readBoard: vi.fn(() => ({ tasks: [], findings: [], roster: [] })) } as never,
    getMemberStatus: () => 'idle' as const,
    getObservableStatus: (teamId: string) => store.getTeamById(teamId)?.status ?? 'idle',
    getMemberBusy: (appId: string) => busyByApp.get(appId) ?? [],
    startEpoch: vi.fn(),
    ensureConversationEpoch: (teamId: string, chatKey: string, title?: string, createdBy?: string, entryAppId?: string): TeamEpoch => {
      const existing = store.getOpenConversationEpoch(teamId, chatKey)
      if (existing) return existing
      const epoch: TeamEpoch = {
        id: randomUUID(), teamId, startedAt: Date.now(), endedAt: null, endReason: null,
        summary: null, lifecycle: 'conversation', chatKey, title: title ?? null,
      }
      store.insertEpoch(epoch, 'event')
      if (createdBy || entryAppId) store.updateWorkItem(epoch.id, { ...(createdBy ? { createdBy } : {}), ...(entryAppId ? { entryAppId } : {}) })
      return epoch
    },
    renameConversationEpoch: (teamId: string, epochId: string, title: string | null) => store.renameEpoch(epochId, title),
    noteEpochTurn: vi.fn(),
    sealEpoch: vi.fn(),
    sealConversationEpoch: vi.fn(async (teamId: string, epochId: string, reason: EpochEndReason = 'stopped') => store.endEpoch(epochId, Date.now(), reason, null)),
    requestSeal: vi.fn(),
    captureReport: vi.fn(),
    buildPromptContext: vi.fn(),
    resumeFromEscalation: vi.fn(),
    checks: { viewForTeam: () => [], cancelById: vi.fn() },
  }
}

describe('TeamService — conversations + pending escalations', () => {
  let dbManager: DatabaseManager
  let store: TeamStore
  let busyByApp: Map<string, RosterBusyEntry[]>
  let pending: PendingEscalationRecord[]

  function build() {
    return createTeamService(buildDeps())
  }

  function buildDeps(): TeamServiceDeps {
    const runtime = makeRuntime(store, busyByApp)
    return {
      store,
      appManager: {
        getApp: (id: string) => [LEAD_APP, MEMBER_APP].includes(id) ? { id, spaceId: SPACE, spec: { name: id } } : null,
        listAppLocations: (spaceId?: string) => !spaceId || spaceId === SPACE ? [LEAD_APP, MEMBER_APP].map(id => ({ id, spaceId: SPACE, name: id })) : [],
      } as never,
      getRuntime: () => runtime as never,
      spaces: { spaceExists: () => true, createMemberSpace: () => 'ms' },
      listArtifacts: vi.fn(async () => []),
      proposeMembersFromGoal: vi.fn(async () => []),
      getPendingEscalations: () => pending,
      describeChatKey: () => 'WeCom Group',
    }
  }

  beforeEach(() => {
    dbManager = createDatabaseManager(':memory:')
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
    store = new TeamStore(db)
    seedTeam(store)
    busyByApp = new Map()
    pending = []
    broadcastToAll.mockClear()
    sendToRenderer.mockClear()
  })

  afterEach(() => { dbManager.closeAll() })

  it('sends as the authenticated member on the team bus, without a human trigger or synchronous wait', async () => {
    const runtime = makeRuntime(store, busyByApp)
    const svc = createTeamService({ ...buildDeps(), getRuntime: () => runtime as never })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Team work')
    await expect(svc.sendAsTeamMember({ teamId: TEAM_ID, epochId, senderAppId: MEMBER_APP, appId: LEAD_APP, message: 'Check the figures' }))
      .resolves.toEqual({ messageId: 'delivery-1', delivery: 'queued' })
    expect(runtime.bus.assertCanContact).toHaveBeenCalledWith(TEAM_ID, MEMBER_APP, LEAD_APP, 'free', epochId)
    expect(runtime.noteEpochTurn).toHaveBeenCalledWith(TEAM_ID, epochId, false)
    expect(runtime.bus.send).toHaveBeenCalledWith({ teamId: TEAM_ID, epochId, fromAppId: MEMBER_APP, to: LEAD_APP, message: 'Check the figures' })
  })

  it('offers only reachable open tasks in the sender’s scope without starting work', async () => {
    const runtime = makeRuntime(store, busyByApp)
    const svc = createTeamService({ ...buildDeps(), getRuntime: () => runtime as never })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Review')
    await svc.openConversation(TEAM_ID, 'Unassigned')
    const closed = await svc.openConversation(TEAM_ID, 'Finished')
    await svc.archiveConversation(TEAM_ID, closed.epochId)
    store.insertTask({ id: 'assignment', teamId: TEAM_ID, epochId, title: 'Check', assigneeAppId: MEMBER_APP,
      status: 'pending', resultRef: null, note: null, parentId: null, createdByAppId: LEAD_APP, createdAt: 1, updatedAt: 1 })
    const choices = () => svc.memberSendCandidates(TEAM_ID, MEMBER_APP, LEAD_APP)
    expect(choices().map(item => item.label).sort()).toEqual(['Review', 'Unassigned'])
    store.setMemberScope(TEAM_ID, MEMBER_APP, JSON.stringify({ visibility: 'assigned' }))
    expect(choices()).toEqual([{ epochId, label: 'Review' }])
    runtime.bus.assertCanContact.mockImplementationOnce(() => { throw new TopologyError(LEAD_APP) })
    expect(choices()).toEqual([])
    runtime.bus.assertCanContact.mockImplementationOnce(() => { throw new Error('Delivery unavailable') })
    expect(choices).toThrow('Delivery unavailable')
    store.setMemberScope(TEAM_ID, MEMBER_APP, JSON.stringify({ visibility: 'readonly' }))
    expect(choices()).toEqual([])
    expect(() => svc.memberSendCandidates(TEAM_ID, 'stranger', LEAD_APP)).toThrow('not a local member')
    expect(runtime.bus.send).not.toHaveBeenCalled()
    expect(runtime.noteEpochTurn).not.toHaveBeenCalled()
  })

  it('finds a temporary recipient beyond ten newer tasks without widening the sender’s scope', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'Original')
    store.participants.insert({ teamId: TEAM_ID, epochId, appId: 'helper', parentAppId: LEAD_APP,
      memberName: 'Helper', role: '', isLead: false, aiProvisioned: false, isTemporary: true, addedAt: 1 })
    for (let i = 0; i < 10; i++) {
      const newer = await svc.openConversation(TEAM_ID, `Other ${i}`)
      store.touchEpoch(newer.epochId, Date.now() + 1000 + i)
    }
    const choices = () => svc.memberSendCandidates(TEAM_ID, MEMBER_APP, 'helper')
    expect(svc.memberSendCandidates(TEAM_ID, MEMBER_APP, LEAD_APP)).toHaveLength(10)
    expect(choices()).toEqual([{ epochId, label: 'Original' }])
    store.setMemberScope(TEAM_ID, MEMBER_APP, JSON.stringify({ visibility: 'assigned' }))
    expect(choices()).toEqual([])
    store.insertTask({ id: 'assignment', teamId: TEAM_ID, epochId, title: 'Check', assigneeAppId: MEMBER_APP,
      status: 'pending', resultRef: null, note: null, parentId: null, createdByAppId: LEAD_APP, createdAt: 1, updatedAt: 1 })
    expect(choices()).toEqual([{ epochId, label: 'Original' }])
    store.setMemberScope(TEAM_ID, LEAD_APP, JSON.stringify({ contactable: 'lead-only' }))
    expect(choices()).toEqual([])
  })

  it('refuses unknown senders, unspecified work, blocked contacts and closed work without delivery', async () => {
    const runtime = makeRuntime(store, busyByApp)
    const svc = createTeamService({ ...buildDeps(), getRuntime: () => runtime as never })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Team work')
    const input = { teamId: TEAM_ID, epochId, senderAppId: MEMBER_APP, appId: LEAD_APP, message: 'Check the figures' }
    await expect(svc.sendAsTeamMember({ ...input, senderAppId: 'not-a-member' })).rejects.toThrow('not a local member')
    await expect(svc.sendAsTeamMember({ ...input, epochId: 'wrong-conversation' })).rejects.toThrow('does not belong')
    store.setMemberScope(TEAM_ID, LEAD_APP, JSON.stringify({ contactable: 'lead-only' }))
    await expect(svc.sendAsTeamMember(input)).rejects.toThrow('not allowed')
    store.setMemberScope(TEAM_ID, LEAD_APP, JSON.stringify({ contactable: 'all' }))
    runtime.bus.assertCanContact.mockImplementationOnce(() => { throw new Error('Topology denied') })
    await expect(svc.sendAsTeamMember(input)).rejects.toThrow('Topology denied')
    runtime.noteEpochTurn.mockReturnValueOnce(false)
    await expect(svc.sendAsTeamMember(input)).rejects.toThrow('does not accept team messages')
    expect(runtime.bus.send).not.toHaveBeenCalled()
  })

  it('only counts native conversations and runs a person joined for first-task guidance', async () => {
    const svc = build()
    const history = () => svc.listTeamItems(SPACE)[0].hasTaskHistory
    expect(history()).toBe(false)
    expect(svc.listTeamItems()[0]).not.toHaveProperty('hasTaskHistory')
    store.insertEpoch({ id: 'scheduled', teamId: TEAM_ID, lifecycle: 'run', startedAt: 10, endedAt: null, endReason: null, summary: null }, 'manual')
    expect(history()).toBe(false)
    store.markRunHumanTurn('scheduled', 20)
    expect(history()).toBe(true)
  })

  it('reads exact IDs and recency pages without loading unrelated tasks', async () => {
    const svc = build()
    expect(svc.listTeamItems()[0].taskSpaceIds).toEqual([SPACE])
    for (const id of ['a', 'b', 'c']) {
      store.insertEpoch({ id, teamId: TEAM_ID, lifecycle: 'run', startedAt: 10, lastActivityAt: 20, endedAt: null, endReason: null, summary: null }, 'manual')
    }
    const full = vi.spyOn(store, 'listEpochsByTeam')
    const ids = (query: Parameters<typeof svc.listConversations>[1]) => svc.listConversations(TEAM_ID, query).map(row => row.epochId)
    expect(ids({ epochIds: ['missing', 'a', 'a'] })).toEqual(['a'])
    expect(ids({ epochIds: [] })).toEqual([])
    expect(ids({ limit: 2 })).toEqual(['c', 'b'])
    expect(ids({ limit: 2, cursor: '20:b' })).toEqual(['a'])
    expect(full).not.toHaveBeenCalled()
  })

  it('pages native homepage tasks without reading whole-team histories', async () => {
    const svc = build()
    const first = await svc.openConversation(TEAM_ID, 'First', MEMBER_APP)
    const second = await svc.openConversation(TEAM_ID, 'Second', MEMBER_APP)
    const fullRead = vi.spyOn(store, 'listEpochsByTeam')
    const stats = vi.spyOn(store, 'getConversationStats')
    const page = svc.listNativeTasks({ spaceId: SPACE, limit: 1 })
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({ teamId: TEAM_ID, teamName: 'Team', spaceId: SPACE, kind: 'native' })
    expect(page.nextCursor).toBeTruthy()
    const next = svc.listNativeTasks({ spaceId: SPACE, limit: 1, cursor: page.nextCursor! })
    expect(new Set([...page.items, ...next.items].map(item => item.epochId))).toEqual(new Set([first.epochId, second.epochId]))
    expect(next.nextCursor).toBeNull()
    expect(fullRead).not.toHaveBeenCalled()
    expect(stats.mock.calls.every(call => call[2]?.length === 1 && call[3] === false)).toBe(true)
    expect(svc.listNativeTasks({ spaceId: 'other' }).items).toEqual([])
    expect(() => svc.listNativeTasks({ spaceId: 'other', cursor: page.nextCursor! })).toThrow('cursor')
    expect(() => svc.listNativeTasks({ spaceId: SPACE, limit: 0 })).toThrow('limit')
  })

  it('finds questions, failures and newly finished tasks beyond a full page of unrelated work', async () => {
    const svc = build()
    const open = async (title: string) => (await svc.openConversation(TEAM_ID, title, MEMBER_APP)).epochId
    const ask = await open('Question')
    const lost = await open('Failed')
    const done = await open('Finished')
    pending = [{ appId: MEMBER_APP, entryId: 'entry', question: 'Proceed?', teamId: TEAM_ID, epochId: ask }]
    store.insertActivity({ id: 'lost', teamId: TEAM_ID, epochId: lost, kind: 'message', actorAppId: LEAD_APP,
      targetAppId: MEMBER_APP, subject: 'Draft', body: null, refId: null, correlationId: null, status: 'undelivered', createdAt: 100 })
    const since = Date.now() + 1000
    store.endEpoch(done, since + 1, 'completed', null)
    for (let i = 0; i < 31; i++) store.touchEpoch(await open(`Other ${i}`), since - 1)
    const query = { spaceId: SPACE, scope: 'mine' as const, attentionSince: since, limit: 2 }
    const first = svc.listNativeTasks(query)
    expect(first.nextCursor).toBeTruthy()
    const last = svc.listNativeTasks({ ...query, cursor: first.nextCursor! })
    expect(last.nextCursor).toBeNull()
    const items = [...first.items, ...last.items]
    expect(items).toHaveLength(3)
    expect(items.find(item => item.epochId === ask)?.waitingForMe).toBe(true)
    expect(items.find(item => item.epochId === lost)?.failure?.activityId).toBe('lost')
    expect(items.find(item => item.epochId === done)?.finishedAt).toBe(since + 1)
  })

  it('surfaces an unanswered run only in Tasks, without treating the decision as a human turn', async () => {
    const svc = build()
    const epochId = 'scheduled'
    store.insertEpoch({ id: epochId, teamId: TEAM_ID, lifecycle: 'run', startedAt: 10, endedAt: null, endReason: null, summary: null }, 'manual')
    for (let i = 0; i < 31; i++) await svc.openConversation(TEAM_ID, `Later ${i}`, MEMBER_APP)
    pending = [{ appId: MEMBER_APP, entryId: 'approval', question: 'Proceed?', teamId: TEAM_ID, epochId }]
    const home = { spaceId: SPACE, scope: 'mine' as const, limit: 100 }
    const panel = { ...home, attentionSince: Date.now() + 1 }
    expect(svc.listNativeTasks(home).items).toHaveLength(31)
    expect(svc.listNativeTasks({ spaceId: SPACE, epochIds: [epochId] }).items).toEqual([])
    expect(svc.listNativeTasks({ ...panel, attentionTeamId: 'unrelated' }).items).toEqual([])
    expect(() => svc.listNativeTasks({ ...home, attentionTeamId: TEAM_ID })).toThrow('attentionTeamId')
    for (const query of [panel, { ...panel, attentionTeamId: TEAM_ID }, { ...home, epochIds: [epochId] }]) {
      expect(svc.listNativeTasks(query).items).toMatchObject([{ epochId, kind: 'run', waitingForMe: true, waitingMemberAppIds: [MEMBER_APP] }])
    }
    pending = []
    expect(svc.listNativeTasks(panel).items).toEqual([])
    expect(svc.listNativeTasks(home).items).toHaveLength(31)
    expect(store.getEpochById(epochId)?.firstHumanTurnAt).toBeFalsy()
  })

  it('resolves old pins within space scope without a continuation cursor', async () => {
    const svc = build()
    const old = await svc.openConversation(TEAM_ID, 'Pinned', MEMBER_APP)
    for (let i = 0; i < 31; i++) {
      const recent = await svc.openConversation(TEAM_ID, `Recent ${i}`, MEMBER_APP)
      store.touchEpoch(recent.epochId, Date.now() + 1000 + i)
    }
    expect(svc.listNativeTasks({ spaceId: SPACE }).items.map(item => item.epochId)).not.toContain(old.epochId)
    const epochIds = [old.epochId, 'missing', old.epochId]
    const page = svc.listNativeTasks({ spaceId: SPACE, epochIds, limit: 100 })
    expect(page.items.map(item => item.epochId)).toEqual([old.epochId])
    expect(page.nextCursor).toBeNull()
    expect(svc.listNativeTasks({ spaceId: 'other', epochIds }).items).toEqual([])
    expect(svc.listNativeTasks({ spaceId: SPACE, epochIds: [] })).toEqual({ items: [], nextCursor: null })
    const allIds = store.listEpochsByTeam(TEAM_ID).map(epoch => epoch.id)
    expect(svc.listNativeTasks({ spaceId: SPACE, epochIds: allIds, limit: 1 }).items).toHaveLength(1)
    expect(svc.listNativeTasks({ spaceId: SPACE, epochIds: allIds, limit: 1 }).nextCursor).toBeNull()
  })

  it.each([null, 'task', {}, [1], [''], ['   '], Array(101).fill('task')])(
    'rejects invalid exact IDs %j', epochIds => {
      const svc = build()
      const query = vi.spyOn(store, 'listNativeTaskEpochs')
      expect(() => svc.listNativeTasks({ spaceId: SPACE, epochIds: epochIds as never })).toThrow('epochIds')
      expect(query).not.toHaveBeenCalled()
    },
  )

  it('rejects exact IDs combined with even an empty cursor', () => {
    expect(() => build().listNativeTasks({ spaceId: SPACE, epochIds: [], cursor: '' })).toThrow('cursor')
  })

  it('opens independent native conversations without assigning blackboard tasks', async () => {
    const svc = build()
    const insertTask = vi.spyOn(store, 'insertTask')
    const first = await svc.openConversation(TEAM_ID, 'First request', MEMBER_APP)
    const second = await svc.openConversation(TEAM_ID, 'Second request', MEMBER_APP)
    const firstEpoch = store.getEpochById(first.epochId)!
    const secondEpoch = store.getEpochById(second.epochId)!

    expect(first.epochId).not.toBe(second.epochId)
    expect(firstEpoch).toMatchObject({ teamId: TEAM_ID, lifecycle: 'conversation', title: 'First request', endedAt: null,
      workItem: { id: first.epochId, status: 'open', entryAppId: MEMBER_APP } })
    expect(secondEpoch).toMatchObject({ teamId: TEAM_ID, lifecycle: 'conversation', title: 'Second request', endedAt: null,
      workItem: { id: second.epochId, status: 'open', entryAppId: MEMBER_APP } })
    expect(firstEpoch.chatKey).toMatch(/^native:/)
    expect(secondEpoch.chatKey).toMatch(/^native:/)
    expect(firstEpoch.chatKey).not.toBe(secondEpoch.chatKey)
    expect(store.listTasksByTeam(TEAM_ID)).toEqual([])
    expect(insertTask).not.toHaveBeenCalled()
  })

  it('conversation summaries do not materialize activity bodies or repeat member reads', async () => {
    const svc = build()
    for (let index = 0; index < 200; index++) await svc.openConversation(TEAM_ID, `Task ${index}`)
    const activities = vi.spyOn(store, 'listActivityByTeam')
    const members = vi.spyOn(store, 'listMembersByTeam')
    expect(svc.listConversations(TEAM_ID)).toHaveLength(200)
    expect(activities).not.toHaveBeenCalled()
    expect(members).toHaveBeenCalledTimes(1)
  })

  it('openConversation mints a native session, listConversations projects it', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'Weekly plan')
    const list = svc.listConversations(TEAM_ID)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ epochId, kind: 'native', label: 'Weekly plan', readonly: false })
  })

  it('projects member / IM conversations with the right kind, label and readonly', async () => {
    const svc = build()
    // A member direct thread → labels as the member's name, writable.
    store.insertEpoch({
      id: 'c-mem', teamId: TEAM_ID, startedAt: 2, endedAt: null, endReason: null, summary: null,
      lifecycle: 'conversation', chatKey: memberChatKey(MEMBER_APP),
    })
    // An IM chat → read-only, labeled via describeChatKey.
    store.insertEpoch({
      id: 'c-im', teamId: TEAM_ID, startedAt: 1, endedAt: null, endReason: null, summary: null,
      lifecycle: 'conversation', chatKey: 'instance-1:group:g123',
    })
    const list = svc.listConversations(TEAM_ID)
    const mem = list.find(c => c.epochId === 'c-mem')!
    const im = list.find(c => c.epochId === 'c-im')!
    expect(mem).toMatchObject({ kind: 'member', memberAppId: MEMBER_APP, label: 'Alice', readonly: false })
    expect(im).toMatchObject({ kind: 'im', readonly: true, label: 'WeCom Group', channel: 'im' })
  })

  it('tells how many periodic checks stand in each conversation, and says nothing when there are none', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'With checks')
    const other = await svc.openConversation(TEAM_ID, 'Without')
    const check = { teamId: TEAM_ID, epochId, targetAppId: MEMBER_APP, createdByAppId: MEMBER_APP, instruction: 'look', schedule: { kind: 'every' as const, every: '1h' }, runCount: 0, createdAt: 1, updatedAt: 1, lastRunAt: null }
    store.upsertCheck({ ...check, id: 'check-1' })
    store.upsertCheck({ ...check, id: 'check-2' })

    const list = svc.listConversations(TEAM_ID)
    expect(list.find(c => c.epochId === epochId)?.checkCount).toBe(2)
    expect(list.find(c => c.epochId === other.epochId)).not.toHaveProperty('checkCount')
  })

  it('flags a conversation active when a member is busy on it', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID)
    busyByApp.set(MEMBER_APP, [{ epochId, kind: 'conversation', label: '' }])
    expect(svc.listConversations(TEAM_ID).find(c => c.epochId === epochId)?.active).toBe(true)
  })

  it('counts work handed out by message as subtasks while the board is empty', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'Brief')
    const message = (id: string, actorAppId: string, targetAppId: string, createdAt: number) => store.insertActivity({
      id, teamId: TEAM_ID, epochId, kind: 'message', actorAppId, targetAppId, subject: 'Draft', body: null,
      refId: null, correlationId: null, status: 'sent', createdAt,
    })
    const subtasks = () => svc.listConversations(TEAM_ID).find(c => c.epochId === epochId)?.subtasks
    message('ask', LEAD_APP, MEMBER_APP, 100)
    expect(subtasks()).toEqual({ done: 0, open: 1 })
    message('answer', MEMBER_APP, LEAD_APP, 200)
    expect(subtasks()).toEqual({ done: 1, open: 0 })
    busyByApp.set(MEMBER_APP, [{ epochId, kind: 'conversation', label: '' }])
    expect(subtasks()).toEqual({ done: 0, open: 1 })
  })

  it('names a failure still holding up any unfinished task, not only the current one', async () => {
    const svc = build()
    const { epochId: stuck } = await svc.openConversation(TEAM_ID, 'Stuck')
    await svc.openConversation(TEAM_ID, 'Current')
    const act = (id: string, patch: Record<string, unknown>) => store.insertActivity({
      id, teamId: TEAM_ID, epochId: stuck, kind: 'message', actorAppId: LEAD_APP, targetAppId: MEMBER_APP, subject: 'Draft', body: null,
      refId: null, correlationId: null, status: 'sent', createdAt: 100, ...patch,
    })
    const failure = () => svc.listConversations(TEAM_ID).find(c => c.epochId === stuck)?.failure
    act('lost', { kind: 'reply', actorAppId: MEMBER_APP, targetAppId: LEAD_APP, status: 'undelivered', createdAt: 100 })
    act('lead-later', { createdAt: 200 })
    expect(failure()).toEqual({ appId: MEMBER_APP, activityId: 'lost', senderAppId: LEAD_APP })
    act('member-back', { actorAppId: MEMBER_APP, targetAppId: LEAD_APP, createdAt: 300 })
    expect(failure()?.activityId).toBe('lost')
    act('lost-again', { status: 'undelivered', createdAt: 300 })
    for (let i = 0; i < 500; i++) act(`other-${i}`, { createdAt: 301 + i })
    expect(failure()).toMatchObject({ appId: MEMBER_APP, activityId: 'lost-again' })
    expect(store.listActivityOfFailedEpochs(TEAM_ID, [stuck]).length).toBeLessThanOrEqual(3)
    act('timeout', { kind: 'reply', actorAppId: MEMBER_APP, targetAppId: LEAD_APP, status: 'timeout', createdAt: 801 })
    expect(failure()).toMatchObject({ appId: MEMBER_APP, activityId: 'timeout', timedOut: true })
  })

  it('reassesses historical handoffs on both lists without rewriting messages or hiding a later loss', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'Draft', MEMBER_APP)
    const lost = { id: 'lost', teamId: TEAM_ID, epochId, kind: 'message' as const, actorAppId: LEAD_APP, targetAppId: MEMBER_APP,
      subject: 'Draft', body: null, refId: null, correlationId: 'request', status: 'undelivered' as const, createdAt: 10 }
    store.insertActivity(lost)
    store.insertTask({ id: 'draft', teamId: TEAM_ID, epochId, title: 'Draft', assigneeAppId: MEMBER_APP, status: 'blocked',
      resultRef: null, note: null, parentId: null, createdByAppId: LEAD_APP, createdAt: 1, updatedAt: 1 })
    const alerts = () => [svc.listConversations(TEAM_ID), svc.listNativeTasks({ spaceId: SPACE }).items]
      .map(rows => rows.find(row => row.epochId === epochId)!.failure?.activityId)
    expect(alerts()).toEqual(['lost', 'lost'])
    store.updateTask('draft', { status: 'done' }, 20)
    const reply = { ...lost, kind: 'reply' as const, actorAppId: MEMBER_APP, targetAppId: LEAD_APP, status: 'ok' as const }
    store.insertActivity({ ...lost, id: 'second', correlationId: 'other', createdAt: 20 })
    expect(alerts()).toEqual(['second', 'second'])
    store.insertActivity({ ...reply, id: 'other', correlationId: 'other', createdAt: 21 })
    expect(alerts()).toEqual(['lost', 'lost'])
    store.insertActivity({ ...reply, id: 'receipt', createdAt: 22 })
    expect(alerts()).toEqual([undefined, undefined])
    store.insertActivity({ ...lost, id: 'report', kind: 'reply', createdAt: 23 })
    expect(alerts()).toEqual(['report', 'report'])
    expect(store.listActivityByEpoch(TEAM_ID, epochId).map(row => row.status)).toEqual(['undelivered', 'undelivered', 'ok', 'ok', 'undelivered'])
  })

  it.each([-3600000, 3600000])('converges after an empty reconnect with a host clock offset of %i ms', async offset => {
    const { createReplication } = await import('../../../../src/main/apps/runtime/federation/authority/replication')
    const { createLocationAwareBlackboard, confirmShadowWrite } = await import('../../../../src/main/apps/runtime/federation/authority/location-aware-blackboard')
    const { AuthorityStore } = await import('../../../../src/main/apps/federation/authority-store')
    const fed = await import('../../../../src/main/apps/federation/migrations')
    const deps = buildDeps()
    const svc = createTeamService(deps)
    const { epochId } = await svc.openConversation(TEAM_ID, 'Clock skew', LEAD_APP)
    const session = { teamId: TEAM_ID, epochId, appId: LEAD_APP }
    const hostDb = createDatabaseManager(':memory:')
    const db = hostDb.getAppDatabase()
    hostDb.runMigrations(db, MIGRATION_NAMESPACE, migrations)
    hostDb.runMigrations(db, fed.MIGRATION_NAMESPACE, fed.migrations)
    dbManager.runMigrations(dbManager.getAppDatabase(), fed.MIGRATION_NAMESPACE, fed.migrations)
    const hostStore = new TeamStore(db)
    seedTeam(hostStore)
    hostStore.insertEpoch(store.getEpochById(epochId)!, 'event')
    db.prepare("UPDATE team_members SET owner_node_id = 'worker', origin = 'remote' WHERE app_id = ?").run(LEAD_APP)
    dbManager.getAppDatabase().prepare("UPDATE teams SET host_node_id = 'host' WHERE id = ?").run(TEAM_ID)
    const common = { officeId: TEAM_ID, getTerm: () => 1, getKnownStandbyCount: () => 0,
      getOnlineStandbys: () => [], getHeir: () => null, getAuthorityNodeId: () => 'host' }
    let committed = 0
    let online = true
    const frames: import('../../../../src/main/apps/runtime/federation/protocol-m2').M2Frame[] = []
    const host = createReplication({ ...common, selfNodeId: 'host', replicaStore: hostStore, authorityStore: new AuthorityStore(db),
      getCommittedSeq: () => committed, setCommittedSeq: seq => { committed = seq },
      send: (_, frame) => frames.push(frame), broadcast: frame => frames.push(frame),
      applyMemberWrite: record => {
        hostStore.insertActivity(record.payload as unknown as import('../../../../src/shared/apps/team-types').TeamActivity)
        host.captureLocalWrite(record)
      } })
    const caughtUp = vi.fn(() => svc.reconcileTurnRecoveries(TEAM_ID))
    const worker = createReplication({ ...common, selfNodeId: 'worker', replicaStore: store,
      authorityStore: new AuthorityStore(dbManager.getAppDatabase()), getCommittedSeq: () => 0, setCommittedSeq: () => {},
      send: (_, frame) => host.handleM2Frame('worker', frame), broadcast: () => {},
      onReplicatedFid: confirmShadowWrite, onCatchupComplete: caughtUp })
    const drain = () => { while (frames.length) worker.handleM2Frame('host', frames.shift()!) }
    const runtime = deps.getRuntime()!
    runtime.blackboard.postActivity = createLocationAwareBlackboard({ base: runtime.blackboard, store, selfNodeId: 'worker',
      sendBlackboardWrite: (_, write) => {
        if (online) host.handleM2Frame('worker', { ...write, kind: 'blackboard-write', officeId: TEAM_ID, fromNode: 'worker', term: 1 })
      } }).postActivity
    vi.useFakeTimers()
    try {
      const now = 10_000_000
      const fail = (id: string, at: number) => {
        vi.setSystemTime(at)
        store.recordLocalTurnFailure(TEAM_ID, epochId, LEAD_APP, id)
        const payload = { id, teamId: TEAM_ID, epochId, actorAppId: LEAD_APP, targetAppId: MEMBER_APP, kind: 'reply' as const,
          status: 'error' as const, subject: '', refId: null, correlationId: id, body: null, createdAt: at + offset }
        hostStore.insertActivity(payload)
        host.captureLocalWrite({ teamId: TEAM_ID, epochId, op: 'post_activity', payload })
        drain()
      }
      fail('old', now)
      online = false
      vi.setSystemTime(now + 100)
      svc.recordTurnSuccess(session, now + 100)
      vi.advanceTimersByTime(30_001)
      expect(store.listActivityOfFailedEpochs(TEAM_ID, [epochId])[0].turnRecovered).toBe(true)
      expect(hostStore.listTurnReceipts(TEAM_ID, [epochId])).toHaveLength(0)
      online = true
      worker.requestCatchupFrom('host')
      expect(frames[0]).toMatchObject({ kind: 'catchup-response', entries: [] })
      drain()
      expect(caughtUp).toHaveBeenCalledOnce()
      expect(store.pendingTurnRecoveries(TEAM_ID)).toHaveLength(0)
      for (const node of [store, hostStore]) expect(node.listTurnReceipts(TEAM_ID, [epochId])).toMatchObject([{ refId: 'old' }])
      fail('new', now + 40000)
      svc.noteTurnSuccess(session, now + 200)
      for (const node of [store, hostStore]) {
        const row = node.listActivityOfFailedEpochs(TEAM_ID, [epochId])[0]
        expect(row.id).toBe('new')
        expect(row.turnRecovered).not.toBe(true)
      }
    } finally { vi.useRealTimers(); hostDb.closeAll() }
  })

  it('checks one outstanding sender per entry and acknowledges both after a local success', async () => {
    const deps = buildDeps()
    const post = vi.fn()
    deps.getRuntime()!.blackboard.postActivity = post
    const checkLocalModel = vi.fn(async () => true)
    const svc = createTeamService({ ...deps, checkLocalModel })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Two senders', LEAD_APP)
    for (const [id, createdAt] of [[MEMBER_APP, 10], ['another', 20]] as const) {
      store.insertActivity({ teamId: TEAM_ID, epochId, actorAppId: LEAD_APP, targetAppId: id, kind: 'reply',
        status: 'error', subject: '429', refId: null, correlationId: id, body: null, createdAt, id })
    }
    const failure = () => svc.listConversations(TEAM_ID).find(row => row.epochId === epochId)?.failure
    expect(failure()?.activityId).toBe('another')
    await svc.checkTaskModels(TEAM_ID, epochId)
    expect(checkLocalModel).toHaveBeenCalledOnce()
    expect(failure()?.activityId).toBe(MEMBER_APP)
    await svc.checkTaskModels(TEAM_ID, epochId)
    expect(checkLocalModel).toHaveBeenCalledTimes(2)
    expect(failure()).toBeUndefined()
    svc.recordTurnSuccess({ teamId: TEAM_ID, epochId, appId: LEAD_APP }, 30)
    expect(post.mock.calls.map(([row]) => row.refId).sort()).toEqual([MEMBER_APP, 'another'].sort())
  })

  it('keeps failures from different sender clocks independent through recovery and reconnect', async () => {
    const deps = buildDeps()
    const post = vi.fn()
    deps.getRuntime()!.blackboard.postActivity = post
    const svc = createTeamService(deps)
    const { epochId } = await svc.openConversation(TEAM_ID, 'Different senders', LEAD_APP)
    const session = { teamId: TEAM_ID, epochId, appId: LEAD_APP }
    dbManager.getAppDatabase().prepare('UPDATE teams SET host_node_id = ? WHERE id = ?').run('host', TEAM_ID)
    const failed = { teamId: TEAM_ID, epochId, actorAppId: LEAD_APP, targetAppId: MEMBER_APP, kind: 'reply' as const,
      status: 'error' as const, subject: '429', refId: null, correlationId: 'first', body: null, createdAt: 3600010, id: 'fast' }
    const task = () => svc.listConversations(TEAM_ID).find(row => row.epochId === epochId)!
    vi.useFakeTimers()
    try {
      vi.setSystemTime(10)
      store.recordLocalTurnFailure(TEAM_ID, epochId, LEAD_APP, 'first')
      store.insertActivity(failed)
      store.insertActivity({ ...failed, status: 'ok', body: 'Earlier work', id: 'closing', createdAt: 3600020 })
      vi.setSystemTime(30)
      svc.recordTurnSuccess(session, 20)
      expect(post).toHaveBeenCalledWith(expect.objectContaining({ refId: 'fast' }))
      store.recordLocalTurnFailure(TEAM_ID, epochId, LEAD_APP, 'second')
      store.insertActivity({ ...failed, targetAppId: 'another', id: 'slow', createdAt: 30, correlationId: 'second' })
      expect(task().failure?.activityId).toBe('slow')
      vi.setSystemTime(40)
      post.mockClear()
      svc.recordTurnSuccess(session, 40)
      expect(post.mock.calls.map(([row]) => row.refId).sort()).toEqual(['fast', 'slow'])
      const confirm = (id: string) => store.insertActivity({ ...failed, kind: 'turn_recovered', id: `turn-recovered:${id}`, refId: id, status: 'ok' })
      confirm('slow')
      post.mockClear()
      svc.reconcileTurnRecoveries(TEAM_ID)
      expect(post.mock.calls.map(([row]) => row.refId)).toEqual(['fast'])
      confirm('fast')
      expect(store.pendingTurnRecoveries(TEAM_ID)).toEqual([])
      expect(store.listTurnReceipts(TEAM_ID, [epochId]).map(row => row.refId).sort()).toEqual(['fast', 'slow'])
      expect(task().failure).toBeUndefined()
    } finally { vi.useRealTimers() }
  })

  it.each(['lost receipt', 'late failure'])('reconciles %s without repeating the member turn', async mode => {
    const { createLocationAwareBlackboard, confirmShadowWrite } = await import('../../../../src/main/apps/runtime/federation/authority/location-aware-blackboard')
    const deps = buildDeps()
    const svc = createTeamService(deps)
    const { epochId } = await svc.openConversation(TEAM_ID, 'Offline', LEAD_APP)
    const session = { teamId: TEAM_ID, epochId, appId: LEAD_APP }
    const failed = { teamId: TEAM_ID, epochId, actorAppId: LEAD_APP, targetAppId: MEMBER_APP, kind: 'reply' as const,
      status: 'timeout' as const, subject: '', refId: null, correlationId: 'attempt', body: null, createdAt: 10, id: 'offline' }
    dbManager.getAppDatabase().prepare('UPDATE teams SET host_node_id = ? WHERE id = ?').run('host', TEAM_ID)
    const send = vi.fn()
    const runtime = deps.getRuntime()!
    runtime.blackboard.postActivity = createLocationAwareBlackboard({ base: runtime.blackboard, store, selfNodeId: 'worker', sendBlackboardWrite: send }).postActivity
    vi.useFakeTimers()
    try {
      vi.setSystemTime(10)
      store.recordLocalTurnFailure(TEAM_ID, epochId, LEAD_APP, 'attempt')
      vi.setSystemTime(30)
      if (mode === 'lost receipt') store.insertActivity(failed)
      svc.recordTurnSuccess(session, 20)
      if (mode === 'late failure') {
        expect(send).not.toHaveBeenCalled()
        store.insertActivity(failed)
        store.insertActivity({ ...failed, id: 'even-older', createdAt: 5 })
      } else {
        expect(send).toHaveBeenCalledOnce()
        vi.advanceTimersByTime(30_001)
      }
      const restart = createTeamService(deps)
      const task = () => restart.listConversations(TEAM_ID).find(row => row.epochId === epochId)!
      expect(task().resolvedTurnIds).toEqual(['offline'])
      expect(store.listTurnReceipts(TEAM_ID, [epochId])).toEqual([])
      restart.reconcileTurnRecoveries(TEAM_ID)
      expect(send).toHaveBeenCalledTimes(mode === 'lost receipt' ? 2 : 1)
      const [, write] = send.mock.calls.at(-1)!
      expect(write.payload).toMatchObject({ kind: 'turn_recovered', refId: 'offline' })
      confirmShadowWrite(write.fid)
      store.insertActivity(write.payload)
      expect(store.pendingTurnRecoveries(TEAM_ID)).toEqual([])
      store.recordLocalTurnFailure(TEAM_ID, epochId, LEAD_APP, 'next')
      store.insertActivity({ ...failed, id: 'newer', correlationId: 'next', createdAt: 30 })
      restart.recordTurnSuccess(session, 15)
      expect(task().failure?.activityId).toBe('newer')
    } finally { vi.useRealTimers() }
  })

  it('retains a clean turn before any list read across service restarts without exposing a board act', async () => {
    const deps = buildDeps()
    const { createBlackboard } = await import('../../../../src/main/apps/runtime/team/blackboard')
    const postActivity = vi.fn(createBlackboard({ store }).postActivity)
    deps.getRuntime()!.blackboard.postActivity = postActivity
    const svc = createTeamService(deps)
    const { epochId } = await svc.openConversation(TEAM_ID, 'Retry', LEAD_APP)
    const session = { teamId: TEAM_ID, epochId, appId: LEAD_APP }
    const failed = { teamId: TEAM_ID, epochId, actorAppId: LEAD_APP, targetAppId: MEMBER_APP, kind: 'reply' as const,
      status: 'timeout' as const, subject: '', refId: null, correlationId: null, body: null, createdAt: 10, id: 'old' }
    store.insertActivity(failed)
    svc.recordTurnSuccess(session, 20)
    svc.recordTurnSuccess(session, 20)
    expect(postActivity).toHaveBeenCalledTimes(1)
    expect(store.listTurnReceipts(TEAM_ID, [epochId])).toMatchObject([{ refId: 'old' }])
    expect(store.listRecentActivityByEpoch(TEAM_ID, epochId, 1)).toEqual([failed])
    expect(store.listActivityByEpochSince(TEAM_ID, epochId, 10)).toEqual([])
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'team-recovery-'))
    const path = join(dir, 'halo.db')
    try {
      await dbManager.getAppDatabase().backup(path)
      const reopened = createDatabaseManager(path)
      try {
        const restored = new TeamStore(reopened.getAppDatabase())
        restored.deleteActivity('turn-recovered:old')
        expect(restored.listTurnReceipts(TEAM_ID, [epochId])).toEqual([])
        const reader = createTeamService({ ...buildDeps(), store: restored, getRuntime: () => makeRuntime(restored, busyByApp) as never })
        expect(reader.listConversations(TEAM_ID).find(row => row.epochId === epochId)?.resolvedTurnIds).toEqual(['old'])
      } finally {
        reopened.closeAll()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    const restart = build()
    const task = () => restart.listConversations(TEAM_ID).find(row => row.epochId === epochId)!
    expect(task().resolvedTurnIds).toEqual(['old'])
    expect(task().failure).toBeUndefined()
    store.insertActivity({ ...failed, id: 'new', createdAt: 30 })
    svc.recordTurnSuccess(session, 20)
    expect(task().failure?.activityId).toBe('new')
    expect(postActivity).toHaveBeenCalledTimes(1)
  })

  it('keeps remote history scoped to its owner and leaves delivery failures open', async () => {
    const deps = buildDeps()
    const post = vi.fn()
    deps.getRuntime()!.blackboard.postActivity = post
    const svc = createTeamService(deps)
    const { epochId } = await svc.openConversation(TEAM_ID, 'Remote', LEAD_APP)
    const session = { teamId: TEAM_ID, epochId, appId: MEMBER_APP }
    const move = dbManager.getAppDatabase().prepare("UPDATE team_members SET owner_node_id = ?, origin = 'remote' WHERE team_id = ? AND app_id = ?")
    move.run('peer', TEAM_ID, MEMBER_APP)
    svc.noteTurnSuccess(session, 20, 'peer')
    const failed = { teamId: TEAM_ID, epochId, actorAppId: MEMBER_APP, targetAppId: LEAD_APP, kind: 'reply' as const,
      status: 'error' as const, subject: '', refId: null, correlationId: null, body: null, createdAt: 10, id: 'remote' }
    store.insertActivity(failed)
    store.insertActivity({ ...failed, id: 'delivery', status: 'undelivered' })
    store.insertActivity({ ...failed, id: 'lead', actorAppId: LEAD_APP, targetAppId: MEMBER_APP })
    const resolved = () => store.listActivityOfFailedEpochs(TEAM_ID, [epochId]).filter(row => row.turnRecovered).map(row => row.id)
    expect(resolved()).toEqual([])
    expect(store.listActivityOfFailedEpochs(TEAM_ID, [epochId]).map(row => row.id).sort()).toEqual(['delivery', 'lead', 'remote'])
    move.run('replacement', TEAM_ID, MEMBER_APP)
    svc.noteTurnSuccess(session, 30, 'peer')
    expect(resolved()).toEqual([])
    expect(post).not.toHaveBeenCalled()
  })

  it('retires only an earlier failure of the same member without an office act or model check', async () => {
    const checkLocalModel = vi.fn()
    const deps = buildDeps()
    const { createBlackboard } = await import('../../../../src/main/apps/runtime/team/blackboard')
    deps.getRuntime()!.blackboard.postActivity = createBlackboard({ store }).postActivity
    const svc = createTeamService({ ...deps, checkLocalModel })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Follow up', LEAD_APP)
    const session = { teamId: TEAM_ID, epochId, appId: LEAD_APP }
    const failure = { teamId: TEAM_ID, epochId, kind: 'reply' as const, actorAppId: LEAD_APP, targetAppId: MEMBER_APP,
      subject: '429', body: null, refId: null, correlationId: null, status: 'error' as const, createdAt: 10 }
    store.insertActivity({ ...failure, id: 'first' })
    const current = () => svc.listConversations(TEAM_ID).find(row => row.epochId === epochId)!
    expect(current().failure?.activityId).toBe('first')
    svc.noteTurnSuccess({ ...session, epochId: 'other' }, 20)
    svc.noteTurnSuccess({ ...session, appId: MEMBER_APP }, 20)
    svc.noteTurnSuccess(session, 20, 'wrong-owner')
    svc.noteTurnSuccess(session, 10)
    expect(current().failure?.activityId).toBe('first')
    svc.noteTurnSuccess(session, 20)
    expect(current().failure).toBeUndefined()
    expect(current().recoveredFailureIds).toBeUndefined()
    expect(svc.listNativeTasks({ spaceId: SPACE }).items.find(row => row.epochId === epochId)?.resolvedTurnIds).toEqual(['first'])
    await svc.checkTaskModels(TEAM_ID, epochId)
    expect(checkLocalModel).not.toHaveBeenCalled()
    store.insertActivity({ ...failure, id: 'again', createdAt: 30 })
    svc.noteTurnSuccess(session, 20)
    expect(current().failure?.activityId).toBe('again')
    expect(store.listActivityByEpoch(TEAM_ID, epochId).map(row => row.id)).toEqual(['first', 'again'])
  })

  it.each([-3600000, 3600000, null])('checks a replicated failure on the member clock (offset %s)', async offset => {
    const checkLocalModel = vi.fn().mockResolvedValue(true)
    const svc = createTeamService({ ...buildDeps(), checkLocalModel })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Check model')
    dbManager.getAppDatabase().prepare("UPDATE teams SET host_node_id = 'host' WHERE id = ?").run(TEAM_ID)
    const at = 10_000_000
    vi.useFakeTimers()
    try {
      vi.setSystemTime(at)
      store.recordLocalTurnFailure(TEAM_ID, epochId, MEMBER_APP, offset === null ? 'unrelated' : 'attempt')
      store.insertActivity({ id: 'quota', teamId: TEAM_ID, epochId, kind: 'reply', actorAppId: MEMBER_APP, targetAppId: LEAD_APP,
        subject: '429 quota', body: null, refId: null, correlationId: 'attempt', status: 'error', createdAt: at + (offset ?? -3600000) })
      expect(await svc.serveModelCheck({ teamId: TEAM_ID, epochId, appId: MEMBER_APP, activityId: 'quota' }, true)).toBe(true)
      expect(checkLocalModel).toHaveBeenCalledWith(MEMBER_APP, offset === null ? null : at)
    } finally { vi.useRealTimers() }
  })

  it('only checks on entry, never completes the task, and does not clear a newer failure', async () => {
    const checkLocalModel = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    const svc = createTeamService({ ...buildDeps(), checkLocalModel })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Retry')
    const fail = (id: string, createdAt: number, subject = '429 quota') => store.insertActivity({ id, teamId: TEAM_ID, epochId, kind: 'reply',
      actorAppId: MEMBER_APP, targetAppId: LEAD_APP, subject, body: null, refId: null, correlationId: null, status: 'error', createdAt })
    const current = () => svc.listConversations(TEAM_ID).find(row => row.epochId === epochId)!
    fail('business', 1, 'Missing document')
    await svc.checkTaskModels(TEAM_ID, epochId)
    fail('quota', 2)
    expect(current().failure?.activityId).toBe('quota')
    expect(checkLocalModel).not.toHaveBeenCalled()
    await svc.checkTaskModels(TEAM_ID, epochId)
    expect(current().failure?.activityId).toBe('quota')
    await Promise.all([svc.checkTaskModels(TEAM_ID, epochId), svc.checkTaskModels(TEAM_ID, epochId)])
    expect(checkLocalModel).toHaveBeenCalledTimes(2)
    expect(current()).toMatchObject({ completed: false, recoveredFailureIds: ['quota'] })
    expect(current().failure).toBeUndefined()
    fail('second', 3)
    const pendingCheck = svc.checkTaskModels(TEAM_ID, epochId)
    fail('third', 4)
    await pendingCheck
    expect(current().failure?.activityId).toBe('third')
    expect(current().recoveredFailureIds).toBeUndefined()
    expect(await svc.serveModelCheck({ teamId: TEAM_ID, epochId, activityId: 'quota', appId: MEMBER_APP }, true)).toBe(false)
  })

  it('requires a successful turn even after all assignments have closed', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'Review')
    const assignment = { id: 'draft', teamId: TEAM_ID, epochId, title: 'Draft', assigneeAppId: MEMBER_APP,
      status: 'blocked' as const, resultRef: null, note: null, parentId: null, createdByAppId: LEAD_APP, createdAt: 1, updatedAt: 1 }
    store.insertTask(assignment)
    store.insertTask({ ...assignment, id: 'review', assigneeAppId: LEAD_APP })
    const fail = (id: string, createdAt: number) => store.insertActivity({ id, teamId: TEAM_ID, epochId, kind: 'reply',
      actorAppId: MEMBER_APP, targetAppId: LEAD_APP, subject: '429', body: null, refId: null, correlationId: null, status: 'error', createdAt })
    const failure = () => svc.listConversations(TEAM_ID).find(row => row.epochId === epochId)?.failure
    fail('quota', 10)
    expect(failure()?.activityId).toBe('quota')
    store.updateTask('draft', { status: 'done' }, 20)
    expect(failure()?.activityId).toBe('quota')
    fail('again', 30)
    expect(failure()?.activityId).toBe('again')
    store.updateTask('review', { status: 'done' }, 40)
    expect(failure()?.activityId).toBe('again')
    const reply = { teamId: TEAM_ID, epochId, kind: 'reply' as const, actorAppId: MEMBER_APP, targetAppId: LEAD_APP,
      subject: 'Report', refId: null, correlationId: 'request', status: 'ok' as const }
    store.insertActivity({ ...reply, id: 'ack', body: null, createdAt: 41 })
    expect(failure()?.activityId).toBe('again')
    store.insertActivity({ ...reply, id: 'answer', body: 'Report', createdAt: 42 })
    expect(failure()).toBeUndefined()
    expect(store.listActivityByEpoch(TEAM_ID, epochId).map(row => row.id)).toEqual(['quota', 'again', 'ack', 'answer'])
  })

  it('leaves a failure in a cleared IM chat in its history, not on the list as a stop', () => {
    const svc = build()
    for (const [id, endReason] of [['im-cleared', 'cleared'], ['im-stopped', 'stopped']] as const) {
      store.insertEpoch({
        id, teamId: TEAM_ID, startedAt: 1, endedAt: 5, endReason, summary: null,
        lifecycle: 'conversation', chatKey: `instance-1:group:${id}`,
      })
      store.insertActivity({
        id: `${id}-lost`, teamId: TEAM_ID, epochId: id, kind: 'reply', actorAppId: MEMBER_APP, targetAppId: LEAD_APP, subject: 'Draft', body: null,
        refId: null, correlationId: null, status: 'undelivered', createdAt: 100,
      })
    }
    const list = svc.listConversations(TEAM_ID)
    expect(list.find(c => c.epochId === 'im-cleared')?.failure).toBeUndefined()
    expect(list.find(c => c.epochId === 'im-stopped')?.failure).toMatchObject({ appId: MEMBER_APP, activityId: 'im-stopped-lost' })
  })

  it('projects a teammate decision as visible but not answerable on this machine', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'Review')
    store.updateMemberFields(TEAM_ID, MEMBER_APP, { awaitingDecision: true })
    store.insertActivity({
      id: 'decision-request:entry-1', teamId: TEAM_ID, epochId, kind: 'decision',
      actorAppId: MEMBER_APP, targetAppId: null, subject: 'Approve?', body: 'Approve the proposed change?',
      refId: 'entry-1', correlationId: null, status: 'escalation', createdAt: 100,
    })

    expect(svc.listConversations(TEAM_ID).find(item => item.epochId === epochId)).toMatchObject({
      waitingUser: true,
      waitingForMe: false,
      waitingMemberAppIds: [MEMBER_APP],
    })

    store.insertActivity({
      id: 'decision:entry-1', teamId: TEAM_ID, epochId, kind: 'decision',
      actorAppId: MEMBER_APP, targetAppId: null, subject: 'Approve?', body: 'Approved',
      refId: 'entry-1', correlationId: null, status: 'ok', createdAt: 200,
    })
    expect(svc.listConversations(TEAM_ID).find(item => item.epochId === epochId)).toMatchObject({
      waitingUser: false,
      waitingForMe: false,
    })
  })

  it('projects a remote decision on a joined office from roster state until its shared answer arrives', async () => {
    const svc = build()
    store.materializeJoinedOffice({
      hostNodeId: 'host-1',
      selfNodeId: 'viewer-1',
      snapshot: {
        team: { id: TEAM_ID, name: 'Team', goal: 'g', leadAppId: LEAD_APP, collabMode: 'free', hostNodeId: 'host-1' },
        members: [
          { appId: LEAD_APP, memberName: 'Lead', role: 'Lead', isLead: true, ownerNodeId: 'host-1', memberIdentity: null },
          { appId: MEMBER_APP, memberName: 'Alice', role: 'R', isLead: false, ownerNodeId: 'owner-2', memberIdentity: null, status: 'waiting_user' },
        ],
        edges: [],
      },
    })
    store.insertEpoch({
      id: 'remote-decision-task', teamId: TEAM_ID, startedAt: 100, endedAt: null, endReason: null,
      summary: null, lifecycle: 'conversation', chatKey: nativeConversationChatKey('remote-decision'),
    })
    store.insertActivity({
      id: 'decision-request:remote-entry', teamId: TEAM_ID, epochId: 'remote-decision-task', kind: 'decision',
      actorAppId: MEMBER_APP, targetAppId: null, subject: 'Approve?', body: 'Approve the remote change?',
      refId: 'remote-entry', correlationId: null, status: 'escalation', createdAt: 100,
    })

    expect(store.getMember(TEAM_ID, MEMBER_APP)?.awaitingDecision).toBe(false)
    expect(svc.listConversations(TEAM_ID).find(item => item.epochId === 'remote-decision-task')).toMatchObject({
      waitingUser: true,
      waitingForMe: false,
      waitingMemberAppIds: [MEMBER_APP],
    })

    store.insertActivity({
      id: 'decision:remote-entry', teamId: TEAM_ID, epochId: 'remote-decision-task', kind: 'decision',
      actorAppId: MEMBER_APP, targetAppId: null, subject: 'Approve?', body: 'Approved',
      refId: 'remote-entry', correlationId: null, status: 'ok', createdAt: 200,
    })
    expect(svc.listConversations(TEAM_ID).find(item => item.epochId === 'remote-decision-task')).toMatchObject({
      waitingUser: false,
      waitingForMe: false,
    })
  })

  it('merges a locally answerable decision with shared task state without duplicating its member', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'Local review')
    pending = [{
      appId: MEMBER_APP,
      entryId: 'entry-local',
      question: 'Proceed?',
      teamId: TEAM_ID,
      epochId,
    }]
    store.updateMemberFields(TEAM_ID, MEMBER_APP, { awaitingDecision: true })
    store.insertActivity({
      id: 'decision-request:entry-local', teamId: TEAM_ID, epochId, kind: 'decision',
      actorAppId: MEMBER_APP, targetAppId: null, subject: 'Proceed?', body: 'Proceed with the rollout?',
      refId: 'entry-local', correlationId: null, status: 'escalation', createdAt: 100,
    })

    expect(svc.listConversations(TEAM_ID).find(item => item.epochId === epochId)).toMatchObject({
      waitingUser: true,
      waitingForMe: true,
      waitingMemberAppIds: [MEMBER_APP],
    })
  })

  it('on a JOINED office, active is derived from the federated roster busy, not local sessions', async () => {
    const svc = build()
    // Turn TEAM_ID into a joined (shadow) office whose lead is busy on a
    // conversation — the "busy" arrives via the host's roster snapshot, since a
    // joiner has no local sessions for host-run work. Without the joined branch
    // this conversation would read idle and never enter "busy now".
    store.materializeJoinedOffice({
      hostNodeId: 'host-1',
      selfNodeId: 'self-1',
      snapshot: {
        team: { id: TEAM_ID, name: 'T', goal: 'g', leadAppId: LEAD_APP, collabMode: 'free', hostNodeId: 'host-1' },
        members: [
          {
            appId: LEAD_APP, memberName: 'Lead', role: 'Lead', isLead: true,
            ownerNodeId: 'host-1', memberIdentity: null,
            busy: [{ epochId: 'conv-joined', kind: 'conversation', label: 'topic' }],
          },
        ],
        edges: [],
      },
    })
    store.insertEpoch({
      id: 'conv-joined', teamId: TEAM_ID, startedAt: 1, endedAt: null, endReason: null, summary: null,
      lifecycle: 'conversation', chatKey: nativeConversationChatKey('u1'),
    })
    // The local runtime's getMemberBusy is empty (no local sessions), so the ONLY
    // way this is active is the federated roster busy — exactly the joiner case.
    busyByApp = new Map()
    const conv = svc.listConversations(TEAM_ID).find(c => c.epochId === 'conv-joined')
    expect(conv?.active).toBe(true)
    // The task panel reads the same busy, or it calls a task finished that the list shows running.
    const lead = svc.getEpochBoard(TEAM_ID, 'conv-joined')?.roster?.find(m => m.appId === LEAD_APP)
    expect(lead?.busy).toEqual([{ epochId: 'conv-joined', kind: 'conversation', label: 'topic' }])
  })

  it('renameConversation relabels the session', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'A')
    svc.renameConversation(TEAM_ID, epochId, 'B')
    expect(svc.listConversations(TEAM_ID).find(c => c.epochId === epochId)?.label).toBe('B')
  })

  it('refuses to rename a collaboration room, which takes its conversation\u2019s name', async () => {
    const svc = build()
    store.insertEpoch({
      id: 'room', teamId: TEAM_ID, startedAt: 1, endedAt: null, endReason: null, summary: null,
      lifecycle: 'conversation', chatKey: spaceCollabChatKey('conv-1'), title: 'First brief',
    })
    expect(() => svc.renameConversation(TEAM_ID, 'room', 'My name')).toThrow('conversation')
    expect(store.getEpochById('room')?.title).toBe('First brief')
    const { epochId } = await svc.openConversation(TEAM_ID)
    svc.renameConversation(TEAM_ID, epochId, 'Renamed')
    expect(store.getEpochById(epochId)?.title).toBe('Renamed')
  })

  it('the host checks stored authorship and credits the joined starter, not itself', async () => {
    const svc = createTeamService({ ...buildDeps(), getViewerIdentity: () => 'host' })
    const epochId = 'joined-task'
    store.insertEpoch({ id: epochId, teamId: TEAM_ID, startedAt: 1, endedAt: null, endReason: null, summary: null,
      lifecycle: 'conversation', chatKey: nativeConversationChatKey(epochId) })
    store.updateWorkItem(epochId, { createdBy: 'starter' })
    await expect(svc.archiveConversation(TEAM_ID, epochId, 'other')).rejects.toThrow('starter')
    expect(store.getEpochById(epochId)?.endedAt).toBeNull()
    await svc.archiveConversation(TEAM_ID, epochId, 'starter')
    expect(store.getEpochById(epochId)).toMatchObject({ endReason: 'ended', workItem: { endedBy: 'starter' } })
  })

  it('archiveConversation retains a completed task in the list', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID)
    await svc.archiveConversation(TEAM_ID, epochId)
    expect(svc.listConversations(TEAM_ID)).toEqual([expect.objectContaining({ epochId, completed: true })])
  })

  it('archiving unfinished work records it as ended by the viewer, apart from finished work', async () => {
    const svc = createTeamService({ ...buildDeps(), getViewerIdentity: () => 'me' })
    const { epochId } = await svc.openConversation(TEAM_ID)
    await svc.archiveConversation(TEAM_ID, epochId)
    expect(store.getEpochById(epochId)).toMatchObject({ endReason: 'ended', workItem: { status: 'completed', endedBy: 'me' } })
    const task = svc.listConversations(TEAM_ID).find(c => c.epochId === epochId)
    expect(task).toMatchObject({ completed: true, endedManually: true, endedByMe: true })
    expect(task?.endedBy).toBeUndefined()
    store.updateWorkItem(epochId, { status: 'open' })
    expect(store.getEpochById(epochId)?.workItem?.endedBy).toBeNull()
  })

  it('archiving work that already finished keeps it finished', async () => {
    const svc = createTeamService({ ...buildDeps(), getViewerIdentity: () => 'me' })
    store.insertEpoch({
      id: 'conv-done', teamId: TEAM_ID, startedAt: 1, endedAt: 5, endReason: 'completed', summary: 'Shipped',
      lifecycle: 'conversation', chatKey: nativeConversationChatKey('done'),
    })
    await svc.archiveConversation(TEAM_ID, 'conv-done')
    expect(store.getEpochById('conv-done')).toMatchObject({ endReason: 'completed', workItem: { endedBy: null } })
    expect(svc.listConversations(TEAM_ID).find(c => c.epochId === 'conv-done')?.endedManually).toBeUndefined()
  })

  it('archiving open work whose subtasks are all done records it as finished, not ended by hand', async () => {
    const svc = createTeamService({ ...buildDeps(), getViewerIdentity: () => 'me' })
    const { epochId } = await svc.openConversation(TEAM_ID)
    store.insertTask({
      id: 'task-done', teamId: TEAM_ID, epochId, title: 'Draft the brief',
      assigneeAppId: LEAD_APP, status: 'done', resultRef: null, note: null,
      parentId: null, createdByAppId: LEAD_APP, createdAt: 1, updatedAt: 1,
    })
    await svc.archiveConversation(TEAM_ID, epochId)
    expect(store.getEpochById(epochId)).toMatchObject({ endReason: 'completed', workItem: { status: 'completed', endedBy: null } })
    expect(svc.listConversations(TEAM_ID).find(c => c.epochId === epochId)?.endedManually).toBeUndefined()
  })

  it('archiving work that stopped or failed judges it by its subtasks, as the list does', async () => {
    const svc = createTeamService({ ...buildDeps(), getViewerIdentity: () => 'me' })
    const sealed = (id: string, endReason: EpochEndReason, status: 'done' | 'in_progress') => {
      store.insertEpoch({
        id, teamId: TEAM_ID, startedAt: 1, endedAt: 5, endReason, summary: null,
        lifecycle: 'conversation', chatKey: nativeConversationChatKey(id),
      })
      store.insertTask({
        id: `${id}-task`, teamId: TEAM_ID, epochId: id, title: 'Draft the brief',
        assigneeAppId: LEAD_APP, status, resultRef: null, note: null,
        parentId: null, createdByAppId: LEAD_APP, createdAt: 1, updatedAt: 1,
      })
    }
    for (const reason of ['stopped', 'error', 'timeout'] as const) {
      sealed(`done-${reason}`, reason, 'done')
      await svc.archiveConversation(TEAM_ID, `done-${reason}`)
      expect(store.getEpochById(`done-${reason}`)).toMatchObject({ endReason: 'completed', workItem: { status: 'completed', endedBy: null } })
    }
    sealed('open-stopped', 'stopped', 'in_progress')
    await svc.archiveConversation(TEAM_ID, 'open-stopped')
    expect(store.getEpochById('open-stopped')).toMatchObject({ endReason: 'ended', workItem: { endedBy: 'me' } })
  })

  it('archiving work handed out by message alone records it as ended by hand, whether or not it was answered', async () => {
    const svc = createTeamService({ ...buildDeps(), getViewerIdentity: () => 'me' })
    const message = (epochId: string, id: string, actorAppId: string, targetAppId: string, createdAt: number) => store.insertActivity({
      id, teamId: TEAM_ID, epochId, kind: 'message', actorAppId, targetAppId, subject: 'Draft', body: null,
      refId: null, correlationId: null, status: 'sent', createdAt,
    })
    const { epochId: answered } = await svc.openConversation(TEAM_ID, 'Answered')
    message(answered, 'ask-1', LEAD_APP, MEMBER_APP, 100)
    message(answered, 'answer-1', MEMBER_APP, LEAD_APP, 200)
    const { epochId: waiting } = await svc.openConversation(TEAM_ID, 'Waiting')
    message(waiting, 'ask-2', LEAD_APP, MEMBER_APP, 100)
    await svc.archiveConversation(TEAM_ID, answered)
    await svc.archiveConversation(TEAM_ID, waiting)
    expect(store.getEpochById(answered)).toMatchObject({ endReason: 'ended', workItem: { endedBy: 'me' } })
    expect(store.getEpochById(waiting)).toMatchObject({ endReason: 'ended', workItem: { endedBy: 'me' } })
  })

  it('keeps earlier open handoffs and the first unanswered ask across long exchanges', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'Long')
    const message = (id: string, actorAppId: string, targetAppId: string, createdAt: number, status: 'sent' | 'undelivered' = 'sent') => store.insertActivity({
      id, teamId: TEAM_ID, epochId, kind: 'message', actorAppId, targetAppId, subject: 'Draft', body: null,
      refId: null, correlationId: null, status, createdAt,
    })
    message('early', LEAD_APP, MEMBER_APP, 1)
    message('help', MEMBER_APP, 'helper', 2)
    message('ask', LEAD_APP, 'another', 3)
    message('answer', 'another', LEAD_APP, 4)
    message('next', LEAD_APP, 'another', 4)
    for (let i = 0; i < 350; i++) message(`follow-${i}`, LEAD_APP, 'another', 5 + i)
    message('failed', 'another', LEAD_APP, 400, 'undelivered')
    const subtasks = () => svc.listConversations(TEAM_ID).find(c => c.epochId === epochId)?.subtasks
    expect(subtasks()).toEqual({ done: 0, open: 2 })
    const pending = store.listExchangesByEpochs(TEAM_ID, [epochId])
    expect(pending.filter(row => row.createdAt === 4).map(row => row.id)).toEqual(['answer', 'next'])
    message('back', 'another', LEAD_APP, 401)
    expect(subtasks()).toEqual({ done: 1, open: 1 })
    const rows = store.listExchangesByEpochs(TEAM_ID, [epochId])
    expect(rows.length).toBeLessThan(12)
    expect(rows.map(row => row.id)).toEqual(expect.arrayContaining(['early', 'help', 'failed']))
  })

  it('settles delegations without reading report bodies into the task list', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'Long')
    store.insertActivity({
      id: 'report', teamId: TEAM_ID, epochId, kind: 'finding', actorAppId: MEMBER_APP, targetAppId: null, subject: 'Report',
      body: `Reviewed everything.\n\n${'x'.repeat(5000)}`, refId: null, correlationId: null, status: 'ok', createdAt: 100,
    })
    const [row] = store.listExchangesByEpochs(TEAM_ID, [epochId])
    expect(row).toMatchObject({ id: 'report', kind: 'finding', actorAppId: MEMBER_APP, body: null })
    expect(store.listActivityByEpoch(TEAM_ID, epochId).find(item => item.id === 'report')?.body).toContain('Reviewed everything.')
  })

  it('on a joined office, names the host owner who ended a task and refuses to end one locally', async () => {
    const svc = createTeamService({ ...buildDeps(), getViewerIdentity: () => 'me' })
    store.materializeJoinedOffice({
      hostNodeId: 'host-1',
      selfNodeId: 'viewer-1',
      snapshot: {
        team: { id: TEAM_ID, name: 'Team', goal: 'g', leadAppId: LEAD_APP, collabMode: 'free', hostNodeId: 'host-1' },
        members: [
          { appId: LEAD_APP, memberName: 'Lead', role: 'Lead', isLead: true, ownerNodeId: 'host-1', memberIdentity: 'host-person', ownerDisplayName: 'Zhang' },
        ],
        edges: [],
      },
    })
    store.upsertEpoch({
      id: 'conv-ended', teamId: TEAM_ID, startedAt: 1, endedAt: 5, endReason: 'ended', summary: null,
      lifecycle: 'conversation', chatKey: nativeConversationChatKey('ended'),
      workItem: { id: 'conv-ended', teamId: TEAM_ID, title: null, status: 'completed', createdBy: 'me', endedBy: 'host-person', createdAt: 1, updatedAt: 5 },
    })
    expect(svc.listConversations(TEAM_ID).find(c => c.epochId === 'conv-ended')).toMatchObject({ endedManually: true, endedBy: 'Zhang' })
    expect(svc.listConversations(TEAM_ID).find(c => c.epochId === 'conv-ended')?.endedByMe).toBeUndefined()
    store.insertEpoch({
      id: 'conv-open', teamId: TEAM_ID, startedAt: 1, endedAt: null, endReason: null, summary: null,
      lifecycle: 'conversation', chatKey: nativeConversationChatKey('open'),
    })
    await expect(svc.archiveConversation(TEAM_ID, 'conv-open')).rejects.toThrow('host')
    expect(store.getEpochById('conv-open')?.endedAt).toBeNull()
  })

  it('tells when a conversation was ended as done, but not when it was stopped', () => {
    const svc = build()
    store.insertEpoch({
      id: 'conv-done', teamId: TEAM_ID, startedAt: 1, endedAt: 5, endReason: 'completed', summary: 'Shipped',
      lifecycle: 'conversation', chatKey: nativeConversationChatKey('done'),
    })
    store.insertEpoch({
      id: 'conv-stopped', teamId: TEAM_ID, startedAt: 1, endedAt: 6, endReason: 'stopped', summary: null,
      lifecycle: 'conversation', chatKey: nativeConversationChatKey('stopped'),
    })
    const list = svc.listConversations(TEAM_ID)
    expect(list.find(c => c.epochId === 'conv-done')).toMatchObject({ finishedAt: 5 })
    expect(list.find(c => c.epochId === 'conv-stopped')?.finishedAt).toBeUndefined()
  })

  it('getTeamDetail carries the team\u2019s pending escalations; other teams\u2019 are excluded', async () => {
    const svc = build()
    pending = [
      { appId: MEMBER_APP, entryId: 'e1', question: 'Pick A or B?', teamId: TEAM_ID },
      { appId: 'someone-else', entryId: 'e2', question: 'unrelated', teamId: 'other-team' },
    ]
    const detail = svc.getTeamDetail(TEAM_ID)!
    expect(detail.pendingEscalations).toHaveLength(1)
    expect(detail.pendingEscalations![0]).toMatchObject({ appId: MEMBER_APP, memberName: 'Alice', question: 'Pick A or B?' })
  })

  it('listTeamItems counts waiting decisions independent of run status', async () => {
    const svc = build()
    pending = [{ appId: MEMBER_APP, entryId: 'e1', question: 'q', teamId: TEAM_ID }]
    const item = svc.listTeamItems(SPACE).find(t => t.id === TEAM_ID)!
    expect(item.waitingCount).toBe(1)
    expect(item.hasWaitingUser).toBe(true)
  })
})
