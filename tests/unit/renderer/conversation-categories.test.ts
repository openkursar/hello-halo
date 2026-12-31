import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  categoryStorageKey, EMPTY_CATEGORIES, forgetCategoryRow, forgetCategorySpace, forgetCategoryTeam,
  getCategories, saveCategories, setCategoryScope, syncCategoryStorage, type CategoryRef,
} from '../../../src/renderer/stores/conversation-categories.store'
import { categoryEdit, categoryLines, indexCategoryItems, planMove, splitCategories } from '../../../src/renderer/components/chat/conversation-category-model'
import { buildTeamGroups, type NativeTeamTask } from '../../../src/renderer/hooks/useTeamConversationRows'
import type { AppChatConversationRow } from '../../../src/renderer/hooks/useAppChatConversationRows'
import type { ConversationMeta, TaskStatus } from '../../../src/renderer/types'

vi.mock('../../../src/renderer/api', () => ({ api: {} }))
const refs: CategoryRef[] = [
  { kind: 'chat', conversationId: 'note' },
  { kind: 'app', appId: 'dev', conversationId: 'app-chat:dev:local:direct:a' },
  { kind: 'team', teamId: 'crew', epochId: 'old' },
]
const base = planMove(EMPTY_CATEGORIES, refs, 'jan', ' January ')!.next
const group = planMove(base, [], 'feb', 'February')!.next
const storage = new Map<string, string>()
beforeEach(() => {
  storage.clear()
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (key: string) => storage.delete(key) })
  setCategoryScope('first')
})
afterEach(() => { setCategoryScope(''); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('local sidebar preferences', () => {
  it('restores the same profile and workspace, never a different one, and removes only confirmed entities', () => {
    expect(saveCategories('a', EMPTY_CATEGORIES, group)).toBe(true)
    expect(getCategories('b')).toEqual(EMPTY_CATEGORIES)
    setCategoryScope('second')
    expect(getCategories('a')).toEqual(EMPTY_CATEGORIES)
    expect(saveCategories('a', EMPTY_CATEGORIES, base)).toBe(true)
    setCategoryScope('first')
    expect(getCategories('a')).toEqual(group)
    forgetCategoryTeam('a', 'crew')
    forgetCategoryRow('a', 'note')
    expect(Object.keys(getCategories('a').byRow)).toEqual(['app-chat:dev:local:direct:a'])
    forgetCategorySpace('a')
    expect(getCategories('a')).toEqual(EMPTY_CATEGORIES)
    setCategoryScope('second')
    expect(getCategories('a')).toEqual(base)
    setCategoryScope('')
    expect(saveCategories('a', EMPTY_CATEGORIES, group)).toBe(false)
  })
  it('rejects a stale edit before the storage event, and reloads a subsequent remote change', () => {
    const key = categoryStorageKey('a')
    const first = getCategories('a')
    storage.set(key, JSON.stringify({ ...group, version: 1 }))
    expect(saveCategories('a', first, base)).toBe(false)
    expect(getCategories('a')).toEqual(group)
    storage.delete(key)
    syncCategoryStorage({ key } as StorageEvent)
    expect(getCategories('a')).toEqual(EMPTY_CATEGORIES)
  })
  it.each(['{', '{"version":2,"groups":[]}'])('does not replace unreadable or unsupported storage: %s', raw => {
    const key = categoryStorageKey('a')
    storage.set(key, raw)
    expect(saveCategories('a', getCategories('a'), group)).toBe(false)
    expect(storage.get(key)).toBe(raw)
  })
  it('keeps the last good view if a batch cannot be saved', () => {
    saveCategories('a', EMPTY_CATEGORIES, base)
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(saveCategories('a', base, group)).toBe(false)
    expect(getCategories('a')).toBe(base)
  })
})

describe('category membership', () => {
  it('validates normalized names, leaves references stable when reordering and detaches them on deletion', () => {
    expect(categoryEdit(group, 'feb', { name: ' Ｊanuary ' })).toBeNull()
    expect(planMove(group, [], 'x', '🌿'.repeat(41))).toBeNull()
    const three = planMove(group, [], 'mar', 'March')!.next
    const reordered = categoryEdit(three, 'jan', { targetId: 'mar' })!
    expect(reordered.groups.map(g => g.id)).toEqual(['feb', 'mar', 'jan'])
    expect(categoryEdit(reordered, 'jan', { targetId: 'feb' })).toEqual(three)
    expect(categoryEdit(reordered, 'jan', { targetId: 'missing' })).toBeNull()
    expect(reordered.byRow).toBe(three.byRow)
    expect(categoryEdit(reordered, 'jan', 'remove')!.byRow).toEqual({})
  })
  it('undo restores a batch without overwriting later changes, resurrecting a deleted row or deleting a renamed group', () => {
    const batch = planMove(group, [...refs, refs[0]], 'mar', 'March')!
    expect(batch.count).toBe(3)
    expect(batch.undo(batch.next)).toEqual(group)
    const moved = planMove(batch.next, [refs[0]], 'feb')!.next
    const renamed = categoryEdit(moved, 'mar', { name: 'Review' })!
    const { ['team:crew:old']: _removed, ...byRow } = renamed.byRow
    const undone = batch.undo({ ...renamed, byRow })
    expect(undone.byRow.note.categoryId).toBe('feb')
    expect(undone.byRow['team:crew:old']).toBeUndefined()
    expect(undone.byRow['app-chat:dev:local:direct:a'].categoryId).toBe('jan')
    expect(undone.groups[2].name).toBe('Review')
  })
  it('mixes visible sources by time once; pinning and hiding retain the association and leave the team entry', () => {
    const chats = [{ id: 'note', updatedAt: new Date(20).toISOString() }] as ConversationMeta[]
    const apps = [{ id: 'app-chat:dev:local:direct:a', appId: 'dev', updatedAt: 30 }] as AppChatConversationRow[]
    const tasks = [{ teamId: 'crew', teamName: 'Crew', epochId: 'old', lastActivityAt: 10 }] as NativeTeamTask[]
    const split = splitCategories(group, chats, apps, buildTeamGroups(tasks, [], []))
    expect(split.members.get('jan')?.map(row => row.type)).toEqual(['dh-item', 'item', 'team-item'])
    expect(split.chats).toEqual([])
    expect(split.teams[0].tasks).toEqual([])
    expect(split.members.get('jan')?.map(row => row.key)).toEqual([apps[0].id, 'note', 'team:crew:old'])
    const hidden = splitCategories(group, [{ ...chats[0], starred: true }], apps, buildTeamGroups(tasks, [], ['team:crew:old'], { 'team:crew:old': { waiting: false } }))
    expect(hidden.members.get('jan')?.map(row => row.type)).toEqual(['dh-item'])
    expect(hidden.teams[0].pinned).toHaveLength(0)
    expect(hidden.counts.get('jan')).toBe(3)
  })
  it('keeps a pin in its source menu once with its category, without exposing hidden or ordinary rows', () => {
    const team = { teamId: 'crew', source: 'Crew', title: 'Task', pinned: false, hidden: false }
    const filed = { ...team, key: 'team:crew:old', categoryId: 'jan', categoryName: 'January' }
    const both = { ...filed, key: 'team:crew:both', pinned: true }
    const hidden = { ...both, key: 'team:crew:hidden', hidden: true }
    const ordinary = { ...team, key: 'team:crew:ordinary' }
    const { bySource, byKey } = indexCategoryItems(new Map([filed, hidden, ordinary, both].map(item => [item.key, item])))
    expect(bySource.get('team:crew')).toEqual({ pinned: [both], filed: [filed] })
    expect(byKey.get(hidden.key)).toBe(hidden)
    const unpinned = { ...both, pinned: false }
    expect(indexCategoryItems(new Map([[unpinned.key, unpinned]])).bySource.get('team:crew')).toEqual({ pinned: [], filed: [unpinned] })
    expect(indexCategoryItems(new Map([[ordinary.key, ordinary], [hidden.key, hidden]])).bySource.size).toBe(0)
  })
  it('lists all pins without custom categories and separates a team and a digital human with the same id', () => {
    const chat = { key: 'note', source: 'Conversations', title: 'Notes', pinned: true, hidden: false }
    const task = { ...chat, key: 'team:crew:old', teamId: 'crew' }
    const app = { ...chat, key: 'app-chat:crew', appId: 'crew' }
    const second = { ...app, key: 'app-chat:crew:local:direct:a' }
    const { bySource } = indexCategoryItems(new Map([app, task, second, chat].map(item => [item.key, item])))
    expect(bySource.size).toBe(2)
    expect(bySource.get('dh:crew')).toEqual({ pinned: [app, second], filed: [] })
    expect(bySource.get('team:crew')).toEqual({ pinned: [task], filed: [] })
  })
  it('keeps five groups, counts actionable rows only and temporarily reveals a late selection beyond the inner peek', () => {
    const groups = Array.from({ length: 20 }, (_, i) => ({ id: `g${i}`, name: `Group ${i}` }))
    const chats = Array.from({ length: 23 }, (_, i) => ({ id: `c${i}`, updatedAt: new Date(100 - i).toISOString() })) as ConversationMeta[]
    const state = planMove({ ...EMPTY_CATEGORIES, groups, open: { g19: false } }, chats.map(chat => ({ kind: 'chat', conversationId: chat.id })), 'g19')!.next
    const split = splitCategories(state, chats, [], [])
    const status = (key: string): TaskStatus => key === 'c3' ? 'waiting' : key === 'c1' ? 'error' : 'generating'
    const lines = (auto?: string) => categoryLines(state, split, auto, 'c22', status, () => undefined)
    expect(lines().filter(row => row.type === 'category-header')).toHaveLength(5)
    expect(lines().at(-1)).toMatchObject({ rest: 15, urgent: 'c3', needs: 2 })
    expect(lines('g19').filter(row => row.type === 'item')).toHaveLength(10)
    expect(lines('g19').some(row => row.key === 'c22')).toBe(true)
    expect(state.open.g19).toBe(false)
    expect(state.showAll).toBe(false)
  })
})
