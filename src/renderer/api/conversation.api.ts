/**
 * conversationApi — conversation domain slice of the unified api object.
 * Split from the monolithic api/index.ts; transport branch (IPC vs HTTP) preserved.
 */
import {
  httpRequest,
  isElectron,
  onEvent,
} from './_shared'
import { ensureExtendedServicesReady } from './bootstrap-ready'
import type { CategoryEvent, CategoryPatch, CategoryQuery, CategoryRead } from '../../shared/types/conversation-categories'
import type {
  ApiResponse,
} from './_shared'
import type { ReasoningEffortLevel } from '../../shared/constants/reasoning-effort'

export const conversationApi = {
  // ===== Conversation =====
  setCategoryViews: async (spaces: string[]) => {
    await ensureExtendedServicesReady()
    return window.halo.setCategoryViews(spaces)
  },
  getConversationCategories: async (
    spaceId: string,
    context?: string,
    knownRevision?: string,
    cursor: CategoryQuery = { limits: {}, refs: [] }
  ): Promise<ApiResponse<CategoryRead>> => {
    if (isElectron()) {
      await ensureExtendedServicesReady()
      return window.halo.getConversationCategories(spaceId, context, knownRevision, cursor)
    }
    return httpRequest('POST', `/api/spaces/${encodeURIComponent(spaceId)}/conversation-categories/read`, { context, knownRevision, cursor })
  },

  saveConversationCategories: async (
    spaceId: string,
    context: string,
    revision: string,
    patch: CategoryPatch
  ): Promise<ApiResponse<CategoryEvent>> => {
    if (isElectron()) {
      await ensureExtendedServicesReady()
      return window.halo.saveConversationCategories(spaceId, context, revision, patch)
    }
    return httpRequest('PATCH', `/api/spaces/${encodeURIComponent(spaceId)}/conversation-categories`, { context, revision, patch })
  },

  onConversationCategoriesChanged: (callback: (event: CategoryEvent) => void): (() => void) =>
    onEvent('conversation:categories-changed', callback),

  listConversations: async (spaceId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.listConversations(spaceId)
    }
    return httpRequest('GET', `/api/spaces/${spaceId}/conversations`)
  },

  /** `ephemeral`: for a view that shows its own transcript — never listed, deleted with the view. */
  createConversation: async (
    spaceId: string,
    title?: string,
    reasoningEffort?: ReasoningEffortLevel,
    options?: { ephemeral?: boolean }
  ): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.createConversation(spaceId, title, reasoningEffort, options)
    }
    return httpRequest('POST', `/api/spaces/${spaceId}/conversations`, { title, reasoningEffort, ...options })
  },

  /** `fromMessageId`: return messages from that one on, marked with `messagesFrom` (whole list if unknown). */
  getConversation: async (
    spaceId: string,
    conversationId: string,
    options?: { fromMessageId?: string }
  ): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.getConversation(spaceId, conversationId, options)
    }
    const from = options?.fromMessageId ? `?from=${encodeURIComponent(options.fromMessageId)}` : ''
    return httpRequest('GET', `/api/spaces/${spaceId}/conversations/${conversationId}${from}`)
  },

  updateConversation: async (
    spaceId: string,
    conversationId: string,
    updates: Record<string, unknown>
  ): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.updateConversation(spaceId, conversationId, updates)
    }
    return httpRequest(
      'PUT',
      `/api/spaces/${spaceId}/conversations/${conversationId}`,
      updates
    )
  },

  deleteConversation: async (
    spaceId: string,
    conversationId: string
  ): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.deleteConversation(spaceId, conversationId)
    }
    return httpRequest(
      'DELETE',
      `/api/spaces/${spaceId}/conversations/${conversationId}`
    )
  },

  addMessage: async (
    spaceId: string,
    conversationId: string,
    message: { role: string; content: string }
  ): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.addMessage(spaceId, conversationId, message)
    }
    return httpRequest(
      'POST',
      `/api/spaces/${spaceId}/conversations/${conversationId}/messages`,
      message
    )
  },

  updateLastMessage: async (
    spaceId: string,
    conversationId: string,
    updates: Record<string, unknown>
  ): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.updateLastMessage(spaceId, conversationId, updates)
    }
    return httpRequest(
      'PUT',
      `/api/spaces/${spaceId}/conversations/${conversationId}/messages/last`,
      updates
    )
  },

  getMessageThoughts: async (
    spaceId: string,
    conversationId: string,
    messageId: string
  ): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.getMessageThoughts(spaceId, conversationId, messageId)
    }
    return httpRequest(
      'GET',
      `/api/spaces/${spaceId}/conversations/${conversationId}/messages/${messageId}/thoughts`
    )
  },

  toggleStarConversation: async (
    spaceId: string,
    conversationId: string,
    starred: boolean
  ): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.toggleStarConversation(spaceId, conversationId, starred)
    }
    return httpRequest(
      'POST',
      `/api/spaces/${spaceId}/conversations/${conversationId}/star`,
      { starred }
    )
  },

}
