/**
 * Conversation RPC contract (passthrough). Channels preserve their existing
 * `{ success, data } | { success, error }` return shapes verbatim.
 */
import { rawRpcMethod, type RpcResponse } from '../define'
import type { CategoryEvent, CategoryPatch, CategoryQuery, CategoryRead } from '../../types/conversation-categories'

export const conversationRpc = {
  setCategoryViews: rawRpcMethod<[spaces: string[]], RpcResponse<void>>('conversation:category-views'),
  getConversationCategories: rawRpcMethod<
    [spaceId: string, context?: string, knownRevision?: string, cursor?: CategoryQuery], RpcResponse<CategoryRead>
  >('conversation:get-categories'),
  saveConversationCategories: rawRpcMethod<
    [spaceId: string, context: string, revision: string, patch: CategoryPatch], RpcResponse<CategoryEvent>
  >('conversation:save-categories'),
  listConversations: rawRpcMethod('conversation:list'),
  createConversation: rawRpcMethod('conversation:create'),
  getConversation: rawRpcMethod('conversation:get'),
  updateConversation: rawRpcMethod('conversation:update'),
  deleteConversation: rawRpcMethod('conversation:delete'),
  addMessage: rawRpcMethod('conversation:add-message'),
  updateLastMessage: rawRpcMethod('conversation:update-last-message'),
  getMessageThoughts: rawRpcMethod('conversation:get-thoughts'),
  toggleStarConversation: rawRpcMethod('conversation:toggle-star'),
}
