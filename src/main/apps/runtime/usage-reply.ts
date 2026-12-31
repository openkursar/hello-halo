import { randomUUID } from 'node:crypto'
import type { SdkReplyUsage } from '../../services/agent'
import type { SessionWriter } from './session-store'

export function trackUsageReply() {
  let replyId: string | undefined
  let linkUsage: ((messageId: string) => void) | undefined
  let personalInputId: string | null | undefined
  return {
    reset(usage?: SdkReplyUsage, inputId?: string | null) {
      replyId = undefined
      linkUsage = usage?.linkReply
      personalInputId = inputId
    },
    record(writer: SessionWriter, event: Record<string, unknown>) {
      const { type } = event
      const canStartReply = type === 'assistant' || type === 'turn_snapshot'
        || (type === 'result' && (typeof event.result === 'string' && !!event.result.trim() || Array.isArray(event.errors) && event.errors.length > 0))
        || (type === 'reply_ending' && (typeof event.teamTurnTimeoutMs === 'number' || typeof event.content === 'string' && !!event.content.trim()))
      if (linkUsage && canStartReply) replyId ??= `reply-${randomUUID()}`
      const id = canStartReply || type === 'result' || type === 'reply_ending' ? replyId : undefined
      // Only the first saved reply event owns this link. Null explicitly rules out a legacy guess.
      const written = writer.writeEvent(id ? {
        ...event, _replyId: id,
        ...(linkUsage && personalInputId !== undefined ? { _personalInputId: personalInputId } : {}),
      } : event)
      if (written && id && linkUsage) {
        linkUsage(id)
        linkUsage = undefined
      }
      return written
    },
  }
}
