import { afterEach, expect, it, vi } from 'vitest'
import { createDatabaseManager } from '../../../src/main/platform/store'
import { ConversationCategoryStore } from '../../../src/main/services/conversation-category-store'
import { organizationSources, readCategories, setCategoryService, writeCategories } from '../../../src/main/services/conversation-categories.service'

vi.mock('../../../src/main/foundation/config.service', () => ({ getHaloDir: vi.fn() }))

afterEach(() => setCategoryService(undefined))

const sources = {
  inspect: (_: string, refs: import('../../../src/shared/types/conversation-categories').CategoryRef[]) => new Map(refs.map(ref => [ref.kind === 'team' ? `team:${ref.teamId}:${ref.epochId}` : ref.conversationId, 'visible' as const])),
  star: vi.fn(),
}

it('rejects a replayed drag, an equal-size membership swap and a name changed back', async () => {
  const manager = createDatabaseManager(':memory:')
  try {
    const store = new ConversationCategoryStore(manager)
    const ref = { kind: 'chat' as const, conversationId: 'one' }
    const other = { ...ref, conversationId: 'two' }
    store.apply('s', 'alice', { edit: { type: 'create', group: { id: 'a', name: 'A' } }, moves: [{ ref, categoryId: 'a', expected: null }] })
    store.apply('s', 'alice', { edit: { type: 'create', group: { id: 'b', name: 'B' } } })
    setCategoryService({ ...sources, store, spaceExists: () => true, owner: () => 'alice', notify: vi.fn() })
    const snapshot = await readCategories('s')
    if (!snapshot.success || !('context' in snapshot.data)) throw new Error('Expected snapshot')
    const { context, revision } = snapshot.data
    const drag = () => writeCategories('s', context, revision, { edit: { type: 'reorder', id: 'a', targetId: 'b' } })
    expect((await drag()).success).toBe(true)
    expect.soft((await drag()).success).toBe(false)
    const rename = (base: string, expectedName: string, name: string) => writeCategories('s', context, base, { edit: { type: 'rename', id: 'b', expectedName, name } })
    const changed = await rename(revision, 'B', 'C')
    if (!changed.success) throw new Error(changed.error)
    expect((await rename(changed.data.revision, 'C', 'B')).success).toBe(true)
    expect.soft((await rename(revision, 'B', 'D')).success).toBe(false)
    expect((await writeCategories('s', context, revision, { moves: [
      { ref, expected: 'a', categoryId: null }, { ref: other, expected: null, categoryId: 'a' },
    ] })).success).toBe(true)
    expect((await writeCategories('s', context, revision, { edit: { type: 'remove', id: 'a', expectedName: 'A', expectedCount: 1 } })).success).toBe(false)
  } finally { manager.closeAll() }
})

it('merges independent writes, checks the active owner and skips unchanged reads', async () => {
  const manager = createDatabaseManager(':memory:')
  try {
    const store = new ConversationCategoryStore(manager)
    const read = vi.spyOn(store, 'read')
    const notify = vi.fn()
    let account = 'alice'
    setCategoryService({ ...sources, store, spaceExists: id => id === 's', owner: () => account, notify })
    const snapshot = await readCategories('s')
    if (!snapshot.success || !('context' in snapshot.data)) throw new Error('Expected snapshot')
    const { context, revision } = snapshot.data
    expect(await readCategories('s', context, revision)).toEqual({ success: true, data: { revision } })
    expect(read).toHaveBeenCalledTimes(1)
    const create = (id: string) => writeCategories('s', context, revision, { edit: { type: 'create', group: { id, name: id } } })
    const a = await create('a'), b = await create('b')
    if (!a.success || !b.success) throw new Error('Independent edits must both succeed')
    expect(b.data.previousRevision).toBe(a.data.revision)
    expect(notify).toHaveBeenLastCalledWith(b.data)
    expect((await create('a')).success).toBe(false)
    account = 'bob'
    expect((await readCategories('s', context)).success).toBe(false)
    account = 'alice'
    expect((await create('c')).success).toBe(false)
    expect(notify).toHaveBeenCalledTimes(4)
  } finally { manager.closeAll() }
})

it('undo skips only a changed-back row, and a lost notification does not roll back the commit', async () => {
  const manager = createDatabaseManager(':memory:')
  try {
    const store = new ConversationCategoryStore(manager)
    const ref = { kind: 'chat' as const, conversationId: 'one' }
    const other = { ...ref, conversationId: 'two' }
    store.apply('s', 'alice', { edit: { type: 'create', group: { id: 'a', name: 'A' } } })
    const notify = vi.fn().mockImplementationOnce(() => { throw new Error('Disconnected') })
    setCategoryService({ ...sources, store, spaceExists: () => true, owner: () => 'alice', notify })
    const snapshot = await readCategories('s')
    if (!snapshot.success || !('context' in snapshot.data)) throw new Error('Expected snapshot')
    const { context, revision } = snapshot.data
    const moved = await writeCategories('s', context, revision, { moves: [ref, other].map(ref => ({ ref, expected: null, categoryId: 'a' })) })
    if (!moved.success || !moved.data.undo) throw new Error('Expected undo')
    const out = await writeCategories('s', context, moved.data.revision, { moves: [{ ref, expected: 'a', categoryId: null }] })
    if (!out.success) throw new Error(out.error)
    expect((await writeCategories('s', context, out.data.revision, { moves: [{ ref, expected: null, categoryId: 'a' }] })).success).toBe(true)
    const result = await writeCategories('s', context, moved.data.revision, moved.data.undo)
    expect(result).toMatchObject({ success: true, data: { delta: { skipped: 1, moves: [{ ref: other, categoryId: null }] } } })
    expect(Object.keys(store.read('s', 'alice').byRow)).toEqual(['one'])
  } finally { manager.closeAll() }
})

it('restores pending tasks only for the current owner in accessible spaces and never repins', async () => {
  const manager = createDatabaseManager(':memory:')
  try {
    const store = new ConversationCategoryStore(manager)
    const ref = { kind: 'team' as const, teamId: 'crew', epochId: 'task' }
    const key = 'team:crew:task'
    for (const space of ['s', 'other', 'lost']) {
      for (const owner of ['alice', 'bob']) {
        store.apply(space, owner, { state: { type: 'pin', ref, pinned: true } })
        store.apply(space, owner, { state: { type: 'hide', ref } })
      }
    }
    setCategoryService({ ...sources, store, spaceExists: () => true, owner: () => 'alice', notify: vi.fn(),
      inspect: space => new Map([[key, space === 'lost' ? 'denied' : 'waiting']]) })
    organizationSources.waiting(ref)
    expect(store.hiddenSpaces('alice', 'crew', 'task')).toEqual(['lost'])
    expect(store.hiddenSpaces('bob', 'crew', 'task')).toHaveLength(3)
    const snapshot = await readCategories('s')
    if (!snapshot.success || !('context' in snapshot.data)) throw new Error('Expected snapshot')
    const { context, revision, states } = snapshot.data
    expect(states?.[key]).toBeUndefined()
    expect(await writeCategories('s', context, revision, { state: { type: 'hide', ref } })).toMatchObject({ error: 'CATEGORY_WAITING' })
    const lost = await readCategories('lost')
    if (!lost.success) throw new Error(lost.error)
    const denied = await readCategories('lost', context, lost.data.revision, { exact: true, refs: [ref] })
    expect(denied).toMatchObject({ success: true, data: { window: { keys: [] }, byRow: {} } })
    const visible = await readCategories('s', context, revision, { exact: true, refs: [ref] })
    expect(visible).toMatchObject({ success: true, data: { window: { keys: [key] }, byRow: {} } })
    expect(await writeCategories('lost', context, lost.data.revision, { state: { type: 'restoreAll', teamId: 'crew' } })).toMatchObject({ error: 'CATEGORY_DENIED' })
    expect(store.hiddenSpaces('alice', 'crew', 'task')).toEqual(['lost'])
  } finally { manager.closeAll() }
})
