import { createHash } from 'crypto'
import { OWNER_RECEIPT_ACTIVITY_PREFIX } from '../../../../shared/apps/team-turn-timeout'
import { getWorkMember, type TeamStore } from '../../team'
import type { PostActivityInput } from './blackboard'
import type { TurnCompletion } from './message-bus'

interface ReceiptAddress {
  teamId: string
  epochId: string
  actorAppId: string
  targetAppId: string | null
  correlationId: string
  requestId?: string
}

/** A detached observer keeps the address, not the original envelope or the owner's reply. */
export function createLateReceiptObserver(store: TeamStore, write: (input: PostActivityInput) => void,
  closing: ReadonlyMap<string, unknown>, address: ReceiptAddress): (outcome: TurnCompletion) => void {
  let observed = false
  return outcome => {
    if (observed) return
    observed = true
    const { teamId, epochId, actorAppId, targetAppId, correlationId, requestId } = address
    const epoch = store.getEpochById(epochId)
    if (epoch?.teamId !== teamId || epoch.endedAt !== null || epoch.workItem?.status === 'completed' || closing.has(epochId)
      || (requestId && store.requests.cancelled(requestId)) || !getWorkMember(store, teamId, epochId, actorAppId)
      || (targetAppId && !getWorkMember(store, teamId, epochId, targetAppId))) {
      console.warn(`[TeamReceipt] Late receipt discarded for unavailable work: team=${teamId} epoch=${epochId} app=${actorAppId} corr=${correlationId}`)
      return
    }
    if (!targetAppId && store.getTeamById(teamId)?.hostNodeId) {
      console.warn(`[TeamReceipt] System receipt has no local member authorized to publish it: team=${teamId} epoch=${epochId} corr=${correlationId}`)
      return
    }
    const status = outcome.kind === 'result' ? 'ok' : outcome.kind
    const subjects = {
      ok: 'The owner returned the final reply.', error: 'The owner reported that the turn failed.',
      undelivered: 'The owner reported that the request was not delivered.', timeout: 'The owner reported a timeout.',
      escalation: 'The owner reported a pending decision.',
    }
    const digest = createHash('sha256').update(JSON.stringify([teamId, epochId, actorAppId, targetAppId, correlationId])).digest('hex')
    write({ id: OWNER_RECEIPT_ACTIVITY_PREFIX + digest, teamId, epochId, actorAppId, targetAppId, correlationId, kind: 'reply', status, subject: subjects[status] })
  }
}
