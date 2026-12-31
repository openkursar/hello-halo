import { getAppChatConversationId, parseNativeChatKey, resolveHttpConversationId } from '../../../shared/apps/im-keys'
import { readReminderTurn } from '../../../shared/apps/conversation-reminders'
import { directoryExcludedIds } from '../../../shared/apps/people-directory'
import { LOCAL_SESSION_CHANNEL, NATIVE_DEFAULT_CHAT_ID, NATIVE_SESSION_CHANNEL } from '../../../shared/types/im-channel'
import { getRegisteredSpaceLocation } from '../../services/space.service'
import { getAppManager } from '../manager'
import { getTeamStore } from '../team'
import { appChatRunId } from './execution-environment'
import { getImSessionRegistry } from './im-session-registry'
import { readSessionPreviewTail } from './session-store'
import type { StoredEvent } from './session-transcript'
import type { ActivityStore } from './store'
import { truncateUtf16Safe } from './text-truncate'
import { pendingWorkspaceChange, pendingWorkspaceRecovery } from './workspace-admission'

function personText(event: StoredEvent): string {
  if (event._teamOrigin || event._metadata || (event._source !== undefined && event._source !== 'direct')) return ''
  const blocks = event.message?.content
  if (event.message?.role !== 'user' || !Array.isArray(blocks) || blocks[0]?.type !== 'text') return ''
  const text = blocks[0].text
  if (typeof text !== 'string' || (!event._source && readReminderTurn(text))) return ''
  return truncateUtf16Safe(text.trim(), 256)
}

function collectOpeners(
  tail: Awaited<ReturnType<typeof readSessionPreviewTail>>, replies: Set<string>, requirePersonalSource: Set<string>, appId: string,
) {
  const previews = new Map<string, string>()
  let malformed = 0
  const inputs = new Map<string, string>()
  // Before explicit links, a batch and a restart with an unanswered input look alike.
  // Only one candidate between a complete boundary and init is unambiguous.
  let pending: string | undefined = tail.truncated ? '' : undefined
  let opener = ''
  for (const line of tail.lines) {
    if (!line) continue
    let event: StoredEvent
    try {
      event = JSON.parse(line)
      if (typeof event?.type !== 'string') throw new Error('Invalid event')
    } catch {
      malformed++
      opener = ''
      pending = ''
      continue
    }
    if (event.type === 'user' && event._isTrigger === true) {
      if (event._source === 'workspace-notice' || event._source === 'continuity-notice' || event._source === 'environment-notice') continue
      const text = personText(event)
      if (text && typeof event._inputId === 'string' && event._inputId) inputs.set(event._inputId, text)
      pending = pending === undefined ? text : ''
    } else if (event.type === 'system' && event.subtype === 'init') {
      opener = pending ?? ''
      pending = ''
    } else if (event.type === 'assistant' || event.type === 'result' || event.type === 'turn_snapshot' || event.type === 'reply_ending') {
      const id = event._replyId
      if (typeof id === 'string' && replies.has(id)) {
        const input = event._personalInputId
        const text = typeof input === 'string' ? inputs.get(input)
          : input === undefined && !requirePersonalSource.has(id) ? opener : undefined
        if (text) previews.set(id, text)
        replies.delete(id)
        if (!replies.size) break
      }
      opener = ''
      pending = event.type === 'assistant' ? '' : undefined
    } else if (event.type === 'push' || event.type === 'input_outcome') {
      if (event.type === 'push') opener = ''
      pending = undefined
    }
  }
  if (malformed) console.warn('[ChatPreview] Unreadable transcript records', { appId, malformed })
  return previews
}

export async function readChatTurnPreviews(
  store: ActivityStore,
  targets: readonly { appId: string; conversationKey: string; replyId: string; requirePersonalSource?: boolean }[],
  keyOf: (conversationId: string) => string,
): Promise<Map<string, string>> {
  const previews = new Map<string, string>()
  const registry = getImSessionRegistry()
  const manager = getAppManager()
  if (!registry || !manager || pendingWorkspaceRecovery()) return previews

  const apps = new Map<string, Map<string, Set<string>>>()
  const personalOnly = new Set<string>()
  for (const { appId, conversationKey, replyId, requirePersonalSource } of targets.slice(0, 20)) {
    if (!/^[\w-]{1,128}$/.test(appId) || !conversationKey || !replyId) continue
    const chats = apps.get(appId) ?? new Map<string, Set<string>>()
    const replies = chats.get(conversationKey) ?? new Set<string>()
    if (requirePersonalSource) personalOnly.add(replyId)
    replies.add(replyId)
    chats.set(conversationKey, replies)
    apps.set(appId, chats)
  }
  const teams = getTeamStore()
  if (!teams) return previews
  const hidden = directoryExcludedIds(teams.listDirectoryMembershipsByAppIds([...apps.keys()]))
  const reads: Promise<void>[] = []
  const results: Array<{ appId: string; channel: string; chatId: string; revision: object; found: Map<string, string> }> = []
  for (const [appId, chats] of apps) {
    if (hidden.has(appId) || pendingWorkspaceChange(appId)) continue
    try {
      const app = manager.getApp(appId)
      if (!app?.spaceId || app.spec.type !== 'automation' || app.status === 'uninstalled') continue
      manager.assertAppDataAvailable(appId)
      const defaultId = getAppChatConversationId(appId)
      const ids = [defaultId]
      if (chats.size > 1 || !chats.has(keyOf(defaultId))) ids.push(...store.listLocalChatKeys(appId))
      for (const id of ids) {
        const replies = chats.get(keyOf(id))
        if (!replies) continue
        const ref = parseNativeChatKey(id)
        if (!ref || ref.appId !== appId || !resolveHttpConversationId(appId, id).ok) continue
        const channel = ref.kind === 'default' ? NATIVE_SESSION_CHANNEL : LOCAL_SESSION_CHANNEL
        const chatId = ref.kind === 'default' ? NATIVE_DEFAULT_CHAT_ID : ref.chatId
        const record = registry.findSession(appId, channel, chatId)
        if (!record || record.source !== channel || record.chatType !== 'direct' || record.teamContext
          || (!record.messageCount && !record.lastMessage)) continue
        // The normal chat reader may repair or create a pin. Usage reads only an existing one.
        const pin = store.getSessionEnvironment(id)
        if (!pin?.spaceId || !pin.spacePath || pin.spacePath !== getRegisteredSpaceLocation(pin.spaceId)?.path) continue
        const revision = registry.getSessionRevision(appId, channel, chatId)
        if (!revision) continue
        reads.push(readSessionPreviewTail(pin.spacePath, appId, appChatRunId(id, appId)).then(tail => {
          const found = collectOpeners(tail, replies, personalOnly, appId)
          if (found.size) results.push({ appId, channel, chatId, revision, found })
        }).catch(error => {
          if (error.code !== 'ENOENT') console.warn('[ChatPreview] Transcript unavailable', { appId, reason: error.code ?? error.name })
        }))
      }
    } catch (error) {
      console.warn('[ChatPreview] Session lookup failed', { appId, reason: (error as Error).name })
    }
  }
  await Promise.all(reads)
  // A clear, deletion or uninstall while another file was reading invalidates the preview too.
  const visible = new Set(results.map(result => result.appId))
  for (const id of visible) {
    const app = manager.getApp(id)
    if (!app || app.status === 'uninstalled' || pendingWorkspaceChange(id)) visible.delete(id)
  }
  for (const { appId, channel, chatId, revision, found } of results) {
    if (!visible.has(appId) || registry.getSessionRevision(appId, channel, chatId) !== revision) continue
    for (const [replyId, text] of found) previews.set(replyId, text)
  }
  return previews
}
