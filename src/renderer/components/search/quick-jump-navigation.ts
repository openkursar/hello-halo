import { requestCategoryReveal } from '../../stores/conversation-categories.store'
import { useTeamChatHiddenStore } from '../../stores/team-chat-hidden.store'
import { navigateToAppChat, navigateToConversation } from '../../utils/conversation-navigation'
import { openPersonActivity } from '../../utils/people-navigation'
import { openTeamConversation } from '../../utils/team-conversation-navigation'
import type { QuickJumpItem } from './useQuickJumpCandidates'

export function openQuickJumpConversation(item: Extract<QuickJumpItem, { type: 'conv' | 'task' }>): boolean {
  switch (item.target) {
    case 'team': {
      const opened = openTeamConversation(item.spaceId, {
        teamId: item.teamId, epochId: item.epochId, label: item.title, teamName: item.teamName,
      })
      if (!opened) return false
      // Navigation restores the handling workspace, not the list we searched.
      if (item.hidden && item.listSpaceId !== item.spaceId) {
        useTeamChatHiddenStore.getState().restore(item.listSpaceId, item.rowKey)
      }
      requestCategoryReveal(item.spaceId, item.rowKey)
      return true
    }
    case 'app':
      if (item.uninstalled) {
        openPersonActivity(item.appId)
        return true
      }
      navigateToAppChat(item.spaceId, item.appId, item.conversationId)
      break
    case 'chat':
      navigateToConversation(item.spaceId, item.conversationId)
      break
  }
  requestCategoryReveal(item.spaceId, item.conversationId)
  return true
}
