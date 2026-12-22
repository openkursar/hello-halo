import { isTurnClosingActivity, toActivitySubject, TURN_CLOSING_REF, type TeamActivity } from '../../../../../shared/apps/team-types'

// Protocol 4 readers describe every successful `reply` as an answer. They ignore
// unknown acts in digests and show only kind, target and subject in agent history.
// Keep the timeline association in an existing column so an older host can relay
// it even from a SQLite snapshot, without presenting the asker as a recipient.
const TURN_END = 'turn_end'

type PeerActivity = TeamActivity | (Omit<TeamActivity, 'kind'> & { kind: typeof TURN_END })

export function activityForPeer(activity: TeamActivity): PeerActivity {
  return isTurnClosingActivity(activity)
    ? { ...activity, kind: TURN_END, subject: '', refId: activity.targetAppId, targetAppId: null }
    : activity
}

export function activityFromPeer(activity: PeerActivity): TeamActivity {
  if (activity.kind !== TURN_END) return activity
  return { ...activity, kind: 'reply', status: 'ok', subject: toActivitySubject(activity.body ?? ''),
    targetAppId: activity.refId, refId: TURN_CLOSING_REF }
}

export function payloadForPeer(op: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (op !== 'post_activity') return payload
  return activityForPeer(payload as unknown as TeamActivity) as unknown as Record<string, unknown>
}

export function localEntry<T extends { op: string; payload: Record<string, unknown> }>(entry: T): T {
  if (entry.op !== 'post_activity' || entry.payload.kind !== TURN_END) return entry
  return { ...entry, payload: activityFromPeer(entry.payload as unknown as PeerActivity) }
}
