import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildTrafficCluster, SIM_EPOCH, SIM_OFFICE, type TrafficCluster } from './traffic-cluster'
import { createBoardDigest } from '../../../../../../src/main/apps/runtime/team/board-digest'
import { isLegacyActivity, type TeamActivity } from '../../../../../../src/shared/apps/team-types'

describe('replicated team communication', () => {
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

  it.each(['host', 'joiner'])('preserves a %s’s actual message without turning a legacy marker into a reply', origin => {
    const { host, joiners: [member, reader] } = cluster
    const author = origin === 'host' ? host : member
    const send = (payload: Record<string, unknown>) => {
      const write = { teamId: SIM_OFFICE, epochId: SIM_EPOCH, op: 'post_activity' as const, payload }
      if (origin === 'host') host.manager.routeAuthorityWrite(write)
      else member.manager.sendMemberWrite({ ...write, hostNodeId: host.id, fid: `member-${payload.id}` })
    }
    const message = { id: 'message', teamId: SIM_OFFICE, epochId: SIM_EPOCH, actorAppId: author.appId,
      targetAppId: reader.appId, kind: 'message', status: 'sent', body: 'I cannot do that.', subject: 'I cannot do that.',
      correlationId: 'ask', refId: null, createdAt: Date.now() }
    const legacy = { ...message, id: 'closing', kind: 'turn_end', status: 'ok', body: 'DRAFT', subject: '', targetAppId: null }
    expect(isLegacyActivity(legacy as unknown as TeamActivity)).toBe(true)
    send(legacy)
    expect(createBoardDigest({ store: reader.team }).render({ teamId: SIM_OFFICE, epochId: SIM_EPOCH, viewerAppId: reader.appId })).toBeNull()
    send(message)
    expect(reader.team.listActivityByEpoch(SIM_OFFICE, SIM_EPOCH)).toEqual([message])
  })
})
