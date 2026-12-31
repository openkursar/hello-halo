/**
 * Roster reporting for formal, locally hosted teams. A joined ("shadow") office is
 * a replica maintained by another machine, so only the authority reports; the
 * persisted revision makes repeated or late pages orderable on the collector.
 */

import type { Team, TeamMember, TeamStore } from './types'
import { reportableMemberName, reportableTeamName } from './reporting-name'
import { memberNameFields, teamNameFields } from '../../services/analytics/reporting-names'
import {
  trackTeamRosterSnapshot,
  type TeamRosterChangeReason,
  type TeamRosterMember,
  type TeamRosterStatus,
} from '../../services/analytics/team-events'

const PAGE_SIZE = 50

export interface TeamRosterReportingDeps {
  /** Authority tenure of a cross-machine office; 0 for a purely local team. */
  getAuthorityTerm?: (teamId: string) => number
}

function isReportable(team: Team): boolean {
  return team.ephemeral === false && !team.hostNodeId
}

function toRosterMember(member: TeamMember): TeamRosterMember {
  return {
    appId: member.appId,
    ...memberNameFields(member.teamId, member.appId, reportableMemberName(member)),
    isLead: member.isLead,
    memberType: member.isSystemCoordinator ? 'system_coordinator' : 'digital_human',
  }
}

function emitRoster(
  team: Team,
  formalName: string | undefined,
  members: readonly TeamMember[],
  rosterRevision: number,
  teamStatus: TeamRosterStatus,
  changeReason: TeamRosterChangeReason,
  deps: TeamRosterReportingDeps
): void {
  const roster = members.map(toRosterMember)
  const pageCount = Math.max(1, Math.ceil(roster.length / PAGE_SIZE))
  const authorityTerm = deps.getAuthorityTerm?.(team.id) ?? 0
  const memberCount = roster.length
  const leadCount = roster.filter(member => member.isLead).length
  const systemCoordinatorCount = roster.filter(member => member.memberType === 'system_coordinator').length

  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    const start = pageIndex * PAGE_SIZE
    trackTeamRosterSnapshot({
      teamId: team.id,
      ...teamNameFields(team.id, formalName),
      teamCreatedAt: team.createdAt,
      teamStatus,
      changeReason,
      authorityTerm,
      rosterRevision,
      pageIndex,
      pageCount,
      memberCount,
      leadCount,
      systemCoordinatorCount,
      members: roster.slice(start, start + PAGE_SIZE),
    })
  }
}

/**
 * Report a roster-affecting change (team created/renamed, member added, removed,
 * renamed, or a lead change). No-op for temporary collaborations and joined
 * replicas. Telemetry itself drops any field the enterprise allowlist omits.
 */
export function reportTeamRoster(
  store: TeamStore,
  teamId: string,
  changeReason: Exclude<TeamRosterChangeReason, 'dissolved'>,
  deps: TeamRosterReportingDeps = {}
): void {
  try {
    const team = store.getTeamById(teamId)
    if (!team || !isReportable(team)) return

    const revision = store.bumpRosterRevision(teamId)
    emitRoster(team, reportableTeamName(team), store.listMembersByTeam(teamId), revision, 'active', changeReason, deps)
  } catch (error) {
    // Reporting is a side channel; a team edit must still succeed without it.
    console.warn(`[TeamRoster] Could not report ${changeReason} for team=${teamId}:`, error)
  }
}

/**
 * Capture the roster before the rows are deleted, and return the emitter to
 * call after deletion succeeds. Returns null when this team is only a replica
 * or was never reported.
 */
export function captureDissolvedTeamRoster(
  store: TeamStore,
  teamId: string,
  deps: TeamRosterReportingDeps = {}
): (() => void) | null {
  try {
    const team = store.getTeamById(teamId)
    if (!team || !isReportable(team)) return null
    // A team that was never reported (a create that rolled back before it could
    // be sent) has no roster history to close on the collector.
    if (store.getRosterRevision(teamId) === 0) return null

    const members = store.listMembersByTeam(teamId)
    const formalName = reportableTeamName(team)
    const revision = store.bumpRosterRevision(teamId)
    return () => {
      try {
        emitRoster(team, formalName, members, revision, 'dissolved', 'dissolved', deps)
      } catch (error) {
        console.warn(`[TeamRoster] Could not report dissolution for team=${teamId}:`, error)
      }
    }
  } catch (error) {
    console.warn(`[TeamRoster] Could not capture dissolution for team=${teamId}:`, error)
    return null
  }
}
