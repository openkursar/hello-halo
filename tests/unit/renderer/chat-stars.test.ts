import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Conversation } from '../../../src/renderer/types'

const api = vi.hoisted(() => ({
  listConversations: vi.fn(), getConversation: vi.fn(), getConversationCategories: vi.fn(),
  saveConversationCategories: vi.fn(), toggleStarConversation: vi.fn()
}))
vi.mock('../../../src/renderer/api', () => ({ api }))
vi.mock('../../../src/renderer/services/canvas-lifecycle', () => ({ canvasLifecycle: { hideAllBrowserViews: vi.fn() } }))
import { applyConversationStar, useChatStore } from '../../../src/renderer/stores/chat.store'
import { refreshStarIndex } from '../../../src/renderer/stores/chat/stars'
import {
  getCategories, loadCategories, refreshCategories, setCategoryScope, subscribeCategoryStars
} from '../../../src/renderer/stores/conversation-categories.store'

const chat: Conversation = {
  id: 'c', spaceId: 'other', title: 'Original', messageCount: 0, messages: [],
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z'
}
const pinnedAt = '2026-01-02T00:00:00Z'
const current = () => useChatStore.getState()
const row = () => current().spaceStates.get(chat.spaceId)?.conversations[0]

beforeEach(() => {
  vi.clearAllMocks()
  setCategoryScope('host', true)
  useChatStore.setState({ currentSpaceId: 'active', spaceStates: new Map([
    ['active', { conversations: [], currentConversationId: null }],
    ['other', { conversations: [chat], currentConversationId: null }]
  ]), conversationCache: new Map([[chat.id, chat]]) })
})

describe('ordinary conversation pins', () => {
  it('submits the displayed version and merges a push ahead of its receipt without reloading', async () => {
    const release = subscribeCategoryStars(applyConversationStar, undefined)
    try {
      api.getConversationCategories.mockResolvedValue({ success: true, data: {
        groups: [], byRow: {}, revision: 'seen', context: 'owner', preferenceKey: 'preferences'
      } })
      await loadCategories('other')
      const view = getCategories('other')
      refreshCategories({ spaceId: 'other', context: 'owner', previousRevision: 'seen', revision: 'later', delta: {} })
      const state = { type: 'pin', ref: { kind: 'chat', conversationId: 'c' }, pinned: true } as const
      const event = { spaceId: 'other', context: 'owner', previousRevision: 'later', revision: 'pinned', delta: { state, updatedAt: pinnedAt } }
      api.saveConversationCategories.mockResolvedValue({ success: true, data: event })
      const save = current().toggleStarConversation('other', 'c', true, view)
      refreshCategories(event)
      expect(await save).toBe(true)
      expect(api.saveConversationCategories).toHaveBeenCalledWith('other', 'owner', 'seen', { state })
      expect(row()).toMatchObject({ starred: true, updatedAt: pinnedAt })
      expect(api.listConversations).not.toHaveBeenCalled()
      expect(api.toggleStarConversation).not.toHaveBeenCalled()
    } finally {
      release()
    }
  })

  it('keeps the newer event across a stale list, transcript and task-panel write response', async () => {
    api.listConversations.mockResolvedValue({ success: true, data: [chat] })
    api.getConversation.mockResolvedValue({ success: true, data: chat })
    api.saveConversationCategories.mockResolvedValue({ success: true, data: { revision: 'old' } })
    const list = current().loadConversations('other')
    const detail = current().refreshConversation(chat.id)
    const save = current().toggleStarConversation('other', 'c', false, { context: 'owner', revision: 'seen' })
    applyConversationStar('other', chat.id, true, pinnedAt)
    await Promise.all([list, detail, save])
    expect(api.saveConversationCategories).toHaveBeenCalledWith('other', 'owner', 'seen', {
      state: { type: 'pin', ref: { kind: 'chat', conversationId: 'c' }, pinned: false }
    })
    expect(api.toggleStarConversation).not.toHaveBeenCalled()
    expect(row()).toMatchObject({ starred: true, updatedAt: pinnedAt })
    expect(current().conversationCache.get(chat.id)).toMatchObject({ starred: true, updatedAt: pinnedAt })
    expect(current()._pulseItems).toMatchObject([{ spaceId: 'other', conversationId: 'c', starred: true }])
    expect(current().currentSpaceId).toBe('active')
  })

  it('repairs a missed unpin without replacing the title, reading messages or refreshing other spaces', async () => {
    applyConversationStar('other', chat.id, true, pinnedAt)
    api.listConversations.mockResolvedValue({ success: true, data: [{ ...chat, title: 'Older' }] })
    await Promise.all([refreshStarIndex(useChatStore, 'other'), refreshStarIndex(useChatStore, 'other')])
    expect(api.listConversations).toHaveBeenCalledOnce()
    expect(api.getConversation).not.toHaveBeenCalled()
    expect(row()?.title).toBe(chat.title)
    expect(row()?.starred).toBeFalsy()
    expect(current().conversationCache.get('c')?.starred).toBeFalsy()
    expect(current()._pulseItems).toEqual([])
  })

  it('merges a pin that arrives before the first list has loaded and ignores other spaces', async () => {
    useChatStore.setState({ spaceStates: new Map(), conversationCache: new Map() })
    api.listConversations.mockResolvedValue({ success: true, data: [chat] })
    current().preloadAllSpaceConversations(['other'])
    applyConversationStar('other', 'c', true, pinnedAt)
    applyConversationStar('active', 'c', false)
    await vi.waitFor(() => expect(row()).toMatchObject({ starred: true, updatedAt: pinnedAt }))
  })
})
