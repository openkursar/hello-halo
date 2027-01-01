import { expect, it, vi } from 'vitest'
import { createDatabaseManager } from '../../../src/main/platform/store'
import { ConversationCategoryStore } from '../../../src/main/services/conversation-category-store'

import { readCategories, setCategoryService } from '../../../src/main/services/conversation-categories.service'

vi.mock('../../../src/main/foundation/config.service', () => ({ getHaloDir: vi.fn() }))

it('returns the newest rows without sending the other 9990 assignments', async () => {
  const manager = createDatabaseManager(':memory:')
  try {
    const store = new ConversationCategoryStore(manager)
    store.apply('space', 'me', { edit: { type: 'create', group: { id: 'work', name: 'Work' } } })
    const chatIndex = vi.fn(() => ({
      unresolved: false, size: 10000, pins: new Set<string>(), updates: new Map(), unchanged: () => [],
      activity: (id: string) => new Date(Number(id.slice(5))).toISOString(),
    }))
    setCategoryService({ store, spaceExists: () => true, owner: () => 'me', star: vi.fn(), notify: vi.fn(),
      chatIndex, appChats: () => new Map(), taskWindows: () => ({ refs: [], counts: {} }),
      inspect: (_, refs) => new Map(refs.map(ref => [ref.kind === 'chat' ? ref.conversationId : '', 'visible' as const])) })
    expect(await readCategories('space', undefined, undefined, { limits: {}, refs: [] })).toMatchObject({ success: true })
    expect(chatIndex).not.toHaveBeenCalled()
    for (let start = 0; start < 10000; start += 500) store.apply('space', 'me', { moves: Array.from({ length: 500 }, (_, i) => ({
      ref: { kind: 'chat' as const, conversationId: `chat-${start + i}` }, expected: null, categoryId: 'work',
    })) })
    for (const depth of [10, 30]) {
      const start = performance.now()
      const response = await readCategories('space', undefined, undefined, { limits: { 'category:work': depth }, refs: [] })
      const elapsed = performance.now() - start
      if (!response.success || !('groups' in response.data)) throw new Error('Missing snapshot')
      expect(Object.keys(response.data.byRow)).toHaveLength(depth)
      expect(response.data.window?.counts['category:work']).toBe(10000)
      expect(response.data.window?.keys[0]).toBe('chat-9999')
      console.info('Category window with synthetic activity index', { depth, elapsed, bytes: Buffer.byteLength(JSON.stringify(response)) })
    }
  } finally { setCategoryService(undefined); manager.closeAll() }
})

it('keeps first and deep pages bounded with ten thousand assignments', () => {
  const manager = createDatabaseManager(':memory:')
  try {
    const store = new ConversationCategoryStore(manager)
    store.apply('space', 'profile', { edit: { type: 'create', group: { id: 'work', name: 'Work' } } })
    const writes: number[] = []
    const reads: number[] = []
    for (let start = 0; start < 10000; start += 500) {
      const moves = Array.from({ length: 500 }, (_, offset) => ({ ref: { kind: 'chat' as const, conversationId: `chat-${String(start + offset).padStart(5, '0')}` }, expected: null, categoryId: 'work' }))
      const before = performance.now()
      store.apply('space', 'profile', { moves })
      writes.push(performance.now() - before)
    }
    let cursor: string | undefined
    let total = 0
    let bytes = 0
    do {
      const before = performance.now()
      const page = store.read('space', 'profile', cursor)
      reads.push(performance.now() - before)
      if (!cursor) expect(page.groups[0].count).toBe(10000)
      const ids = Object.keys(page.byRow)
      expect(ids).toHaveLength(200)
      expect(ids[0]).toBe(`chat-${String(total).padStart(5, '0')}`)
      total += ids.length
      bytes += Buffer.byteLength(JSON.stringify(page))
      cursor = page.nextCursor
    } while (cursor && total < 10000)
    expect(cursor).toBeUndefined()
    expect(total).toBe(10000)
    const timing = (samples: number[]) => {
      samples.sort((a, b) => a - b)
      return [0.5, 0.95].map(q => samples[Math.ceil(samples.length * q) - 1].toFixed(2))
    }
    console.info('SQLite in-memory p50/p95 ms', { write500: timing(writes), read200: timing(reads), bytes })
  } finally { manager.closeAll() }
})
