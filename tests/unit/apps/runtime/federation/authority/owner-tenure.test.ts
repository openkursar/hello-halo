/**
 * owner-tenure — the office's first host comes back after its members elected a
 * successor, and takes the office back without losing a record either side
 * wrote.
 *
 * Three in-process nodes, each with its own :memory: stores and OfficeAuthority:
 * R created the office (owner), A is the member elected while R was away, B a
 * member. A synchronous hub routes frames by node id; a dead node neither sends
 * nor receives. "The room" is modelled as R's room path reaching A alone, which
 * is what a refused gateway session gives R. A and B run the unchanged member
 * code paths (follow a higher announced term, answer catch-up requests).
 */

import { describe, it, expect, afterEach, vi } from 'vitest'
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
import type { M2Frame } from '../../../../../../src/main/apps/runtime/federation/protocol-m2'
import type { BlackboardTask } from '../../../../../../src/shared/apps/team-types'

const OFFICE = 'office-owner'
const EPOCH = 'epoch-1'

interface Node {
  id: string
  dbm: DatabaseManager
  fed: FederationStore
  auth: AuthorityStore
  team: TeamStore
  office: OfficeAuthority
  authorityChanges: Array<{ node: string; term: number }>
}

function task(id: string): BlackboardTask {
  return {
    id, teamId: OFFICE, epochId: EPOCH, title: id, assigneeAppId: null, status: 'pending',
    resultRef: null, note: null, parentId: null, createdByAppId: 'lead', createdAt: 0, updatedAt: 0,
  }
}

describe('owner tenure — the first host takes its office back', () => {
  const created: DatabaseManager[] = []
  const offices: OfficeAuthority[] = []
  afterEach(() => {
    for (const office of offices) office.stop()
    offices.length = 0
    for (const d of created) d.closeAll()
    created.length = 0
  })

  function build() {
    const ids = ['R', 'A', 'B']
    const joinedAt: Record<string, number> = { R: 0, A: 1, B: 2 }
    const dead = new Set<string>()
    const nodes = new Map<string, Node>()
    let roomHolder: string | null = null
    const termsRaised: number[] = []
    const roomClaims: number[] = []
    // Timers run only when a test fires them.
    const timers: Array<{ fn: () => void; live: boolean }> = []
    // Frames to a held node wait until it is flushed.
    const held = new Map<string, FederationMessage[]>()
    // Log entries each node returned to each other node in catch-up answers.
    const returned = new Map<string, number>()

    const route = (to: string, frame: FederationMessage) => {
      const from = (frame as { fromNode?: string }).fromNode ?? 'unknown'
      if (dead.has(to) || dead.has(from)) return
      const queue = held.get(to)
      if (queue) {
        queue.push(frame)
        return
      }
      if (frame.kind === 'catchup-response') {
        const key = `${from}->${to}`
        returned.set(key, (returned.get(key) ?? 0) + (frame.entries?.length ?? 0))
      }
      nodes.get(to)?.office.handle(from, frame as never)
    }

    const stores = new Map<string, Pick<Node, 'dbm' | 'fed' | 'auth' | 'team'>>()
    for (const id of ids) {
      const dbm = createDatabaseManager(':memory:')
      created.push(dbm)
      const db = dbm.getAppDatabase()
      dbm.runMigrations(db, FED_NS, fedMigrations)
      dbm.runMigrations(db, TEAM_NS, teamMigrations)
      const fed = new FederationStore(db)
      const auth = new AuthorityStore(db)
      const team = new TeamStore(db)
      for (const peer of ids) {
        fed.upsertNode({ nodeId: peer, officeId: OFFICE, identity: peer, displayName: peer, joinedAt: joinedAt[peer], lastSeen: 0, status: 'online', advertisedUrl: null })
      }
      auth.patchAuthorityState(OFFICE, { term: 0, authorityNodeId: 'R', rosterEpoch: 1 }, 0)
      stores.set(id, { dbm, fed, auth, team })
    }

    /** Start (or restart) a node's office over its stores: in-memory state starts empty. */
    function startOffice(id: string): void {
      const { dbm, fed, auth, team } = stores.get(id)!
      nodes.get(id)?.office.stop()
      const authorityChanges: Node['authorityChanges'] = []
      const office = createOfficeAuthority({
        officeId: OFFICE,
        selfNodeId: id,
        federationStore: fed,
        authorityStore: auth,
        teamStore: team,
        send: (to, frame) => route(to, frame),
        broadcast: (frame) => {
          if (dead.has(id)) return
          for (const peer of ids) if (peer !== id) route(peer, frame)
        },
        now: () => 0,
        getCurrentRunEpoch: () => null,
        getOwnerStatus: () => 'idle',
        reassignTask: () => {},
        applyMemberWrite: () => {},
        onBecomeAuthority: () => {},
        onAuthorityChange: (node, term) => authorityChanges.push({ node, term }),
        resolveArtifactBytes: async () => null,
        schedule: (_ms, fn) => {
          const timer = { fn, live: true }
          timers.push(timer)
          return () => {
            timer.live = false
          }
        },
        jitter: () => 0,
        ...(id === 'R'
          ? {
              owner: {
                sendTo: (to: string | null, frame: M2Frame) => {
                  const target = to ?? roomHolder
                  if (!target) return false
                  route(target, frame as FederationMessage)
                  return true
                },
                onTermRaised: (term: number) => {
                  termsRaised.push(term)
                },
                claimRoom: (term: number) => {
                  roomClaims.push(term)
                },
              },
            }
          : {}),
      })
      offices.push(office)
      nodes.set(id, { id, dbm, fed, auth, team, office, authorityChanges })
    }
    for (const id of ids) startOffice(id)

    const node = (id: string) => nodes.get(id)!
    return {
      node,
      termsRaised,
      roomClaims,
      restart: startOffice,
      /** Entries `from` returned to `to` in catch-up answers so far. */
      returned: (from: string, to: string) => returned.get(`${from}->${to}`) ?? 0,
      /** How `viewer` sees `peer`'s presence. */
      setStatus: (viewer: string, peer: string, status: 'online' | 'offline') =>
        node(viewer).fed.setNodeStatus(OFFICE, peer, status, 0),
      /** Run every timer armed from `since` on (an index into the armed list). */
      fireTimers: (since: number) => {
        for (const timer of timers.slice(since)) if (timer.live) timer.fn()
      },
      timerCount: () => timers.length,
      kill: (id: string) => dead.add(id),
      revive: (id: string) => dead.delete(id),
      hold: (id: string) => held.set(id, []),
      /** Lose every frame held for `id`. */
      drop: (id: string) => held.delete(id),
      flush: (id: string) => {
        const queue = held.get(id) ?? []
        held.delete(id)
        for (const frame of queue) route(id, frame)
      },
      setRoomHolder: (id: string | null) => (roomHolder = id),
      /** The kernel applies the row, then the write is captured into the log. */
      write: (id: string, taskId: string) => {
        const n = node(id)
        n.team.insertTask(task(taskId))
        n.office.captureLocalWrite({ teamId: OFFICE, epochId: EPOCH, op: 'post_task', payload: task(taskId) as never })
      },
      /** A task moves to `status` at `updatedAt`, applied locally then captured. */
      move: (id: string, taskId: string, status: BlackboardTask['status'], updatedAt: number) => {
        const n = node(id)
        n.team.updateTask(taskId, { status }, updatedAt)
        n.office.captureLocalWrite({ teamId: OFFICE, epochId: EPOCH, op: 'update_task', taskId, payload: { taskId, status, updatedAt } })
      },
      status: (id: string, taskId: string) => node(id).team.getTaskById(taskId)?.status,
      /** Members elect A while R is away. */
      electA: () => {
        node('A').office.termState.setAuthority('A', 1)
        node('B').office.termState.setAuthority('A', 1)
      },
      log: (id: string) => node(id).auth.listLogAfter(OFFICE, 0, 1000).map((e) => `${e.seq}:${e.term}:${(e.payload as { id: string }).id}`),
      tasks: (id: string) => node(id).team.listTasksByTeam(OFFICE).map((t) => t.id).sort(),
    }
  }

  it('takes the room back from the elected member, keeping both sides\' records', () => {
    const c = build()
    c.write('R', 't1')
    expect(c.node('R').office.getCommittedSeq()).toBe(1)

    // R goes away. A is elected and keeps the team working; R wrote one more
    // record just before it dropped, which nobody received.
    c.kill('R')
    c.write('R', 'r1')
    c.revive('R')
    c.kill('R')
    c.electA()
    c.write('A', 'a1')
    c.write('A', 'a2')
    expect(c.tasks('B')).toEqual(['a1', 'a2', 't1'])

    // R is back; the room refuses it because A holds it at term 1.
    c.revive('R')
    c.setRoomHolder('A')
    c.node('R').office.ownerTenure!.onRoomRefused(1)

    const r = c.node('R')
    expect(r.office.getTerm()).toBe(2)
    expect(r.office.isAuthoritySelf()).toBe(true)
    expect(c.termsRaised).toEqual([2])
    // A's log is adopted at its own seqs; R's unreplicated record follows it.
    expect(c.log('R')).toEqual(['1:0:t1', '2:1:a1', '3:1:a2', '4:2:r1'])
    expect(c.tasks('R')).toEqual(['a1', 'a2', 'r1', 't1'])

    // Both members follow R at the higher term.
    for (const id of ['A', 'B']) {
      expect(c.node(id).office.termState.getAuthorityNodeId()).toBe('R')
      expect(c.node(id).office.getTerm()).toBe(2)
    }

    // They catch up from R and end with every record.
    c.node('A').office.replication.requestCatchupFrom('R')
    c.node('B').office.replication.requestCatchupFrom('R')
    expect(c.tasks('A')).toEqual(['a1', 'a2', 'r1', 't1'])
    expect(c.tasks('B')).toEqual(['a1', 'a2', 'r1', 't1'])

    // R's next record reaches everyone.
    c.write('R', 'r2')
    expect(c.tasks('A')).toContain('r2')
    expect(c.tasks('B')).toContain('r2')
  })

  it('takes back from a returning member, then recovers what another member alone kept', () => {
    const c = build()
    c.write('R', 't1')
    c.kill('R')
    c.electA()
    c.write('A', 'a1')
    // B drops before A's last record, so only A keeps a2.
    c.kill('B')
    c.write('A', 'a2')
    c.kill('A')

    // R comes back first and hosts alone, writing as it goes.
    c.revive('R')
    c.write('R', 'r1')

    // B returns and is admitted: its higher term makes R adopt its log.
    c.revive('B')
    c.node('R').office.ownerTenure!.verifyNode('B')
    expect(c.node('R').office.getTerm()).toBe(2)
    expect(c.tasks('R')).toEqual(['a1', 'r1', 't1'])
    expect(c.node('B').office.termState.getAuthorityNodeId()).toBe('R')

    // A returns later and follows R before it is compared: what it holds is
    // still read from its log.
    c.revive('A')
    c.node('A').office.handle('R', { kind: 'authority-announce', officeId: OFFICE, fromNode: 'R', term: 2, fid: 'announce' } as never)
    expect(c.node('A').office.getTerm()).toBe(2)
    c.node('R').office.ownerTenure!.verifyNode('A')
    expect(c.tasks('R')).toEqual(['a1', 'a2', 'r1', 't1'])

    // A's copy differs where R has r1, so its catch-up is a snapshot: it ends
    // with R's whole board.
    c.node('A').office.replication.requestCatchupFrom('R')
    expect(c.tasks('A')).toEqual(['a1', 'a2', 'r1', 't1'])
    c.node('B').office.replication.requestCatchupFrom('R')
    expect(c.tasks('B')).toEqual(['a1', 'a2', 'r1', 't1'])
  })

  it('answers a probed node\'s catch-up only after its log was compared', () => {
    const c = build()
    c.write('R', 't1')
    c.kill('R')
    c.electA()
    c.write('A', 'a1')
    c.kill('A')
    c.revive('R')
    c.write('R', 'r1')

    // B already follows R, holds a1 where R holds r1, and asks for pages while
    // R's probe of it is still on its way: the request waits for the comparison.
    const b = c.node('B')
    c.node('R').office.termState.setAuthority('R', 2)
    b.office.handle('R', { kind: 'authority-announce', officeId: OFFICE, fromNode: 'R', term: 2, fid: 'x' } as never)
    c.hold('B')
    c.node('R').office.ownerTenure!.verifyNode('B')
    b.office.replication.requestCatchupFrom('R')
    expect(c.tasks('B')).toEqual(['a1', 't1'])

    // The probe is answered: R takes a1, and B's held request is answered with
    // a snapshot, since its copy differs where R holds r1.
    c.flush('B')
    expect(c.tasks('R')).toEqual(['a1', 'r1', 't1'])
    expect(c.tasks('B')).toEqual(['a1', 'r1', 't1'])
  })

  it('leaves a node that holds nothing new alone', () => {
    const c = build()
    c.write('R', 't1')
    c.write('R', 't2')
    const before = c.log('R')
    c.node('R').office.ownerTenure!.verifyNode('A')
    c.node('R').office.ownerTenure!.verifyNode('B')
    expect(c.log('R')).toEqual(before)
    expect(c.node('R').office.getTerm()).toBe(0)
    expect(c.node('R').office.ownerTenure!.describe()).toContain('tookBack=0 merged=0')
  })

  it('takes the office back when a frame shows a higher term', () => {
    const c = build()
    c.write('R', 't1')
    c.kill('R')
    c.electA()
    c.write('A', 'a1')
    c.revive('R')
    // A's announce of its tenure reaches R: R does not follow it.
    c.node('R').office.handle('A', { kind: 'authority-announce', officeId: OFFICE, fromNode: 'A', term: 1, fid: 'y' } as never)
    expect(c.node('R').office.isAuthoritySelf()).toBe(true)
    expect(c.node('R').office.getTerm()).toBe(2)
    expect(c.tasks('R')).toEqual(['a1', 't1'])
    expect(c.node('A').office.termState.getAuthorityNodeId()).toBe('R')
  })

  it('claims a room whose holder is gone above its pin, keeping its own term until it merges', () => {
    const c = build()
    c.write('R', 't1')
    c.kill('R')
    c.electA()
    c.write('A', 'a1')
    c.kill('A')

    // R is refused by a room pinned at A's term, and A no longer answers.
    c.revive('R')
    c.setRoomHolder('A')
    const mark = c.timerCount()
    c.node('R').office.ownerTenure!.onRoomRefused(1)
    c.fireTimers(mark)
    expect(c.roomClaims).toEqual([2])
    expect(c.node('R').office.getTerm()).toBe(0)

    // B, which followed A, is admitted: its log is merged and the term moves
    // to the one the room was claimed with.
    c.node('R').office.ownerTenure!.verifyNode('B')
    expect(c.node('R').office.getTerm()).toBe(2)
    expect(c.tasks('R')).toEqual(['a1', 't1'])
  })

  it('drops another tenure\'s replicated writes, logging the first and counting the rest', () => {
    const c = build()
    c.write('R', 't1')
    // A holds a newer tenure and keeps writing while R's probe of it is unanswered.
    c.hold('A')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      for (const seq of [2, 3, 4]) {
        c.node('R').office.handle('A', {
          kind: 'blackboard-replicate', officeId: OFFICE, fromNode: 'A', term: 1, seq, op: 'post_task',
          payload: task(`a${seq}`) as never, fid: `fid-a${seq}`,
        })
      }
      const drops = warn.mock.calls.filter((args) => String(args[0]).includes('replicated writes of another tenure dropped'))
      expect(drops).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
    expect(c.node('R').office.ownerTenure!.describe()).toContain('foreignDropped=3')
    expect(c.tasks('R')).toEqual(['t1'])
  })

  it('repeats its term until a member that missed the announce joins it again', () => {
    const c = build()
    c.write('R', 't1')
    c.kill('R')
    c.electA()
    c.write('A', 'a1')
    c.revive('R')
    c.setRoomHolder('A')
    // B is unreachable while R takes the office back, so it misses the announce.
    c.kill('B')
    const mark = c.timerCount()
    c.node('R').office.ownerTenure!.onRoomRefused(1)
    expect(c.node('R').office.getTerm()).toBe(2)
    expect(c.node('B').office.termState.getAuthorityNodeId()).toBe('A')
    expect(c.node('R').office.ownerTenure!.describe()).toContain('awaitingRejoin=2')

    c.revive('B')
    c.fireTimers(mark)
    expect(c.node('B').office.termState.getAuthorityNodeId()).toBe('R')
    expect(c.node('B').office.getTerm()).toBe(2)

    // Once both have joined R again, nothing is repeated.
    c.node('R').office.ownerTenure!.verifyNode('A')
    c.node('R').office.ownerTenure!.verifyNode('B')
    expect(c.node('R').office.ownerTenure!.describe()).not.toContain('awaitingRejoin')
  })

  describe('a member coming back to an office nobody took over', () => {
    /** 500 records, B confirmed offline, 10 more records, B back. */
    function longOfficeWithReturningMember(restartOwnerMeanwhile: boolean) {
      const c = build()
      for (let i = 0; i < 500; i++) c.write('R', `t${i}`)
      c.kill('B')
      c.setStatus('R', 'B', 'offline')
      for (let i = 0; i < 10; i++) c.write('R', `n${i}`)
      expect(c.node('R').office.getCommittedSeq()).toBe(510)
      if (restartOwnerMeanwhile) c.restart('R')
      c.revive('B')
      c.setStatus('R', 'B', 'online')
      c.node('R').office.ownerTenure!.verifyNode('B')
      return c
    }

    for (const restarted of [false, true]) {
      it(`compares from the member's last entry, not the whole history${restarted ? ' (owner restarted meanwhile)' : ''}`, () => {
        const c = longOfficeWithReturningMember(restarted)
        // One or two entries are compared, never the member's 500.
        expect(c.returned('B', 'R')).toBeGreaterThan(0)
        expect(c.returned('B', 'R')).toBeLessThanOrEqual(10)
        expect(c.log('R')).toHaveLength(510)
        expect(c.node('R').office.getTerm()).toBe(0)
        expect(c.node('R').office.ownerTenure!.describe()).toContain('tookBack=0 merged=0')

        // B then catches up with exactly what it missed.
        c.node('B').office.replication.requestCatchupFrom('R')
        expect(c.tasks('B')).toHaveLength(510)
        expect(c.returned('R', 'B')).toBe(10)
      })
    }
  })

  describe('a task the elected member moved while the owner was away', () => {
    function moveWhileAway() {
      const c = build()
      c.write('R', 't1')
      c.kill('R')
      c.electA()
      c.move('A', 't1', 'done', 10)
      expect(c.status('B', 't1')).toBe('done')
      c.revive('R')
      c.setRoomHolder('A')
      return c
    }

    it('keeps the move when the owner takes the office back', () => {
      const c = moveWhileAway()
      c.node('R').office.ownerTenure!.onRoomRefused(1)
      expect(c.node('R').office.getTerm()).toBe(2)
      expect(c.status('R', 't1')).toBe('done')
      for (const id of ['A', 'B']) {
        c.node(id).office.replication.requestCatchupFrom('R')
        expect(c.status(id, 't1')).toBe('done')
      }
    })

    it('keeps the move when the elected member can only answer with a snapshot', () => {
      const c = moveWhileAway()
      // Its log no longer reaches back to where the owner compares.
      c.node('A').auth.pruneLogBefore(OFFICE, 1)
      c.node('R').office.ownerTenure!.onRoomRefused(1)
      expect(c.node('R').office.getTerm()).toBe(2)
      expect(c.status('R', 't1')).toBe('done')
      // Every member is brought to the owner's board, which must not undo the move.
      for (const id of ['A', 'B']) {
        c.node(id).office.replication.requestCatchupFrom('R')
        expect(c.status(id, 't1')).toBe('done')
      }
    })
  })

  it('keeps its own task when a member that never took over answers with a snapshot stamped by a clock running ahead', () => {
    const c = build()
    c.write('R', 't1')
    // A member whose clock runs ahead moves t1; the acknowledgements are lost.
    c.hold('R')
    c.move('R', 't1', 'pending', 1000)
    c.drop('R')
    expect(c.status('B', 't1')).toBe('pending')
    // While B is away the owner moves t1 on, by its own slower clock.
    c.kill('B')
    c.move('R', 't1', 'done', 10)
    // B's log no longer reaches back to the last entry it acknowledged.
    c.node('B').auth.pruneLogBefore(OFFICE, 1)
    expect(c.node('B').team.getTaskById('t1')?.updatedAt).toBe(1000)
    c.revive('B')

    c.node('R').office.ownerTenure!.verifyNode('B')
    expect(c.node('R').office.getTerm()).toBe(0)
    expect(c.status('R', 't1')).toBe('done')
    expect(c.status('A', 't1')).toBe('done')
    // B is brought to the owner's board.
    c.node('B').office.replication.requestCatchupFrom('R')
    expect(c.status('B', 't1')).toBe('done')
  })
})
