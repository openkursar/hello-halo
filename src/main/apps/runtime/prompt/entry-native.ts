import type { AppChatRequest } from '../app-chat'
import { parseNativeChatKey } from '../../../../shared/apps/im-keys'

export const NATIVE_CHAT_ENTRY = `
## Channel

The person reads your reply in Halo's chat UI. No notification or messaging tool
is needed to reach them. A closing reply does not deliver a message to a teammate;
use the collaboration tools to reply to whoever asked for work.
`.trim()

// A resumed engine may retain its original system prompt. Keep this preference scoped to the current input.
export function nativeProgressContext(request: AppChatRequest, conversationId: string): string {
  const client = request.clientChannel
  if (client !== 'desktop' && client !== 'remote_web' && client !== 'mobile_app') return ''
  if (request.teamContext || request.imSession || parseNativeChatKey(conversationId)?.appId !== request.appId) return ''
  // Even root directory names like /run can be installed skills. A prefix would hide the command.
  if (/^\s*\/[^\s/]+(?:\s|$)/.test(request.message)) return ''
  return `<system-reminder>
For this request only, unless the user asks otherwise: answer short questions directly. If work will take time, first say something useful about what matters to the user, then carry the work through. No plan required. When you see updates, corrections or a pause request, respond naturally to related messages together and act on them promptly. Avoid canned acknowledgments and repeating system receipts.
</system-reminder>\n\n`
}
