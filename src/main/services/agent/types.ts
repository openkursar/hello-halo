/**
 * Agent Module - Type Definitions
 *
 * Centralized type definitions for the agent module.
 * This file has no dependencies and is imported by all other agent modules.
 */

import type { EngineId } from '../../../shared/types/engine'
import type { LiveInputOutcome } from '../../../shared/types/agent-input'
import type { ReasoningEffortLevel, ReasoningEffortSetting } from '../../../shared/constants/reasoning-effort'
import type { Goal, GoalInput } from '../../../shared/types/goal'
import type { ApiRetryState } from '../../../shared/types/api-retry'
import type { ContentReference } from '../../../shared/types/content-reference'
import type { MessageTask } from '../../../shared/types/message-task'
import type { BackendRequestConfig } from '../../../shared/types/ai-sources'
import type { SkillNotice } from '../../../shared/types/skills'

// ============================================
// API Credentials
// ============================================

/**
 * Resolved per-model capability values consumed by the agent runtime.
 *
 * These come from `modelCapabilitiesService.resolve(modelId, source.modelOverrides,
 * catalogCapability)`, which merges built-in presets, the model's provider-declared
 * catalog capability (`ModelOption.capabilities`), and the per-source user overrides
 * edited in Settings > Provider > Model Config. Carrying them on the credential keeps
 * resolution in a single place (helpers.ts) so every SDK call site uses the
 * same effective numbers.
 */
export interface ResolvedModelCapabilities {
  maxOutputTokens: number
  contextWindow: number
  reasoningEffort?: ReasoningEffortSetting
  /** The model thinks adaptively instead of against a token budget. */
  adaptiveThinking?: boolean
}

/**
 * API credentials for agent requests
 * Unified structure for custom API and OAuth sources
 */
export interface ApiCredentials {
  sourceId?: BackendRequestConfig['sourceId']
  /** Captured with this credential snapshot, before asynchronous SDK preparation. */
  credentialsGeneration?: number | string
  codexModelCapabilities?: BackendRequestConfig['codexModelCapabilities']
  profileArn?: BackendRequestConfig['profileArn']
  baseUrl: string
  apiKey: string
  model: string
  displayModel?: string
  provider: 'anthropic' | 'openai' | 'oauth'
  /**
   * Provider identity behind an OAuth source (source.provider, e.g. 'claude',
   * 'github-copilot', 'zhipu-coding-oauth'). Only Claude locks its OAuth
   * tokens to first-party clients — consumers needing that distinction (e.g.
   * compaction's provider fork, #121) read this instead of guessing from
   * `provider === 'oauth'`. undefined for non-OAuth credentials.
   */
  oauthProvider?: string
  /** Custom headers for OAuth providers */
  customHeaders?: Record<string, string>
  /** API type for the backend provider */
  apiType?: 'chat_completions' | 'responses' | 'anthropic_passthrough' | 'kiro'
  autoResponses?: BackendRequestConfig['autoResponses']
  /** Force streaming mode (for providers that only support streaming) */
  forceStream?: boolean
  /** Filter sensitive content from messages (e.g., GitHub URLs) */
  filterContent?: boolean
  /** Provider adapter ID for request/response transformations */
  adapterId?: string
  /**
   * The CLI subprocess authenticates itself and `apiKey` is empty. Routes
   * credential resolution away from every key-bearing path.
   */
  delegatedAuth?: boolean
  /** The account must not connect directly when Settings requires a proxy (see BackendRequestConfig.proxyGuard). */
  proxyGuard?: boolean
  /**
   * The source's effective vision capability for this model (per-model override
   * → provider declaration → id heuristic), resolved by AISourceManager and
   * forwarded to the OpenAI-compat converter. Keeping this authoritative is what
   * makes the input-area hint and the actual request agree.
   * `undefined` = credentials not built from a source; downstream falls back to
   * its own heuristic.
   */
  visionOverride?: boolean
  /**
   * Resolved capabilities for the chosen model (preset + user override merged).
   * Optional because legacy callers and api-validator construct credentials
   * before capabilities are known; the SDK config layer falls back to safe
   * defaults when this is missing.
   */
  capabilities?: ResolvedModelCapabilities
  /**
   * Provider-declared vision capability for the chosen model. Propagated into
   * the encoded BackendConfig so the OpenAI-compat router strips image content
   * for non-vision models instead of letting the upstream provider reject them
   * with HTTP 400. undefined = router falls back to supportsVisionById. (#139)
   */
  supportsVision?: boolean
  /**
   * The credentials stand for a load-balancing group, not one account: the
   * router picks the account and model per request. `sourceId` is the group's id.
   */
  isGroup?: boolean
}

// ============================================
// Image Attachments
// ============================================

// The payload is the same object the renderer built and the transport carried,
// so it is declared once in shared and re-exported here for agent-internal use.
// Imported first because `export ... from` leaves no local binding for the
// declarations below to reference.
import type { ImageAttachment, ImageMediaType } from '../../../shared/types/image-attachment'

export type { ImageAttachment, ImageMediaType }

// ============================================
// Canvas Context
// ============================================

export type { CanvasContext } from '../../../shared/types/canvas-context'
import type { CanvasContext } from '../../../shared/types/canvas-context'

// ============================================
// Agent Request
// ============================================

export interface AgentRequest {
  spaceId: string
  conversationId: string
  expectedTurnId?: string
  message: string
  resumeSessionId?: string
  images?: ImageAttachment[]  // Optional images for multi-modal messages
  thinkingEnabled?: boolean   // Enable extended thinking; depth comes from the model's reasoning effort
  reasoningEffort?: ReasoningEffortLevel  // Depth picked for this send; overrides the toggle and the model config
  model?: string              // Model to use (for future model switching)
  canvasContext?: CanvasContext  // Current canvas state for AI awareness
  knowledgeBaseId?: string         // When set, run as a "chat with this knowledge base" turn:
                              // working dir = the KB's wiki dir, that KB injected into the prompt
  goal?: GoalInput            // Set as the conversation goal before this message runs (engines with features.goal)
  /** Places the user pointed at, in the order they added them; already checked (shared/content-reference parseReferences). */
  references?: ContentReference[]
  /** Built-in task this message starts. Set in-process only (services/code-review); no transport carries it. */
  task?: MessageTask
  /** What `task` asks the model, written by the task's owner; in-process only, never persisted. */
  taskInstructions?: string
}

// ============================================
// Tool Calls
// ============================================

export interface ToolCall {
  id: string
  name: string
  status: 'pending' | 'running' | 'success' | 'error' | 'waiting_approval'
  input: Record<string, unknown>
  output?: string
  error?: string
  progress?: number
  requiresApproval?: boolean
  description?: string
}

// ============================================
// Thoughts (Agent Reasoning Process)
// ============================================

export type ThoughtType = 'thinking' | 'text' | 'tool_use' | 'tool_result' | 'system' | 'result' | 'error'

export interface Thought {
  id: string
  type: ThoughtType
  content: string
  timestamp: string
  skillNotice?: SkillNotice
  toolName?: string
  toolInput?: Record<string, unknown>
  toolOutput?: string
  isError?: boolean
  errorCode?: string  // Original SDK error code (rate_limit, authentication_failed, etc.)
  duration?: number
  // For streaming state (real-time updates)
  isStreaming?: boolean  // True while content is being streamed
  isReady?: boolean      // True when tool params are complete (for tool_use)
  // For merged tool result display (tool_use contains its result)
  toolResult?: {
    output: string
    isError: boolean
    timestamp: string
  }
  // Stored parent thought ID for nested tool messages; absent for top-level messages.
  parentToolUseId?: string
  taskProgress?: TaskProgress
  /** On a `system` step: the engine compacted the context here. */
  compaction?: { trigger: 'manual' | 'auto' }
}

/** Progress reported by an external engine for a tool's background task. */
export interface TaskProgress {
  taskId: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  lastToolName?: string
  toolCount: number
  durationMs: number
  summary?: string
  totalTokens?: number
}

// ============================================
// Session State
// ============================================

/** The host's reason for ending one turn, carried by its AbortSignal. */
export type StopReason = 'user' | 'internal' | 'controller'

/**
 * Active session state for a conversation
 * Used to track in-flight requests and accumulated thoughts
 */
export interface SessionState {
  /** Halo-internal signal to break stream-processor's consumption loop.
   *  Does NOT propagate to the CC subprocess — use session.interrupt() for that. */
  abortController: AbortController
  spaceId: string
  conversationId: string
  images?: readonly ImageAttachment[]
  thoughts: Thought[]  // Backend accumulates thoughts (Single Source of Truth)
  /** The model request the engine is waiting to resend, if any (see api-retry.ts). */
  apiRetry?: PendingApiRetry | null
}

/** A retry the engine announced; `retryAt` is on this process's clock. */
export interface PendingApiRetry {
  state: ApiRetryState
  retryAt: number
}

// ============================================
// V2 Session Types
// ============================================

/** Per-input options of an engine's synchronous live-input primitive. */
export interface SessionLiveInputOptions {
  /** At most once, only when `withdrawUnreadInput` took this input back before the engine read it. */
  onWithdrawn?: () => void
  /** The engine could not confirm delivery after ownership transferred. Never retry an uncertain send automatically. */
  onDeliveryFailed?: (reason: Exclude<LiveInputOutcome, 'stopped'>) => void
}

/**
 * V2 SDK Session interface
 *
 * Note: SDK types are unstable after patching (return values may not be Promise<...>),
 * using minimal interface for type safety and maintainability, avoiding inference to never.
 */
export type V2SDKSession = {
  /** Native identifier used to resume after a configuration rebuild. Available after init. */
  readonly sessionId?: string
  /** When reported, reflects the actual mounted tool rather than requested servers. */
  readonly ocrAvailable?: boolean
  send: (message: any) => void | Promise<void>
  /** Synchronous acceptance; owns input through the next step or an immediate continuation. */
  sendIntoLiveTurn?: (message: any, options?: SessionLiveInputOptions) => boolean
  /** Accepted work not yet consumed, including the gap before its continuation starts. */
  hasPendingInput?: () => boolean
  /**
   * Takes back every live input accepted before this call that the engine has
   * not read, so it is never run, and calls each one's `onWithdrawn`. Resolves
   * with how many were withdrawn, after their callbacks ran.
   */
  withdrawUnreadInput?: () => Promise<number>
  stream: () => AsyncIterable<any>
  close: () => void
  /** Waits for execution-side cleanup and persistence after close, when the engine supports it. */
  flush?: () => Promise<void>
  interrupt?: () => Promise<void> | void
  // Dynamic runtime methods forwarded from the SDK Query object to the v2
  // session by patches/@anthropic-ai+claude-agent-sdk (anthropic engine).
  // Optional because alternate engines may not expose them — callers must guard.
  setMaxThinkingTokens?: (maxThinkingTokens: number | null) => Promise<void>
  setPermissionMode?: (mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan') => Promise<void>
  // Session goal — present on engines advertising `features.goal`.
  getGoal?: () => Goal | null | Promise<Goal | null>
  /** Throws TypeError on a blank objective. */
  setGoal?: (goal: GoalInput | null) => Goal | null | Promise<Goal | null>
  /** The engine's child process, while it runs; lets a caller wait for it to exit after close(). */
  readonly pid?: number | null
}

/**
 * V2 Session info stored in the sessions map
 *
 * Note: session rebuilds are driven by credentialsGeneration (global legacy
 * epoch plus this source's epoch), a per-conversation credentialsFingerprint
 * (this conversation's own model/source pin — see session-manager
 * computeCredentialsFingerprint), and a knowledgeFingerprint (the conversation's
 * knowledge-base set, baked into the system prompt at creation). Toolset changes
 * are seeded at creation and take effect via an explicit rebuild (toolset broker),
 * so no toolset snapshot needs to be tracked here.
 */
export interface V2SessionInfo {
  /** A natural end permits late additions to fall back. A user stop invalidates them immediately. */
  inputTurnId?: string | null
  desktopProjectTools?: boolean
  pluginSkillConversationId?: string
  engineId: EngineId
  /** Whether installed services' loading preferences shape this session (tool-discovery `usesOnDemandToolLoading`). */
  onDemandToolLoading?: boolean
  /** Exact installed instances in the final mounted pool, after entry-level policy filtering. */
  mcpContextAppIds?: ReadonlySet<string>
  /** Present only when the built-in image server belongs to this consumer. */
  invalidateImageAttachments?: () => void
  session: V2SDKSession
  spaceId: string
  conversationId: string
  createdAt: number
  lastUsedAt: number
  sourceId?: string
  /** Image handling stays bound to the running session, even if the model selection changes. */
  imageInput?: Pick<ApiCredentials, 'model' | 'supportsVision' | 'visionOverride'> & { ocrAvailable: boolean }
  // Captured before asynchronous creation, so a racing config change stays stale.
  credentialsGeneration: number | string
  // Per-conversation credential/model fingerprint at session creation time.
  // Detects a change to THIS conversation's model pin (which the global
  // credentialsGeneration does not track), triggering a targeted rebuild.
  credentialsFingerprint: string
  // The conversation's knowledge-base set at session creation time. The KB list
  // is baked into the system prompt (frozen at creation) but not covered by the
  // credentials fingerprint; tracking it here rebuilds the session when the user
  // attaches/detaches a KB — or when a session was created before its KB seed.
  knowledgeFingerprint: string
  // Fingerprint of the session-defining inputs a caller bakes into sdkOptions up
  // front (system prompt + MCP server set). Only set for callers that fully
  // specify these eagerly — app chat and automation runs — so a permission /
  // prompt / config change is detected on the next send and the session is
  // rebuilt, instead of silently reusing a process wired with the old tool set.
  // undefined for main chat, which builds MCP servers lazily and handles toolset
  // changes via requestSessionRebuild.
  inputsFingerprint?: string
  // MCP servers the engine reported as failed at this session's latest turn.
  // The engine does not retry them within the session (see noteSessionMcpStatus).
  failedMcpServers?: string[]
  // Detaches this session's process-exit listener. Must be called on cleanup:
  // session.close() never calls transport.close(), so the listener would
  // otherwise outlive the session and fire against a successor registered
  // under the same conversationId.
  exitUnsubscribe?: () => void
}

// ============================================
// MCP Types
// ============================================

/** Verdict of a native connection probe — is this configuration usable now. */
export type McpProbeStatus = 'connected' | 'failed' | 'needs-auth'

/**
 * MCP server status.
 *
 * Two producers report on a server and they can legitimately disagree: the
 * probe answers "is the configuration usable", an agent session answers "could
 * that session actually use it". Collapsing both into one field let whichever
 * wrote last hide the other, so a server the session could not use still
 * showed as connected. They are kept apart; `status` is the derived value
 * consumers should read.
 */
export interface McpServerStatusInfo {
  name: string
  /** Derived: the session verdict when one applies, otherwise the probe's. */
  status: 'connected' | 'failed' | 'needs-auth' | 'pending'
  /** Last native probe verdict. Absent until a probe has run. */
  probeStatus?: McpProbeStatus
  /** Last agent session verdict. Cleared once a probe reconnects. */
  sessionStatus?: 'connected' | 'failed' | 'needs-auth' | 'pending'
  serverInfo?: {
    name: string
    version: string
  }
  error?: string
  /** Tool names for display, possibly aliases reported by an external engine. */
  tools?: string[]
  /** Complete original names reported by the native SDK or connection probe. */
  originalToolNames?: string[]
  toolNamesAppId?: string
  /**
   * Human-readable failure reason from the native connection probe
   * (e.g. "HTTP 401 Unauthorized", "connect ECONNREFUSED ..."). The SDK
   * only reports failed/connected; this field is how the UI escapes the
   * black box. Cleared when the server connects.
   */
  errorDetail?: string
  /** Epoch ms of the last probe/SDK report that produced this entry */
  lastCheckedAt?: number
  /** Round-trip time of the last native probe, in milliseconds. */
  latencyMs?: number
}

// ============================================
// Token Usage
// ============================================

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  totalCostUsd: number
  contextWindow: number
}

export interface SingleCallUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
}

