/**
 * apps/runtime -- Inbound Dispatch
 *
 * Unified entry point for all inbound IM messages. The ImChannelManager
 * calls dispatchInboundMessage() with a normalized InboundMessage + ReplyHandle
 * plus the pre-resolved appId and instanceId (from the instance's binding).
 *
 * This module handles:
 *   1. App validation — ensure the bound App exists and has a spaceId
 *   2. Session key construction — per-app, per-channel, per-chat isolation
 *   3. Session registration — track IM sessions in the registry
 *   4. Execution — delegates to app-chat.ts for conversational AI
 *
 * Design principles:
 * - No routing logic — appId is provided by the caller (ImChannelManager)
 * - No IM protocol details — only works with InboundMessage + ReplyHandle
 * - No direct dependency on any specific adapter
 */

import type { InboundMessage, ReplyHandle, ProgressEvent } from '../../../shared/types/inbound-message'
import { randomUUID } from 'crypto'
import { app as electronApp } from 'electron'
import { resolveLocalizedText } from '../../../shared/types/ai-sources'
import type { TranscriptMessage } from '../../../shared/types/transcript'
import { buildTeamSessionKey } from '../../../shared/apps/team-types'
import { buildTeamChatKey } from '../../../shared/apps/im-keys'
import { getAppManager } from '../manager'
import { getTeamService, getTeamStore, reportingTeamName } from '../team'
import { getActiveTeamRuntime } from './team'
import { resolveTeamBacking, type TeamBacking } from './im-team-session'
import {
  sendAppChatMessage,
  buildImSessionKey,
  clearImSession,
  isAppChatConversationGenerating,
  abortAppChatTurn,
  onAppChatConversationChange,
} from './app-chat'
import type { ImSessionContext } from './im-channels/im-prompt'
import { getImSessionRegistry } from './im-session-registry'
import { getActiveImChannelManager } from './im-channels'
import { sendToRenderer } from '../../foundation/window.service'
import { broadcastToAll } from '../../http/websocket'
import { setImPermissionContext, clearImPermissionContext, type ImPermissionContext } from './im-permission-registry'
import { isOwnerUnbound, receivesImQuestions, replyScopeCovers, resolveImPermission } from './im-sender-standing'
import { setImStreamHandle, getImStreamHandle, clearImStreamHandle } from './im-stream-registry'
import { analytics } from '../../services/analytics/analytics.service'
import { AnalyticsEvents } from '../../services/analytics/types'
import { trackDigitalHumanCommunication } from '../../services/analytics/team-events'
import { truncateUtf16Safe } from './text-truncate'
import { imErrorReply, imTurnReply } from './im-error-reply'
import { startUsageDelivery } from '../../services/usage'
import { usageApp } from './usage-identity'
import { appSpecFields, recipientNameFields, teamNameFields } from '../../services/analytics/reporting-names'
import { messageSegments, pendingInputProfile } from './app-input-profile'
import type { InputProfile, InputSegment } from '../../services/agent/input-profile'
import { getSpace, getSpaceDir } from '../../services/space.service'
import {
  getPendingRelayStore,
  renderRelayContext,
  sanitizeRuntimeTags,
  buildQuoteFromMessage,
} from './pending-relays'
import { resolveTranscriptPath } from './session-store'
import { resolveImFileSend } from './im-channels/file-send-resolve'
import { maybeClaimOwner } from './im-channels/owner-claim'
import { resolveInboundIdentity } from './im-channels/identity-resolve'
import { getImChannelsPermissionDefaults } from '../../foundation/product-config'
import { hasOpenImQuestion, prepareRelayActions, RelayActionUnauthorizedError } from './relay-actions'
import { beginAppChatTurnStart, appChatMessageIdentity, getAppChatTurnIdentity, injectIntoAppChatBatch, keepStoppedInputs } from './app-chat-live-turn'
import { createTurnGate } from '../../platform/turn-gate'
import { onAgentEvent } from '../../services/agent'

// ============================================
// Constants
// ============================================

const LOG_TAG = '[Dispatch]'

const EMPTY_RESPONSE_NOTICE = {
  en: 'No answer was produced. Send a message to continue.',
  zh: '这次没有生成回答。发条消息即可继续。',
}

/**
 * Immediate ack for non-streaming IM channels — the final reply arrives as a
 * separate message later. Hardcoded Chinese like buildSupplementAck because
 * the backend does not have renderer i18n loaded.
 */
const PROCESSING_ACK = '已收到，正在处理…'

/** How long a one-shot reply may take before the sender is told their message is being worked on. */
const PROCESSING_NOTICE_DELAY_MS = 5_000

/**
 * The processing notice each conversation has waiting, so a stop or a clear can
 * take it back: arriving after "Generation stopped." it would read as the work
 * starting again.
 */
const pendingProcessingNotices = new Map<string, () => void>()

/** Take back the processing notice the conversation has waiting, if any; a stop or a clear makes it untrue. */
export function withdrawProcessingNotice(conversationId: string): void {
  pendingProcessingNotices.get(conversationId)?.()
}

/**
 * Commands that abort the current generation.
 * Slash-prefixed to avoid false triggers from normal conversation.
 */
const STOP_COMMANDS = new Set(['/halo-stop', '/halo-cancel', '/stop'])

/** Commands that clear the conversation context and start fresh. */
const CLEAR_COMMANDS = new Set(['/halo-clear', '/halo-reset', '/clear'])

/** Max characters of a supplement body shown in acks / round-switch prompts. */
const SUPPLEMENT_PREVIEW_MAX = 20

/** Beyond this count the ack switches to "last 3 + more" truncated form. */
const SUPPLEMENT_ACK_TRUNCATE_THRESHOLD = 5

/**
 * Whether a message is one of `commands` (case-insensitive, trimmed).
 *
 * A group delivers the bot only messages that mention it, so a command there
 * arrives as "@Halo AI Team /stop" — and where a bot name ends cannot be told
 * from the text, since it may contain spaces. So in a group a command also
 * counts when it ends a message that starts with a mention. The mentions are
 * never stripped from the text itself: who else a message addresses is part
 * of what the digital human should read.
 */
function isCommand(body: string, chatType: 'direct' | 'group', commands: Set<string>): boolean {
  const text = body.trim().toLowerCase()
  if (commands.has(text)) return true
  if (chatType !== 'group' || !text.startsWith('@')) return false
  const last = text.split(/\s+/).pop() ?? ''
  return last.length < text.length && commands.has(last)
}

/** Check whether a message is a stop command. */
function isStopCommand(body: string, chatType: 'direct' | 'group'): boolean {
  return isCommand(body, chatType, STOP_COMMANDS)
}

/** Check whether a message is a clear-context command. */
function isClearCommand(body: string, chatType: 'direct' | 'group'): boolean {
  return isCommand(body, chatType, CLEAR_COMMANDS)
}

/**
 * Bilingual rejection message sent when a DM is blocked by replyScope policy.
 * Hardcoded because the backend does not have renderer i18n loaded.
 */
const DM_REJECTED_MESSAGE =
  '⚠️ This bot only responds in group chats. Please contact the bot administrator for access.\n' +
  '⚠️ 该机器人仅在群聊中响应，请联系管理员开通权限。'

/** Bilingual rejection for group messages blocked by 'direct'-only scope. */
const GROUP_REJECTED_MESSAGE =
  '⚠️ This bot only responds to direct messages.\n' +
  '⚠️ 该机器人仅在私聊中响应。'

/** Bilingual confirmation pushed once after a successful owner auto-claim. */
const OWNER_CLAIMED_MESSAGE =
  '✅ You are now bound as the owner of this bot, with full access.\n' +
  '✅ 已自动绑定你为本机器人的主人，拥有完整权限。'

/**
 * Claim confirmation for group-only instances. The claiming DM itself is
 * about to be rejected by replyScope, so direct the user back to the group
 * instead of following the claim with a bare rejection.
 */
const OWNER_CLAIMED_GROUP_ONLY_MESSAGE =
  '✅ You are now bound as the owner of this bot, with full access.\n' +
  'This bot is configured to respond only in group chats — please continue there.\n' +
  '✅ 已自动绑定你为本机器人的主人，拥有完整权限。\n' +
  '本机器人配置为仅在群聊中响应，请回到群聊中使用。'

/**
 * Bilingual guide sent when permission control is on but no owner is bound
 * yet and auto-claim cannot apply (group chat, or sender ID unavailable).
 * The optional setup-guide link comes from the product config
 * (`imChannels.permissionControl.ownerSetupGuideUrl`) — enterprise builds
 * point it at their internal documentation.
 */
function buildNoOwnerGuideMessage(): string {
  const guideUrl = getImChannelsPermissionDefaults()?.ownerSetupGuideUrl
  const link = guideUrl ? `\n📖 Guide / 设置指引: ${guideUrl}` : ''
  return (
    '⚠️ This bot has no owner yet, so it cannot execute tasks.\n' +
    'Send it a direct message — the sender is bound as owner automatically. ' +
    'Or set the owner ID in Halo Settings → Message Channels.\n' +
    '⚠️ 该机器人尚未绑定主人，暂时无法执行任务。\n' +
    '请先与机器人私聊发送一条消息，发送者将自动绑定为主人；' +
    '也可在 Halo 设置 → 消息通道中手动填写主人 ID。' +
    link
  )
}

/** Min interval between no-owner guide pushes per chat — an ownerless bot in an active group would otherwise reply to every message. */
const NO_OWNER_GUIDE_INTERVAL_MS = 10 * 60 * 1000

/** Last guide push per `${instanceId}:${chatId}`. Entries go stale once an owner is bound; pruned lazily on size growth. */
const noOwnerGuideSentAt = new Map<string, number>()

function shouldSendNoOwnerGuide(instanceId: string, chatId: string): boolean {
  const key = `${instanceId}:${chatId}`
  const now = Date.now()
  const last = noOwnerGuideSentAt.get(key)
  if (last !== undefined && now - last < NO_OWNER_GUIDE_INTERVAL_MS) {
    return false
  }
  if (noOwnerGuideSentAt.size >= 1000) {
    for (const [k, t] of noOwnerGuideSentAt) {
      if (now - t >= NO_OWNER_GUIDE_INTERVAL_MS) {
        noOwnerGuideSentAt.delete(k)
      }
    }
  }
  noOwnerGuideSentAt.set(key, now)
  return true
}

// Grants outlive the turn; retain identifiers, not its message, attachments or app configuration.
function relayOwnerValidator(
  instanceId: string, appId: string, teamId: string | undefined,
  channel: string, chatId: string, senderId: string, senderName: string,
): () => boolean {
  const authorizationRevision = getActiveImChannelManager()?.getAuthorizationRevision(instanceId)
  const sessionRevision = getImSessionRegistry()?.getSessionRevision(appId, channel, chatId)
  return () => {
    const manager = getActiveImChannelManager()
    const registry = getImSessionRegistry()
    const current = manager?.getInstanceConfig(instanceId)
    const session = registry?.findSession(appId, channel, chatId)
    return authorizationRevision !== undefined && sessionRevision !== undefined &&
      manager?.getAuthorizationRevision(instanceId) === authorizationRevision &&
      registry?.getSessionRevision(appId, channel, chatId) === sessionRevision &&
      !!current?.enabled && current.appId === appId && current.teamId === teamId &&
      resolveImPermission(current, senderId, senderName).isOwner &&
      receivesImQuestions(current, session) && (session?.contactId ?? session?.chatId) === senderId
  }
}

// ============================================
// Supplement Buffer
// ============================================
//
// Reply handles stay with their messages until the shared mailbox accepts them.

interface ImHumanInput {
  requestId: string
  conversationId: string
  team?: { teamId: string; epochId: string; appId: string; recipientFence: string }
}

interface SupplementEntry {
  msg: InboundMessage
  reply: ReplyHandle
  appId: string
  instanceId: string
  identity: string
  humanInput: ImHumanInput
  /** One logical message's identity, retained across buffering. */
  messageId: string
  /** Taken back after a stop: its record already stands where it first arrived. */
  inputRecorded?: boolean
  recordedInputIds?: readonly string[]
}

const STOPPED_UNREAD = 'stopped before it was read'

function humanInputRefusal(input: ImHumanInput, conversationId = input.conversationId): string | null {
  if (input.conversationId !== conversationId) return 'conversation changed'
  const participants = getTeamService()?.participants
  if (input.team && !participants) return 'collaboration services unavailable'
  if (participants?.requestAllowed(input.requestId) === false) return 'request cancelled'
  if (input.team && getTeamStore()?.recipientFences.accepts(input.team, input.team.recipientFence) !== true) return 'recipient changed'
  return null
}

/** The reply path of a supplement taken back after a stop: its stream was already closed. */
function withoutStream(reply: ReplyHandle): ReplyHandle {
  return {
    send: text => reply.send(text),
    ...(reply.sendTyping ? { sendTyping: () => reply.sendTyping!() } : {}),
    channel: reply.channel,
    chatId: reply.chatId,
    replyTtlMs: reply.replyTtlMs,
  }
}

const supplementBuffers = new Map<string, SupplementEntry[]>()
const supplementDispatches = new Map<string, symbol>()

/** Pending receiver-local records stay out of a replacement engine until their own delivery. */
export function getPendingSupplementInputIds(conversationId: string): readonly string[] {
  return (supplementBuffers.get(conversationId) ?? []).flatMap(entry => entry.recordedInputIds ?? [])
}

function forgetSupplements(conversationId: string, entries: readonly SupplementEntry[]): void {
  const removed = new Set(entries)
  const remaining = supplementBuffers.get(conversationId)?.filter(entry => !removed.has(entry)) ?? []
  if (remaining.length > 0) supplementBuffers.set(conversationId, remaining)
  else supplementBuffers.delete(conversationId)
}

function attachmentText(files: InboundMessage['attachments'], profile?: InputProfile): string {
  if (!files?.length) return ''
  const text = '\n\n[Attached files — use the Read tool to access their content]\n'
    + files.map(file => `- [${file.type}] ${file.filename}: ${file.localPath}`).join('\n')
  profile?.add('attachment', text)
  return text
}

function supplementText(entry: SupplementEntry, profile?: InputProfile): string {
  return buildMergedMessageText([entry], entry.msg.chatType, profile) + attachmentText(entry.msg.attachments, profile)
}

const supplementGate = createTurnGate<SupplementEntry[]>({
  isBusy: isAppChatConversationGenerating,
  getJobIdentity: entries => entries[0]?.identity,
  getActiveIdentity: getAppChatTurnIdentity,
  mergeJobs: jobs => jobs.flat(),
  refreshJob: entries => {
    const rejected = entries.filter(entry => {
      const reason = humanInputRefusal(entry.humanInput)
      if (reason) console.warn(`${LOG_TAG} Stale IM input discarded: conversation=${entry.humanInput.conversationId} request=${entry.humanInput.requestId} reason=${reason}`)
      return reason !== null
    })
    if (!rejected.length) return entries
    for (const entry of rejected) forgetSupplements(entry.humanInput.conversationId, [entry])
    const kept = entries.filter(entry => !rejected.includes(entry))
    if (!kept.length) return undefined
    for (const entry of rejected) {
      try { entry.reply.streaming?.dispose?.() }
      catch (error) { console.warn(`${LOG_TAG} Stale supplement stream cleanup failed: conversation=${entry.humanInput.conversationId}`, error) }
    }
    return kept
  },
  deliverMidTurn: (conversationId, entries) => {
    if (entries[0].identity !== 'owner' && entries.some(entry => entry.msg.attachments?.length)) return false
    const messages = entries.map(entry => {
      const profile = pendingInputProfile()
      const text = supplementText(entry, profile)
      return {
        text, images: entry.msg.images, inputRecorded: entry.inputRecorded, recordedInputIds: entry.recordedInputIds,
        personal: entry.identity === 'owner',
        ...(profile ? { [messageSegments]: profile.result(text) } : {}),
      }
    })
    if (!injectIntoAppChatBatch(conversationId, messages, (indexes, recordedInputIds) =>
      returnSupplements(conversationId, indexes.map(index => entries[index]), true, indexes.map(index => recordedInputIds?.[index] ?? [])))) return false
    forgetSupplements(conversationId, entries)
    for (const entry of entries) {
      try { entry.reply.streaming?.dispose?.() } catch (error) {
        console.warn(`${LOG_TAG} Accepted supplement stream cleanup failed: conversation=${conversationId}`, error)
      }
    }
    return true
  },
  dispatch: async (conversationId, entries) => {
    forgetSupplements(conversationId, entries)
    const generation = Symbol(conversationId)
    supplementDispatches.set(conversationId, generation)
    const release = () => {
      if (supplementDispatches.get(conversationId) !== generation) return
      supplementDispatches.delete(conversationId)
      supplementGate.release(conversationId)
      supplementGate.drain(conversationId)
    }
    void dispatchSupplementBatch(conversationId, entries, release)
      .catch(error => console.error(`${LOG_TAG} Supplement dispatch failed before completion: conversation=${conversationId}`, error))
      .finally(release)
  },
}, {
  onDiscard: (entries, reason) => {
    for (const entry of entries) {
      try { entry.reply.streaming?.dispose?.() } catch (error) {
        console.warn(`${LOG_TAG} Cancelled supplement stream cleanup failed: reason=${reason}`, error)
      }
    }
  },
})

/**
 * A person stopped this chat: the owner's supplements still waiting are void and
 * stay in the record, marked; a guest's wait, without waking anything, for the
 * next turn of this chat.
 */
export function holdSupplementsAfterStop(conversationId: string): void {
  const voided: SupplementEntry[] = []
  supplementGate.discardJobs((key, entries) => {
    if (key !== conversationId || !entries.every(entry => entry.identity === 'owner')) return false
    voided.push(...entries)
    return true
  }, STOPPED_UNREAD)
  if (voided.length) {
    forgetSupplements(conversationId, voided)
    keepStoppedInputs(conversationId, [], voided.map(entry => ({ content: supplementText(entry), images: entry.msg.images })))
  }
  supplementGate.park(conversationId)
}

/** A guest's messages taken back from a stopped turn wait for the next turn of this chat, answered by a one-shot reply. */
function returnSupplements(conversationId: string, entries: readonly SupplementEntry[], recorded: boolean, recordedInputIds: readonly (readonly string[])[] = []): void {
  const returned = entries.map((entry, index) => ({
    ...entry, inputRecorded: entry.inputRecorded || recorded,
    recordedInputIds: [...new Set([...entry.recordedInputIds ?? [], ...recordedInputIds[index] ?? []])],
    reply: withoutStream(entry.reply),
  }))
  supplementBuffers.set(conversationId, [...returned, ...(supplementBuffers.get(conversationId) ?? [])])
  supplementGate.putBack(conversationId, [returned])
}

/**
 * A person's stop held these back before the engine got them (`records`: what
 * was written for them meanwhile): the owner's own words are void, kept in the
 * record and marked; a guest's wait for the next turn of this chat.
 */
function handBackSupplements(conversationId: string, entries: readonly SupplementEntry[], records: readonly TranscriptMessage[], recordedInputIds: readonly (string | undefined)[] = []): void {
  if (entries[0]?.identity !== 'owner') {
    let at = 0
    const ids = entries.map(entry => {
      if (entry.inputRecorded) return []
      const inputId = recordedInputIds[at++]
      return inputId ? [inputId] : []
    })
    returnSupplements(conversationId, entries, records.length > 0, ids)
    return
  }
  keepStoppedInputs(conversationId, records, records.length ? [] : entries
    .filter(entry => !entry.inputRecorded)
    .map(entry => ({ content: supplementText(entry), images: entry.msg.images })))
}

function truncatePreview(body: string): string {
  const trimmed = body.trim().replace(/\s+/g, ' ')
  if (trimmed.length <= SUPPLEMENT_PREVIEW_MAX) return trimmed || '(empty)'
  return truncateUtf16Safe(trimmed, SUPPLEMENT_PREVIEW_MAX) + '...'
}

function buildSupplementAck(buffer: SupplementEntry[]): string {
  const count = buffer.length

  if (count === 1) {
    return [
      '✏️ 已收到补充消息',
      '你的补充已收到，会合并理解处理。',
      '当前已收到补充：1 条',
      `• ${truncatePreview(buffer[0].msg.body)}`,
    ].join('\n')
  }

  if (count <= SUPPLEMENT_ACK_TRUNCATE_THRESHOLD) {
    const lines = buffer.map((e) => `• ${truncatePreview(e.msg.body)}`)
    return [
      '✏️ 又收到补充',
      '会把这些补充合并理解、一起回复：',
      ...lines,
    ].join('\n')
  }

  const recent = buffer.slice(-3).map((e) => `• ${truncatePreview(e.msg.body)}`)
  return [
    `✏️ 又收到补充（共 ${count} 条）`,
    '补充消息会合并处理。最近 3 条：',
    ...recent,
    '... 更多',
  ].join('\n')
}

/** Prefix pushed before the merged supplement round starts streaming. */
function buildRoundSwitchPrefix(buffer: SupplementEntry[]): string {
  const lines = buffer.map((e) => `• ${truncatePreview(e.msg.body)}`)
  return [
    '（上一轮回应已结束）',
    '',
    `现在合并处理你刚才的 ${buffer.length} 条补充：`,
    ...lines,
  ].join('\n')
}

/** Drop all buffered supplements for a conversation, disposing stream sessions. */
export function clearSupplementBuffer(conversationId: string): SupplementEntry[] {
  const entries = supplementBuffers.get(conversationId)
  if (!entries || entries.length === 0) {
    supplementBuffers.delete(conversationId)
    return []
  }
  supplementBuffers.delete(conversationId)
  supplementGate.discard(key => key === conversationId, 'conversation stopped or cleared')
  return entries
}

/** Drop supplements bound to a torn-down instance to prevent stale closure leaks. */
export function clearSupplementBuffersForInstance(instanceId: string): number {
  let dropped = 0
  for (const [conversationId, entries] of supplementBuffers) {
    const kept: SupplementEntry[] = []
    for (const e of entries) {
      if (e.instanceId === instanceId) {
        dropped++
      } else {
        kept.push(e)
      }
    }
    if (kept.length === 0) {
      supplementBuffers.delete(conversationId)
    } else if (kept.length !== entries.length) {
      supplementBuffers.set(conversationId, kept)
    }
  }
  supplementGate.discardJobs((_key, entries) => entries.every(entry => entry.instanceId === instanceId), 'IM instance stopped')
  if (dropped > 0) {
    console.log(
      `${LOG_TAG} Dropped ${dropped} buffered supplement(s) for stopped ` +
      `instance ${instanceId}`
    )
  }
  return dropped
}

/**
 * Release a chat's buffered supplements whenever it may have gone idle: its turn
 * ended, a start failed or was stopped before reaching the engine, a team wake
 * gave up its hold. Deferred so the engine's own end-of-turn bookkeeping has
 * run; the flush rechecks and waits again if the chat is still busy.
 *
 * @returns unsubscribe
 */
export function releaseSupplementsWhenIdle(): () => void {
  const stopReady = onAgentEvent(event => {
    if (event.channel === 'agent:turn-start' && !event.relayed) supplementGate.notifyReady(event.conversationId)
  })
  const stopChange = onAppChatConversationChange((conversationId) => {
    if (!supplementBuffers.has(conversationId)) return
    setImmediate(() => {
      try {
        supplementGate.drain(conversationId)
      } catch (err) {
        console.error(`${LOG_TAG} flushSupplementBuffer failed: conv=${conversationId}`, err)
      }
    })
  })
  return () => { stopReady.dispose(); stopChange() }
}

/** Merge supplement bodies. Groups get per-entry <msg-sender> tags for attribution. */
function buildMergedMessageText(
  entries: SupplementEntry[],
  chatType: 'direct' | 'group',
  profile?: InputProfile,
): string {
  const lines: string[] = []
  for (const { msg } of entries) {
    const body = sanitizeRuntimeTags(msg.body)
    const prefix = chatType === 'group' && msg.from ? `<msg-sender id="${msg.from}" name="${msg.fromName ?? msg.from}" />\n` : ''
    if (!prefix && !body) continue
    if (lines.length) profile?.add('channel', '\n')
    profile?.add('channel', prefix)
    profile?.add('user', body)
    lines.push(prefix + body)
  }
  return lines.join('\n')
}

/**
 * Drain the supplement buffer and dispatch a merged round. No-op if empty.
 * Called on every change of the chat, including ones that leave it busy (a
 * round queued, a turn begun): while it is busy the supplements stay queued,
 * and the change that frees it calls again.
 */
async function dispatchSupplementBatch(conversationId: string, entries: SupplementEntry[], onSessionRetired: () => void): Promise<void> {
  const last = entries[entries.length - 1]

  // Dispose all stream sessions except the last (used for the merged round)
  for (let i = 0; i < entries.length - 1; i++) {
    try {
      entries[i].reply.streaming?.dispose?.()
    } catch (err) {
      console.error(`${LOG_TAG} flush dispose error:`, err)
    }
  }

  const mergedAttachments = entries.flatMap((e) => e.msg.attachments ?? [])
  const mergedImages = entries.flatMap((e) => e.msg.images ?? [])
  const profile = pendingInputProfile()
  const messageText = buildMergedMessageText(entries, last.msg.chatType, profile)

  // For groups with mixed owners/guests, use the first guest as effective sender
  // so the merged round runs under guest restrictions (least privilege).
  const channelManager = getActiveImChannelManager()
  const cfgForPerm = channelManager?.getInstanceConfig(last.instanceId)
  const permEnabled = cfgForPerm?.permissionEnabled ?? false
  const ownerList = permEnabled ? cfgForPerm?.owners ?? [] : []
  let effectiveFrom = last.msg.from
  let effectiveFromName = last.msg.fromName
  let primary = last
  if (last.msg.chatType === 'group' && permEnabled && ownerList.length > 0) {
    const guestEntry = entries.find(
      (e) => e.msg.from && !ownerList.includes(e.msg.from)
    )
    if (guestEntry) {
      primary = guestEntry
      effectiveFrom = guestEntry.msg.from
      effectiveFromName = guestEntry.msg.fromName ?? guestEntry.msg.from
    }
  }

  const merged: InboundMessage = {
    body: messageText,
    from: effectiveFrom,
    fromName: effectiveFromName,
    channel: last.msg.channel,
    chatType: last.msg.chatType,
    chatId: last.msg.chatId,
    chatName: last.msg.chatName,
    messageId: last.msg.messageId,
    timestamp: Date.now(),
    ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
    ...(mergedImages.length > 0 ? { images: mergedImages } : {}),
  }

  const senderIdentity =
    last.msg.chatType === 'direct' && last.msg.from
      ? { id: last.msg.from, name: last.msg.fromName ?? last.msg.from }
      : undefined

  // Push round-switch prefix (non-fatal)
  const instance = channelManager?.getInstance(last.instanceId)
  if (instance) {
    try {
      instance.pushToChat(
        merged.chatId,
        buildRoundSwitchPrefix(entries),
        merged.chatType
      )
    } catch (err) {
      console.error(`${LOG_TAG} round-switch prefix push failed:`, err)
    }
  }

  console.log(
    `${LOG_TAG} Flushing ${entries.length} supplement(s): conv=${conversationId}, ` +
    `chat=${merged.chatId}, attachments=${mergedAttachments.length}, ` +
    `images=${mergedImages.length}`
  )

  // Dispatched in the same tick as the busy check above, which the merged round
  // skips: the turn holds the conversation from its first synchronous step, so a
  // message arriving in between waits behind it instead of starting beside it.
  await dispatchInboundMessage(merged, last.reply, last.appId, last.instanceId, {
    skipBusyCheck: true,
    humanInput: primary.humanInput,
    preBuiltMessageText: messageText,
    ...(profile ? { [messageSegments]: profile.result(messageText) } : {}),
    preBuiltSenderIdentity: senderIdentity,
    recordedMessages: entries.filter(entry => !entry.inputRecorded).map(entry => ({ content: supplementText(entry), images: entry.msg.images })),
    onSessionRetired,
    recordedInputIds: entries.flatMap(entry => entry.recordedInputIds ?? []),
    onHeldBack: (records, inputIds) => handBackSupplements(conversationId, entries, records, inputIds),
  }).catch((err) => {
    console.error(`${LOG_TAG} Supplement flush dispatch failed:`, err)
  })
}

// ============================================
// Dispatch
// ============================================

/** Internal options used by flushSupplementBuffer() for pre-merged dispatch. */
interface DispatchOptions {
  skipBusyCheck?: boolean
  humanInput?: ImHumanInput
  preBuiltMessageText?: string
  [messageSegments]?: InputSegment[]
  preBuiltSenderIdentity?: { id: string; name: string }
  recordedMessages?: import('./app-chat').AppChatRequest['recordedMessages']
  recordedInputIds?: readonly string[]
  onSessionRetired?: () => void
  /** The pre-merged messages' own handling when a person's stop holds them back on their way. */
  onHeldBack?: (records: readonly TranscriptMessage[], recordedInputIds?: readonly (string | undefined)[]) => void
}

/**
 * Dispatch an inbound IM message to a specific digital human.
 *
 * Called by the ImChannelManager's onInbound callback, which provides
 * the pre-resolved appId and instanceId from the instance's config binding.
 *
 * @param msg - Normalized inbound message from the channel adapter
 * @param reply - Reply handle for sending responses back to the IM channel
 * @param appId - Bound digital human App ID (from instance config)
 * @param instanceId - IM channel instance ID (for session tracking)
 * @param options - Internal options (set only by flushSupplementBuffer)
 */
export async function dispatchInboundMessage(
  msg: InboundMessage,
  reply: ReplyHandle,
  appId: string,
  instanceId: string,
  options: DispatchOptions = {}
): Promise<void> {
  const manager = getAppManager()
  if (!manager) {
    console.warn(`${LOG_TAG} App manager not initialized`)
    return
  }

  // Resolve the IM instance config up front — it decides whether this chat is
  // backed by a single digital human (appId) or a digital team (teamId).
  const channelManager = getActiveImChannelManager()
  let instanceCfg = channelManager?.getInstanceConfig(instanceId)

  // Team-backed instance: `appId` is the bound member, and it serves this chat
  // with a long-lived conversation epoch + team tools. The member is a real
  // digital human, so everything below (session, registry, reply, file send)
  // works on it unchanged.
  let teamBacking: TeamBacking | null = null
  if (instanceCfg?.teamId) {
    // One conversation epoch per chat: 1:1 → per person, group → per group
    // (matches how a single digital human keys IM sessions by chatId). The key
    // carries instanceId + chatType so the runtime can push this member's later
    // (woken) replies back to this exact chat.
    const chatKey = buildTeamChatKey(instanceId, msg.chatType, msg.chatId)
    teamBacking = resolveTeamBacking(instanceCfg.teamId, appId, chatKey)
    if (!teamBacking) return // The resolver logs the rejected chat and binding.
  }

  const app = manager.getApp(appId)
  if (!app) {
    console.log(
      `${LOG_TAG} No app found for appId="${appId}": ` +
      `channel=${msg.channel}, chatId=${msg.chatId}, instanceId=${instanceId}`
    )
    return
  }

  if (!app.spaceId) {
    console.warn(`${LOG_TAG} App "${app.spec.name}" (${app.id}) has no spaceId — cannot dispatch`)
    return
  }

  // Counted here, before every gate below (owner-claim, replyScope, /stop,
  // /clear, busy-buffer). This is a true arrival count: the message.sent
  // turn count downstream is a strict subset, and the gap between the two
  // is messages the channel accepted but never handed to the engine. It is
  // NOT a proxy for tool-permission denials — isOwner/guest policy (further
  // down) restricts what a sender's turn may do, it does not drop the turn.
  //
  // Skipped for flushSupplementBuffer's merged re-dispatch (skipBusyCheck):
  // each buffered message was already counted on its own original call: this
  // one re-enters with a synthetic merged body, not a new arrival.
  if (!options.skipBusyCheck) {
    void analytics.track(AnalyticsEvents.MESSAGE_RECEIVED, {
      source: 'im',
      direction: 'inbound',
      channel: msg.channel,
      chatType: msg.chatType,
      appId: app.id,
      ...appSpecFields(app),
    })
  }

  // Default 'all': instances created before the field existed must not break.
  const replyScope = instanceCfg?.replyScope ?? 'all'

  // ── Owner auto-claim / no-owner gate ──────────────────────────
  // permissionEnabled=true with empty owners means everyone is a deny-all
  // guest — including the instance creator. Since Halo is a personal client,
  // the first direct-message sender is the creator, so we bind them as owner
  // automatically. Group chats never auto-claim (first-sender-wins would be
  // unsafe); they get a throttled guide message instead.
  //
  // This gate runs BEFORE the replyScope gate: claiming is instance lifecycle
  // initialisation, replyScope is a reply policy. A 'group'-scoped instance
  // still needs its owner bound via DM — gating DMs first would make claiming
  // impossible while the group guide keeps pointing users at DMs.
  if (isOwnerUnbound(instanceCfg)) {
    if (msg.chatType === 'direct' && msg.from) {
      // A merged re-dispatch does not retry: each of its messages already did,
      // and awaiting here would reopen the gap between the flush's busy check
      // and the turn start. It runs as the guest a failed claim leaves.
      const claimed = !options.skipBusyCheck && (await maybeClaimOwner(instanceId, msg.from))
      if (claimed) {
        const confirmation = replyScope === 'group' ? OWNER_CLAIMED_GROUP_ONLY_MESSAGE : OWNER_CLAIMED_MESSAGE
        try {
          channelManager?.getInstance(instanceId)?.pushToChat(msg.chatId, confirmation, msg.chatType)
        } catch (err) {
          console.error(`${LOG_TAG} Owner-claim welcome push failed: instanceId=${instanceId}`, err)
        }
        if (replyScope === 'group') {
          // The claiming DM itself is outside the reply scope; the
          // confirmation already directs the user back to the group.
          return
        }
        // Re-read so this dispatch's permission resolution sees the new owner.
        instanceCfg = channelManager?.getInstanceConfig(instanceId)
      }
      // Claim failure (e.g. persistence error) falls through as deny-all
      // guest; the next message retries the claim.
    } else {
      console.log(
        `${LOG_TAG} Blocked: no owner bound: chatType=${msg.chatType}, ` +
        `channel=${msg.channel}, chatId=${msg.chatId}, instanceId=${instanceId}`
      )
      if (shouldSendNoOwnerGuide(instanceId, msg.chatId)) {
        reply.send(buildNoOwnerGuideMessage()).catch(() => {})
      }
      return
    }
  }

  const conversationId = teamBacking
    ? buildTeamSessionKey(app.id, teamBacking.teamId, teamBacking.epochId)
    : buildImSessionKey(app.id, msg.channel, msg.chatType, msg.chatId)
  const stopsOwnedCollaboration = isStopCommand(msg.body, msg.chatType) &&
    resolveImPermission(instanceCfg, msg.from, msg.fromName ?? msg.from).isOwner &&
    Boolean(getTeamService()?.getCollabForConversation(conversationId))

  // ── Reply scope check ──────────────────────────────────────────
  // Stopping a private turn remains possible after its question was answered.
  const registry = getImSessionRegistry()
  const scopeCoversChat = replyScopeCovers(instanceCfg, msg.chatType)
  const answersInDirectChat = !scopeCoversChat && msg.chatType === 'direct' &&
    resolveImPermission(instanceCfg, msg.from, msg.fromName ?? msg.from).isOwner &&
    (((isStopCommand(msg.body, msg.chatType) || isClearCommand(msg.body, msg.chatType)) &&
      (isAppChatConversationGenerating(conversationId) || stopsOwnedCollaboration)) ||
      (!!instanceCfg && (instanceCfg.permissionEnabled ||
        receivesImQuestions(instanceCfg, registry?.findSession(app.id, msg.channel, msg.chatId))) &&
        hasOpenImQuestion(app.id, instanceCfg.teamId)))
  if (!scopeCoversChat && !answersInDirectChat) {
    const rejectionMsg = msg.chatType === 'direct' ? DM_REJECTED_MESSAGE : GROUP_REJECTED_MESSAGE
    console.log(
      `${LOG_TAG} Blocked by replyScope: scope=${replyScope}, chatType=${msg.chatType}, ` +
      `channel=${msg.channel}, chatId=${msg.chatId}, instanceId=${instanceId}`
    )
    reply.send(rejectionMsg).catch(() => {})
    return
  }

  // ── Streaming disable check ───────────────────────────────────
  // Streaming is opt-in (default off — pipeline currently unstable). Strip the
  // streaming handle unless the instance has explicitly enabled streaming, so the
  // runtime sends only the final reply.
  if (instanceCfg?.streaming !== true && reply.streaming) {
    reply = { ...reply, streaming: undefined }
  }

  // Register session in ImSessionRegistry (idempotent — updates lastActiveAt on repeat)
  if (registry) {
    const displayName = msg.chatName ?? msg.fromName ?? msg.chatId
    registry.register(app.id, msg.channel, msg.chatId, msg.chatType, instanceId, {
      displayName,
      teamContext: teamBacking ? { teamId: teamBacking.teamId, epochId: teamBacking.teamContext.epochId } : undefined,
      lastSender: msg.fromName,
      lastMessage: truncateUtf16Safe(msg.body, 50),
      ...(msg.chatType === 'direct' && msg.from ? { contactId: msg.from } : {}),
    })

    // Notify renderer of session update for real-time panel refresh
    const sessionEvent = {
      appId: app.id,
      channel: msg.channel,
      chatId: msg.chatId,
      chatType: msg.chatType,
      instanceId,
      lastMessage: truncateUtf16Safe(msg.body, 50),
      lastSender: msg.fromName,
    }
    sendToRenderer('app:im-session-updated', sessionEvent)
    broadcastToAll('app:im-session-updated', sessionEvent)
  }

  // ── Stop command: abort generation; the owner's waiting supplements are void, a guest's wait ──
  if (isStopCommand(msg.body, msg.chatType)) {
    withdrawProcessingNotice(conversationId)
    const waiting = supplementBuffers.get(conversationId)?.length ?? 0
    const isActive = isAppChatConversationGenerating(conversationId)
    if (!isActive) holdSupplementsAfterStop(conversationId)
    if (isActive || stopsOwnedCollaboration) {
      console.log(
        `${LOG_TAG} Stop command received: channel=${msg.channel}, chatId=${msg.chatId}, ` +
        `session=${conversationId}, waitingSupplements=${waiting}`
      )
      try {
        // Reaches a message still on its way to the engine as well as a turn
        // already running: both read as busy above, so both must be stoppable.
        const stream = getImStreamHandle(conversationId)
        const delivery = stream?.stopLongReply?.()
        if (delivery) clearImStreamHandle(conversationId)
        await abortAppChatTurn(conversationId, 'user')
        if (!(await delivery)) await reply.send('Generation stopped.')
      } catch (err) {
        console.error(`${LOG_TAG} Failed to stop generation: session=${conversationId}`, err)
        await reply.send('Failed to stop generation.').catch(() => {})
      }
    } else {
      await reply.send('No active generation to stop.').catch(() => {})
    }
    return
  }

  // ── Clear command: reset context, silently drop buffered supplements ──
  if (isClearCommand(msg.body, msg.chatType)) {
    withdrawProcessingNotice(conversationId)
    const dropped = clearSupplementBuffer(conversationId)
    console.log(
      `${LOG_TAG} Clear command received: channel=${msg.channel}, chatId=${msg.chatId}, ` +
      `session=${conversationId}, droppedSupplements=${dropped.length}`
    )
    try {
      if (teamBacking) {
        // Team-backed: seal THIS chat's conversation epoch so the next message
        // starts a fresh one (the team's equivalent of clearing chat context).
        // Only this chat's epoch is affected — other chats keep their context.
        const sessionRevision = registry?.getSessionRevision(app.id, msg.channel, msg.chatId)
        await getActiveTeamRuntime()?.sealConversationEpoch(
          teamBacking.teamId, teamBacking.epochId, 'cleared', 'Cleared by user'
        )
        // Member-session closure can yield to a successor at the same registry address.
        if (sessionRevision !== undefined && registry?.getSessionRevision(app.id, msg.channel, msg.chatId) === sessionRevision) {
          registry.resetActivity(app.id, msg.channel, msg.chatId)
        } else {
          console.warn(
            `${LOG_TAG} Skipped stale clear activity reset: session=${conversationId}, ` +
            `appId=${app.id}, channel=${msg.channel}, chatId=${msg.chatId}, instanceId=${instanceId}, ` +
            'reason=session revision changed or is missing'
          )
        }
      } else {
        await clearImSession(app.id, app.spaceId!, msg.channel, msg.chatType, msg.chatId)
      }
      clearImPermissionContext(conversationId)
      // Undelivered relay context belongs to the discarded conversation.
      getPendingRelayStore()?.clear(conversationId)
      await reply.send('Context cleared. Starting a fresh conversation.')
    } catch (err) {
      console.error(`${LOG_TAG} Failed to clear context: session=${conversationId}`, err)
      await reply.send('Failed to clear context. Please try again.').catch(() => {})
    }
    return
  }

  let humanInput = options.humanInput
  if (!humanInput) {
    const target = teamBacking ? { teamId: teamBacking.teamId, epochId: teamBacking.epochId, appId: app.id } : undefined
    const store = target ? getTeamStore() : null
    if (target && !store) {
      console.warn(`${LOG_TAG} IM input refused: conversation=${conversationId} reason=team store unavailable`)
      await reply.send('This team is temporarily unavailable. Please try again shortly.').catch(() => {})
      return
    }
    humanInput = { requestId: randomUUID(), conversationId,
      ...(target ? { team: { ...target, recipientFence: store!.recipientFences.read(target) } } : {}) }
  }
  const inputRefusal = humanInputRefusal(humanInput, conversationId)
  if (inputRefusal) {
    console.warn(`${LOG_TAG} IM input discarded: conversation=${conversationId} request=${humanInput.requestId} reason=${inputRefusal}`)
    try { reply.streaming?.dispose?.() }
    catch (error) { console.warn(`${LOG_TAG} Stale IM stream cleanup failed: conversation=${conversationId}`, error) }
    return
  }
  const acceptedInput = humanInput
  const imMessageId = randomUUID()
  const teamName = teamBacking ? reportingTeamName(teamBacking.teamId) : undefined
  // Counted once the receiver's mailbox accepts this original message, before
  // any busy-window merge. The platform is the channel; the entry is IM.
  const reportConsultation = (): void => {
    trackDigitalHumanCommunication({
      messageId: imMessageId,
      scope: teamBacking ? 'team' : 'standalone',
      ...(teamBacking ? { teamId: teamBacking.teamId } : {}),
      ...teamNameFields(teamBacking?.teamId, teamName),
      senderType: 'human',
      recipientType: 'digital_human',
      recipientAppId: app.id,
      ...recipientNameFields(app),
      channel: 'im',
      imProvider: msg.channel,
      messageKind: 'message',
    })
  }

  // ── Supplement buffering (busy → buffer, flush after generation ends) ──
  // "Busy" covers an autonomous turn too: starting a round while one is running
  // would let that turn claim this message's round and answer the wrong thing.
  if (!options.skipBusyCheck && isAppChatConversationGenerating(conversationId)) {
    const permission = resolveImPermission(instanceCfg, msg.from, msg.fromName ?? msg.from)
    const entry: SupplementEntry = { msg, reply, appId, instanceId, identity: appChatMessageIdentity(permission), humanInput: acceptedInput, messageId: imMessageId }
    const buffer = supplementBuffers.get(conversationId) ?? []
    buffer.push(entry)
    supplementBuffers.set(conversationId, buffer)

    let disposition: Awaited<ReturnType<typeof supplementGate.deliver>>
    try {
      disposition = await supplementGate.deliver(conversationId, [entry])
    } catch (error) {
      forgetSupplements(conversationId, [entry])
      console.error(`${LOG_TAG} Supplement was not accepted: conversation=${conversationId}`, error)
      await reply.send('This conversation has too many pending messages. Please try again shortly.')
      return
    }
    reportConsultation()

    // Ack via proactive push (non-fatal)
    const ackInstance = channelManager?.getInstance(instanceId)
    if (ackInstance) {
      try {
        ackInstance.pushToChat(msg.chatId, disposition === 'mid_turn'
          ? '✏️ 已加入正在进行的处理'
          : buildSupplementAck(supplementBuffers.get(conversationId) ?? [entry]), msg.chatType)
      } catch (err) {
        console.error(`${LOG_TAG} Supplement ack push failed:`, err)
      }
    }

    console.log(
      `${LOG_TAG} Buffered as supplement: conv=${conversationId}, ` +
      `bufferSize=${buffer.length}, msgLen=${msg.body.length}`
    )
    return
  }

  // ── Identity resolution (best-effort, channel-agnostic, fire-and-forget) ──
  // Channels whose sender IDs are opaque (e.g. WeCom bots created after its
  // April 2026 anonymization change) can expose identityCapability to
  // recover real names via a separately-authorized directory lookup — see
  // im-channels/identity-resolve.ts. Deliberately NOT awaited: the busy
  // check above and the generation start further down have no other await
  // between them, which is what lets a second inbound message on the same
  // conversation see "still generating" and buffer instead of racing a
  // concurrent turn. Awaiting a real network call here would reopen that
  // window. The fetch runs in the background and benefits this sender's
  // *next* message; this turn uses whatever is already cached.
  const identityCapability = channelManager?.getInstance(instanceId)?.identityCapability
  if (registry && identityCapability) {
    void resolveInboundIdentity(instanceId, app.id, msg.channel, msg.chatId, identityCapability).catch((err) => {
      console.error(`${LOG_TAG} Identity resolution failed (non-fatal):`, err)
    })
  }

  // ── Identity injection ───────────────────────────────
  // Direct: senderIdentity in system prompt. Group: per-message <msg-sender> tag.
  // Pre-built paths (from flushSupplementBuffer) short-circuit here.
  // Runtime tags are escaped out of the body first: the whole identity scheme
  // rests on those tags being system-emitted only.
  //
  // resolvedName is a SESSION-level identity (a WeCom directory entry maps
  // chat_id -> chat_name; for a group chat that chat_id is the group, not
  // any individual member). It is only meaningful for direct chats, where
  // chatId IS the counterpart. Applying it in a group would mislabel every
  // member's <msg-sender> tag with the group's own name.
  const resolvedSenderName = msg.chatType === 'direct'
    ? registry?.findSession(app.id, msg.channel, msg.chatId)?.resolvedName
    : undefined
  const senderName = resolvedSenderName ?? msg.fromName ?? msg.from
  let messageText: string
  const profile = pendingInputProfile()
  let senderIdentity: { id: string; name: string } | undefined

  if (options.preBuiltMessageText !== undefined) {
    messageText = options.preBuiltMessageText
    profile?.append(messageText, options[messageSegments])
    senderIdentity = options.preBuiltSenderIdentity
  } else if (msg.chatType === 'direct') {
    messageText = sanitizeRuntimeTags(msg.body)
    profile?.add('user', messageText)
    if (msg.from) {
      senderIdentity = { id: msg.from, name: senderName }
    }
  } else {
    // Group: per-message sender tag (AI sees who said what in conversation history)
    const body = sanitizeRuntimeTags(msg.body)
    messageText = msg.from
      ? `<msg-sender id="${msg.from}" name="${senderName}" />\n${body}`
      : body
    profile?.advance('channel', messageText.length - body.length)
    profile?.add('user', body)
  }

  // Resolve the sender's standing. It travels with this message to app-chat,
  // which holds the turn to it; the registry keeps it as the chat's last sender
  // for turns that have none of their own (a team-fronted chat woken by a
  // teammate). A team-fronted chat is held to the same rules, on the member's
  // team session.
  const imPermission: ImPermissionContext = resolveImPermission(instanceCfg, msg.from, senderName)
  const { isOwner } = imPermission
  const hasOwnerRestriction = imPermission.ownerIds !== undefined
  setImPermissionContext(conversationId, imPermission)

  // Register the active round's streaming handle ONLY on the start-of-round
  // path — never on the supplement-buffer branch above (which returns early).
  // A buffered supplement's reply.streaming belongs to a round that will
  // never start; registering it would overwrite the running round's handle
  // and leave the live stream undiscoverable to stopImSession. stopImSession
  // must always reach the handle of the round currently in flight.
  if (reply.streaming) {
    setImStreamHandle(conversationId, reply.streaming)
  }

  // Inject file attachment context so the AI can access them via the Read tool.
  // Images are passed separately as multimodal input (see `images` below);
  // files and videos are described here so the AI knows to use Read/Bash.
  messageText += attachmentText(msg.attachments, profile)

  // ── Cross-session relay context ───────────────────────
  // Only notify_bot pushes and private owner questions enter the AI's context;
  // automatic run results remain in the record the person reads.
  //
  // Appended, never prefixed: position 0 belongs to <msg-sender> (the identity
  // rules define authority by position), and a prefix would also break slash
  // commands and skills, which must start the message.
  //
  // Events are committed only once the engine accepts the message, so any
  // failure in between re-delivers them with the next inbound message.
  const recordedMessage = messageText
  const relayStore = getPendingRelayStore()
  const receivesActions = msg.chatType === 'direct' && isOwner && !!instanceCfg &&
    receivesImQuestions(instanceCfg, registry?.findSession(app.id, msg.channel, msg.chatId))
  const pendingRelays = (relayStore?.peek(conversationId) ?? [])
    .filter(event => receivesActions || event.kind !== 'push' || !event.action)
  let relayIdsToCommit: string[] = []

  // Resolve file-send capability for this chat (absent for text-only channels).
  // A later runtime-woken turn of a team-backed chat must resolve this the same
  // way — see resolveImFileSend for why a divergence is fatal, not cosmetic.
  const imFileSend = resolveImFileSend({
    instanceId,
    chatId: msg.chatId,
    chatType: msg.chatType,
    spaceDir: getSpaceDir(app.spaceId!),
  })

  // Build IM session context for system prompt injection.
  // Resolves display name with priority: customName > resolvedName > chatName > fromName > chatId.
  // customName is user-set in the UI; resolvedName is auto-recovered via a channel's
  // optional identity resolution (see im-channels/identity-resolve.ts); chatName comes
  // from the IM platform (often unavailable for group chats in WeCom); fromName/chatId
  // are fallbacks.
  const registeredSession = registry?.findSession(app.id, msg.channel, msg.chatId)
  const sessionDisplayName = registeredSession?.customName
    || registeredSession?.resolvedName
    || msg.chatName
    || msg.fromName
    || msg.chatId
  const imSession: ImSessionContext = {
    channel: msg.channel,
    chatType: msg.chatType,
    displayName: sessionDisplayName,
    sessionId: `${instanceId}:${msg.chatId}`,
    senderIdentity,
  }

  console.log(
    `${LOG_TAG} Routing: channel=${msg.channel}, chatId=${msg.chatId}, ` +
    `chatType=${msg.chatType}, instanceId=${instanceId} → ` +
    `app="${app.spec.name}" (${app.id}), session=${conversationId}, msgLen=${msg.body.length}, ` +
    `attachments=${msg.attachments?.length ?? 0}, images=${msg.images?.length ?? 0}, ` +
    `fileSend=${imFileSend ? 'yes' : 'no'}, ` +
    `sender=${msg.from}(${senderName}), isOwner=${isOwner}`
  )

  // A stream shows at once that the message is being worked on, in the reply
  // itself. A one-shot reply (streaming off, or stripped in a group without
  // quote reply) would need a message of its own: sent only once the answer
  // has been slow to come — a quick answer needs nothing before it — and never
  // where the owner turned the notice off.
  let processingNotice: ReturnType<typeof setTimeout> | undefined
  if (reply.streaming) {
    reply.streaming.update({ type: 'status', text: PROCESSING_ACK }).catch(() => {})
  } else if (instanceCfg?.processingNotice !== false) {
    processingNotice = setTimeout(() => { reply.send(PROCESSING_ACK).catch(() => {}) }, PROCESSING_NOTICE_DELAY_MS)
  }
  const settleProcessingNotice = (): void => {
    clearTimeout(processingNotice)
    if (pendingProcessingNotices.get(conversationId) === settleProcessingNotice) pendingProcessingNotices.delete(conversationId)
  }
  if (processingNotice) pendingProcessingNotices.set(conversationId, settleProcessingNotice)

  // A person's stop held this message back before the engine got it.
  const handBack = (records: readonly TranscriptMessage[], inputIds?: readonly (string | undefined)[]): void => {
    if (options.onHeldBack) options.onHeldBack(records, inputIds)
    else handBackSupplements(conversationId, [{ msg, reply, appId, instanceId, identity: appChatMessageIdentity(imPermission), humanInput: acceptedInput, messageId: imMessageId }], records, inputIds)
  }

  // Listener startup may await; the existing hold keeps supplements and stop/clear safe.
  const turnStart = beginAppChatTurnStart(conversationId)
  try {
    if (pendingRelays.length > 0) {
      try {
        const actions = receivesActions && pendingRelays.some(event => event.kind === 'push' && event.action)
          ? await prepareRelayActions(pendingRelays, relayOwnerValidator(
            instanceId, app.id, instanceCfg?.teamId, msg.channel, msg.chatId, msg.from, senderName,
          ))
          : undefined
        const spacePath = getSpace(app.spaceId!)?.path ?? ''
        const relayContext = renderRelayContext(pendingRelays, {
          includeOrigin: isOwner,
          allowTranscript: hasOwnerRestriction && isOwner,
          resolveTranscriptPath: spacePath
            ? (e) => resolveTranscriptPath(spacePath, e.source.appId, e.source.runId)
            : undefined,
          actions,
        })
        const relay = `\n\n${relayContext}`
        profile?.add('relay', relay)
        messageText += relay
        relayIdsToCommit = pendingRelays.map(e => e.id)
      } catch (err) {
        if (!turnStart.cancelled) {
          if (err instanceof RelayActionUnauthorizedError) throw err
          throw new Error('The question context could not be prepared; pending messages are retained. Please answer in Halo.')
        }
      }
    }
    if (turnStart.cancelled) {
      console.warn(`${LOG_TAG} Message stopped during relay preparation: session=${conversationId}`)
      try {
        reply.streaming?.dispose?.()
      } catch (err) {
        console.warn(`${LOG_TAG} Stopped reply stream could not be disposed: session=${conversationId}`, err)
      } finally {
        if (reply.streaming && getImStreamHandle(conversationId) === reply.streaming) clearImStreamHandle(conversationId)
      }
      if (turnStart.stoppedBy === 'user') handBack([])
      return
    }
    await sendAppChatMessage({
      humanInput: true,
      replyOnEmpty: true,
      collaborationRequestId: acceptedInput.requestId,
      messageId: imMessageId,
      // A merged flush already counted each original message when it was buffered.
      ...(!options.skipBusyCheck ? { onAdmitted: reportConsultation } : {}),
      turnStart,
      onSessionRetired: options.onSessionRetired,
      onHeldBack: handBack,
      appId: app.id,
      spaceId: app.spaceId,
      message: messageText,
      ...(profile ? { [messageSegments]: profile.result(messageText) } : {}),
      recorded: { content: recordedMessage },
      recordedMessages: options.recordedMessages,
      recordedInputIds: options.recordedInputIds,
      conversationId,
      images: msg.images,
      attachedFiles: msg.attachments?.map(a => a.localPath),
      imFileSend,
      senderIdentity,
      imSession,
      imPermission,
      // Team-backed chat: hand the member its team context (tools + Entry + the
      // long-lived conversation epoch). Absent for single-human chats. A guest
      // is someone nobody here vouched for, so their request is stamped as a
      // guest's: whatever this turn sets in motion — a teammate it is handed to,
      // a check, a question — stays a guest's request.
      ...(teamBacking
        ? { teamContext: { ...teamBacking.teamContext, requestId: acceptedInput.requestId, recipientFence: acceptedInput.team?.recipientFence,
          ...(!isOwner ? { origin: 'guest' as const } : {}) } }
        : {}),

      // IM has no Deep Thinking toggle, so replies take the same extended
      // thinking this digital human's scheduled runs get.
      thinkingEnabled: true,

      // Relay origin for pushes this run makes. Captured from the raw inbound
      // body (assembled text carries runtime tags and, after a relay was
      // consumed, the previous hop's block). The subject is set for group chats
      // too, unlike senderIdentity, which is deliberately direct-only.
      relayOrigin: {
        subject: msg.from ? { id: msg.from, name: senderName } : undefined,
        quote: buildQuoteFromMessage(msg.body, senderName),
      },

      // Relay events are consumed only when the engine has taken the message:
      // from here on the appended block lives in its history permanently.
      onMessageAccepted: relayIdsToCommit.length > 0
        ? () => relayStore?.commit(conversationId, relayIdsToCommit)
        : undefined,

      // Forward progress events to streaming handle (if channel supports streaming)
      onProgress: reply.streaming
        ? (event: ProgressEvent) => {
            reply.streaming!.update(event).catch((err: Error) => {
              console.error(
                `${LOG_TAG} streaming.update failed: channel=${reply.channel}, chatId=${reply.chatId}`,
                err
              )
            })
          }
        : undefined,

      onWorkProgress: reply.streaming?.updateWork
        ? event => {
            reply.streaming!.updateWork!(event).catch((error: Error) => {
              console.error(`${LOG_TAG} Work update failed: channel=${reply.channel}, chatId=${reply.chatId}`, error)
            })
          }
        : undefined,

      // Use streaming.finish when available, else fall back to one-shot send
      onReply: (finalContent, ending, deliveryKey) => {
        settleProcessingNotice()
        void analytics.track(AnalyticsEvents.MESSAGE_SENT, {
          source: 'im-reply',
          direction: 'outbound',
          channel: msg.channel,
          chatType: msg.chatType,
          appId: app.id,
          ...appSpecFields(app),
        })

        // An empty answer must still close the channel's live reply.
        const replyText = ending
          ? imTurnReply(finalContent, ending)
          : finalContent.trim() ? finalContent : resolveLocalizedText(EMPTY_RESPONSE_NOTICE, electronApp.getLocale())
        const sendFn = reply.streaming
          ? () => reply.streaming!.finish(replyText)
          : () => reply.send(replyText)
        const delivery = startUsageDelivery({ workKind: teamBacking ? 'team' : 'human_chat', trigger: 'im_message',
          initiator: isOwner ? 'owner' : 'guest', channel: 'im', conversationId,
          team: teamBacking ? { key: teamBacking.teamId } : undefined, epochId: teamBacking?.epochId,
          app: usageApp(app), workspace: app.spaceId ? { key: app.spaceId } : undefined }, 'im', deliveryKey ?? null)
        sendFn().then(() => {
          delivery?.('accepted')
          // One reply per logical message, counted only once the platform accepted it.
          trackDigitalHumanCommunication({
            messageId: randomUUID(),
            scope: teamBacking ? 'team' : 'standalone',
            ...(teamBacking ? { teamId: teamBacking.teamId } : {}),
            ...teamNameFields(teamBacking?.teamId, teamName),
            senderType: 'digital_human',
            recipientType: 'human',
            senderAppId: app.id,
            channel: 'im',
            imProvider: msg.channel,
            messageKind: 'reply',
          })
        }).catch((err: Error) => {
          delivery?.('failed')
          console.error(
            `${LOG_TAG} Reply failed: channel=${reply.channel}, chatId=${reply.chatId}`,
            err
          )
        })
      },
    })
  } catch (err) {
    settleProcessingNotice()
    console.error(
      `${LOG_TAG} Execution failed: app=${app.id}, channel=${msg.channel}, chatId=${msg.chatId}`,
      err
    )
    // Attempt to send error notification back to the IM channel.
    // If streaming was started, we MUST finish the stream rather than sending a
    // separate one-shot reply — otherwise WeCom receives an unterminated stream
    // plus a duplicate message, garbling the user's chat.
    try {
      const errorMsg = imErrorReply(err)
      if (reply.streaming) {
        await reply.streaming.finish(errorMsg)
      } else {
        await reply.send(errorMsg)
      }
    } catch {
      // Reply channel may be unavailable — nothing more we can do
    }
  } finally {
    settleProcessingNotice()
    // A turn that only asked an out-of-band question can end without a normal text reply.
    if (reply.streaming?.updateWork) reply.streaming.dispose?.()
    turnStart.end()
  }
}
