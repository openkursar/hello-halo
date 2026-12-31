/**
 * Contract of the team usage events: deterministic event ids and the exact
 * fields handed to the telemetry pipeline.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

const tracked = vi.hoisted(() => [] as Array<{ name: string; properties: Record<string, unknown> }>)

vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: {
    track: async (name: string, properties: Record<string, unknown>) => {
      tracked.push({ name, properties })
    },
  },
}))

import {
  teamEventId,
  trackDigitalHumanCommunication,
  trackTeamMemberRunFinished,
  trackTeamMemberRunStarted,
  trackTeamRosterSnapshot,
  TEAM_REPORTING_SCHEMA_VERSION,
} from '../../../../src/main/services/analytics/team-events'
import { AnalyticsEvents } from '../../../../src/main/services/analytics/types'
import { teamNameFields } from '../../../../src/main/services/analytics/reporting-names'

describe('team usage event contract', () => {
  beforeEach(() => {
    tracked.length = 0
  })

  it('derives a stable event id from the logical identity', () => {
    expect(teamEventId('run', 'team-1', 'app-1', 'run-1'))
      .toBe(teamEventId('run', 'team-1', 'app-1', 'run-1'))
    expect(teamEventId('run', 'team-1', 'app-1', 'run-1'))
      .not.toBe(teamEventId('run', 'team-1', 'app-1', 'run-2'))
  })

  it('sends the roster page with schema, authority term and summary counts', () => {
    trackTeamRosterSnapshot({
      teamId: 'team-1',
      teamName: 'Research',
      teamCreatedAt: 1_700_000_000_000,
      teamStatus: 'active',
      changeReason: 'created',
      authorityTerm: 3,
      rosterRevision: 1,
      pageIndex: 0,
      pageCount: 1,
      memberCount: 2,
      leadCount: 1,
      systemCoordinatorCount: 1,
      members: [
        { appId: 'app-1', memberName: 'Lead', isLead: true, memberType: 'digital_human' },
        { appId: 'app-2', memberName: 'Coordinator', isLead: false, memberType: 'system_coordinator' },
      ],
    })

    expect(tracked).toHaveLength(1)
    const { name, properties } = tracked[0]
    expect(name).toBe(AnalyticsEvents.TEAM_ROSTER_SNAPSHOT)
    expect(properties.schemaVersion).toBe(TEAM_REPORTING_SCHEMA_VERSION)
    expect(properties.eventId).toBe(teamEventId(name, 'team-1', 3, 1, 'created', 0))
    expect(properties.teamId).toBe('team-1')
    expect(properties.teamCreatedAt).toBe(1_700_000_000_000)
    expect(properties.memberCount).toBe(2)
    expect(properties.members).toHaveLength(2)
  })

  it('sends run start and finish under one run id with the team name', () => {
    const identity = { teamId: 'team-1', teamName: 'Research', appId: 'app-1', runId: 'run-1',
      epochId: 'epoch-1', teamTaskId: 'task-1', activityId: 'activity-1' }
    trackTeamMemberRunStarted({ ...identity, ...teamNameFields(identity.teamId, identity.teamName), triggerType: 'agent_message' })
    trackTeamMemberRunFinished({ ...identity, ...teamNameFields(identity.teamId, identity.teamName), status: 'completed', durationMs: 42 })

    expect(tracked.map(item => item.name)).toEqual([
      AnalyticsEvents.TEAM_MEMBER_RUN_STARTED,
      AnalyticsEvents.TEAM_MEMBER_RUN_FINISHED,
    ])
    expect(tracked[0].properties).toMatchObject(identity)
    expect(tracked[1].properties).toMatchObject(identity)
    expect(tracked[0].properties.eventId).not.toBe(tracked[1].properties.eventId)
    expect(tracked[1].properties.status).toBe('completed')
    expect(tracked[1].properties.durationMs).toBe(42)
  })

  it('sends a communication message keyed by its logical message id', () => {
    trackDigitalHumanCommunication({
      messageId: 'message-1',
      scope: 'team',
      teamId: 'team-1',
      ...teamNameFields('team-1', 'Research'),
      senderType: 'digital_human',
      recipientType: 'digital_human',
      senderAppId: 'app-1',
      recipientAppId: 'app-2',
      channel: 'team_internal',
      messageKind: 'message',
    })

    expect(tracked).toHaveLength(1)
    const { name, properties } = tracked[0]
    expect(name).toBe(AnalyticsEvents.DIGITAL_HUMAN_COMMUNICATION)
    expect(properties.eventId).toBe(teamEventId(name, 'team', 'team-1', 'message-1'))
    expect(properties.teamName).toBe('Research')
    expect(properties.messageKind).toBe('message')
    expect(properties.channel).toBe('team_internal')
  })
})
