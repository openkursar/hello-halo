/**
 * office-authority — a 3-node in-process office proving the resilience core end to
 * end:
 *   - the authority's writes replicate to hot-standbys and COMMIT with
 *     heir-inclusion (no lost committed write);
 *   - when the authority is confirmed-offline, the heir is elected and becomes the
 *     new authority at term+1, and a previously-committed write is present on the
 *     successor (no lost committed write across handover).
 *
 * Each node has its own :memory: db (FederationStore + AuthorityStore + TeamStore)
 * and an OfficeAuthority; a synchronous hub routes frames by node id (a dead node
 * neither sends nor receives). Presence is driven explicitly.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { createBlackboardWriter } from '@hello-halo/agent-sdk/collaboration'
import { isOwnerReceiptActivityId } from '../../../../../../src/shared/apps/team-turn-timeout'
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
import type { MemberWriteRecord } from '../../../../../../src/main/apps/runtime/federation/authority/replication'
import { createLateReceiptObserver } from '../../../../../../src/main/apps/runtime/team/late-receipt'
import type { FederationMessage } from '../../../../../../src/main/apps/runtime/federation/types'
import type { TeamMember } from '../../../../../../src/main/apps/team'
import type { BlackboardTask, TeamActivity } from '../../../../../../src/shared/apps/team-types'

const OFFICE = 'office-x'
const EPOCH = 'epoch-1'

interface Node {
  id: string
  dbm: DatabaseManager
  fed: FederationStore
  auth: AuthorityStore
  team: TeamStore
  office: OfficeAuthority
  onBecomeAuthority: ReturnType<typeof vi.fn>
  /** Member writes this node admitted and applied through its kernel blackboard. */
  applied: MemberWriteRecord[]
}

function task(id: string, assignee: string | null = null, status: BlackboardTask['status'] = 'pending'): BlackboardTask {
  const now = 0
  return {
    id, teamId: OFFICE, epochId: EPOCH, title: id, assigneeAppId: assignee, status,
    resultRef: null, note: null, parentId: null, createdByAppId: 'lead', createdAt: now, updatedAt: now,
  }
}

describe('office-authority (3-node resilience integration)', () => {
  const created: DatabaseManager[] = []
  const offices: OfficeAuthority[] = []
  afterEach(() => {
    for (const office of offices) office.stop()
    offices.length = 0
    for (const d of created) d.closeAll()
    created.length = 0
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  function build(timedElection = false, shouldDrop?: (to: string, frame: FederationMessage) => boolean): {
    nodes: Record<string, Node>
    kill: (id: string) => void
    revive: (id: string) => void
    sent: { to: string; frame: FederationMessage }[]
  } {
    const ids = ['A', 'B', 'C']
    const joinedAt: Record<string, number> = { A: 1, B: 2, C: 3 }
    const dead = new Set<string>()
    const registry = new Map<string, Node>()
    const sent: { to: string; frame: FederationMessage }[] = []

    const route = (to: string, frame: FederationMessage) => {
      sent.push({ to, frame })
      if (shouldDrop?.(to, frame)) return
      if (dead.has(to)) return
      const from = (frame as { fromNode?: string }).fromNode ?? 'unknown'
      if (dead.has(from)) return
      const n = registry.get(to)
      if (n) n.office.handle(from, frame as never)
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
      auth.patchAuthorityState(OFFICE, { term: 1, authorityNodeId: 'A', rosterEpoch: 1 }, 0)
      const onBecomeAuthority = vi.fn()
      const applied: MemberWriteRecord[] = []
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
        applyMemberWrite: (record) => applied.push(record),
        onBecomeAuthority,
        onAuthorityChange: () => {},
        resolveArtifactBytes: async () => null,
        // Synchronous election: confirms arrive during broadcast, so the timer
        // never needs to fire — a no-op scheduler keeps the test deterministic.
        schedule: timedElection ? undefined : () => () => {},
        jitter: () => 0,
      })
      offices.push(office)
      registry.set(id, { id, dbm, fed, auth, team, office, onBecomeAuthority, applied })
    }

    const nodes = Object.fromEntries(registry) as Record<string, Node>
    const kill = (id: string) => {
      dead.add(id)
      for (const peerId of ids) {
        if (peerId === id) continue
        nodes[peerId].fed.setNodeStatus(OFFICE, id, 'offline', 0)
      }
    }
    const revive = (id: string) => {
      dead.delete(id)
      for (const peerId of ids) {
        if (peerId === id) continue
        nodes[peerId].fed.setNodeStatus(OFFICE, id, 'online', 0)
      }
    }
    return { nodes, kill, revive, sent }
  }

  it('replicates the authority writes and commits with heir-inclusion', () => {
    const { nodes } = build()
    const A = nodes.A
    const t1 = task('t1')
    A.office.captureLocalWrite({ teamId: OFFICE, epochId: EPOCH, op: 'post_task', payload: t1 as unknown as Record<string, unknown>, taskId: 't1' })

    expect(A.office.getCommittedSeq()).toBe(1) // majority(B,C)=2 acked incl heir B
    expect(nodes.B.team.getTaskById('t1')).toBeTruthy()
    expect(nodes.C.team.getTaskById('t1')).toBeTruthy()
  })

  it('leaderCommit: a standby learns committedSeq from a later replicate (enables election restriction)', () => {
    const { nodes } = build()
    // First write commits on A (committedSeq → 1). The replicate frame for it was
    // sent before its acks, so it carried committedSeq 0; standbys are still 0.
    nodes.A.office.captureLocalWrite({ teamId: OFFICE, epochId: EPOCH, op: 'post_task', payload: task('t1') as unknown as Record<string, unknown>, taskId: 't1' })
    expect(nodes.A.office.getCommittedSeq()).toBe(1)
    // A SECOND write now carries committedSeq=1 in its leaderCommit → standbys learn it.
    nodes.A.office.captureLocalWrite({ teamId: OFFICE, epochId: EPOCH, op: 'post_task', payload: task('t2') as unknown as Record<string, unknown>, taskId: 't2' })
    expect(nodes.B.office.getCommittedSeq()).toBeGreaterThanOrEqual(1)
    expect(nodes.C.office.getCommittedSeq()).toBeGreaterThanOrEqual(1)
  })

  it('AC-5.1/5.2: authority dies → heir elected at term+1, committed write survives', () => {
    const { nodes, kill } = build()
    nodes.A.office.captureLocalWrite({ teamId: OFFICE, epochId: EPOCH, op: 'post_task', payload: task('t1') as unknown as Record<string, unknown>, taskId: 't1' })
    expect(nodes.A.office.getCommittedSeq()).toBe(1)

    kill('A')
    nodes.B.office.onNodePresence('A', 'offline')
    nodes.C.office.onNodePresence('A', 'offline')

    // The heir B (earliest joined_at among survivors) wins term 2.
    expect(nodes.B.office.isAuthoritySelf()).toBe(true)
    expect(nodes.B.office.getTerm()).toBe(2)
    expect(nodes.B.onBecomeAuthority).toHaveBeenCalledWith(2)

    expect(nodes.B.team.getTaskById('t1')).toBeTruthy()
  })

  function member(appId: string, ownerNodeId: string): TeamMember {
    return {
      teamId: OFFICE,
      appId,
      memberName: appId,
      role: 'worker',
      isLead: false,
      aiProvisioned: false,
      addedAt: 1,
      ownerNodeId,
      origin: ownerNodeId === 'A' ? 'local' : 'remote',
      memberIdentity: appId,
      scopeJson: null,
    }
  }

  /** A directed act (message/reply): the actor and the target sit on DIFFERENT nodes. */
  function directedActivity(actorAppId: string, targetAppId: string): TeamActivity {
    return {
      id: 'act-1',
      teamId: OFFICE,
      epochId: EPOCH,
      kind: 'message',
      actorAppId,
      targetAppId,
      subject: 'hello',
      body: null,
      refId: null,
      correlationId: null,
      status: 'sent',
      createdAt: 0,
    }
  }

  it("records a joiner's directed activity: the actor it owns carries the write, not the target it does not", () => {
    // Drop `actorAppId` from the resolvable subject fields and the only claim
    // left is targetAppId — a member of the AUTHORITY's node — so every
    // cross-node message record is refused non-retryably and rolled back.
    const { nodes, sent } = build()
    for (const id of ['A', 'B', 'C']) {
      nodes[id].team.addMember(member('remote-wkr', 'B'))
      nodes[id].team.addMember(member('local-wkr', 'A'))
    }

    nodes.A.office.handle('B', {
      kind: 'blackboard-write',
      officeId: OFFICE,
      fromNode: 'B',
      term: nodes.A.office.getTerm(),
      op: 'post_activity',
      payload: directedActivity('remote-wkr', 'local-wkr') as unknown as Record<string, unknown>,
      fid: 'fid-activity-1',
    } as never)

    expect(nodes.A.applied.map((r) => r.op)).toEqual(['post_activity'])
    expect(sent.some((s) => s.frame.kind === 'reject')).toBe(false)
  })

  it('admits a dismissal or recovery only from the failed member’s writable owner in the named task', () => {
    const { nodes, sent } = build()
    const { team, office, applied } = nodes.A
    team.insertTeam({ id: OFFICE, name: OFFICE, owningSpaceId: 'space', goal: 'g', leadAppId: null, memberSourcing: 'manual',
      collabMode: 'structured', escalationRouting: 'user', status: 'idle', currentEpochId: null, createdAt: 1, updatedAt: 1 })
    team.addMember(member('worker', 'A'))
    team.addMember(member('writer', 'B'))
    team.addMember({ ...member('reader', 'C'), scopeJson: JSON.stringify({ visibility: 'readonly' }) })
    team.insertEpoch({ id: EPOCH, teamId: OFFICE, startedAt: 1, endedAt: null, endReason: null, summary: null, lifecycle: 'conversation' }, 'manual')
    team.insertActivity({ ...directedActivity('worker', 'writer'), kind: 'reply', status: 'error' })
    const marker = { ...directedActivity('worker', 'writer'), kind: 'decision', id: 'dismiss', targetAppId: null,
      status: null, subject: 'Ignored a failure alert', refId: 'act-1', correlationId: 'failure-ignored:act-1' }
    let attempt = 0
    function write(from: string, patch = {}, fromNode = from) {
      office.handle(from, { kind: 'blackboard-write', officeId: OFFICE, fromNode, term: office.getTerm(),
        op: 'post_activity', payload: { ...marker, ...patch }, fid: `attempt-${++attempt}` })
    }
    write('C')
    write('C', {}, 'B')
    write('B', { epochId: 'another-task' })
    write('B', { actorAppId: 'writer' })
    write('B', { refId: 'missing', correlationId: 'failure-ignored:missing' })
    write('B', { correlationId: 'execution-recovered:act-1' })
    write('B')
    team.insertActivity({ ...directedActivity('writer', 'worker'), id: 'act-2', kind: 'reply', status: 'timeout' })
    const dismissal = { ...marker, actorAppId: 'writer', refId: 'act-2', correlationId: 'failure-ignored:act-2' }
    write('C', dismissal, 'B')
    expect(applied).toHaveLength(0)
    expect(sent.filter(({ frame }) => frame.kind === 'reject')).toHaveLength(8)
    write('B', dismissal)
    const recovery = { ...dismissal, id: 'recover', correlationId: 'execution-recovered:act-2' }
    write('B', recovery)
    team.participants.insert({ ...member('temp', 'B'), epochId: EPOCH, parentAppId: 'writer', isTemporary: true })
    team.insertActivity({ ...directedActivity('temp', 'worker'), id: 'act-3', kind: 'reply', status: 'error' })
    const temporary = { ...marker, id: 'dismiss-temp', actorAppId: 'temp', refId: 'act-3', correlationId: 'failure-ignored:act-3' }
    write('B', temporary)
    expect(applied.map(record => record.payload)).toEqual([dismissal, recovery, temporary])
  })

  it('admits and stores one late receipt from its original recipient node, without its private body', () => {
    const { nodes, sent } = build()
    for (const { team } of Object.values(nodes)) {
      team.addMember(member('reply-author', 'C'))
      team.addMember(member('reply-recipient', 'B'))
      team.insertEpoch({ id: EPOCH, teamId: OFFICE, startedAt: 1, endedAt: null, endReason: null, summary: null, lifecycle: 'run' }, 'manual')
    }
    const writer = createBlackboardWriter({ store: nodes.B.team, onWrite: record => {
      nodes.A.office.handle('B', { kind: 'blackboard-write', officeId: OFFICE, fromNode: 'B', term: nodes.A.office.getTerm(),
        op: record.op, payload: record.payload, fid: 'late-final' } as never)
    } })
    const observer = createLateReceiptObserver(nodes.B.team, writer.postActivity, new Map(), { teamId: OFFICE, epochId: EPOCH, actorAppId: 'reply-author', targetAppId: 'reply-recipient', correlationId: 'original-corr' })
    observer({ kind: 'result', content: 'private response' })
    observer({ kind: 'result', content: 'duplicate' })
    expect(sent.some(s => s.frame.kind === 'reject')).toBe(false)
    expect(nodes.A.applied).toHaveLength(1)
    expect(nodes.A.applied[0].payload).toMatchObject({ actorAppId: 'reply-author', targetAppId: 'reply-recipient', correlationId: 'original-corr', kind: 'reply', status: 'ok', body: null })
    const saved = nodes.B.team.listActivityByEpoch(OFFICE, EPOCH)
    expect(saved).toHaveLength(1)
    expect(isOwnerReceiptActivityId(saved[0].id)).toBe(true)
    expect(nodes.A.applied[0].payload.id).toBe(saved[0].id)
    expect(JSON.stringify(saved)).not.toContain('private response')
    expect(JSON.stringify(nodes.A.applied)).not.toContain('private response')
  })

  it('refuses a write that names only members the sending node does not own', () => {
    const { nodes, sent } = build()
    for (const id of ['A', 'B', 'C']) {
      nodes[id].team.addMember(member('remote-wkr', 'B'))
      nodes[id].team.addMember(member('local-wkr', 'A'))
    }

    // B owns `remote-wkr`, yet claims to act AS the authority's own member.
    nodes.A.office.handle('B', {
      kind: 'blackboard-write',
      officeId: OFFICE,
      fromNode: 'B',
      term: nodes.A.office.getTerm(),
      op: 'post_activity',
      payload: directedActivity('local-wkr', 'local-wkr') as unknown as Record<string, unknown>,
      fid: 'fid-activity-2',
    } as never)

    expect(nodes.A.applied).toHaveLength(0)
    expect(
      sent.some((s) => s.frame.kind === 'reject' && (s.frame as { reason?: string }).reason === 'SCOPE_DENIED')
    ).toBe(true)
  })

  it('O-SB / partition minority: with two peers dead, the lone survivor pauses (no double authority)', () => {
    const { nodes, kill } = build()
    // Kill A and C → B is alone against a last-known roster of 3 (quorum 2).
    kill('A')
    kill('C')
    nodes.B.office.onNodePresence('A', 'offline')
    nodes.B.office.onNodePresence('C', 'offline')
    expect(nodes.B.office.isAuthoritySelf()).toBe(false)
    expect(nodes.B.office.getTerm()).toBe(1) // tenure unchanged (no election won)
  })

  it('automatically resumes after the original authority returns, with writes still using that authority', () => {
    vi.useFakeTimers()
    const { nodes, kill, revive, sent } = build(true)
    kill('A')
    kill('C')
    nodes.B.office.onNodePresence('A', 'offline')
    vi.advanceTimersByTime(60_000)
    expect(nodes.B.office.isPaused()).toBe(true)

    nodes.B.office.handle('A', {
      kind: 'catchup-response', officeId: OFFICE, fromNode: 'A', term: 10,
      reFid: 'unrequested', mode: 'incremental', entries: [], committedSeq: 0, fid: 'replayed',
    })
    expect(nodes.B.office.getTerm()).toBe(1)
    expect(nodes.B.office.isPaused()).toBe(true)

    revive('A')
    nodes.B.office.onNodePresence('A', 'online')
    expect(sent.some(({ to, frame }) => to === 'A' && frame.kind === 'catchup-request')).toBe(true)
    expect(nodes.B.office.isPaused()).toBe(false)
    expect(nodes.B.office.handover.election.isElecting()).toBe(false)
    expect(nodes.B.office.isAuthoritySelf()).toBe(false)
    expect(nodes.B.onBecomeAuthority).not.toHaveBeenCalled()

    nodes.A.office.captureLocalWrite({
      teamId: OFFICE, epochId: EPOCH, op: 'post_task',
      payload: task('after-recovery') as unknown as Record<string, unknown>, taskId: 'after-recovery',
    })
    expect(nodes.B.team.getTaskById('after-recovery')).not.toBeNull()
    vi.advanceTimersByTime(60_000)
    expect(nodes.B.office.isPaused()).toBe(false)
  })

  it('does not resume a paused node from a catch-up served by another voter', () => {
    vi.useFakeTimers()
    const { nodes, kill, revive } = build(true)
    kill('A')
    kill('C')
    nodes.B.office.onNodePresence('A', 'offline')
    vi.advanceTimersByTime(60_000)
    expect(nodes.B.office.isPaused()).toBe(true)

    revive('C')
    nodes.B.office.replication.requestCatchupFrom('C')
    expect(nodes.B.office.isPaused()).toBe(true)
    expect(nodes.B.office.termState.getAuthorityNodeId()).toBe('A')
  })

  it('does not treat a returning former authority as the winner of a newer term', () => {
    vi.useFakeTimers()
    const { nodes, kill, revive } = build(true)
    kill('A')
    kill('C')
    nodes.B.office.onNodePresence('A', 'offline')
    vi.advanceTimersByTime(60_000)

    nodes.A.office.termState.setAuthority('C', 2)
    nodes.C.office.termState.setAuthority('C', 2)
    revive('A')
    nodes.B.office.onNodePresence('A', 'online')
    expect(nodes.B.office.isPaused()).toBe(true)
    expect(nodes.B.office.getTerm()).toBe(1)
    expect(nodes.B.office.termState.getAuthorityNodeId()).toBe('A')

    revive('C')
    nodes.B.office.handle('C', {
      kind: 'authority-announce', officeId: OFFICE, fromNode: 'C', term: 2, fid: 'winner',
    })
    expect(nodes.B.office.isPaused()).toBe(false)
    expect(nodes.B.office.getTerm()).toBe(2)
    expect(nodes.B.office.termState.getAuthorityNodeId()).toBe('C')
    expect(nodes.B.onBecomeAuthority).not.toHaveBeenCalled()
  })

  it('retries a lost recovery response only until the paused office catches up', () => {
    vi.useFakeTimers()
    let dropped = false
    const { nodes, kill, revive, sent } = build(true, (to, frame) => {
      if (to !== 'B' || frame.kind !== 'catchup-response' || dropped) return false
      dropped = true
      return true
    })
    kill('A')
    kill('C')
    nodes.B.office.onNodePresence('A', 'offline')
    vi.advanceTimersByTime(60_000)
    revive('A')
    nodes.B.office.onNodePresence('A', 'online')
    expect(nodes.B.office.isPaused()).toBe(true)

    vi.advanceTimersByTime(4_000)
    expect(nodes.B.office.isPaused()).toBe(false)
    const requests = () => sent.filter(({ frame }) => frame.kind === 'catchup-request').length
    expect(requests()).toBe(2)
    vi.advanceTimersByTime(60_000)
    expect(requests()).toBe(2)
  })

  it.each(['stopped', 'offline'] as const)('does not retry recovery after the office is %s', reason => {
    vi.useFakeTimers()
    const { nodes, kill, revive, sent } = build(true, (to, frame) => to === 'B' && frame.kind === 'catchup-response')
    kill('A')
    kill('C')
    nodes.B.office.onNodePresence('A', 'offline')
    vi.advanceTimersByTime(60_000)
    revive('A')
    nodes.B.office.onNodePresence('A', 'online')
    if (reason === 'stopped') nodes.B.office.stop()
    else kill('A')
    const requests = sent.filter(({ frame }) => frame.kind === 'catchup-request').length
    vi.advanceTimersByTime(60_000)
    expect(sent.filter(({ frame }) => frame.kind === 'catchup-request')).toHaveLength(requests)
    expect(nodes.B.office.isPaused()).toBe(true)
  })
})
