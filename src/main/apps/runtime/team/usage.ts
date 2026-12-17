import type { observeUsageFact } from '../../../services/usage'
import type { BlackboardDeps } from './blackboard'
import type { OrchestrationDeps } from './orchestration'

type TeamUsageObservers = Required<Pick<BlackboardDeps, 'onTaskChanged'> & Pick<OrchestrationDeps, 'onEpochEnded'>>

export function createTeamUsageObservers(record: typeof observeUsageFact): TeamUsageObservers {
  return {
    onTaskChanged(task) {
      const { id, epochId, teamId, status, assigneeAppId, updatedAt } = task
      record({ kind: 'team_task', eventId: `team-task:${id}:${updatedAt}:${status}`, occurredAt: updatedAt,
        context: { workKind: 'team', team: { key: teamId }, trigger: 'team_dispatch', initiator: 'system', channel: 'internal', epochId, teamTaskId: id },
        payload: { teamTaskId: id, epochId, status, assigneeAppId: assigneeAppId ?? undefined } })
    },
    onEpochEnded({ teamId, epochId, endedAt, endReason, outcome }) {
      record({ kind: 'epoch_ended', eventId: `team-end:${epochId}:${endedAt}`, occurredAt: endedAt,
        context: { workKind: 'team', team: { key: teamId }, trigger: 'system', initiator: 'system', channel: 'internal', epochId },
        payload: { epochId, endReason, outcome } })
    },
  }
}
