import type { SidebarCandidate } from '../../stores/sidebar-candidates.store'
import { CATEGORY_PEEK } from '../../stores/category-changes'
import type { CategoryState, Category } from '../../stores/conversation-categories.store'
import { categoryRowKey } from '../../stores/conversation-categories.store'
import type { TeamGroup, TeamListRow } from '../../hooks/useTeamConversationRows'
import type { AppChatConversationRow } from '../../hooks/useAppChatConversationRows'
import type { ConversationMeta, TaskStatus } from '../../types'
import { attentionFirst, attentionRank, headingStatus, peek } from './conversation-list-model'

export { CATEGORY_PEEK }
export type MemberRow =
  | { type: 'item'; key: string; conversation: ConversationMeta }
  | { type: 'dh-item'; key: string; row: AppChatConversationRow; standalone: boolean }
  | Extract<TeamListRow, { type: 'team-item' }>
export type CategoryLine = MemberRow
  | { type: 'category-header'; key: string; group: Category; open: boolean; attention?: TaskStatus }
  | { type: 'category-empty'; key: string; groupId: string; assigned: boolean }
  | { type: 'category-more'; key: string; groupId?: string; rest: number; urgent?: string; needs?: number }

export interface SourceConversations {
  pinned: SidebarCandidate[]
  filed: SidebarCandidate[]
}

export function indexCategoryItems(byKey: ReadonlyMap<string, SidebarCandidate>) {
  const bySource = new Map<string, SourceConversations>()
  const hiddenByTeam = new Map<string, SidebarCandidate[]>()
  for (const item of byKey.values()) {
    if (item.hidden) {
      if (item.teamId) {
        const tasks = hiddenByTeam.get(item.teamId)
        if (tasks) tasks.push(item)
        else hiddenByTeam.set(item.teamId, [item])
      }
      continue
    }
    if (!item.pinned && !item.categoryId) continue
    const source = item.teamId ? `team:${item.teamId}` : item.appId ? `dh:${item.appId}` : undefined
    if (!source) continue
    let group = bySource.get(source)
    if (!group) {
      group = { pinned: [], filed: [] }
      bySource.set(source, group)
    }
    if (item.pinned) group.pinned.push(item)
    else group.filed.push(item)
  }
  return { byKey, bySource, hiddenByTeam }
}

export function splitCategories(state: CategoryState, chats: ConversationMeta[], apps: AppChatConversationRow[], teams: TeamGroup[]) {
  const members = new Map<string, MemberRow[]>()
  const counts = new Map<string, number>()
  const assigned = (key: string) => state.byRow[key]?.categoryId
  if (!state.groups.length) return { chats, teams, members, counts, assigned }
  for (const group of state.groups) members.set(group.id, [])
  for (const { categoryId } of Object.values(state.byRow)) counts.set(categoryId, (counts.get(categoryId) ?? 0) + 1)
  const sources = chats.filter(conversation => {
    const key = conversation.id, list = members.get(assigned(key))
    if (conversation.starred || !list) return true
    list.push({ type: 'item', key, conversation })
    return false
  })
  for (const row of apps) {
    if (row.starred) continue
    const list = members.get(assigned(row.id))
    if (!list) continue
    list.push({ type: 'dh-item', key: row.id, row, standalone: true })
  }
  const remaining = teams.map(group => {
    const tasks = group.tasks.filter(task => {
      const key = categoryRowKey({ kind: 'team', teamId: group.teamId, epochId: task.epochId })
      const list = members.get(assigned(key))
      if (!list) return true
      list.push({ type: 'team-item', key, task, standalone: true, starred: false, avatar: group.avatar })
      return false
    })
    return { ...group, tasks }
  })
  const time = (row: MemberRow) => row.type === 'item' ? Date.parse(row.conversation.updatedAt) || 0 : row.type === 'dh-item' ? row.row.updatedAt : row.task.lastActivityAt
  for (const list of members.values()) list.sort((a, b) => time(b) - time(a) || a.key.localeCompare(b.key))
  return { chats: sources, teams: remaining, members, counts, assigned }
}

export function categoryLines(state: CategoryState, split: ReturnType<typeof splitCategories>, auto: string | undefined,
  selected: string | undefined, status: (key: string) => TaskStatus, rank: (key: string) => number | undefined) {
  const rows: CategoryLine[] = []
  const all = state.showAll || (!!auto && state.groups.findIndex(g => g.id === auto) >= CATEGORY_PEEK)
  const urgent: MemberRow[] = []
  for (const [index, group] of state.groups.entries()) {
    const list = split.members.get(group.id) ?? []
    if (index >= CATEGORY_PEEK && !all) {
      for (const row of list) if (attentionRank(status(row.key)) !== undefined) urgent.push(row)
      continue
    }
    const open = auto === group.id || (state.open[group.id] ?? true)
    rows.push({ type: 'category-header', key: `category:${group.id}`, group, open, attention: open ? undefined : headingStatus(list.map(row => status(row.key))) })
    if (!open) continue
    if (!list.length) rows.push({ type: 'category-empty', key: `category-empty:${group.id}`, groupId: group.id, assigned: split.counts.has(group.id) })
    const showing = peek(attentionFirst(list, row => rank(row.key)), state.shown[group.id], row => row.key === selected)
    for (const row of showing.visible) rows.push(row.type === 'team-item' ? { ...row, status: status(row.key) } : row)
    const total = state.window?.counts[`category:${group.id}`] ?? list.length
    const rest = Math.max(showing.rest, total - showing.visible.length)
    if (rest || showing.expanded) rows.push({ type: 'category-more', key: `category-more:${group.id}`, groupId: group.id, rest })
  }
  if (state.groups.length > CATEGORY_PEEK) rows.push({ type: 'category-more', key: 'category:overflow', rest: all ? 0 : state.groups.length - CATEGORY_PEEK,
    needs: urgent.length, urgent: attentionFirst(urgent, row => attentionRank(status(row.key)))[0]?.key })
  return rows
}
