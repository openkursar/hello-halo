import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import { join } from 'path'
import { initializeApp } from '../../../src/main/foundation/config.service'
import {
  _resetActivityState, _resetSpaceRegistry, createSpace, deleteSpace, forgetSpace, getHaloSpace,
} from '../../../src/main/services/space.service'
import {
  addMessage, createConversation, deleteConversation, flushAllPendingIndexWrites, getConversation,
  cachedConversationTitle, getConversationLabels, getConversationTitles, listConversations, onConversationRenamed, toggleStarConversation, updateConversation, type Conversation, type ConversationMeta,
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
