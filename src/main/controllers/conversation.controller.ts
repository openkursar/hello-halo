/**		      	    				  	  	  	 		 		       	 	 	         	 	    					 
 * Conversation Controller - Unified business logic for conversation operations
 * Used by both IPC handlers and HTTP routes
 */

import {
  listConversations as serviceListConversations,
  createConversation as serviceCreateConversation,
  getConversation as serviceGetConversation,
  getConversationFrom as serviceGetConversationFrom,
  updateConversation as serviceUpdateConversation,
  deleteConversation as serviceDeleteConversation,
  addMessage as serviceAddMessage,
  updateLastMessage as serviceUpdateLastMessage,
  getMessageThoughts as serviceGetMessageThoughts,
  toggleStarConversation as serviceToggleStarConversation
} from '../services/conversation.service'
import { deleteSpaceConversation, resolveDefaultEngine, ensureEngineAvailable, assertEngineSourceSelection, getLegacyEngine, getConversationEngineMetadata } from '../services/agent'
import { isEngineId } from '../../shared/types/engine'
import { getConfig } from '../foundation/config.service'
import { getTaskStateService } from '../platform/task-state'

export interface ControllerResponse<T = unknown> {
  success: boolean
  data?: T
  error?: string
}

/**
 * List all conversations for a space
 */
export function listConversations(spaceId: string): ControllerResponse {
  try {
    const config = getConfig()
    const conversations = serviceListConversations(spaceId).map(conversation => ({
      ...conversation,
      resolvedEngineId: getConversationEngineMetadata(conversation, config)
    }))
    return { success: true, data: conversations }
  } catch (error: unknown) {
    const err = error as Error
    return { success: false, error: err.message }
  }
}

/**
 * Create a new conversation
 */
export async function createConversation(
  spaceId: string,
  title?: string,
  reasoningEffort?: unknown,
  options?: { ephemeral?: boolean }
): Promise<ControllerResponse> {
  try {
    const conversation = serviceCreateConversation(spaceId, title, reasoningEffort, { ephemeral: options?.ephemeral === true, engineId: await resolveDefaultEngine() })
    return { success: true, data: conversation }
  } catch (error: unknown) {
    const err = error as Error
    return { success: false, error: err.message }
  }
}

/**
 * Get a specific conversation
 */
export function getConversation(spaceId: string, conversationId: string, fromMessageId?: string): ControllerResponse {
  try {
    const conversation = fromMessageId
      ? serviceGetConversationFrom(spaceId, conversationId, fromMessageId)
      : serviceGetConversation(spaceId, conversationId)
    if (conversation) {
      return { success: true, data: { ...conversation, resolvedEngineId: getConversationEngineMetadata(conversation) } }
    }
    return { success: false, error: 'Conversation not found' }
  } catch (error: unknown) {
    const err = error as Error
    return { success: false, error: err.message }
  }
}

/**
 * Update a conversation
 */
export async function updateConversation(
  spaceId: string,
  conversationId: string,
  updates: Record<string, unknown>
): Promise<ControllerResponse> {
  try {
    let editable = updates
    if (['engineOverride', 'modelSourceId', 'modelId'].some(key => key in updates)) {
      const current = serviceGetConversation(spaceId, conversationId)
      if (!current) return { success: false, error: 'Conversation not found' }
      const snapshot = JSON.stringify([current.engineOverride, current.modelSourceId, current.modelId])
      if ('engineOverride' in updates) {
        const requested = updates.engineOverride
        if (requested !== null && requested !== undefined && !isEngineId(requested)) throw new Error('Unknown agent engine')
        if (isEngineId(requested)) await ensureEngineAvailable(requested)
        editable = { ...updates, engineOverride: requested ?? undefined }
      }
      const selected = { ...current, ...editable }
      const targetEngine = selected.engineOverride ?? selected.engineBinding?.engineId
        ?? (selected.engineRoutingVersion === 1 && isEngineId(selected.engineId) ? selected.engineId : getLegacyEngine())
      await assertEngineSourceSelection(targetEngine, selected, { choosingAccount: 'modelSourceId' in updates })
      const fresh = serviceGetConversation(spaceId, conversationId)
      if (!fresh || snapshot !== JSON.stringify([fresh.engineOverride, fresh.modelSourceId, fresh.modelId])) {
        throw new Error('The engine or model selection changed while saving. Please try again.')
      }
    }
    const conversation = serviceUpdateConversation(spaceId, conversationId, editable)
    if (conversation) {
      return { success: true, data: conversation }
    }
    return { success: false, error: 'Failed to update conversation' }
  } catch (error: unknown) {
    const err = error as Error
    return { success: false, error: err.message }
  }
}

/**
 * Delete a conversation
 */
export async function deleteConversation(spaceId: string, conversationId: string): Promise<ControllerResponse> {
  try {
    const result = await deleteSpaceConversation(spaceId, conversationId, () => serviceDeleteConversation(spaceId, conversationId))
    if (result) getTaskStateService()?.remove(conversationId)
    return { success: result }
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : ''
    const code = reason === 'CONVERSATION_RUNNING' || reason === 'CONVERSATION_BUSY' ? reason : 'CONVERSATION_DELETE_FAILED'
    console.warn(`[Conversation] Deletion refused conv=${conversationId} reason=${code}`)
    return { success: false, error: code }
  }
}

/**
 * Add a message to a conversation
 */
export function addMessage(
  spaceId: string,
  conversationId: string,
  message: { role: string; content: string }
): ControllerResponse {
  try {
    const newMessage = serviceAddMessage(spaceId, conversationId, message as any)
    return { success: true, data: newMessage }
  } catch (error: unknown) {
    const err = error as Error
    return { success: false, error: err.message }
  }
}

/**
 * Update the last message in a conversation
 */
export function updateLastMessage(
  spaceId: string,
  conversationId: string,
  updates: Record<string, unknown>
): ControllerResponse {
  try {
    const message = serviceUpdateLastMessage(spaceId, conversationId, updates)
    if (message) {
      return { success: true, data: message }
    }
    return { success: false, error: 'Failed to update message' }
  } catch (error: unknown) {
    const err = error as Error
    return { success: false, error: err.message }
  }
}

/**
 * Get thoughts for a specific message (lazy loading)
 */
export function getMessageThoughts(
  spaceId: string,
  conversationId: string,
  messageId: string
): ControllerResponse {
  try {
    const thoughts = serviceGetMessageThoughts(spaceId, conversationId, messageId)
    return { success: true, data: thoughts }
  } catch (error: unknown) {
    const err = error as Error
    return { success: false, error: err.message }
  }
}

/**
 * Toggle starred status on a conversation
 */
export function toggleStarConversation(
  spaceId: string,
  conversationId: string,
  starred: boolean
): ControllerResponse {
  try {
    const meta = serviceToggleStarConversation(spaceId, conversationId, starred)
    if (meta) {
      return { success: true, data: meta }
    }
    return { success: false, error: 'Conversation not found' }
  } catch (error: unknown) {
    const err = error as Error
    return { success: false, error: err.message }
  }
}
