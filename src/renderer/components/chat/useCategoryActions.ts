import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSourceCandidates } from '../../hooks/useSidebarCandidates'
import { useTranslation } from '../../i18n'
import { useNotificationStore } from '../../stores/notification.store'
import { useChatStore } from '../../stores/chat.store'
import { requestCategoryReveal, saveCategories, saveCategoryView, saveOrganizationAction, type CategoryRef, type CategoryState } from '../../stores/conversation-categories.store'
import type { SidebarCandidate } from '../../stores/sidebar-candidates.store'
import { openTeamConversation } from '../../utils/team-conversation-navigation'
import { openPersonActivity } from '../../utils/people-navigation'
import type { CategoryPatch } from '../../../shared/types/conversation-categories'
import { indexCategoryItems } from './conversation-category-model'
import type { CategoryDialogMode, CategorySelection } from './CategoryDialog'

function asRef(item: SidebarCandidate): CategoryRef {
  if (item.teamId && item.epochId) return { kind: 'team', teamId: item.teamId, epochId: item.epochId }
  if (item.appId) return { kind: 'app', appId: item.appId, conversationId: item.key }
  return { kind: 'chat', conversationId: item.key }
}

export function useCategoryActions(space: string, scope: string, state: CategoryState, items: ReadonlyMap<string, SidebarCandidate>, pageKeys: ReadonlySet<string>) {
  const { t } = useTranslation()
  const [mode, showDialog] = useState<CategoryDialogMode | null>(null)
  const { byKey, bySource, hiddenByTeam } = useMemo(() => indexCategoryItems(items), [items])
  const [bulk, setBulk] = useState(false)
  const base = useMemo(() => bulk && mode?.kind === 'manage' ? { spaceId: space, items: [...items.values()] } : undefined, [bulk, mode, space, items])
  const [query, setQuery] = useState('')
  const [retained, setRetained] = useState<ReadonlySet<string>>()
  const sources = useSourceCandidates(base, query, retained)
  const [dragged, setDragged] = useState<CategorySelection>()
  const undoId = useRef<string>()
  const view = useRef(0)
  function cancelUndo() {
    if (undoId.current) useNotificationStore.getState().dismiss(undoId.current)
    undoId.current = undefined
  }
  useLayoutEffect(() => {
    showDialog(null)
    setBulk(false)
    setDragged(undefined)
    return () => { view.current++; cancelUndo() }
  }, [space, scope])
  const capture = useCallback((keys: string[]): CategorySelection[] | undefined => {
    const selection: CategorySelection[] = []
    for (const key of keys) {
      const item = byKey.get(key)
      if (!item || item.hidden || !state.revision) {
        console.warn('[Categories] Conversation unavailable when starting move')
        useNotificationStore.getState().show({ title: t('This conversation is no longer available. Try again.'), variant: 'error', duration: 5000 })
        return
      }
      selection.push({ item, revision: state.revision })
    }
    return selection
  }, [byKey, state.revision, t])
  const setMode = useCallback((next: { kind: 'manage' } | { kind: 'create'; keys: string[] }) => {
    if (next.kind === 'manage') return showDialog(next)
    const selection = capture(next.keys)
    if (selection) showDialog({ kind: 'create', selection, revision: state.revision })
  }, [capture, state.revision])
  async function undoMove(patch: CategoryPatch, revision: string) {
    const origin = view.current
    const result = await saveCategories(space, scope, patch, revision)
    if (origin === view.current && result && result.skipped) useNotificationStore.getState().show({
      title: result.skipped === 1 ? t('Undo skipped 1 conversation that changed elsewhere.')
        : t('Undo skipped {{count}} conversations that changed elsewhere.', { count: result.skipped }),
      variant: 'default', duration: 5000,
    })
  }
  async function move(selection: CategorySelection[], id: string | null, revision?: string, name?: string) {
    const moves = selection.map(({ item, revision }) => ({ ref: asRef(item), expected: item.categoryId ?? null, categoryId: id, revision }))
    const patch: CategoryPatch = { moves }
    if (name !== undefined && id) patch.edit = { type: 'create', group: { id, name } }
    const origin = view.current
    const result = await saveCategories(space, scope, patch, revision)
    if (!result || origin !== view.current) return false
    const { undo } = result
    if (!undo?.moves?.length) return true
    cancelUndo()
    const target = result.edit?.type === 'create' ? result.edit.group : state.groups.find(g => g.id === id)
    const pinned = selection.some(({ item }) => item.pinned)
    const toastId = useNotificationStore.getState().show({
      title: target ? t('Moved to {{name}}', { name: target.name }) : t('Removed from category'),
      body: pinned ? t('Pinned conversations stay in Pinned until you unpin them.')
        : !target && selection.some(({ item }) => item.teamId && !pageKeys.has(item.key)) ? t('The task stays in the team') : undefined,
      variant: 'success', duration: 8000,
      action: { label: t('Undo'), onClick: () => {
        if (undoId.current !== toastId) return
        cancelUndo()
        void undoMove(undo, result.revision)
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
    mode, setMode, save: (next: CategoryState) => saveCategoryView(space, next), open, byKey, bySource, hiddenByTeam, sources,
    move: (keys: string[], id: string | null) => {
      const selection = capture(keys)
      return selection && move(selection, id, state.revision)
    },
    drag: (key?: string) => setDragged(key ? capture([key])?.[0] : undefined),
    drop: ([key]: string[], id: string) => {
      if (dragged?.item.key === key) return move([dragged], id, dragged.revision)
    },
    restore: async (keys: string[], all = false) => {
      const item = byKey.get(keys[0])
      if (!item?.hidden || !item.teamId || !item.epochId) {
        console.warn('[Categories] Cannot restore missing hidden task')
        useNotificationStore.getState().show({ title: t('This task is no longer hidden or available.'), variant: 'error', duration: 5000 })
        return
      }
      const { teamId, epochId } = item
      const origin = view.current
      const saved = await saveOrganizationAction(space, state, all ? { type: 'restoreAll', teamId } : { type: 'restore', ref: { kind: 'team', teamId, epochId } })
      if (saved && !all && origin === view.current) requestCategoryReveal(space, item.key, { teamId, epochId })
    },
    dialog: {
      revision: state.revision,
      onBulk: () => { setQuery(''); setRetained(undefined); setBulk(true) },
      onQuery: (value: string, keys: ReadonlySet<string>) => { setQuery(value); setRetained(keys) },
      onClose: () => { setBulk(false); showDialog(null) }, onMove: move,
      onCreate: (name: string, selection: CategorySelection[], revision?: string) => move(selection, crypto.getRandomValues(new Uint32Array(4)).join('-'), revision, name),
      onRename: async (id: string, expectedName: string, name: string, revision?: string) =>
        !!await saveCategories(space, scope, { edit: { type: 'rename', id, expectedName, name } }, revision),
      onOrder: async (id: string, targetId: string, revision?: string) =>
        !!await saveCategories(space, scope, { edit: { type: 'reorder', id, targetId } }, revision),
      onDelete: async (id: string, expectedName: string, expectedCount: number, revision?: string) =>
        !!await saveCategories(space, scope, { edit: { type: 'remove', id, expectedName, expectedCount } }, revision),
    },
  }
}
