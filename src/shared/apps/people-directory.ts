import type { AppStatus, AutomationAppState } from './app-types'

export interface PeopleDirectoryQuery {
  q?: string
  language?: string
  spaceId?: string
  teamId?: string
  attention?: boolean
  removed?: boolean
  /** Only people carrying this tag (any letter case). */
  tag?: string
  limit?: number
  offset?: number
}

export interface AppDirectoryRecord {
  id: string
  specId: string
  name: string
  description: string
  spaceId: string | null
  status: AppStatus
  installedAt: number
  /** The user's own tags on it; filled where a list shows them. */
  tags?: string[]
}

export type PersonDirectoryRecord = AppDirectoryRecord

export type StudioSummary = Record<'automation' | 'skill' | 'mcp', { total: number; items: AppDirectoryRecord[] }>

export interface PeopleDirectorySummary extends PersonDirectoryRecord {
  state: AutomationAppState
  teams: Array<{ id: string; name: string }>
}

export interface PeopleDirectoryPage {
  items: PeopleDirectorySummary[]
  total: number
  offset: number
  limit: number
  /** Unanswered questions plus stopped people, across the whole directory rather than this page. */
  attentionTotal: number
  removedTotal: number
}

export interface DirectoryMembership {
  appId: string
  teamId: string
  teamName: string
  isSystemCoordinator: boolean
  /** Whether this membership is in a temporary space collaboration. */
  ephemeral: boolean
}

/** People the directory leaves out: members of temporary collaborations only. */
export function directoryExcludedIds(memberships: ReadonlyArray<Pick<DirectoryMembership, 'appId' | 'ephemeral'>>): Set<string> {
  const retained = new Set(memberships.filter(member => !member.ephemeral).map(member => member.appId))
  return new Set(memberships.filter(member => member.ephemeral && !retained.has(member.appId)).map(member => member.appId))
}

export interface DirectoryRuntimeSnapshot {
  [appId: string]: { runningCount: number; queued: boolean; nextRunAtMs?: number }
}

export interface PersonDirectoryFilter extends PeopleDirectoryQuery {
  includeIds?: string[]
  excludeIds?: string[]
  searchTeamMemberIds?: string[]
}
