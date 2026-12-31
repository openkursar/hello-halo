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
import { openMemberFailures } from '../../../../src/shared/apps/team-failures'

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
    const board = runtime.blackboard as NonNullable<ReturnType<TeamServiceDeps['getRuntime']>>['blackboard']
    board.postActivity = input => {
      const activityId = randomUUID()
      store.insertActivity({ targetAppId: null, body: null, refId: null, correlationId: null, status: null,
        ...input, id: activityId, createdAt: 30 })
      return { activityId }
    }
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

  it('keeps IM and scheduled work out of ordinary pages, including runs with follow-ups', () => {
    const svc = build()
    const base = { teamId: TEAM_ID, endedAt: null, endReason: null, summary: null }
    for (const [id, chatKey] of [['chat', 'native:a'], ['im', 'wecom:group:room'], ['other', 'unknown:other:chat'], ['member', 'direct:m'], ['space', 'space:c']]) {
      store.insertEpoch({ ...base, id, lifecycle: 'conversation', chatKey, startedAt: 10 }, 'manual')
    }
    for (const id of ['auto', 'follow', 'event', 'http', 'manual']) {
      store.insertEpoch({ ...base, id, lifecycle: 'run', startedAt: id === 'follow' ? 100 : 20 }, id === 'event' || id === 'http' || id === 'manual' ? id : 'schedule')
      if (id === 'follow' || id === 'event') store.markRunHumanTurn(id, 101)
    }
    const query = { spaceId: SPACE, scope: 'mine' as const, sidebar: true as const, limit: 1 }
    const stats = vi.spyOn(store, 'getConversationStats')
    const page = svc.listNativeTasks(query)
    expect(page.items.map(item => item.epochId)).toEqual(['event'])
    expect(stats.mock.calls.map(call => call[2])).toEqual([['event']])
    expect(page.sources).toEqual(expect.arrayContaining([
      { teamId: TEAM_ID, source: 'im', count: 1, lastActivityAt: 10, state: 'idle' },
      { teamId: TEAM_ID, source: 'schedule', count: 2, lastActivityAt: 100, state: 'idle' },
    ]))
    const next = svc.listNativeTasks({ ...query, cursor: page.nextCursor! })
    expect(next.items.map(item => item.epochId)).toEqual(['chat'])
    expect(next.sources).toBeUndefined()
    expect(next.nextCursor).toBeNull()
    const candidates = { ...query, sidebarCandidates: true as const, limit: 2 }
    const first = svc.listNativeTasks(candidates)
    expect(first.items.map(item => item.epochId)).toEqual(['follow', 'auto'])
    expect(first.sources).toBeUndefined()
    const last = svc.listNativeTasks({ ...candidates, cursor: first.nextCursor! })
    expect(last.items.map(item => item.epochId)).toEqual(['im'])
    expect(last.nextCursor).toBeNull()
    expect(() => svc.listNativeTasks({ ...query, cursor: first.nextCursor! })).toThrow('cursor')
    expect(svc.listNativeTasks({ ...candidates, spaceId: 'other' }).items).toEqual([])
    const epochIds = ['im', 'auto', 'follow', 'member', 'space', 'manual', 'http']
    const exact = svc.listNativeTasks({ ...query, epochIds, limit: 100 })
    expect(exact.items.map(item => item.epochId)).toEqual(['follow', 'auto', 'im'])
    expect(exact.items.at(-1)).toMatchObject({ kind: 'im', readonly: true })
    expect(exact.sources).toBeUndefined()
    expect(svc.listNativeTasks({ spaceId: SPACE, epochIds }).items.map(item => item.epochId)).toEqual(['follow'])
    expect(svc.listNativeTasks({ ...query, spaceId: 'other' }).sources).toEqual([])
  })

  it('refreshes only requested visible headings without re-reading ordinary tasks', async () => {
    const svc = build()
    const ordinary = await svc.openConversation(TEAM_ID, 'First', MEMBER_APP)
    const template = store.getTeamById(TEAM_ID)!
    store.insertTeam({ ...template, id: 'other', name: 'Other team', leadAppId: null })
    store.insertTeam({ ...template, id: 'private', owningSpaceId: 'elsewhere', leadAppId: null })
    for (const teamId of [TEAM_ID, 'other', 'private']) {
      store.insertEpoch({ id: `run-${teamId}`, teamId, lifecycle: 'run', startedAt: 10, endedAt: null, endReason: null, summary: null }, 'schedule')
    }
    const query = { spaceId: SPACE, scope: 'mine' as const, sidebar: true as const, sidebarTeamIds: ['other', 'private'] }
    const read = vi.spyOn(store, 'listNativeTaskEpochs')
    const members = vi.spyOn(store, 'listMembersByTeam')
    const result = svc.listNativeTasks({ ...query, sidebarSourcesOnly: true })
    expect(result).toMatchObject({ items: [], nextCursor: null, sources: [{ teamId: 'other', count: 1 }] })
    expect(members.mock.calls.map(([teamId]) => teamId)).toEqual(['other'])
    expect(read).not.toHaveBeenCalled()
    expect(svc.listNativeTasks({ ...query, sidebarTeamIds: [] })).toMatchObject({ sources: [], items: [{ epochId: ordinary.epochId }] })
    expect(() => svc.listNativeTasks({ ...query, epochIds: ['run-other'] })).toThrow('sidebar refresh')
  })

  it('orders independent source pages by attention and honors read times and exclusions before counting', () => {
    const svc = build()
    for (const [startedAt, id] of ['ask', 'done', 'lost', 'idle'].entries()) {
      store.insertEpoch({ id, teamId: TEAM_ID, lifecycle: 'run', startedAt: startedAt + 1, endedAt: null, endReason: null, summary: null }, 'schedule')
    }
    pending = [{ appId: MEMBER_APP, entryId: 'entry', question: 'Proceed?', teamId: TEAM_ID, epochId: 'ask' }]
    store.endEpoch('done', 50, 'completed', null)
    store.touchEpoch('idle', 60)
    store.insertActivity({ id: 'lost', teamId: TEAM_ID, epochId: 'lost', kind: 'message', actorAppId: LEAD_APP,
      targetAppId: MEMBER_APP, subject: 'Draft', body: null, refId: null, correlationId: null, status: 'undelivered', createdAt: 100 })
    const query = { spaceId: SPACE, scope: 'mine' as const, sidebar: true as const, limit: 2 }
    const source = { teamId: TEAM_ID, source: 'schedule' as const }
    expect(svc.listNativeTasks(query).sources).toMatchObject([{ count: 4, state: 'waiting' }])
    const first = svc.listNativeTasks({ ...query, source })
    expect(first.items.map(item => item.epochId)).toEqual(['ask', 'lost'])
    const second = svc.listNativeTasks({ ...query, source, cursor: first.nextCursor! })
    expect(second.items.map(item => item.epochId)).toEqual(['done', 'idle'])
    expect(second.nextCursor).toBeNull()
    expect(() => svc.listNativeTasks({ ...query, cursor: first.nextCursor! })).toThrow('cursor')
    const filtered = { ...query, sidebarExclude: ['ask', 'lost'] }
    expect(svc.listNativeTasks(filtered).sources).toMatchObject([{ count: 2, state: 'completed-unseen' }])
    expect(svc.listNativeTasks({ ...filtered, sidebarSeen: { done: 50 } }).sources).toMatchObject([{ count: 2, state: 'idle' }])
    expect(svc.listNativeTasks({ ...filtered, source, sidebarSince: 50 }).items.map(item => item.epochId)).toEqual(['idle', 'done'])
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

  it('counts only posted tasks, never a request, a refusal or silence', async () => {
    const svc = build()
    const { epochId } = await svc.openConversation(TEAM_ID, 'Brief')
    const message = (id: string, actorAppId: string, targetAppId: string, createdAt: number) => store.insertActivity({
      id, teamId: TEAM_ID, epochId, kind: 'message', actorAppId, targetAppId, subject: id, body: null,
      refId: null, correlationId: null, status: 'sent', createdAt,
    })
    const subtasks = () => svc.listConversations(TEAM_ID).find(c => c.epochId === epochId)?.subtasks
    message('ask', LEAD_APP, MEMBER_APP, 100)
    expect(subtasks()).toBeUndefined()
    message('I cannot do that', MEMBER_APP, LEAD_APP, 200)
    expect(subtasks()).toBeUndefined()
    busyByApp.set(MEMBER_APP, [{ epochId, kind: 'conversation', label: '' }])
    expect(subtasks()).toBeUndefined()
    busyByApp.delete(MEMBER_APP)
    store.insertTask({ id: 'draft', teamId: TEAM_ID, epochId, title: 'Draft', assigneeAppId: MEMBER_APP, status: 'pending',
      resultRef: null, note: null, parentId: null, createdByAppId: LEAD_APP, createdAt: 1, updatedAt: 1 })
    expect(subtasks()).toEqual({ done: 0, open: 1 })
    store.updateTask('draft', { status: 'done' }, 300)
    expect(subtasks()).toEqual({ done: 1, open: 0 })
    expect(svc.listConversations(TEAM_ID).find(c => c.epochId === epochId)?.completed).toBeFalsy()
  })

  it('dismisses only the selected failure, without answering a question or restarting work', async () => {
    const deps = buildDeps()
    const runtime = deps.getRuntime()!
    const svc = createTeamService(deps)
    const { epochId } = await svc.openConversation(TEAM_ID, 'Review')
    const { epochId: other } = await svc.openConversation(TEAM_ID, 'Other')
    const failure = { teamId: TEAM_ID, epochId, kind: 'reply' as const, actorAppId: MEMBER_APP, targetAppId: LEAD_APP,
      status: 'error' as const, createdAt: 10, subject: 'failed', body: null, refId: null, correlationId: null }
    store.insertActivity({ ...failure, id: 'failed' })
    store.insertActivity({ ...failure, id: 'question', kind: 'decision', status: 'escalation', refId: 'failed' })
    await expect(svc.ignoreFailure(TEAM_ID, other, 'failed')).rejects.toThrow()
    await expect(svc.ignoreFailure(TEAM_ID, epochId, 'question')).rejects.toThrow()
    await svc.ignoreFailure(TEAM_ID, epochId, 'failed')
    const current = () => svc.listConversations(TEAM_ID).find(row => row.epochId === epochId)!
    expect(current().failure).toBeUndefined()
    expect(store.listUnansweredDecisionMembers(TEAM_ID, [epochId]).get(epochId)).toContain(MEMBER_APP)
    store.insertActivity({ ...failure, id: 'retry', createdAt: 20 })
    await svc.ignoreFailure(TEAM_ID, epochId, 'failed')
    expect(current().failure?.activityId).toBe('retry')
    expect(runtime.bus.send).not.toHaveBeenCalled()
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

  it('keeps another owner’s alert visible and refuses even a mixed selection before probing', async () => {
    const checkLocalModel = vi.fn(async () => true)
    const svc = createTeamService({ ...buildDeps(), checkLocalModel })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Connections')
    const member = store.getMember(TEAM_ID, MEMBER_APP)!
    const failure = { teamId: TEAM_ID, epochId, kind: 'reply' as const, status: 'error' as const, subject: '429 quota',
      targetAppId: null, body: null, refId: null, correlationId: null }
    store.insertActivity({ ...failure, id: 'mine', actorAppId: LEAD_APP, createdAt: 1 })
    store.insertActivity({ ...failure, id: 'theirs', actorAppId: MEMBER_APP, createdAt: 2 })
    const current = () => svc.listConversations(TEAM_ID).find(row => row.epochId === epochId)!
    expect(current().canIgnoreFailure).toBe(true)
    const pending = svc.checkTaskModels(TEAM_ID, epochId, ['theirs'])
    store.removeMember(TEAM_ID, MEMBER_APP)
    store.addMember({ ...member, origin: 'remote', ownerNodeId: 'owner-2' })
    expect(await pending).toBe(false)
    checkLocalModel.mockClear()
    expect(current().failure?.activityId).toBe('theirs')
    expect(current().canIgnoreFailure).toBeUndefined()
    await expect(svc.ignoreFailure(TEAM_ID, epochId, 'theirs')).rejects.toThrow()
    expect(await svc.checkTaskModels(TEAM_ID, epochId, ['theirs'])).toBe(false)
    expect(await svc.checkTaskModels(TEAM_ID, epochId, ['mine', 'theirs'])).toBe(false)
    expect(checkLocalModel).not.toHaveBeenCalled()
    expect(store.listFailureIgnores(TEAM_ID, epochId)).toEqual([])
    expect(await svc.checkTaskModels(TEAM_ID, epochId, ['mine'])).toBe(true)
    expect(current().failure?.activityId).toBe('theirs')
  })

  it('allows local temporary participants to be dismissed only in their own task, never probed', async () => {
    const checkLocalModel = vi.fn(async () => true)
    const svc = createTeamService({ ...buildDeps(), checkLocalModel })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Connections')
    const { epochId: other } = await svc.openConversation(TEAM_ID, 'Other')
    store.participants.insert({ ...store.getMember(TEAM_ID, MEMBER_APP)!, appId: 'temp', isTemporary: true, epochId, parentAppId: MEMBER_APP })
    for (const id of [epochId, other]) store.insertActivity({ id, teamId: TEAM_ID, epochId: id, kind: 'reply', actorAppId: 'temp',
      targetAppId: null, subject: '429 quota', body: null, refId: null, correlationId: null, status: 'error', createdAt: 1 })
    const rows = svc.listConversations(TEAM_ID)
    expect(rows.find(row => row.epochId === epochId)?.canIgnoreFailure).toBe(true)
    expect(rows.find(row => row.epochId === other)?.canIgnoreFailure).toBeUndefined()
    expect(await svc.checkTaskModels(TEAM_ID, epochId, [epochId])).toBe(false)
    expect(checkLocalModel).not.toHaveBeenCalled()
    await expect(svc.ignoreFailure(TEAM_ID, other, other)).rejects.toThrow()
    await svc.ignoreFailure(TEAM_ID, epochId, epochId)
    expect(store.listFailureIgnores(TEAM_ID, epochId)).toContainEqual(expect.objectContaining({ actorAppId: 'temp', refId: epochId, kind: 'decision' }))
  })

  it('only checks on request, shares concurrent probes and leaves failed work intact', async () => {
    const checkLocalModel = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    const svc = createTeamService({ ...buildDeps(), checkLocalModel })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Retry')
    const fail = (id: string, createdAt: number, subject = '429 quota') => store.insertActivity({ id, teamId: TEAM_ID, epochId, kind: 'reply',
      actorAppId: MEMBER_APP, targetAppId: LEAD_APP, subject, body: null, refId: null, correlationId: null, status: 'error', createdAt })
    const current = () => svc.listConversations(TEAM_ID).find(row => row.epochId === epochId)!
    fail('business', 1, 'Missing document')
    expect(await svc.checkTaskModels(TEAM_ID, epochId, ['business'])).toBe(false)
    fail('quota', 2)
    expect(current().failure?.activityId).toBe('quota')
    expect(checkLocalModel).not.toHaveBeenCalled()
    const checkQuota = () => svc.checkTaskModels(TEAM_ID, epochId, ['quota'])
    expect(await checkQuota()).toBe(false)
    expect(current().failure?.activityId).toBe('quota')
    expect(await Promise.all([checkQuota(), checkQuota()])).toEqual([true, true])
    expect(checkLocalModel).toHaveBeenCalledTimes(2)
    expect(current().completed).toBe(false)
    expect(current().failure).toBeUndefined()
    expect(store.listFailureIgnores(TEAM_ID, epochId)).toContainEqual(expect.objectContaining({
      subject: 'Model connection verified', refId: 'quota', actorAppId: MEMBER_APP,
    }))
    expect(store.listActivityByEpoch(TEAM_ID, epochId).map(row => row.id)).toEqual(['business', 'quota'])
    fail('second', 3)
    const pendingCheck = svc.checkTaskModels(TEAM_ID, epochId, ['second'])
    fail('third', 4)
    expect(await pendingCheck).toBe(false)
    expect(current().failure?.activityId).toBe('third')
    expect(await checkQuota()).toBe(false)
  })

  it('keeps an earlier undelivered message visible after a successful model check until explicitly ignored', async () => {
    const svc = createTeamService({ ...buildDeps(), checkLocalModel: async () => true })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Draft', MEMBER_APP)
    const history = () => svc.getEpochBoard(TEAM_ID, epochId)?.activities ?? []
    const alerts = () => [
      openMemberFailures(history(), new Set()).get(MEMBER_APP)?.activityId,
      svc.listConversations(TEAM_ID)[0].failure?.activityId,
      svc.listNativeTasks({ spaceId: SPACE }).items[0].failure?.activityId,
    ]
    store.insertActivity({ id: 'lost', teamId: TEAM_ID, epochId, kind: 'message', actorAppId: LEAD_APP, targetAppId: MEMBER_APP,
      subject: 'Draft', body: null, refId: null, correlationId: 'request', status: 'undelivered', createdAt: 10 })
    store.insertActivity({ id: 'quota', teamId: TEAM_ID, epochId, kind: 'reply', actorAppId: MEMBER_APP, targetAppId: LEAD_APP,
      subject: '429 quota', body: null, refId: null, correlationId: null, status: 'error', createdAt: 20 })
    expect(alerts()).toEqual(['quota', 'quota', 'quota'])
    expect(await svc.checkTaskModels(TEAM_ID, epochId, ['quota'])).toBe(true)
    expect(alerts()).toEqual(['lost', 'lost', 'lost'])
    await svc.ignoreFailure(TEAM_ID, epochId, 'lost')
    expect(alerts()).toEqual([undefined, undefined, undefined])
    expect(history().map(row => [row.id, row.status])).toEqual([['lost', 'undelivered'], ['quota', 'error']])
  })

  it('checks only the selected failures and rejects a stale selection before probing anyone', async () => {
    const checkLocalModel = vi.fn(async (appId: string) => appId === MEMBER_APP)
    const svc = createTeamService({ ...buildDeps(), checkLocalModel })
    const { epochId } = await svc.openConversation(TEAM_ID, 'Connections')
    const fail = (id: string, actorAppId: string, createdAt: number) => store.insertActivity({
      id, teamId: TEAM_ID, epochId, kind: 'reply', actorAppId, targetAppId: null, subject: '429 quota',
      body: null, refId: null, correlationId: null, status: 'error', createdAt,
    })
    fail('member', MEMBER_APP, 1)
    fail('lead', LEAD_APP, 2)
    expect(await svc.checkTaskModels(TEAM_ID, epochId, ['member'])).toBe(true)
    expect(checkLocalModel.mock.calls).toEqual([[MEMBER_APP]])
    checkLocalModel.mockClear()
    fail('replacement', MEMBER_APP, 3)
    for (const ids of [[], ['member'], ['lead', 'member'], ['lead', 'lead']]) {
      expect(await svc.checkTaskModels(TEAM_ID, epochId, ids)).toBe(false)
    }
    expect(checkLocalModel).not.toHaveBeenCalled()
    expect(store.listActivityOfFailedEpochs(TEAM_ID, [epochId]).map(row => row.id)).toEqual(['lead', 'replacement'])
    checkLocalModel.mockClear()
    expect(await svc.checkTaskModels(TEAM_ID, epochId, ['replacement', 'lead'])).toBe(false)
    expect(store.listActivityOfFailedEpochs(TEAM_ID, [epochId]).map(row => row.id)).toEqual(['lead'])
    expect(svc.listNativeTasks({ spaceId: SPACE }).items.find(task => task.epochId === epochId)?.failure?.activityId).toBe('lead')
    expect(checkLocalModel).toHaveBeenCalledTimes(2)
    expect(checkLocalModel).toHaveBeenCalledWith(LEAD_APP)
    expect(checkLocalModel).toHaveBeenCalledWith(MEMBER_APP)
  })

  it('keeps the failed execution after board updates and ignores legacy unsent answers', async () => {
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
    expect(failure()?.activityId).toBe('again')
    expect(store.listActivityByEpoch(TEAM_ID, epochId).map(row => row.id)).toEqual(['quota', 'again', 'ack'])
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
    const member = store.getMember(TEAM_ID, MEMBER_APP)!
    store.removeMember(TEAM_ID, MEMBER_APP)
    store.addMember({ ...member, origin: 'remote', ownerNodeId: 'owner-2', awaitingDecision: true })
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

  it('does not revive a closed local question when the same member awaits an answer elsewhere', async () => {
    const svc = build()
    const first = await svc.openConversation(TEAM_ID, 'First review')
    const second = await svc.openConversation(TEAM_ID, 'Second review')
    store.updateMemberFields(TEAM_ID, LEAD_APP, { awaitingDecision: true })
    store.insertActivity({
      id: 'request', teamId: TEAM_ID, epochId: first.epochId, kind: 'decision', actorAppId: LEAD_APP,
      targetAppId: null, subject: 'Keep team?', body: null, refId: 'closed', correlationId: null, status: 'escalation', createdAt: 100,
    })
    pending = [{ appId: LEAD_APP, teamId: TEAM_ID, epochId: second.epochId, entryId: 'open', question: 'Proceed?' }]
    const tasks = svc.listConversations(TEAM_ID)
    expect(tasks.find(row => row.epochId === first.epochId)).toMatchObject({ waitingUser: false, waitingForMe: false })
    expect(tasks.find(row => row.epochId === second.epochId)).toMatchObject({ waitingForMe: true, waitingMemberAppIds: [LEAD_APP] })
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

  it('distinguishes a run named after its team from an unnamed run in both lists', () => {
    const svc = build()
    store.insertEpoch({ id: 'report', teamId: TEAM_ID, lifecycle: 'run', startedAt: 1, endedAt: null, endReason: null, summary: 'Weekly report' }, 'schedule')
    const check = (hasRunTitle: boolean) => {
      const expected = { epochId: 'report', label: 'Team', hasRunTitle }
      expect(svc.listConversations(TEAM_ID)).toContainEqual(expect.objectContaining(expected))
      expect(svc.listNativeTasks({ spaceId: SPACE, sidebar: true, epochIds: ['report'] }).items[0]).toMatchObject(expected)
    }
    check(false)
    svc.renameConversation(TEAM_ID, 'report', 'Team')
    check(true)
    svc.renameConversation(TEAM_ID, 'report', null)
    check(false)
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

  it.each(['ended', 'completed'] as const)('keeps reopened work actionable after a late %s snapshot', async reason => {
    const svc = createTeamService({ ...buildDeps(), getViewerIdentity: () => 'me' })
    const { epochId } = await svc.openConversation(TEAM_ID)
    await svc.archiveConversation(TEAM_ID, epochId)
    const closed = store.getEpochById(epochId)!
    store.reopenEpoch(epochId)
    store.updateWorkItem(epochId, { status: 'open' })
    store.upsertEpoch({ ...closed, endReason: reason, title: 'Late rename' })

    const current = svc.listConversations(TEAM_ID).find(row => row.epochId === epochId)!
    expect.soft(current.finishedAt).toBeUndefined()
    expect.soft(current.endedManually).toBeUndefined()
    expect.soft(store.getEpochById(epochId)).toMatchObject({ endedAt: null, endReason: null, workItem: { status: 'open', endedBy: null } })
    await expect(svc.archiveConversation(TEAM_ID, epochId, closed.endedAt!)).rejects.toThrow('changed')
    await svc.archiveConversation(TEAM_ID, epochId)
    expect(store.getEpochById(epochId)).toMatchObject({ endReason: 'ended', workItem: { status: 'completed', endedBy: 'me' } })
  })

  it('keeps a failed end retryable after a late open rename or an older end', async () => {
    const runtime = makeRuntime(store, busyByApp)
    const svc = createTeamService({ ...buildDeps(), getRuntime: () => runtime as never, getViewerIdentity: () => 'me' })
    const { epochId } = await svc.openConversation(TEAM_ID)
    const open = store.getEpochById(epochId)!
    const end = open.startedAt + 10
    runtime.sealConversationEpoch.mockImplementationOnce(async () => {
      store.endEpoch(epochId, end, 'ended', 'Retained')
      throw new Error('Cleanup failed')
    }).mockResolvedValueOnce(undefined)
    await expect(svc.archiveConversation(TEAM_ID, epochId)).rejects.toThrow('Cleanup failed')
    const sealed = store.getEpochById(epochId)!
    store.upsertEpoch({ ...open, title: 'Late rename' })
    expect.soft(store.getEpochById(epochId)).toMatchObject({ endedAt: end, endReason: 'ended', summary: 'Retained' })
    store.upsertEpoch({ ...sealed, endedAt: end - 1, workItem: { ...sealed.workItem!, updatedAt: open.workItem!.updatedAt } })
    expect.soft(store.getEpochById(epochId)?.endedAt).toBe(end)
    const legacy = { ...sealed.workItem!, title: 'Legacy rename', updatedAt: sealed.workItem!.updatedAt + 1 }
    delete legacy.endedBy
    store.upsertEpoch({ ...sealed, title: legacy.title, workItem: legacy })
    expect.soft(svc.listConversations(TEAM_ID)[0].endedByMe).toBe(true)
    await svc.archiveConversation(TEAM_ID, epochId, end)
    expect(runtime.sealConversationEpoch).toHaveBeenCalledTimes(2)
    expect(store.getEpochById(epochId)).toMatchObject({ endedAt: end, workItem: { status: 'completed', endedBy: 'me', title: legacy.title } })
    store.upsertEpoch({ ...sealed, endedAt: end + 10, workItem: { ...legacy, updatedAt: legacy.updatedAt + 1 } })
    expect(store.getEpochById(epochId)?.workItem?.endedBy).toBeNull()
  })

  it('reads an older manual end behind a stored open task as reopened and records a fresh end', async () => {
    const runtime = makeRuntime(store, busyByApp)
    const svc = createTeamService({ ...buildDeps(), getRuntime: () => runtime as never, getViewerIdentity: () => 'me' })
    const { epochId } = await svc.openConversation(TEAM_ID)
    const open = store.getEpochById(epochId)!
    const oldEnd = open.startedAt + 1
    dbManager.getAppDatabase().prepare(`UPDATE team_epochs SET ended_at = ?, end_reason = 'ended', task_updated_at = ? WHERE id = ?`)
      .run(oldEnd, oldEnd + 1, epochId)
    expect.soft(svc.listConversations(TEAM_ID)[0].finishedAt).toBeUndefined()
    expect.soft(store.getOpenConversationEpoch(TEAM_ID, open.chatKey!)?.id).toBe(epochId)
    expect.soft(store.getEpochById(epochId)).toMatchObject({ endedAt: null, endReason: null })
    runtime.sealConversationEpoch.mockImplementationOnce(async () => {
      if (store.getEpochById(epochId)?.endReason !== 'ended') store.endEpoch(epochId, oldEnd + 10, 'ended', null)
    })
    await svc.archiveConversation(TEAM_ID, epochId)
    expect(store.getEpochById(epochId)).toMatchObject({ endedAt: oldEnd + 10, workItem: { status: 'completed', endedBy: 'me' } })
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

  it('records a manual end even when every posted subtask is done', async () => {
    const svc = createTeamService({ ...buildDeps(), getViewerIdentity: () => 'me' })
    const { epochId } = await svc.openConversation(TEAM_ID)
    store.insertTask({
      id: 'task-done', teamId: TEAM_ID, epochId, title: 'Draft the brief',
      assigneeAppId: LEAD_APP, status: 'done', resultRef: null, note: null,
      parentId: null, createdByAppId: LEAD_APP, createdAt: 1, updatedAt: 1,
    })
    await svc.archiveConversation(TEAM_ID, epochId)
    expect(store.getEpochById(epochId)).toMatchObject({ endReason: 'ended', workItem: { status: 'completed', endedBy: 'me' } })
    expect(svc.listConversations(TEAM_ID).find(c => c.epochId === epochId)?.endedManually).toBe(true)
  })

  it('records a manual end after a stop or failure regardless of subtask status', async () => {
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
      expect(store.getEpochById(`done-${reason}`)).toMatchObject({ endReason: 'ended', workItem: { status: 'completed', endedBy: 'me' } })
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

  it('does not infer a plan from long exchanges or findings', async () => {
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
    expect(subtasks()).toBeUndefined()
    message('back', 'another', LEAD_APP, 401)
    store.insertActivity({
      id: 'report', teamId: TEAM_ID, epochId, kind: 'finding', actorAppId: MEMBER_APP, targetAppId: null, subject: 'Report',
      body: `Reviewed everything.\n\n${'x'.repeat(5000)}`, refId: null, correlationId: null, status: 'ok', createdAt: 100,
    })
    expect(subtasks()).toBeUndefined()
    expect(store.listActivityByEpoch(TEAM_ID, epochId).find(item => item.id === 'report')?.body).toContain('Reviewed everything.')
  })

  it('distinguishes a replicated host closure from a local archive on a joined office', async () => {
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
    await expect(svc.archiveConversation(TEAM_ID, 'conv-ended', 5)).rejects.toThrow('host')
    await svc.archiveConversation(TEAM_ID, 'conv-open')
    expect(svc.listConversations(TEAM_ID).find(c => c.epochId === 'conv-open')).toMatchObject({ endedManually: true, endedByMe: true })
    expect(store.getEpochById('conv-ended')?.endedAt).toBe(5)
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
