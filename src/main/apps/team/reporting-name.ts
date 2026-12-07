import type { Team } from './types'

/**
 * Only a formal team's name may leave through usage telemetry. A temporary
 * collaboration's display name is derived from its delegation text.
 */
export function reportableTeamName(team: Pick<Team, 'name' | 'ephemeral'> | null | undefined): string | undefined {
  return team && !team.ephemeral ? team.name : undefined
}
