import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDatabaseManager, type DatabaseManager } from '../../../src/main/platform/store'
import { ConversationCategoryStore } from '../../../src/main/services/conversation-category-store'
import type { Category, CategoryPatch, CategoryRef } from '../../../src/shared/types/conversation-categories'

vi.mock('../../../src/main/foundation/config.service', () => ({ getHaloDir: vi.fn() }))

const first = { id: 'a', name: 'Work' }
const second = { id: 'b', name: 'Travel' }
const third = { id: 'c', name: 'Other' }
const chat: CategoryRef = { kind: 'chat', conversationId: 'chat' }
const app: CategoryRef = { kind: 'app', appId: 'bot', conversationId: 'app:bot:1' }
const team: CategoryRef = { kind: 'team', teamId: 'office', epochId: 'task' }
const create = (group: Category) => ({ type: 'create' as const, group })
const remove = ({ id, name }: Category, expectedCount = 0) => ({ type: 'remove' as const, id, expectedName: name, expectedCount })
const move = (ref: CategoryRef, expected: string | null, categoryId: string | null) => ({ ref, expected, categoryId })
const seed = { edit: create(first), moves: [chat, app, team].map(ref => move(ref, null, first.id)) }

describe('ConversationCategoryStore', () => {
  let manager: DatabaseManager
  let store: ConversationCategoryStore
  const apply = (patch: CategoryPatch) => store.apply('s', 'me', patch)
  const read = () => store.read('s', 'me')
  beforeEach(() => {
    manager = createDatabaseManager(':memory:')
    store = new ConversationCategoryStore(manager)
    apply(seed)
    apply({ edit: create(second) })
  })
  afterEach(() => manager.closeAll())

  it.each([1, 2])('discards prototype v%i categories once and preserves new hidden tasks on reopen', version => {
    const db = manager.getAppDatabase()
    db.exec(`
      DROP TABLE conversation_user_state;
      DROP TABLE conversation_category_members;
      DROP TABLE conversation_categories;
      DELETE FROM _migrations WHERE namespace = 'conversation_categories';
    `)
    const run = manager.runMigrations.bind(manager)
    const spy = vi.spyOn(manager, 'runMigrations').mockImplementationOnce((database, namespace, migrations) => {
      run(database, namespace, migrations.slice(0, version))
    })
    new ConversationCategoryStore(manager)
    spy.mockRestore()
    db.exec(`
      INSERT INTO conversation_categories VALUES ('s','me','a','Work',0${version === 2 ? ",'work'" : ''});
      INSERT INTO conversation_category_members VALUES
        ('s','me','a','chat','','chat'), ('s','me','a','app','bot','app:bot:1'), ('s','me','a','team','office','task');
    `)
    if (version === 2) db.exec(`
      DROP TABLE conversation_category_members;
      CREATE TABLE conversation_category_members (space_id TEXT, owner_id TEXT, row_key TEXT, category_id TEXT, app_id TEXT, team_id TEXT, epoch_id TEXT);
      INSERT INTO conversation_category_members VALUES ('s','me','chat','a',NULL,NULL,NULL);
    `)
    store = new ConversationCategoryStore(manager)
    expect(read()).toEqual({ groups: [], byRow: {} })
    apply(seed)
    apply({ state: { type: 'hide', ref: team } })
    store = new ConversationCategoryStore(manager)
    expect(read().states?.['team:office:task']).toMatchObject({ hidden: true, pinned: false })
    expect(() => apply({ edit: create({ id: 'new', name: ' ＷＯＲＫ ' }) })).toThrow(expect.objectContaining({ code: 'CATEGORY_DUPLICATE' }))
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(read().groups).toEqual([{ ...first, count: 3 }])
    expect(read().byRow).toEqual({
      chat: { ref: chat, categoryId: 'a' }, 'app:bot:1': { ref: app, categoryId: 'a' },
      'team:office:task': { ref: team, categoryId: 'a' }
    })
  })

  it('publishes only sanitized changes and checks name and count before cascading', () => {
    const group = { ...third, name: ' Other ', extra: true }
    const ref = { ...chat, extra: 'not for broadcast' }
    expect(apply({ edit: create(group), moves: [move(ref, 'a', 'c'), move(app, 'a', null)] })).toEqual({
      edit: create(third), moves: [{ ref: chat, categoryId: 'c' }, { ref: app, categoryId: null }]
    })
    expect(() => apply({ edit: remove(first, 3) })).toThrow()
    expect(() => apply({ edit: remove({ ...first, name: 'Old' }, 1) })).toThrow()
    expect(apply({ edit: remove(first, 1) })).toEqual({ edit: remove(first, 1) })
    expect(read()).toEqual({ groups: [{ ...second, count: 0 }, { ...third, count: 1 }], byRow: { chat: { ref: chat, categoryId: 'c' } } })
  })

  it('moves to the target index in either direction, updating only the affected range', () => {
    apply({ edit: create(third) })
    const changes = manager.getAppDatabase().prepare('SELECT total_changes()').pluck()
    const before = Number(changes.get())
    apply({ edit: { type: 'reorder', id: 'a', targetId: 'b' } })
    expect(Number(changes.get()) - before).toBe(2)
    expect(read().groups).toMatchObject([second, first, third])
    apply({ edit: { type: 'reorder', id: 'c', targetId: 'b' } })
    expect(read().groups).toMatchObject([third, second, first])
    expect(read().byRow.chat.categoryId).toBe('a')
  })

  it('rolls back an entire ordinary edit when a single precondition fails', () => {
    store.apply('s', 'other', { edit: create(third) })
    const before = read()
    for (const stale of [move(chat, 'a', 'c'), move(chat, 'b', null), move(chat, null, 'b')]) {
      expect(() => apply({ edit: create({ id: 'd', name: 'Draft' }), moves: [move(app, 'a', 'd'), stale] }))
        .toThrow(expect.objectContaining({ code: 'CATEGORY_CONFLICT' }))
      expect(read()).toEqual(before)
    }
  })

  it('undo skips a changed row and a deleted destination while restoring eligible rows', () => {
    apply({ edit: create(third), moves: [move(chat, 'a', 'c'), move(app, 'a', 'c'), move(team, 'a', 'c')] })
    apply({ moves: [move(app, 'c', 'a')] })
    apply({ edit: remove(second) })
    expect(apply({ undo: true, edit: remove(third), moves: [move(chat, 'c', 'a'), move(app, 'c', null), move(team, 'c', 'b')] }))
      .toEqual({ skipped: 2, moves: [{ ref: chat, categoryId: 'a' }] })
    expect(read().groups).toMatchObject([first, third])
    expect(read().byRow['team:office:task'].categoryId).toBe('c')
    expect(read().byRow[app.conversationId].categoryId).toBe('a')
  })

  it('undo removes only an empty category still bearing its original name', () => {
    apply({ edit: create(third), moves: [move(chat, 'a', 'c')] })
    expect(apply({ undo: true, edit: remove(third), moves: [move(chat, 'c', 'a')] }).edit).toEqual(remove(third))
    apply({ edit: create(third), moves: [move(chat, 'a', 'c')] })
    apply({ edit: { type: 'rename', id: 'c', expectedName: 'Other', name: 'Renamed' } })
    expect(apply({ undo: true, edit: remove(third), moves: [move(chat, 'c', 'a')] }).edit).toBeUndefined()
    expect(read().groups.at(-1)?.name).toBe('Renamed')
  })

  it('validates Unicode names, stale renames and malformed patches without losing data', () => {
    const name = '🌎'.repeat(40)
    apply({ edit: { type: 'rename', id: 'b', expectedName: second.name, name: ` ${name} ` } })
    const before = read()
    expect(before.groups[1].name).toBe(name)
    const invalid: unknown[] = [
      { edit: { type: 'rename', id: 'b', expectedName: name, name: ' ＷＯＲＫ ' } },
      { edit: { type: 'rename', id: 'b', expectedName: second.name, name: 'Stale' } },
      { edit: create({ id: 'c', name: name + 'x' }) }, { edit: create({ id: 'c', name: ' ' }) },
      { edit: create({ id: 'a', name: 'Duplicate' }) }, { edit: null }, { moves: 'bad' },
      { moves: [{ ref: { kind: 'app', conversationId: 'chat' }, expected: 'a', categoryId: null }] },
      { moves: [{ ref: { kind: 'chat', conversationId: 'team:office:task' }, expected: 'a', categoryId: null }] }
    ]
    for (const patch of invalid) {
      expect(() => apply(patch as CategoryPatch)).toThrow()
      expect(read()).toEqual(before)
    }
  })

  it('hides atomically, retains membership and keeps pins separate from category deletion', () => {
    const pin = { state: { type: 'pin', ref: team, pinned: true } } as const
    const hide = { state: { type: 'hide', ref: team } } as const
    expect(apply(pin)).toEqual(pin)
    expect(apply(pin)).toEqual({})
    expect(apply(hide)).toEqual(hide)
    expect(apply(hide)).toEqual({})
    expect(read().states).toEqual({ 'team:office:task': { ref: team, pinned: false, hidden: true } })
    expect(() => apply(pin)).toThrow()
    expect(() => apply({ state: { type: 'pin', ref: chat, pinned: true } })).toThrow()
    expect(() => apply({ moves: [move(chat, 'a', 'b'), move(team, 'a', 'b')] })).toThrow()
    expect(read().groups[0].count).toBe(3)
    apply({ state: { type: 'restore', ref: team } })
    expect(read().states).toBeUndefined()
    apply(pin)
    apply({ edit: remove(first, 3) })
    expect(read().states?.['team:office:task']).toEqual({ ref: team, pinned: true, hidden: false })
    expect(read().byRow).toEqual({})
  })

  it('restores only the selected team, workspace and owner, including unloaded pages', () => {
    const hide = { state: { type: 'hide', ref: team } } as const
    store.apply('elsewhere', 'me', hide)
    store.apply('s', 'someone', hide)
    apply(hide)
    apply({ state: { type: 'hide', ref: { ...team, teamId: 'other' } } })
    for (let i = 0; i < 21; i++) apply({ state: { type: 'hide', ref: { ...team, epochId: String(i) } } })
    expect(store.hiddenRefs('s', 'me', 'office', 10)).toHaveLength(10)
    expect(store.hiddenSpaces('me', 'office', 'task').sort()).toEqual(['elsewhere', 's'])
    apply({ state: { type: 'restoreAll', teamId: 'office' } })
    expect(store.hiddenRefs('s', 'me', 'office', 30)).toEqual([])
    expect(store.hiddenSpaces('me', 'office', 'task')).toEqual(['elsewhere'])
    expect(store.hiddenSpaces('someone', 'office', 'task')).toEqual(['s'])
    expect(read().states).toHaveProperty('team:other:task')
    expect(store.deleteTask('office', 'task').sort()).toEqual(['elsewhere', 's'])
    expect(store.sourceSpaces('team', 'office')).toEqual([])
    expect(store.sourceSpaces('team', 'other')).toEqual(['s'])
  })

  it('seeks both primary-key ranges before the page limit instead of scanning the workspace', () => {
    const db = manager.getAppDatabase()
    const spy = vi.spyOn(db, 'prepare')
    store.read('s', 'me', JSON.stringify(['chat', 's', 'chat']), 1)
    const sql = spy.mock.calls[0][0]
    spy.mockRestore()
    const plan = db.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
      .all('s', 'me', 'chat', 's', 'chat', 's', 'me', 'chat', 's', 'chat', 2).map(row => row.detail)
    expect(plan).toContain('MERGE (UNION)')
    for (const table of ['conversation_category_members', 'conversation_user_state']) {
      expect(plan).toContainEqual(expect.stringContaining(`SEARCH ${table} USING PRIMARY KEY (space_id=? AND owner_id=? AND (kind,source_id,conversation_id)>`))
    }
  })

  it('rolls back earlier chunks on conflict and pages mixed states without splitting an object', () => {
    const moves = Array.from({ length: 500 }, (_, i) => move({ kind: 'chat', conversationId: `id-${i}` }, null, 'a'))
    expect(() => apply({ moves: [...moves.slice(0, -1), move(team, null, 'b')] })).toThrow()
    expect(read().groups[0].count).toBe(3)
    apply({ moves })
    apply({ state: { type: 'pin', ref: app, pinned: true } })
    const other = { ...app, conversationId: 'app:bot:2' }
    apply({ state: { type: 'pin', ref: other, pinned: true } })
    const page = store.read('s', 'me', undefined, 1)
    expect(page.groups[0].count).toBe(503)
    expect(page.byRow[app.conversationId].ref).toEqual(app)
    expect(page.states?.[app.conversationId].pinned).toBe(true)
    expect(store.readGroupRefs('s', 'me', 'a', 4)).toHaveLength(4)
    const keys = new Set(Object.keys(page.byRow))
    let cursor = page.nextCursor
    while (cursor) {
      const next = store.read('s', 'me', cursor)
      expect(next.groups).toEqual([])
      for (const key of [...Object.keys(next.byRow), ...Object.keys(next.states ?? {})]) {
        expect(keys.has(key)).toBe(false)
        keys.add(key)
      }
      cursor = next.nextCursor
    }
    expect(keys.size).toBe(504)
    expect(store.readRefs('s', 'me', [other, team])).toEqual({
      groups: [], byRow: { 'team:office:task': { ref: team, categoryId: 'a' } },
      states: { [other.conversationId]: { ref: other, pinned: true, hidden: false } }
    })
    expect(store.deleteConversation('s', app.conversationId)).toBe(false)
    expect(store.deleteAppConversation('different', app.conversationId)).toEqual([])
    expect(store.deleteAppConversation(app.appId, app.conversationId)).toEqual(['s'])
    expect(store.readRefs('s', 'me', [app])).toEqual({ groups: [], byRow: {} })
    expect(store.deleteApp(app.appId)).toEqual(['s'])
    expect(read().states).toBeUndefined()
    expect(read().groups[0].count).toBe(502)
  })

  it('cleans all owners of deleted resources and reports only affected spaces', () => {
    store.apply('s', 'other', seed)
    store.apply('elsewhere', 'me', seed)
    expect(store.deleteConversation('s', 'chat')).toBe(true)
    expect(store.deleteConversation('s', 'chat')).toBe(false)
    expect(read().byRow.chat).toBeUndefined()
    expect(store.read('s', 'other').byRow.chat).toBeUndefined()
    expect(store.deleteTeam('office').sort()).toEqual(['elsewhere', 's'])
    expect(store.deleteTeam('office')).toEqual([])
    expect(store.read('s', 'other').byRow).toEqual({ 'app:bot:1': { ref: app, categoryId: 'a' } })
    store.deleteSpace('s')
    for (const owner of ['me', 'other']) expect(store.read('s', owner)).toEqual({ groups: [], byRow: {} })
    expect(store.read('elsewhere', 'me').byRow).toEqual({ chat: { ref: chat, categoryId: 'a' }, 'app:bot:1': { ref: app, categoryId: 'a' } })
  })
})
