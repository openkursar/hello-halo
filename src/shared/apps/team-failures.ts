import { isTurnClosingActivity, type TeamActivity, type TeamMemberFailure } from './team-types'

export type FailureCause = 'model' | 'account' | 'quota' | 'service' | 'network' | 'timeout'

const CAUSES: readonly [Exclude<FailureCause, 'timeout'>, RegExp][] = [
  ['model', /model.{0,40}(not.?found|not exist|deprecated|retired|invalid|unsupported|not supported)|service id|model_not_found|unknown model|no such model/i],
  ['account', /\b(401|403)\b|authenticat|unauthori[sz]ed|invalid.{0,12}(api.?key|token)|permission denied/i],
  ['quota', /\b429\b|rate.?limit|quota|insufficient|billing|balance|credit/i],
  ['service', /\b(500|502|503|504|529)\b|overloaded|service unavailable/i],
  ['network', /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|network/i],
]

export function failureCause(row: Pick<TeamMemberFailure, 'reason' | 'timedOut'>): FailureCause | null {
  if (row.timedOut) return 'timeout'
  if (!row.reason) return null
  return CAUSES.find(([, pattern]) => pattern.test(row.reason!))?.[0] ?? null
}

export function canCheckModel(row: TeamMemberFailure): boolean {
  const cause = failureCause(row)
  if (!cause || cause === 'timeout' || row.senderAppId !== undefined) return false
  return cause === 'model' || cause === 'network' || /\b(401|403|429|500|502|503|504|529)\b|api.?key|rate.?limit|quota|billing|service unavailable|overloaded|authenticat|insufficient (balance|credit)/i.test(row.reason ?? '')
}

/**
 * Sender and intended recipient of a message that did not arrive. A failed
 * fate (`reply`) is filed under the member the message never reached.
 */
export function undeliveredParties(activity: TeamActivity): { senderAppId: string | null; recipientAppId: string | null } | null {
  if (activity.status !== 'undelivered') return null
  return activity.kind === 'reply'
    ? { senderAppId: activity.targetAppId, recipientAppId: activity.actorAppId }
    : { senderAppId: activity.actorAppId, recipientAppId: activity.targetAppId }
}

/** A record whose act did not go through: a message never delivered, or a turn that failed or ran out of time. */
export function isFailedActivity(activity: Pick<TeamActivity, 'status'>): boolean {
  return activity.status === 'undelivered' || activity.status === 'error' || activity.status === 'timeout'
}

function timeOf(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0
  if (typeof value === 'string' && !value.trim()) return 0
  const time = new Date(value).getTime()
  return Number.isFinite(time) ? time : 0
}

/** The collaboration runtime's lead-in to a failed turn's record; what follows is the engine's error. */
const TURN_FAILED_PREFIX = /^The (?:member|teammate)['’]s turn failed:\s*/

/**
 * Each member's latest failure in one task that nothing has answered since: a
 * message that never reached it, or its own turn that failed. A message ID is
 * not an assignment ID. Keep this in sync with listActivityOfFailedEpochs.
 */
export function openMemberFailures(activities: readonly TeamActivity[], busyAppIds: ReadonlySet<string>, retired?: ReadonlySet<string>, remote?: ReadonlySet<string> | 'joined'): Map<string, TeamMemberFailure> {
  const succeeded = new Map<string, number>()
  const receipts = new Map<string, number>()
  const exchange = (recipient: string, sender: string, id: string) => JSON.stringify([recipient, sender, id])
  for (const activity of activities) {
    if (activity.kind !== 'reply' || activity.status !== 'ok') continue
    const at = timeOf(activity.createdAt)
    const { actorAppId, targetAppId, correlationId } = activity
    if (isTurnClosingActivity(activity)) succeeded.set(actorAppId, Math.max(at, succeeded.get(actorAppId) ?? 0))
    if (targetAppId && correlationId) {
      const key = exchange(actorAppId, targetAppId, correlationId)
      receipts.set(key, Math.max(at, receipts.get(key) ?? 0))
    }
  }
  type Candidate = { at: number; index: number; failure: TeamMemberFailure }
  const turns = new Map<string, Candidate>()
  const deliveries = new Map<string, Candidate>()
  for (const [index, activity] of activities.entries()) {
    if (!isFailedActivity(activity)) continue
    const lost = undeliveredParties(activity)
    const appId = lost ? lost.recipientAppId : activity.kind === 'reply' ? activity.actorAppId : null
    if (!appId || busyAppIds.has(appId)) continue
    const at = timeOf(activity.createdAt)
    const latest = lost ? deliveries : turns
    const separate = !lost && (remote === 'joined' || remote?.has(appId) || (activity.targetAppId && remote?.has(activity.targetAppId)))
    const key = lost ? appId : JSON.stringify([appId, activity.targetAppId])
    if (at < (latest.get(key)?.at ?? -1)) continue
    const sender = lost?.senderAppId
    const resolvedAt = !lost ? (separate ? undefined : succeeded.get(appId))
      : sender && activity.correlationId ? receipts.get(exchange(appId, sender, activity.correlationId)) : undefined
    if (at > 0 && resolvedAt && resolvedAt > at) continue
    const failure: TeamMemberFailure = { appId, activityId: activity.id }
    if (lost) failure.senderAppId = lost.senderAppId
    else if (activity.status === 'timeout') failure.timedOut = true
    else failure.reason = activity.subject.replace(TURN_FAILED_PREFIX, '').trim() || undefined
    latest.set(key, { at, index, failure })
  }
  const open = new Map<string, TeamMemberFailure>()
  const candidates = [...turns.values(), ...deliveries.values()].sort((a, b) => b.at - a.at || b.index - a.index)
  for (const { failure } of candidates) {
    if (!retired?.has(failure.activityId) && !open.has(failure.appId)) open.set(failure.appId, failure)
  }
  return open
}
