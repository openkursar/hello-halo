import type { AppManagerService } from '../manager'
import type { ActivityStore } from './store'
import type { AppRuntimeService } from './types'
import { getActiveTeamRuntime } from './team'
import { BLOCKED_STATUSES, automaticEnabled, blockedReason, deriveRuntimeStatus } from './app-state'
import type { TeamStore } from '../team'
import { directoryExcludedIds, type DirectoryMembership, type PeopleDirectoryPage, type PeopleDirectoryQuery } from '../../../shared/apps/people-directory'
import type { AppType } from '../../../shared/apps/spec-types'

/** Flags the people the directory leaves out, for reads that return the full installed list. */
export function flagCollaborationOnly<T extends { id: string; spec: { type: AppType } }>(
  apps: T[],
  store: Pick<TeamStore, 'listDirectoryMemberships'> | null,
): Array<T & { collaborationOnly?: true }> {
  if (!store || !apps.some(app => app.spec.type === 'automation')) return apps
  const excluded = directoryExcludedIds(store.listDirectoryMemberships())
  if (excluded.size === 0) return apps
  return apps.map(app => app.spec.type === 'automation' && excluded.has(app.id) ? { ...app, collaborationOnly: true as const } : app)
}

export function flagCollaborationOnlyDetail<T extends { id: string; spec: { type: AppType } }>(
  app: T,
  store: Pick<TeamStore, 'listDirectoryMembershipsByAppIds'> | null,
): T & { collaborationOnly?: true } {
  if (!store || app.spec.type !== 'automation') return app
  const excluded = directoryExcludedIds(store.listDirectoryMembershipsByAppIds([app.id]))
  return excluded.has(app.id) ? { ...app, collaborationOnly: true } : app
}

export function buildPeopleDirectory(
  manager: AppManagerService,
  store: ActivityStore,
  runtime: AppRuntimeService,
  memberships: DirectoryMembership[],
  query: PeopleDirectoryQuery,
): PeopleDirectoryPage {
  // Ephemeral-collaboration members exist for one piece of work in a space and
  // are not standalone digital humans. A dedicated coordinator IS one: the
  // directory is the only place its model and capabilities can be set, so
  // hiding it left a digital human the person owns with no way to configure it.
  const persistent = memberships.filter(member => !member.ephemeral)
  const excluded = directoryExcludedIds(memberships)
  const counts = store.getDirectoryDecisionCounts()
  // A stop needs the owner exactly as much as an unanswered question does, so
  // it counts towards the badge and survives the attention filter.
  const blocked = new Set(manager.listPersonIdsByStatus(BLOCKED_STATUSES).filter(id => !excluded.has(id)))
  let includeIds: string[] | undefined
  if (query.teamId) includeIds = memberships.filter(member => member.teamId === query.teamId).map(member => member.appId)
  if (query.attention) {
    const waiting = new Set(blocked)
    for (const id of Object.keys(counts)) if (counts[id].pending > 0) waiting.add(id)
    includeIds = includeIds ? includeIds.filter(id => waiting.has(id)) : [...waiting]
  }
  const search = query.q?.trim().toLocaleLowerCase()
  const searchTeamMemberIds = search ? memberships.filter(member => member.teamName.toLocaleLowerCase().includes(search)).map(member => member.appId) : []
  const page = manager.listPeopleDirectory({ ...query, includeIds, excludeIds: [...excluded], searchTeamMemberIds })
  // Same search, team and workspace as the page, so the count matches what the
  // removed section lists when opened.
  let removedIncludeIds: string[] | undefined
  if (query.teamId) removedIncludeIds = memberships.filter(member => member.teamId === query.teamId).map(member => member.appId)
  const removedTotal = manager.listPeopleDirectory({
    q: query.q, language: query.language, spaceId: query.spaceId, tag: query.tag, includeIds: removedIncludeIds,
    excludeIds: [...excluded], searchTeamMemberIds, removed: true, limit: 1,
  }).total
  const live = runtime.getDirectoryRuntimeSnapshot()
  const recent = store.getDirectoryRecentRuns(page.items.map(person => person.id))
  const teamsByPerson = new Map<string, Array<{ id: string; name: string }>>()
  for (const membership of persistent) {
    const teams = teamsByPerson.get(membership.appId) ?? []
    teams.push({ id: membership.teamId, name: membership.teamName })
    teamsByPerson.set(membership.appId, teams)
  }
  return {
    ...page, removedTotal,
    attentionTotal: blocked.size + Object.entries(counts).reduce((sum, [id, count]) => sum + (excluded.has(id) ? 0 : count.pending), 0),
    items: page.items.map(person => {
      const count = counts[person.id] ?? { pending: 0, solo: 0, continuations: 0 }
      const current = live[person.id]
      const runs = recent.filter(run => run.appId === person.id)
      const latest = runs[0]
      let consecutiveErrors = 0
      for (const run of runs) { if (run.status !== 'error' || run.stopped || run.closed) break; consecutiveErrors++ }
      return { ...person, teams: teamsByPerson.get(person.id) ?? [], state: {
        status: deriveRuntimeStatus({
          appStatus: person.status,
          running: !!current?.runningCount,
          queued: !!current?.queued || count.continuations > 0,
          pendingDecisions: count.pending,
        }),
        blocked: blockedReason(person.status),
        automaticEnabled: automaticEnabled(person.status), runningCount: current?.runningCount ?? 0,
        pendingDecisionCount: count.pending, pendingSoloDecisionCount: count.solo, continuationCount: count.continuations,
        nextRunAtMs: current?.nextRunAtMs, consecutiveErrors,
        lastRunAtMs: latest?.startedAt, lastDurationMs: latest?.durationMs ?? undefined,
        lastStatus: latest && ['ok', 'error', 'skipped'].includes(latest.status) ? latest.status as 'ok' | 'error' | 'skipped' : undefined,
        ...(latest?.status === 'running' ? { runningAtMs: latest.startedAt, runningRunId: latest.runId, runningSessionKey: latest.sessionKey } : {}),
        ...(getActiveTeamRuntime()?.isMemberWorking(person.id) ? { teamWorking: true } : {}),
      } }
    }),
  }
}
