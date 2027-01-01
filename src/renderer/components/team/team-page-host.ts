import type { TeamConversation, TeamDetail, TeamPendingEscalation } from '../../../shared/apps/team-types'
import { usePeopleViewStore } from '../../stores/people-view.store'
import { useTeamViewPrefsStore } from '../../stores/team-view-prefs.store'
import { openPersonActivity } from '../../utils/people-navigation'
import { openCollabWork, openTeamConversation } from '../../utils/team-conversation-navigation'

export function replyToDecision(detail: TeamDetail, spaceId: string | null, decision: TeamPendingEscalation, task: TeamConversation) {
  const { appId, entryId } = decision
  const teamId = detail.team.id
  const epochId = task.epochId
  if (task.kind === 'collab' || detail.team.ephemeral) {
    if (openCollabWork(detail, { teamId, epochId, appId, decisionEntryId: entryId }, task.sourceConversation)) return
  } else if (task.kind !== 'im' && spaceId) {
    if (openTeamConversation(spaceId, {
      teamId, epochId, teamName: detail.team.name, label: task.label, appId, entryId, decision: true, revealSeq: Date.now(),
    })) {
      useTeamViewPrefsStore.getState().rememberTaskMember(teamId, epochId, appId)
      return
    }
  }
  // IM transcripts are read-only and a remote task may have no local conversation.
  usePeopleViewStore.setState({ focusEntry: { appId, entryId } })
  openPersonActivity(appId)
}
