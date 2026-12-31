/**
 * Privacy boundary of the team usage events: what survives the provider's
 * whitelist/gate pass for an internal build versus one that did not opt in.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('../../../../src/main/services/proxy-fetch', () => ({
  proxyFetch: vi.fn(),
}))

import { proxyFetch } from '../../../../src/main/services/proxy-fetch'
import { TelemetryProvider } from '../../../../src/main/services/analytics/providers/telemetry'
import { markAppName, memberNameFields, ownerNaming, recipientNameFields, teamNameFields } from '../../../../src/main/services/analytics/reporting-names'
import { projectProductEvent } from '../../../../src/main/services/analytics/product-projection'
import type { UserContext } from '../../../../src/main/services/analytics/types'

const mockFetch = proxyFetch as ReturnType<typeof vi.fn>

const context: UserContext = {
  userId: 'user-001',
  appVersion: '1.0.0',
  platform: 'darwin',
  arch: 'arm64',
  electronVersion: '29.0.0',
}

const allFields = [
  'teamId', 'teamName', 'memberName', 'appId', 'runId', 'messageId',
  'senderAppId', 'recipientAppId', 'recipientAppName', 'specId',
]

async function sentEvents(allowed: string[]): Promise<Array<{ name: string; properties: Record<string, unknown> }>> {
  const provider = new TelemetryProvider({
    endpoint: 'https://telemetry.test.local',
    apiKey: 'k',
    allowedSensitiveFields: allowed,
  })
  await provider.init('user-001')
  await provider.track({
    name: 'team.roster.snapshot',
    properties: {
      schemaVersion: 1,
      eventId: 'roster-1',
      teamId: 'team-1',
      ...teamNameFields('team-1', 'Research'),
      teamCreatedAt: 1_700_000_000_000,
      teamStatus: 'active',
      changeReason: 'created',
      authorityTerm: 0,
      rosterRevision: 1,
      pageIndex: 0,
      pageCount: 1,
      memberCount: 1,
      leadCount: 1,
      systemCoordinatorCount: 0,
      members: [{
        appId: 'app-1',
        ...memberNameFields('team-1', 'app-1', 'Lead'),
        isLead: true,
        memberType: 'digital_human',
        smuggled: 'content',
      }],
    },
  }, context)
  await provider.track({
    name: 'team.member.run.started',
    properties: { schemaVersion: 1, eventId: 'run-1', teamId: 'team-1', ...teamNameFields('team-1', 'Research'), appId: 'app-1', runId: 'r1', triggerType: 'human_message' },
  }, context)
  await provider.track({
    name: 'digital_human.communication.message',
    properties: {
      schemaVersion: 1,
      eventId: 'message-1',
      messageId: 'm1',
      scope: 'team',
      teamId: 'team-1',
      ...teamNameFields('team-1', 'Research'),
      senderType: 'digital_human',
      recipientType: 'digital_human',
      senderAppId: 'app-1',
      recipientAppId: 'app-2',
      ...recipientNameFields(markAppName({ id: 'app-2', spec: { name: 'Researcher' } }, ownerNaming)),
      channel: 'team_internal',
      messageKind: 'message',
    },
  }, context)
  await provider.destroy()

  const [, options] = mockFetch.mock.calls[0]
  return JSON.parse(options.body).events
}

describe('team usage telemetry privacy', () => {
  beforeEach(() => {
    mockFetch.mockReset()
    mockFetch.mockResolvedValue({ ok: true, text: async () => '' })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('withholds unproven names even on retry, diagnostics, nested snapshots and product projections', async () => {
    const provider = new TelemetryProvider({ endpoint: 'https://telemetry.test.local', apiKey: 'fixture', allowedSensitiveFields: allFields })
    await provider.init(context.userId)
    const marker = 'Synthetic private delegation text'
    const properties = { teamId: 'team-1', teamName: marker, teamNameFormal: true, scope: 'team', recipientAppName: marker,
      conversationId: `app-chat:im:${marker}`, specId: marker, memberName: marker,
      members: [{ memberName: marker, memberNameFormal: true }], apps: [{ teamName: marker, specId: marker }], nested: { teamName: marker } }
    for (const name of ['team.roster.snapshot', 'team.member.run.started', 'digital_human.communication.message', 'perf.heartbeat', 'installed_apps.snapshot', 'message.sent', 'message.received', 'custom.event']) {
      await provider.track({ name, properties }, context)
      expect(JSON.stringify(projectProductEvent({ name, properties }) ?? {})).not.toContain(marker)
    }
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await provider.destroy()
    expect(mockFetch).toHaveBeenCalledTimes(2)
    for (const [, options, policy] of mockFetch.mock.calls) {
      expect(options.body).not.toContain(marker)
      expect(policy.privateDiagnostics).toBe(true)
    }
  })

  it('keeps identity and name fields for a configured enterprise build', async () => {
    const events = await sentEvents(allFields)
    const roster = events.find(event => event.name === 'team.roster.snapshot')!
    expect(roster.properties.teamId).toBe('team-1')
    expect(roster.properties.teamName).toBe('Research')
    expect(roster.properties.members).toEqual([
      { appId: 'app-1', memberName: 'Lead', isLead: true, memberType: 'digital_human' },
    ])
    const run = events.find(event => event.name === 'team.member.run.started')!
    expect(run.properties.appId).toBe('app-1')
    expect(run.properties.runId).toBe('r1')
    expect(run.properties.teamName).toBe('Research')
    const message = events.find(event => event.name === 'digital_human.communication.message')!
    expect(message.properties.senderAppId).toBe('app-1')
    expect(message.properties.recipientAppName).toBe('Researcher')
    expect(message.properties.teamName).toBe('Research')
  })

  it('drops names and identifiers when the build did not permit them', async () => {
    const events = await sentEvents([])
    const roster = events.find(event => event.name === 'team.roster.snapshot')!
    expect(roster.properties).not.toHaveProperty('teamId')
    expect(roster.properties).not.toHaveProperty('teamName')
    expect(roster.properties.members).toEqual([{ isLead: true, memberType: 'digital_human' }])
    const run = events.find(event => event.name === 'team.member.run.started')!
    expect(run.properties).not.toHaveProperty('appId')
    expect(run.properties).not.toHaveProperty('runId')
    expect(run.properties).not.toHaveProperty('teamName')
    expect(run.properties.triggerType).toBe('human_message')
    const message = events.find(event => event.name === 'digital_human.communication.message')!
    expect(message.properties).not.toHaveProperty('messageId')
    expect(message.properties).not.toHaveProperty('senderAppId')
    expect(message.properties).not.toHaveProperty('recipientAppName')
    expect(message.properties.channel).toBe('team_internal')
  })

  it('keeps counting fields but hides team identities from product analytics', () => {
    const run = projectProductEvent({
      name: 'team.member.run.started',
      properties: {
        schemaVersion: 1, eventId: 'run-1', teamId: 'team-1', teamName: 'Research',
        appId: 'app-1', runId: 'r1', triggerType: 'human_message',
      },
    })!
    expect(run.properties).toEqual({ schemaVersion: 1, triggerType: 'human_message' })

    const roster = projectProductEvent({
      name: 'team.roster.snapshot',
      properties: {
        schemaVersion: 1, eventId: 'roster-1', teamId: 'team-1', teamName: 'Research',
        teamStatus: 'active', changeReason: 'created', teamCreatedAt: 1, memberCount: 3,
        leadCount: 1, systemCoordinatorCount: 0, pageIndex: 0, pageCount: 1,
        members: [{ appId: 'app-1', memberName: 'Lead', isLead: true }],
      },
    })!
    expect(roster.properties).toEqual({
      schemaVersion: 1, teamStatus: 'active', changeReason: 'created', teamCreatedAt: 1,
      memberCount: 3, leadCount: 1, systemCoordinatorCount: 0,
    })
    expect(projectProductEvent({
      name: 'team.roster.snapshot',
      properties: { pageIndex: 1, memberCount: 3 },
    })).toBeNull()
    expect(projectProductEvent({
      name: 'digital_human.communication.message',
      properties: { scope: 'team', channel: 'desktop', messageKind: 'message' },
    })).toBeNull()

    const existing = { name: 'app.run.started', properties: { appId: 'app-1', runId: 'r1' } }
    expect(projectProductEvent(existing)).toBe(existing)
  })
})
