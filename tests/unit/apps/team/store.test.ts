/**
 * Unit tests for apps/team (data layer)
 *
 * Covers the TeamStore CRUD surface for all six tables plus the migration run:
 * - table creation + migration application
 * - CRUD round-trips for every table
 * - UNIQUE constraints (team name per space, memberName per team)
 * - edge isAllowed permission check (structured mode)
 * - findings append-only ordering
 * - epoch start/end and current-epoch lookup
 *
 * Uses isolated databases, file-backed only for restart coverage.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../src/main/platform/store/types'
import { TeamStore } from '../../../../src/main/apps/team/store'
import { ConversationCategoryStore } from '../../../../src/main/services/conversation-category-store'
import { MIGRATION_NAMESPACE, migrations } from '../../../../src/main/apps/team/migrations'
import type {
  Team,
  TeamMember,
  TeamEdge,
  BlackboardTask,
  BlackboardFinding,
  TeamEpoch,
  TeamToolAudit,
  NativeTaskScope,
} from '../../../../src/main/apps/team/types'

// ============================================
// Fixtures
// ============================================

const SPACE_A = 'space-a'
const SPACE_B = 'space-b'

function makeTeam(overrides?: Partial<Team>): Team {
  const now = Date.now()
  return {
    id: 'team-1',
    name: 'Research Team',
    owningSpaceId: SPACE_A,
    goal: 'Build a competitor brief',
    leadAppId: null,
    memberSourcing: 'manual',
    collabMode: 'structured',
    escalationRouting: 'user',
    status: 'idle',
    currentEpochId: null,
    createdAt: now,
    updatedAt: now,
    hostNodeId: null,
    ephemeral: false,
    coordinatorConversationId: null,
    ...overrides,
  }
}

function makeMember(overrides?: Partial<TeamMember>): TeamMember {
  return {
    teamId: 'team-1',
    appId: 'app-1',
    memberName: 'researcher',
    role: 'Research',
    isLead: false,
    aiProvisioned: false,
    addedAt: Date.now(),
    ...overrides,
  }
}

function makeEpoch(overrides?: Partial<TeamEpoch>): TeamEpoch {
  return {
    id: 'epoch-1',
    teamId: 'team-1',
    startedAt: Date.now(),
    endedAt: null,
    endReason: null,
    summary: null,
    lifecycle: 'run',
    chatKey: null,
    title: null,
    outcome: null,
    triggerType: 'manual',
    ...overrides,
  }
}

function makeTask(overrides?: Partial<BlackboardTask>): BlackboardTask {
  const now = Date.now()
  return {
    id: 'task-1',
    teamId: 'team-1',
    epochId: 'epoch-1',
    title: 'Scrape competitors',
    assigneeAppId: 'app-1',
    status: 'pending',
    resultRef: null,
    note: null,
    parentId: null,
    createdByAppId: 'lead-app',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeFinding(overrides?: Partial<BlackboardFinding>): BlackboardFinding {
  return {
    id: 'finding-1',
    teamId: 'team-1',
    epochId: 'epoch-1',
    authorAppId: 'app-1',
    body: 'Found three competitors',
    ref: null,
    createdAt: Date.now(),
    ...overrides,
  }
}

// ============================================
// Setup
// ============================================

describe('TeamStore', () => {
  let dbManager: DatabaseManager
  let store: TeamStore

  beforeEach(() => {
    dbManager = createDatabaseManager(':memory:')
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
    store = new TeamStore(db)
  })

  afterEach(() => {
    dbManager.closeAll()
  })

  // ===========================================================================
  // Migration / table creation
  // ===========================================================================

  describe('the owner\u2019s record of borrowed work', () => {
    const entry = (over: Partial<TeamToolAudit> = {}): TeamToolAudit => ({
      id: 'a1',
      teamId: 'team-1',
      epochId: 'epoch-1',
      appId: 'worker',
      actorAppId: 'their-agent',
      external: true,
      toolName: 'Bash',
      detail: 'npm run build',
      decision: 'allowed',
      reason: null,
      createdAt: 1000,
      ...over,
    })

    it('round-trips a call and reads newest first', () => {
      store.insertToolAudit(entry({ id: 'a1', createdAt: 1000 }))
      store.insertToolAudit(entry({ id: 'a2', createdAt: 2000, decision: 'denied', reason: 'not granted' }))

      const rows = store.listToolAudit('team-1')
      expect(rows.map(r => r.id)).toEqual(['a2', 'a1'])
      expect(rows[0]).toMatchObject({ decision: 'denied', reason: 'not granted', external: true })
    })

    it('narrows to one digital human', () => {
      store.insertToolAudit(entry({ id: 'a1', appId: 'worker' }))
      store.insertToolAudit(entry({ id: 'a2', appId: 'other' }))

      expect(store.listToolAudit('team-1', { appId: 'worker' }).map(r => r.id)).toEqual(['a1'])
    })

    it('ignores a row it already holds instead of throwing', () => {
      store.insertToolAudit(entry())
      expect(() => store.insertToolAudit(entry())).not.toThrow()
      expect(store.listToolAudit('team-1')).toHaveLength(1)
    })

    it('drops rows past a cutoff \u2014 a record for review, not forever', () => {
      store.insertToolAudit(entry({ id: 'old', createdAt: 100 }))
      store.insertToolAudit(entry({ id: 'new', createdAt: 5000 }))

      expect(store.pruneToolAudit(1000)).toBe(1)
      expect(store.listToolAudit('team-1').map(r => r.id)).toEqual(['new'])
    })

    it('never leaves this machine: it is absent from the office replication snapshot', () => {
      // team_activity replicates office-wide; this table deliberately does not,
      // because it describes the owner's computer rather than the office.
      store.insertToolAudit(entry())
      expect(store.listActivityByTeam('team-1')).toHaveLength(0)
    })
  })

  describe('native homepage task scope', () => {
    it('windows only visible organized tasks and excludes the same owner’s rows from both source queries', () => {
      const categories = new ConversationCategoryStore(dbManager)
      store.insertTeam(makeTeam())
      store.addMember(makeMember())
      const ref = (epochId: string) => ({ kind: 'team' as const, teamId: 'team-1', epochId })
      const filed = ['pin', 'hidden', 'waiting', 'finished', 'older', 'latest']
      for (const [index, id] of [...filed, 'other'].entries()) {
        store.insertEpoch(makeEpoch({ id, startedAt: index + 1,
          ...(id === 'finished' ? { endedAt: 30, endReason: 'completed' as const } : {}) }), 'schedule')
      }
      categories.apply(SPACE_A, 'owner', { edit: { type: 'create', group: { id: 'x', name: 'X' } },
        moves: [...filed, 'missing'].map(id => ({ ref: ref(id), categoryId: 'x', expected: null })) })
      categories.apply(SPACE_A, 'owner', { state: { type: 'pin', ref: ref('pin'), pinned: true } })
      categories.apply(SPACE_A, 'owner', { state: { type: 'hide', ref: ref('hidden') } })
      categories.apply(SPACE_A, 'another', { state: { type: 'hide', ref: ref('other') } })
      const limits = { 'category:x': 1, 'location:team:team-1': 1 }
      const pending = [{ ...ref('waiting'), appId: 'app-1' }, { ...ref('older'), appId: 'missing' }]
      const rows = store.listOrganizationTaskWindows(SPACE_A, 'owner', [], pending, limits, 20)
      expect(Object.fromEntries(rows.map(r => [r.bucket, r.total]))).toEqual({
        'category:x': 4, 'location:team:team-1': 5, 'hidden:team:team-1': 1,
      })
      expect([...new Set(rows.filter(r => r.includeRef).map(r => r.epochId))].sort()).toEqual(['finished', 'hidden', 'latest', 'pin', 'waiting'])
      const closed = store.listOrganizationTaskWindows(SPACE_A, 'owner', [], [], { ...limits, 'category:x': 0 }, 30)
      expect(closed.filter(r => r.includeRef).map(r => r.epochId).sort()).toEqual(['hidden', 'pin'])
      store.insertActivity({ id: 'failure', teamId: 'team-1', epochId: 'older', kind: 'reply', actorAppId: 'app-1',
        targetAppId: 'lead', subject: 'failed', status: 'error', body: null, refId: null, correlationId: null, createdAt: 10 })
      const errorRows = store.listOrganizationTaskWindows(SPACE_A, 'owner', [], [], { ...limits, 'category:x': 0 })
      expect(errorRows.filter(r => r.includeRef).map(r => r.epochId).sort()).toEqual(['hidden', 'older', 'pin'])
      const live = () => ({ active: [], stuck: [], waiting: [], others: [] })
      const input = { spaceId: SPACE_A, sidebar: true as const, sidebarExcludeOrganized: true as const }
      expect(store.listTaskSources(input, [], undefined, live, 10, undefined, 'owner').sources).toMatchObject([{ count: 1 }])
      const source = { teamId: 'team-1', source: 'schedule' as const }
      expect(store.listTaskSources({ ...input, source }, [], undefined, live, 10, undefined, 'owner').epochs.map(e => e.id)).toEqual(['other'])
      expect(store.listTaskSources(input, [], undefined, live, 10, undefined, 'another').sources).toMatchObject([{ count: 6 }])
    })

    it('checks old exact task pairs against this space and only counts decisions belonging to a member', () => {
      store.insertTeam(makeTeam())
      store.insertTeam(makeTeam({ id: 'joined', name: 'Joined', owningSpaceId: 'office', hostNodeId: 'host' }))
      store.addMember(makeMember({ teamId: 'joined', appId: 'local', origin: 'remote', ownerNodeId: 'SELF' }))
      store.insertEpoch(makeEpoch({ id: 'old', startedAt: 1, lifecycle: 'conversation', chatKey: 'native:a' }), 'event')
      store.insertEpoch(makeEpoch({ id: 'im', teamId: 'joined', lifecycle: 'conversation', chatKey: 'im:group:b' }), 'event')
      const own = { teamId: 'team-1', epochId: 'old' }
      const joined = { teamId: 'joined', epochId: 'im' }
      const tasks = [own, joined, { teamId: 'joined', epochId: 'old' }]
      const pending = [{ ...joined, appId: 'local' }, { ...own, appId: 'not-a-member' }]
      expect(store.inspectNativeTasks(SPACE_A, ['local'], tasks, pending)).toEqual([
        { ...own, waitingForMe: 0 }, { ...joined, waitingForMe: 1 },
      ])
      expect(store.inspectNativeTasks(SPACE_B, ['local'], tasks, [])).toEqual([{ ...joined, waitingForMe: 0 }])
      expect(store.inspectNativeTasks(SPACE_B, [], tasks, pending)).toEqual([])
    })

    it('includes joined tasks only through local members and excludes external and temporary work', () => {
      store.insertTeam(makeTeam())
      store.insertTeam(makeTeam({ id: 'joined', name: 'Joined', owningSpaceId: 'office', hostNodeId: 'host' }))
      store.insertTeam(makeTeam({ id: 'temp', name: 'Temporary', ephemeral: true }))
      store.addMember(makeMember({ teamId: 'joined', appId: 'local', origin: 'remote', ownerNodeId: 'SELF' }))
      store.addMember(makeMember({ teamId: 'joined', appId: 'other', memberName: 'other', origin: 'remote', ownerNodeId: 'elsewhere' }))
      for (const [id, teamId, chatKey] of [['native', 'team-1', 'native:a'], ['joined-task', 'joined', 'native:b'], ['temporary', 'temp', 'native:c'], ['im', 'team-1', 'im:group']]) {
        store.insertEpoch(makeEpoch({ id, teamId, chatKey, lifecycle: 'conversation', startedAt: 100 }), 'event')
      }
      expect(store.listNativeTaskEpochs(SPACE_A, ['local'], 10).map(row => row.id).sort()).toEqual(['joined-task', 'native'])
      expect(store.listNativeTaskEpochs(SPACE_B, ['other'], 10)).toEqual([])
      expect(store.listNativeTaskEpochs(SPACE_B, ['local'], 10).map(row => row.id)).toEqual(['joined-task'])
      expect(store.listNativeTaskEpochs(SPACE_A, [], 10).map(row => row.id)).toEqual(['native'])
      store.insertEpoch(makeEpoch({ id: 'newer', chatKey: 'native:new', lifecycle: 'conversation', startedAt: 200 }), 'event')
      const ids = ['native', 'joined-task', 'temporary', 'im', 'missing', 'native']
      expect(store.listNativeTaskEpochs(SPACE_A, ['local'], 10, undefined, ids).map(row => row.id).sort()).toEqual(['joined-task', 'native'])
      expect(store.listNativeTaskEpochs(SPACE_A, [], 1, undefined, ids).map(row => row.id)).toEqual(['native'])
      expect(store.listNativeTaskEpochs(SPACE_B, ['other'], 10, undefined, ids)).toEqual([])
      expect(store.listNativeTaskEpochs(SPACE_B, ['local'], 10, undefined, ids).map(row => row.id)).toEqual(['joined-task'])
      expect(store.listNativeTaskEpochs(SPACE_A, ['local'], 10, undefined, [])).toEqual([])
      expect(store.listNativeTaskEpochs(SPACE_A, ['local'], 1, undefined, ids)).toHaveLength(1)
    })

    it('lists a joined team in the spaces holding its local members, before it has any conversation', () => {
      store.insertTeam(makeTeam())
      store.insertTeam(makeTeam({ id: 'joined', name: 'Joined', owningSpaceId: 'office', hostNodeId: 'host' }))
      store.insertTeam(makeTeam({ id: 'temp', name: 'Temporary', ephemeral: true }))
      store.addMember(makeMember({ teamId: 'joined', appId: 'local', origin: 'remote', ownerNodeId: 'SELF' }))
      store.addMember(makeMember({ teamId: 'joined', appId: 'other', memberName: 'other', origin: 'remote', ownerNodeId: 'elsewhere' }))
      expect(store.listStandingTeams(SPACE_A, ['local']).map(team => team.id).sort()).toEqual(['joined', 'team-1'])
      expect(store.listStandingTeams(SPACE_B, ['local']).map(team => team.id)).toEqual(['joined'])
      // Only someone else's member: not this space's team.
      expect(store.listStandingTeams(SPACE_B, ['other'])).toEqual([])
      expect(store.listStandingTeams(SPACE_A).map(team => team.id)).toEqual(['team-1'])
      expect(store.listStandingTeams().map(team => team.id).sort()).toEqual(['joined', 'team-1'])
    })

    describe('mine scope', () => {
      const NOW = 10 * 24 * 3600_000
      const WEEK = 7 * 24 * 3600_000
      const scope = (overrides?: Partial<NativeTaskScope>): NativeTaskScope => ({ viewer: 'me', involvedSince: NOW - WEEK, attentionEpochIds: [], involvedAppIds: ['mine-app'], ...overrides })
      const task = (id: string, createdBy: string | null, lastActivityAt: number, teamId = 'team-1') =>
        store.insertEpoch(makeEpoch({
          id, teamId, chatKey: `native:${id}`, lifecycle: 'conversation', startedAt: lastActivityAt, lastActivityAt,
          workItem: createdBy === null ? undefined : { id, teamId, createdAt: lastActivityAt, title: id, status: 'open', createdBy, entryAppId: null, updatedAt: lastActivityAt },
        }), 'event')
      const ids = (s: NativeTaskScope, limit = 20) => store.listNativeTaskEpochs(SPACE_A, ['mine-app'], limit, undefined, undefined, s).map(row => row.id)

      it('shares dismissal through the named failure, not through the time of the click', () => {
        task('open', 'me', 1)
        const failure = { teamId: 'team-1', epochId: 'open', kind: 'reply' as const, actorAppId: 'mine-app',
          targetAppId: 'lead', subject: 'failed', status: 'error' as const, body: null, refId: null, correlationId: null }
        store.insertActivity({ ...failure, id: 'first', createdAt: 1 })
        store.insertActivity({ ...failure, id: 'second', createdAt: 2 })
        expect(store.getFailureMember('team-1', 'open', 'second')).toBe('mine-app')
        expect(store.getFailureMember('team-1', 'other', 'second')).toBeNull()
        store.insertActivity({ ...failure, id: 'ignored', kind: 'decision', status: null, refId: 'second',
          correlationId: 'failure-ignored:second', createdAt: 10 })
        const reopened = new TeamStore(dbManager.getAppDatabase())
        expect(reopened.listActivityOfFailedEpochs('team-1', ['open'])).toEqual([])
        expect(ids(scope({ attentionSince: NOW }))).toEqual([])
        expect(reopened.listActivityByEpoch('team-1', 'open').map(row => row.id)).toEqual(['first', 'second'])
        expect(reopened.listRecentActivityByEpoch('team-1', 'open', 1)[0]).toMatchObject({ id: 'second', status: 'error', failureIgnored: true })
        expect(reopened.listFailureIgnores('team-1', 'open').map(row => row.id).sort()).toEqual(['ignored', 'second'])
        reopened.insertActivity({ ...failure, id: 'third', createdAt: 3 })
        expect(reopened.listActivityOfFailedEpochs('team-1', ['open']).map(row => row.id)).toEqual(['third'])
        expect(ids(scope({ attentionSince: NOW }))).toEqual(['open'])
      })

      it('excludes 10,000 past failures but keeps old unresolved work and a new decision', () => {
        const db = dbManager.getAppDatabase()
        db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
          INSERT INTO team_epochs (id, team_id, started_at, ended_at, end_reason, lifecycle, chat_key, task_status, task_created_by)
          SELECT 'old-' || i, 'team-1', 1, 2, 'completed', 'conversation', 'native:' || i, 'completed', 'me' FROM n;
          INSERT INTO team_activity (id, team_id, epoch_id, kind, actor_app_id, subject, status, created_at)
          SELECT 'failure-' || id, team_id, id, 'reply', 'mine-app', 'error', 'error', 1 FROM team_epochs;`)
        task('open', 'me', 1)
        task('answered', 'me', 1)
        const failure = { teamId: 'team-1', kind: 'reply' as const, actorAppId: 'mine-app', targetAppId: 'lead', subject: '',
          status: 'undelivered' as const, createdAt: 1, body: null, refId: null, correlationId: 'same' }
        for (const epochId of ['open', 'answered']) store.insertActivity({ ...failure, epochId, id: epochId })
        store.insertActivity({ ...failure, epochId: 'answered', id: 'ack', status: 'ok', createdAt: 2 })
        store.insertActivity({ ...failure, epochId: 'open', id: 'legacy', status: 'ok', createdAt: 2, body: 'not sent' })
        expect(ids(scope({ attentionSince: NOW }))).toEqual(['open'])
        expect(ids(scope({ attentionSince: NOW, attentionEpochIds: ['old-500'] }))).toEqual(['open', 'old-500'])
      })

      it('recovers only late arrivals after reopening an upgraded database, even after snapshot replay', () => {
        const dir = mkdtempSync(join(tmpdir(), 'team-arrivals-'))
        const file = join(dir, 'halo.db')
        const v30 = migrations.filter(migration => migration.version <= 30)
        const now = vi.spyOn(Date, 'now')
        let manager = createDatabaseManager(file)
        try {
          const db = manager.getAppDatabase()
          manager.runMigrations(db, MIGRATION_NAMESPACE, v30)
          db.exec(`INSERT INTO teams (id, name, owning_space_id, goal, host_node_id, created_at, updated_at)
            VALUES ('team-1', 'Research Team', 'space-a', 'Research', 'host', 80, 80);
            INSERT INTO team_members (team_id, app_id, member_name, role, added_at)
            VALUES ('team-1', 'mine-app', 'researcher', 'Research', 80);
            INSERT INTO team_epochs (id, team_id, lifecycle, chat_key, started_at, last_activity_at, ended_at, end_reason, task_status, task_updated_at) VALUES
              ('late', 'team-1', 'conversation', 'native:late', 90, 90, NULL, NULL, 'open', 90),
              ('read', 'team-1', 'conversation', 'native:read', 90, 90, 150, 'completed', 'completed', 90)`)
          const native = (id: string) => makeEpoch({ id, lifecycle: 'conversation', chatKey: `native:${id}`, startedAt: 90 })
          manager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
          const replica = new TeamStore(db)
          const query = (source: TeamStore, since: number, apps = ['mine-app']) =>
            source.listNativeTaskEpochs(SPACE_A, apps, 20, undefined, undefined, scope({ attentionSince: since }))
          expect(query(replica, 100).map(row => row.id)).toEqual(['read'])
          expect(query(replica, 300)).toEqual([])
          const completed = { ...native('late'), endedAt: 200, endReason: 'completed' as const }
          now.mockReturnValue(350)
          replica.upsertEpoch(completed)
          manager.closeAll()

          manager = createDatabaseManager(file)
          const reopened = manager.getAppDatabase()
          expect(() => manager.runMigrations(reopened, MIGRATION_NAMESPACE, v30)).toThrow(/schema v35.*up to v30/)
          manager.runMigrations(reopened, MIGRATION_NAMESPACE, migrations)
          const restored = new TeamStore(reopened)
          expect(query(restored, 300, [])).toEqual([])
          expect(query(restored, 300)).toMatchObject([{ id: 'late', endedAt: 200, lastActivityAt: 90 }])
          now.mockReturnValue(450)
          restored.upsertEpoch(completed)
          restored.upsertEpoch(restored.getEpochById('read')!)
          expect(query(restored, 400)).toEqual([])
          expect(query(restored, 300).map(row => row.id)).toEqual(['late'])
          restored.purgeJoinedOffice('team-1')
          expect(reopened.prepare('SELECT * FROM team_epoch_arrivals').all()).toEqual([])
        } finally {
          now.mockRestore()
          manager.closeAll()
          rmSync(dir, { recursive: true, force: true })
        }
      })

      it('seeks by arrival time and looks up only candidate epochs instead of walking team history', () => {
        const db = dbManager.getAppDatabase()
        const prepare = vi.spyOn(db, 'prepare')
        ids(scope({ attentionSince: NOW }))
        const sql = prepare.mock.calls.find(([query]) => query.includes('team_epoch_arrivals'))?.[0]
        prepare.mockRestore()
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({
          teamId: 'team-1', since: NOW, busy: '[]', attention: '[]', viewer: 'me', involved: '[]', involvedSince: NOW - WEEK, limit: 20,
        }) as { detail: string }[]
        const steps = plan.map(row => row.detail).join('\n')
        expect(steps).toMatch(/SEARCH team_epoch_arrivals .*\(team_id=\? AND arrived_at>\?\)/)
        expect(steps).toMatch(/SEARCH candidate .*\(id=\?\)/)
      })

      it('includes a late replica update without changing the remote completion time', () => {
        task('late', 'me', NOW - 100)
        task('read', 'me', NOW - 100)
        const query = scope({ attentionSince: NOW })
        expect(ids(query)).toEqual([])
        store.upsertEpoch({ ...store.getEpochById('late')!, endedAt: NOW - 50, endReason: 'completed' })
        expect(ids(query)).toEqual(['late'])
        expect(store.getEpochById('late')?.endedAt).toBe(NOW - 50)
        expect(ids(scope({ attentionSince: Date.now() + 1 }))).toEqual([])
      })

      beforeEach(() => {
        store.insertTeam(makeTeam())
        store.addMember(makeMember({ appId: 'mine-app', memberName: 'mine' }))
      })

      it('keeps tasks the viewer started and drops other people\u2019s', () => {
        task('mine', 'me', NOW)
        task('theirs', 'someone', NOW)
        expect(ids(scope())).toEqual(['mine'])
      })

      it('keeps a task a decision is waiting on the viewer for', () => {
        task('theirs', 'someone', NOW)
        expect(ids(scope({ attentionEpochIds: ['theirs'] }))).toEqual(['theirs'])
      })

      it('keeps involved tasks only inside the recency window', () => {
        task('recent', 'someone', NOW - 1000)
        task('stale', 'someone', NOW - WEEK - 1000)
        store.insertActivity({ id: 'a1', teamId: 'team-1', epochId: 'recent', kind: 'message', actorAppId: 'mine-app', targetAppId: 'their-app', subject: 's', body: 'b', refId: null, correlationId: null, status: 'ok', createdAt: NOW - 1000 })
        store.insertActivity({ id: 'a2', teamId: 'team-1', epochId: 'stale', kind: 'message', actorAppId: 'mine-app', targetAppId: 'their-app', subject: 's', body: 'b', refId: null, correlationId: null, status: 'ok', createdAt: NOW - WEEK - 1000 })
        expect(ids(scope())).toEqual(['recent'])
      })

      it('counts an assignee on the board as involvement', () => {
        task('assigned', 'someone', NOW)
        store.insertTask(makeTask({ id: 't', epochId: 'assigned', assigneeAppId: 'mine-app', createdByAppId: 'their-app' }))
        expect(ids(scope())).toEqual(['assigned'])
      })

      it('treats a task without a recorded creator as the viewer\u2019s only when no other person is on the team', () => {
        task('legacy', null, NOW)
        expect(ids(scope())).toEqual(['legacy'])
        store.insertTeam(makeTeam({ id: 'shared', name: 'Shared' }))
        store.addMember(makeMember({ teamId: 'shared', appId: 'friend', memberName: 'friend', origin: 'remote', ownerNodeId: 'elsewhere' }))
        task('legacy-shared', null, NOW, 'shared')
        expect(ids(scope())).toEqual(['legacy'])
      })

      it('fills a page with the viewer\u2019s tasks despite newer tasks of others', () => {
        for (let i = 0; i < 5; i++) task(`other-${i}`, 'someone', NOW + 100 + i)
        task('mine-1', 'me', NOW)
        task('mine-2', 'me', NOW - 1)
        expect(ids(scope(), 2)).toEqual(['mine-1', 'mine-2'])
      })

      it('does not scope a lookup by id', () => {
        task('theirs', 'someone', NOW)
        const rows = store.listNativeTaskEpochs(SPACE_A, ['mine-app'], 5, undefined, ['theirs'])
        expect(rows.map(row => row.id)).toEqual(['theirs'])
      })

      it('counts a reply by the viewer\u2019s digital human kept in another space, within teams this space lists', () => {
        // A joined team this space lists through 'here-app'; only 'away-app', kept
        // in another space, replied in the task.
        store.insertTeam(makeTeam({ id: 'joined', name: 'Joined', owningSpaceId: 'office', hostNodeId: 'host' }))
        store.addMember(makeMember({ teamId: 'joined', appId: 'here-app', memberName: 'here', origin: 'remote', ownerNodeId: 'SELF' }))
        store.addMember(makeMember({ teamId: 'joined', appId: 'away-app', memberName: 'away', origin: 'remote', ownerNodeId: 'SELF' }))
        task('replied', 'someone', NOW, 'joined')
        store.insertActivity({ id: 'r1', teamId: 'joined', epochId: 'replied', kind: 'reply', actorAppId: 'away-app', targetAppId: 'their-app', subject: 's', body: null, refId: null, correlationId: 'message', status: 'ok', createdAt: NOW })
        const listed = (involvedAppIds: string[]) => store.listNativeTaskEpochs(SPACE_B, ['here-app'], 20, undefined, undefined, scope({ involvedAppIds })).map(row => row.id)
        expect(listed(['here-app'])).toEqual([])
        expect(listed(['here-app', 'away-app'])).toEqual(['replied'])
        // A space with none of the team's members still does not list the team.
        expect(store.listNativeTaskEpochs(SPACE_B, ['unrelated'], 20, undefined, undefined, scope({ involvedAppIds: ['unrelated', 'away-app'] }))).toEqual([])
      })
    })

    it('reads which of the given digital humans took part in each task, latest first', () => {
      store.insertTeam(makeTeam())
      for (const id of ['e1', 'e2']) store.insertEpoch(makeEpoch({ id, chatKey: `native:${id}`, lifecycle: 'conversation', startedAt: 1 }), 'event')
      const act = (id: string, epochId: string, actorAppId: string, targetAppId: string | null, createdAt: number) =>
        store.insertActivity({ id, teamId: 'team-1', epochId, kind: 'reply', actorAppId, targetAppId, subject: 's', body: null, refId: null, correlationId: 'message', status: 'ok', createdAt })
      act('x1', 'e1', 'a', 'other', 10)
      act('x2', 'e1', 'other', 'b', 30)
      act('x3', 'e1', 'a', 'other', 20)
      act('x4', 'e2', 'other', 'zzz', 40)
      store.insertTask(makeTask({ id: 'bt', epochId: 'e2', assigneeAppId: 'b', createdByAppId: 'other' }))
      const rows = store.listNativeTaskParticipation('team-1', ['e1', 'e2'], ['a', 'b'])
      expect(rows.filter(row => row.epochId === 'e1')).toEqual([
        { epochId: 'e1', appId: 'b', lastAt: 30 },
        { epochId: 'e1', appId: 'a', lastAt: 20 },
      ])
      expect(rows.filter(row => row.epochId === 'e2').map(row => row.appId)).toEqual(['b'])
      expect(store.listNativeTaskParticipation('team-1', ['e1'], [])).toEqual([])
    })
  })

  describe('migrations', () => {
    it('uses the frozen app_team namespace', () => {
      expect(MIGRATION_NAMESPACE).toBe('app_team')
    })

    it('creates all six tables', () => {
      const db = dbManager.getAppDatabase()
      const rows = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all() as { name: string }[]
      const names = rows.map(r => r.name)
      for (const t of [
        'teams',
        'team_members',
        'team_edges',
        'blackboard_tasks',
        'blackboard_findings',
        'team_epochs',
      ]) {
        expect(names).toContain(t)
      }
    })

    it.each([29, 30, 31, 32, 33, 34])('upgrades a v%i copy, preserves old rows and refuses an older reader', version => {
      const dir = mkdtempSync(join(tmpdir(), 'team-upgrade-'))
      const file = join(dir, 'halo.db')
      const previous = migrations.filter(migration => migration.version <= version)
      let manager = createDatabaseManager(file)
      try {
        const db = manager.getAppDatabase()
        manager.runMigrations(db, MIGRATION_NAMESPACE, previous)
        db.exec(`INSERT INTO teams (id, name, owning_space_id, goal, created_at, updated_at)
          VALUES ('team-1', 'Research Team', 'space-a', 'Research', 1, 1);
          INSERT INTO team_epochs (id, team_id, lifecycle, chat_key, started_at, last_activity_at)
          VALUES ('epoch-1', 'team-1', 'conversation', 'native:task', 2, 2);
          INSERT INTO team_activity (id, team_id, epoch_id, kind, actor_app_id, status, created_at) VALUES
          ('failure', 'team-1', 'epoch-1', 'reply', 'app-1', 'error', 10),
          ('unsent', 'team-1', 'epoch-1', 'turn_end', 'app-1', 'ok', 20)`)
        if (version === 32) {
          db.exec(`CREATE TABLE team_member_last_success (app_id TEXT PRIMARY KEY);
            INSERT INTO team_member_last_success VALUES ('app-1');
            CREATE VIEW team_turn_failures AS SELECT id FROM team_activity;
            CREATE TRIGGER team_late_failure AFTER INSERT ON team_activity BEGIN SELECT 1; END;
            CREATE TRIGGER team_confirm_recovery AFTER INSERT ON team_activity BEGIN SELECT 1; END;
            INSERT INTO team_activity (id, team_id, epoch_id, kind, actor_app_id, status, created_at, ref_id)
              VALUES ('turn-recovered:failure', 'team-1', 'epoch-1', 'turn_recovered', 'app-1', 'ok', 30, 'failure')`)
        }
        manager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
        manager.closeAll()
        manager = createDatabaseManager(file)
        const reopened = manager.getAppDatabase()
        manager.runMigrations(reopened, MIGRATION_NAMESPACE, migrations)
        expect(() => manager.runMigrations(reopened, MIGRATION_NAMESPACE, previous)).toThrow(/schema v35/)
        expect(reopened.pragma('foreign_key_check')).toEqual([])
        expect(reopened.prepare('SELECT COUNT(*) FROM team_activity').pluck().get()).toBe(version === 32 ? 3 : 2)
        expect(reopened.prepare(`SELECT name FROM sqlite_master WHERE name IN
          ('team_turn_failures', 'team_late_failure', 'team_confirm_recovery')`).all()).toEqual([])
        if (version === 32) expect(reopened.prepare('SELECT app_id FROM team_member_last_success').pluck().get()).toBe('app-1')
        const restored = new TeamStore(reopened)
        expect(restored.listRecentActivityByEpoch('team-1', 'epoch-1', 1).map(row => row.id)).toEqual(['failure'])
        expect(restored.countActivityByEpoch('team-1', 'epoch-1')).toBe(1)
        expect(restored.listActivityOfFailedEpochs('team-1', ['epoch-1']).map(row => row.id)).toEqual(['failure'])
      } finally {
        manager.closeAll()
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('is idempotent when run twice', () => {
      const db = dbManager.getAppDatabase()
      expect(() => dbManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)).not.toThrow()
    })
  })

  // ===========================================================================
  // teams
  // ===========================================================================

  describe('teams', () => {
    it('round-trips a team through insert/getById', () => {
      const team = makeTeam({ leadAppId: 'lead-1', currentEpochId: 'epoch-1' })
      store.insertTeam(team)
      expect(store.getTeamById(team.id)).toEqual(team)
    })

    it('returns null for a missing team', () => {
      expect(store.getTeamById('nope')).toBeNull()
    })

    it('lists teams and filters by space', () => {
      store.insertTeam(makeTeam({ id: 't1', name: 'A', owningSpaceId: SPACE_A }))
      store.insertTeam(makeTeam({ id: 't2', name: 'B', owningSpaceId: SPACE_B }))
      store.insertTeam(makeTeam({ id: 't3', name: 'C', owningSpaceId: SPACE_A }))

      expect(store.listTeams()).toHaveLength(3)
      const inA = store.listTeamsBySpace(SPACE_A).map(t => t.id).sort()
      expect(inA).toEqual(['t1', 't3'])
    })

    it('keeps teams in stable creation order when runtime status changes', () => {
      store.insertTeam(makeTeam({ id: 'older', name: 'Older', owningSpaceId: SPACE_A, createdAt: 100, updatedAt: 100 }))
      store.insertTeam(makeTeam({ id: 'newer', name: 'Newer', owningSpaceId: SPACE_A, createdAt: 200, updatedAt: 200 }))

      store.updateTeamStatus('older', 'running')

      expect(store.listTeams().map(team => team.id)).toEqual(['newer', 'older'])
      expect(store.listTeamsBySpace(SPACE_A).map(team => team.id)).toEqual(['newer', 'older'])
    })

    it('enforces unique team name per space, allows same name across spaces', () => {
      store.insertTeam(makeTeam({ id: 't1', name: 'Dup', owningSpaceId: SPACE_A }))
      expect(() =>
        store.insertTeam(makeTeam({ id: 't2', name: 'Dup', owningSpaceId: SPACE_A }))
      ).toThrow()
      // Same name in a different space is fine.
      expect(() =>
        store.insertTeam(makeTeam({ id: 't3', name: 'Dup', owningSpaceId: SPACE_B }))
      ).not.toThrow()
    })

    it('updates editable fields without touching others', () => {
      const team = makeTeam()
      store.insertTeam(team)
      store.updateTeamFields(team.id, {
        name: 'Renamed',
        goal: 'New goal',
        collabMode: 'free',
        escalationRouting: 'lead',
        memberSourcing: 'ai',
      })
      const updated = store.getTeamById(team.id)!
      expect(updated.name).toBe('Renamed')
      expect(updated.goal).toBe('New goal')
      expect(updated.collabMode).toBe('free')
      expect(updated.escalationRouting).toBe('lead')
      expect(updated.memberSourcing).toBe('ai')
      expect(updated.owningSpaceId).toBe(team.owningSpaceId)
    })

    it('updates status, lead app id, and current epoch independently', () => {
      const team = makeTeam()
      store.insertTeam(team)

      store.updateTeamStatus(team.id, 'running')
      expect(store.getTeamById(team.id)!.status).toBe('running')

      store.updateTeamLeadAppId(team.id, 'lead-app')
      expect(store.getTeamById(team.id)!.leadAppId).toBe('lead-app')

      store.updateTeamCurrentEpoch(team.id, 'epoch-9')
      expect(store.getTeamById(team.id)!.currentEpochId).toBe('epoch-9')

      store.updateTeamCurrentEpoch(team.id, null)
      expect(store.getTeamById(team.id)!.currentEpochId).toBeNull()
    })

    it('deletes a team', () => {
      const team = makeTeam()
      store.insertTeam(team)
      expect(store.deleteTeam(team.id)).toBe(true)
      expect(store.getTeamById(team.id)).toBeNull()
      expect(store.deleteTeam(team.id)).toBe(false)
    })
  })

  // ===========================================================================
  // team_members
  // ===========================================================================

  describe('team_members', () => {
    beforeEach(() => {
      store.insertTeam(makeTeam())
    })

    it('round-trips members including isLead and aiProvisioned flags', () => {
      const lead = makeMember({ appId: 'lead-app', memberName: 'lead', isLead: true, aiProvisioned: true })
      const member = makeMember({ appId: 'app-2', memberName: 'tester', role: 'QA' })
      store.addMember(lead)
      store.addMember(member)

      const members = store.listMembersByTeam('team-1')
      expect(members).toHaveLength(2)
      const back = members.find(m => m.appId === 'lead-app')!
      expect(back.isLead).toBe(true)
      expect(back.aiProvisioned).toBe(true)
      expect(members.find(m => m.appId === 'app-2')!.role).toBe('QA')
    })

    it('looks up a member by team-unique name', () => {
      store.addMember(makeMember({ appId: 'app-2', memberName: 'tester' }))
      expect(store.getMemberByName('team-1', 'tester')!.appId).toBe('app-2')
      expect(store.getMemberByName('team-1', 'ghost')).toBeNull()
    })

    it('enforces unique memberName per team', () => {
      store.addMember(makeMember({ appId: 'app-1', memberName: 'dev' }))
      expect(() =>
        store.addMember(makeMember({ appId: 'app-2', memberName: 'dev' }))
      ).toThrow()
    })

    it('enforces composite primary key (team_id, app_id)', () => {
      store.addMember(makeMember({ appId: 'app-1', memberName: 'a' }))
      expect(() =>
        store.addMember(makeMember({ appId: 'app-1', memberName: 'b' }))
      ).toThrow()
    })

    it('finds memberships across teams for cross-team lookup', () => {
      store.insertTeam(makeTeam({ id: 'team-2', name: 'Other', owningSpaceId: SPACE_A }))
      store.addMember(makeMember({ teamId: 'team-1', appId: 'shared', memberName: 'x' }))
      store.addMember(makeMember({ teamId: 'team-2', appId: 'shared', memberName: 'y' }))

      const memberships = store.listMembersByAppId('shared')
      expect(memberships.map(m => m.teamId).sort()).toEqual(['team-1', 'team-2'])
    })

    it('removes a member', () => {
      store.addMember(makeMember({ appId: 'app-1', memberName: 'dev' }))
      expect(store.removeMember('team-1', 'app-1')).toBe(true)
      expect(store.listMembersByTeam('team-1')).toHaveLength(0)
      expect(store.removeMember('team-1', 'app-1')).toBe(false)
    })
  })

  // ===========================================================================
  // team_edges
  // ===========================================================================

  describe('team_edges', () => {
    beforeEach(() => {
      store.insertTeam(makeTeam())
    })

    it('replaces the full adjacency set for a team', () => {
      const edges: TeamEdge[] = [
        { teamId: 'team-1', fromAppId: 'lead', toAppId: 'a', sync: true },
        { teamId: 'team-1', fromAppId: 'lead', toAppId: 'b', sync: false },
      ]
      store.replaceEdgesForTeam('team-1', edges)
      expect(store.listEdgesByTeam('team-1')).toHaveLength(2)

      // Replacing wipes the previous set.
      store.replaceEdgesForTeam('team-1', [
        { teamId: 'team-1', fromAppId: 'a', toAppId: 'lead', sync: false },
      ])
      const after = store.listEdgesByTeam('team-1')
      expect(after).toHaveLength(1)
      expect(after[0].fromAppId).toBe('a')
    })

    it('preserves the sync flag round-trip', () => {
      store.replaceEdgesForTeam('team-1', [
        { teamId: 'team-1', fromAppId: 'lead', toAppId: 'a', sync: true },
      ])
      expect(store.listEdgesByTeam('team-1')[0].sync).toBe(true)
    })

    it('isEdgeAllowed reflects directed permission', () => {
      store.replaceEdgesForTeam('team-1', [
        { teamId: 'team-1', fromAppId: 'lead', toAppId: 'a', sync: true },
      ])
      expect(store.isEdgeAllowed('team-1', 'lead', 'a')).toBe(true)
      // Direction matters: the reverse edge was not declared.
      expect(store.isEdgeAllowed('team-1', 'a', 'lead')).toBe(false)
      expect(store.isEdgeAllowed('team-1', 'lead', 'unknown')).toBe(false)
    })
  })

  // ===========================================================================
  // blackboard_tasks
  // ===========================================================================

  describe('blackboard_tasks', () => {
    it('round-trips a task through insert/getById', () => {
      const task = makeTask()
      store.insertTask(task)
      expect(store.getTaskById(task.id)).toEqual(task)
    })

    it('patches only the supplied fields and bumps updatedAt', () => {
      const task = makeTask({ updatedAt: 1000 })
      store.insertTask(task)
      store.updateTask(task.id, { status: 'done', resultRef: 'competitors.md', note: 'verified' }, 2000)

      const updated = store.getTaskById(task.id)!
      expect(updated.status).toBe('done')
      expect(updated.resultRef).toBe('competitors.md')
      expect(updated.note).toBe('verified')
      expect(updated.updatedAt).toBe(2000)
      expect(updated.title).toBe(task.title)
    })

    it('supports reassignment and null clearing via patch', () => {
      const task = makeTask({ assigneeAppId: 'app-1' })
      store.insertTask(task)
      store.updateTask(task.id, { assigneeAppId: 'app-2' }, 2000)
      expect(store.getTaskById(task.id)!.assigneeAppId).toBe('app-2')
      store.updateTask(task.id, { assigneeAppId: null }, 3000)
      expect(store.getTaskById(task.id)!.assigneeAppId).toBeNull()
    })

    it('lists tasks scoped by epoch and by team', () => {
      store.insertTask(makeTask({ id: 't1', epochId: 'e1' }))
      store.insertTask(makeTask({ id: 't2', epochId: 'e1' }))
      store.insertTask(makeTask({ id: 't3', epochId: 'e2' }))

      expect(store.listTasksByEpoch('team-1', 'e1').map(t => t.id).sort()).toEqual(['t1', 't2'])
      expect(store.listTasksByTeam('team-1')).toHaveLength(3)
    })

    it('getLatestBoardEpochId returns the epoch of the most recent task/finding (BUG 3)', () => {
      // A JOINED shadow office binds its activity feed to this when the run-epoch
      // pointer has not yet materialized from a roster snapshot, so the feed
      // populates straight from replicated data.
      expect(store.getLatestBoardEpochId('team-1')).toBeNull()

      store.insertTask(makeTask({ id: 't-old', epochId: 'e-old', updatedAt: 1000 }))
      store.insertTask(makeTask({ id: 't-new', epochId: 'e-new', updatedAt: 5000 }))
      expect(store.getLatestBoardEpochId('team-1')).toBe('e-new')

      // A newer finding in a different epoch wins over the latest task.
      store.insertFinding(makeFinding({ id: 'f-newest', epochId: 'e-newest', createdAt: 9000 }))
      expect(store.getLatestBoardEpochId('team-1')).toBe('e-newest')
    })
  })

  // ===========================================================================
  // blackboard_findings
  // ===========================================================================

  describe('blackboard_findings', () => {
    it('round-trips a finding', () => {
      const finding = makeFinding({ ref: 'notes.md' })
      store.insertFinding(finding)
      const list = store.listFindingsByEpoch('team-1', 'epoch-1')
      expect(list).toHaveLength(1)
      expect(list[0]).toEqual(finding)
    })

    it('is append-only and preserves insertion order even with equal timestamps', () => {
      const ts = 5000
      store.insertFinding(makeFinding({ id: 'f1', body: 'first', createdAt: ts }))
      store.insertFinding(makeFinding({ id: 'f2', body: 'second', createdAt: ts }))
      store.insertFinding(makeFinding({ id: 'f3', body: 'third', createdAt: ts }))

      const ids = store.listFindingsByEpoch('team-1', 'epoch-1').map(f => f.id)
      expect(ids).toEqual(['f1', 'f2', 'f3'])
    })

    it('scopes findings by epoch', () => {
      store.insertFinding(makeFinding({ id: 'f1', epochId: 'e1' }))
      store.insertFinding(makeFinding({ id: 'f2', epochId: 'e2' }))
      expect(store.listFindingsByEpoch('team-1', 'e1').map(f => f.id)).toEqual(['f1'])
    })
  })

  describe('team outputs', () => {
    beforeEach(() => {
      store.insertFinding(makeFinding({ id: 'f1', epochId: 'e1', authorAppId: 'a', ref: 'plan.md', createdAt: 100 }))
      store.insertFinding(makeFinding({ id: 'f2', epochId: 'e1', authorAppId: 'b', ref: 'plan.md', createdAt: 300 }))
      store.insertFinding(makeFinding({ id: 'f3', epochId: 'e2', authorAppId: 'a', ref: 'plan.md', createdAt: 200 }))
      store.insertFinding(makeFinding({ id: 'f4', epochId: 'e2', authorAppId: 'a', ref: null, createdAt: 900 }))
      store.insertTask(makeTask({ id: 't1', epochId: 'e2', assigneeAppId: 'b', resultRef: 'report.xlsx', updatedAt: 400 }))
      store.insertTask(makeTask({ id: 't2', epochId: 'e2', assigneeAppId: null, resultRef: 'orphan.md', updatedAt: 999 }))
      store.insertFinding(makeFinding({ id: 'other', teamId: 'team-2', epochId: 'x', ref: 'theirs.md', createdAt: 999 }))
    })

    it('lists each run\u2019s file once, newest first, under its latest declaration', () => {
      const { rows, total } = store.listOutputRefs('team-1', { offset: 0, limit: 10 })
      expect(total).toBe(3)
      expect(rows).toEqual([
        { epochId: 'e2', appId: 'b', ref: 'report.xlsx', at: 400 },
        { epochId: 'e1', appId: 'b', ref: 'plan.md', at: 300 },
        { epochId: 'e2', appId: 'a', ref: 'plan.md', at: 200 },
      ])
    })

    it('pages without changing the total, and narrows to the given producers', () => {
      expect(store.listOutputRefs('team-1', { offset: 1, limit: 1 })).toEqual({ rows: [{ epochId: 'e1', appId: 'b', ref: 'plan.md', at: 300 }], total: 3 })
      expect(store.listOutputRefs('team-1', { offset: 0, limit: 10, producers: ['a'] })).toEqual({
        rows: [{ epochId: 'e2', appId: 'a', ref: 'plan.md', at: 200 }, { epochId: 'e1', appId: 'a', ref: 'plan.md', at: 100 }],
        total: 2,
      })
    })

    it('filters by time after taking each file\u2019s latest declaration', () => {
      const { rows, total } = store.listOutputRefs('team-1', { offset: 0, limit: 10, since: 300 })
      expect(total).toBe(2)
      expect(rows.map(row => row.ref)).toEqual(['report.xlsx', 'plan.md'])
    })

    it('matches text against the file name, the producer\u2019s name and title-matched tasks', () => {
      store.addMember(makeMember({ appId: 'b', memberName: 'Analyst' }))
      store.insertFinding(makeFinding({ id: 'f5', epochId: 'e3', authorAppId: 'a', ref: '/Users/report-owner/notes_v1.md', createdAt: 500 }))
      const refs = (filter: { text: string; textEpochIds?: string[] }) =>
        store.listOutputRefs('team-1', { offset: 0, limit: 10, ...filter }).rows.map(row => `${row.epochId}:${row.ref}`)
      expect(refs({ text: 'REPORT' })).toEqual(['e2:report.xlsx'])
      expect(refs({ text: 'analyst' })).toEqual(['e2:report.xlsx', 'e1:plan.md'])
      expect(refs({ text: 'nothing', textEpochIds: ['e1'] })).toEqual(['e1:plan.md'])
      expect(refs({ text: '_v' })).toEqual(['e3:/Users/report-owner/notes_v1.md'])
      expect(refs({ text: '%' })).toEqual([])
    })
  })

  // ===========================================================================
  // team_epochs
  // ===========================================================================

  describe('team_checks', () => {
    it('keeps a check\u2019s origin in its existing column, where older builds read 1 as "from outside"', () => {
      store.insertEpoch(makeEpoch())
      const base = {
        teamId: 'team-1', epochId: 'epoch-1', targetAppId: 'app-a', createdByAppId: 'app-b',
        instruction: 'look', schedule: { kind: 'every' as const, every: '1h' },
        runCount: 0, createdAt: 1, updatedAt: 1, lastRunAt: null,
      }
      store.upsertCheck({ ...base, id: 'c-none' })
      store.upsertCheck({ ...base, id: 'c-guest', origin: 'guest' })
      store.upsertCheck({ ...base, id: 'c-colleague', origin: 'colleague' })

      expect(store.getCheckById('c-none')!.origin).toBeUndefined()
      expect(store.getCheckById('c-guest')!.origin).toBe('guest')
      expect(store.getCheckById('c-colleague')!.origin).toBe('colleague')
      const raw = (id: string) => (dbManager.getAppDatabase().prepare('SELECT external FROM team_checks WHERE id = ?').get(id) as { external: number }).external
      expect([raw('c-none'), raw('c-guest'), raw('c-colleague')]).toEqual([0, 1, 2])
    })

    it('reads a code a later build wrote as the strictest origin, never as the owner\u2019s own', () => {
      store.insertEpoch(makeEpoch())
      const base = {
        teamId: 'team-1', epochId: 'epoch-1', targetAppId: 'app-a', createdByAppId: 'app-b',
        instruction: 'look', schedule: { kind: 'every' as const, every: '1h' },
        runCount: 0, createdAt: 1, updatedAt: 1, lastRunAt: null,
      }
      store.upsertCheck({ ...base, id: 'c-later' })
      dbManager.getAppDatabase().prepare('UPDATE team_checks SET external = 3 WHERE id = ?').run('c-later')

      expect(store.getCheckById('c-later')!.origin).toBe('guest')
    })
  })

  describe('team_epochs', () => {
    it('round-trips an epoch and ends it', () => {
      const epoch = makeEpoch()
      store.insertEpoch(epoch)
      // An epoch no turn has entered yet is exactly as recent as its start.
      expect(store.getEpochById(epoch.id)).toMatchObject({ ...epoch, lastActivityAt: epoch.startedAt })

      store.endEpoch(epoch.id, 9999, 'completed', 'All tasks done')
      const ended = store.getEpochById(epoch.id)!
      expect(ended.endedAt).toBe(9999)
      expect(ended.endReason).toBe('completed')
      expect(ended.summary).toBe('All tasks done')
      // Sealing is itself a movement, but activity only ever goes forward: this
      // epoch's synthetic end stamp predates its start, so the start stands.
      expect(ended.lastActivityAt).toBe(epoch.startedAt)

      const later = makeEpoch({ id: 'epoch-2', startedAt: 1000 })
      store.insertEpoch(later)
      store.endEpoch(later.id, 4000, 'completed', null)
      expect(store.getEpochById(later.id)!.lastActivityAt).toBe(4000)
    })

    it('touchEpoch stamps activity forward only', () => {
      const epoch = makeEpoch({ startedAt: 5000 })
      store.insertEpoch(epoch)

      store.touchEpoch(epoch.id, 7000)
      expect(store.getEpochById(epoch.id)!.lastActivityAt).toBe(7000)

      // A late/replicated stamp from earlier must not make the epoch look older.
      store.touchEpoch(epoch.id, 6000)
      expect(store.getEpochById(epoch.id)!.lastActivityAt).toBe(7000)
    })

    it('returns the open epoch as current and null after it is sealed', () => {
      store.insertEpoch(makeEpoch({ id: 'e-old', startedAt: 1000, endedAt: 1500, endReason: 'completed' }))
      store.insertEpoch(makeEpoch({ id: 'e-now', startedAt: 2000 }))

      expect(store.getCurrentEpochForTeam('team-1')!.id).toBe('e-now')

      store.endEpoch('e-now', 2500, 'stopped', null)
      expect(store.getCurrentEpochForTeam('team-1')).toBeNull()
    })

    it('lists epochs for a team newest-first', () => {
      store.insertEpoch(makeEpoch({ id: 'e1', startedAt: 1000 }))
      store.insertEpoch(makeEpoch({ id: 'e2', startedAt: 2000 }))
      expect(store.listEpochsByTeam('team-1').map(e => e.id)).toEqual(['e2', 'e1'])
    })
  })
  describe('business task lifetime', () => {
    it('keeps task identity, title and owner when execution is sealed and resumed', () => {
      store.insertTeam(makeTeam())
      store.insertEpoch(makeEpoch())
      store.updateWorkItem('epoch-1', { title: 'Ship the report', createdBy: 'owner-a', entryAppId: 'app-1' })
      store.endEpoch('epoch-1', Date.now(), 'completed', null)
      expect(store.getEpochById('epoch-1')!.workItem).toMatchObject({ id: 'epoch-1', title: 'Ship the report', status: 'open', createdBy: 'owner-a', entryAppId: 'app-1' })
      store.updateWorkItem('epoch-1', { status: 'completed' })
      store.reopenEpoch('epoch-1')
      expect(store.getEpochById('epoch-1')!.workItem!.status).toBe('completed')
      store.updateWorkItem('epoch-1', { status: 'open' })
      expect(store.getEpochById('epoch-1')!.workItem!.status).toBe('open')
    })

    it('seals a manual end even when the task clock is ahead and an open snapshot arrives late', () => {
      store.insertTeam(makeTeam())
      store.insertEpoch(makeEpoch({ startedAt: 100 }))
      store.updateWorkItem('epoch-1', { createdBy: 'owner' })
      const open = store.getEpochById('epoch-1')!
      const at = open.workItem!.updatedAt - 1
      store.endEpoch(open.id, at, 'ended', null)
      const sealed = store.getEpochById(open.id)!
      expect(sealed).toMatchObject({ endedAt: at, endReason: 'ended', workItem: { status: 'completed', endedBy: null } })
      expect(sealed.workItem!.updatedAt).toBeGreaterThan(open.workItem!.updatedAt)
      store.upsertEpoch(open)
      expect(store.getEpochById(open.id)).toEqual(sealed)
    })

    it('does not let an older or legacy replica erase task metadata', () => {
      store.insertTeam(makeTeam())
      store.insertEpoch(makeEpoch())
      const old = store.getEpochById('epoch-1')!
      store.updateWorkItem(old.id, { title: 'New title', status: 'completed', createdBy: 'owner-a' })
      store.upsertEpoch(old)
      expect(store.getEpochById(old.id)!.workItem).toMatchObject({ title: 'New title', status: 'completed', createdBy: 'owner-a' })
      const { workItem, ...legacy } = old
      store.upsertEpoch(legacy)
      expect(store.getEpochById(old.id)!.workItem!.title).toBe('New title')
    })

    it('keeps the real start of an epoch a joiner shadowed on arrival, whichever side sends it on', () => {
      store.insertTeam(makeTeam())
      store.insertEpoch(makeEpoch({ startedAt: 5000 }))
      const shadow = store.getEpochById('epoch-1')!
      store.upsertEpoch({ ...shadow, startedAt: 1000 })
      expect(store.getEpochById('epoch-1')!.startedAt).toBe(1000)
      store.upsertEpoch(shadow)
      expect(store.getEpochById('epoch-1')!.startedAt).toBe(1000)
    })

    it('carries a person\u2019s first turn into a run across replicas, keeping the earliest and never clearing it', () => {
      store.insertTeam(makeTeam())
      store.insertEpoch(makeEpoch({ lifecycle: 'run' }))
      expect(store.markRunHumanTurn('epoch-1', 5000)).toBe(true)
      expect(store.markRunHumanTurn('epoch-1', 6000)).toBe(false)
      const stamped = store.getEpochById('epoch-1')!
      expect(stamped.firstHumanTurnAt).toBe(5000)
      store.upsertEpoch({ ...stamped, firstHumanTurnAt: 4000 })
      expect(store.getEpochById('epoch-1')!.firstHumanTurnAt).toBe(4000)
      store.upsertEpoch({ ...stamped, firstHumanTurnAt: null })
      expect(store.getEpochById('epoch-1')!.firstHumanTurnAt).toBe(4000)
      store.upsertEpoch({ ...stamped, id: 'replica', firstHumanTurnAt: 7000 })
      expect(store.getEpochById('replica')!.firstHumanTurnAt).toBe(7000)
    })

    it('cannot revive cleared context with a delayed replica but accepts explicit completed-task resume', () => {
      store.insertTeam(makeTeam())
      store.insertEpoch(makeEpoch())
      const original = store.getEpochById('epoch-1')!
      store.endEpoch(original.id, 200, 'cleared', 'reset')
      store.upsertEpoch(original)
      expect(store.getEpochById(original.id)!.endReason).toBe('cleared')
      store.insertEpoch(makeEpoch({ id: 'resume' }))
      store.updateWorkItem('resume', { status: 'completed' })
      store.endEpoch('resume', 300, 'completed', null)
      const completed = store.getEpochById('resume')!
      store.upsertEpoch({ ...completed, endedAt: null, endReason: null,
        workItem: { ...completed.workItem!, status: 'open', updatedAt: completed.workItem!.updatedAt + 1 } })
      expect(store.getEpochById('resume')).toMatchObject({ endedAt: null, workItem: { status: 'open' } })
    })

    it('keeps a replicated epoch id scoped to its original team', () => {
      store.insertTeam(makeTeam())
      store.insertTeam(makeTeam({ id: 'team-2', name: 'Another team' }))
      store.insertEpoch(makeEpoch({ title: 'Original' }))
      const original = store.getEpochById('epoch-1')!
      store.upsertEpoch(makeEpoch({ teamId: 'team-2', title: 'Other', endedAt: 200, endReason: 'cleared' }))
      expect(store.getEpochById('epoch-1')).toEqual(original)
      expect(store.listEpochsByTeam('team-2')).toEqual([])
    })

    it('ignores foreign task metadata without aborting replica application', () => {
      store.insertTeam(makeTeam())
      store.insertTeam(makeTeam({ id: 'team-2', name: 'Another team' }))
      store.insertEpoch(makeEpoch())
      const workItem = store.getEpochById('epoch-1')!.workItem!
      expect(() => store.insertEpoch(makeEpoch({ id: 'foreign', teamId: 'team-2', workItem: { ...workItem, teamId: 'team-2' } }))).not.toThrow()
      expect(store.getEpochById('foreign')!.workItem).toMatchObject({ id: 'foreign', teamId: 'team-2', status: 'open' })
      expect(store.getEpochById('epoch-1')!.workItem).toEqual(workItem)
    })

    it('migrates sealed history without guessing the current owner', () => {
      const manager = createDatabaseManager(':memory:')
      try {
        const db = manager.getAppDatabase()
        manager.runMigrations(db, MIGRATION_NAMESPACE, migrations.filter(migration => migration.version < 14))
        db.prepare(`INSERT INTO team_epochs (id, team_id, started_at, ended_at, end_reason, lifecycle, title) VALUES (?, ?, ?, ?, ?, ?, ?)`).run('legacy', 'team-1', 100, 200, 'completed', 'conversation', 'Historical task')
        manager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
        const migrated = new TeamStore(db).getEpochById('legacy')!
        expect(migrated.workItem).toMatchObject({ id: 'legacy', title: 'Historical task', status: 'completed', createdBy: null, createdAt: 100 })
      } finally { manager.closeAll() }
    })
  })

})
