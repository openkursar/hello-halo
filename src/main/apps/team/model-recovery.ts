import { canCheckModel, openMemberFailures } from '../../../shared/apps/team-failures'
import { isRemoteMember, parseSpaceCoordinatorAppId, type TeamMemberFailure } from '../../../shared/apps/team-types'
import type { TeamStore } from './types'

export interface ModelCheck {
  teamId: string
  epochId: string
  appId: string
  activityId: string
}

interface RecoveryDeps {
  store: TeamStore
  publish(item: ModelCheck): void
  checkLocal?: (appId: string, failedAt: number | null) => Promise<boolean>
  checkRemote?: (check: ModelCheck, owner: string) => Promise<boolean>
  busy(teamId: string, epochId: string): ReadonlySet<string>
  changed(teamId: string, epochId: string): void
}

/** A connectivity receipt is local to this viewer and this exact failed turn. It never completes work. */
export function createModelRecovery(deps: RecoveryDeps) {
  const recovered = new Set<string>()
  const turns = new Map<string, number>()
  const session = (teamId: string, epochId: string, appId: string) => JSON.stringify([teamId, epochId, appId])
  type Session = Pick<ModelCheck, 'teamId' | 'epochId' | 'appId'>
  function publish(item: ModelCheck) {
    try {
      deps.publish(item)
    } catch (error) {
      console.warn(`[TeamRecovery] Receipt still pending team=${item.teamId} epoch=${item.epochId} failure=${item.activityId}`, error)
    }
  }
  function reconcileTurnRecoveries(teamId: string, scope?: string, member?: string) {
    try {
      for (const { epochId, appId, failureId } of deps.store.pendingTurnRecoveries(teamId, scope, member)) {
        publish({ teamId, epochId, appId, activityId: failureId })
      }
    } catch (error) {
      console.warn(`[TeamRecovery] Receipt reconciliation incomplete team=${teamId}`, error)
    }
  }
  function noteTurnSuccess({ teamId, epochId, appId }: Session, at: number, owner?: string, turnId?: string) {
    if (!Number.isSafeInteger(at) || at <= 0 || (!owner && at > Date.now())) return
    const key = session(teamId, epochId, appId)
    const prev = turns.get(key)
    try {
      const member = deps.store.getMember(teamId, appId, epochId)
      if (!member || (owner === undefined ? isRemoteMember(member) : !isRemoteMember(member) || member.ownerNodeId !== owner)) return
      const epoch = deps.store.getEpochById(epochId)
      if (epoch?.teamId !== teamId || epoch.endedAt !== null || epoch.workItem?.status === 'completed') return
      const saved = deps.store.saveTurnSuccess(teamId, epochId, appId, owner ?? 'SELF', at, turnId)
      if (!saved) return
      if (saved.failureId) reconcileTurnRecoveries(teamId, epochId, appId)
      if (!saved.failureId && (!prev || at <= prev)) return
      turns.delete(key)
    } catch (error) {
      console.warn(`[TeamRecovery] Could not save success team=${teamId} epoch=${epochId} member=${appId}`, error)
      return
    }
    deps.changed(teamId, epochId)
  }
  function persist(target: Session, at: number, turnId?: string) {
    noteTurnSuccess(target, at, undefined, turnId)
  }
  function observeFailure(teamId: string, epochId: string, appId: string, failedAt: number) {
    const key = session(teamId, epochId, appId)
    if (turns.size >= 1024 && !turns.has(key)) turns.delete(turns.keys().next().value!)
    turns.set(key, failedAt)
  }
  const pending = new Map<string, Promise<boolean>>()
  const keyOf = ({ teamId, epochId, appId, activityId }: ModelCheck) => JSON.stringify([teamId, epochId, appId, activityId])
  function candidates(teamId: string, epochId: string, requestedId?: string) {
    const epoch = deps.store.getEpochById(epochId)
    if (!epoch || epoch.teamId !== teamId || epoch.workItem?.status === 'completed' || ['completed', 'ended', 'cleared'].includes(epoch.endReason ?? '')) return []
    const rows = deps.store.listActivityOfFailedEpochs(teamId, [epochId]).filter(row => !row.turnRecovered && (
      row.status === 'undelivered' || (requestedId !== undefined ? row.id === requestedId
        : !recovered.has(keyOf({ teamId, epochId, appId: row.actorAppId, activityId: row.id })))
    ))
    const open = openMemberFailures(rows, deps.busy(teamId, epochId))
    return rows.filter(row => {
      const failure = open.get(row.actorAppId)
      return failure && failure.activityId === row.id && canCheckModel(failure)
    }).map(row => ({ appId: row.actorAppId, activityId: row.id }))
  }

  function check(item: ModelCheck, localOnly: boolean): Promise<boolean> {
    const { teamId, epochId, appId } = item
    const member = deps.store.getMember(teamId, appId)
    if (!member || parseSpaceCoordinatorAppId(appId) || (localOnly && isRemoteMember(member))) return Promise.resolve(false)
    const key = keyOf(item)
    if (recovered.has(key)) return Promise.resolve(true)
    const existing = pending.get(key)
    if (existing) return existing
    if (pending.size >= 32) {
      console.warn(`[TeamModel] Capacity reached team=${teamId} epoch=${epochId}`)
      return Promise.resolve(false)
    }
    const request = (async () => {
      const ok = isRemoteMember(member)
        ? member.ownerNodeId && await deps.checkRemote?.(item, member.ownerNodeId)
        : await deps.checkLocal?.(appId, deps.store.localTurnFailureTime(teamId, epochId, appId, item.activityId))
      if (!ok) return false
      const current = deps.store.getMember(teamId, appId)
      if (!current || current.ownerNodeId !== member.ownerNodeId || !candidates(teamId, epochId, item.activityId).some(row => row.appId === appId && row.activityId === item.activityId)) return false
      if (recovered.size >= 512) recovered.delete(recovered.values().next().value!)
      recovered.add(key)
      deps.changed(teamId, epochId)
      return true
    })().catch(() => {
      console.warn(`[TeamModel] Check unavailable team=${teamId} epoch=${epochId} app=${appId}`)
      return false
    }).finally(() => pending.delete(key))
    pending.set(key, request)
    return request
  }

  return {
    noteTurnSuccess,
    recordTurnSuccess: persist,
    reconcileTurnRecoveries,
    observeFailure,
    isRecovered: (teamId: string, epochId: string, row: TeamMemberFailure) => recovered.size > 0 && recovered.has(keyOf({ teamId, epochId, ...row })),
    async enter(teamId: string, epochId: string) {
      await Promise.all(candidates(teamId, epochId).map(row => check({ teamId, epochId, ...row }, false)))
    },
    async serve(item: ModelCheck, localOnly: boolean) {
      const failure = candidates(item.teamId, item.epochId, item.activityId).some(row => row.appId === item.appId && row.activityId === item.activityId)
      return failure ? check(item, localOnly) : false
    },
  }
}
