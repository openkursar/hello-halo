import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import { join } from 'path'
import { initializeApp } from '../../../src/main/foundation/config.service'
import { createDatabaseManager } from '../../../src/main/platform/store'
import { ConversationCategoryStore } from '../../../src/main/services/conversation-category-store'
import { readNativeWindows } from '../../../src/main/services/conversation-organization/native-windows'
import { organizationSources, readCategories, setCategoryService } from '../../../src/main/services/conversation-categories.service'
import {
  _resetActivityState, _resetSpaceRegistry, createSpace, deleteSpace, forgetSpace, getHaloSpace,
} from '../../../src/main/services/space.service'
import {
  addMessage, createConversation, deleteConversation, flushAllPendingIndexWrites, getConversation,
  getOrganizationChatIndex, getOrganizationChats, onConversationDeleted, onConversationIndexRebuilt, onConversationStarChanged,
  cachedConversationTitle, getConversationLabels, getConversationTitles, listConversations, onConversationRenamed,
  toggleStarConversation, updateConversation, type Conversation, type ConversationMeta,
} from '../../../src/main/services/conversation.service'

vi.mock('../../../src/main/services/app-bridge', () => ({
  getAppManager: () => ({ listApps: () => [], deleteAppsInSpace: async () => {} }),
}))
vi.mock('../../../src/main/services/tlon', () => ({ getSeedKBIds: () => [] }))
vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync), readdirSync: vi.fn(actual.readdirSync),
    writeFileSync: vi.fn(actual.writeFileSync), renameSync: vi.fn(actual.renameSync),
  }
})

function directory(space: { path: string; isTemp: boolean }) {
  return join(space.path, ...(space.isTemp ? [] : ['.halo']), 'conversations')
}

function stored(directory: string, id: string): Conversation {
  return JSON.parse(fs.readFileSync(join(directory, `${id}.json`), 'utf8'))
}

function index(directory: string): ConversationMeta[] {
  return JSON.parse(fs.readFileSync(join(directory, 'index.json'), 'utf8')).conversations
}

async function settleIndexes() {
  flushAllPendingIndexWrites()
  await new Promise<void>(resolve => setImmediate(resolve))
}

describe('conversation lists during pending index writes', () => {
  beforeEach(async () => {
    _resetActivityState()
    _resetSpaceRegistry()
    await initializeApp()
  })

  afterEach(async () => {
    vi.useRealTimers()
    await settleIndexes()
    _resetActivityState()
    vi.restoreAllMocks()
  })

  it('lists the first-message title and preview immediately while keeping the index write delayed', async () => {
    const space = getHaloSpace()
    const conversation = createConversation(space.id)
    const dir = directory(space)
    await settleIndexes()
    const initialIndex = fs.readFileSync(join(dir, 'index.json'), 'utf8')
    const originalTitle = index(dir)[0].title
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const title = 'The first question names this conversation'
    addMessage(space.id, conversation.id, { role: 'user', content: title })
    const body = stored(dir, conversation.id)
    const listed = listConversations(space.id).find(item => item.id === conversation.id)
    expect(body).toMatchObject({ title, messageCount: 1 })
    expect(getConversation(space.id, conversation.id)?.title).toBe(title)
    expect(index(dir)[0].title).toBe(originalTitle)
    expect(fs.readFileSync(join(dir, 'index.json'), 'utf8')).toBe(initialIndex)
    expect(listed).toMatchObject({ title, messageCount: 1, preview: title })
    await vi.advanceTimersByTimeAsync(499)
    expect(fs.readFileSync(join(dir, 'index.json'), 'utf8')).toBe(initialIndex)
    await vi.advanceTimersByTimeAsync(1)
    expect(index(dir).find(item => item.id === conversation.id)).toEqual(listed)
    expect(stored(dir, conversation.id).title).toBe(title)
  })

  it('updates linked labels on rename without reopening evicted transcripts', () => {
    const space = getHaloSpace()
    const chat = createConversation(space.id, 'Original')
    const renamed = vi.fn()
    const release = onConversationRenamed(renamed)
    try {
      updateConversation(space.id, chat.id, { title: 'Current' })
      expect(renamed).toHaveBeenCalledWith(space.id, chat.id, 'Current')
      expect(cachedConversationTitle(space.id, chat.id)).toBe('Current')
      for (let i = 0; i < 5; i++) getConversation(space.id, createConversation(space.id).id)
      vi.mocked(fs.readFileSync).mockClear()
      expect(cachedConversationTitle(space.id, chat.id)).toBeUndefined()
      expect(fs.readFileSync).not.toHaveBeenCalled()
    } finally {
      release()
    }
  })

  it('lists the latest manual name without reading full conversations or writing the index', async () => {
    const space = await createSpace({ name: 'List consistency', icon: 'folder' })
    const first = createConversation(space.id, 'Original name')
    const control = createConversation(space.id, 'Unrelated name')
    const dir = directory(space)
    await settleIndexes()
    const initialIndex = fs.readFileSync(join(dir, 'index.json'), 'utf8')
    const controlBytes = fs.readFileSync(join(dir, `${control.id}.json`), 'utf8')
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(Date.now() + 1000)
    updateConversation(space.id, first.id, { title: 'Intermediate name' })
    vi.setSystemTime(Date.now() + 1000)
    updateConversation(space.id, first.id, { title: 'Current user name' })
    for (const spy of [fs.readFileSync, fs.readdirSync, fs.writeFileSync, fs.renameSync]) vi.mocked(spy).mockClear()
    const listed = listConversations(space.id)
    expect(await getConversationTitles(space.id, [first.id, first.id])).toEqual(new Map([[first.id, 'Current user name']]))
    expect(vi.mocked(fs.readFileSync).mock.calls.map(([file]) => file)).toEqual([join(dir, 'index.json')])
    expect(fs.readdirSync).not.toHaveBeenCalled()
    expect(fs.writeFileSync).not.toHaveBeenCalled()
    expect(fs.renameSync).not.toHaveBeenCalled()
    expect(listed.map(item => item.id)).toEqual([first.id, control.id])
    expect(listed[0]).toMatchObject({ title: 'Current user name', titleCustomized: true })
    expect(stored(dir, first.id).title).toBe('Current user name')
    expect(fs.readFileSync(join(dir, 'index.json'), 'utf8')).toBe(initialIndex)
    expect(fs.readFileSync(join(dir, `${control.id}.json`), 'utf8')).toBe(controlBytes)
    await vi.advanceTimersByTimeAsync(500)
    expect(index(dir)).toEqual(listed)
  })

  it('uses only visible titles in a bounded cold index, never stale entries or message previews', async () => {
    const space = await createSpace({ name: 'Activity titles', icon: 'folder' })
    const dir = directory(space)
    fs.mkdirSync(dir, { recursive: true })
    const entries = ['current', 'hidden', 'wrong', 'deleted', 'untitled'].map(id => ({ id, spaceId: id === 'wrong' ? 'another' : space.id,
      title: id === 'untitled' ? '' : `Title: ${id}`, ephemeral: id === 'hidden', preview: 'Private preview' }))
    for (const { id } of entries.filter(item => item.id !== 'deleted')) fs.writeFileSync(join(dir, `${id}.json`), 'not a transcript')
    const path = join(dir, 'index.json')
    fs.writeFileSync(path, JSON.stringify({ version: 1, conversations: [...entries, { preview: 'x'.repeat(200_000) }] }, null, 2))
    const ids = entries.map(item => item.id)
    expect(await getConversationTitles(space.id, ids)).toEqual(new Map([['current', 'Title: current']]))
    fs.unlinkSync(path)
    expect(await getConversationTitles(space.id, ids)).toEqual(new Map())
    expect(fs.existsSync(path)).toBe(false)
  })

  it('matches visible turn openers by reply, without borrowing injections, falling back to the index preview or reviving a deleted chat', async () => {
    const space = await createSpace({ name: 'Turn previews', icon: 'folder' })
    const dir = directory(space)
    fs.mkdirSync(dir, { recursive: true })
    const meta = { id: 'recent', spaceId: space.id, title: 'Review', preview: 'Wrong turn' }
    const messages = [
      { role: 'user', content: 'Old request' }, { role: 'assistant', id: 'old', content: 'x'.repeat(180_000) },
      { role: 'user', content: 'Unknown preceding input' }, { role: 'assistant', id: 'edge', content: 'Answer' },
      { role: 'user', content: 'Open the file' }, { role: 'assistant', id: 'a', content: 'Opened' },
      { role: 'user', source: 'injection', content: 'Mid-turn message' }, { role: 'assistant', id: 'b', content: 'Automatic reply' },
      { role: 'user', content: 'Compare the edits', metadata: { fromClient: true } }, { role: 'assistant', id: 'c', content: 'Done' },
      { role: 'user', content: 'Automated input', metadata: { fromClient: false } }, { role: 'assistant', id: 'd', content: 'Done' },
    ]
    fs.writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, conversations: [meta] }))
    const file = join(dir, 'recent.json')
    fs.writeFileSync(file, JSON.stringify({ ...meta, messages }, null, 2))
    const read = () => getConversationLabels(space.id, ['a', 'b', 'c', 'old', 'edge', 'missing'].map(replyId => ({ conversationId: meta.id, replyId })))
    expect((await read()).previews).toEqual(new Map([['a', 'Open the file'], ['c', 'Compare the edits']]))
    const remote = await getConversationLabels(space.id, ['a', 'c', 'd'].map(replyId => ({ conversationId: meta.id, replyId, requirePersonalSource: true })))
    expect([...remote.previews]).toEqual([['c', 'Compare the edits']])
    fs.unlinkSync(file)
    const removed = await read()
    expect(removed.previews.size).toBe(0)
    expect(removed.deleted.has(meta.id)).toBe(true)
    fs.renameSync(dir, `${dir}-offline`)
    expect((await read()).deleted.size).toBe(0)
  })

  it('does not attribute the first reply to a second concurrent send or suppress the next ordinary turn', async () => {
    const space = await createSpace({ name: 'Concurrent inputs', icon: 'folder' })
    const dir = directory(space)
    fs.mkdirSync(dir, { recursive: true })
    const meta = { id: 'concurrent', spaceId: space.id, title: 'Review' }
    const messages = [
      { role: 'user', content: 'First' }, { role: 'user', content: 'Second' },
      { role: 'assistant', id: 'a', content: 'First reply', timestamp: new Date(1014).toISOString() },
      { role: 'user', content: 'Later send', timestamp: new Date(1035).toISOString() },
      { role: 'assistant', id: 'b', content: 'Deferred second reply', timestamp: new Date(1046).toISOString() },
      { role: 'user', source: 'injection', content: 'Supplement' },
      { role: 'user', content: 'Next', timestamp: new Date(1060).toISOString() }, { role: 'assistant', id: 'c', content: 'Next reply' },
    ]
    fs.writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, conversations: [meta] }))
    fs.writeFileSync(join(dir, 'concurrent.json'), JSON.stringify({ ...meta, messages }))
    const result = await getConversationLabels(space.id, [
      { conversationId: meta.id, replyId: 'a', acceptedAt: 1000 },
      { conversationId: meta.id, replyId: 'b', acceptedAt: 1002 },
      { conversationId: meta.id, replyId: 'c', acceptedAt: 1050 },
    ])
    expect([...result.previews]).toEqual([['c', 'Next']])
  })

  it('keeps immediate pin changes ahead of older pending metadata and accepts a later rename', async () => {
    const space = getHaloSpace()
    const conversation = createConversation(space.id, 'Original name')
    const dir = directory(space)
    await settleIndexes()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    updateConversation(space.id, conversation.id, { title: 'Name before pin' })
    toggleStarConversation(space.id, conversation.id, true)
    expect(index(dir)[0]).toMatchObject({ title: 'Name before pin', starred: true, titleCustomized: true })
    expect(listConversations(space.id)[0]).toMatchObject({ title: 'Name before pin', starred: true })
    updateConversation(space.id, conversation.id, { title: 'Name after pin' })
    expect(listConversations(space.id)[0]).toMatchObject({ title: 'Name after pin', starred: true })
    await vi.advanceTimersByTimeAsync(500)
    expect(index(dir)[0]).toMatchObject({ title: 'Name after pin', starred: true })
    expect(stored(dir, conversation.id)).toMatchObject({ title: 'Name after pin', starred: true })
  })

  it('announces actual changes from both pin entry points only after commit', async () => {
    const space = getHaloSpace()
    const chat = createConversation(space.id)
    await settleIndexes()
    const dir = directory(space)
    const changed = vi.fn(() => stored(dir, chat.id).starred)
    const release = onConversationStarChanged(changed)
    try {
      const pinned = toggleStarConversation(space.id, chat.id, true)!
      expect(changed).toHaveBeenCalledWith(space.id, chat.id, true, pinned.updatedAt)
      expect(changed).toHaveReturnedWith(true)
      vi.mocked(fs.writeFileSync).mockClear()
      expect(updateConversation(space.id, chat.id, { starred: true })?.updatedAt).toBe(pinned.updatedAt)
      expect(fs.writeFileSync).not.toHaveBeenCalled()
      expect(() => toggleStarConversation(space.id, chat.id, 'false' as unknown as boolean)).toThrow()
      const updated = updateConversation(space.id, chat.id, { title: 'Changed', starred: false })!
      expect(changed).toHaveBeenCalledTimes(2)
      expect(changed).toHaveBeenLastCalledWith(space.id, chat.id, false, updated.updatedAt)
      expect(index(dir)[0].starred).toBeUndefined()
      expect(index(dir)[0].title).toBe('Changed')
    } finally {
      release()
    }
  })

  it('keeps the confirmed cache, pending title and disk intact when the transcript rename fails', async () => {
    const space = getHaloSpace()
    const chat = createConversation(space.id)
    await settleIndexes()
    updateConversation(space.id, chat.id, { title: 'Saved' })
    const changed = vi.fn()
    const release = onConversationStarChanged(changed)
    try {
      vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw new Error('write failed') })
      expect(() => toggleStarConversation(space.id, chat.id, true)).toThrow('write failed')
      expect(changed).not.toHaveBeenCalled()
      expect(getConversation(space.id, chat.id)?.starred).toBeUndefined()
      expect(stored(directory(space), chat.id).starred).toBeUndefined()
      expect(getOrganizationChats(space.id, [chat.id]).get(chat.id)).toBe(false)
      await settleIndexes()
      expect(index(directory(space))[0].title).toBe('Saved')
    } finally {
      release()
    }
  })

  it('recovers a committed pin from disk even if the process loses all pending index repairs', async () => {
    const space = getHaloSpace()
    const chat = createConversation(space.id)
    await settleIndexes()
    const dir = directory(space)
    const changed = vi.fn()
    const release = onConversationStarChanged(changed)
    const actual = await vi.importActual<typeof import('fs')>('fs')
    vi.useFakeTimers({ toFake: ['setImmediate', 'setTimeout', 'clearTimeout'] })
    try {
      vi.mocked(fs.renameSync).mockImplementationOnce(actual.renameSync)
        .mockImplementationOnce(() => { throw new Error('index unavailable') })
      expect(updateConversation(space.id, chat.id, { starred: true })?.starred).toBe(true)
      expect(changed).toHaveBeenCalledOnce()
      expect(fs.existsSync(join(dir, 'index.json'))).toBe(false)
      expect(getOrganizationChats(space.id, [chat.id]).get(chat.id)).toBe(true)
      vi.resetModules()
      const cold = await import('../../../src/main/services/conversation.service')
      expect(fs.existsSync(join(dir, 'index.json'))).toBe(false)
      expect(cold.listConversations(space.id)).toEqual([expect.objectContaining({ id: chat.id, starred: true })])
      expect(index(dir)[0].starred).toBe(true)
    } finally {
      vi.runAllTimers()
      release()
    }
  })

  it('windows native chats by current activity, keeping pins separate from category and unfiled depth', async () => {
    const space = getHaloSpace()
    const db = createDatabaseManager(':memory:')
    const store = new ConversationCategoryStore(db)
    try {
      const chat = () => ({ kind: 'chat' as const, conversationId: createConversation(space.id).id })
      const filed = chat(), pinned = chat(), old = chat(), recent = chat()
      await settleIndexes()
      toggleStarConversation(space.id, pinned.conversationId, true)
      const app = (id: string) => ({ kind: 'app' as const, appId: 'bot', conversationId: `app-chat:bot:local:direct:${id}` })
      const botPin = app('pin'), botFiled = app('filed'), botNew = app('new')
      const future = Date.now() + 60000
      const apps = new Map([botPin, botFiled, botNew, app('old')].map((ref, i) =>
        [ref.conversationId, { appId: 'bot', activeAt: future - i }]))
      store.apply(space.id, 'owner', {
        edit: { type: 'create', group: { id: 'work', name: 'Work' } },
        moves: [filed, pinned, botFiled, botPin, app('missing')].map(ref => ({ ref, categoryId: 'work', expected: null }))
      })
      store.apply(space.id, 'owner', { state: { type: 'pin', ref: botPin, pinned: true } })
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      vi.advanceTimersByTime(1000)
      addMessage(space.id, old.conversationId, { role: 'user', content: 'current' })
      vi.mocked(fs.readFileSync).mockClear()
      const limits = { conversations: 1, 'category:work': 1, 'dh:bot': 1, 'location:dh:bot': 0 }
      const result = readNativeWindows(store, space.id, 'owner', limits, apps, getOrganizationChatIndex(space.id))
      expect(result.counts).toEqual({ conversations: 2, 'category:work': 2, 'dh:bot': 2, 'location:dh:bot': 2 })
      expect(result.refs).toHaveLength(5)
      expect(result.refs).toEqual(expect.arrayContaining([old, pinned, botNew, botFiled, botPin]))
      const folded = readNativeWindows(store, space.id, 'owner', { ...limits, 'category:work': 0 }, apps, getOrganizationChatIndex(space.id))
      expect(folded.refs).not.toContainEqual(botFiled)
      expect(folded.counts).toEqual(result.counts)
      const other = readNativeWindows(store, space.id, 'other', {}, apps, getOrganizationChatIndex(space.id))
      expect(other.counts).toEqual({ conversations: 3, 'dh:bot': 4 })
      expect(other.refs).toContainEqual(recent)
      const path = join(directory(space), 'index.json')
      expect(vi.mocked(fs.readFileSync).mock.calls.every(([file]) => file === path)).toBe(true)
      fs.rmSync(path)
      expect(readNativeWindows(store, space.id, 'owner', limits, apps, getOrganizationChatIndex(space.id)).unresolvedChats).toBe(true)
    } finally {
      db.closeAll()
    }
  })

  it('keeps the newest activity across a large fully filed space without querying each row', async () => {
    const space = getHaloSpace()
    const db = createDatabaseManager(':memory:')
    const store = new ConversationCategoryStore(db)
    try {
      createConversation(space.id)
      await settleIndexes()
      const path = join(directory(space), 'index.json')
      const conversations = Array.from({ length: 1000 }, (_, i) => ({
        id: `chat-${1000 - i}`, spaceId: space.id, updatedAt: new Date(1000 - i).toISOString()
      }))
      fs.writeFileSync(path, JSON.stringify({ version: 1, conversations }))
      store.apply(space.id, 'me', { edit: { type: 'create', group: { id: 'work', name: 'Work' } } })
      for (let i = 0; i < conversations.length; i += 500) {
        store.apply(space.id, 'me', { moves: conversations.slice(i, i + 500).map(({ id }) => ({
          ref: { kind: 'chat', conversationId: id }, categoryId: 'work', expected: null
        })) })
      }
      const prepared = vi.spyOn(db.getAppDatabase(), 'prepare')
      const page = readNativeWindows(store, space.id, 'me', {}, new Map(), getOrganizationChatIndex(space.id))
      expect(prepared).toHaveBeenCalledOnce()
      expect(page.counts).toEqual({ conversations: 0, 'category:work': 1000 })
      expect(page.refs).toEqual(conversations.slice(0, 10).map(({ id }) => ({ kind: 'chat', conversationId: id })))
      const deeper = readNativeWindows(store, space.id, 'me', { 'category:work': 37 }, new Map(), getOrganizationChatIndex(space.id))
      expect(deeper.refs).toEqual(conversations.slice(0, 37).map(({ id }) => ({ kind: 'chat', conversationId: id })))
      setCategoryService({ store, owner: () => 'me', spaceExists: () => true, star: vi.fn(), notify: vi.fn(),
        chatIndex: getOrganizationChatIndex, appChats: () => new Map(), taskWindows: () => ({ refs: [], counts: {} }),
        inspect: (_, refs) => new Map(refs.map(ref => [ref.kind === 'chat' ? ref.conversationId : '', 'visible' as const])) })
      const first = await readCategories(space.id, undefined, undefined, { limits: {}, refs: [] })
      if (!first.success || !('groups' in first.data)) throw new Error('missing window')
      expect(first.data.window?.keys).toEqual(conversations.slice(0, 10).map(chat => chat.id))
      expect(first.data.nextCursor).toBeUndefined()
      const { context, revision } = first.data
      const deep = { kind: 'chat' as const, conversationId: conversations[951].id }
      const exact = await readCategories(space.id, context, revision, { exact: true, refs: [deep] })
      expect(exact).toMatchObject({ success: true, data: { byRow: { [deep.conversationId]: { categoryId: 'work' } } } })
      const expanded = await readCategories(space.id, context, undefined, { limits: { 'category:work': 37 }, refs: [] })
      expect(expanded).toMatchObject({ success: true, data: { revision, window: { keys: conversations.slice(0, 37).map(chat => chat.id) } } })
      setCategoryService(undefined)
    } finally {
      db.closeAll()
    }
  })

  it('checks visible chats in one metadata read and never scans transcripts on an index miss', async () => {
    const space = getHaloSpace()
    const chat = createConversation(space.id)
    const hidden = createConversation(space.id, 'Internal', undefined, { ephemeral: true })
    expect(getOrganizationChats(space.id, [chat.id, hidden.id])).toEqual(new Map([[chat.id, false]]))
    await settleIndexes()
    const ids = [chat.id, chat.id, hidden.id, 'missing', '../outside']
    vi.mocked(fs.readFileSync).mockClear()
    vi.mocked(fs.readdirSync).mockClear()
    expect(getOrganizationChats(space.id, ids)).toEqual(new Map([[chat.id, false]]))
    expect(getOrganizationChats(space.id, ids)).toEqual(new Map([[chat.id, false]]))
    expect(vi.mocked(fs.readFileSync).mock.calls.map(([file]) => file)).toEqual([join(directory(space), 'index.json')])
    fs.rmSync(join(directory(space), 'index.json'))
    expect(getOrganizationChats(space.id, ids).size).toBe(0)
    expect(fs.readdirSync).not.toHaveBeenCalled()
    expect(fs.readFileSync).toHaveBeenCalledOnce()
  })

  it.each(['list', 'background'])('recovers category membership after a %s index rebuild', async mode => {
    const space = getHaloSpace()
    const chat = createConversation(space.id)
    await settleIndexes()
    const indexPath = join(directory(space), 'index.json')
    fs.rmSync(indexPath)
    const manager = createDatabaseManager(':memory:')
    const release = onConversationIndexRebuilt(organizationSources.chatIndexRebuilt)
    try {
      const store = new ConversationCategoryStore(manager)
      const ref = { kind: 'chat' as const, conversationId: chat.id }
      store.apply(space.id, 'owner', {
        edit: { type: 'create', group: { id: 'work', name: 'Work' } }, moves: [{ ref, expected: null, categoryId: 'work' }],
      })
      const notify = vi.fn()
      setCategoryService({
        store, owner: () => 'owner', spaceExists: id => id === space.id, star: toggleStarConversation, notify,
        inspect: id => new Map([[chat.id, getOrganizationChats(id, [chat.id]).has(chat.id) ? 'visible' : 'unavailable']]),
      })
      const first = await readCategories(space.id)
      if (!first.success || !('context' in first.data)) throw new Error('Expected snapshot')
      const { context, revision, byRow } = first.data
      expect(byRow).toEqual({})
      expect(fs.existsSync(indexPath)).toBe(false)
      organizationSources.ready()
      organizationSources.chatIndexRebuilt('another')
      expect(notify).not.toHaveBeenCalled()
      if (mode === 'list') {
        vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw new Error('index unavailable') })
        listConversations(space.id)
        expect(notify).not.toHaveBeenCalled()
        listConversations(space.id)
      } else {
        createConversation(space.id)
        await settleIndexes()
      }
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ spaceId: space.id, context }))
      expect(await readCategories(space.id, context, revision)).toMatchObject({
        success: true, data: { byRow: { [chat.id]: { ref, categoryId: 'work' } } },
      })
      fs.rmSync(indexPath)
      listConversations(space.id)
      expect(notify).toHaveBeenCalledOnce()
    } finally {
      release()
      setCategoryService(undefined)
      manager.closeAll()
    }
  })

  it('reports only permanent deletes and invalidates warm metadata before notifying observers', async () => {
    const space = getHaloSpace()
    const chat = createConversation(space.id)
    await settleIndexes()
    expect(getOrganizationChats(space.id, [chat.id]).has(chat.id)).toBe(true)
    const deleted = vi.fn(() => getOrganizationChats(space.id, [chat.id]).has(chat.id))
    const release = onConversationDeleted(deleted)
    try {
      expect(deleteConversation(space.id, chat.id)).toBe(true)
      expect(deleteConversation(space.id, chat.id)).toBe(false)
      expect(deleted).toHaveBeenCalledOnce()
      expect(deleted).toHaveBeenCalledWith(space.id, chat.id)
      expect(deleted).toHaveReturnedWith(false)
    } finally {
      release()
    }
  })

  it('does not expose pending records to mutation by a list reader', async () => {
    const space = getHaloSpace()
    const conversation = createConversation(space.id, 'Original name')
    const dir = directory(space)
    await settleIndexes()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    updateConversation(space.id, conversation.id, { title: 'Saved user name' })
    const result = listConversations(space.id)
    result[0].title = 'Caller-only mutation'
    result[0].messageCount = 900
    result[0].starred = true
    result.reverse()
    expect(listConversations(space.id)[0]).toMatchObject({ title: 'Saved user name', messageCount: 0 })
    expect(listConversations(space.id)[0].starred).toBeUndefined()
    await vi.advanceTimersByTimeAsync(500)
    expect(index(dir)[0]).toMatchObject({ title: 'Saved user name', messageCount: 0 })
    expect(index(dir)[0].starred).toBeUndefined()
    expect(stored(dir, conversation.id)).toMatchObject({ title: 'Saved user name', messageCount: 0 })
  })

  it('preserves the persisted tie order while merging pending updates', async () => {
    const space = getHaloSpace()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'))
    createConversation(space.id, 'First')
    createConversation(space.id, 'Second')
    createConversation(space.id, 'Third')
    await settleIndexes()
    const initial = listConversations(space.id).map(meta => meta.id)
    updateConversation(space.id, initial[1], { title: 'Changed middle record' })
    updateConversation(space.id, initial[0], { title: 'Changed first record' })
    expect(listConversations(space.id).map(meta => meta.id)).toEqual(initial)
    await vi.advanceTimersByTimeAsync(500)
    expect(index(directory(space)).map(meta => meta.id)).toEqual(initial)
  })

  it('does not restore a deleted conversation from its pending metadata', async () => {
    const space = getHaloSpace()
    const removed = createConversation(space.id, 'Remove this')
    const retained = createConversation(space.id, 'Keep this')
    const dir = directory(space)
    await settleIndexes()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    updateConversation(space.id, removed.id, { title: 'Queued before deletion' })
    updateConversation(space.id, retained.id, { title: 'Retained current name' })
    expect(deleteConversation(space.id, removed.id)).toBe(true)
    expect(listConversations(space.id)).toEqual([expect.objectContaining({ id: retained.id, title: 'Retained current name' })])
    await vi.advanceTimersByTimeAsync(500)
    expect(index(dir)).toEqual([expect.objectContaining({ id: retained.id, title: 'Retained current name' })])
    expect(fs.existsSync(join(dir, `${removed.id}.json`))).toBe(false)
  })

  it('keeps ephemeral pending entries out of the public list', async () => {
    const space = getHaloSpace()
    const visible = createConversation(space.id, 'Visible')
    const hidden = createConversation(space.id, 'Internal', undefined, { ephemeral: true })
    await settleIndexes()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    updateConversation(space.id, visible.id, { title: 'Visible current name' })
    addMessage(space.id, hidden.id, { role: 'user', content: 'Private backing conversation' })
    expect(listConversations(space.id)).toEqual([expect.objectContaining({ id: visible.id, title: 'Visible current name' })])
    await vi.advanceTimersByTimeAsync(500)
    expect(index(directory(space))).toHaveLength(2)
    expect(listConversations(space.id).map(item => item.id)).toEqual([visible.id])
  })

  it('does not recreate a removed workspace when its delayed index write fires', async () => {
    const space = await createSpace({ name: 'Delete pending workspace', icon: 'folder' })
    const conversation = createConversation(space.id, 'Old name')
    await settleIndexes()
    updateConversation(space.id, conversation.id, { title: 'Queued name' })
    expect(await deleteSpace(space.id)).toBe(true)
    expect(() => listConversations(space.id)).toThrow('Space not found')
    await settleIndexes()
    expect(fs.existsSync(space.path)).toBe(false)
  })

  it('does not apply pending metadata after a forgotten workspace folder returns', async () => {
    const space = await createSpace({ name: 'Forget pending workspace', icon: 'folder' })
    const conversation = createConversation(space.id, 'Old name')
    const dir = directory(space)
    await settleIndexes()
    const initialIndex = fs.readFileSync(join(dir, 'index.json'), 'utf8')
    updateConversation(space.id, conversation.id, { title: 'Queued name' })
    const offline = `${space.path}.offline`
    fs.renameSync(space.path, offline)
    expect(await forgetSpace(space.id)).toBe(true)
    fs.renameSync(offline, space.path)
    expect(() => listConversations(space.id)).toThrow('Space not found')
    await settleIndexes()
    expect(fs.readFileSync(join(dir, 'index.json'), 'utf8')).toBe(initialIndex)
    expect(stored(dir, conversation.id).title).toBe('Queued name')
  })
})
