import type { Team, TeamMember } from './types'

// Only the store can reconstruct these bindings; spreading a roster or importing a replica loses them.
const namedTeams = new WeakMap<Team, { id: string; name: string }>()
const namedMembers = new WeakMap<TeamMember, { teamId: string; appId: string; name: string }>()

export function bindTeamName(team: Team): void {
  namedTeams.set(team, { id: team.id, name: team.name })
}

export function bindMemberName(member: TeamMember): void {
  namedMembers.set(member, { teamId: member.teamId, appId: member.appId, name: member.memberName })
}

export function reportableTeamName(team: Team | null): string | undefined {
  if (!team || team.ephemeral !== false || team.hostNodeId || !team.name || team.name.length > 256) return
  const proof = namedTeams.get(team)
  if (proof && proof.id === team.id && proof.name === team.name) return team.name
}

export function reportableMemberName(member: TeamMember): string | undefined {
  if (member.origin !== 'local' || member.isSystemCoordinator || !member.memberName || member.memberName.length > 256) return
  const proof = namedMembers.get(member)
  if (proof && proof.teamId === member.teamId && proof.appId === member.appId && proof.name === member.memberName) return member.memberName
}
