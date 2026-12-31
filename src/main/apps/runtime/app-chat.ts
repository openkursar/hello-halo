/**
 * apps/runtime -- App Chat
 *
 * Interactive chat entry point for automation Apps.
 * Allows users to chat with an App's AI agent in real-time,
 * reusing the main Agent's session + consumption machinery.
 *
 * This is separate from execute.ts (scheduled runs):
 * - execute.ts:  Automated runs triggered by schedule/events, batch processing
 * - app-chat.ts: Interactive chat triggered by user, real-time streaming
 *
 * The V2 session is keyed by "app-chat:{appId}" for reuse across messages.
 * Messages are persisted to JSONL ({spacePath}/.halo/apps/{appId}/runs/chat.jsonl)
 * for reload recovery. Session IDs are persisted for SDK-level resume when the
 * V2 process is rebuilt (idle timeout, crash, config change).
 *
 * Design:
 * - This module owns the *entry* half: prompt assembly, tool/permission
 *   envelope, credentials, and dispatching the message.
 * - Consumption is the shared persistent consumer (services/agent/session-
 *   consumer.ts), so CC output produced between messages — a finished
 *   background task, a team agent's turn — is read as it appears instead of
 *   waiting in the pipe for the next message to pick up as its own answer.
 * - Turn results land in the app-chat sink (app-chat-sink.ts): JSONL
 *   persistence plus delivery to whoever sent the message.
 * - Renderer events flow via the virtual conversationId "app-chat:{appId}";
 *   the frontend subscribes to agent:* filtered by it.
 */

import { writeFile } from 'fs/promises'
import { basename, join } from 'path'
import { randomUUID } from 'crypto'
import { getAppManager } from '../manager'
import { analytics } from '../../services/analytics/analytics.service'
import { AnalyticsEvents } from '../../services/analytics/types'
import {
  trackDigitalHumanCommunication,
  trackTeamMemberRunFinished,
  trackTeamMemberRunStarted,
  type TeamMemberRunStatus,
  type TeamMemberRunTriggerType,
} from '../../services/analytics/team-events'
import { TEAM_TURN_TIMEOUT_ERROR } from '../../../shared/apps/team-turn-timeout'
import { resolvePermission, type AppChatEngineMetadata, type AppChatTranscriptPage } from '../../../shared/apps/app-types'
import { getTaskStateService } from '../../platform/task-state'
import { resolveMemoryLayout, type MemoryCallerScope, type TopicsTree } from '../../platform/memory'
import { getConfig, getHaloDir } from '../../foundation/config.service'
import { claudePluginSnapshotRoot } from '../skills'
import {
  getApiCredentialsForSelection,
  getWorkingDir,
  getHeadlessElectronPath,
  getDbMcpServers
} from '../../services/agent/helpers'
import { emitAgentEvent } from '../../services/agent/events'
import { addSdkHooks } from '../../services/agent/sdk-config'
import { applyReasoningEffort, applyEffectiveReasoning, pickReasoningEffort } from '../../services/agent/reasoning-effort'
import { captureDelegatedModelContext, markMcpServerSettings, mountedMcpAppId, orgConversationKey, prepareOrgReminder } from '../../services/agent'
import { validateModelSelectionRestore } from '@hello-halo/agent-sdk/collaboration'
import { prepareSubagentModelMetadata } from '../../services/agent'
import type { ReasoningEffortLevel } from '../../../shared/constants/reasoning-effort'
import { createCanUseTool } from '../../services/agent/permission-handler'
import { getImPermissionContext, type ImPermissionContext } from './im-permission-registry'
import { currentGuestPolicy } from './im-sender-standing'
import { createAIBrowserMcpServer } from '../../services/ai-browser'
import { createTerminalMcpServer, getGlobalTerminalContext, isTerminalAvailable } from '../../services/ai-terminal'
import { acquireChatBrowserContext, bindChatBrowserSession, endChatBrowserTurn, destroyChatBrowserContext } from './app-chat-browser'
import { createCanvasMcpServer } from '../../services/canvas-show'
import { buildMessageContent, formatCanvasContext } from '../../services/agent/message-utils'
import { opensWithSlashCommand } from '../../services/agent/opening-context'
import { attachSdkUsage, closeSessionAndWait, captureToolsetExecutionOptions, openAgentExecution, emitHumanRequest, getToolset, acquireV2Session, formatTurnAttachments, workingDirErrorDetail, engineErrorDetail, hasPendingSessionInput, hasLiveTurn, resolveCredentialsForSdk, buildUserSessionSdkOptions, toEngineSystemPrompt, getEngineCapabilities, getLegacyEngine, resolveHistoricalEngine, getSessionEngineId, usesOnDemandToolLoading, type AgentExecution, type ExecutionSource, type V2SessionLease } from '../../services/agent'
import type { CanvasContext } from '../../services/agent/types'
import type { ContentReference } from '../../../shared/types/content-reference'
import { messageSummaryText } from '../../../shared/content-reference'
import { titleFromFirstMessage } from '../../../shared/conversation-title'
import { prepareWorkspaceNotice } from './workspace-notice'
import { modelAcceptsImages, prepareNonVisionImageFallback } from '../../services/agent/image-attachments'
import {
  closeV2Session,
  getConsumerHandle,
  getRunningConsumerIds,
  updateConsumerDisplayModel,
  v2Sessions
} from '../../services/agent/session-manager'
import { stopGeneration, emitUserStop, getSessionState, type StopReason } from '../../services/agent/control'
import {
  getAppChatSink,
  bindAppChatEngine,
  peekAppChatSink,
  getConversationsWithActiveRound,
  getAppChatSinkConversationIds,
  disposeAppChatSink,
  type AppChatRoundHandle,
  type AppChatRoundHooks,
} from './app-chat-sink'
import type { AppChatTurnEnding } from './turn-ending'
import {
  beginAppChatTurnStart,
  cancelAppChatTurnStarts,
  getStartingAppChatConversations,
  pendingAppChatTurnStarts,
  isAppChatConversationGenerating,
  isAppChatTurnDispatched,
  onAppChatConversationChange,
  appChatMessageIdentity,
  getAppChatTurnIdentity,
  keepStoppedInputs,
  type AppChatTurnStart,
} from './app-chat-live-turn'
// Re-exported, not defined here: the team runtime needs the same answer
// synchronously and cannot import this module (app-chat imports the team
// runtime accessor, so the edge back would close a cycle).
export { isAppChatConversationGenerating, onAppChatConversationChange }
import { buildDigitalHumanChatPrompt } from './prompt/chat'
import { buildDisabledCapabilitiesGuidance, buildUnconfiguredCapabilitiesGuidance } from './prompt/capabilities'
import type { ImSessionContext } from './im-channels/im-prompt'
import { buildRestrictionNotice } from './team/team-prompt'
import { getActiveTeamRuntime } from './team'
import { consumeIntentionalStop } from './intentional-stop'
import { TEAM_MCP_SERVER_NAME } from '../../../shared/apps/team-types'
import {
  applyCapabilityPolicy,
  describeAppliedPolicy,
  describeWithheld,
  isBorrowedTeamTurn,
} from './capability-policy'
import {
  beginDelegatedTurn,
  clearDelegation,
  createDelegationAuditHooks,
  createSkillGateHooks,
  createTurnFileAccessHooks,
  decideDelegatedTool,
  turnFileExportRefusal,
} from './delegation-gate'
import { allowsToolSkills, grantedSkillFolders, inertCommandText, opensWithWithheldSkill, turnSkillAccess, type TurnSkill, type TurnSkillAccess } from './turn-skills'
import { listLoadableSkillCopies } from '../skill-discovery'
import { allowsCollaboration, allowsBuiltin, allowsCapability, colleagueReach, intersectPolicies, SKILL_TOOL } from '../../../shared/apps/capability-policy'
import type { CapabilityMode, CapabilityPolicy } from '../../../shared/apps/capability-policy'
import type { TeamRequestOrigin, TeamTriggerContext } from '../../../shared/apps/team-types'
import type { AvailableSkill } from '../../../shared/apps/app-types'
import { createFileSendMcpServer } from './im-channels/file-send-mcp'
import { imagesForVision } from './im-channels/inbound-image'
import { mergeConfigWithDefaults } from './config-defaults'
import { tmpdir as osTmpdir } from 'os'
import { createNotifyToolServer } from './notify-tool'
import { createRemindersMcpServer } from './reminders/tool'
import { buildQuoteFromMessage } from './pending-relays'
import { resolveNotifyAvailability } from './notify-availability'
import { FileExportGate } from './file-export-gate'
import { truncateUtf16Safe } from './text-truncate'
import { getImSessionRegistry } from './im-session-registry'
import { getActiveImChannelManager } from './im-channels'
import {
  collectAppConversationIds,
  describeSelfInstance,
  formatInstanceTag,
  hasOtherAppExecution,
} from './live-instances'
import { buildBaseToolset } from '../../services/agent/toolsets/base'
import { buildImageTools } from '../../services/agent/image-tools'
import { IMAGE_SERVER_ID } from '../../../shared/apps/builtin-mcp'
import { createOcrMcpServer } from '../../services/ocr'
import { createApiRefMcpServer } from '../../services/api-ref'
import { createEmailMcpServer } from '../../services/email-mcp'
import { getToolCredentialBindings } from '../../services/enterprise-identity'
import { calendarOffered, listMailAccounts, mailAccountSource, organizationMailboxSignIn } from './mail-accounts'
import { createConversationCollabMcpServer, resolveConversationCollab } from './conversation-collab'
import { withheldWebSearch, withholdWebSearchBuiltins } from './web-search-switch'
import { getSpace, getSpaceDir, isSpaceMemoryEnabled } from '../../services/space.service'
import { readSessionMessages, readSessionMessagesFrom, readSessionMessageRange, readSessionTranscript, readSessionMessageThoughts, transcriptImagesDir, deleteTranscriptImages, loadChatEngineState, copyChatEngineState, saveChatEngineRouting, reloadChatInstructions, deleteChatSessionId, copySessionJsonl } from './session-store'
import { prepareAppEngineSession, resolveAppSessionEngine } from './engine-selection'
import type { Thought, TranscriptMessage, TranscriptPageRequest, TranscriptProvenance } from '../../../shared/types/transcript'
import { getAppMemoryService, getActivityStore, getAppRuntime } from './index'
import { resolveExecutionEnvironment, validateExecutionEnvironment, legacySessionEnvironmentKey, resolveChatEnvironment, appChatRunId, validateEnvironmentConnections } from './execution-environment'
import { getTeamStore, getTeamService, reportingTeamName } from '../team'
import { resolveParticipantExecution } from './team/participant-execution'
import { inputProfile, type InputSegment } from '../../services/agent/input-profile'
import { describeAppInput, messageSegments } from './app-input-profile'
import { isInputProfileEnabled } from '../../foundation/usage-config'
import { usageApp } from './usage-identity'
import { notifyUsageChatChange } from '../../services/usage'
import { appSpecFields, teamNameFields } from '../../services/analytics/reporting-names'
import { listStandingTeams } from './standing-teams'
import {
  prepareMemoryForTurn,
  requestAppMemoryConsolidation,
  memoryPromptOptions,
  loadSpaceTopicsForTurn,
  appMemoryGuard,
  appMemorySettings,
  appTurnFileAccess,
} from './turn/memory-lifecycle'
import { closedFolderDenyRules, FILE_TOOLS } from './turn-file-access'
import { chatRecordPath } from './chat-record'
import { buildMemorySection } from './prompt'
import { createReportToolServer, type ReportToolContext } from './report-tool'
// Key builders live in shared/ so the renderer can import them without
// depending on main-process modules.
import { getAppChatConversationId, buildImSessionKey, buildTeamSessionKey, parseTeamSessionKey, buildLocalSessionKey, parseAppChatKey, parseNativeChatKey, parseTeamChatKey } from '../../../shared/apps/im-keys'
import { classifySessionSource, LOCAL_SESSION_CHANNEL, NATIVE_SESSION_CHANNEL, NATIVE_DEFAULT_CHAT_ID } from '../../../shared/types/im-channel'
import type { ImSessionRecord } from '../../../shared/types/im-channel'
import { sendToRenderer } from '../../foundation/window.service'
import { broadcastToAll } from '../../http/websocket'
import type { ProgressEvent, WorkProgressEvent } from '../../../shared/types/inbound-message'
import type { ImageAttachment } from '../../../shared/types/image-attachment'
import { ProgressEventParser } from './progress-formatter'
import { ReplyTextAccumulator } from './reply-accumulator'
import { holdSupplementsAfterStop, getPendingSupplementInputIds } from './dispatch-inbound'
import { getPendingConversationInputIds } from '../../services/conversation-interop'
import { holdConversationAfterStop } from '../../services/conversation-interop'
import { getKnowledgeReadDirsForApp } from '../../services/tlon'
import { getImStreamHandle, clearImStreamHandle } from './im-stream-registry'
import { createAppChatDelivery, createChatInputReceipts, isPersonRequest, reportAdmittedCommunication, teamStartTrigger, trackChatInput, usageInitiator } from './app-chat-delivery'
import { awaitWorkspaceDrain, pendingWorkspaceChange, pendingWorkspaceRecovery } from './workspace-admission'

export { getAppChatConversationId, buildImSessionKey }

// ============================================
// Constants
// ============================================

/**
 * The team's own coordination tools are the channel this turn arrives on, not a
 * capability the owner lends out: withholding them would not restrict a teammate,
 * it would cut the digital human off from the conversation it was woken for.
 */
const TEAM_CHANNEL_MCP: ReadonlySet<string> = new Set([TEAM_MCP_SERVER_NAME, 'halo-report'])

/** Session creation context of a session whose hooks record its tool calls (delegation-gate). */
const RECORDED_SESSION = 'delegation-audit'

/**
 * The guest settings of the IM chat a team conversation serves, read the way
 * the chat's own front desk reads them — undefined when the chat is not one of
 * this machine's, no longer answered by this team, or has no guest access.
 */
function teamChatGuestPolicy(teamId: string, chatKey: string | null | undefined): CapabilityPolicy | undefined {
  const chat = chatKey ? parseTeamChatKey(chatKey) : null
  const channel = chat ? getActiveImChannelManager()?.getInstanceConfig(chat.instanceId) : undefined
  return channel?.teamId === teamId ? currentGuestPolicy(channel) : undefined
}

/**
 * Whom each conversation's latest turn answers to, for its tools: a session's
 * tool servers are made when it is created and serve every later turn, so they
 * ask here instead of keeping the first turn's sender — or reading the chat's
 * last sender, which another message may have replaced meanwhile.
 */
const turnSenders = new Map<string, ImPermissionContext | undefined>()

// ============================================
// Types
// ============================================

/** Request parameters for sending a chat message to an App */
export interface AppChatRequest {
  [messageSegments]?: InputSegment[]
  /** Host-assigned identity for a human input, carried through admission and queuing. */
  collaborationRequestId?: string
  /** The mailbox dispatched only due reminders with no existing assignment or channel authority. */
  reminderOnly?: boolean
  /** One logical message's identity, retained across queueing and redelivery. */
  messageId?: string
  /** The client path this message actually arrived through, set by the transport. */
  clientChannel?: 'desktop' | 'remote_web' | 'mobile_app' | 'http_api'
  /** Host-only return from this member's private assistant, not a new shared-team assignment. */
  internalAssistantResult?: boolean
  /** Set only by authenticated input adapters; never copied from client request fields. */
  humanInput?: boolean
  /** Internal origin of an automated wake, supplied by its producer. */
  wakeSource?: 'reminder' | 'conversation_send'
  usageChannel?: 'desktop' | 'remote_web'
  /** Host-resolved author for a direct team input. For display, not permissions. */
  teamInputAuthor?: import('../../../shared/types/transcript').TeamInputAuthor
  /** Reports mailbox admission, independently of the model turn's eventual result. */
  onAdmitted?: (disposition: import('../../platform/turn-gate').DeliverDisposition) => void
  /** A client waiting for this input needs its outcome independently of the model reply. */
  trackInput?: boolean
  onInputRecorded?: (correlationId: string) => void
  onInputRejected?: () => void
  onWithdrawn?: () => void
  /** App ID */
  appId: string
  /** Space ID (where the App is installed) */
  spaceId: string
  /** User's message text */
  message: string
  /** Optional image attachments for multimodal input */
  images?: ImageAttachment[]
  /**
   * Local files the sender attached (IM media staged on disk). A restricted
   * turn may read these even where its file access is otherwise narrowed.
   */
  attachedFiles?: string[]
  /** Enable extended thinking mode */
  thinkingEnabled?: boolean
  /**
   * Depth picked for this send; overrides thinkingEnabled and the model config,
   * but not the digital human's own level, which applies to every turn.
   */
  reasoningEffort?: ReasoningEffortLevel
  /** What the user has open in the canvas, so the agent can refer to it naturally. */
  canvasContext?: CanvasContext
  /**
   * Places the user pointed at, in the order they added them; already checked at the
   * transport boundary. Built-in tasks are not taken here: only space chat
   * starts them (services/code-review).
   */
  references?: ContentReference[]
  /**
   * Optional callback invoked with each progress event during AI execution.
   * Used by IM channel adapters for real-time streaming progress to the IM channel.
   * Called for tool_call, tool_result, thinking, text_delta, and status events.
   * Errors in this callback are caught and logged — they must not interrupt execution.
   */
  onProgress?: (event: ProgressEvent) => void
  onWorkProgress?: (event: WorkProgressEvent) => void
  /** Releases this dispatch's mailbox reservation when its acquired engine retires. */
  onSessionRetired?: () => void
  /**
   * Optional callback invoked with the AI's final response text.
   * Used by external bridges (e.g., WeCom Bot) to auto-reply
   * the result back to the originating chat. `ending` says the turn stopped
   * short (the step limit, or cut off); `finalContent` is then what was
   * written, possibly nothing.
   */
  onReply?: AppChatRoundHooks['onReply']
  replyOnEmpty?: boolean
  /**
   * The final response text for a caller that needs the answer but delivers it
   * nowhere. Unlike `onReply`, it fires even when this message joined a turn
   * whose reply another caller delivers.
   */
  onResult?: (finalContent: string, ending?: AppChatTurnEnding) => void
  readTeamTurnTimeoutMs?: () => number | undefined
  onTeamTurnSubmitted?: (isCurrent: () => boolean) => void
  /**
   * Optional override for the conversation/session ID.
   * When provided, this is used instead of the default "app-chat:{appId}".
   * Used by IM channel adapters to achieve per-chat session isolation:
   *   "app-chat:{appId}:{channel}:{chatType}:{chatId}"
   */
  conversationId?: string
  /**
   * Optional file-send function for IM channels that support outbound file delivery.
   *
   * When present, a `send_file_to_chat` MCP tool is injected into the agent session,
   * allowing the AI to send local files (reports, exports, images) back to the user.
   * The function is pre-bound to the current chatId and chatType by dispatch-inbound.ts.
   * Absent for text-only channels and for the native Halo chat UI.
   */
  imFileSend?: (filePath: string, filename?: string) => Promise<boolean>
  /**
   * Sender identity for direct IM chats.
   * Injected into the system prompt (tamper-proof) instead of prefixing user messages,
   * so slash commands / skills reach the SDK cleanly.
   * Not provided for group chats (which use per-message <msg-sender> tags).
   */
  senderIdentity?: { id: string; name: string }
  /**
   * IM session context for system prompt injection.
   * Tells the AI where it is (group/direct, channel, session ID, display name).
   * Absent for native Halo chat UI.
   */
  imSession?: ImSessionContext
  /**
   * The IM sender's standing for this message, resolved by whoever received it
   * and carried with it — never looked up later, when a message that arrived in
   * between may have replaced the chat's last sender. Absent for a turn with no
   * sender of its own (a team-fronted chat woken by a teammate), which takes the
   * chat's last sender as the turn begins.
   */
  imPermission?: ImPermissionContext
  /** Callers MUST set conversationId = buildTeamSessionKey(appId, teamId). */
  teamContext?: TeamTriggerContext
  /**
   * The conversation's hold, taken by a caller that decided this turn before it
   * had to wait for something (a team wake queued for a concurrency slot) — so
   * the conversation read busy through that wait. Adopted as the turn's own.
   */
  turnStart?: AppChatTurnStart
  /** Cancellation belongs to the original input, even when workspace maintenance releases its hold. */
  preparationSignal?: AbortSignal
  /**
   * Origin facts recorded against any notify_bot push this run makes, so the
   * target session can later attribute the push and report an outcome back.
   *
   * Supplied by the caller because only it has the raw inbound message: the
   * assembled `message` carries runtime tags and possibly a consumed relay
   * block, neither of which belongs in a quote. Absent for native chat, where
   * `message` is the user's own text.
   */
  relayOrigin?: {
    subject?: { id: string; name: string }
    quote?: string
  }
  /**
   * Invoked once the engine has accepted this message, i.e. the text is now
   * part of its conversation history. Callers use it to commit at-most-once
   * context they attached to the message; it never fires if the run fails
   * before reaching the engine.
   */
  onMessageAccepted?: () => void
  /** The human-readable message, without instructions appended only for the model. */
  recorded?: { content: string; provenance?: TranscriptProvenance }
  /** Original messages retained separately when one engine input combines deliveries. */
  recordedMessages?: Array<{
    content: string
    images?: ImageAttachment[]
    provenance?: TranscriptProvenance
    references?: ContentReference[]
    teamOrigin?: Pick<TeamTriggerContext, 'kind' | 'correlationId'>
  }>
  /** Taken back after a person's stop and delivered again: its record already stands where it first arrived. */
  inputRecorded?: boolean
  /** Stable transcript identities already written for the input being delivered now. */
  recordedInputIds?: readonly string[]
  /**
   * A person's stop held this message back before the engine got it; its sender
   * decides what becomes of it. `records` are the transcript records written for
   * it so far (none when it was stopped before they were written), in the order
   * `recordedMessages` lists them. The optional IDs retain that order, including
   * undefined for a record whose write failed. Without it, a person's own words stay in the
   * record marked as never handled.
   */
  onHeldBack?: (records: readonly TranscriptMessage[], recordedInputIds?: readonly (string | undefined)[]) => void
  /** Repeating runtime notices replace older pending notices with the same key. */
  coalescingKey?: string
  /** Revalidate runtime-authored work immediately before delivery. */
  canStart?: () => boolean
  /** Resolve current destination and authority when a deferred runtime notice is actually delivered. */
  refreshBeforeDelivery?: () => AppChatRequest | undefined
}

// ============================================
// Constants
// ============================================

/** Fixed runId used for chat session JSONL storage */
const CHAT_RUN_ID = 'chat'


/**
 * Derive a storage-safe JSONL runId from a conversationId.
 *
 * - Halo native ("app-chat:{appId}") → "chat"
 * - IM channel ("app-chat:{appId}:wecom-bot:group:xxx") → "chat-wecom-bot-group-xxx"
 */
export function deriveRunId(conversationId: string, appId: string): string {
  return appChatRunId(conversationId, appId)
}

/** What started a team member's run, from the turn context and its epoch. */
function teamMemberRunTrigger(
  teamContext: TeamTriggerContext,
  epochTrigger: import('../../../shared/apps/team-types').TeamRunTriggerType | undefined
): TeamMemberRunTriggerType {
  if ((teamContext as TeamTriggerContext & { humanAnswer?: boolean }).humanAnswer) return 'human_message'
  const kind = teamContext.kind ?? (teamContext.personalChat ? 'human_message' : undefined)
  if (kind === 'human_message' || kind === undefined) return 'human_message'
  if (kind === 'run_start') {
    if (epochTrigger === 'schedule') return 'schedule'
    if (epochTrigger === 'event' || epochTrigger === 'http') return 'event'
    if (epochTrigger === 'manual') return 'manual_task'
    return 'unknown'
  }
  if (kind === 'message') return teamContext.fromAppId ? 'agent_message' : 'system'
  if (kind === 'periodic_check' || kind === 'member_stopped') return 'system'
  return 'unknown'
}

/** Registry coordinates (channel/chatId/chatType) a conversationId maps to. */
interface SessionRegistryTarget {
  channel: string
  chatId: string
  chatType: 'direct' | 'group'
}

/**
 * Resolve the registry coordinates for a conversationId, including the native
 * default session (the 2-segment "app-chat:{appId}" key that
 * {@link parseAppChatKey} deliberately returns null for). Returns null for
 * keys that don't belong to this app at all.
 */
function resolveSessionRegistryTarget(conversationId: string, appId: string): SessionRegistryTarget | null {
  if (conversationId === getAppChatConversationId(appId)) {
    return { channel: NATIVE_SESSION_CHANNEL, chatId: NATIVE_DEFAULT_CHAT_ID, chatType: 'direct' }
  }
  const parsed = parseAppChatKey(conversationId)
  if (!parsed || parsed.appId !== appId) return null
  return { channel: parsed.channel, chatId: parsed.chatId, chatType: parsed.chatType }
}

/**
 * Notify desktop + remote clients that a session's registry summary changed,
 * so any conversation-list UI subscribed to `app:im-session-updated` refreshes
 * in real time instead of waiting for its fallback poll.
 */
function emitSessionUpdated(
  appId: string,
  target: SessionRegistryTarget,
  opts?: { lastMessage?: string; lastSender?: string }
): void {
  const sessionEvent = {
    appId,
    channel: target.channel,
    chatId: target.chatId,
    chatType: target.chatType,
    instanceId: '',
    lastMessage: opts?.lastMessage !== undefined ? truncateUtf16Safe(opts.lastMessage, 50) : undefined,
    lastSender: opts?.lastSender,
  }
  sendToRenderer('app:im-session-updated', sessionEvent)
  broadcastToAll('app:im-session-updated', sessionEvent)
}

/**
 * The `## Memory` block a session opens with — the same block an automation run
 * gets, because it is the same digital human with the same memory whether it is
 * working alone, talking to its owner, or working inside a team. No `# History`
 * heading is pre-inserted: a session spans many turns, and the heading marks a
 * unit of work, not a turn (see MemoryPrepareOptions).
 *
 * Best-effort — a memory read fault must cost the turn its context, not the turn.
 */
async function buildSessionMemoryPreamble(
  scope: MemoryCallerScope,
  appId: string,
  spaceTopics: TopicsTree | null
): Promise<string> {
  try {
    const { snapshot } = await prepareMemoryForTurn(scope, { preInsertHistory: false })
    return `${buildMemorySection(snapshot, spaceTopics)}\n\n`
  } catch (err) {
    console.error(`[AppChat][${appId}] Memory snapshot failed, continuing without it:`, err)
    return ''
  }
}

/**
 * Register or refresh an app-chat session's registry record so it carries a
 * message-activity summary (lastMessage/lastActiveAt/messageCount) for the
 * conversation list, without the caller loading the full JSONL transcript.
 *
 * IM sessions are skipped: dispatch-inbound already registers them with a live
 * instanceId, and re-registering here with an empty instanceId would clobber
 * that binding and break IM push. The native default session is registered
 * under a synthetic {@link NATIVE_SESSION_CHANNEL} coordinate (see
 * {@link resolveSessionRegistryTarget}) purely for this summary — it has no
 * channel adapter and is never pushable.
 */
function registerExternalChatSession(
  conversationId: string,
  appId: string,
  opts?: { displayName?: string; lastSender?: string; lastMessage?: string; ownerTitle?: () => string | undefined }
): void {
  const target = resolveSessionRegistryTarget(conversationId, appId)
  if (!target) return
  if (classifySessionSource(target.channel) === 'im') return

  const registry = getImSessionRegistry()
  if (!registry) return

  registry.register(appId, target.channel, target.chatId, target.chatType, '', {
    displayName: opts?.displayName,
    lastSender: opts?.lastSender,
    lastMessage: opts?.lastMessage,
    ownerTitle: opts?.ownerTitle,
  })

  emitSessionUpdated(appId, target, { lastMessage: opts?.lastMessage, lastSender: opts?.lastSender })
}

// ============================================
// Core
// ============================================

/**
 * Send a chat message to an automation App's AI agent.
 *
 * Setup failures (the app is gone, services not up, credentials unusable) happen
 * before the turn exists to report them, and every transport that calls this does
 * so fire-and-forget — so they are reported on the same error channel a failed
 * turn uses, then rethrown for the caller's own logging. Without it, sending to a
 * digital human that no longer exists looks exactly like sending to one that does.
 */
interface ChatTurnContext {
  browserHeld: boolean
  failureHandled: boolean
  /** This message's hold on the conversation until its round is queued. */
  start: AppChatTurnStart
  /** A person's stop held the message back and its sender was told; no turn of it ran. */
  heldBack?: boolean
  disposeTeamTools?: () => void
}

let chatDelivery: ReturnType<typeof createAppChatDelivery> | undefined

let remoteReceipts: ReturnType<typeof createChatInputReceipts> | undefined

/** Look up a final outcome for an authorized remote conversation. */
export function readRemoteChatInputReceipt(key: import('../../../shared/apps/app-types').AppChatInputKey) {
  return remoteReceipts?.read(key)
}

export function remoteChatInputStatus(key: import('../../../shared/apps/app-types').AppChatInputKey) {
  if (remoteReceipts?.isPending(key)) return 'pending'
  return readRemoteChatInputReceipt(key)?.status ?? 'unconfirmed'
}

export function disposeAppChatDelivery(): void {
  chatDelivery?.dispose()
  chatDelivery = undefined
  remoteReceipts = undefined
}

export function sendAppChatMessage(request: AppChatRequest): Promise<void> {
  if (request.trackInput && request.teamContext && request.conversationId) {
    const receipts = request.clientChannel === 'desktop' ? undefined : (remoteReceipts ??= createChatInputReceipts())
    receipts?.begin(request.conversationId, request.teamContext.correlationId)
    return trackChatInput(request, submitAppChatMessage, receipt => {
      if (!receipts) sendToRenderer('app:chat-receipt', receipt)
      else {
        receipts.remember(receipt)
        broadcastToAll('app:chat-receipt', receipt)
      }
    })
  }
  return submitAppChatMessage(request)
}

function submitAppChatMessage(request: AppChatRequest): Promise<void> {
  const changing = pendingWorkspaceRecovery() ?? pendingWorkspaceChange(request.appId)
  if (changing) {
    const start = request.turnStart
    start?.end()
    start?.releaseSession()
    if (start?.cancelled) {
      const conversationId = request.conversationId ?? getAppChatConversationId(request.appId)
      console.warn(`[AppChat][${request.appId}] Cancelled preparation discarded at workspace maintenance: conversation=${conversationId}`)
      getImStreamHandle(conversationId)?.dispose?.()
      clearImStreamHandle(conversationId)
      handBackHeldMessage(request, conversationId, [])
      emitAgentEvent('agent:complete', request.spaceId, conversationId, { type: 'complete', duration: 0 })
      return Promise.resolve()
    }
    return afterWorkspaceMaintenance(request, changing, submitAppChatMessage)
  }
  try { assertCollaborationDelivery(request) } catch (error) { return Promise.reject(error) }
  const human = request.humanInput === true || ((!request.teamContext || request.teamContext.personalChat || (request.teamContext.kind ?? 'human_message') === 'human_message')
    && !request.relayOrigin && !request.recorded?.provenance
    && !request.recordedMessages?.some(message => message.provenance || (message.teamOrigin?.kind && message.teamOrigin.kind !== 'human_message')))
  if (human) {
    const requestId = request.collaborationRequestId ?? request.teamContext?.requestId ?? randomUUID()
    const conversationId = request.conversationId ?? getAppChatConversationId(request.appId)
    if (getTeamService()?.participants.requestAllowed(requestId) === false) {
      console.warn(`[AppChat] Human input discarded after its request was stopped: conversation=${conversationId}`)
      return Promise.reject(new Error('This input belongs to a stopped request. Send a new message to continue.'))
    }
    emitHumanRequest(conversationId, requestId)
    request = { ...request, collaborationRequestId: requestId }
  }
  const context = request.teamContext
  const ordinaryTeam = context ? getTeamStore()?.getTeamById(context.teamId) : null
  if (!human && context?.origin && context.kind === 'message' && !context.requestId
    && !request.internalAssistantResult && ordinaryTeam && !ordinaryTeam.ephemeral) {
    const requestId = randomUUID()
    const conversationId = request.conversationId ?? buildTeamSessionKey(request.appId, context.teamId, context.epochId)
    getTeamService()?.participants.beginRequest(conversationId, requestId)
    request = { ...request, teamContext: { ...context, requestId } }
  }
  if (request.turnStart) {
    // The caller already holds this conversation for the turn; that hold is
    // the admission, so the mailbox callback has no later delivery to report.
    if (!request.turnStart.cancelled) {
      try { reportAdmittedCommunication(request) } catch (error) {
        console.error('[AppChat] Communication accounting failed:', error)
      }
      try { request.onAdmitted?.('dispatched') } catch (error) {
        console.error('[AppChat] Admission callback failed:', error)
      }
    }
    return startAppChatMessage(request)
  }
  chatDelivery ??= createAppChatDelivery(startAppChatMessage)
  return chatDelivery.send(request)
}

/**
 * Take back the owner's message still waiting behind the running turn of
 * `conversationId`. False once it is no longer waiting (its turn began).
 */
export function withdrawWaitingAppChatMessage(conversationId: string, selector: string | { correlationId: string }): boolean {
  const taken = chatDelivery?.withdraw(conversationId, selector) ?? false
  console.log(`[AppChat] Withdraw waiting message: conversation=${conversationId} taken=${taken}`)
  return taken
}

function assertCollaborationDelivery(request: AppChatRequest): void {
  const context = request.teamContext
  if (!context) return
  const participants = getTeamService()?.participants
  if (!participants) throw new Error('Collaboration services are unavailable. This team message was not run.')
  const checksRecipient = request.internalAssistantResult || getTeamStore()?.getTeamById(context.teamId)?.ephemeral === true
  if ((context.requestId && !participants.requestAllowed(context.requestId))
    || (checksRecipient && !participants.acceptRecipientFence({ teamId: context.teamId, epochId: context.epochId, appId: request.appId }, context.recipientFence))) {
    throw new Error('This message belongs to a stopped collaboration request or recipient.')
  }
}

// Only abandon a wait for setup data. A session acquisition can still own an engine that must be released.
async function waitForPreparation<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let withdraw!: () => void
  const withdrawn = new Promise<never>((_resolve, reject) => { withdraw = () => reject(signal.reason) })
  if (signal.aborted) withdraw()
  else signal.addEventListener('abort', withdraw, { once: true })
  try {
    const value = await Promise.race([pending, withdrawn])
    signal.throwIfAborted()
    return value
  } finally { signal.removeEventListener('abort', withdraw) }
}

async function afterWorkspaceMaintenance(request: AppChatRequest, maintenance: Promise<void>, resume: (request: AppChatRequest) => Promise<void>): Promise<void> {
  const signal = request.preparationSignal ?? request.turnStart?.signal
  if (signal) {
    try { await waitForPreparation(maintenance, signal) }
    catch (error) { if (!signal.aborted || error !== signal.reason) throw error }
  } else await maintenance
  if (signal?.aborted) {
    console.warn(`[AppChat][${request.appId}] Withdrew original input while waiting for workspace maintenance: conversation=${request.conversationId}`)
    return
  }
  return resume({ ...request, turnStart: undefined, preparationSignal: signal,
    ...(signal ? { canStart: () => !signal.aborted && (request.canStart?.() ?? true) } : {}) })
}

const chatSettlements = new Map<string, Map<Promise<void>, string>>()

function startAppChatMessage(request: AppChatRequest): Promise<void> {
  const changing = pendingWorkspaceRecovery() ?? pendingWorkspaceChange(request.appId)
  if (changing) {
    request.turnStart?.end()
    request.turnStart?.releaseSession()
    return afterWorkspaceMaintenance(request, changing, startAppChatMessage)
  }
  const settled = chatSettlements.get(request.appId) ?? new Map<Promise<void>, string>()
  chatSettlements.set(request.appId, settled)
  const work = runStartedAppChatMessage(request)
  settled.set(work, request.conversationId ?? getAppChatConversationId(request.appId))
  return work.finally(() => {
    settled.delete(work)
    if (settled.size === 0 && chatSettlements.get(request.appId) === settled) chatSettlements.delete(request.appId)
  })
}

async function runStartedAppChatMessage(request: AppChatRequest): Promise<void> {
  const conversationId = request.conversationId ?? getAppChatConversationId(request.appId)
  // Taken before the first await, unless the caller already holds it: from
  // here the conversation reads busy.
  const turnContext: ChatTurnContext = {
    browserHeld: false,
    failureHandled: false,
    start: request.turnStart ?? beginAppChatTurnStart(conversationId, request.preparationSignal),
  }
  try {
    await runAppChatTurn(request, turnContext)
  } catch (error: unknown) {
    // A failure while the turn was still being set up leaves the browser turn
    // it took; returned, it no longer protects the context from reaping.
    if (turnContext.browserHeld) {
      turnContext.browserHeld = false
      endChatBrowserTurn(conversationId)
    }
    const message = error instanceof Error ? error.message : String(error)
    if (turnContext.start.cancelled && !turnContext.failureHandled) {
      // Stopped on its way, then failed setting up: the stop already answered.
      console.warn(`[AppChat][${request.appId}] A message stopped on its way then failed (not reported): ${message}`)
      if ((turnContext.start.stoppedBy === 'user' || turnContext.start.stoppedBy === 'controller') && request.onHeldBack && !turnContext.heldBack) {
        turnContext.heldBack = true
        handBackHeldMessage(request, conversationId, [])
      }
      emitAgentEvent('agent:complete', request.spaceId, conversationId, { type: 'complete', duration: 0 })
      return
    }
    if (!turnContext.failureHandled) {
      console.error(`[AppChat][${request.appId}] Chat could not start: ${message}`)
      emitAgentEvent('agent:error', request.spaceId, conversationId, {
        type: 'error', error: message, ...workingDirErrorDetail(error, request.spaceId), ...engineErrorDetail(error),
      })
    }
    throw error
  } finally {
    // Every exit lets go of the conversation; IM messages buffered behind this
    // turn are released by that change (dispatch-inbound).
    turnContext.start.end()
    turnContext.disposeTeamTools?.()
  }
}

/**
 * One chat turn against an automation App's AI agent.
 *
 * This provides real-time streaming with the same capabilities as the main
 * conversation agent: thinking, tool use, token tracking, interruption.
 *
 * The V2 session is reused across messages (keyed by "app-chat:{appId}"),
 * providing in-memory conversation continuity without session restart.
 *
 * @param request - Chat request parameters
 */
async function runAppChatTurn(
  request: AppChatRequest,
  turnContext: ChatTurnContext
): Promise<void> {
  const preparingAt = Date.now()
  const {
    appId, message, images, thinkingEnabled, reasoningEffort, onReply, onProgress,
    imFileSend, senderIdentity, imSession, teamContext, relayOrigin, onMessageAccepted,
  } = request
  const conversationId = request.conversationId ?? getAppChatConversationId(appId)
  const imStreamHandle = getImStreamHandle(conversationId)

  console.log(`[AppChat][${appId}] sendMessage: "${message.substring(0, 100)}"`)

  // Who this turn answers to — fixed here, before the first await, and never
  // read again. A message from an IM chat carries its sender with it. A turn with
  // no sender of its own (a team-fronted chat woken by a teammate) takes the
  // chat's last one, while this turn's hold on the conversation keeps any newer
  // message from replacing it. A team session also serves its owner's own Halo
  // window, whose turns carry no IM framing and are never the chat's sender.
  const permCtx = request.imPermission
    ?? (!teamContext || imSession ? getImPermissionContext(conversationId) : undefined)
  turnSenders.set(conversationId, permCtx)

  // The person's own message in a team-fronted chat is decided by the channel's
  // rules alone, so what dispatch-inbound hands over must agree with itself: a
  // sender it stamped as a guest is never one this turn reads as an owner.
  // Refused rather than run with the reach of whichever reading is wrong.
  if (imSession && teamContext?.kind === 'human_message' && teamContext.origin && permCtx?.isOwner !== false) {
    console.error(
      `[AppChat][${appId}] Refused a turn whose sender reads both as outside and as an owner: ` +
      `conversation=${conversationId}, sender=${permCtx?.senderId ?? 'none on record'}`
    )
    throw new Error('This message could not be matched to its sender’s permissions, so it was not run.')
  }

  // ── 1. Resolve app + credentials ─────────────────────
  const manager = getAppManager()
  if (!manager) throw new Error('App services not initialized')

  const installedApp = manager.getApp(appId)
  const participantStore = !installedApp && teamContext ? getTeamStore() : null
  const participant = participantStore && teamContext
    ? resolveParticipantExecution(participantStore, manager, teamContext.teamId, teamContext.epochId, appId) : null
  const resolvedApp = installedApp ?? participant?.app
  if (!resolvedApp) throw new Error(`App not found: ${appId}`)
  const app = resolvedApp
  if (installedApp) manager.assertAppDataAvailable?.(appId)
  const participants = getTeamService()?.participants
  const sourceProvenance = request.recorded?.provenance ?? request.recordedMessages?.find(item => item.provenance?.source === 'team-message')?.provenance
  const sourceRequest = sourceProvenance?.source === 'team-message'
    ? sourceProvenance.metadata?.requestId : undefined
  let teamRequestId = request.collaborationRequestId ?? teamContext?.requestId ?? (typeof sourceRequest === 'string' ? sourceRequest : undefined)
  // A native reminder starts new work, not a continuation of the cancelled request.
  if (request.reminderOnly && !teamRequestId && !permCtx && !turnContext.start.cancelled
    && parseNativeChatKey(conversationId)?.appId === appId && participants?.sourceState(conversationId).stopped) {
    teamRequestId = randomUUID()
    participants.beginRequest(conversationId, teamRequestId)
  }
  let reportAllowed = () => true
  if (teamContext && participants) {
    assertCollaborationDelivery(request)
    const caller = { teamId: teamContext.teamId, epochId: teamContext.epochId, callerAppId: appId,
      ...(teamContext.origin ? { origin: teamContext.origin } : {}), ...(teamRequestId ? { requestId: teamRequestId } : {}) }
    if (teamRequestId) {
      const adopted = participants.adoptRequest(caller, teamRequestId, teamContext.controller)
      if (!adopted) throw new Error('This collaboration request was stopped.')
      teamRequestId = adopted
      caller.requestId = adopted
    }
    const fromHuman = !!request.collaborationRequestId || teamContext.personalChat || (teamContext.kind ?? 'human_message') === 'human_message'
    if (getActiveTeamRuntime()?.noteEpochTurn(teamContext.teamId, teamContext.epochId, fromHuman) === false) throw new Error('This task is closed; a human must resume it.')
    // A relayed turn-end notice arrives without its request; it reports the stopped work, not new work.
    if (!caller.requestId && teamContext.kind !== 'member_stopped') {
      participants.beginWake({ teamId: teamContext.teamId, epochId: teamContext.epochId, appId })
    }
    teamRequestId = participants.requestId(caller)
    participants.capture({ ...caller, requestId: teamRequestId })()
    reportAllowed = participants.reportGuard(teamContext.teamId, teamContext.epochId, teamRequestId)
  }
  const activityStore = getActivityStore()
  if (!activityStore) throw new Error('Session environment storage is unavailable')
  if (participant) activityStore.registerParticipantActor({ appId, teamId: participant.member.teamId,
    epochId: participant.member.epochId, name: participant.member.memberName })
  const environment = participant
    ? participant.execution.environment
    : resolveChatEnvironment(app, manager, activityStore, conversationId, teamContext?.teamId)
  if (participant) validateExecutionEnvironment(environment)
  const spaceId = environment.spaceId!
  const spacePath = environment.spacePath
  const chatRunId = deriveRunId(conversationId, appId)
  let engineState = loadChatEngineState(spacePath, appId, chatRunId)
  const forkParsedKey = parseAppChatKey(conversationId)
  const forkResumeSessionId = forkParsedKey?.channel === LOCAL_SESSION_CHANNEL
    ? getImSessionRegistry()?.getPendingResume(appId, forkParsedKey.channel, forkParsedKey.chatId)
    : undefined

  // Counted here, not at the IPC/HTTP handlers, so every entry point into
  // digital-human chat (desktop IPC, remote HTTP, IM inbound) is covered by
  // one call site. `channel` separates those entries; IM additionally counts
  // arrivals in dispatch-inbound, which includes messages rejected before
  // they reach this function.
  void analytics.track(AnalyticsEvents.MESSAGE_SENT, {
    source: 'app-chat',
    direction: 'inbound',
    channel: parseAppChatKey(conversationId)?.channel ?? 'native',
    appId,
    ...appSpecFields(app),
    conversationId,
    hasImages: Array.isArray(images) && images.length > 0,
  })

  // Keeps the conversation list's summary of this session current (IM sessions
  // are kept by dispatch-inbound). A message of cards alone is named by the
  // same rule as in a space conversation; one that names nothing keeps the last.
  // Only the owner's own words can title the chat, and only while it has no title.
  registerExternalChatSession(conversationId, app.id, {
    displayName: senderIdentity?.name,
    lastSender: senderIdentity?.name,
    lastMessage: request.recorded?.content ?? (messageSummaryText(message, request.references) || undefined),
    ownerTitle: isPersonRequest(request)
      ? () => titleFromFirstMessage(request.recorded?.content ?? message, request.references) ?? undefined
      : undefined,
  })

  const memory = getAppMemoryService()
  if (!memory) throw new Error('Memory service not initialized')

  const preparationSignal = request.onTeamTurnSubmitted ? turnContext.start.signal : undefined
  const prepare = <T>(load: () => Promise<T>): Promise<T> => {
    preparationSignal?.throwIfAborted()
    const pending = load()
    return preparationSignal ? waitForPreparation(pending, preparationSignal) : pending
  }
  const engineId = await prepare(() => resolveAppSessionEngine({
    engineId: app.userOverrides?.engineId,
    conversationId,
    binding: engineState.binding,
    routingEngine: engineState.routingEngine,
    legacySessionId: engineState.sessionId ?? forkResumeSessionId,
  }))
  engineState = saveChatEngineRouting(spacePath, appId, chatRunId, engineId, engineState)
  const config = getConfig()
  // Its own account and model, or the global selection when it has none or
  // its account was removed.
  const restoredModel = participant?.execution.modelBinding
    ? await prepare(() => prepareSubagentModelMetadata(participant.execution.modelSelection, engineId, participant.execution.reasoningLevel)) : undefined
  if (restoredModel && participant?.execution.modelBinding) validateModelSelectionRestore({
    snapshot: participant.execution.modelBinding, binding: restoredModel.metadata,
  })
  const credentials = restoredModel?.credentials ?? await prepare(() => getApiCredentialsForSelection(app.userOverrides))
  // The digital human's own level, on every entry (its Halo chat, IM, HTTP,
  // team turns, reminders), wins over one the send carries.
  const inheritedReasoning = participant?.execution.inheritedReasoning
  const pickedEffort = inheritedReasoning
    ? pickReasoningEffort(inheritedReasoning.mode === 'off' ? 'off'
      : 'effort' in inheritedReasoning ? inheritedReasoning.effort : undefined)
    : pickReasoningEffort(app.userOverrides?.chatReasoningEffort, reasoningEffort)
  const inheritedEffort = inheritedReasoning && 'effort' in inheritedReasoning ? inheritedReasoning.effort : undefined
  const credentialsForSdk = inheritedEffort && !pickedEffort && credentials.capabilities
    ? { ...credentials, capabilities: { ...credentials.capabilities, reasoningEffort: inheritedEffort } }
    : credentials
  const resolvedCreds = await prepare(() => resolveCredentialsForSdk(credentialsForSdk, pickedEffort, engineId))
  const electronPath = getHeadlessElectronPath()
  const workDir = environment.workDir

  // Non-vision models can't receive image blocks: persist images to files and
  // inject their paths for the ocr_image tool (mirrors send-message.ts). No
  // toolset open needed — app chat seeds the OCR MCP server unconditionally
  // at session creation.
  const imageFallback = prepareNonVisionImageFallback({
    scope: { spaceId, conversationId, workDir },
    credentials,
    images
  })

  // ── 2. Build memory scope ────────────────────────────
  const memoryScope: MemoryCallerScope = {
    type: 'app',
    spaceId,
    spacePath: environment.spacePath,
    appId: app.id,
    appDataPath: environment.memoryDir,
  }

  // This turn's membership, resolved before the identity layer: the team Entry
  // renders it below, and `selfIsDisposable` (see team-prompt.ts for the
  // contract) decides which surfaces the turn mounts — a disposable member gets
  // no memory and no digital-human management.
  const teamPromptCtx = teamContext
    ? getActiveTeamRuntime()?.buildPromptContext(teamContext.teamId, appId, teamContext.epochId) ?? null
    : null
  const disposableMember = teamPromptCtx?.selfIsDisposable === true
  // A disposable member has no memory of its own; an owner can also turn it off.
  const memorySettings = appMemorySettings(app)
  const memoryActive = !disposableMember && memorySettings.enabled

  // ── 3. Build system prompt for interactive chat ──────
  const selfInstance = describeSelfInstance({ conversationId, guest: permCtx?.isOwner === false })
  const memoryInstructions = !memoryActive
    ? ''
    : memory.getPromptInstructions('session', {
        ...memoryPromptOptions(appId, app.spec),
        layout: resolveMemoryLayout(memoryScope, 'app'),
        authorTag: formatInstanceTag(selfInstance),
      })
  const usesAIBrowser = resolvePermission(app, 'ai-browser')
  const usesTerminal = resolvePermission(app, 'ai-terminal') && isTerminalAvailable()
  const usesEmail = resolvePermission(app, 'email') // gated on a usable mailbox downstream
  const usesImPush = resolvePermission(app, 'im-push') // AI-driven IM push

  // Runtime facts a capability toggle cannot convey: a capability can be ON yet
  // still tool-less until its channel/contact exists. Computed once here and
  // reused for the notify MCP server, the capability-awareness prompt, and the
  // IM entry's notify_bot constraints.
  const imSessions = usesImPush
    ? (getImSessionRegistry()?.getPushableSessions(app.id) ?? [])
    : []
  const notifyAvail = resolveNotifyAvailability(app, config.notificationChannels, imSessions)

  // ── Merge config_schema defaults into userConfig ────
  const mergedConfig = mergeConfigWithDefaults(app.userConfig, app.spec.config_schema)

  // Who this turn's request came from, when not the owner's own machine — read
  // from this turn's trigger and nothing else (see TeamTriggerContext.origin).
  const origin = teamContext?.origin
  // Held to the member's delegated policy because of it; a person's own message
  // in a chat a member fronts answers to the chat's rules instead.
  const borrowedTeamTurn = !!teamContext && isBorrowedTeamTurn(teamContext, !!imSession)

  // Not a switch: operating Halo is how a digital human perceives its own
  // environment — its teams, its people, its settings.
  //
  // Never on a request from outside, however much else it may use: the
  // switches others are offered do not include it, and its credential governs
  // all of Halo. `filterMcpServersByPolicy` already withholds the server from a
  // restricted turn, so the credentials and the usage guide have to be
  // withheld here too — otherwise an outside sender gets a prompt describing a
  // tool the session does not have. A disposable member goes without it as it
  // goes without `halo-apps`: what it could create would outlive the team.
  const usesHaloApi = !disposableMember && permCtx?.isOwner !== false && !origin

  // Off unless the owner switched it on, and never on someone else's turn (an IM
  // guest, a request from outside), in a team channel, or in an IM/HTTP session.
  const conversationCollab = resolveConversationCollab(app, {
    conversationId,
    delegated: permCtx?.isOwner === false || borrowedTeamTurn,
    team: !!teamContext,
  })

  if (teamContext) {
    // Every team turn (user/IM/teammate) stamps the epoch's activity, and wakes
    // it when hibernated so coordination resumes and member replies route back.
    const fromHuman = !teamContext.kind || teamContext.kind === 'human_message'
    if (!participants && getActiveTeamRuntime()?.noteEpochTurn(teamContext.teamId, teamContext.epochId, fromHuman) === false) throw new Error('This task is closed; a human must resume it.')
    // Auto-name a native "New session" from the person's first message (parity
    // with the space chat). A teammate-driven turn's input is a relayed
    // envelope, never the user's words.
    const savedTitle = getActiveTeamRuntime()?.maybeAutoNameConversation(teamContext.teamId, teamContext.epochId, fromHuman, message)
    if (savedTitle && teamPromptCtx?.taskTitle !== undefined) teamPromptCtx.taskTitle = savedTitle
  }
  // Source chats share one tool contract; a guest needs an explicit collaboration grant.
  const teamToolset = !teamContext && !origin && (imSession || parseNativeChatKey(conversationId)?.appId === appId)
    && (permCtx?.isOwner !== false || allowsCollaboration(permCtx.guestPolicy, 'strict')) && getActiveTeamRuntime()
    ? getToolset(TEAM_MCP_SERVER_NAME)
    : undefined
  // ── 4. Build MCP servers ─────────────────────────────
  if (validateEnvironmentConnections(environment, app, manager, 'chat').changed) {
    activityStore.replaceSessionEnvironment(conversationId, appId, environment)
  }
  const disabledMcpIds = new Set(
    (app.spec.requires?.mcps ?? []).filter(dependency => dependency.enabled === false).map(dependency => dependency.id)
  )
  const dbMcpServersRaw = getDbMcpServers(spaceId)
  const dbMcpServers = dbMcpServersRaw && disabledMcpIds.size > 0
    ? Object.fromEntries(Object.entries(dbMcpServersRaw).filter(([id]) => !disabledMcpIds.has(id)))
    : dbMcpServersRaw

  // ── What somebody OTHER than the owner may make this digital human do ──
  //
  // An IM guest is held to the chat's guest policy. A request from outside
  // reaching a team member is held to that member's delegated policy: a
  // colleague's reads an unsaved policy, or one granting everything, as the
  // owner's own reach (still recorded, still a turn of its own); a guest's is
  // read strictly and capped by that chat's guest settings, so no setting made
  // for colleagues ever widens what a stranger can reach. The owner's own
  // digital humans and the runtime are held to nothing.
  let skillCopies: AvailableSkill[] | undefined
  const loadableSkills = (): AvailableSkill[] => (skillCopies ??= listLoadableSkillCopies(spaceId, environment.workDir))
  const delegatedPolicy = borrowedTeamTurn && teamContext
    ? getActiveTeamRuntime()?.getDelegatedPolicy(teamContext.teamId, appId, teamContext.epochId) ?? null
    : null
  let delegation: { policy: CapabilityPolicy | undefined; mode: CapabilityMode } | null = null
  let colleagueFullReach = false
  if (permCtx && !permCtx.isOwner) {
    delegation = { policy: permCtx.guestPolicy, mode: 'strict' }
  } else if (borrowedTeamTurn && teamContext && origin === 'guest') {
    const chatCap = teamChatGuestPolicy(teamContext.teamId, teamPromptCtx?.chatKey)
    delegation = { policy: intersectPolicies(delegatedPolicy ?? {}, chatCap ?? {}), mode: 'strict' }
  } else if (borrowedTeamTurn) {
    const reach = delegatedPolicy
      ? colleagueReach(delegatedPolicy, {
          // Opens every skill's file, so read only when the switches leave the answer to it.
          get skills() { return loadableSkills().filter(skill => !skill.instructionOnly).map(skill => skill.dirName) },
          userMcp: Object.keys(dbMcpServers ?? {}),
        })
      : 'full'
    if (reach === 'full') colleagueFullReach = true
    else delegation = { policy: delegatedPolicy ?? undefined, mode: 'strict' }
  }
  if (participant?.execution.delegatedPolicy) {
    delegation = { policy: delegation
      ? intersectPolicies(delegation.policy ?? {}, participant.execution.delegatedPolicy)
      : participant.execution.delegatedPolicy, mode: 'strict' }
    colleagueFullReach = false
  }
  // Whose request this turn serves: a turn held to a chat guest's standing
  // serves that guest, whatever woke it. While it runs restricted, the checks
  // it sets and the questions it asks carry that on, and so do its messages
  // when it is a guest's (team-tools). A turn with the owner's reach hands
  // nothing on.
  const servedOrigin: TeamRequestOrigin | undefined = permCtx?.isOwner === false ? 'guest' : origin ?? participant?.execution.origin
  const relayedOrigin = delegation ? servedOrigin : undefined
  // The organization sign-in is the owner's own identity: its mailbox, its
  // session variables, its bound tools and what the model is told about it go
  // to a turn serving the owner only, whatever the policy grants anyone else.
  const servesOwner = servedOrigin === undefined
  // Plugin instructions are desktop-owner-only: IM and team transcripts can be read by
  // guests or teammates, so they never enter those sessions, not even on the owner's turn.
  const omitClaudePluginSkills = !servesOwner || !!delegation || !!imSession || !!teamContext
  // The mailbox tools read the mailboxes on each call, so only this scope is
  // marked on the server: a session reused across owner and colleague turns is rebuilt.
  const mailScope = { organization: servesOwner }
  const mailboxes = usesEmail ? await prepare(() => listMailAccounts(mailScope)) : []
  const mailboxAvailable = mailboxes.length > 0
  const mailCalendar = calendarOffered(mailboxes)

  // The chat's own browser context (native chats keep it between turns; see
  // app-chat-browser). Losing the permission ends it: a context nobody may use
  // would otherwise keep its pages alive until the idle reaper finds it.
  const scopedBrowserCtx = usesAIBrowser
    ? acquireChatBrowserContext(conversationId, appId, spaceId)
    : undefined
  turnContext.browserHeld = !!scopedBrowserCtx
  if (!usesAIBrowser) destroyChatBrowserContext(conversationId, 'ai-browser-disabled')

  // Notify tool: allows AI to send notifications to channels and IM contacts.
  // FileExportGate roots = the space's working directory (matches the AI's
  // cwd) + tmpdir. Not the same as memoryScope.spacePath, which targets
  // space.path (internal storage) — see getSpaceDir().
  const exportGate = new FileExportGate(
    [environment.workDir, osTmpdir()],
    realPath => turnFileExportRefusal(conversationId, realPath)
  )
  const notifyMcpServer = createNotifyToolServer({
    appId: app.id,
    appName: app.spec.name,
    runId: deriveRunId(conversationId, appId),
    usage: { workKind: teamContext ? 'team' : 'human_chat', trigger: 'system', initiator: 'ai', channel: 'internal', conversationId,
      app: usageApp(app), workspace: { key: spaceId },
      team: teamContext ? { key: teamContext.teamId, name: teamPromptCtx?.teamName } : undefined, epochId: teamContext?.epochId },
    imSessions,
    usesImPush,
    exportGate,
    // Relay provenance: pushes from this chat are recorded against their
    // target sessions with this run as the traceable origin. Native chat has
    // no permCtx and counts as owner (the desktop user).
    relay: {
      sessionKey: conversationId,
      contact: imSession?.sessionId,
      subject: relayOrigin?.subject ?? senderIdentity,
      isOwner: permCtx ? permCtx.isOwner : true,
      permissionIdentity: () => getAppChatTurnIdentity(conversationId),
      quote: relayOrigin?.quote ?? buildQuoteFromMessage(message, senderIdentity?.name),
    },
  })
  // Plain chats reply directly; space collaborators report to their requester.
  const reportContext: ReportToolContext = {
    appId: app.id,
    appName: app.spec.name,
    runId: CHAT_RUN_ID,
    sessionKey: conversationId,
    onDecisionPersisted: entry => getAppRuntime()?.observePersistedDecision?.(entry),
    notificationLevel: app.userOverrides?.notificationLevel,
    workDir,
    refuseFile: path => turnFileExportRefusal(conversationId, path),
    // Team turns route report() to the team runtime instead of the inbox. A
    // question asked while serving a request from outside persists that
    // request's origin, so the turn its answer resumes serves it too (see
    // resumeFromEscalation).
    ...(teamContext ? { teamContext: { ...teamContext, origin: relayedOrigin }, taskTitle: teamPromptCtx?.taskTitle } : {}),
  }

  // Built-in server ids below are mirrored in shared/apps/builtin-mcp.ts — keep in sync.
  // Starts from the base toolset. Excluded: `halo-apps` for a disposable member,
  // whose digital-human tools would create artifacts that outlive the team
  // (see `disposableMember`), and web search when the owner switched it off. An
  // IM guest keeps `halo-apps` here; the capability policy below decides
  // whether the guest may use it.
  const webSearch = withheldWebSearch(app)
  // What the turn delegates is its execution's: this only says whose turn it is and who asked.
  let execution: AgentExecution | undefined
  const openExecution = (source: ExecutionSource) => {
    execution = openAgentExecution({
      key: conversationId,
      principal: {
        appId: participant ? participant.execution.sourceAppId : app.id,
        permissions: app.permissions, environment, disabledTools: app.userOverrides?.disabledTools,
      },
      modelSelection: credentials.sourceId ? { modelSourceId: credentials.sourceId, modelId: credentials.model } : undefined,
      grants: () => captureToolsetExecutionOptions(sdkOptions, engineId, sdkOptions.mcpServers ?? mcpServers),
      modelContext: () => captureDelegatedModelContext(
        { modelSourceId: credentials.sourceId!, modelId: credentials.model }, engineId, sdkOptions,
        participant?.execution.modelBinding, credentials.capabilities, participant?.execution.reasoningLevel),
      requester: {
        origin: servedOrigin, delegation: delegation ?? undefined,
        files: () => strictFiles ? turnFileAccess : undefined,
        publicationRefusal: absolutePath => turnFileExportRefusal(conversationId, absolutePath),
      },
      source,
    })
    return execution.tools
  }
  turnContext.disposeTeamTools = () => {
    void execution?.close().catch(error => console.error(`[AppChat][${appId}] Releasing the turn's collaboration failed:`, error))
  }

  const mcpServers: Record<string, any> = {
    ...(dbMcpServers ?? {}),
    'halo-notify': notifyMcpServer,
    ...buildBaseToolset({
      spaceId,
      exclude: [...(disposableMember ? ['halo-apps' as const] : []), ...webSearch.servers],
    }),
    'ocr': createOcrMcpServer(),
    ...(servesOwner && !delegation && !disabledMcpIds.has(IMAGE_SERVER_ID) ? buildImageTools(workDir, dbMcpServers) : {}),
    // A reminder returns to the conversation it was set in. A team turn has its
    // periodic checks instead; IM guests lose it to the guest filter below,
    // which keeps no server the owner was never offered a switch for.
    ...(!teamContext
      ? {
          'halo-reminders': createRemindersMcpServer({
            appId: app.id,
            conversationId,
            // The turn the reminder is set in, whoever wrote in the chat since.
            currentSetter: () => {
              const sender = turnSenders.get(conversationId)
              return sender ? { id: sender.senderId, name: sender.senderName } : undefined
            },
          }),
        }
      : {}),
    ...(usesAIBrowser ? {
      'ai-browser': createAIBrowserMcpServer(scopedBrowserCtx, workDir, file => {
        const decision = decideDelegatedTool(conversationId, 'mcp__ai-browser__browser_run', { file })
        return decision.allow ? undefined : decision.reason ?? 'Reading this script is not allowed for this turn.'
      }),
    } : {}),
    ...(usesTerminal
      ? { 'ai-terminal': createTerminalMcpServer(getGlobalTerminalContext(workDir), { spaceId, workDir, conversationId }) }
      : {}),
    // Only the owner's chat in Halo itself has a screen to bring things to.
    ...(parseNativeChatKey(conversationId)?.appId === appId ? { 'canvas': createCanvasMcpServer({ spaceId, conversationId, workDir }) } : {}),
    ...(usesHaloApi ? { 'halo-api-ref': createApiRefMcpServer() } : {}),
    ...(conversationCollab
      ? { 'halo-conversations': await prepare(() => createConversationCollabMcpServer({ spaceId, conversationId }, conversationCollab)) }
      : {}),
    ...(mailboxAvailable
      ? {
          'halo-email': markMcpServerSettings(createEmailMcpServer(mailAccountSource(mailScope), {
            calendar: mailCalendar,
            refuseAttachment: filePath => turnFileExportRefusal(conversationId, filePath),
          }), { ...mailScope, calendar: mailCalendar }),
        }
      : {}),
    // Inject file-send tool when the originating IM channel supports file delivery
    ...(imFileSend
      ? {
          'im-file-send': createFileSendMcpServer((filePath, filename) => {
            const refusal = turnFileExportRefusal(conversationId, filePath)
            return refusal ? Promise.reject(new Error(refusal)) : imFileSend(filePath, filename)
          }),
        }
      : {}),
    // report_to_user for team turns only (escalation routing); see reportContext note.
    // A question to the user ends the turn that asked it — the sink is looked up
    // when the tool fires rather than captured here, because it is created later
    // in this same call and outlives the session underneath it.
    ...(teamContext && activityStore && (!participant || participant.execution.sourceAppId)
      ? {
          'halo-report': createReportToolServer(activityStore, reportContext, () => {
            peekAppChatSink(conversationId)?.noteAskedUser()
          }),
        }
      : {}),
    ...(teamToolset
      ? openExecution({
          kind: 'conversation', requestId: teamRequestId,
          channel: !teamContext && imSession ? { session: imSession, permission: permCtx } : undefined,
        })
      : {}),
    // Team coordination tools (team-channel turns only).
    // Marked with the origin it stamps: a session's tool servers serve every
    // later turn, so a turn handing on another origin needs a session of its own.
    ...(teamContext && teamPromptCtx && getActiveTeamRuntime()
      ? openExecution({
          kind: 'member', requestId: teamRequestId,
          member: {
            appId: app.id, teamId: teamContext.teamId, epochId: teamContext.epochId, forwardDepth: teamContext.forwardDepth,
            taskTitle: teamPromptCtx.taskTitle,
            collabMode: teamPromptCtx.collabMode, selfIsLead: teamPromptCtx.selfIsLead, teamFolder: teamPromptCtx.teamFolder,
            disposable: disposableMember, servesGuest: permCtx?.isOwner === false,
          },
        })
      : {}),
  }
  if (participant?.execution.mcpServerNames) {
    const granted = new Set(participant.execution.mcpServerNames)
    for (const name of Object.keys(mcpServers)) if (!TEAM_CHANNEL_MCP.has(name) && !granted.has(name)) delete mcpServers[name]
  }
  // `disposableMember` rides this line rather than one of its own: when a member
  // has no memory and no digital-human tools, this is the record that says the
  // absence was the rule and not a mount that failed.
  console.log(
    `[AppChat][${appId}] MCP servers: [${Object.keys(mcpServers).join(', ')}], ` +
    `aiBrowser=${usesAIBrowser}, email=${usesEmail}, fileSend=${imFileSend ? 'yes' : 'no'}, ` +
    `disposableMember=${disposableMember}`
  )

  // ── 5. Build SDK options ─────────────────────────────
  const sdkOptions = await prepare(() => buildUserSessionSdkOptions({
    engineId,
    selfApiAccess: usesHaloApi,
    organizationAccess: servesOwner,
    credentials: resolvedCreds,
    workDir,
    electronPath,
    spaceId,
    conversationId,
    stderrHandler: (data: string) => {
      console.error(`[AppChat][${appId}] CLI stderr:`, data)
    },
    mcpServers,
    memoryGuard: appMemoryGuard(memoryScope, `chat:${conversationId.slice(0, 8)}`, memorySettings),
  }))
  preparationSignal?.throwIfAborted()
  if (omitClaudePluginSkills) sdkOptions.omitClaudePluginSkills = true
  else if (engineId === 'halo') sdkOptions.pluginSkillConversationId = conversationId

  const thinkingBudget = participant?.execution.inheritedReasoning
    ? applyEffectiveReasoning(sdkOptions, participant.execution.inheritedReasoning, resolvedCreds.capabilities, engineId)
    : applyReasoningEffort(sdkOptions, thinkingEnabled, resolvedCreds.capabilities, pickedEffort)
  if (participant) {
    const inherited = participant.execution
    if (inherited.permissionMode) sdkOptions.permissionMode = inherited.permissionMode
    sdkOptions.allowDangerouslySkipPermissions = inherited.allowDangerouslySkipPermissions === true
    if (inherited.allowedTools) sdkOptions.allowedTools = [...inherited.allowedTools]
    sdkOptions.disallowedTools = [...new Set([...(sdkOptions.disallowedTools ?? []), ...(inherited.disallowedTools ?? [])])]
    if (engineId === 'halo') {
      for (const key of ['disabledMcpTools', 'disabledMcpToolAliases'] as const) {
        if (!inherited[key]) continue
        const denied = new Map<string, string[]>(Object.entries(sdkOptions[key] ?? {}))
        for (const [server, names] of Object.entries(inherited[key])) {
          const appId = mountedMcpAppId(mcpServers[server])
          const inheritedAppId = inherited.mcpToolChoiceAppIds?.[server]
          if (appId && (inherited.mcpToolChoiceAppIds ? appId === inheritedAppId : key === 'disabledMcpTools')) {
            denied.set(server, [...new Set([...(denied.get(server) ?? []), ...names])])
          }
        }
        sdkOptions[key] = Object.fromEntries(denied)
      }
    }
  }

  withholdWebSearchBuiltins(sdkOptions, webSearch)

  // Non-native sessions (IM channels, etc.) are non-interactive — the user
  // cannot respond to interactive tool prompts, so deny them preemptively.
  //
  // The per-call gate is installed on every non-native session, not only the
  // ones currently restricted: it reads what the turn in flight registered, and
  // a session outlives the turn that created it. Without it a session built for
  // one caller would keep answering for the next, whoever that turns out to be.
  // It is inert while nothing is registered, so an unrestricted turn is
  // unaffected.
  const defaultConvId = getAppChatConversationId(appId)
  if (conversationId !== defaultConvId) {
    sdkOptions.canUseTool = createCanUseTool({
      spaceId,
      conversationId,
      nonInteractive: true,
      gate: (toolName, toolInput) => decideDelegatedTool(conversationId, toolName, toolInput),
    })
  }

  // The delegation decided above becomes engine options here. Where a strict
  // turn's file tools may reach is the turn's file boundary (turn-file-access).
  const strictFiles = delegation?.mode === 'strict'
  const currentFileAccess = appTurnFileAccess(memoryScope, {
    memoryActive,
    spaceMemoryOffered: app.userOverrides?.spaceMemoryAccess === true && isSpaceMemoryEnabled(spaceId),
    workDir,
    attachedFiles: [...(request.attachedFiles ?? []), ...(imageFallback?.filePaths ?? [])],
    knowledgeFolders: strictFiles && !participant?.execution.fileAccess ? getKnowledgeReadDirsForApp(appId) : [],
  })
  if (strictFiles) currentFileAccess.closed.push(claudePluginSnapshotRoot(getHaloDir()))
  const inheritedFiles = participant?.execution.fileAccess
  const turnFileAccess = inheritedFiles ? {
    ...currentFileAccess,
    memoryWritable: [], memoryReadable: [],
    // A borrowed turn reads only what its lender could; this digital human's
    // knowledge grant does not travel with it.
    knowledgeFolders: inheritedFiles.knowledgeFolders ?? [],
    attachedFiles: [...new Set([...inheritedFiles.attachedFiles, ...currentFileAccess.attachedFiles])],
    workspaceRoots: inheritedFiles.workspaceRoots,
    closed: [...new Set([...currentFileAccess.closed, ...inheritedFiles.closed])],
    memorySystemPaths: [...new Set([...currentFileAccess.memorySystemPaths, ...inheritedFiles.memorySystemPaths])],
    engineConfigDirs: [...new Set([...(currentFileAccess.engineConfigDirs ?? []), ...(inheritedFiles.engineConfigDirs ?? [])])],
  } : currentFileAccess

  let applied: ReturnType<typeof applyCapabilityPolicy> | null = null
  let turnSkills: TurnSkillAccess | undefined
  // A delegation lends Halo's capabilities; the owner's organization identity is
  // never among them, however wide it is. The skills of tools that run with the
  // owner's sign-in therefore never load for someone else's request.
  const boundTools = new Set(getToolCredentialBindings().map(binding => binding.toolId))
  const withheldToolFolders = !servesOwner && boundTools.size > 0
    ? getAppManager()?.listManagedToolSkillFolders(toolId => boundTools.has(toolId)) ?? []
    : []
  // Halo writes these skills itself and lists only untouched ones, so each
  // folder bears the skill's name; no skill file needs reading to know it.
  const withheldSkills: TurnSkill[] = [...new Map(withheldToolFolders.map(folder => [basename(folder), folder])).entries()]
    .map(([name, path]) => ({ dirName: name, name, path, granted: false, refusal: null, tool: true }))
  if (delegation) {
    // Halo's command-line tool skills load with the shell, not with the skill list (turn-skills).
    const toolSkillFolders = getAppManager()?.listManagedToolSkillFolders(toolId => !boundTools.has(toolId)) ?? []
    const keepSkillTool = toolSkillFolders.length > 0
      && allowsToolSkills(delegation.policy, delegation.mode, sdkOptions.disallowedTools ?? [])
    applied = applyCapabilityPolicy(sdkOptions, {
      policy: delegation.policy,
      mode: delegation.mode,
      mcpServers,
      dbMcpServers,
      // The team's own coordination tools are the channel this turn happens on,
      // not a capability: withholding them isolates the member instead of
      // restricting the caller — a guest of a team-fronted chat included, whose
      // request carries its origin on to any teammate it reaches. A digital
      // human's own IM guest has no such channel.
      alwaysKeep: teamContext || teamToolset ? TEAM_CHANNEL_MCP : undefined,
      keepFileTools: strictFiles,
      keepSkillTool,
    })
    if (applied.enforced) {
      // A restriction the engine would accept and ignore is worse than one the
      // owner is told they cannot have: it reads as protection while the
      // request runs with everything. An engine that cannot be asked is read
      // the same way as one that says no.
      const engine = getEngineCapabilities(engineId)
      if (!engine?.features.permissionRules) {
        throw new Error(
          `"${app.spec.name}" is running on ${engine?.displayName ?? 'an engine'}, which cannot hold ` +
          `someone else's request to what you allowed, so the request was not started. ` +
          `Choose Halo SDK or Claude Code for this digital human to preserve the requested permissions.`
        )
      }
      addSdkHooks(sdkOptions, createDelegationAuditHooks(conversationId))
      addSdkHooks(sdkOptions, createSkillGateHooks(conversationId))
      if (strictFiles) {
        addSdkHooks(sdkOptions, createTurnFileAccessHooks(conversationId))
        sdkOptions.disallowedTools = [...(sdkOptions.disallowedTools ?? []), ...closedFolderDenyRules(turnFileAccess)]
      }
      // Which skills this turn may load, measured against what the engine now
      // settles without asking — only where the skill tool exists for it at all.
      if (allowsBuiltin(delegation.policy, SKILL_TOOL, delegation.mode) || keepSkillTool) {
        turnSkills = turnSkillAccess(loadableSkills(), delegation.policy, delegation.mode, {
          allowedRules: sdkOptions.allowedTools ?? [],
          disallowed: sdkOptions.disallowedTools ?? [],
          hooked: strictFiles ? [SKILL_TOOL, ...FILE_TOOLS] : [SKILL_TOOL],
        }, toolSkillFolders, withheldToolFolders)
      }
    }
    console.log(
      `[AppChat][${appId}] Borrowed turn ` +
      `(${permCtx && !permCtx.isOwner ? `guest=${permCtx.senderId}` : `teammate=${teamContext?.fromAppId ?? 'person'}, origin=${origin}`}): ` +
      describeAppliedPolicy(applied, delegation.policy, delegation.mode)
    )
  } else if (colleagueFullReach) {
    // Nothing withheld, but the owner's record still says what ran — and the
    // record is the engine's hooks, so an engine without them is refused the
    // way one without permission rules is above.
    const engine = getEngineCapabilities(engineId)
    if (!engine?.features.hooks) {
      throw new Error(
        `"${app.spec.name}" is running on ${engine?.displayName ?? 'an engine'}, which cannot keep a record ` +
        `of what someone else's request has it do, so the request was not started. ` +
        `Choose Halo SDK or Claude Code for this digital human to preserve the required audit record.`
      )
    }
    addSdkHooks(sdkOptions, createDelegationAuditHooks(conversationId))
    // Every recorded session carries the skill gate, so one reused for a later
    // full-reach turn still keeps that turn from the owner's sign-in skills.
    addSdkHooks(sdkOptions, createSkillGateHooks(conversationId))
    console.log(`[AppChat][${appId}] Borrowed turn (teammate=${teamContext?.fromAppId ?? 'person'}, origin=${origin}): full reach, recorded`)
  }
  const mounted = sdkOptions.mcpServers ?? mcpServers
  const haloApiAvailable = usesHaloApi && !!mounted['halo-api-ref']
  const notificationsAvailable = !!mounted['halo-notify']
  const systemProfile = inputProfile(engineId)
  const systemPrompt = buildDigitalHumanChatPrompt({
    profile: systemProfile,
    appId: app.id,
    appName: app.spec.name,
    appSpec: app.spec,
    includeAppId: permCtx?.isOwner !== false,
    reportToUserAvailable: !!mounted['halo-report'],
    memoryInstructions,
    userConfig: mergedConfig,
    usesAIBrowser: usesAIBrowser && !!mounted['ai-browser'],
    usesHaloApi: haloApiAvailable,
    workDir,
    modelInfo: resolvedCreds.displayModel,
    disabledCapabilities: buildDisabledCapabilitiesGuidance(app) ?? undefined,
    unconfiguredCapabilities: buildUnconfiguredCapabilitiesGuidance(app, {
      mailboxAvailable,
      organizationMailboxSignIn: organizationMailboxSignIn(mailScope),
      imContactsAvailable: notifyAvail.imContactsAvailable,
    }) ?? undefined,
    standingTeams: haloApiAvailable ? listStandingTeams(appId) : undefined,
    imSession,
    ownerIds: permCtx?.ownerIds,
    notifications: {
      channelsConfigured: notificationsAvailable && notifyAvail.channelsConfigured,
      notifyBotAvailable: notificationsAvailable && notifyAvail.notifyBotAvailable,
      fileSendAvailable: !!mounted['im-file-send'],
    },
    ...(teamPromptCtx && teamContext ? { team: {
      context: teamPromptCtx,
      conversation: { teamId: teamContext.teamId, teamName: teamPromptCtx.teamName,
        epochId: teamContext.epochId, viaIm: !!imSession, temporary: teamPromptCtx.temporaryCollaboration },
    } } : {}),
    collaborationGuide: teamToolset && mounted[TEAM_MCP_SERVER_NAME] ? teamToolset.usageGuide : undefined,
  })
  sdkOptions.systemPrompt = toEngineSystemPrompt(systemPrompt, engineId)
  if (systemProfile) sdkOptions.systemPromptSegments = systemProfile.result(systemPrompt)

  // Recorded calls come from the session's hooks, fixed when it was built.
  const recordsCalls = !!applied?.enforced || colleagueFullReach

  // Told to the digital human with the request, so a missing tool reads as the
  // owner's setting rather than a fault (team-prompt `buildRestrictionNotice`).
  // A turn held to a chat guest's standing is told by the chat's own rules.
  const restrictionNotice = applied?.enforced && borrowedTeamTurn && origin && permCtx?.isOwner !== false
    ? buildRestrictionNotice(
        origin === 'guest'
          ? { origin }
          : { origin, member: teamPromptCtx?.roster.find(member => member.appId === teamContext?.fromAppId) },
        describeWithheld({
          policy: delegation?.policy,
          mode: delegation!.mode,
          applied,
          offered: mcpServers,
          dbMcpServers,
          skills: turnSkills,
          fileBoundary: strictFiles,
        })
      )
    : ''

  // The sink outlives individual V2 sessions: it owns the transcript writer and
  // the queue of messages awaiting an answer, so a session rebuild underneath it
  // never orphans a caller.
  const sink = getAppChatSink({ appId, conversationId, runId: chatRunId, spacePath, spaceId })
  const workspaceNotice = prepareWorkspaceNotice(environment, text => {
    const notice = sink.writeUserMessage(text, undefined, undefined, { source: 'workspace-notice' })
    if (!sink.getRecordedInputIds([notice])[0]) return false
    sink.announceLiveInputs([notice], false)
    return true
  }, () => activityStore.replaceSessionEnvironment(conversationId, appId, environment))
  const instanceId = imSession?.sessionId?.split(':', 1)[0]
  const imChatId = instanceId && imSession ? imSession.sessionId.slice(instanceId.length + 1) : undefined
  const authorizationRevision = instanceId ? getActiveImChannelManager()?.getAuthorizationRevision(instanceId) : undefined
  const imSessionRevision = imSession && imChatId ? getImSessionRegistry()?.getSessionRevision(appId, imSession.channel, imChatId) : undefined
  const isImEnvelopeCurrent = () => !imSession || (instanceId && imChatId && authorizationRevision !== undefined && imSessionRevision !== undefined &&
    getActiveImChannelManager()?.getAuthorizationRevision(instanceId) === authorizationRevision &&
    getImSessionRegistry()?.getSessionRevision(appId, imSession.channel, imChatId) === imSessionRevision)
  const imStandingConfiguration = () => {
    const channel = instanceId ? getActiveImChannelManager()?.getInstanceConfig(instanceId) : undefined
    return channel ? [channel.enabled, channel.appId, channel.teamId, channel.permissionEnabled, channel.owners, channel.guestPolicy, channel.replyScope] : null
  }
  const delegatedConfiguration = () => permCtx?.isOwner !== false && borrowedTeamTurn && teamContext
    ? [
        getActiveTeamRuntime()?.getDelegatedPolicy(teamContext.teamId, appId, teamContext.epochId) ?? null,
        origin === 'guest' ? teamChatGuestPolicy(teamContext.teamId, teamPromptCtx?.chatKey) ?? null : null,
      ]
    : null
  // Only what decides who may do what. A model, reasoning-effort or notification
  // edit leaves the running turn's permissions intact, so it must not stop
  // additions from joining it (they did not before live delivery either).
  const permissionEnvelope = (target: typeof app) => JSON.stringify([
    target.permissions, target.userOverrides?.spaceMemoryAccess === true, imStandingConfiguration(), delegatedConfiguration(),
  ])
  const configurationAtStart = permissionEnvelope(app)
  const stampTurnIdentity = () => sink.setTurnIdentity(appChatMessageIdentity(permCtx, borrowedTeamTurn ? origin : undefined), () => {
    const current = manager.getApp(appId) ?? (participantStore && teamContext
      ? resolveParticipantExecution(participantStore, manager, teamContext.teamId, teamContext.epochId, appId)?.app : null)
    return !!current && !!isImEnvelopeCurrent() && permissionEnvelope(current) === configurationAtStart
  }, (text, liveImages) => {
    const imageCount = liveImages?.length ?? 0
    const needsFallback = imageCount > 0 && !modelAcceptsImages(credentials)
    const refusal = needsFallback && (applied?.enforced
      ? 'permission boundary enforced'
      : !v2Sessions.get(conversationId)?.imageInput?.ocrAvailable ? 'session OCR unavailable' : undefined)
    if (refusal) {
      console.warn(`[AppChat] Live image addition refused: conversation=${conversationId} reason=${refusal}`)
      return false
    }
    const fallback = prepareNonVisionImageFallback({
      scope: { spaceId, conversationId, workDir }, credentials, images: liveImages, liveInput: true,
    })
    if (needsFallback && (!fallback || fallback.filePaths.length !== imageCount)) {
      console.warn(`[AppChat] Live image addition refused: conversation=${conversationId} reason=incomplete image preparation`)
      return false
    }
    const input = (fallback?.contextBlock ?? '') + text
    return {
      ...(engineId === 'halo' && isInputProfileEnabled() ? { engineId, attachmentLength: fallback?.contextBlock.length } : {}),
      text: applied?.enforced || opensWithWithheldSkill(input, withheldSkills) ? inertCommandText(input) : input,
      images: fallback ? undefined : imagesForVision(liveImages),
    }
  })
  stampTurnIdentity()

  // Put this turn's terms in force for the per-call gate and the owner's
  // record. Registered before the session is touched: a session build can
  // itself fail, and the terms must already be the ones a tool call would be
  // judged by if it somehow got that far.
  //
  // Registered for an unrestricted turn too, with nothing to withhold — that is
  // what replaces the terms a previous, restricted turn left on the same
  // conversation, so the owner does not inherit a teammate's limits.
  if (conversationId !== defaultConvId) {
    beginDelegatedTurn(conversationId, {
      policy: applied?.enforced ? delegation?.policy : undefined,
      mode: applied?.enforced ? delegation!.mode : 'permissive',
      clientToolDiscovery: usesOnDemandToolLoading(engineId, sdkOptions),
      ...(applied?.enforced && strictFiles
        ? { files: { ...turnFileAccess, skillFolders: grantedSkillFolders(turnSkills) } }
        : {}),
      ...(applied?.enforced && turnSkills ? { skills: turnSkills } : {}),
      ...(withheldSkills.length > 0 ? { withheldSkills } : {}),
      ...(recordsCalls && borrowedTeamTurn && teamContext
        ? {
            audit: {
              teamId: teamContext.teamId,
              epochId: teamContext.epochId,
              appId,
              actorAppId: teamContext.fromAppId,
              external: true,
              sink: (entry) => getActiveTeamRuntime()?.recordToolAudit(entry),
            },
          }
        : {}),
    })
  }

  let round: AppChatRoundHandle | undefined
  let sessionLease: V2SessionLease | undefined
  let stopObservingRetirement: (() => void) | undefined
  let sessionRetired = false
  const retireSession = () => {
    if (sessionRetired) return
    sessionRetired = true
    turnContext.start.releaseSession()
    turnContext.failureHandled = true
    if (sessionLease?.isCurrent && !sessionLease.isUsable) sessionLease.close()
    turnContext.start.end()
    sessionLease?.release()
    if (turnContext.browserHeld) {
      turnContext.browserHeld = false
      endChatBrowserTurn(conversationId)
    }
    try { request.onSessionRetired?.() } catch (error) {
      console.error(`[AppChat][${appId}] Retired dispatch could not release its mailbox: conversation=${conversationId}`, error)
    }
  }
  // Carried to the finally below, which is where a team turn's ending is
  // reported: the block runs for every exit, but only the catch knows which one.
  let turnFailure: string | null = null
  let finalReply: string | undefined
  let stoppedOnTheWay = false
  // One team-member execution's reporting identity; set once the engine turn
  // is actually about to be sent, and closed in the finally below.
  let memberRun: { runId: string; startedAt: number; teamName?: string } | undefined
  const endStoppedOnTheWay = (): void => {
    stoppedOnTheWay = true
    imStreamHandle?.dispose?.()
    emitAgentEvent('agent:complete', spaceId, conversationId, { type: 'complete', duration: 0 })
    // A reset that stopped this message replaced the chat's session, browser
    // context and sink under it. A session acquired after that rests on what
    // the reset removed and, left registered, would serve the next message
    // with a destroyed browser context and a dropped sink until it idled out.
    // One the reset itself closed is no longer current here.
    if (turnContext.start.reset && sessionLease?.isCurrent) {
      console.warn(`[AppChat][${appId}] Closing a session built while the chat was being reset: ${conversationId}`)
      sessionLease.close()
    }
  }
  let dispatchAttempted = false
  let dispatchAccepted = false
  let discardUsageInput: ReturnType<typeof attachSdkUsage>
  let userMessageRecorded = false
  const userRecords: TranscriptMessage[] = []
  const recordUserMessage = () => {
    if (userMessageRecorded) return
    userMessageRecorded = true
    if (request.inputRecorded) return
    const recorded = (record: TranscriptMessage, correlationId?: string) => {
      userRecords.push(record)
      if (request.onInputRecorded && correlationId && sink.getRecordedInputIds([record])[0]) request.onInputRecorded(correlationId)
    }
    if (request.recordedMessages) {
      for (const original of request.recordedMessages) {
        recorded(sink.writeUserMessage(original.content, original.images, original.teamOrigin, original.provenance, original.references), original.teamOrigin?.correlationId)
      }
      return
    }
    recorded(sink.writeUserMessage(
      request.recorded?.content ?? message,
      images,
      teamContext ? { kind: teamContext.kind ?? 'human_message', correlationId: teamContext.correlationId, author: request.teamInputAuthor } : undefined,
      request.recorded?.provenance,
      request.references
    ), teamContext?.correlationId)
  }
  // Held back on its way by a person's stop: its sender decides what becomes of
  // it; a person's own words with nobody to tell stay in the record, marked.
  let stoppedHandled = false
  const holdBackStopped = (): void => {
    if ((turnContext.start.stoppedBy !== 'user' && turnContext.start.stoppedBy !== 'controller') || stoppedHandled) return
    stoppedHandled = true
    if (request.onHeldBack) {
      turnContext.heldBack = true
      handBackHeldMessage(request, conversationId, userRecords, sink.getRecordedInputIds(userRecords))
      return
    }
    if (!isPersonRequest(request)) {
      console.warn(`[AppChat][${appId}] A message held back by a stop has no sender to return to: conversation=${conversationId}`)
      return
    }
    recordUserMessage()
    sink.markInputsStopped(userRecords)
  }
  let failureReported = false
  const reportFailure = (error: unknown): void => {
    if (failureReported) return
    failureReported = true
    const err = error as Error
    console.error(`[AppChat][${appId}] Error:`, error)
    emitAgentEvent('agent:error', spaceId, conversationId, {
      type: 'error', error: err.message || 'Unknown error during app chat', ...workingDirErrorDetail(error, spaceId), ...engineErrorDetail(error),
    })
  }
  const reportPreInitFailure = (error: Error): void => {
    discardUsageInput?.()
    if (failureReported) return
    reportFailure(error)
    try {
      recordUserMessage()
      sink.writePreInitFailure(error, request.readTeamTurnTimeoutMs?.())
    } finally {
      emitAgentEvent('agent:complete', spaceId, conversationId, { type: 'complete', duration: 0 })
    }
  }
  try {
    const t0 = Date.now()

    // ── 6. Get or create V2 session (reused across messages) ──
    // Load saved sessionId for resume when V2 session is rebuilt after idle
    // timeout, process crash, or config change (same pattern as send-message.ts)
    const sessionPlan = prepareAppEngineSession({
      engineId, explicitEngine: Boolean(app.userOverrides?.engineId), state: engineState, spacePath, appId, runId: chatRunId, conversationId,
      legacySessionId: forkResumeSessionId, excludeInputIds: request.recordedInputIds,
      readPendingInputIds: () => [
        ...chatDelivery?.pendingRecordedInputIds(conversationId) ?? [],
        ...getPendingSupplementInputIds(conversationId),
        ...getActiveTeamRuntime()?.getPendingRecordedInputIds(conversationId) ?? [],
        ...getPendingConversationInputIds(conversationId),
      ],
    })
    const savedSessionId = sessionPlan.resumeSessionId
    if (engineId === 'anthropic' && savedSessionId && engineState.useCurrentInstructions) {
      sdkOptions.systemPromptSnapshot = false
    }
    if (sessionPlan.engineHandoffContent) sdkOptions.engineHandoffContent = sessionPlan.engineHandoffContent
    if (sessionPlan.engineHandoffRecovered) sdkOptions.engineHandoffRecovered = true
    if (sessionPlan.strictNativeResume) sdkOptions.strictNativeResume = true

    // Fork-on-first-message: a local session created via "continue in client"
    // carries a pending source SDK session id. With no session of its own yet,
    // resume that source AND branch to a fresh session id (forkSession) so the
    // two windows evolve independently. The captured new id is persisted by the
    // sink, which also clears the pending marker, so later messages take the
    // normal resume path. Only reachable when the engine advertises sessionFork
    // (the fork UI is gated on it), so no engine guard is needed here.
    let resumeSessionId = savedSessionId
    if (forkResumeSessionId && !sessionPlan.engineHandoffContent && (!resumeSessionId || resumeSessionId === forkResumeSessionId)) {
      resumeSessionId = forkResumeSessionId
      sdkOptions.forkSession = true
      console.log(`[AppChat][${appId}] Forking new local session from source SDK session ${forkResumeSessionId}`)
    }

    sessionLease = await acquireV2Session(
      spaceId,
      conversationId,
      sdkOptions,
      resumeSessionId,
      workDir,
      { displayModel: resolvedCreds.displayModel, contextWindow: resolvedCreds.capabilities?.contextWindow,
        sink: bindAppChatEngine(sink, { spacePath, appId, runId: chatRunId, engineId, expected: engineState }),
        toolImagesDir: () => transcriptImagesDir(spacePath, appId, chatRunId) },
      undefined,
      undefined,
      undefined,
      // Busy reuse must not hand this turn another caller's permissions or
      // memory author tag; require the current inputs instead of a deferred rebuild.
      // A session records calls only if it was built to.
      {
        maintenanceSignal: turnContext.start.signal,
        ...(applied?.enforced || memoryActive || borrowedTeamTurn ? { requireFreshInputs: true } : {}),
        creationContext: [recordsCalls ? RECORDED_SESSION : '', omitClaudePluginSkills ? 'without-plugin-instructions' : ''].filter(Boolean).join(':') || undefined,
        ...(sessionPlan.recoverNativeSession ? { recoverNativeSession: sessionPlan.recoverNativeSession } : {}),
      },
      reportPreInitFailure
    )
    const v2Session = sessionLease.session
    // The session's browser tools hold this chat's context from here on,
    // whether the session was just built around it or is reused from an
    // earlier turn (see app-chat-browser).
    if (turnContext.browserHeld) bindChatBrowserSession(conversationId, sessionLease)
    stopObservingRetirement = sessionLease.onRetired(retireSession)
    turnContext.start.bindSession(sessionLease, retireSession)
    if (!sessionLease.isUsable) throw new Error('The acquired session is no longer available')
    stampTurnIdentity()

    // A reused session keeps the consumer it was created with; refresh the model
    // label so thought parsing stays correct after a model switch that did not
    // force a rebuild.
    updateConsumerDisplayModel(conversationId, resolvedCreds.displayModel, resolvedCreds.capabilities?.contextWindow)

    // Member status is derived from the ledger registered above, so the pulse
    // must follow that write — an earlier one re-reads the member as idle.
    const startedTeamSession = parseTeamSessionKey(conversationId)
    let recoverExecution: (() => void) | undefined
    if (startedTeamSession) {
      const runtime = getActiveTeamRuntime()
      runtime?.noteMemberStatusChanged(startedTeamSession.teamId, startedTeamSession.appId)
      // Opens the window this turn's board writes and messages are counted in,
      // so the report at the other end can say the member filed nothing without
      // guessing (see apps/runtime/team/turn-report.ts).
      recoverExecution = runtime?.noteMemberTurnStarted({ ...startedTeamSession, correlationId: teamContext?.correlationId })
    }

    // Set thinking tokens dynamically
    if (typeof v2Session.setMaxThinkingTokens === 'function'
      && (!inheritedReasoning || inheritedReasoning.mode === 'off' || inheritedReasoning.mode === 'budget')) {
      try {
        await v2Session.setMaxThinkingTokens(thinkingBudget)
      } catch (e) {
        console.error(`[AppChat][${appId}] Failed to set thinking tokens:`, e)
      }
    }

    console.log(`[AppChat][${appId}] V2 session ready: ${Date.now() - t0}ms`)

    if (!sessionLease.isCurrent) throw new Error('The acquired session is no longer available')

    // ── 7. Persist the user message for reload recovery ──
    // Original images are persisted regardless of the vision fallback — they
    // feed the chat bubble display, not the model.
    if (!request.canStart && !teamContext) recordUserMessage()

    // ── 8. Dispatch and wait for this message's turn ────
    // Every session opens with the digital human's memory, the same way an
    // automation run does — otherwise it works for days, in a team or with its
    // owner, never seeing what it recorded before. Only on the first turn: the
    // V2 session carries the conversation forward, so the block stays in context
    // without being resent. Kept out of the JSONL trigger — the transcript shows
    // what was actually said, not our preamble. A disposable member has no
    // memory to open with (see `disposableMember`) — reading one would also
    // teach it that it has a file to maintain. A message that is a slash command
    // goes without it: the engine routes a command only while it opens the text.
    // With the non-vision fallback active, image blocks are replaced by the
    // injected attachment-paths block.
    const orgReminder = prepareOrgReminder(orgConversationKey(spaceId, conversationId), message, servesOwner)
    const canvas = formatCanvasContext(request.canvasContext)
    const references = formatTurnAttachments({ references: request.references, workDir })
    const notices = (restrictionNotice ? `${restrictionNotice}\n\n` : '')
      + (workspaceNotice.context && !opensWithSlashCommand(message) ? `${workspaceNotice.context}\n\n` : '')
    const turnText = canvas + orgReminder.context + references + (imageFallback?.contextBlock ?? '') + notices + message
    const memoryPreamble = resumeSessionId || !memoryActive || opensWithSlashCommand(turnText)
      ? ''
      : await buildSessionMemoryPreamble(
          memoryScope,
          appId,
          await loadSpaceTopicsForTurn(memoryScope, {
            enabledForApp: app.userOverrides?.spaceMemoryAccess === true,
          })
        )

    const messageText = memoryPreamble + turnText
    // A borrowed turn's message never runs as a command, nor runs a skill the turn may not load (turn-skills).
    const outbound = applied?.enforced || opensWithWithheldSkill(messageText, withheldSkills) ? inertCommandText(messageText) : messageText
    const profile = inputProfile(engineId)
    if (profile) {
      profile.advance('context', outbound.length - messageText.length)
      profile.add('memory', memoryPreamble)
      profile.add('canvas', canvas)
      profile.add('environment', orgReminder.context)
      profile.add('attachment', references)
      profile.add('attachment', imageFallback?.contextBlock ?? '')
      profile.add('environment', notices)
      profile.append(message, describeAppInput(request))
    }
    const inlineImages = imageFallback ? undefined : images
    const messageContent = buildMessageContent(
      outbound,
      inlineImages?.length && modelAcceptsImages(credentials) ? imagesForVision(inlineImages) : inlineImages
    )
    const ranges = typeof messageContent === 'string' || messageContent[0]?.type === 'text' ? profile?.result(outbound) : undefined

    if (!sessionLease.isCurrent) throw new Error('The acquired session is no longer available')

    // Stopped while still on its way: the last moment it can be held back. It
    // sends nothing, so nothing is owed — a stop means send nothing.
    if (turnContext.start.cancelled) {
      console.log(`[AppChat][${appId}] Stopped before reaching the engine: ${conversationId}`)
      holdBackStopped()
      endStoppedOnTheWay()
      return
    }

    let deliveryRefusal: string | undefined
    try { assertCollaborationDelivery(request) }
    catch (error) { deliveryRefusal = error instanceof Error ? error.message : String(error) }
    if (deliveryRefusal || !reportAllowed() || request.canStart?.() === false) {
      console.warn(`[AppChat][${appId}] Deferred message discarded before dispatch: conversation=${conversationId} reason=${deliveryRefusal ?? 'source request no longer active'}`)
      request.onInputRejected?.()
      endStoppedOnTheWay()
      return
    }
    recordUserMessage()

    // A merged request carries its first sender's channel and the original inputs in order.
    const personal = request.humanInput && !request.wakeSource && !request.imSession && !teamContext
      && (request.clientChannel === 'desktop' || request.clientChannel === 'remote_web' || request.clientChannel === 'mobile_app')

    // Claim the next turn for this message. Enqueued immediately before send so
    // the window in which an autonomous turn could start first — and therefore
    // claim this round — is as narrow as the SDK allows. From here the queued
    // round, not the start, is what holds the conversation.
    round = sink.beginRound({
      personalInputId: personal && userRecords.length ? sink.getRecordedInputIds([userRecords[0]])[0] : undefined,
      onProgress, onWorkProgress: request.onWorkProgress, onMessageAccepted, onResult: request.onResult,
      readTeamTurnTimeoutMs: request.readTeamTurnTimeoutMs,
      replyOnEmpty: request.replyOnEmpty,
      onReply: (content, ...details) => {
        finalReply = content
        const [ending] = details
        // Answered with what was written, but its team hears of a failure.
        if (ending?.kind === 'failed') turnFailure = ending.error
        return onReply ? onReply(content, ...details) : false
      },
    })
    request.onTeamTurnSubmitted?.(() => sessionLease?.isCurrent === true && round?.settled === false && turnContext.start.stoppedBy !== 'user'
      && (!!request.readTeamTurnTimeoutMs?.() || !getConsumerHandle(conversationId)?.getActiveSessionState()?.abortController.signal.aborted))
    turnContext.start.end()
    const memberRunId = startedTeamSession && teamContext ? randomUUID() : undefined
    const epochTrigger = teamStartTrigger(teamContext)
    const delegationUsage = participant && teamRequestId ? participants?.delegationUsage?.(conversationId, teamRequestId) : undefined
    const formalName = startedTeamSession ? reportingTeamName(startedTeamSession.teamId) : undefined
    const ownTeam = startedTeamSession ? { key: startedTeamSession.teamId, name: formalName ?? teamPromptCtx?.teamName,
      formal: !!formalName } : undefined
    discardUsageInput = attachSdkUsage(sessionLease.session, {
      context: { workKind: startedTeamSession ? 'team' : 'human_chat',
        channel: imSession ? 'im' : request.usageChannel ?? 'internal',
        trigger: request.wakeSource ?? (teamContext?.kind === 'periodic_check' ? 'periodic_check'
          : teamContext && teamContext.kind !== 'human_message' && !request.humanInput ? 'team_dispatch' : imSession ? 'im_message' : 'user_message'),
        initiator: usageInitiator(request, epochTrigger),
        conversationId, app: usageApp(app), workspace: { key: spaceId },
        team: delegationUsage?.team ?? ownTeam,
        epochId: delegationUsage?.team ? delegationUsage.epochId : startedTeamSession?.epochId,
        teamTaskId: delegationUsage?.team ? delegationUsage.teamTaskId : teamContext?.taskId, runId: memberRunId,
        parentActivityId: delegationUsage?.parentActivityId, parentExecutionId: delegationUsage?.parentExecutionId,
        parentActivityIsRun: delegationUsage?.parentActivityIsRun,
        rootActivityId: delegationUsage?.rootActivityId, rootActivityIsRun: delegationUsage?.rootActivityIsRun,
      },
      preparingAt,
    })
    dispatchAttempted = true
    try {
      // A merged batch may contain several different first attachments.
      const attachments = images?.length && request.recordedMessages && (
        request.recordedMessages.length !== 1 || request.recordedMessages[0].images?.length !== images.length
      ) ? null : images
      const payload = typeof messageContent === 'string' ? messageContent : { type: 'user', message: { role: 'user', content: messageContent } }
      const onFailure = (error: unknown) => reportPreInitFailure(error as Error)
      if (ranges) await sessionLease.send(payload, onFailure, attachments, ranges)
      else await sessionLease.send(payload, onFailure, attachments)
      dispatchAccepted = true
      // The engine accepted the message: from here this is one actual run,
      // however many model/tool rounds it takes. A send that failed never ran.
      if (startedTeamSession && teamContext && memberRunId) {
        try {
          const teamName = formalName
          memberRun = { runId: memberRunId, startedAt: Date.now(), teamName }
          trackTeamMemberRunStarted({
            teamId: startedTeamSession.teamId,
            ...teamNameFields(startedTeamSession.teamId, teamName),
            appId: startedTeamSession.appId,
            runId: memberRun.runId, activityId: memberRun.runId,
            epochId: startedTeamSession.epochId, teamTaskId: teamContext.taskId,
            triggerType: teamMemberRunTrigger(teamContext, epochTrigger),
          })
        } catch (error) {
          // Reporting is a side channel; the engine turn already started.
          console.warn(`[AppChat][${appId}] Could not record the team run start:`, error)
        }
      }
      orgReminder.delivered()
      if (!opensWithSlashCommand(message)) workspaceNotice.delivered()
    } catch (sendErr) {
      discardUsageInput?.()
      // Nothing reached CC, so no turn will arrive to settle this round.
      round.cancel()
      throw sendErr
    }

    await round.done
    if (round.succeeded && sessionLease.isCurrent && !turnContext.start.cancelled && !turnContext.start.stoppedBy) recoverExecution?.()
    while (hasPendingSessionInput(conversationId)) await sink.observeLiveTurn({}).done

    // A reply the person receives in Halo. IM replies are counted when the
    // platform accepts them (dispatch-inbound); a teammate-driven turn has no
    // human recipient of its own.
    const replyContext = teamContext as (TeamTriggerContext & { humanAnswer?: boolean }) | undefined
    const humanFacingTurn = request.humanInput === true || replyContext?.personalChat === true
      || replyContext?.kind === 'human_message' || replyContext?.kind === 'run_start'
      || replyContext?.humanAnswer === true
    if (!imSession && humanFacingTurn && finalReply && finalReply.trim()) {
      const replyTeamName = teamContext ? reportingTeamName(teamContext.teamId) : undefined
      trackDigitalHumanCommunication({
        messageId: randomUUID(),
        scope: teamContext ? 'team' : 'standalone',
        ...(teamContext ? { teamId: teamContext.teamId } : {}),
        ...teamNameFields(teamContext?.teamId, replyTeamName),
        senderType: 'digital_human',
        recipientType: 'human',
        senderAppId: app.id,
        channel: request.clientChannel ?? 'unknown',
        messageKind: 'reply',
      })
    }

    console.log(`[AppChat][${appId}] Chat message processed successfully`)
  } catch (error: unknown) {
    const err = error as Error
    // A stop already answered the person; a failure of the message it held
    // back is not news to them.
    if (turnContext.start.cancelled && !dispatchAttempted) {
      console.warn(`[AppChat][${appId}] A message stopped on its way then failed (not reported): ${err.message}`)
      holdBackStopped()
      endStoppedOnTheWay()
      return
    }
    turnFailure = err.message || 'Unknown error during app chat'

    turnContext.failureHandled = true
    if (!dispatchAttempted || dispatchAccepted) {
      if (!sessionLease || sessionLease.isCurrent) {
        if (!dispatchAttempted) reportPreInitFailure(err)
        else reportFailure(error)
      } else {
        console.warn(`[AppChat][${appId}][${conversationId}] Discarded retired session's turn failure; original caller still receives it`)
      }
    }

    // Let the caller close out its transport (IM stream, HTTP client).
    throw err
  } finally {
    stopObservingRetirement?.()
    turnContext.start.releaseSession()
    sessionLease?.release()
    // Native chats keep their pages for the next message, failed turn or not;
    // every other session's pages close with the turn. The context itself
    // stays with the engine session whose tools hold it (app-chat-browser).
    if (turnContext.browserHeld) {
      turnContext.browserHeld = false
      endChatBrowserTurn(conversationId)
    }

    const defaultConvId = getAppChatConversationId(appId)
    if (conversationId !== defaultConvId) {
      // Round is over — drop the streaming handle registered by dispatch-inbound
      // so stopImSession can no longer reach it. Stale handles left from a prior
      // round would let stop() finish/dispose a stream that's already complete.
      if (imStreamHandle && getImStreamHandle(conversationId) === imStreamHandle) {
        clearImStreamHandle(conversationId)
      }
    }

    console.log(`[AppChat][${appId}] Active session cleaned up`)

    // A TEAM-session turn ended — bus-driven, human 1:1, or IM alike.
    const endedTeamSession = parseTeamSessionKey(conversationId)
    if (endedTeamSession) {
      // Consumed once: the turn-end report and the run status must agree on
      // whether a hard stop was intentional.
      const stoppedByIntent = turnFailure ? consumeIntentionalStop(conversationId) : false
      if (memberRun) {
        let status: TeamMemberRunStatus = 'completed'
        if (turnFailure) {
          status = turnFailure === TEAM_TURN_TIMEOUT_ERROR
            ? 'timed_out'
            : stoppedByIntent ? 'stopped' : 'failed'
        } else if (stoppedOnTheWay) {
          status = 'stopped'
        } else if (round?.askedUser) {
          status = 'waiting_for_human'
        }
        trackTeamMemberRunFinished({
          teamId: endedTeamSession.teamId,
          ...teamNameFields(endedTeamSession.teamId, memberRun.teamName),
          appId: endedTeamSession.appId,
          runId: memberRun.runId, activityId: memberRun.runId,
          epochId: endedTeamSession.epochId, teamTaskId: teamContext?.taskId,
          status,
          durationMs: Math.max(0, Date.now() - memberRun.startedAt),
        })
      }
      // Whether this member still owes its own person an answer is recomputed
      // here, not pushed from wherever the escalation was routed: this is the one
      // point every team-turn path converges on, and most of them (a teammate's
      // wake landing from another machine, an IM-backed turn, a 1:1 chat) never
      // touch that routing at all.
      try {
        getActiveTeamRuntime()?.reconcileAwaitingDecision(endedTeamSession.appId)
      } catch (err) {
        console.error(`[AppChat][${appId}] awaiting-decision reconcile failed:`, err)
      }
      // Only bus-driven turns get orchestration's own pulse, and only a HOSTED
      // office is re-baselined periodically, so a 1:1 turn would otherwise leave
      // the member's own machine showing it as working forever.
      getActiveTeamRuntime()?.noteMemberStatusChanged(endedTeamSession.teamId, endedTeamSession.appId)
      // Tell the lead the member stopped. Nothing else will: the member's own
      // words reach no teammate, so a turn that ends without a team_send — the
      // ordinary shape of a model that quit early, crashed, or was stopped by
      // hand — otherwise leaves the run frozen with nobody woken to notice.
      // A message a stop held back ran no turn; it is reported once it has run.
      try {
        getActiveTeamRuntime()?.noteMemberTurnEnded({
          ...endedTeamSession,
          // A deliberately retired engine can reject through the same path as a crash.
          fate: turnFailure
            ? stoppedByIntent
              ? { kind: 'stopped' }
              : { kind: 'error', message: turnFailure }
            : stoppedOnTheWay ? { kind: 'stopped' } : { kind: 'ended' },
          ...(teamContext?.correlationId ? { correlationId: teamContext.correlationId } : {}),
          triggerKind: teamContext?.personalChat ? 'human_message' : teamContext?.kind ?? 'human_message',
          ...(servedOrigin ? { origin: servedOrigin } : {}),
          ...(teamRequestId ? { requestId: teamRequestId } : {}),
          // Every turn's closing words: the lead's answer to a person is what the
          // task-end notification shows; the lead's report ignores human turns.
          ...(finalReply ? { finalReply } : {}),
          ...(teamContext?.kind && teamContext.kind !== 'human_message' && !teamContext.personalChat ? {
            requestSummary: message.replace(/^\[[^\]\n]+\]\s*/, ''),
            requestFromAppId: teamContext.fromAppId,
          } : {}),
        }, { report: (!request.internalAssistantResult || !!participant
          || request.recordedMessages?.some(input => input.provenance?.source !== 'team-message'
            || input.provenance.metadata?.teamId === teamContext?.teamId)) && !turnContext.heldBack && reportAllowed() })
      } catch (err) {
        console.error(`[AppChat][${appId}] turn-end report failed:`, err)
      }
      // Nudge the bus mailbox: only bus-driven turns pass through completeTurn's
      // drain, so without this a lead kept busy by human 1:1 chat on the same
      // session key strands its teammates' buffered completions forever.
      // Deferred so the busy probe reads idle when the drain runs.
      setImmediate(() => {
        try {
          getActiveTeamRuntime()?.bus.drainMailbox(conversationId)
        } catch (err) {
          console.error(`[AppChat][${appId}] team mailbox drain failed:`, err)
        }
      })
    }

    // A session grows memory.md just like a run does, so it gets the same
    // consolidation — a memory only automation runs kept in check would still
    // bloat for a digital human that mostly works in chats and teams. Costs
    // nothing until the threshold is crossed; detached, not part of the turn.
    // Skipped for a disposable member: it has no memory to keep in check.
    if (memoryActive) {
      requestAppMemoryConsolidation(memoryScope, {
        appName: app.spec.name,
        settings: memorySettings,
        resolveCredentials: async () => resolvedCreds,
        isBusy: () => hasOtherAppExecution(appId),
      }, chatRunId)
    }
  }
}

/** Tell a held-back message's sender; it decides what becomes of the message. */
function handBackHeldMessage(request: AppChatRequest, conversationId: string, records: readonly TranscriptMessage[], recordedInputIds?: readonly (string | undefined)[]): void {
  if (!request.onHeldBack) return
  try {
    request.onHeldBack(records, recordedInputIds)
  } catch (error) {
    console.error(`[AppChat][${request.appId}] A held-back message could not be returned to its sender: conversation=${conversationId}`, error)
  }
}

/**
 * A person stops one conversation's turn, and the resources that would otherwise
 * outlive it are released. The single stop path for every person's stop — every
 * entry point below delegates here so no route can forget a step.
 *
 * Two things must happen together, in this order:
 *   1. Release the IM stream before aborting. A long WeCom reply can close
 *      with a stop notice; other streams are abandoned without sending.
 *   2. Abort as a person's stop: their own unsent words are void (kept in the
 *      record, marked), what others sent waits for the next turn instead of
 *      starting one right after the stop, and the engine withdraws what it had
 *      accepted and not yet read.
 *
 * Both run even when nothing is generating: a crashed round can leave a buffer
 * entry or stream handle behind, and the next inbound message would pick it up.
 *
 * @returns whether a generation was actually running
 */
async function stopConversation(conversationId: string, notifyLongReply = true): Promise<boolean> {
  const streamHandle = getImStreamHandle(conversationId)
  if (streamHandle) {
    try {
      const delivery = notifyLongReply ? streamHandle.stopLongReply?.() : undefined
      if (!delivery) streamHandle.dispose?.()
    } catch (err) {
      console.error(`[AppChat] Stream cleanup failed: ${conversationId}`, err)
    }
  }
  clearImStreamHandle(conversationId)

  return abortAppChatTurn(conversationId, 'user')
}

/**
 * Stop whatever turn this conversation has in flight, wherever it is: a message
 * still on its way is held back before it reaches the engine, and a turn the
 * engine already has is stopped there. Callers decide what happens to open
 * streams.
 *
 * `reason` says who stopped it. A person (`'user'`): their own waiting messages
 * are void, what others sent waits for the next turn, and the engine withdraws
 * what it had not read. The system (`'internal'`: clear, restart, closing a
 * task): waiting messages from others stay queued as before, and the engine
 * runs unread input after the stop.
 *
 * @returns whether anything was in flight
 */
export async function abortAppChatTurn(conversationId: string, reason: StopReason, isCurrent: () => boolean = () => true): Promise<boolean> {
  if (!isCurrent()) {
    console.warn(`[AppChat] Stop ignored for a replaced assignment: conversation=${conversationId} reason=${reason}`)
    return false
  }
  const holdInput = reason === 'user' || reason === 'controller'
  if (holdInput) holdAfterPersonStop(conversationId)
  else chatDelivery?.discard(conversationId)
  const starting = cancelAppChatTurnStarts(conversationId, reason)
  const dispatched = isAppChatTurnDispatched(conversationId)
  if (dispatched) {
    await stopGeneration(conversationId, { reason, isCurrent })
    // Withdrawing a continuation nothing had started leaves no turn end to answer its waiters.
    if (holdInput && !hasLiveTurn(conversationId)) peekAppChatSink(conversationId)?.releaseLiveObservers()
  } else if (reason === 'user') emitUserStop(conversationId)
  return starting || dispatched
}

/** Every mailbox that holds messages for this conversation, held as a person's stop requires. */
function holdAfterPersonStop(conversationId: string): void {
  chatDelivery?.holdAfterStop(conversationId)
  holdSupplementsAfterStop(conversationId)
  // Other conversations' mail; the engine's own stop signal never fires when
  // only a message on its way was stopped.
  holdConversationAfterStop(conversationId)
  if (!parseTeamSessionKey(conversationId)) return
  const voided = getActiveTeamRuntime()?.holdSessionAfterStop(conversationId) ?? []
  keepStoppedInputs(conversationId, [], voided.map(({ text, teamOrigin }) => ({ content: text, teamOrigin })))
}

/**
 * Stop an active app chat generation.
 *
 * Stops the native Halo chat session AND all IM channel sessions for this app.
 *
 * @param appId - App ID to stop chat for
 */
function workspaceChatIds(appId: string): string[] {
  const ids = new Set([
    ...getStartingAppChatConversations(), ...getConversationsWithActiveRound(), ...getRunningConsumerIds(),
    ...v2Sessions.keys(), ...getAppChatSinkConversationIds(), ...chatSettlements.get(appId)?.values() ?? [],
  ])
  return [...ids].filter(id => (parseNativeChatKey(id)?.appId ?? parseAppChatKey(id)?.appId ?? parseTeamSessionKey(id)?.appId) === appId)
}

/** Live conversations, including preparation whose public busy hold was already retired. */
export function countAppChats(appId: string): number {
  const pending = new Set(chatSettlements.get(appId)?.values())
  return workspaceChatIds(appId).filter(id => pending.has(id) || isAppChatConversationGenerating(id)).length
}

/** Requires scoped admission; consumers retire before their old-path sinks are discarded. */
export async function stopAndDrainAppChats(appId: string): Promise<void> {
  if (!pendingWorkspaceChange(appId)) throw new Error('Stopping workspace chats requires closed admission')
  const ids = workspaceChatIds(appId)
  const settling = [...chatSettlements.get(appId)?.keys() ?? []]
  const starting = ids.flatMap(pendingAppChatTurnStarts)
  await awaitWorkspaceDrain(appId, 'chat replies', (async () => {
    await Promise.all(ids.map(id => stopConversation(id, false)))
    await Promise.all(ids.map(id => closeSessionAndWait(id, 'digital human workspace change')))
    await Promise.allSettled([...settling, ...starting])
    const remaining = workspaceChatIds(appId)
    await Promise.all(remaining.map(id => closeSessionAndWait(id, 'digital human workspace change')))
    for (const id of new Set([...ids, ...remaining])) {
      disposeAppChatSink(id)
      destroyChatBrowserContext(id, 'workspace-changed')
    }
  })())
  console.log(`[AppChat][${appId}] Workspace chats drained: conversations=${ids.length}, preparations=${settling.length}`)
}

export async function stopAppChat(appId: string): Promise<void> {
  const toStop = collectAppConversationIds(appId).filter(isAppChatConversationGenerating)
  for (const convId of toStop) {
    await stopConversation(convId)
  }
  console.log(`[AppChat][${appId}] Generation stopped (${toStop.length} session(s))`)
}

/**
 * Stop generation for a single app-chat conversation (native default, native
 * local, or IM session). Used so stopping one session does not interrupt the
 * app's other concurrently-generating sessions.
 *
 * @param conversationId - The specific session to stop
 */
export async function stopAppChatConversation(conversationId: string): Promise<void> {
  const wasActive = await stopConversation(conversationId)
  console.log(`[AppChat] Generation stopped for conversation: ${conversationId} (active=${wasActive})`)
}

/**
 * Check if an app chat session is currently generating.
 *
 * Returns true if the native chat OR any IM session for this app is active.
 *
 * @param appId - App ID to check
 */
export function isAppChatGenerating(appId: string): boolean {
  return collectAppConversationIds(appId).some(isAppChatConversationGenerating)
}

/**
 * Load persisted chat messages for an app.
 *
 * Reads the JSONL file and converts to renderer-compatible Message[] format.
 * Returns empty array if no chat session exists.
 *
 * @param spacePath - Space directory path
 * @param appId - App ID
 */
export function loadAppChatMessages(spacePath: string, appId: string): any[] {
  const path = chatRecordPath(appId, getAppChatConversationId(appId), spacePath)
  return readSessionMessages(path, appId, CHAT_RUN_ID)
}

/**
 * Load persisted chat messages for an IM session.
 *
 * Constructs the conversationId from IM session parameters, derives the
 * corresponding JSONL runId, and reads the persisted messages.
 *
 * @param spacePath - Space directory path
 * @param appId - App ID
 * @param channel - IM channel identifier (e.g., 'wecom-bot')
 * @param chatType - Conversation type ('direct' | 'group')
 * @param chatId - Platform-side conversation ID
 */
export function loadImChatMessages(
  spacePath: string,
  appId: string,
  channel: string,
  chatType: 'direct' | 'group',
  chatId: string
): any[] {
  const conversationId = buildImSessionKey(appId, channel, chatType, chatId)
  const runId = deriveRunId(conversationId, appId)
  const path = chatRecordPath(appId, conversationId, spacePath)
  return readSessionMessages(path, appId, runId)
}

/**
 * Load a member's team-channel chat history for ONE run (epoch).
 *
 * The member's space is resolved from the installed app itself — the renderer
 * roster does not always carry a spaceId (the blackboard roster leaves it null),
 * so the app's installed spaceId is the authoritative source. Returns an empty
 * array when the space or its path cannot be resolved.
 *
 * Single source of truth for the team-channel read, shared by the
 * `team:chat-messages` IPC handler and the team read-only HTTP route.
 * `from` (0-based) returns only the messages from there on, without reading a
 * large transcript whole when that can be avoided.
 */
export function readTeamMemberMessages(appId: string, teamId: string, epochId: string, from?: number): any[] {
  const record = teamMemberRecord(appId, teamId, epochId)
  if (!record) return []
  return from === undefined ? readSessionMessages(record.spacePath, appId, record.runId) : readSessionMessagesFrom(record.spacePath, appId, record.runId, from)
}

function teamMemberRecord(appId: string, teamId: string, epochId: string) {
  const app = getAppManager()?.getApp(appId)
  const execution = !app ? getTeamStore()?.participants.getExecution(teamId, epochId, appId) : null
  const spaceId = app?.spaceId ?? execution?.environment.spaceId ?? null
  if (!spaceId) return null
  const conversationId = buildTeamSessionKey(appId, teamId, epochId)
  const spacePath = chatRecordPath(appId, conversationId, getSpace(spaceId)?.path ?? '')
  return spacePath ? { conversationId, spacePath, runId: deriveRunId(conversationId, appId) } : null
}

/**
 * A locally-owned member's team-channel history as rows stamped with `seq`
 * (1-based ordinal in the append-only transcript, the same numbering the
 * owner-side federation serializer uses), only those after `sinceSeq` when
 * given — so a viewer that already holds the history receives just the tail.
 */
export function readTeamMemberHistory(
  appId: string,
  teamId: string,
  epochId: string,
  sinceSeq?: number
): Array<Record<string, unknown> & { seq: number }> {
  const record = teamMemberRecord(appId, teamId, epochId)
  if (!record) return []
  const from = sinceSeq !== undefined && sinceSeq > 0 ? Math.trunc(sinceSeq) : 0
  const { messages, openTurnStart } = readSessionMessageRange(record.spacePath, appId, record.runId, from)
  // A crashed process can leave an init without a result; a queued successor isn't the old turn.
  const consumer = openTurnStart !== undefined ? getConsumerHandle(record.conversationId) : undefined
  const pendingFrom = consumer?.isRunning && consumer.getActiveSessionState() ? openTurnStart : undefined
  return messages.map((message, index) => ({
    ...message, seq: from + index + 1,
    ...(pendingFrom !== undefined && index >= pendingFrom ? { teamReplyPending: true } : {}),
  }))
}

/**
 * Load persisted chat messages for any app-chat conversation by its
 * conversationId (native default, native local, IM, or HTTP). Derives the JSONL
 * runId from the key and reads the transcript. Used by the messages IPC/HTTP
 * path when a specific session is requested.
 *
 * @param spacePath - Space directory path
 * @param appId - App ID
 * @param conversationId - Full app-chat conversationId
 */
export function loadChatMessagesForConversation(
  spacePath: string,
  appId: string,
  conversationId: string
): any[] {
  const path = chatRecordPath(appId, conversationId, spacePath)
  return readSessionMessages(path, appId, deriveRunId(conversationId, appId))
}

/** Current engine identity accompanies a cold history read without starting an engine. */
export function loadChatEngineMetadata(spacePath: string, appId: string, conversationId: string): AppChatEngineMetadata {
  const path = chatRecordPath(appId, conversationId, spacePath)
  const state = loadChatEngineState(path, appId, deriveRunId(conversationId, appId))
  const historical = state.binding?.engineId ?? state.routingEngine
  const team = parseTeamSessionKey(conversationId)
  const override = getAppManager()?.getApp(appId)?.userOverrides?.engineId
    ?? (team ? getTeamStore()?.participants.getExecution(team.teamId, team.epochId, appId)?.engineId : undefined)
  const engineId = getSessionEngineId(conversationId)
    ?? (historical ? override ? historical : resolveHistoricalEngine(historical)
      : override ?? (state.sessionId ? getLegacyEngine() : undefined))
  return { ...(engineId ? { engineId } : {}), ...(state.binding ? { engineBinding: state.binding } : {}) }
}

/**
 * One page of an app-chat conversation's transcript, newest first. Messages
 * carry `thoughts: null` + `thoughtsSummary`; see loadChatMessageThoughts.
 */
export function loadChatTranscriptForConversation(
  spacePath: string,
  appId: string,
  conversationId: string,
  request?: TranscriptPageRequest
): AppChatTranscriptPage {
  const path = chatRecordPath(appId, conversationId, spacePath)
  return { ...readSessionTranscript(path, appId, deriveRunId(conversationId, appId), request), ...loadChatEngineMetadata(spacePath, appId, conversationId) }
}

/** The thought process of one message of an app-chat conversation. */
export function loadChatMessageThoughts(
  spacePath: string,
  appId: string,
  conversationId: string,
  messageId: string
): Thought[] {
  const path = chatRecordPath(appId, conversationId, spacePath)
  return readSessionMessageThoughts(path, appId, deriveRunId(conversationId, appId), messageId)
}

/**
 * Get session state for recovery after page refresh.
 *
 * @param appId - App ID
 * @param conversationId - Optional specific session; defaults to the app's
 *   native default session ("app-chat:{appId}"). Native local sessions pass
 *   their own "app-chat:{appId}:local:direct:{uuid}" key.
 * @param since - For a reader polling a running turn: the `thoughtsRevision`
 *   of its previous read ('' at first). The answer then holds only the thoughts
 *   changed since, placed by `thoughtsDelta`.
 */
export function getAppChatSessionState(appId: string, conversationId?: string, since?: string): {
  isActive: boolean
  thoughts: any[]
  spaceId?: string
  thoughtsRevision?: string
  thoughtsDelta?: { total: number; at: number[] }
} {
  const convId = conversationId ?? getAppChatConversationId(appId)
  const state = since === undefined ? getSessionState(convId) : getSessionState(convId, { since })
  return {
    // A message still starting or a queued round has no turn state yet, but the
    // client is already waiting on it and must not be told the session went idle.
    isActive: state.isActive || isAppChatConversationGenerating(convId),
    thoughts: state.thoughts,
    spaceId: state.spaceId,
    ...(state.thoughtsRevision !== undefined ? { thoughtsRevision: state.thoughtsRevision } : {}),
    ...(state.thoughtsDelta ? { thoughtsDelta: state.thoughtsDelta } : {}),
  }
}

// ============================================
// Session Clear (shared logic)
// ============================================

/**
 * Internal: clear a chat session by its conversationId.
 *
 * Shared by clearAppChat() and clearImSession(). Steps:
 * 1. If the session is actively generating, abort it first
 * 2. Close the V2 session (forces fresh session on next message)
 * 3. Destroy scoped browser context (if any)
 * 4. Empty the JSONL persistence file
 * 5. Drop the sink so the next message starts with a fresh transcript writer
 * 6. Zero the registry's message-activity summary, if any
 *
 * From the abort to the last step the conversation is held, so it reads busy:
 * a reminder waiting for it, or a message, starts once the clear is complete,
 * in the fresh conversation, not between its steps (they await).
 *
 * Idempotent: safe to call even if the session doesn't exist.
 */
async function clearSessionByConversationId(
  conversationId: string,
  appId: string,
  spaceId: string
): Promise<void> {
  // Clearing is not an explicit stop reply; abandon any scheduled progress first.
  const stream = getImStreamHandle(conversationId)
  if (stream?.updateWork) stream.dispose?.()
  // 1. Abort active generation (if any) before closing
  if (isAppChatConversationGenerating(conversationId)) {
    console.log(`[AppChat][${appId}] Session is generating, aborting first...`)
    await abortAppChatTurn(conversationId, 'internal')
  }
  // Taken after the abort, which would mark it stopped as well.
  const hold = beginAppChatTurnStart(conversationId)
  try {
    await clearHeldSession(conversationId, appId, spaceId)
  } finally {
    hold.end()
  }
}

/** The steps of {@link clearSessionByConversationId} after the abort, while the conversation is held. */
async function clearHeldSession(conversationId: string, appId: string, spaceId: string): Promise<void> {
  // Drop the IM stream handle so subsequent stop() calls are idempotent;
  // the stream itself is finalized by clearImSession's tear-down below.
  clearImStreamHandle(conversationId)

  // 2. Close V2 session to force fresh session on next message
  closeV2Session(conversationId)

  // 3. Clean up scoped browser context
  destroyChatBrowserContext(conversationId, 'session-cleared')

  // 4. Clear the JSONL file, its saved images and the saved sessionId
  const spacePath = chatRecordPath(appId, conversationId, getSpace(spaceId)?.path ?? '')
  if (spacePath) {
    const runId = deriveRunId(conversationId, appId)
    const filePath = join(spacePath, '.halo', 'apps', appId, 'runs', `${runId}.jsonl`)
    try {
      await writeFile(filePath, '', 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`[AppChat][${appId}] Failed to clear transcript for ${conversationId}:`, error)
        throw error
      }
    }
    try {
      deleteTranscriptImages(spacePath, appId, runId)
    } catch (error) {
      // Like the transcript: the clear is reported as failed, and clearing again retries.
      console.error(`[AppChat][${appId}] Failed to remove saved images for ${conversationId}:`, error)
      throw error
    }
    // Remove saved sessionId so next session starts truly fresh
    deleteChatSessionId(spacePath, appId, runId)
  }
  getActivityStore()?.deleteSessionEnvironment(conversationId)
  getActivityStore()?.deleteSessionEnvironment(legacySessionEnvironmentKey(appId, deriveRunId(conversationId, appId)))

  // 5. Drop the sink. Its rounds were already settled when closeV2Session
  //    stopped the consumer; the next message builds a fresh one.
  disposeAppChatSink(conversationId)
  // The terms and the sender the last turn left belong to a thread of work that
  // no longer exists.
  clearDelegation(conversationId)
  turnSenders.delete(conversationId)

  // 6. Zero the registry's activity summary so the conversation list preview
  //    matches the now-empty transcript (no-op if the session was never
  //    registered — e.g. a default session that never received a message).
  const target = resolveSessionRegistryTarget(conversationId, appId)
  if (target) {
    getImSessionRegistry()?.resetActivity(appId, target.channel, target.chatId)
    emitSessionUpdated(appId, target, {})
  }
}

/**
 * Clear all chat history for an app's native Halo chat, resetting to a fresh session.
 * Aborts active generation, closes the V2 session, cleans up browser context,
 * and empties the JSONL file.
 *
 * @param appId - App ID
 * @param spaceId - Space ID (for resolving JSONL path)
 */
export async function clearAppChat(appId: string, spaceId: string, conversationId?: string): Promise<void> {
  // Default to the app's native default session. Native local sessions pass
  // their own key so only that session's history is reset. Guard: the key must
  // belong to this app's app-chat namespace, so an arbitrary key can't be used
  // to clear unrelated storage.
  const convId = conversationId ?? getAppChatConversationId(appId)
  const defaultConvId = getAppChatConversationId(appId)
  if (convId !== defaultConvId) {
    const parsed = parseAppChatKey(convId)
    if (!parsed || parsed.appId !== appId) {
      throw new Error(`Invalid conversationId for clear: ${convId}`)
    }
    // IM sessions have a dedicated clear path (clearImSession); refuse to reset
    // their transcript here so a caller on this entry point can only touch the
    // native default, local, or HTTP sessions of the same app.
    if (classifySessionSource(parsed.channel) === 'im') {
      throw new Error(`Cannot clear IM session via clearAppChat: ${convId}`)
    }
  }
  await clearSessionByConversationId(convId, appId, spaceId)
  if (parseNativeChatKey(convId)) notifyUsageChatChange({ conversationId: convId, deleted: false })
  // A cleared conversation has nothing left to come back to.
  getTaskStateService()?.remove(convId)
  console.log(`[AppChat][${appId}] Chat history cleared: ${convId}`)
}

/**
 * Rename a session and notify listeners. Lives here rather than in the IPC/HTTP
 * handlers so both transports emit the update event — a rename that only the
 * calling client learns about leaves every other surface showing the old name
 * until its next poll.
 *
 * @returns false when the session isn't registered.
 */
export function renameChatSession(appId: string, channel: string, chatId: string, name: string): boolean {
  const registry = getImSessionRegistry()
  if (!registry) return false
  if (!registry.setCustomName(appId, channel, chatId, name)) return false

  const session = registry.findSession(appId, channel, chatId)
  emitSessionUpdated(appId, { channel, chatId, chatType: session?.chatType ?? 'direct' }, {})
  return true
}

// ============================================
// Restart (no history loss)
// ============================================

/**
 * Restart all chat sessions for an app — closes V2 sessions so the system
 * prompt and config are reloaded on the next message.
 *
 * Why this exists: Claude Code subprocesses load their system prompt at
 * session creation time and persist across messages for reuse. When a user
 * edits the prompt or config_schema values, existing sessions keep using
 * the stale prompt until they're torn down. This function tears them down.
 *
 * Scope: native Halo chat (`app-chat:{appId}`) + every IM channel session
 * for this app (`app-chat:{appId}:*`). Cross-app sessions are untouched.
 *
 * History: the JSONL transcript and the saved SDK session ID are kept, so
 * the next message resumes the conversation context via SDK session resume.
 * Only the in-process CC subprocess + cached V2 session are reset.
 *
 * In-flight handling depends on `interruptActive`:
 *   - false (default, all automatic config-change restarts): a mid-generation
 *     session is LEFT ALONE — the reply is not dropped. Its session-inputs
 *     fingerprint (systemPrompt + MCP set + guest permission envelope) has
 *     changed, so the very next message rebuilds it with the new wiring. Only
 *     idle sessions are torn down eagerly.
 *   - true (manual "Restart agent" only): a mid-generation session is aborted
 *     via `abortAppChatTurn()` first — the UI banner warns that work in progress
 *     is stopped.
 *
 * Idempotent: returns `sessionsClosed: 0` when nothing is active.
 *
 * @param appId - App ID
 * @param options.interruptActive - Abort in-flight turns (manual restart only). Default false.
 * @returns Count of sessions that were closed
 */
export async function restartAppChat(
  appId: string,
  options: { interruptActive?: boolean } = {}
): Promise<{ sessionsClosed: number }> {
  const { interruptActive = false } = options
  const prefix = getAppChatConversationId(appId)
  let reloadFailures = 0
  if (interruptActive) {
    const paths = new Set(getActivityStore()?.listSessionEnvironments(appId).map(entry => entry.environment.spacePath) ?? [])
    const person = getAppManager()?.getApp(appId)
    const defaultPath = person?.spaceId ? getSpace(person.spaceId)?.path : undefined
    if (defaultPath) paths.add(defaultPath)
    for (const spacePath of paths) {
      try { reloadChatInstructions(spacePath, appId) }
      catch { reloadFailures++ }
    }
  }

  // Every cached CC subprocess of this app — including idle ones, which are the
  // whole point (they still hold the stale prompt). Generating sessions are a
  // subset: a turn cannot run without its session.
  const sessionIds = new Set<string>()
  for (const k of v2Sessions.keys()) {
    if (k === prefix || k.startsWith(prefix + ':')) sessionIds.add(k)
  }
  if (interruptActive) {
    for (const conversationId of getStartingAppChatConversations()) {
      if (conversationId === prefix || conversationId.startsWith(prefix + ':')) sessionIds.add(conversationId)
    }
  }

  let closed = 0
  let deferred = 0
  for (const convId of sessionIds) {
    try {
      const isActive = isAppChatConversationGenerating(convId)

      // Mid-generation + non-interrupting edit: leave the live turn to finish.
      // The fingerprint rebuilds this session on its next message.
      if (isActive && !interruptActive) {
        deferred++
        continue
      }

      // 1. Abort any in-flight generation before closing the underlying session.
      if (isActive) {
        await abortAppChatTurn(convId, 'internal')
      }

      const hadSession = v2Sessions.has(convId)
      // 2. Close the V2 session — next message will create a fresh CC process
      //    with the up-to-date system prompt; saved sessionId resumes history.
      closeV2Session(convId)

      // 3. A manual restart is a reset, so the chat's browser pages go too and
      //    the next message rebuilds them on demand. Automatic config-change
      //    restarts leave them: pages are independent of the CC process, and
      //    the user may be watching one.
      if (interruptActive) destroyChatBrowserContext(convId, 'manual-restart')

      if (hadSession) closed++
    } catch (err) {
      // Per-session failures are logged but do not abort the loop: a stuck
      // IM session must not prevent the native chat from being restarted.
      console.error(`[AppChat][${appId}] Restart failed for ${convId}:`, err)
    }
  }

  if (reloadFailures) {
    throw new Error('Some saved conversations could not reload their instructions. Please try restarting again.')
  }
  console.log(
    `[AppChat][${appId}] Restart complete: ${closed} session(s) closed` +
    `${deferred > 0 ? `, ${deferred} deferred to next message` : ''} (history preserved)`
  )
  return { sessionsClosed: closed }
}

/**
 * Stop an active IM session's generation without clearing history.
 *
 * Aborts the current agent turn for the given IM session and discards any
 * buffered supplement messages, but keeps the V2 session and JSONL transcript
 * intact so the next inbound message resumes the conversation context. This
 * contrasts with {@link clearImSession}, which tears down the V2 session and
 * wipes history.
 *
 * Idempotent: returns `stopped: false` when no generation is active.
 */
export async function stopImSession(
  appId: string,
  channel: string,
  chatType: 'direct' | 'group',
  chatId: string
): Promise<{ stopped: boolean }> {
  const conversationId = buildImSessionKey(appId, channel, chatType, chatId)
  const stopped = await stopConversation(conversationId)

  console.log(
    stopped
      ? `[AppChat][${appId}] IM session stopped: ${conversationId}`
      : `[AppChat][${appId}] IM session stop requested but not active: ${conversationId}`
  )
  return { stopped }
}

/**
 * Clear an IM session's chat history, resetting to a fresh session.
 * Aborts active generation, closes the V2 session, cleans up browser context,
 * and empties the JSONL file.
 *
 * @param appId - App ID
 * @param spaceId - Space ID (for resolving JSONL path)
 * @param channel - IM channel identifier (e.g., 'wecom-bot')
 * @param chatType - Conversation type ('direct' | 'group')
 * @param chatId - Platform-side conversation ID
 */
export async function clearImSession(
  appId: string,
  spaceId: string,
  channel: string,
  chatType: 'direct' | 'group',
  chatId: string
): Promise<void> {
  const conversationId = buildImSessionKey(appId, channel, chatType, chatId)
  await clearSessionByConversationId(conversationId, appId, spaceId)
  console.log(`[AppChat][${appId}] IM session cleared: ${conversationId}`)
}

/**
 * Tear down a member's team-channel session (process, V2 session, browser ctx)
 * but PRESERVE the JSONL transcript + saved sessionId so the run stays a
 * retrievable history record. Contrast clearAppChat/clearImSession, which wipe.
 */
export async function closeTeamSession(
  appId: string,
  teamId: string,
  epochId: string,
  ownsTurn?: () => boolean
): Promise<void> {
  const conversationId = buildTeamSessionKey(appId, teamId, epochId)
  if (ownsTurn && !ownsTurn()) {
    console.warn(`[AppChat][${appId}] Deadline teardown skipped for a settled or replaced turn: ${conversationId}`)
    return
  }
  if (isAppChatConversationGenerating(conversationId)) {
    try { await abortAppChatTurn(conversationId, 'internal', ownsTurn) }
    catch (error) { console.warn(`[AppChat][${appId}] Interrupt before team session close failed: ${conversationId}`, error) }
  }
  if (ownsTurn && !ownsTurn()) {
    console.log(`[AppChat][${appId}] Deadline interrupt settled its turn; no further close: ${conversationId}`)
    return
  }
  // Close the V2 process; the saved sessionId on disk allows SDK resume later.
  closeV2Session(conversationId)
  // Drop the per-session browser context (rebuilt on demand if the run resumes).
  destroyChatBrowserContext(conversationId, 'team-session-closed')
  console.log(`[AppChat][${appId}] Team session closed (history preserved): ${conversationId}`)
}

// ============================================
// Native Multi-Session Lifecycle
// ============================================
//
// The desktop user can open multiple named chat windows for one digital human,
// alongside the legacy default session ("app-chat:{appId}"). Each extra window
// is a 'local'-source session keyed "app-chat:{appId}:local:direct:{uuid}",
// reusing the same send/JSONL/registry plumbing as IM sessions. Listing and
// renaming reuse the generic im-sessions APIs (getAllSessions / setCustomName);
// only create, fork, and delete need dedicated lifecycle here.

/** Result of creating or forking a native local chat session. */
export interface NativeSessionResult {
  /** Virtual conversationId for the new session */
  conversationId: string
  /** The persisted session record */
  record: ImSessionRecord
}

/**
 * Create a fresh native local chat session for an app.
 *
 * No files are written until the first message; only the registry record is
 * created so the session appears in the list immediately. The renderer
 * localizes the display label (first-message preview / "New chat").
 */
export async function createNativeChatSession(appId: string): Promise<NativeSessionResult> {
  let pending: Promise<void> | undefined
  while ((pending = pendingWorkspaceRecovery() ?? pendingWorkspaceChange(appId))) await pending
  const registry = getImSessionRegistry()
  if (!registry) throw new Error('IM session registry not initialized')

  const manager = getAppManager()
  const app = manager?.getApp(appId)
  const store = getActivityStore()
  if (!app || !manager || !store) throw new Error('App services not initialized')
  const sessionUuid = randomUUID()
  const conversationId = buildLocalSessionKey(appId, sessionUuid)
  resolveChatEnvironment(app, manager, store, conversationId)
  const record = registry.createLocalSession(appId, sessionUuid)
  emitSessionUpdated(appId, { channel: LOCAL_SESSION_CHANNEL, chatId: sessionUuid, chatType: 'direct' }, {})
  console.log(`[AppChat][${appId}] Native local session created: ${conversationId}`)
  return { conversationId, record }
}

/**
 * Fork an existing session (IM/http/local) into a new native local session
 * that continues in the client with the full prior context.
 *
 * Copies the source transcript so the new window shows history immediately, and
 * records the source SDK session id as a pending resume-and-fork marker. On the
 * new session's first message, sendAppChatMessage resumes that source context
 * and branches to a fresh SDK session id (see forkResumeSessionId), so the two
 * windows evolve independently and the source is never polluted.
 *
 * Requires the active engine to support session forking; callers gate the UI on
 * the `sessionFork` capability before invoking this.
 */
export async function forkNativeChatSession(
  appId: string,
  _spaceId: string,
  sourceConversationId: string
): Promise<NativeSessionResult> {
  let pending: Promise<void> | undefined
  while ((pending = pendingWorkspaceRecovery() ?? pendingWorkspaceChange(appId))) await pending
  const registry = getImSessionRegistry()
  if (!registry) throw new Error('IM session registry not initialized')

  // Trust boundary: the source must belong to this app. Forking legitimately
  // sources any of the app's own sessions (native default, IM, http, local),
  // but a key owned by another app must never be readable through this entry
  // point. The native default key ("app-chat:{appId}") parses to null, so it is
  // allowed explicitly; every other form must parse and match appId.
  const defaultKey = getAppChatConversationId(appId)
  if (sourceConversationId !== defaultKey) {
    const parsedSource = parseAppChatKey(sourceConversationId)
    if (!parsedSource || parsedSource.appId !== appId) {
      throw new Error(`Invalid sourceConversationId for fork: ${sourceConversationId}`)
    }
  }

  const manager = getAppManager()
  const app = manager?.getApp(appId)
  const store = getActivityStore()
  if (!app || !manager || !store) throw new Error('App services not initialized')
  const sourceEnvironment = resolveChatEnvironment(app, manager, store, sourceConversationId, parseTeamSessionKey(sourceConversationId)?.teamId)
  const spacePath = sourceEnvironment.spacePath
  const sessionUuid = randomUUID()
  const conversationId = buildLocalSessionKey(appId, sessionUuid)

  const sourceRunId = deriveRunId(sourceConversationId, appId)
  const newRunId = deriveRunId(conversationId, appId)
  const sourceState = spacePath ? loadChatEngineState(spacePath, appId, sourceRunId) : {}
  if (sourceState.sessionId) {
    const sourceEngine = sourceState.binding?.engineId ?? getLegacyEngine()
    if (!getEngineCapabilities(sourceEngine)?.features.sessionFork) {
      console.warn('[AppChat] Native session fork refused by its engine capability', { appId, sourceEngine })
      throw new Error('This conversation’s engine does not support branching its running context. Start a new conversation instead.')
    }
  }
  store.pinSessionEnvironment(conversationId, appId, sourceEnvironment)

  // Copy the source transcript for immediate display, and read the source SDK
  // session id to seed the resume-and-fork on first message. Both are
  // best-effort: absent history/session degrade to a fresh window.
  let copied = false
  let sourceSdkSessionId: string | undefined
  if (spacePath) {
    copied = copySessionJsonl(spacePath, appId, sourceRunId, newRunId)
    sourceSdkSessionId = sourceState.sessionId
    if (sourceState.binding || sourceState.useCurrentInstructions) copyChatEngineState(spacePath, appId, sourceRunId, newRunId)
  }

  const record = registry.createLocalSession(appId, sessionUuid, {
    forkOrigin: sourceConversationId,
    pendingResumeSessionId: sourceSdkSessionId,
  })

  emitSessionUpdated(appId, { channel: LOCAL_SESSION_CHANNEL, chatId: sessionUuid, chatType: 'direct' }, {})
  console.log(
    `[AppChat][${appId}] Forked native local session ${conversationId} from ${sourceConversationId} ` +
    `(transcript ${copied ? 'copied' : 'absent'}, resume ${sourceSdkSessionId ? 'seeded' : 'none'})`
  )
  return { conversationId, record }
}

/**
 * Delete a native local chat session: abort any generation, tear down the V2
 * session and browser context, empty its transcript, and remove the registry
 * record. Only 'local'-source sessions are deletable this way; other keys are
 * rejected so the default session and IM sessions can't be removed here.
 */
const nativeChatDeletedListeners = new Set<(conversationId: string) => void>()

/** Notified after a native local session is deleted; returns its unsubscribe. */
export function onNativeChatDeleted(listener: (conversationId: string) => void): () => void {
  nativeChatDeletedListeners.add(listener)
  return () => { nativeChatDeletedListeners.delete(listener) }
}

export async function deleteNativeChatSession(
  appId: string,
  spaceId: string,
  conversationId: string
): Promise<void> {
  const parsed = parseAppChatKey(conversationId)
  if (!parsed || parsed.appId !== appId || parsed.channel !== LOCAL_SESSION_CHANNEL) {
    throw new Error(`Not a deletable native local session: ${conversationId}`)
  }

  await clearSessionByConversationId(conversationId, appId, spaceId)
  getImSessionRegistry()?.removeSession(appId, parsed.channel, parsed.chatId)
  notifyUsageChatChange({ conversationId, deleted: true })
  getTaskStateService()?.remove(conversationId)
  emitSessionUpdated(appId, { channel: parsed.channel, chatId: parsed.chatId, chatType: parsed.chatType }, {})
  console.log(`[AppChat][${appId}] Native local session deleted: ${conversationId}`)
  for (const listener of nativeChatDeletedListeners) {
    try {
      listener(conversationId)
    } catch (error) {
      console.error(`[AppChat][${appId}] Session-deleted listener failed: ${conversationId}`, error)
    }
  }
}

/**
 * Whether a chat-board conversation is known to no longer exist: its digital
 * human is gone or uninstalled, or (a local session) its record was deleted.
 * False while the manager or registry is not up yet — that proves nothing.
 */
export function isNativeChatGone(conversationId: string): boolean {
  const ref = parseNativeChatKey(conversationId)
  if (!ref) return false
  const manager = getAppManager()
  if (!manager) return false
  const app = manager.getApp(ref.appId)
  if (!app || app.status === 'uninstalled') return true
  if (ref.kind === 'default') return false
  const registry = getImSessionRegistry()
  return !!registry && !registry.findSession(ref.appId, LOCAL_SESSION_CHANNEL, ref.chatId)
}
