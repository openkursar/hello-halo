/**
 * Conversation IPC Handlers
 */

import {
  listConversations,
  createConversation,
  getConversation,
  getConversationFrom,
  withImageFiles,
  deleteConversation,
  addMessage,
  updateLastMessage,
  getMessageThoughts,
  toggleStarConversation
} from '../services/conversation.service'
import { closeV2Session, resolveDefaultEngine } from '../services/agent'
import { updateConversation as updateConversationSettings } from '../controllers/conversation.controller'
import { conversationRpc } from '../../shared/rpc/contracts/conversation.contract'
import { registerRawRpcHandlers } from './rpc'

export function registerConversationHandlers(): void {
  registerRawRpcHandlers(conversationRpc, {
    setCategoryViews: async spaces => {
      const { setCategoryViews } = await import('../services/conversation-categories.service')
      setCategoryViews(spaces)
      return { success: true }
    },
    getConversationCategories: async (space, context, revision, cursor) => {
      const { readCategories } = await import('../services/conversation-categories.service')
      return readCategories(space, context, revision, cursor)
    },
    saveConversationCategories: async (space, context, revision, patch) => {
      const { writeCategories } = await import('../services/conversation-categories.service')
      return writeCategories(space, context, revision, patch)
    },

    // List conversations for a space
    listConversations: async (spaceId: string) => {
      try {
        const conversations = listConversations(spaceId)
        return { success: true, data: conversations }
      } catch (error: unknown) {
        const err = error as Error
        return { success: false, error: err.message }
      }
    },

    // Create a new conversation
    createConversation: async (spaceId: string, title?: string, reasoningEffort?: unknown, options?: { ephemeral?: boolean }) => {
      try {
        const conversation = createConversation(spaceId, title, reasoningEffort, { ephemeral: options?.ephemeral === true, engineId: await resolveDefaultEngine() })
        return { success: true, data: conversation }
      } catch (error: unknown) {
        const err = error as Error
        return { success: false, error: err.message }
      }
    },

    // Get a specific conversation
    getConversation: async (spaceId: string, conversationId: string, options?: { fromMessageId?: string }) => {
      try {
        const conversation = options?.fromMessageId
          ? getConversationFrom(spaceId, conversationId, options.fromMessageId)
          : getConversation(spaceId, conversationId)
        if (!conversation) return { success: false, error: 'Conversation not found' }
        // The desktop renderer loads stored images by file URL (remote clients get them inline).
        return { success: true, data: withImageFiles(spaceId, conversation) }
      } catch (error: unknown) {
        const err = error as Error
        return { success: false, error: err.message }
      }
    },

    // Update a conversation
    updateConversation: async (spaceId: string, conversationId: string, updates: Record<string, unknown>) => {
      try {
        return await updateConversationSettings(spaceId, conversationId, updates)
      } catch (error: unknown) {
        const err = error as Error
        return { success: false, error: err.message }
      }
    },

    // Delete a conversation
    deleteConversation: async (spaceId: string, conversationId: string) => {
      try {
        // Close the conversation's CC session (idempotent) so the subprocess
        // dies with the record instead of lingering until the idle sweep.
        closeV2Session(conversationId)
        const result = deleteConversation(spaceId, conversationId)
        return { success: true, data: result }
      } catch (error: unknown) {
        const err = error as Error
        return { success: false, error: err.message }
      }
    },

    // Add a message to a conversation
    addMessage: async (
      spaceId: string,
      conversationId: string,
      message: { role: 'user' | 'assistant' | 'system'; content: string }
    ) => {
      try {
        const newMessage = addMessage(spaceId, conversationId, message)
        return { success: true, data: newMessage }
      } catch (error: unknown) {
        const err = error as Error
        return { success: false, error: err.message }
      }
    },

    // Update the last message (for saving content and thoughts)
    updateLastMessage: async (
      spaceId: string,
      conversationId: string,
      updates: Record<string, unknown>
    ) => {
      try {
        const message = updateLastMessage(spaceId, conversationId, updates)
        return { success: true, data: message }
      } catch (error: unknown) {
        const err = error as Error
        return { success: false, error: err.message }
      }
    },

    // Get thoughts for a specific message (lazy loading)
    getMessageThoughts: async (
      spaceId: string,
      conversationId: string,
      messageId: string
    ) => {
      try {
        const thoughts = getMessageThoughts(spaceId, conversationId, messageId)
        return { success: true, data: thoughts }
      } catch (error: unknown) {
        const err = error as Error
        return { success: false, error: err.message }
      }
    },

    // Toggle starred status on a conversation
    toggleStarConversation: async (
      spaceId: string,
      conversationId: string,
      starred: boolean
    ) => {
      try {
        const meta = toggleStarConversation(spaceId, conversationId, starred)
        if (meta) {
          return { success: true, data: meta }
        }
        return { success: false, error: 'Conversation not found' }
      } catch (error: unknown) {
        const err = error as Error
        return { success: false, error: err.message }
      }
    },
  })
}
