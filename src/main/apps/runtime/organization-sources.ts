import { parseNativeChatKey } from '../../../shared/apps/im-keys'
import { categoryRowKey, type CategoryRef } from '../../../shared/types/conversation-categories'
import { LOCAL_SESSION_CHANNEL, NATIVE_DEFAULT_CHAT_ID, NATIVE_SESSION_CHANNEL } from '../../../shared/types/im-channel'
import { getAppManager, onAppLocationChanged } from '../manager'
import { getTeamStore, onJoinedOfficePurged, onTeamDissolved } from '../team'
import { onNativeChatDeleted } from './app-chat'
import { getImSessionRegistry } from './im-session-registry'
import { onTeamDecisionAdded, type ActivityStore } from './store'

type AppRef = Extract<CategoryRef, { kind: 'app' }>
type TaskRef = Extract<CategoryRef, { kind: 'team' }>
type Access = 'visible' | 'waiting' | 'unavailable' | 'denied'
type Decisions = Pick<ActivityStore, 'pendingTeamTasks'> | null

export function inspectSources(spaceId: string, refs: CategoryRef[], activity: Decisions): Map<string, Access> {
  const result = new Map<string, Access>()
  const apps = refs.filter((ref): ref is AppRef => ref.kind === 'app')
  const tasks = refs.filter((ref): ref is TaskRef => ref.kind === 'team')
  if (!apps.length && !tasks.length) return result
  const manager = getAppManager()
  if (apps.length) {
    const registry = getImSessionRegistry()
    const installed = new Set(manager && registry
      ? manager.listInstalledPeople(spaceId, [...new Set(apps.map(ref => ref.appId))]) : [])
    for (const ref of apps) {
      const key = categoryRowKey(ref)
      const parsed = parseNativeChatKey(ref.conversationId)
      if (!parsed || parsed.appId !== ref.appId || result.get(key) === 'denied') {
        result.set(key, 'denied')
      } else if (!manager || !registry) {
        result.set(key, 'unavailable')
      } else {
        const record = installed.has(ref.appId) && (parsed.kind === 'default'
          ? registry.findSession(ref.appId, NATIVE_SESSION_CHANNEL, NATIVE_DEFAULT_CHAT_ID)
          : registry.findSession(ref.appId, LOCAL_SESSION_CHANNEL, parsed.chatId))
        result.set(key, record ? 'visible' : 'denied')
      }
    }
  }
  if (tasks.length) {
    const store = getTeamStore()
    for (const ref of tasks) result.set(categoryRowKey(ref), !store || !activity || !manager ? 'unavailable' : 'denied')
    if (store && activity && manager) {
      const appIds = manager.listAppLocations(spaceId).map(app => app.id)
      for (const { teamId, epochId, waitingForMe } of store.inspectNativeTasks(spaceId, appIds, tasks, activity.pendingTeamTasks())) {
        result.set(categoryRowKey({ kind: 'team', teamId, epochId }), waitingForMe ? 'waiting' : 'visible')
      }
    }
  }
  return result
}

export function taskWindows(spaceId: string, ownerId: string, limits: Record<string, number>, activity: Decisions, since?: number) {
  const store = getTeamStore()
  const manager = getAppManager()
  const counts: Record<string, number> = Object.create(null)
  const refs = new Map<string, TaskRef>()
  if (store && manager && activity) {
    const appIds = manager.listAppLocations(spaceId).map(app => app.id)
    for (const row of store.listOrganizationTaskWindows(spaceId, ownerId, appIds, activity.pendingTeamTasks(), limits, since)) {
      counts[row.bucket] = row.total
      if (row.includeRef) refs.set(row.epochId, { kind: 'team', teamId: row.teamId, epochId: row.epochId })
    }
  }
  return { refs: [...refs.values()], counts, unavailable: !store || !manager || !activity }
}

export function pendingTasks(activity: Decisions): TaskRef[] {
  const tasks = new Map<string, TaskRef>()
  for (const { teamId, epochId } of activity?.pendingTeamTasks() ?? []) {
    const ref: TaskRef = { kind: 'team', teamId, epochId }
    tasks.set(categoryRowKey(ref), ref)
  }
  return [...tasks.values()]
}

export function watchOrganizationSources(listener: {
  waiting(ref: TaskRef): void
  deleted(ref: AppRef): void
  removed(kind: 'app' | 'team', sourceId: string): void
  changed(kind: 'app' | 'team', sourceId: string): void
}): () => void {
  const offNative = onNativeChatDeleted(conversationId => {
    const parsed = parseNativeChatKey(conversationId)
    if (parsed) listener.deleted({ kind: 'app', appId: parsed.appId, conversationId })
    else console.warn('[Organization] Deleted session lacked a native conversation key')
  })
  const subscriptions = [
    onAppLocationChanged(({ appId, deleted }) => deleted ? listener.removed('app', appId) : listener.changed('app', appId)),
    onTeamDecisionAdded(task => listener.waiting({ kind: 'team', ...task })),
    onTeamDissolved(teamId => listener.removed('team', teamId)),
    onJoinedOfficePurged(teamId => listener.changed('team', teamId)),
  ]
  return () => {
    offNative()
    for (const subscription of subscriptions) subscription.dispose()
  }
}
