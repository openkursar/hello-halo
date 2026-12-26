/**
 * Synchronous election and replication after a partition. A former authority
 * may still remember earlier commits, so measure what each side commits while
 * apart. The office creator also reconciles both logs when it takes the office back.
 */

import { describe, it, expect, afterEach } from 'vitest'
import { createDatabaseManager } from '../../../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../../../src/main/platform/store/types'
import { FederationStore } from '../../../../../../src/main/apps/federation/store'
import { AuthorityStore } from '../../../../../../src/main/apps/federation/authority-store'
import {
  MIGRATION_NAMESPACE as FED_NS,
  migrations as fedMigrations,
} from '../../../../../../src/main/apps/federation/migrations'
import { TeamStore } from '../../../../../../src/main/apps/team/store'
import {
  MIGRATION_NAMESPACE as TEAM_NS,
  migrations as teamMigrations,
} from '../../../../../../src/main/apps/team/migrations'
import {
  createOfficeAuthority,
  type OfficeAuthority,
} from '../../../../../../src/main/apps/runtime/federation/authority/office-authority'
import type { FederationMessage } from '../../../../../../src/main/apps/runtime/federation/types'
import type { BlackboardTask } from '../../../../../../src/shared/apps/team-types'

const OFFICE = 'office-sb'
const EPOCH = 'epoch-1'

interface Node {
  id: string
  dbm: DatabaseManager
  fed: FederationStore
  auth: AuthorityStore
  team: TeamStore
  office: OfficeAuthority
}

function task(id: string): BlackboardTask {
  return {
    id, teamId: OFFICE, epochId: EPOCH, title: id, assigneeAppId: null, status: 'pending',
    resultRef: null, note: null, parentId: null, createdByAppId: 'lead', createdAt: 0, updatedAt: 0,
  }
}

interface Rig {
  nodes: Record<string, Node>
  kill: (id: string) => void
  partition: (cells: string[][]) => void
  heal: () => void
}

function build(ids: string[], creator?: string): Rig {
  const joinedAt: Record<string, number> = {}
  ids.forEach((id, i) => (joinedAt[id] = i + 1))
  const dead = new Set<string>()
  // cellOf[id] = partition-cell index; same index ⇒ can exchange frames.
  let cellOf: Record<string, number> = {}
  ids.forEach((id) => (cellOf[id] = 0))
  const registry = new Map<string, Node>()

  const canTalk = (a: string, b: string) =>
    !dead.has(a) && !dead.has(b) && cellOf[a] === cellOf[b]

  const route = (to: string, frame: FederationMessage) => {
    const from = (frame as { fromNode?: string }).fromNode ?? 'unknown'
    if (!canTalk(from, to)) return
    registry.get(to)?.office.handle(from, frame as never)
  }
  const broadcastFrom = (selfId: string, frame: FederationMessage) => {
    if (dead.has(selfId)) return
    for (const id of ids) {
      if (id === selfId) continue
      route(id, frame)
    }
  }

  for (const id of ids) {
    const dbm = createDatabaseManager(':memory:')
    const db = dbm.getAppDatabase()
    dbm.runMigrations(db, FED_NS, fedMigrations)
    dbm.runMigrations(db, TEAM_NS, teamMigrations)
    const fed = new FederationStore(db)
    const auth = new AuthorityStore(db)
    const team = new TeamStore(db)
    for (const peer of ids) {
      fed.upsertNode({ nodeId: peer, officeId: OFFICE, identity: peer, displayName: peer, joinedAt: joinedAt[peer], lastSeen: 0, status: 'online', advertisedUrl: null })
    }
    auth.patchAuthorityState(OFFICE, { term: 1, authorityNodeId: ids[0], rosterEpoch: 1 }, 0)
    const office = createOfficeAuthority({
      officeId: OFFICE,
      selfNodeId: id,
      federationStore: fed,
      authorityStore: auth,
      teamStore: team,
      send: (to, frame) => route(to, frame),
      broadcast: (frame) => broadcastFrom(id, frame),
      now: () => 0,
      getCurrentRunEpoch: () => ({ teamId: OFFICE, epochId: EPOCH }),
      getOwnerStatus: () => 'idle',
      reassignTask: () => {},
      applyMemberWrite: () => {},
      onBecomeAuthority: () => {},
      onAuthorityChange: () => {},
      owner: id === creator ? {
        sendTo: (to, frame) => {
          if (!to || !canTalk(id, to)) return false
          route(to, frame)
          return true
        },
        onTermRaised: () => {},
        claimRoom: () => {},
      } : undefined,
      resolveArtifactBytes: async () => null,
      schedule: () => () => {},
      jitter: () => 0,
    })
    registry.set(id, { id, dbm, fed, auth, team, office })
  }

  const nodes = Object.fromEntries(registry) as Record<string, Node>

  // Frames arrive synchronously. Stage the whole presence sweep before an
  // election so voters see the same cut as the candidate when its claim arrives.
  const refreshPresence = () => {
    const changes: Array<() => void> = []
    for (const observer of ids) {
      if (dead.has(observer)) continue
      for (const other of ids) {
        if (other === observer) continue
        const status = canTalk(observer, other) ? 'online' : 'offline'
        const node = nodes[observer]
        if (node.fed.getNode(OFFICE, other)?.status === status) continue
        node.fed.setNodeStatus(OFFICE, other, status, 0)
        changes.push(() => node.office.onNodePresence(other, status))
      }
    }
    for (const notify of changes) notify()
  }

  return {
    nodes,
    kill: (id) => {
      dead.add(id)
      refreshPresence()
    },
    partition: (cells) => {
      cellOf = {}
      cells.forEach((cell, idx) => cell.forEach((id) => (cellOf[id] = idx)))
      refreshPresence()
    },
    heal: () => {
      cellOf = {}
      ids.forEach((id) => (cellOf[id] = 0))
      refreshPresence()
    },
  }
}

// The kernel has already written the local board by the time it notifies replication.
function post(node: Node, id: string): void {
  const row = task(id)
  node.team.insertTask(row)
  node.office.captureLocalWrite({ teamId: OFFICE, epochId: EPOCH, op: 'post_task', payload: { ...row }, taskId: id })
}

function committedTasks(node: Node): string[] {
  const committed = node.office.getCommittedSeq()
  return node.auth.listLogAfter(OFFICE, 0, committed).map(entry => entry.taskId!)
}

describe('office writes during a partition', () => {
  let rig: Rig
  afterEach(() => {
    for (const node of Object.values(rig.nodes)) {
      node.office.stop()
      node.dbm.closeAll()
    }
  })

  it('only the majority commits new tasks, and the old authority steps down when it learns the result', () => {
    rig = build(['A', 'B', 'C'])
    const { A, B, C } = rig.nodes
    post(A, 'original')
    expect(committedTasks(A)).toEqual(['original'])

    rig.partition([['A'], ['B', 'C']])
    expect(B.office.isAuthoritySelf()).toBe(true)
    expect(B.office.getTerm()).toBe(2)
    expect(C.office.termState.getAuthorityNodeId()).toBe('B')

    post(A, 'minority')
    post(B, 'majority')
    expect(committedTasks(A)).toEqual(['original'])
    expect(committedTasks(B)).toEqual(['original', 'majority'])
    expect(C.team.getTaskById('majority')).toMatchObject({ id: 'majority' })
    expect(C.team.getTaskById('minority')).toBeNull()

    rig.heal()
    A.office.handle('B', { kind: 'authority-announce', officeId: OFFICE, fromNode: 'B', term: B.office.getTerm(), fid: 'winner' })
    for (const node of [A, B, C]) {
      expect(node.office.termState.getAuthorityNodeId()).toBe('B')
      expect(node.office.getTerm()).toBe(2)
    }
    expect(committedTasks(A)).toEqual(['original'])
  })

  it('reconciles both histories exactly once when the creator comes back after an actual election', () => {
    rig = build(['A', 'B', 'C'], 'A')
    const { A, B, C } = rig.nodes
    post(A, 'original')
    expect(committedTasks(A)).toEqual(['original'])
    rig.partition([['A'], ['B', 'C']])
    expect(B.office.isAuthoritySelf()).toBe(true)
    expect(B.office.getTerm()).toBe(2)
    post(A, 'isolated')
    post(B, 'majority')
    expect(committedTasks(A)).toEqual(['original'])
    expect(committedTasks(B)).toEqual(['original', 'majority'])

    rig.heal()
    A.office.ownerTenure!.verifyNode('B')
    for (const node of [B, C]) {
      node.office.replication.requestCatchupFrom('A')
      node.office.replication.requestCatchupFrom('A')
    }
    post(A, 'after-rejoin')
    for (const node of [A, B, C]) {
      expect(node.office.getTerm()).toBe(3)
      expect(node.office.termState.getAuthorityNodeId()).toBe('A')
      expect(node.team.listTasksByTeam(OFFICE).map(row => row.id).sort())
        .toEqual(['after-rejoin', 'isolated', 'majority', 'original'])
    }
    expect(committedTasks(A)).toEqual(['original', 'majority', 'isolated', 'after-rejoin'])
  })

  it('records an isolated write locally without advancing the committed history', () => {
    rig = build(['A', 'B', 'C'])
    const { A } = rig.nodes
    post(A, 'original')
    expect(A.office.getCommittedSeq()).toBe(1)

    rig.partition([['A'], ['B', 'C']])
    post(A, 'minority')
    expect(A.auth.listLogAfter(OFFICE, 1, 1)).toMatchObject([{ taskId: 'minority' }])
    expect(A.office.getCommittedSeq()).toBe(1)
  })

  it('retains both the original and successor tasks once on each survivor', () => {
    rig = build(['A', 'B', 'C'])
    const { A, B, C } = rig.nodes
    post(A, 'original')
    expect(committedTasks(A)).toEqual(['original'])

    rig.kill('A')
    expect(B.office.isAuthoritySelf()).toBe(true)
    expect(B.office.getTerm()).toBe(2)
    post(B, 'successor')
    expect(committedTasks(B)).toEqual(['original', 'successor'])
    for (const node of [B, C]) {
      expect(node.team.listTasksByTeam(OFFICE).map(row => row.id).sort()).toEqual(['original', 'successor'])
    }
  })
})
