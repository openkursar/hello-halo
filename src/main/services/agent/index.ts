/**
 * Agent Module - Public API
 *
 * This module provides the AI agent functionality for Halo.
 * It manages V2 Sessions with Claude Code SDK, handles message streaming,
 * tool permissions, and MCP server connections.
 *
 * Module Structure:
 * - types.ts           - Type definitions
 * - events.ts          - Event declarations (Emitter-based, decoupled from BrowserWindow)
 * - helpers.ts         - Utility functions
 * - session-manager.ts - V2 Session lifecycle management
 * - mcp-manager.ts     - MCP server status management
 * - permission-handler.ts - Tool permission handling
 * - message-utils.ts   - Message building and parsing
 * - stream-processor.ts - Core stream processing (shared by send-message + app-chat)
 * - session-consumer.ts - Persistent REPL consumer (mirrors CC's REPL model)
 * - send-message.ts    - Main conversation message sending (send-only, consumer handles response)
 * - live-turn.ts       - Turn-in-flight probe + persistence-free mid-turn send
 * - control.ts         - Generation control (stop, status)
 * - stored-session.ts  - Deleting a stored session that will never be resumed
 */

// ============================================
// Type Exports
// ============================================

export type {
  ApiCredentials,
  ImageMediaType,
  ImageAttachment,
  CanvasContext,
  AgentRequest,
  ToolCall,
  ThoughtType,
  Thought,
  SessionState,
  V2SDKSession,
  V2SessionInfo,
  McpServerStatusInfo,
  TokenUsage,
  SingleCallUsage
} from './types'

// ============================================
// Event System
// ============================================

export {
  onHumanRequest,
  emitHumanRequest,
  onAgentEvent,
  onAgentBroadcast,
  emitAgentEvent,
  emitAgentBroadcast
} from './events'

export type {
  AgentEvent,
  AgentBroadcastEvent
} from './events'

// ============================================
// Core Functions
// ============================================

// Send message to agent
export { sendMessage } from './send-message'

// Inject message into active session mid-turn (Agent Team / deadlock recovery)
export { injectMessage, ProjectTurnInputError } from './inject-message'

// Turn-in-flight probe + persistence-free mid-turn delivery, for callers that
// own their own record of the message (an app chat's transcript)
export { hasLiveTurn, sendIntoLiveTurn } from './live-turn'
export type { LiveInputOptions } from './live-turn'

// Stream processor (shared core for main agent + app chat)
export { processStream } from './stream-processor'
export type { ProcessStreamParams, StreamCallbacks, StreamResult } from './stream-processor'
export { createModelCallTelemetry } from './model-call-telemetry'
export type { ModelCallTelemetry, ModelCallTelemetryContext, ModelCallSource } from './model-call-telemetry'
// A reply that ended before its answer was done, as its record keeps it
export { replyEndingOf } from './reply-ending'

// Generation control
export {
  stopGeneration,
  onUserStop,
  emitUserStop,
  onUserStopSettled,
  isGenerating,
  getActiveSessions,
  getSessionState
} from './control'
export type { StopReason, StopGenerationOptions } from './control'

// ============================================
// Session Management
// ============================================

export {
  ensureSessionWarm,
  closeV2Session,
  closeAllV2Sessions,
  invalidateAllSessions
} from './session-manager'
// A space's sessions rebuild after their current turn, e.g. once its working directory moved;
// whether anything in a space is running or about to, and whether anything started since
export { invalidateSessionsForSpace, isSpaceBusy, countSessionAcquisitions } from './session-manager'
// Close a space's idle sessions and wait for their processes to exit, before its folder is deleted
export { closeSpaceSessions, beginSpaceMaintenance, countSpaceWorkspaceWork, closeSessionAndWait } from './session-manager'
/** For caller-owned sessions: capture pid before close, then require flush and child exit before releasing files. */
export { waitForSessionCleanup } from './space-maintenance'

// Delete a stored session that will never be resumed (CC-protocol engines);
// copy a working directory's stored sessions to the one a space moved to
export { deleteStoredSession, copyStoredSessions } from './stored-session'

// A session's working directory is missing; the chat offers to choose another.
// Once a space moves, no session starts in the folders it left.
export { WorkingDirectoryUnavailableError, workingDirErrorDetail, retireWorkingDirs } from './working-dir'
export { engineErrorDetail, isEngineSetupError } from './engine-error'

// Conversation goal (engines with features.goal)
export { getConversationGoal, setConversationGoal } from './goal'
export { initializeSdkRuntime, closeSdkRuntime, getSdkDiagnostics, getActiveEngine, getDefaultEngine, getEngineAvailabilityReport, resolveDefaultEngine, ensureEngineAvailable, getEngineCapabilities, createSession, query, tool, createSdkMcpServer } from './resolved-sdk'
// Desktop-owner installation selection; remote clients only read availability.
export { connectLocalEngine, scanLocalEngine, PiConnectionPersistError } from './engine-availability'
export { getSessionEngineId } from './session-manager'
export { resolveCredentialsForSdk, buildUserSessionSdkOptions, buildInternalTaskSdkOptions } from './sdk-config'
// Whether built session options load tools on demand; per-call gates must agree with the session.
export { mountedMcpAppId, usesOnDemandToolLoading } from './tool-discovery'
export { buildSystemPrompt, buildSystemPromptWithAIBrowser, toEngineSystemPrompt } from './system-prompt'

// ============================================
// MCP Management
// ============================================

export {
  getCachedMcpStatus,
  testMcpConnections
} from './mcp-manager'

export { probeMcpApp } from './mcp-probe'
export type { McpProbeResult } from './mcp-probe'

// ============================================
// Re-exports for Internal Use
// ============================================

export { createCanUseTool, resolveQuestion, rejectQuestion, rejectAllQuestions, getPendingQuestionConversation } from './permission-handler'
export type { ToolGate } from './permission-handler'
export { listToolsets, openToolsetByUser, closeToolsetByUser } from './toolsets'
/**
 * Toolsets opened or closed by Halo itself for one conversation (opener
 * 'system'): unlike the user's toggle they never change the last-used set new
 * conversations start from. `getToolset` answers whether one is available.
 */
export { openToolset, closeToolset, getToolset } from './toolsets'
export type { ToolsetStatus, ToolsetsChangedEvent } from './toolsets'
export { getWorkingDir, getApiCredentials, getApiCredentialsForSelection, getHeadlessElectronPath } from './helpers'
/**
 * The one way to add engine hooks to session options: merges event by event,
 * so no concern that watches tool calls (the memory guard, a delegation audit,
 * a file boundary) can drop another's by assigning `hooks`.
 */
export { addSdkHooks } from './sdk-config'
/**
 * For an in-process MCP server that keeps the settings it was built from: a
 * live session built with other settings is then rebuilt on its next send.
 */
export { markMcpServerSettings } from './sdk-config'
/**
 * An engine's error text as users read it (a local connection refused by
 * security software is explained), the test for such an error (raw or already
 * explained), and the diagnostics' check of that same connection from a child
 * process started the way engine processes start.
 */
export { explainEngineError, isRefusedLocalConnection, checkChildLocalConnection } from './local-connection'
export { parseSDKMessage, buildMessageContent, formatCanvasContext } from './message-utils'
// Organization sign-in status as a system reminder ahead of an owner's turn, only when it changed.
export { orgConversationKey, prepareOrgReminder } from './org-context'
/**
 * What a user turn carries besides its text, as the model reads it (references
 * and built-in task blocks), and the brief form a cross-conversation reader sees.
 */
export { formatTurnAttachments, formatReferencesBlock, formatMessageAttachmentsBrief } from './references'
/** Making text that is not the user's own safe to place inside those blocks (see prompt-text.ts). */
export { inlineCode, inlinePath, inlineText } from './prompt-text'
export { getOrCreateV2Session, activeSessions, v2Sessions, getConsumerHandle, SessionOptionsStaleError } from './session-manager'
/** Sending entries acquire before preparation and await lease.send() through SDK acceptance. */
export { acquireV2Session } from './session-manager'
export type { V2SessionLease } from './session-manager'
/** Headless callers protect manager-owned sessions until their execution reaches its release boundary. */
export { createSessionState, registerActiveSession, unregisterActiveSession } from './session-manager'
// Whether a conversation's session must not be disturbed: a turn in flight, or team agents still working between turns.
export { isSessionBusy, hasPendingSessionInput, hasProjectMcpSession } from './session-manager'
export { listResidentSessions, evictIdleSession, setResidentSessionLimit, getSessionEvictionCount, getResidentSessionLimit } from './session-manager'
export type { ResidentSessionInfo } from './session-manager'
export type { SessionGates } from './session-manager'
export { broadcastMcpStatus } from './mcp-manager'

/** Materialize accepted input images for the desktop event transport. */
export { withInputImageFiles } from './image-attachments'

/** Await the process-wide engine decision before caching a capability snapshot. */
export { waitForSdkInitialization } from './initialization'

export { getLegacyEngine, getConversationEngineMetadata, resolveConversationEngine } from './engine-routing'
export { resolveHistoricalEngine } from './engine-migration'
export type { ResolvedSdkCredentials } from './sdk-config'

/** Engine-neutral context transfer; session owners retain their own persistence and permissions. */
export { planEngineHandoff, serializeEngineHandoff, prependEngineHandoff } from './engine-handoff'
export type { EngineHandoffPlan, EngineHandoffHistory, SerializedEngineHandoff } from './engine-handoff'
/** Save-time account/protocol validation without a credential refresh or model request. */
export { assertEngineSourceSelection } from './source-compatibility'

export { isCollaborationEnabled } from './user-agent-settings'
export { captureToolsetExecutionOptions } from './sdk-config'
export { captureDelegatedModelContext } from './delegated-model'
export type { DelegatedModelContext } from './delegated-model'
export { createDelegatedModelEndpoint } from './subagent-models'
export { prepareSubagentModelMetadata } from './subagent-model-metadata'
export type { DelegatedModelEndpoint } from './subagent-models'
/** One agent execution for an entry: its delegated work, input, completion, stopping and usage (see execution/). */
export { openAgentExecution, bindConversationLifecycle } from './execution'
export type {
  AgentExecution, AgentExecutionOptions, AuthorizedInput, ChannelOrigin, ConversationWorkHost, ExecutionBinding, ExecutionEngineControl,
  ExecutionInputPort, ExecutionPrincipal, ExecutionReader, ExecutionRequester, ExecutionSource, ExecutionWorkHost,
  ExecutionWorkRequest, InputDisposition, MemberTurn, OwnedWork,
} from './execution'
export { requestSessionRebuild } from './session-manager'
