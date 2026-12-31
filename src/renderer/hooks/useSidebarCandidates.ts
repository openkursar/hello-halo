import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import type { NativeTeamTask, TeamUpdatedEvent } from '../../shared/apps/team-types'
import { teamOrganization } from '../stores/team-chat-hidden.store'
import { useCategoryLookups } from './useCategoryWindow'
import type { CategoryRef } from '../../shared/types/conversation-categories'
import { appChatSessionLabel } from '../components/chat/conversation-row-format'
import { useTranslation } from '../i18n'
import { useChatStore } from '../stores/chat.store'
import { useCategories, useCategoryScope, type CategoryState } from '../stores/conversation-categories.store'
import type { SidebarCandidate, SidebarSnapshot } from '../stores/sidebar-candidates.store'
import { teamTaskKey } from '../stores/team-chat-pins.store'
import type { ConversationMeta } from '../types'
import { teamTaskTitle } from '../utils/team-task-title'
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
      key, title: teamTaskTitle(task, task.teamName, t), source: task.teamName, lastActivityAt: task.lastActivityAt,
      teamId: task.teamId, epochId: task.epochId, targetSpaceId: task.elsewhere?.[0]?.spaceId,
      pinned: pinned.has(key), hidden: !!team.hidden[key],
    })
  }
  return items
}

export function buildSidebarCandidates(...args: Parameters<typeof buildSidebarIndex>): SidebarCandidate[] {
  return [...buildSidebarIndex(...args).values()]
}

interface SourcePage {
  scope: string
  spaceId: string
  tasks: NativeTeamTask[]
  loading: boolean
  more?: () => void
}

export function useSourceCandidates(base?: SidebarSnapshot, query = '', retained?: ReadonlySet<string>) {
  const spaceId = base?.spaceId
  const { t } = useTranslation()
  const categories = useCategories(spaceId ?? '')
  const scope = useCategoryScope()
  const windowed = !!spaceId && !!categories.window
  const chats = useChatStore(state => windowed ? state.spaceStates.get(spaceId!)?.conversations : undefined)
  const apps = useAppChatConversationRows(spaceId ?? null, { enabled: windowed, states: categories.states })
  const [depth, setDepth] = useState(80)
  useEffect(() => setDepth(80), [spaceId, scope, query])
  const index = useMemo(() => windowed ? buildSidebarIndex(chats ?? [], apps,
    { tasks: [], hidden: {}, pins: [], pageKeys: new Set() }, categories, t) : undefined, [windowed, chats, apps, categories, t])
  const native = useMemo(() => {
    const rows = new Map<string, SidebarCandidate>()
    const needle = query.trim().toLowerCase()
    const all = !needle || categories.groups.some(group => group.name.toLowerCase().includes(needle))
    let more = false
    for (const row of index?.values() ?? []) {
      if (!all && !row.title.toLowerCase().includes(needle) && !row.source.toLowerCase().includes(needle)) continue
      if (rows.size === depth) { more = true; break }
      rows.set(row.key, row)
    }
    for (const key of retained ?? []) {
      const row = index?.get(key)
      if (row) rows.set(key, row)
    }
    return { rows: [...rows.values()], more }
  }, [index, query, categories.groups, depth, retained])
  const [page, setPage] = useState<SourcePage>()
  useEffect(() => {
    if (!spaceId) { setPage(undefined); return }
    let disposed = false
    let loading = false
    let tasks: NativeTeamTask[] = []
    let cursor: string | undefined
    const changedDuringRead = new Set<string>()
    const off = api.onTeamUpdated(data => {
      const event = data as TeamUpdatedEvent
      if (!event.removed && !event.changed?.includes('members')) return
      if (loading) changedDuringRead.add(event.teamId)
      const kept = tasks.filter(task => task.teamId !== event.teamId)
      if (kept.length === tasks.length) return
      tasks = kept
      setPage(current => current && { ...current, tasks: kept })
    })
    const load = async () => {
      if (disposed || loading) return
      loading = true
      changedDuringRead.clear()
      setPage({ spaceId, scope, tasks, loading })
      try {
        const result = await api.teamListNativeTasks({ spaceId, scope: 'mine', sidebar: true, sidebarCandidates: true, limit: 50, cursor })
        if (disposed) return
        if (!result.success || !result.data) throw new Error(result.error || 'Source tasks unavailable')
        tasks = tasks.concat(result.data.items.filter(task => task.spaceId === spaceId && !changedDuringRead.has(task.teamId)))
        cursor = result.data.nextCursor ?? undefined
        setPage({ spaceId, scope, tasks, loading: false, more: cursor ? load : undefined })
      } catch (error) {
        if (disposed) return
        console.warn('[SidebarCandidates] Source page failed', { spaceId }, error)
        setPage({ spaceId, scope, tasks, loading: false, more: load })
      } finally {
        loading = false
      }
    }
    void load()
    return () => { disposed = true; off() }
  }, [spaceId, scope])
  const current = page?.spaceId === spaceId && page?.scope === scope ? page : undefined
  const refs = useMemo(() => {
    const rows: CategoryRef[] = native.rows.map(row => row.appId ? { kind: 'app', appId: row.appId, conversationId: row.key } : { kind: 'chat', conversationId: row.key })
    for (const { teamId, epochId } of current?.tasks ?? []) rows.push({ kind: 'team', teamId, epochId })
    return rows
  }, [native, depth, current?.tasks])
  const lookup = useCategoryLookups(spaceId ?? '', categories, refs)
  const extra = useMemo(() => {
    const rows = buildSidebarIndex([], [], {
      tasks: current?.tasks ?? [], ...teamOrganization(lookup.categories.states),
      pageKeys: new Set(current?.tasks.map(task => teamTaskKey(task.teamId, task.epochId))),
    }, lookup.categories, t)
    if (lookup.known) {
      for (const key of rows.keys()) if (!lookup.known.has(key)) rows.delete(key)
      const names = new Map(categories.groups.map(group => [group.id, group.name]))
      for (const row of native.rows) {
        if (!lookup.known.has(row.key)) continue
        const categoryId = lookup.categories.byRow[row.key]?.categoryId
        rows.set(row.key, { ...row, categoryId, categoryName: categoryId && names.get(categoryId) })
      }
    }
    return rows
  }, [current?.tasks, lookup.categories, lookup.known, categories.groups, native, depth, t])
  const snapshot = useMemo(() => {
    if (!base || !extra) return base
    const items = new Map(base.items.map(item => [item.key, item]))
    for (const [key, item] of extra) if (!items.has(key)) items.set(key, item)
    const more = current?.more
    return { spaceId: base.spaceId, items: [...items.values()], more: more || native.more ? () => {
      base.more?.()
      more?.()
      if (native.more) setDepth(value => value + 80)
    } : base.more }
  }, [base, extra, current?.more, native.more])
  return { snapshot, extra, loading: (!!spaceId && (!current || current.loading)) || lookup.loading, retry: lookup.retry }
}

/** Only mounted for a live query when this workspace has no sidebar. */
export function useSearchSidebarSnapshot(spaceId: string): SidebarSnapshot {
  const { t } = useTranslation()
  const conversations = useChatStore(state => state.spaceStates.get(spaceId)?.conversations)
  const categories = useCategories(spaceId)
  const requested = useMemo(() => Object.values(categories.byRow).flatMap(({ ref }) =>
    ref.kind === 'team' ? [ref] : []), [categories.byRow])
  const apps = useAppChatConversationRows(spaceId, { states: categories.states })
  const team = useTeamConversationRows(spaceId, true, requested)
  return useMemo(() => ({
    spaceId,
    items: buildSidebarCandidates(categories.window ? [] : conversations ?? [], categories.window ? [] : apps, team, team.categories ?? categories, t),
    more: team.cursor ? team.loadMore : undefined,
  }), [spaceId, conversations, apps, team, categories, t])
}
