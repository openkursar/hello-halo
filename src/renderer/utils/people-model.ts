import type { ActivityEntry, AppStatus, InstalledApp } from '../../shared/apps/app-types'
import { leadAppIdSet, type TeamListItem } from '../../shared/apps/team-types'

type ListedApp = Pick<InstalledApp, 'id' | 'collaborationOnly'> & { spec: { type: string } }

/**
 * Dedicated team coordinators. They are the person's own digital humans and the
 * only place their model and capabilities can be set, so the directory lists
 * them; but their work arrives through the team, so they are not offered as a
 * direct recipient alongside the digital humans a person addresses themselves.
 */
export function coordinatorIds(teams: TeamListItem[]): Set<string> {
  return new Set(
    teams.flatMap(team => team.localMembers.filter(member => member.isSystemCoordinator).map(member => member.appId))
  )
}

/**
 * Members built for one temporary collaboration come flagged from the app list,
 * by the same rule as the people directory; no person-facing surface lists them.
 */
export function visibleDigitalHumans<T extends ListedApp>(apps: readonly T[]): T[] {
  return apps.filter(app => app.spec.type === 'automation' && !app.collaborationOnly)
}

/** Digital humans a person can choose for new work: listed and not uninstalled. */
export function pickableDigitalHumans<T extends ListedApp & { status: AppStatus }>(apps: readonly T[]): T[] {
  return visibleDigitalHumans(apps).filter(app => app.status !== 'uninstalled')
}

/** Leads coordinate their own team, so they never join another as a member. */
export function teamMemberCandidates(apps: readonly InstalledApp[], teams: readonly TeamListItem[]): InstalledApp[] {
  const leads = leadAppIdSet(teams)
  return pickableDigitalHumans(apps).filter(app => !leads.has(app.id))
}

export function activitySourceKind(entry: ActivityEntry): 'team' | 'automation' | 'chat' | 'upgrade' | 'unknown' {
  return entry.content.teamContext ? 'team' : entry.content.source?.kind ?? 'unknown'
}

export function isPendingDecision(entry: ActivityEntry): boolean {
  return entry.type === 'escalation' && !entry.userResponse && !entry.content.resolution
}

export function mergeActivityEntries(current: ActivityEntry[], incoming: ActivityEntry[]): ActivityEntry[] {
  const entries = new Map(current.map(entry => [entry.id, entry]))
  for (const entry of incoming) entries.set(entry.id, entry)
  return [...entries.values()].sort((left, right) => right.ts - left.ts || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0))
}
