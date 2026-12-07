/**
 * The event contract is enough to produce the two promised reports: a roster
 * merged with runs and communication, and standalone digital-human consultations.
 * This is a reconciliation fixture for the collector's aggregation rules, not a
 * second production implementation.
 */

import { describe, it, expect } from 'vitest'
import type {
  DigitalHumanCommunicationInput,
  TeamMemberRunStartedInput,
  TeamRosterSnapshotInput,
} from '../../../../src/main/services/analytics/team-events'

type Event =
  | { name: 'team.roster.snapshot'; properties: TeamRosterSnapshotInput }
  | { name: 'team.member.run.started'; properties: TeamMemberRunStartedInput }
  | { name: 'digital_human.communication.message'; properties: DigitalHumanCommunicationInput }

function teamReport(events: Event[]) {
  const rosters = new Map<string, { name: string; createdAt: number; members: Array<TeamRosterSnapshotInput['members'][number]>; status: string }>()
  const runs = new Map<string, Set<string>>()
  const consultations = new Map<string, number>()
  const replies = new Map<string, number>()
  const teamMessages = new Map<string, { sent: Map<string, number>; received: Map<string, number>; total: number }>()

  for (const event of events) {
    if (event.name === 'team.roster.snapshot') {
      const page = event.properties
      const roster = rosters.get(page.teamId) ?? { name: page.teamName, createdAt: page.teamCreatedAt, members: [], status: page.teamStatus }
      roster.members.push(...page.members)
      rosters.set(page.teamId, roster)
      continue
    }
    if (event.name === 'team.member.run.started') {
      const { teamId, appId, runId } = event.properties
      const key = `${teamId}\u0000${appId}`
      const set = runs.get(key) ?? new Set<string>()
      set.add(runId)
      runs.set(key, set)
      continue
    }
    const message = event.properties
    if (message.scope === 'team' && message.teamId) {
      if (message.senderType === 'human' && message.recipientType === 'digital_human' && message.recipientAppId) {
        const key = `${message.teamId}\u0000${message.recipientAppId}`
        consultations.set(key, (consultations.get(key) ?? 0) + 1)
      }
      if (message.senderType === 'digital_human' && message.recipientType === 'human' && message.senderAppId) {
        const key = `${message.teamId}\u0000${message.senderAppId}`
        replies.set(key, (replies.get(key) ?? 0) + 1)
      }
      if (message.senderType === 'digital_human' && message.recipientType === 'digital_human' && message.senderAppId && message.recipientAppId) {
        const pair = teamMessages.get(message.teamId) ?? { sent: new Map(), received: new Map(), total: 0 }
        pair.total += 1
        pair.sent.set(message.senderAppId, (pair.sent.get(message.senderAppId) ?? 0) + 1)
        pair.received.set(message.recipientAppId, (pair.received.get(message.recipientAppId) ?? 0) + 1)
        teamMessages.set(message.teamId, pair)
      }
    }
  }

  return { rosters, runs, consultations, replies, teamMessages }
}

function standaloneConsultations(events: Event[]) {
  const byApp = new Map<string, number>()
  let apiRequests = 0
  for (const event of events) {
    if (event.name !== 'digital_human.communication.message') continue
    const message = event.properties
    if (message.scope !== 'standalone' || message.recipientType !== 'digital_human' || !message.recipientAppId) continue
    if (message.senderType === 'api_client') apiRequests += 1
    else byApp.set(message.recipientAppId, (byApp.get(message.recipientAppId) ?? 0) + 1)
  }
  return { byApp, apiRequests }
}

const team = 'team-research'
const member = (appId: string, name: string, isLead = false) => ({ appId, memberName: name, isLead, memberType: 'digital_human' as const })

const events: Event[] = [
  {
    name: 'team.roster.snapshot',
    properties: {
      teamId: team, teamName: 'Research', teamCreatedAt: 100, teamStatus: 'active', changeReason: 'created',
      authorityTerm: 0, rosterRevision: 1, pageIndex: 0, pageCount: 1,
      memberCount: 3, leadCount: 1, systemCoordinatorCount: 0,
      members: [member('lead', 'Lead', true), member('member-1', 'Analyst'), member('member-2', 'Inactive')],
    },
  },
  // Three merged inputs for one member: three consultations, one run.
  ...['m1', 'm2', 'm3'].map<Event>(messageId => ({
    name: 'digital_human.communication.message',
    properties: {
      messageId, scope: 'team', teamId: team, senderType: 'human', recipientType: 'digital_human',
      recipientAppId: 'member-1', channel: 'desktop', messageKind: 'message',
    },
  })),
  {
    name: 'team.member.run.started',
    properties: { teamId: team, appId: 'member-1', runId: 'run-1', triggerType: 'human_message' },
  },
  {
    name: 'digital_human.communication.message',
    properties: {
      messageId: 'reply-1', scope: 'team', teamId: team, senderType: 'digital_human', recipientType: 'human',
      senderAppId: 'member-1', channel: 'desktop', messageKind: 'reply',
    },
  },
  // The same digital human outside a team is its own scenario.
  ...['s1', 's2'].map<Event>(messageId => ({
    name: 'digital_human.communication.message',
    properties: {
      messageId, scope: 'standalone', senderType: 'human', recipientType: 'digital_human',
      recipientAppId: 'member-1', recipientAppName: 'Analyst', channel: 'mobile_app', messageKind: 'message',
    },
  })),
  {
    name: 'digital_human.communication.message',
    properties: {
      messageId: 'api-1', scope: 'standalone', senderType: 'api_client', recipientType: 'digital_human',
      recipientAppId: 'member-1', channel: 'http_api', messageKind: 'message',
    },
  },
  // A -> B: one logical message, one team total.
  {
    name: 'digital_human.communication.message',
    properties: {
      messageId: 'bus-1', scope: 'team', teamId: team, senderType: 'digital_human', recipientType: 'digital_human',
      senderAppId: 'lead', recipientAppId: 'member-1', channel: 'team_internal', messageKind: 'message',
    },
  },
]

describe('team report reconciliation', () => {
  it('lists the team, keeps inactive members, and counts one run for three merged inputs', () => {
    const report = teamReport(events)
    expect([...report.rosters.keys()]).toEqual([team])
    expect(report.rosters.get(team)!.members.map(item => item.memberName)).toEqual(['Lead', 'Analyst', 'Inactive'])
    expect(report.consultations.get(`${team}\u0000member-1`)).toBe(3)
    expect(report.runs.get(`${team}\u0000member-1`)?.size).toBe(1)
    expect(report.replies.get(`${team}\u0000member-1`)).toBe(1)
  })

  it('separates the same digital human inside and outside the team', () => {
    const report = teamReport(events)
    const standalone = standaloneConsultations(events)
    expect(report.consultations.get(`${team}\u0000member-1`)).toBe(3)
    expect(standalone.byApp.get('member-1')).toBe(2)
    expect(standalone.apiRequests).toBe(1)
  })

  it('counts a directed message once in the team total while crediting both ends', () => {
    const report = teamReport(events)
    const pair = report.teamMessages.get(team)!
    expect(pair.total).toBe(1)
    expect(pair.sent.get('lead')).toBe(1)
    expect(pair.received.get('member-1')).toBe(1)
  })
})
