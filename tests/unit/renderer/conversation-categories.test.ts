import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  categoryScope, categoryStorageKey, EMPTY_CATEGORIES, loadCategories, saveCategoryView, subscribeCategoryStars,
  getCategories, refreshCategories, saveCategories, setCategoryScope, setCategoryWindow, readCategoryRefs, type CategoryRef,
} from '../../../src/renderer/stores/conversation-categories.store'
import { applyCategoryDelta, planMove } from '../../../src/renderer/stores/category-changes'
import { categoryLines, indexCategoryItems, splitCategories } from '../../../src/renderer/components/chat/conversation-category-model'
import { buildTeamGroups, type NativeTeamTask } from '../../../src/renderer/hooks/useTeamConversationRows'
import type { AppChatConversationRow } from '../../../src/renderer/hooks/useAppChatConversationRows'
import type { ConversationMeta, TaskStatus } from '../../../src/renderer/types'

const remote = vi.hoisted(() => ({ getConversationCategories: vi.fn(), saveConversationCategories: vi.fn() }))
vi.mock('../../../src/renderer/api', () => ({ api: remote }))
const refs: CategoryRef[] = [
  { kind: 'chat', conversationId: 'note' },
  { kind: 'app', appId: 'dev', conversationId: 'app-chat:dev:local:direct:a' },
  { kind: 'team', teamId: 'crew', epochId: 'old' },
]
const base = applyCategoryDelta(EMPTY_CATEGORIES, planMove(EMPTY_CATEGORIES, refs, 'jan', ' January ').patch)!
const group = applyCategoryDelta(base, planMove(base, [], 'feb', 'February').patch)!
const storage = new Map<string, string>()
beforeEach(() => {
  storage.clear()
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (key: string) => storage.delete(key) })
  setCategoryScope('first')
})
afterEach(() => { setCategoryScope(''); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('shared sidebar categories', () => {
  beforeEach(() => {
    remote.getConversationCategories.mockReset().mockResolvedValue({ success: true, data: { ...group, context: 'first', preferenceKey: 'view', revision: 'first' } })
    remote.saveConversationCategories.mockReset().mockImplementation(async (spaceId, _owner, previousRevision, delta) => ({ success: true, data: { spaceId, previousRevision, revision: 'second', delta } }))
  })
  it('reads only the requested depth and rejects late lookup results after a revision change', async () => {
    const first = { ...group, context: 'first', preferenceKey: 'view', revision: 'first', window: { keys: ['note'], counts: { 'category:jan': 10000 } } }
    remote.getConversationCategories.mockResolvedValueOnce({ success: true, data: first })
    await loadCategories('a')
    expect(remote.getConversationCategories).toHaveBeenCalledTimes(1)
    const next = { ...first, window: { ...first.window, keys: ['note', 'second'] } }
    remote.getConversationCategories.mockResolvedValueOnce({ success: true, data: next })
    const demand = { limits: { 'category:jan': 20 }, refs: [] }
    setCategoryWindow('a', demand, 'expanded')
    await vi.waitFor(() => expect(getCategories('a').window?.keys).toEqual(['note', 'second']))
    expect(remote.getConversationCategories).toHaveBeenLastCalledWith('a', 'first', undefined, demand)
    let finish!: (value: unknown) => void
    remote.getConversationCategories.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const late = readCategoryRefs('a', 'first', refs)
    remote.getConversationCategories.mockResolvedValueOnce({ success: true, data: { ...next, revision: 'updated' } })
    refreshCategories({ spaceId: 'a', context: 'first', previousRevision: 'first', revision: 'updated', delta: { moves: [{ ref: refs[0], categoryId: null }] } })
    await vi.waitFor(() => expect(getCategories('a').revision).toBe('updated'))
    finish({ success: true, data: first })
    expect(await late).toBeUndefined()
  })
  describe('windowed star synchronization', () => {
    const first = { ...group, context: 'first', preferenceKey: 'view', revision: 'first', window: { keys: ['note'], counts: { 'category:jan': 10000 } } }
    const pin = { spaceId: 'a', context: 'first', previousRevision: 'first', revision: 'second', delta: { state: { type: 'pin' as const, ref: refs[0], pinned: true }, updatedAt: 'now' } }
    const star = vi.fn()
    const gap = vi.fn()
    beforeEach(() => {
      remote.getConversationCategories.mockResolvedValueOnce({ success: true, data: first })
      return subscribeCategoryStars(star.mockClear(), gap.mockClear())
    })
    it('follows moves and stars while a window read is in flight without reloading the chat index', async () => {
      await loadCategories('a')
      const demand = { limits: { 'category:jan': 20 }, refs: [] }
      remote.getConversationCategories.mockResolvedValueOnce({ success: true, data: first })
        .mockResolvedValueOnce({ success: true, data: { ...first, revision: 'fourth' } })
      setCategoryWindow('a', demand, 'expanded')
      refreshCategories(pin)
      refreshCategories({ ...pin, previousRevision: 'second', revision: 'third', delta: { moves: [{ ref: refs[1], categoryId: null }] } })
      refreshCategories({ ...pin, previousRevision: 'third', revision: 'fourth', delta: { state: { ...pin.delta.state, pinned: false } } })
      expect(getCategories('a').revision).toBe('first')
      await vi.waitFor(() => expect(getCategories('a').revision).toBe('fourth'))
      expect(star.mock.calls).toEqual([['a', 'note', true, 'now'], ['a', 'note', false, undefined]])
      expect(gap).not.toHaveBeenCalled()
      expect(remote.getConversationCategories).toHaveBeenCalledTimes(3)
      expect(remote.getConversationCategories).toHaveBeenLastCalledWith('a', 'first', undefined, demand)
    })
    it('consumes a broadcast once even if another edit overtakes its write response', async () => {
      await loadCategories('a')
      remote.getConversationCategories.mockResolvedValueOnce({ success: true, data: { ...first, revision: 'third' } })
      remote.saveConversationCategories.mockResolvedValueOnce({ success: true, data: pin })
      const writing = saveCategories('a', categoryScope(), pin.delta, 'first')
      refreshCategories(pin)
      refreshCategories({ ...pin, previousRevision: 'second', revision: 'third', delta: { moves: [{ ref: refs[0], categoryId: null }] } })
      await writing
      await vi.waitFor(() => expect(getCategories('a').revision).toBe('third'))
      expect(star).toHaveBeenCalledTimes(1)
      expect(gap).not.toHaveBeenCalled()
      expect(remote.getConversationCategories).toHaveBeenCalledTimes(2)
    })
    it('recovers a missed revision even while a window refresh is pending', async () => {
      await loadCategories('a')
      remote.getConversationCategories.mockResolvedValueOnce({ success: true, data: { ...first, revision: 'second' } })
        .mockResolvedValueOnce({ success: true, data: { ...first, revision: 'fourth' } })
      refreshCategories(pin)
      refreshCategories({ ...pin, previousRevision: 'third', revision: 'fourth' })
      await vi.waitFor(() => expect(getCategories('a').revision).toBe('fourth'))
      expect(star).toHaveBeenCalledTimes(1)
      expect(gap.mock.calls).toEqual([['a']])
    })
    it('recovers a star that arrives before the first snapshot establishes continuity', async () => {
      const loading = loadCategories('a')
      remote.getConversationCategories.mockResolvedValueOnce({ success: true, data: { ...first, revision: 'second' } })
      refreshCategories(pin)
      await loading
      await vi.waitFor(() => expect(getCategories('a').revision).toBe('second'))
      expect(star).not.toHaveBeenCalled()
      expect(gap.mock.calls).toEqual([['a']])
    })
  })
  it('keeps folds local and sends only the moved row', async () => {
    await loadCategories('a')
    saveCategoryView('a', { ...getCategories('a'), open: { jan: false } })
    expect(JSON.parse(storage.get(`${categoryStorageKey('a')}:view`)!)).toEqual({ open: { jan: false }, shown: {}, showAll: false })
    expect(remote.saveConversationCategories).not.toHaveBeenCalled()
    const current = getCategories('a')
    const move = planMove(current, [refs[0]], 'feb')!
    await saveCategories('a', categoryScope(), move.patch, current.revision)
    expect(getCategories('a').byRow.note.categoryId).toBe('feb')
    expect(remote.saveConversationCategories).toHaveBeenCalledWith('a', 'first', 'first', { moves: [{ ref: refs[0], expected: 'jan', categoryId: 'feb' }] })
    expect(getCategories('b')).toEqual(EMPTY_CATEGORIES)
  })
  it('discards late results after switching accounts', async () => {
    const pending = loadCategories('a')
    setCategoryScope('second')
    await pending
    expect(getCategories('a')).toEqual(EMPTY_CATEGORIES)
  })
  it('refreshes after a refused edit without publishing the rejected changes', async () => {
    await loadCategories('a')
    remote.saveConversationCategories.mockResolvedValueOnce({ success: false })
    remote.getConversationCategories.mockResolvedValueOnce({ success: true, data: { ...base, revision: 'remote' } })
    expect(await saveCategories('a', categoryScope(), { edit: { type: 'reorder', id: 'jan', targetId: 'feb' } }, 'first')).toBe(false)
    await vi.waitFor(() => expect(getCategories('a')).toMatchObject(base))
  })
})

describe('category membership', () => {
  it('applies reorders once, preserving memberships, and recovers a gap with one conditional read', async () => {
    remote.getConversationCategories.mockReset().mockResolvedValueOnce({ success: true, data: { ...group, context: 'first', preferenceKey: 'view', revision: 'first' } })
      .mockResolvedValueOnce({ success: true, data: { ...base, revision: 'fourth' } })
    await loadCategories('a')
    const event = { spaceId: 'a', context: 'first', previousRevision: 'first', revision: 'second', delta: { edit: { type: 'reorder' as const, id: 'jan', targetId: 'feb' } } }
    refreshCategories(event)
    refreshCategories(event)
    expect(getCategories('a').groups.map(g => g.id)).toEqual(['feb', 'jan'])
    expect(getCategories('a').byRow).toBe(group.byRow)
    expect(remote.getConversationCategories).toHaveBeenCalledTimes(1)
    refreshCategories({ ...event, previousRevision: 'third', revision: 'fourth' })
    await vi.waitFor(() => expect(getCategories('a')).toMatchObject(base))
    expect(remote.getConversationCategories).toHaveBeenLastCalledWith('a', 'first', 'second')
  })
  it('builds conditional reverse moves and applies only rows the server restored', () => {
    const batch = planMove(group, [...refs, refs[0]], 'mar', 'March')
    expect(batch.count).toBe(3)
    expect(batch.undo.moves).toEqual(refs.map(ref => ({ ref, expected: 'mar', categoryId: 'jan' })))
    const next = applyCategoryDelta(group, batch.patch)!
    expect(applyCategoryDelta(next, batch.undo)).toEqual(group)
    const moved = applyCategoryDelta(next, planMove(next, [refs[0]], 'feb').patch)!
    const undone = applyCategoryDelta(moved, { moves: batch.undo.moves!.slice(1), skipped: 1 })!
    expect(undone.byRow.note.categoryId).toBe('feb')
    expect(undone.byRow['app-chat:dev:local:direct:a'].categoryId).toBe('jan')
    expect(undone.groups[2].name).toBe('March')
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
    const hidden = splitCategories(group, [{ ...chats[0], starred: true }], apps, buildTeamGroups(tasks, [], ['team:crew:old'], { 'team:crew:old': { kind: 'team', teamId: 'crew', epochId: 'old' } }))
    expect(hidden.members.get('jan')?.map(row => row.type)).toEqual(['dh-item'])
    expect(hidden.teams[0].pinned).toHaveLength(0)
    expect(hidden.counts.get('jan')).toBe(3)
  })
  it('lists a pin once under its source with its category, without exposing hidden or ordinary rows', () => {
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
    const start = { ...EMPTY_CATEGORIES, groups, open: { g19: false } }
    const state = applyCategoryDelta(start, planMove(start, chats.map(chat => ({ kind: 'chat', conversationId: chat.id })), 'g19').patch)!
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
