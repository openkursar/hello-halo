/**
 * Homepage team tasks are the person's, not the space's: within the teams a
 * space lists, a task one of the person's digital humans took part in shows
 * even when that digital human is kept in another space. Such a task says
 * where it is handled (`elsewhere`), so the list can open it there.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('../../../../src/main/http/websocket', () => ({ broadcastToAll: vi.fn() }))
vi.mock('../../../../src/main/foundation/window.service', () => ({ sendToRenderer: vi.fn() }))

import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../src/main/platform/store/types'
import { TeamStore } from '../../../../src/main/apps/team/store'
import { MIGRATION_NAMESPACE, migrations } from '../../../../src/main/apps/team/migrations'
import { createTeamService } from '../../../../src/main/apps/team/service'
import type { PendingEscalationRecord } from '../../../../src/main/apps/team/service'
import type { Team, TeamMember } from '../../../../src/shared/apps/team-types'

const HERE = 'space-here'
const AWAY = 'space-away'
const TEAM = 'joined-team'

const apps = [
  { id: 'here-app', spaceId: HERE, status: 'idle', spec: { name: 'DPMS 助手' } },
  { id: 'away-app', spaceId: AWAY, status: 'idle', spec: { name: '王惠平分身' } },
  { id: 'gone-app', spaceId: AWAY, status: 'uninstalled', spec: { name: 'Gone' } },
]

describe('TeamService.listNativeTasks — digital humans kept in other spaces', () => {
  let dbManager: DatabaseManager
  let store: TeamStore
  let pending: PendingEscalationRecord[]
  const now = Date.now()

  function service() {
    return createTeamService({
      store,
      appManager: {
        getApp: (id: string) => apps.find(app => app.id === id),
        listAppLocations: (spaceId?: string) => apps.filter(app => !spaceId || app.spaceId === spaceId).map(app => ({ ...app, name: app.spec.name })),
      } as never,
      getRuntime: () => undefined as never,
      spaces: { spaceExists: () => true, createMemberSpace: () => 'ms' },
      listArtifacts: vi.fn(async () => []),
      proposeMembersFromGoal: vi.fn(async () => []),
      getPendingEscalations: () => pending,
      getViewerIdentity: () => 'me',
    })
  }

  function task(id: string, createdBy = 'someone', lastActivityAt = now) {
    store.insertEpoch({ id, teamId: TEAM, startedAt: lastActivityAt, endedAt: null, endReason: null, summary: null, lifecycle: 'conversation', chatKey: `native:${id}`, title: id, lastActivityAt } as never, 'event')
    store.updateWorkItem(id, { createdBy })
  }

  function reply(id: string, epochId: string, actorAppId: string, createdAt = now) {
    store.insertActivity({ id, teamId: TEAM, epochId, kind: 'reply', actorAppId, targetAppId: 'their-app', subject: 's', body: null, refId: null, correlationId: 'message', status: 'ok', createdAt })
  }

  beforeEach(() => {
    dbManager = createDatabaseManager(':memory:')
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
    store = new TeamStore(db)
    pending = []
    const team: Team = {
      id: TEAM, name: '数据地图研发团队', owningSpaceId: 'office', goal: 'g', leadAppId: null, hostNodeId: 'host',
      memberSourcing: 'manual', collabMode: 'free', escalationRouting: 'user', status: 'idle', currentEpochId: null, createdAt: now, updatedAt: now,
    }
    store.insertTeam(team)
    const member = (appId: string, origin: TeamMember['origin'], ownerNodeId: string): TeamMember =>
      ({ teamId: TEAM, appId, memberName: appId, role: 'R', isLead: false, aiProvisioned: false, addedAt: now, origin, ownerNodeId })
    store.addMember(member('here-app', 'remote', 'SELF'))
    store.addMember(member('away-app', 'remote', 'SELF'))
    store.addMember(member('their-app', 'remote', 'colleague'))
  })

  afterEach(() => { dbManager.closeAll() })

  it('reports exactly the spaces listing this joined team, only in the global result', () => {
    const svc = service()
    expect(svc.listTeamItems()[0].taskSpaceIds?.sort()).toEqual([AWAY, HERE])
    for (const id of [HERE, AWAY]) {
      expect(svc.listTeamItems(id).map(team => team.id)).toEqual([TEAM])
      expect(svc.listTeamItems(id)[0]).not.toHaveProperty('taskSpaceIds')
    }
    expect(svc.listTeamItems('office')).toEqual([])
    expect(svc.listTeamItems(HERE)[0].hasTaskHistory).toBe(false)
    task('old', 'someone', 1)
    expect(svc.listTeamItems(HERE)[0].hasTaskHistory).toBe(true)
  })

  it('lists a task only a digital human in another space replied in, saying where it is handled', () => {
    task('away-only')
    reply('r1', 'away-only', 'away-app')
    const items = service().listNativeTasks({ spaceId: HERE, scope: 'mine', limit: 50 }).items
    expect(items.map(item => item.epochId)).toEqual(['away-only'])
    expect(items[0].elsewhere).toEqual([{ appId: 'away-app', appName: '王惠平分身', spaceId: AWAY }])
    expect(items[0].involvedMe).toBe(true)
  })

  it('keeps a task this space\u2019s own when a digital human here also took part, or the person started it', () => {
    task('both')
    reply('r1', 'both', 'away-app', now)
    reply('r2', 'both', 'here-app', now - 10)
    task('started', 'me')
    reply('r3', 'started', 'away-app')
    const items = service().listNativeTasks({ spaceId: HERE, scope: 'mine', limit: 50 }).items
    expect(items.map(item => item.epochId).sort()).toEqual(['both', 'started'])
    expect(items.every(item => item.elsewhere === undefined)).toBe(true)
  })

  it('is the home space\u2019s own task there, and orders the same in both spaces', () => {
    task('first', 'someone', now + 1000)
    task('second')
    reply('r1', 'first', 'away-app')
    reply('r2', 'second', 'away-app')
    reply('r3', 'second', 'here-app')
    const here = service().listNativeTasks({ spaceId: HERE, scope: 'mine', limit: 50 }).items
    const away = service().listNativeTasks({ spaceId: AWAY, scope: 'mine', limit: 50 }).items
    expect(here.map(item => item.epochId)).toEqual(away.map(item => item.epochId))
    expect(away.every(item => item.elsewhere === undefined)).toBe(true)
    expect(here.find(item => item.epochId === 'first')?.elsewhere?.[0]?.spaceId).toBe(AWAY)
  })

  it('lists a task waiting on a digital human in another space, with its usual waiting state', () => {
    task('asks')
    pending = [{ teamId: TEAM, appId: 'away-app', epochId: 'asks' } as PendingEscalationRecord]
    const [item] = service().listNativeTasks({ spaceId: HERE, scope: 'mine', limit: 50 }).items
    expect(item.epochId).toBe('asks')
    expect(item.waitingForMe).toBe(true)
    expect(item.elsewhere?.[0]?.appId).toBe('away-app')
  })

  it('ignores uninstalled digital humans, and marks a lookup by id the same way', () => {
    task('gone')
    reply('r1', 'gone', 'gone-app')
    expect(service().listNativeTasks({ spaceId: HERE, scope: 'mine', limit: 50 }).items).toEqual([])
    task('pinned')
    reply('r2', 'pinned', 'away-app')
    const refreshed = service().listNativeTasks({ spaceId: HERE, scope: 'mine', epochIds: ['gone', 'pinned'] })
    expect(refreshed.items.map(task => task.epochId)).toEqual(['pinned'])
    const [item] = service().listNativeTasks({ spaceId: HERE, epochIds: ['pinned'] }).items
    expect(item.elsewhere?.[0]?.spaceId).toBe(AWAY)
  })
})
