import { useMemo } from 'react'
import { useChatStore, usePulseItems } from '@/stores/chat.store'
import { useAppsStore } from '@/stores/apps.store'
import { useSpaceNameResolver } from '@/stores/space.store'
import { useTlonStore } from '@/stores/tlon.store'
import { useTranslation } from '@/i18n'
import { visibleDigitalHumans } from '@/utils/people-model'
import type { SidebarSnapshot } from '../../stores/sidebar-candidates.store'
import type { ConversationMeta } from '../../types'

export type QuickJumpItem = {
  key: string
  title: string
  meta: string
  searchTerms: string[]
} & (
  | { target: 'chat'; type: 'conv' | 'task'; spaceId: string; conversationId: string }
  | { target: 'app'; type: 'conv' | 'task'; spaceId: string; conversationId: string; appId: string; uninstalled?: boolean }
  | { target: 'team'; type: 'task'; spaceId: string; rowKey: string; teamId: string; epochId: string; teamName: string; hidden: boolean; listSpaceId: string }
  | { target: 'agent'; type: 'agent'; appId: string }
  | { target: 'kb'; type: 'kb'; kbId: string }
)
export type QuickJumpType = QuickJumpItem['type']

export function matchQuickJumps(items: QuickJumpItem[], query: string): QuickJumpItem[] {
  const q = query.trim().toLowerCase()
  return q ? items.filter(item => item.searchTerms.some(term => term.toLowerCase().includes(q))) : []
}

// A live turn can advance a timestamp without moving its row in the index.
function recentChats(chats: readonly ConversationMeta[]) {
  const recent: ConversationMeta[] = []
  for (const chat of chats) {
    if (recent.length === 5 && recent[4].updatedAt >= chat.updatedAt) continue
    const index = recent.findIndex(other => other.updatedAt < chat.updatedAt)
    recent.splice(index < 0 ? recent.length : index, 0, chat)
    if (recent.length > 5) recent.pop()
  }
  return recent
}

export function useQuickJumpCandidates(snapshot?: SidebarSnapshot, mode: 'all' | 'recent' | 'none' = 'all'): QuickJumpItem[] {
  const { t } = useTranslation()
  const currentSpaceId = useChatStore(state => state.currentSpaceId)
  const conversations = useChatStore(state => state.spaceStates.get(currentSpaceId ?? '')?.conversations)
  const pulseItems = usePulseItems()
  const spaceName = useSpaceNameResolver()
  const apps = useAppsStore(state => state.apps)
  const kbs = useTlonStore(state => state.kbs)

  return useMemo(() => {
    const items: QuickJumpItem[] = []
    if (mode === 'none') return items
    const sidebar = snapshot?.spaceId === currentSpaceId ? snapshot.items : undefined
    const currentName = currentSpaceId ? spaceName(currentSpaceId) : ''
    const listed = new Set<string>()
    if (currentSpaceId && (mode === 'recent' || !sidebar)) {
      const chats = conversations ?? []
      for (const c of mode === 'recent' ? recentChats(chats) : chats) {
        listed.add(c.id)
        items.push({
          target: 'chat', type: 'conv', key: `conv:${c.id}`, title: c.title, meta: currentName,
          searchTerms: [c.title], conversationId: c.id, spaceId: currentSpaceId,
        })
      }
    }
    if (mode === 'recent') return items

    if (currentSpaceId && sidebar) {
      for (const row of sidebar) {
        if (listed.has(row.key)) continue
        listed.add(row.key)
        const spaceId = row.targetSpaceId ?? currentSpaceId
        const name = spaceId === currentSpaceId ? currentName : spaceName(spaceId)
        const meta = [row.appId || row.teamId ? row.source : '', row.categoryName, name].filter(Boolean).join(' · ')
        const searchTerms = [row.title, row.source]
        if (row.categoryName) searchTerms.push(row.categoryName)
        const base = { key: `conv:${row.key}`, title: row.title, meta, searchTerms, spaceId }
        if (row.teamId && row.epochId) {
          items.push({
            ...base, type: 'task', target: 'team', rowKey: row.key, teamId: row.teamId, epochId: row.epochId,
            teamName: row.source, hidden: row.hidden, listSpaceId: currentSpaceId,
          })
        } else if (row.appId) {
          items.push({ ...base, type: 'conv', target: 'app', conversationId: row.key, appId: row.appId, uninstalled: row.uninstalled })
        } else {
          items.push({ ...base, type: 'conv', target: 'chat', conversationId: row.key })
        }
      }
    }

    const people = visibleDigitalHumans(apps)
    const peopleById = new Map(people.map(app => [app.id, app]))
    for (const p of pulseItems) {
      // Pulse covers other spaces too. A live digital-human session can have
      // neither title nor workspace until it is paired with its app.
      if (listed.has(p.conversationId)) continue
      const app = p.appId ? peopleById.get(p.appId) : undefined
      if (p.appId && !app) continue
      const spaceId = app?.spaceId ?? (p.spaceId || currentSpaceId)
      if (!spaceId) continue
      const title = p.title || app?.spec.name
      if (!title) continue
      const base = {
        key: `task:${p.conversationId}`, title, meta: spaceName(spaceId), spaceId,
        conversationId: p.conversationId, searchTerms: app ? [title, app.spec.name] : [title],
      }
      items.push(app
        ? { ...base, type: 'task', target: 'app', appId: app.id, uninstalled: app.status === 'uninstalled' }
        : { ...base, type: 'task', target: 'chat' })
    }

    for (const a of people) {
      items.push({
        type: 'agent', target: 'agent', key: `agent:${a.id}`, title: a.spec.name,
        meta: t('Digital Human'), appId: a.id, searchTerms: [a.spec.name],
      })
    }
    for (const k of kbs) {
      items.push({
        type: 'kb', target: 'kb', key: `kb:${k.id}`, title: k.name,
        meta: k.description || t('Knowledge Base'), kbId: k.id, searchTerms: [k.name],
      })
    }
    return items
  }, [mode, snapshot, currentSpaceId, conversations, pulseItems, spaceName, apps, kbs, t])
}
