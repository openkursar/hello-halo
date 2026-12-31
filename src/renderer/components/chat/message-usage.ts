import { api } from '../../api'
import type { MessageUsage } from '../../../shared/types/usage'

export type MessageUsageResult = MessageUsage | null | 'unavailable'

export async function readMessageUsage(conversationId: string, messageId: string): Promise<MessageUsageResult> {
  try {
    const result = await api.usageGetMessageUsage({ conversationId, messageIds: [messageId] })
    if (!result.success || !result.data) throw new Error('Read rejected')
    return result.data[messageId] ?? null
  } catch {
    console.warn('[Usage] Could not read usage for the selected reply')
    return 'unavailable'
  }
}
