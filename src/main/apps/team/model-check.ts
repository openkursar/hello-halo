import { canCheckModel, openMemberFailures } from '../../../shared/apps/team-failures'
import { isRemoteMember, parseSpaceCoordinatorAppId } from '../../../shared/apps/team-types'
import type { TeamStore } from './types'

export interface ModelCheck {
  teamId: string
  epochId: string
  appId: string
  activityId: string
}

interface ModelCheckDeps {
  store: TeamStore
  checkLocal?: (appId: string) => Promise<boolean>
  checkRemote?: (check: ModelCheck, owner: string) => Promise<boolean>
  busy(teamId: string, epochId: string): ReadonlySet<string>
}

export function createModelChecks(deps: ModelCheckDeps) {
  const pending = new Map<string, Promise<boolean>>()

  function candidates(teamId: string, epochId: string): ModelCheck[] {
    const epoch = deps.store.getEpochById(epochId)
    if (!epoch || epoch.teamId !== teamId || epoch.workItem?.status === 'completed' || ['completed', 'ended', 'cleared'].includes(epoch.endReason ?? '')) return []
    const failures = openMemberFailures(deps.store.listActivityOfFailedEpochs(teamId, [epochId]), deps.busy(teamId, epochId))
    const items: ModelCheck[] = []
    for (const failure of failures.values()) {
      const { appId, activityId } = failure
      if (canCheckModel(failure) && !parseSpaceCoordinatorAppId(appId) && deps.store.getMember(teamId, appId)) {
        items.push({ teamId, epochId, appId, activityId })
      }
    }
    return items
  }

  function check(item: ModelCheck, localOnly: boolean): Promise<boolean> {
    const { teamId, epochId, appId, activityId } = item
    const member = deps.store.getMember(teamId, appId)
    if (!member || (localOnly && isRemoteMember(member))) return Promise.resolve(false)
    const key = JSON.stringify([teamId, epochId, appId, activityId, member.ownerNodeId])
    const existing = pending.get(key)
    if (existing) return existing
    if (pending.size >= 32) {
      console.warn(`[TeamModel] Capacity reached team=${teamId} epoch=${epochId}`)
      return Promise.resolve(false)
    }
    const request = (async () => {
      const ok = isRemoteMember(member)
        ? member.ownerNodeId && await deps.checkRemote?.(item, member.ownerNodeId)
        : await deps.checkLocal?.(appId)
      const current = deps.store.getMember(teamId, appId)
      return !!ok && !!current && current.ownerNodeId === member.ownerNodeId &&
        candidates(teamId, epochId).some(row => row.appId === appId && row.activityId === activityId)
    })().catch(() => {
      console.warn(`[TeamModel] Check unavailable team=${teamId} epoch=${epochId} app=${appId}`)
      return false
    }).finally(() => pending.delete(key))
    pending.set(key, request)
    return request
  }

  return {
    async checkTaskModels(teamId: string, epochId: string, activityIds: string[]) {
      if (!Array.isArray(activityIds) || !activityIds.length || activityIds.length > 32) {
        console.warn(`[TeamModel] Invalid check selection team=${teamId} epoch=${epochId}`)
        return false
      }
      const requested = new Set(activityIds)
      const selected = candidates(teamId, epochId).filter(item => requested.has(item.activityId))
      if (selected.length !== activityIds.length) {
        console.warn(`[TeamModel] Stale or duplicate failure selection team=${teamId} epoch=${epochId}`)
        return false
      }
      const results = await Promise.all(selected.map(item => check(item, false)))
      return results.every(Boolean)
    },
    async serveModelCheck(item: ModelCheck, localOnly: boolean) {
      const eligible = candidates(item.teamId, item.epochId).some(row => row.appId === item.appId && row.activityId === item.activityId)
      return eligible && check(item, localOnly)
    },
  }
}
