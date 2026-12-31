import { useMemo } from 'react'
import { appChatSessionLabel } from '../components/chat/conversation-row-format'
import { useTranslation } from '../i18n'
import { useChatStore } from '../stores/chat.store'
import { useCategories, type CategoryState } from '../stores/conversation-categories.store'
import type { SidebarCandidate, SidebarSnapshot } from '../stores/sidebar-candidates.store'
import { teamTaskKey } from '../stores/team-chat-pins.store'
import type { ConversationMeta } from '../types'
import { useAppChatConversationRows, type AppChatConversationRow } from './useAppChatConversationRows'
import { useTeamConversationRows } from './useTeamConversationRows'

export function buildSidebarIndex(
  conversations: readonly ConversationMeta[],
  apps: readonly AppChatConversationRow[],
  team: Pick<ReturnType<typeof useTeamConversationRows>, 'tasks' | 'hidden' | 'pins' | 'pageKeys'>,
  categories: CategoryState,
  t: (s: string, opts?: Record<string, unknown>) => string,
) {
  const groups = new Map(categories.groups.map(group => [group.id, group.name]))
  const pinned = new Set(team.pins)
  const items = new Map<string, SidebarCandidate>()
  const add = (item: SidebarCandidate) => {
    const categoryId = categories.byRow[item.key]?.categoryId
    const categoryName = categoryId && groups.get(categoryId)
    if (categoryName) {
      item.categoryId = categoryId
      item.categoryName = categoryName
    }
    // Exact lookups also serve one-off navigation. Only the source page or a
    // lasting sidebar reference makes a team task a search/management result.
    if (item.teamId && !team.pageKeys.has(item.key) && !item.pinned && !item.hidden && !categoryName) return
    items.set(item.key, item)
  }
  const source = t('Conversations')
  for (const chat of conversations) {
    add({ key: chat.id, title: chat.title || t('New conversation'), source, pinned: !!chat.starred, hidden: false })
  }
  for (const app of apps) {
    add({
      key: app.id, title: appChatSessionLabel(app, t), source: app.digitalHumanName, lastActivityAt: app.updatedAt,
      appId: app.appId, pinned: app.starred, hidden: false, uninstalled: app.uninstalled,
    })
  }
  for (const task of team.tasks) {
    const key = teamTaskKey(task.teamId, task.epochId)
    add({
      key, title: task.label || t('New task'), source: task.teamName, lastActivityAt: task.lastActivityAt,
      teamId: task.teamId, epochId: task.epochId, targetSpaceId: task.elsewhere?.[0]?.spaceId,
      pinned: pinned.has(key), hidden: !!team.hidden[key],
    })
  }
  return items
}

export function buildSidebarCandidates(...args: Parameters<typeof buildSidebarIndex>): SidebarCandidate[] {
  return [...buildSidebarIndex(...args).values()]
}

/** Only mounted for a live query when this workspace has no sidebar. */
export function useSearchSidebarSnapshot(spaceId: string): SidebarSnapshot {
  const { t } = useTranslation()
  const conversations = useChatStore(state => state.spaceStates.get(spaceId)?.conversations)
  const categories = useCategories(spaceId)
  const requested = useMemo(() => Object.values(categories.byRow).flatMap(({ ref }) =>
    ref.kind === 'team' ? [ref] : []), [categories.byRow])
  const apps = useAppChatConversationRows(spaceId)
  const team = useTeamConversationRows(spaceId, true, requested)
  return useMemo(() => ({
    spaceId,
    items: buildSidebarCandidates(conversations ?? [], apps, team, categories, t),
    more: team.cursor ? team.loadMore : undefined,
  }), [spaceId, conversations, apps, team, categories, t])
}
