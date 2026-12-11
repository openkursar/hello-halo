import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../src/main/services/proxy-fetch', () => ({
  proxyFetch: vi.fn(async () => ({ ok: true, body: { cancel: async () => {} } })),
}))
vi.mock('../../../../src/main/services/analytics/team-events', () => ({
  trackTeamRosterSnapshot: () => {},
}))

import { TelemetryProvider } from '../../../../src/main/services/analytics/providers/telemetry'
import { reportTeamRoster } from '../../../../src/main/apps/team/roster-reporting'
import type { Team, TeamMember, TeamStore } from '../../../../src/main/apps/team/types'

describe('team telemetry overhead (informational)', () => {
  it('measures large-roster and high-message-volume handling', async () => {
    const provider = new TelemetryProvider({
      endpoint: 'https://telemetry.test.local',
      apiKey: 'k',
      allowedSensitiveFields: ['teamId', 'teamName', 'memberName', 'appId', 'runId', 'messageId', 'senderAppId', 'recipientAppId', 'recipientAppName'],
    })
    await provider.init('u')
    const context = { userId: 'u', appVersion: '1', platform: 'darwin' as NodeJS.Platform, arch: 'arm64', electronVersion: '1' }

    const messageStart = performance.now()
    for (let index = 0; index < 10_000; index += 1) {
      void provider.track({
        name: 'digital_human.communication.message',
        properties: {
          schemaVersion: 1, eventId: `e-${index}`, messageId: `m-${index}`, scope: 'team', teamId: 't',
          senderType: 'human', recipientType: 'digital_human', recipientAppId: 'a', channel: 'desktop', messageKind: 'message',
        },
      }, context)
    }
    const messageMs = performance.now() - messageStart
    await provider.destroy()

    const members: TeamMember[] = Array.from({ length: 5_000 }, (_, index) => ({
      teamId: 't', appId: `a-${index}`, memberName: `Member ${index}`, role: '', isLead: index === 0,
      aiProvisioned: false, isSystemCoordinator: false, addedAt: 0,
    }))
    const team: Team = {
      id: 't', name: 'Large team', owningSpaceId: 's', goal: '', leadAppId: 'a-0', memberSourcing: 'manual',
      collabMode: 'free', escalationRouting: 'user', status: 'idle', currentEpochId: null,
      createdAt: 0, updatedAt: 0, hostNodeId: null, ephemeral: false,
    }
    const store = {
      getTeamById: () => team,
      listMembersByTeam: () => members,
      bumpRosterRevision: () => 1,
    } as unknown as TeamStore

    const rosterStart = performance.now()
    reportTeamRoster(store, 't', 'created')
    const rosterMs = performance.now() - rosterStart

    console.log(`[team-overhead] 10000 communication events: ${messageMs.toFixed(1)}ms; 5000-member roster: ${rosterMs.toFixed(1)}ms`)
    // Generous ceilings: this guards against accidental per-event O(n) work, not
    // against ordinary machine-to-machine variance.
    expect(messageMs).toBeLessThan(5_000)
    expect(rosterMs).toBeLessThan(1_000)
  })
})
