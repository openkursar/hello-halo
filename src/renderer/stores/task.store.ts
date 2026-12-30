/**
 * Task Store — merges conversation, automation-app and team items into the
 * single task-panel list.
 *
 * chat.store (conversations), apps.store (automation apps) and team.store
 * (teams) each derive their own task-relevant items without depending on each
 * other — no domain needs to know the others exist. This module is the only
 * place they are combined; task-panel UI should read from here rather than
 * reaching into a domain store directly.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import i18n, { getCurrentLanguage } from '../i18n'
import { useChatStore, usePulseItems } from './chat.store'
import { refreshStarIndex, starPatch, watchStarViews } from './chat/stars'
import { getCategories, retainStarViews, useCategoryScope } from './conversation-categories.store'
import { api } from '../api'
import { useAppsStore, useAutomationTaskItems } from './apps.store'
import { resolveSpecI18n } from '../utils/spec-i18n'
import { useSpaceNameResolver } from './space.store'
import { useTeamTaskNeeds, type TeamTaskNeed } from './team-task-items.store'
import { teamTaskKey } from './team-chat-pins.store'
import type { PulseItem, TaskItem, TaskItemStatus } from '../types'
import type { InstalledApp } from '../../shared/apps/app-types'

function conversationToTaskItem(item: PulseItem, apps: InstalledApp[]): TaskItem {
  if (item.appId) return digitalHumanConversationToTaskItem(item, item.appId, apps)
  return {
    key: `conv:${item.conversationId}`,
    source: 'conversation',
    status: item.status === 'generating' ? 'running' : item.status,
    title: item.title,
    // Automation items get a purpose-built detail from apps.store; a
    // conversation's closest equivalent is what was last said in it.
    detail: item.preview ?? '',
    spaceId: item.spaceId,
    spaceName: '',
    updatedAt: new Date(item.updatedAt).getTime(),
    conversationId: item.conversationId,
    starred: item.starred,
    readAt: item.readAt,
    kept: item.kept,
  }
}

/**
 * A digital-human conversation: named and placed by its app, since the chat
 * store only knows the session. Its space is the app's home space (null for a
 * global digital human), which is also where opening it lands.
 */
function digitalHumanConversationToTaskItem(item: PulseItem, appId: string, apps: InstalledApp[]): TaskItem {
  const app = apps.find(a => a.id === appId)
  const name = app ? resolveSpecI18n(app.spec, getCurrentLanguage()).name || app.spec.name : appId
  return {
    key: `conv:${item.conversationId}`,
    source: 'conversation',
    status: item.status === 'generating' ? 'running' : item.status,
    title: name,
    detail: '',
    spaceId: app ? app.spaceId ?? null : item.spaceId || null,
    spaceName: '',
    updatedAt: new Date(item.updatedAt).getTime(),
    conversationId: item.conversationId,
    readAt: item.readAt,
    kept: item.kept,
    appId,
    appName: name,
  }
}

/**
 * One team task that needs the user, named by the task and placed in the space
 * it opens in; its line says which team and why.
 */
export function teamTaskToTaskItem({ task, status, memberCount }: TeamTaskNeed): TaskItem {
  const why = status === 'waiting' ? i18n.t('Needs your reply')
    : status === 'error' ? (task.failure?.reason?.split('\n')[0] || i18n.t('Errored'))
      : !task.endedManually ? i18n.t('Completed')
        : task.endedBy ? i18n.t('Ended by {{name}}', { name: task.endedBy }) : i18n.t('Ended manually')
  return {
    key: teamTaskKey(task.teamId, task.epochId),
    source: 'team',
    status,
    title: task.label || i18n.t('New task'),
    detail: `${task.teamName} · ${why}`,
    spaceId: task.spaceId,
    spaceName: '',
    updatedAt: Math.max(task.lastActivityAt, task.finishedAt ?? 0),
    teamId: task.teamId,
    teamMemberCount: memberCount,
    epochId: task.epochId,
    dismissibleFailure: status === 'error' && !task.readonly && task.canIgnoreFailure && task.failure?.activityId
      ? { teamId: task.teamId, epochId: task.epochId, activityId: task.failure.activityId }
      : undefined,
  }
}

// Urgency order within the flat list: things needing the user outrank
// things merely running. Among those, an error (red) comes first, then an
// explicit wait, then a completion the user hasn't looked at yet.
const STATUS_PRIORITY: Record<TaskItemStatus, number> = {
  error: 0,
  waiting: 1,
  'completed-unseen': 2,
  running: 3,
  idle: 4,
}

/**
 * All task-panel items — conversations and automation apps combined, space
 * names resolved, sorted by urgency then recency.
 */
export function useTaskItems(): TaskItem[] {
  const pulseItems = usePulseItems()
  const automationItems = useAutomationTaskItems()
  const apps = useAppsStore(state => state.apps)
  const hasFullAppList = useAppsStore(state => state.hasFullList)
  const teamNeeds = useTeamTaskNeeds()
  const spaceName = useSpaceNameResolver()

  return useMemo(() => {
    const resolveSpaceName = (spaceId: string | null): string =>
      spaceId === null ? i18n.t('Global') : spaceName(spaceId)

    // A deleted or uninstalled digital human has no chat left to open. Absence
    // only proves deletion once the full (not space-filtered) list is loaded.
    const isGoneApp = (appId: string): boolean => {
      const app = apps.find(a => a.id === appId)
      return app ? app.status === 'uninstalled' : hasFullAppList
    }

    const items: TaskItem[] = [
      ...pulseItems
        .filter(item => !item.appId || !isGoneApp(item.appId))
        .map(item => {
          const task = conversationToTaskItem(item, apps)
          return { ...task, spaceName: resolveSpaceName(task.spaceId) }
        }),
      ...automationItems.map(item => ({ ...item, spaceName: resolveSpaceName(item.spaceId) })),
      ...teamNeeds.map(need => {
        const task = teamTaskToTaskItem(need)
        return { ...task, spaceName: resolveSpaceName(task.spaceId) }
      }),
    ]

    return items.sort((a, b) => {
      const priorityDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status]
      return priorityDiff !== 0 ? priorityDiff : b.updatedAt - a.updatedAt
    })
  }, [pulseItems, automationItems, apps, hasFullAppList, teamNeeds, spaceName])
}

type TaskPinView = { context: string; revision: string }

/** Only an open task panel needs pin versions for conversations outside the current sidebar. */
export function useTaskPins(items: TaskItem[]) {
  const scope = useCategoryScope()
  const [versions, setVersions] = useState(new Map<string, TaskPinView>())
  const retained = useRef(new Map<string, TaskPinView>())
  useEffect(() => { retained.current.clear() }, [scope])
  const spaces = useMemo(() => JSON.stringify([...new Set(items.flatMap(item =>
    item.source === 'conversation' && item.spaceId && !item.appId ? [item.spaceId] : []
  ))].sort()), [items])
  useEffect(() => {
    const ids: string[] = JSON.parse(spaces)
    const current = retained.current
    for (const id of current.keys()) if (!ids.includes(id)) current.delete(id)
    setVersions(new Map(current))
    if (!scope || !ids.length) return
    const release = retainStarViews(ids)
    const loading = new Set<string>()
    const pending = new Set<string>()
    let active = true
    const load = async (spaceId: string) => {
      if (loading.has(spaceId)) { pending.add(spaceId); return }
      loading.add(spaceId)
      try {
        const result = await api.getConversationCategories(spaceId, undefined, undefined, 'stars')
        if (!active || pending.has(spaceId)) return
        if (!result.success || !result.data || !('context' in result.data)) throw new Error('Missing pin revision')
        const { context, revision } = result.data
        current.set(spaceId, { context, revision })
        setVersions(new Map(current))
      } catch (error) {
        console.warn('[Tasks] Pin version unavailable', { spaceId, error })
      } finally {
        loading.delete(spaceId)
        if (active && pending.delete(spaceId)) void load(spaceId)
      }
    }
    const sync = (spaceId: string | undefined, recover: boolean) => {
      for (const id of ids) {
        if (spaceId && id !== spaceId) continue
        void load(id)
        if (recover) void refreshStarIndex(useChatStore, id)
      }
    }
    const unwatch = watchStarViews(sync)
    const offEvents = api.onConversationCategoriesChanged(event => {
      const { spaceId, context, delta, revision } = event
      if (!ids.includes(spaceId) || getCategories(spaceId).revision) return
      const seen = current.get(spaceId)
      if (seen?.revision === revision) return
      if (!context || !seen || context !== seen.context || seen.revision !== event.previousRevision || !delta || loading.has(spaceId)) {
        sync(spaceId, true)
        return
      }
      current.set(spaceId, { context, revision })
      setVersions(new Map(current))
      const action = delta.state
      if (action?.type === 'pin' && action.ref.kind === 'chat') {
        const { conversationId } = action.ref
        useChatStore.setState(state => starPatch(state, spaceId, conversationId, action.pinned, delta.updatedAt))
      }
    })
    for (const id of ids) {
      if (current.has(id)) continue
      void load(id)
      if (!getCategories(id).revision) void refreshStarIndex(useChatStore, id)
    }
    return () => { active = false; offEvents(); unwatch(); release() }
  }, [scope, spaces])

  return useCallback(async (item: TaskItem) => {
    if (!item.spaceId || !item.conversationId || item.appId) return
    const view = versions.get(item.spaceId)
    await useChatStore.getState().toggleStarConversation(item.spaceId, item.conversationId, !item.starred, view)
  }, [versions])
}

export interface TaskItemCounts {
  /** Needing the user: waiting, error, or an unseen completion. */
  continueCount: number
  runningCount: number
  /** Kept in the list with nothing pending. */
  pinnedCount: number
}

export function countTaskItems(items: TaskItem[]): TaskItemCounts {
  const counts: TaskItemCounts = { continueCount: 0, runningCount: 0, pinnedCount: 0 }
  for (const item of items) {
    switch (item.status) {
      case 'waiting':
      case 'error':
      case 'completed-unseen':
        counts.continueCount++
        break
      case 'running':
        counts.runningCount++
        break
      case 'idle':
        counts.pinnedCount++
        break
    }
  }
  return counts
}

/** Tasks in the panel, whatever their state. Pinned idle conversations are not tasks. */
export function useTaskCount(): number {
  const items = useTaskItems()
  return useMemo(() => items.filter(item => item.status !== 'idle').length, [items])
}
