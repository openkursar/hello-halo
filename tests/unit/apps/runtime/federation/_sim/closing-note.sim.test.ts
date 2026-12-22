import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildTrafficCluster, SIM_EPOCH, SIM_OFFICE, type TrafficCluster } from './traffic-cluster'
import { createBoardDigest } from '../../../../../../src/main/apps/runtime/team/board-digest'
import type { BlackboardReplicateFrame, BlackboardWriteFrame } from '../../../../../../src/main/apps/runtime/federation/protocol-m2'
import type { TeamActivity } from '../../../../../../src/shared/apps/team-types'

describe('protocol 4 turn endings', () => {
  let cluster: TrafficCluster
  beforeEach(() => {
    vi.useFakeTimers()
    cluster = buildTrafficCluster(2)
    cluster.advance(5000)
  })
  afterEach(() => {
    cluster.dispose()
    vi.useRealTimers()
  })

  it.each(['host', 'joiner'])('keeps a %s’s closing words out of legacy agent summaries', origin => {
    const { host, joiners: [member, reader], capture, captured } = cluster
    const author = origin === 'host' ? host : member
    capture.add(host.id)
    capture.add(reader.id)
    const payload = { id: 'closing', teamId: SIM_OFFICE, epochId: SIM_EPOCH, actorAppId: author.appId,
      targetAppId: reader.appId, kind: 'reply', status: 'ok', body: 'DRAFT', subject: 'DRAFT',
      correlationId: 'ask', refId: 'turn-closing', createdAt: Date.now() }
    const write = { teamId: SIM_OFFICE, epochId: SIM_EPOCH, op: 'post_activity' as const, payload }
    if (origin === 'host') host.manager.routeAuthorityWrite(write)
    else member.manager.sendMemberWrite({ ...write, hostNodeId: host.id, fid: 'member-closing' })
    const expected = { kind: 'turn_end', subject: '', targetAppId: null, body: 'DRAFT' }
    const forwarded = captured.get(reader.id)?.find(f => f.kind === 'blackboard-replicate') as BlackboardReplicateFrame
    expect(forwarded?.payload).toMatchObject(expected)
    if (origin === 'joiner') {
      const inbound = captured.get(host.id)?.find(f => f.kind === 'blackboard-write') as BlackboardWriteFrame
      expect(inbound?.payload).toEqual(forwarded.payload)
      // A legacy host persists the opaque row and can serve it back in a snapshot.
      host.team.insertActivity(inbound.payload as unknown as TeamActivity)
      expect(host.team.listActivityByEpoch(SIM_OFFICE, SIM_EPOCH)).toEqual([forwarded.payload])
    }
    expect(reader.team.listActivityByEpoch(SIM_OFFICE, SIM_EPOCH)).toEqual([payload])
    expect(createBoardDigest({ store: reader.team }).render({ teamId: SIM_OFFICE, epochId: SIM_EPOCH, viewerAppId: reader.appId })).toBeNull()
  })
})
