import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from '../../i18n'
import { useNotificationStore } from '../../stores/notification.store'
import { useTeamChatHiddenStore } from '../../stores/team-chat-hidden.store'
import { useChatStore } from '../../stores/chat.store'
import { requestCategoryReveal, saveCategories, type CategoryRef, type CategoryState } from '../../stores/conversation-categories.store'
import type { SidebarCandidate } from '../../stores/sidebar-candidates.store'
import { openTeamConversation } from '../../utils/team-conversation-navigation'
import { openPersonActivity } from '../../utils/people-navigation'
import { categoryEdit, indexCategoryItems, planMove } from './conversation-category-model'
import type { CategoryDialogMode } from './CategoryDialog'

function asRef(item: SidebarCandidate): CategoryRef {
  if (item.teamId && item.epochId) return { kind: 'team', teamId: item.teamId, epochId: item.epochId }
  if (item.appId) return { kind: 'app', appId: item.appId, conversationId: item.key }
  return { kind: 'chat', conversationId: item.key }
}

export function useCategoryActions(space: string, scope: string, state: CategoryState, items: ReadonlyMap<string, SidebarCandidate>, pageKeys: ReadonlySet<string>) {
  const { t } = useTranslation()
  const [mode, setMode] = useState<CategoryDialogMode | null>(null)
  const { byKey, bySource } = useMemo(() => indexCategoryItems(items), [items])
  const latest = useRef(state)
  latest.current = state
  const undoId = useRef<string>()
  function cancelUndo() {
    if (undoId.current) useNotificationStore.getState().dismiss(undoId.current)
    undoId.current = undefined
  }
  useLayoutEffect(() => {
    setMode(null)
    return cancelUndo
  }, [space, scope])
  function save(next: CategoryState | null) {
    if (next && saveCategories(space, latest.current, next)) {
      latest.current = next
      return true
    }
    useNotificationStore.getState().show({ title: t('Could not save categories. Refresh and try again.'), variant: 'error', duration: 5000 })
    return false
  }
  function move(keys: string[], id: string | null, name?: string) {
    const refs: CategoryRef[] = []
    for (const key of keys) {
      const item = byKey.get(key)
      if (!item || item.hidden) return save(null)
      refs.push(asRef(item))
    }
    const plan = planMove(state, refs, id, name)
    if (!plan) return save(null)
    if (!plan.count && name === undefined) return true
    if (!save(plan.next)) return false
    cancelUndo()
    if (!plan.count) return true
    const target = plan.next.groups.find(g => g.id === id)
    const pinned = keys.some(key => byKey.get(key)?.pinned)
    const toastId = useNotificationStore.getState().show({
      title: target ? t('Moved to {{name}}', { name: target.name }) : t('Removed from category'),
      body: pinned ? t('Pinned conversations stay in Pinned until you unpin them.')
        : !target && keys.some(key => byKey.get(key)?.teamId && !pageKeys.has(key)) ? t('The task stays in the team') : undefined,
      variant: 'success', duration: 8000,
      action: { label: t('Undo'), onClick: () => {
        if (undoId.current !== toastId) return
        save(plan.undo(latest.current))
        cancelUndo()
      } },
    })
    undoId.current = toastId
    return true
  }
  function open(key: string) {
    const item = byKey.get(key)
    if (!item) return
    const chat = useChatStore.getState()
    const target = item.targetSpaceId ?? space
    if (item.teamId && item.epochId) {
      if (!openTeamConversation(target, { teamId: item.teamId, epochId: item.epochId, label: item.title, teamName: item.source })) return
    } else if (item.appId) {
      if (item.uninstalled) { openPersonActivity(item.appId); return }
      chat.selectAppChatConversation(space, item.appId, item.key)
    } else void chat.selectConversation(key)
    requestCategoryReveal(target, key)
  }
  return {
    mode, setMode, save, open, move, byKey, bySource,
    dialog: {
      onClose: () => setMode(null), onMove: move,
      onCreate: (name: string, keys: string[]) => move(keys, crypto.getRandomValues(new Uint32Array(4)).join('-'), name),
      onRename: (id: string, name: string) => save(categoryEdit(state, id, { name })),
      onOrder: (id: string, targetId: string) => save(categoryEdit(state, id, { targetId })),
      onDelete: (id: string) => {
        const saved = save(categoryEdit(state, id, 'remove'))
        if (saved) cancelUndo()
        return saved
      },
      onRestore: (keys: string[]) => {
        for (const key of keys) if (byKey.get(key)?.hidden) useTeamChatHiddenStore.getState().restore(space, key)
        const item = keys.length === 1 && byKey.get(keys[0])
        if (item && item.teamId && item.epochId) requestCategoryReveal(space, item.key, { teamId: item.teamId, epochId: item.epochId })
      },
    },
  }
}
