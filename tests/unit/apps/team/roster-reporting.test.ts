/**
 * Roster reporting: paging, revision ordering and which teams are authoritative.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { Team, TeamMember, TeamStore } from '../../../../src/main/apps/team/types'
import type { TeamRosterSnapshotInput } from '../../../../src/main/services/analytics/team-events'
import { bindTeamName } from '../../../../src/main/apps/team/reporting-name'
import { hasTeamName } from '../../../../src/main/services/analytics/reporting-names'

const tracked = vi.hoisted(() => [] as TeamRosterSnapshotInput[])

vi.mock('../../../../src/main/services/analytics/team-events', () => ({
  trackTeamRosterSnapshot: (input: TeamRosterSnapshotInput) => { tracked.push(input) },
}))

import {
  captureDissolvedTeamRoster,
  reportTeamRoster,
} from '../../../../src/main/apps/team/roster-reporting'

function team(id: string, overrides: Partial<Team> = {}): Team {
  return {
    id,
    name: `Team ${id}`,
    owningSpaceId: 'space-1',
    goal: '',
    leadAppId: 'app-1',
    memberSourcing: 'manual',
    collabMode: 'free',
    escalationRouting: 'user',
    status: 'idle',
    currentEpochId: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    hostNodeId: null,
    ephemeral: false,
    ...overrides,
  }
}

function member(teamId: string, appId: string, overrides: Partial<TeamMember> = {}): TeamMember {
  return {
    teamId,
    appId,
    memberName: `Member ${appId}`,
    role: '',
    isLead: false,
    aiProvisioned: false,
    isSystemCoordinator: false,
    addedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function fakeStore(teams: Team[], members: Map<string, TeamMember[]>): TeamStore {
  const revisions = new Map<string, number>()
  return {
    getTeamById: (id: string) => teams.find(item => item.id === id) ?? null,
    listMembersByTeam: (id: string) => members.get(id) ?? [],
    bumpRosterRevision: (id: string) => {
      const next = (revisions.get(id) ?? 0) + 1
      revisions.set(id, next)
      return next
    },
    getRosterRevision: (id: string) => revisions.get(id) ?? 0,
  } as unknown as TeamStore
}

describe('team roster reporting', () => {
  beforeEach(() => {
    tracked.length = 0
  })

  it('pages a large roster at 50 per page under one revision and summary counts', () => {
    const members = Array.from({ length: 120 }, (_, index) => member('t1', `app-${index}`, {
      isLead: index === 0,
      isSystemCoordinator: index === 119,
    }))
    const store = fakeStore([team('t1')], new Map([['t1', members]]))

    bindTeamName(store.getTeamById('t1')!)
    reportTeamRoster(store, 't1', 'created', { getAuthorityTerm: () => 3 })

    expect(tracked).toHaveLength(3)
    expect(tracked.map(page => page.pageIndex)).toEqual([0, 1, 2])
    expect(tracked.every(page => page.pageCount === 3 && hasTeamName({ ...page }))).toBe(true)
    expect(tracked.every(page => page.rosterRevision === 1)).toBe(true)
    expect(tracked.every(page => page.authorityTerm === 3)).toBe(true)
    expect(tracked.every(page => page.memberCount === 120)).toBe(true)
    expect(tracked.every(page => page.leadCount === 1)).toBe(true)
    expect(tracked.every(page => page.systemCoordinatorCount === 1)).toBe(true)
    expect(tracked[0].members).toHaveLength(50)
    expect(tracked[2].members).toHaveLength(20)
    expect(tracked[0].members[0]).toMatchObject({ appId: 'app-0', isLead: true, memberType: 'digital_human' })
    expect(tracked[2].members[19]).toMatchObject({ appId: 'app-119', memberType: 'system_coordinator' })
  })

  it('sends one empty page for a team with no members', () => {
    const store = fakeStore([team('t1')], new Map())
    reportTeamRoster(store, 't1', 'updated')
    expect(tracked).toHaveLength(1)
    expect(tracked[0]).toMatchObject({
      pageIndex: 0, pageCount: 1, memberCount: 0, leadCount: 0, systemCoordinatorCount: 0, members: [],
    })
  })

  it('does not report a joined replica or a temporary collaboration', () => {
    const store = fakeStore([
      team('joined', { hostNodeId: 'node-2' }),
      team('temporary', { ephemeral: true }),
    ], new Map([['joined', [member('joined', 'app-1')]], ['temporary', [member('temporary', 'app-2')]]]))

    reportTeamRoster(store, 'joined', 'updated')
    reportTeamRoster(store, 'temporary', 'created')
    expect(tracked).toEqual([])
  })

  it('closes a reported roster only after the caller confirms deletion', () => {
    const store = fakeStore([team('t1')], new Map([['t1', [member('t1', 'app-1', { isLead: true })]]]))
    reportTeamRoster(store, 't1', 'created')
    tracked.length = 0

    const close = captureDissolvedTeamRoster(store, 't1')
    expect(tracked).toEqual([])
    close?.()
    expect(tracked).toHaveLength(1)
    expect(tracked[0]).toMatchObject({ teamStatus: 'dissolved', changeReason: 'dissolved', rosterRevision: 2 })
  })

  it('skips dissolving a team the collector never saw', () => {
    const store = fakeStore([team('t1')], new Map())
    expect(captureDissolvedTeamRoster(store, 't1')).toBeNull()
  })
})
