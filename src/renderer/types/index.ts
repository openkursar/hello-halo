// ============================================		      	    				  	  	  	 		 		       	 	 	         	 	    					 
// Halo Type Definitions
// ============================================

// Import values needed in this file's scope
import {
  AISourcesConfig,
  DEFAULT_MODEL,
  getCurrentModelName,
  hasAnyAISource
} from '../../shared/types/ai-sources';
import { NotificationChannelsConfig }  from '../../shared/types/notification-channels';
import type { EngineSessionBinding } from '../../shared/types/engine-session';
import type { KBSource } from '../../shared/types/tlon';
import type { MemorySettings } from '../../shared/types/memory';
import type { SpaceDeletionEffect, SpaceDeletionImpact } from '../../shared/types/space';
// Re-exported below as well, but `export … from` creates no local binding, so the
// declarations in this file that USE these names need their own import.
import type { ApiProvider } from '../../shared/types/ai-sources';
import type { FileChangesSummary } from '../../shared/file-changes';
import type { GoalInput } from '../../shared/types/goal';
import type { CcRuntimeConfig } from '../../shared/types/cc-runtime';
import type { RuntimeConfig } from '../../shared/types/external-runtime';
import type {
  TranscriptMessage,
  ToolCall,
  ThoughtType,
  Thought,
  TaskProgress,
  ThoughtsSummary,
  TokenUsage,
} from '../../shared/types/transcript';
import type { ApiRetryState } from '../../shared/types/api-retry';
import { DEFAULT_MAX_TURNS } from '../../shared/constants/agent-limits';
// Re-export them
export { DEFAULT_MODEL, getCurrentModelName, hasAnyAISource };

// Re-export types from shared module (v2)
export type {
  AISource,
  AISourcesConfig,
  AIGroup,
  AIGroupMember,
  AIGroupStrategy,
  AISourceUser,
  AISourceType,
  AuthType,
  ProviderId,
  BuiltinProviderId,
  ModelOption,
  ModelGroup,
  ModelBadge,
  ModelPresentation,
  WithdrawnModel,
  ModelReplacement,
  ApiProvider,
  BackendRequestConfig,
  LoginStatus,
  OAuthLoginState,
  OAuthStartResult,
  OAuthCompleteResult,
  PresetApiConfig,
  AuthProviderConfig,
  StoredModelSelection,
  ResolvedModelSelection,
  // Legacy types for backward compatibility
  LegacyAISourcesConfig,
  OAuthSourceConfig,
  CustomSourceConfig
} from '../../shared/types/ai-sources';

// Re-export other values
export {
  AVAILABLE_MODELS,
  createEmptyAISourcesConfig,
  getCurrentSource,
  getModelDisplayName,
  resolveModelSelection,
  findWithdrawnModel,
  activeModelReplacement,
  getSourceById,
  getGroupById,
  GROUP_MODEL_ID,
  getSourceAccountName,
  isSourceConfigured,
  createSource,
  addSource,
  updateSource,
  deleteSource,
  setCurrentSource,
  setCurrentModel,
  getAvailableModels
} from '../../shared/types/ai-sources';

// Re-export provider constants
export {
  BUILTIN_PROVIDERS,
  getBuiltinProvider,
  isBuiltinProvider,
  getRecommendedProviders,
  getProvidersByRegion,
  getApiKeyProviders,
  getProviderDisplayInfo,
  getDefaultModel,
  isOAuthProvider,
  isAnthropicProvider,
  getAllProviderIds,
  type BuiltinProvider
} from '../../shared/constants/providers';

// Permission Level
export type PermissionLevel = 'allow' | 'ask' | 'deny';

// Theme Mode
export type ThemeMode = 'light' | 'dark' | 'system';

// Tool Call Status
export type ToolStatus = 'pending' | 'running' | 'success' | 'error' | 'waiting_approval';

// Message Role
export type MessageRole = 'user' | 'assistant' | 'system';

// ============================================
// Configuration Types
// ============================================

// Legacy ApiConfig (for backward compatibility)
export interface ApiConfig {
  provider: ApiProvider;
  apiKey: string;
  apiUrl: string;
  model: string;
  availableModels?: string[];
}

export interface PermissionConfig {
  fileAccess: PermissionLevel;
  commandExecution: PermissionLevel;
  networkAccess: PermissionLevel;
  trustMode: boolean;
}

export interface AppearanceConfig {
  theme: ThemeMode;
}

// Send key mode: 'enter' = Enter to send, 'ctrl-enter' = Ctrl+Enter to send
export type SendKeyMode = 'enter' | 'ctrl-enter';

// Chat behavior configuration
export interface ChatConfig {
  sendKeyMode?: SendKeyMode;
}

// System configuration for auto-launch behavior
export interface SystemConfig {
  autoLaunch: boolean;      // Launch on system startup
}

// Agent behavior configuration
export interface AgentConfig {
  maxTurns: number;         // Maximum tool call turns per message
  sdkEngine?: 'anthropic' | 'halo' | 'codex' | 'dsh';
  ccRuntime?: CcRuntimeConfig;
  codexRuntime?: RuntimeConfig;
  configDirMode?: 'halo' | 'cc' | 'custom';  // Claude CLI config directory mode
  customConfigDir?: string;  // Custom config dir path (when configDirMode === 'custom')
  includeClaudePluginSkills?: boolean;
  includeProjectMcp?: boolean;
  enableDigitalHumans?: boolean; // Enable Digital Humans MCP tools (automation app management)
  enableConversationInterop?: boolean; // Master switch for Cross-Conversation Interop (conversation_read/conversation_send). Undefined/true = on.
  enableConversationSend?: boolean; // Sub-switch, only meaningful when enableConversationInterop is on: false = read-only (no conversation_send)
  disabledTools?: string[]; // Tools disabled by user (Extended Capabilities toggles)
  developerMode?: boolean;   // [Developer] Enable verbose diagnostic logging across the system
  teamTurnTimeoutMs?: number; // Team member turn timeout in ms (overrides the built-in default)
  teamCircuitLimits?: {       // Team circuit breaker overrides (per-epoch limits)
    maxMessages?: number;
    maxForwardDepth?: number;
  };
  teamMaxConcurrentTurns?: number; // Cap on team member turns running at once on this machine
  maxResidentSessions?: number; // Most engine sessions kept resident at once (halved under memory pressure)
}

// Schedule value type (re-exported by components/apps/schedule-utils)
export type ScheduleValue =
  | { type: 'every'; every: string }
  | { type: 'cron'; cron: string }

// CLI config types (used by CLIConfigSection)
export type ConfigDirMode = 'halo' | 'cc' | 'custom';

export interface CliConfigPaths {
  haloDefault: string;
  ccDefault: string;
  current: string;
  configDirMode: ConfigDirMode;
  customConfigDir?: string;
}

export interface CliSkillEntry {
  name: string;
  ccPath: string;
  haloPath: string;
  exists: boolean;
}

export interface CliMcpEntry {
  name: string;
  ccConfig: Record<string, unknown>;
  haloConfig?: unknown;
  exists: boolean;
}

export type CliSkillAction = 'skip' | 'overwrite' | 'rename';
export type CliMcpAction = 'skip' | 'overwrite';

export interface CliMigrateResult {
  name: string;
  status: 'migrated' | 'skipped' | 'renamed' | 'merged' | 'error';
  dest?: string;
  error?: string;
}

// Remote access configuration
export interface RemoteAccessConfig {
  enabled: boolean;
  port: number;
  // Persisted access PIN/password. Restored on next start so paired devices
  // keep working after a restart. Generated on first enable when absent.
  password?: string;
}

// AI Sources types are now imported from shared module (see top of file)

// ============================================
// MCP Server Configuration Types
// Format compatible with Cursor / Claude Desktop
// ============================================

// MCP stdio server (command-based, most common)
export interface McpStdioServerConfig {
  type?: 'stdio';  // Optional, defaults to stdio
  command: string;
  args?: string[];
  env?: Record<string, string>;
  timeout?: number;  // milliseconds
  disabled?: boolean;  // Halo extension: temporarily disable this server
}

// MCP HTTP server (REST API)
export interface McpHttpServerConfig {
  type: 'http';
  url: string;
  headers?: Record<string, string>;
  disabled?: boolean;  // Halo extension: temporarily disable this server
}

// MCP SSE server (Server-Sent Events)
export interface McpSseServerConfig {
  type: 'sse';
  url: string;
  headers?: Record<string, string>;
  disabled?: boolean;  // Halo extension: temporarily disable this server
}

// Union type for all MCP server configs
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig | McpSseServerConfig;

// MCP servers map (key is server name)
export type McpServersConfig = Record<string, McpServerConfig>;

// MCP server status
export type McpServerStatusType = 'connected' | 'failed' | 'needs-auth' | 'pending';

/**
 * Mirrors main's McpServerStatusInfo. `status` is derived from the two
 * producers below; read it for the overall verdict and compare the two when
 * the difference matters (a configuration that probes fine but which the last
 * agent session could not use).
 */
export interface McpServerStatus {
  name: string;
  status: McpServerStatusType;
  /** Last native probe verdict — whether this configuration is usable now. */
  probeStatus?: 'connected' | 'failed' | 'needs-auth';
  /** Last agent session verdict. Cleared once a probe reconnects. */
  sessionStatus?: McpServerStatusType;
  serverInfo?: {
    name: string;
    version: string;
  };
  error?: string;
  /** Tool names for display, possibly aliases reported by an external engine. */
  tools?: string[];
  originalToolNames?: string[];
  toolNamesAppId?: string;
  /** Human-readable failure reason from the native connection probe */
  errorDetail?: string;
  /** Epoch ms of the last probe/SDK report that produced this entry */
  lastCheckedAt?: number;
  /** Round-trip time of the last native probe, in milliseconds. */
  latencyMs?: number;
}

export interface NotificationConfig {
  taskComplete: boolean;  // System notification when a task completes
}

// Global layout preferences (panel sizes and visibility)
export interface LayoutConfig {
  sidebarWidth?: number;                 // Conversation list sidebar width (px)
  artifactRailWidth?: number;            // Artifact rail panel width (px)
}

// Network configuration
export interface NetworkConfig {
  proxy?: string;  // Manual proxy URL (e.g. http://host:port, socks5://host:port). Empty = use system proxy.
  browserUseProxy?: boolean;  // When true, AI Browser also uses the Settings proxy. Default false = system proxy.
  imUseProxy?: boolean;  // When false, IM channels (WeCom, Feishu, WeChat) connect directly. Default true.
  noProxy?: string;  // Hosts reached directly, NO_PROXY style ("a.com, .b.com"); local addresses always are.
  requireProxyForOAuth?: boolean;  // When true, Claude and ChatGPT accounts never connect directly. Default false.
}

// Browser configuration
export interface BrowserConfig {
  customAllowlist?: string[];  // User-added allowlist patterns; only honored when the build sets browserPolicy.userExtensible
  userAgent?: string;  // Custom User-Agent for the embedded AI Browser; overrides built-in desktop/mobile UAs (issue #124)
}

// Office federation configuration
export interface FederationConfig {
  gatewayUrl?: string;  // Empty inherits the build default; LAN-only when neither is set.
}

export interface HaloConfig {
  api: ApiConfig;  // Legacy, kept for backward compatibility
  aiSources: AISourcesConfig;  // v2 format: { version: 2, currentId, sources: [] }
  permissions: PermissionConfig;
  appearance: AppearanceConfig;
  system: SystemConfig;
  remoteAccess: RemoteAccessConfig;
  mcpServers: McpServersConfig;  // MCP servers configuration
  notifications?: NotificationConfig;  // Notification preferences
  notificationChannels?: NotificationChannelsConfig;  // External notification channels
  /** Client password saved for the mailbox an organization sign-in brings; masked when read. */
  organizationMailbox?: import('../../shared/types/enterprise-identity').OrgMailboxClientPassword
  /** @deprecated Migrated to imChannels.instances[] */
  wecomBot?: import('../../shared/types/notification-channels').WecomBotConfig;
  imChannels?: import('../../shared/types/notification-channels').ImChannelsConfig;  // IM channels (multi-instance)
  agent?: AgentConfig;  // Agent behavior settings
  layout?: LayoutConfig;  // Global layout preferences (panel sizes and visibility)
  chat?: ChatConfig;  // Chat behavior preferences
  network?: NetworkConfig;  // Network settings (proxy, etc.)
  browser?: BrowserConfig;  // Browser settings (user custom allowlist)
  federation?: FederationConfig;  // Office federation settings (gateway relay)
  /**
   * Observability export (Langfuse primary, OTLP/HTTP second channel).
   * Remote clients read `langfuse.secretKey` masked as '***'; the desktop
   * renderer receives the plaintext value per the existing credential
   * convention so it stays editable. Sending '***' (or omitting the field)
   * back keeps the stored value.
   */
  observability?: import('../../shared/types/observability').ObservabilityConfig;
  isFirstLaunch: boolean;
  // True when the user deferred model configuration in the first-run wizard.
  // Suppresses the setup re-entry guard so they can reach Home and configure later.
  modelConfigSkipped?: boolean;
}

// ============================================
// Space Types
// ============================================

// Layout preferences for a space (persisted to meta.json)
export interface SpaceLayoutPreferences {
  artifactRailExpanded?: boolean;  // Whether rail stays expanded when canvas is open
  chatWidth?: number;              // Custom chat panel width when canvas is open
}

// All space preferences (extensible for future features)
export interface SpacePreferences {
  layout?: SpaceLayoutPreferences;
  memory?: MemorySettings;  // Memory shared by the space's conversations
}

export interface Space {
  id: string;
  name: string;
  icon: string;
  /** One of SPACE_COLOR_IDS — tints the letter avatar shown in SpaceSelector.
   * Absent on spaces created before this field existed; the avatar falls back
   * to a hash-derived color from the same palette in that case. */
  color?: string;
  path: string;
  isTemp: boolean;
  createdAt: string;
  updatedAt: string;
  lastActiveAt?: string;  // Last user activity time (conversations/messages)
  preferences?: SpacePreferences;  // User preferences for this space
  workingDir?: string;  // Project directory for custom spaces (agent cwd, artifacts, file explorer)
  deletionEffect?: SpaceDeletionEffect;
  deletionImpact?: SpaceDeletionImpact;
  isMissing?: boolean;  // True when the space data path is currently unavailable
  sortOrder?: number;  // User-defined display order (lower = earlier); absent on legacy spaces
}

export interface CreateSpaceInput {
  name: string;
  icon: string;
  color?: string;
  customPath?: string;
}

// ============================================
// Conversation Types
// ============================================

export type EngineId = 'anthropic' | 'halo' | 'codex' | 'dsh';

// Lightweight metadata for conversation list (no messages)
// Used by listConversations for fast loading
export interface ConversationMeta {
  id: string;
  spaceId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  preview?: string;  // Last message preview (truncated)
  starred?: boolean; // Pinned conversation for quick access
  /** Engine recorded at conversation creation. Read with `?? 'anthropic'` fallback. */
  engineId?: EngineId | null;
  engineRoutingVersion?: 1;
  engineBinding?: EngineSessionBinding;
  /** Current engine reported by a digital-human history read; not an engine preference. */
  resolvedEngineId?: EngineId;
  engineOverride?: EngineId;
  /** User renamed it; the first message no longer sets the title. */
  titleCustomized?: boolean;
}

// ============================================
// Pulse Types (Task Status & Quick Navigation)
// ============================================

// Only team tasks can be waiting on another member's owner for a decision.
export type TaskStatus = 'generating' | 'waiting' | 'completed-unseen' | 'error' | 'waiting-others' | 'idle';

/** What a regular or digital-human conversation can be in. */
export type ConversationTaskStatus = Exclude<TaskStatus, 'waiting-others'>;

// Item in the Pulse panel
export interface PulseItem {
  conversationId: string;
  /** Set for a digital-human conversation; its name and home space come from the app, not this item. */
  appId?: string;
  spaceId: string;
  title: string;
  status: ConversationTaskStatus;
  starred: boolean;
  updatedAt: string;
  /** ConversationMeta.preview — last message, truncated. */
  preview?: string;
  /** Timestamp when user viewed this item; present = item is in grace period before removal */
  readAt?: number;
  /** User clicked "Keep" — exempt from the grace-period auto-removal timer */
  kept?: boolean;
}

/** A pulse item's read-grace-period bookkeeping (chat.store's `pulseReadAt` map value). */
export interface PulseReadInfo {
  readAt: number;
  originalStatus: 'completed-unseen' | 'error';
  spaceId: string;
  title: string;
  /** User clicked "Keep" — exempt from the grace-period auto-removal timer */
  kept?: boolean;
}

/** Grace period for read pulse items before removal (milliseconds) */
export const PULSE_READ_GRACE_PERIOD_MS = 60_000

// ============================================
// Task Panel Types (aggregated conversations + automation apps)
// ============================================

/**
 * Status of a task-panel entry, independent of its source. Distinct from
 * `TaskStatus` above — that type is conversation-specific and shared by
 * TaskStatusDot/ConversationList/ChatHistoryPanel; renaming it to fold in
 * automation apps would ripple through all of those. The task-panel
 * aggregation layer (stores/task.store.ts) maps both `TaskStatus` and
 * automation run status onto this one.
 */
export type TaskItemStatus = 'running' | 'waiting' | 'completed-unseen' | 'error' | 'idle';

export type TaskSource = 'conversation' | 'automation' | 'team';

/** A single entry in the task panel, aggregated from conversations, automation apps and teams. */
export interface TaskItem {
  /** Globally unique: `conv:<conversationId>`, `app:<appId>` or `team:<teamId>:<epochId>` */
  key: string;
  source: TaskSource;
  status: TaskItemStatus;

  title: string;
  /** Secondary line after the space name, e.g. "Waiting for your answer". */
  detail: string;

  spaceId: string | null;
  spaceName: string;

  /** Sort key and elapsed-time fallback. */
  updatedAt: number;
  /** When the running task started; drives the elapsed-time display. */
  startedAt?: number;

  /** Present when source === 'conversation'. */
  conversationId?: string;
  starred?: boolean;
  /** Timestamp when user viewed this item; present = item is in grace period before removal. */
  readAt?: number;
  /** User clicked "Keep" — exempt from the grace-period auto-removal timer. */
  kept?: boolean;

  /** Present when source === 'automation'. */
  appId?: string;
  /** Seeds AutomationAvatar — must match the app's `spec.name` for a consistent face. */
  appName?: string;
  escalationId?: string;
  runId?: string;

  /** Present when source === 'team' — a team task that needs the user. */
  teamId?: string;
  teamMemberCount?: number;
  /** Present when source === 'team': the task (`teamTaskKey(teamId, epochId)`). */
  epochId?: string;
  dismissibleFailure?: import('../../shared/apps/team-types').TeamIgnoreFailureInput;
}

// Full conversation with messages
// Loaded on-demand when selecting a conversation
export interface Conversation extends ConversationMeta {
  messages: Message[];
  sessionId?: string;
  version?: number;  // Format version: 2 = thoughts separated into .thoughts.json
  /**
   * Set for a digital-human conversation (its transcript is read through the
   * digital-human reader, not the space conversation store).
   */
  appId?: string;
  /**
   * Older history not loaded yet: `before` is the id of the oldest loaded
   * message. Only digital-human conversations are paged.
   */
  earlier?: { hasMore: boolean; before: string | null };
  /**
   * Per-conversation model pin (Cursor-style): the AI source + model this
   * conversation uses, independent of the global selection. Stamped at creation
   * from the active selection; read with a fallback to the global selection.
   * `modelSourceId` is the AISource.id, `modelId` the wire model id.
   */
  modelSourceId?: string;
  modelId?: string;
  /** How hard this conversation's model thinks; absent until the user picks one. */
  reasoningEffort?: import('../../shared/constants/reasoning-effort').ReasoningEffortLevel;
  /** Knowledge bases (Tlon) loaded into this conversation; injected per turn. */
  knowledgeBaseIds?: string[];
}

// ============================================
// Engine Capabilities (mirrors main/services/agent/capabilities.ts)
// ============================================

export type ToolKind =
  | 'Bash' | 'Read' | 'Write' | 'Edit' | 'Grep' | 'Glob'
  | 'WebSearch' | 'WebFetch' | 'TodoWrite' | 'Task'
  | 'Skill' | 'AskUserQuestion' | 'NotebookEdit' | 'Mcp' | 'Unknown';

export type TodoState = 'pending' | 'in_progress' | 'completed';

export interface EngineCapabilities {
  engineId: EngineId;
  displayName: string;
  streaming: {
    text: 'token' | 'item' | 'turn';
    reasoning: 'token' | 'item' | 'final-only' | 'none';
    toolInput: 'token' | 'final-only';
    toolOutput: 'token' | 'final-only';
  };
  tools: {
    native: ToolKind[];
    synthetic: { kind: ToolKind; from: string; lossy: boolean }[];
    shellHeuristics: boolean;
  };
  todo: { states: TodoState[]; hasActiveForm: boolean };
  features: {
    skills: boolean; mcp: boolean; hooks: boolean; permissionRules: boolean;
    sessionResume: boolean; sessionFork: boolean; interrupt: boolean;
    multimodalImage: boolean; contextCompaction: boolean; askUserQuestion: boolean;
    /** Optional because a mobile client can talk to a server older than the flag. */
    goal?: boolean;
  };
}

/** Whether one engine's runtime shipped in this build. Mirrors main's EngineAvailability. */
export interface EngineAvailability {
  engineId: EngineId;
  available: boolean;
  version: string;
  fingerprint: string;
  /** Why the engine is unavailable, for Settings. Not localized. */
  reason?: string;
}

/** Payload of `agent:get-engine-availability`. */
export interface EngineAvailabilityReport {
  defaultEngine?: EngineId | null;
  engines: EngineAvailability[];
  /** Engine actually running; null when no engine could be loaded. */
  activeEngine: EngineId | null;
  /** Configured engine when startup degraded away from it; null otherwise. */
  degradedFrom: EngineId | null;
}

// ============================================
// Message Types
// ============================================

export type { ToolCall };

// ============================================
// Image Attachment Types (for multi-modal messages)
// ============================================

import type { ImageAttachment, ImageMediaType } from '../../shared/types/image-attachment';
export type { ImageAttachment, ImageMediaType };

export interface QueuedMessage {
  summary: string;
  images?: ImageAttachment[];
}

// Content block types for multi-modal messages (matches Claude API)
export interface TextContentBlock {
  type: 'text';
  text: string;
}

export interface ImageContentBlock {
  type: 'image';
  source: {
    type: 'base64';
    media_type: ImageMediaType;
    data: string;
  };
}

export type MessageContentBlock = TextContentBlock | ImageContentBlock;

/**
 * Lightweight file changes summary stored in message metadata.
 * Allows immediate display of file change stats without loading full thoughts.
 */
export type { FileChangesSummary } from '../../shared/file-changes';

/** The shared transcript message plus renderer-only streaming state. */
export interface Message extends TranscriptMessage {
  isStreaming?: boolean;
  /**
   * Row identity the view keeps when an optimistic message is replaced by its
   * persisted twin, so the bubble is not rebuilt when the id changes.
   */
  clientKey?: string;
}

// ============================================
// Artifact Types
// ============================================

export type ArtifactType = 'file' | 'folder';

export interface Artifact {
  id: string;
  spaceId: string;
  conversationId: string;
  name: string;
  type: ArtifactType;
  path: string;
  relativePath: string;
  extension: string;
  icon: string;
  createdAt: string;
  preview?: string;
  size?: number;
}

// Tree node structure for developer view
// Mirrors CachedTreeNode from main process — no conversion needed across IPC
export interface ArtifactTreeNode {
  id: string;
  name: string;
  type: ArtifactType;
  path: string;
  relativePath: string;
  extension: string;
  icon: string;
  size?: number;
  depth: number;
  children?: ArtifactTreeNode[];
  childrenLoaded: boolean;
}

// Artifact change event from file watcher
export interface ArtifactChangeEvent {
  type: 'add' | 'change' | 'unlink' | 'addDir' | 'unlinkDir';
  path: string;
  relativePath: string;
  spaceId: string;
  item?: Artifact | ArtifactTreeNode;
}

// Tree update event pushed from main process with pre-computed data
export interface ArtifactTreeUpdateEvent {
  spaceId: string;
  updatedDirs: Array<{ dirPath: string; children: ArtifactTreeNode[] }>;
}

// ============================================
// Thought Process Types (Agent's real-time reasoning)
// ============================================

export type { ThoughtType, Thought, TaskProgress, ThoughtsSummary };

// Legacy alias for backwards compatibility
export interface ThinkingBlock {
  id: string;
  content: string;
  timestamp: string;
  isComplete: boolean;
}

// ============================================
// Canvas Context Types (AI awareness of user's open tabs)
// ============================================

export type { CanvasContext } from '../../shared/types/canvas-context';

// ============================================
// Agent Event Types
// All events now include spaceId and conversationId for multi-session support
// ============================================

// Base event with session identifiers
export interface AgentEventBase {
  spaceId: string;
  conversationId: string;
}

export interface AgentMessageEvent extends AgentEventBase {
  type: 'message';
  content: string;
  isComplete: boolean;
  timestamp?: number;
}

export interface AgentThinkingEvent extends AgentEventBase {
  type: 'thinking';
  thinking: ThinkingBlock;
}

export interface AgentToolCallEvent extends AgentEventBase {
  type: 'tool_call';
  toolCall: ToolCall;
}

export interface AgentToolResultEvent extends AgentEventBase {
  type: 'tool_result';
  toolId: string;
  result: string;
  isError: boolean;
}

// Error type for special handling (e.g., interrupted response)
export type AgentErrorType = 'interrupted' | 'working_dir_unavailable' | 'engine_unavailable';

/** The space whose working directory a turn could not start in, and that folder. */
export interface WorkDirIssue {
  spaceId: string;
  workDir: string;
}

export interface AgentErrorEvent extends AgentEventBase {
  type: 'error';
  error: string;
  errorType?: AgentErrorType;  // Special error type for custom UI handling
  workDirIssue?: WorkDirIssue;  // Set with 'working_dir_unavailable'
}

// Token usage statistics from SDK result message
export type { TokenUsage };

export interface AgentCompleteEvent extends AgentEventBase {
  type: 'complete';
  duration: number;
  tokenUsage?: TokenUsage | null;
}

export interface AgentThoughtEvent extends AgentEventBase {
  thought: Thought;
}

// Compact notification info (context compression)
export interface CompactInfo {
  trigger: 'manual' | 'auto';
  preTokens: number;
}

/** A model request the engine will resend, with its deadline on this client's clock. */
export interface ApiRetryNotice extends ApiRetryState {
  retryAt: number;
}

// ============================================
// AskUserQuestion Types
// ============================================

export interface QuestionOption {
  label: string;
  description: string;
}

export interface Question {
  question: string;        // Question text
  header: string;          // Short label chip (max 12 chars)
  options: QuestionOption[]; // 2-4 options
  multiSelect: boolean;    // Whether multiple selections allowed
}

export type AskQuestionStatus = 'active' | 'answered' | 'cancelled';

export interface PendingQuestion {
  id: string;                        // Unique ID (toolUseId or timestamp)
  questions: Question[];             // 1-4 questions
  status: AskQuestionStatus;
  answers?: Record<string, string>;  // Answers keyed by the complete question text.
  submitting?: boolean;
  error?: boolean;
}

export interface AgentCompactEvent extends AgentEventBase {
  type: 'compact';
  trigger: 'manual' | 'auto';
  preTokens: number;
}

export type AgentEvent =
  | AgentMessageEvent
  | AgentToolCallEvent
  | AgentToolResultEvent
  | AgentErrorEvent
  | AgentCompleteEvent
  | AgentCompactEvent;

// ============================================
// ============================================
// App State Types
// ============================================

export type AppView = 'splash' | 'gitBashSetup' | 'setup' | 'space' | 'settings' | 'apps' | 'tlon' | 'store' | 'spaces' | 'serverConnect' | 'serverList';

// ArtifactRail's tab strip.
export type ArtifactRailTab = 'files' | 'digital-humans' | 'skill' | 'mcp';

export interface AppState {
  view: AppView;
  isLoading: boolean;
  error: string | null;
  config: HaloConfig | null;
}

// ============================================
// IPC Types
// ============================================

export interface IpcResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

// ============================================
// Utility Types
// ============================================

export interface ValidationResult {
  valid: boolean;
  message?: string;
  model?: string;
}

// Default values
export const DEFAULT_CONFIG: HaloConfig = {
  api: {
    provider: 'anthropic',
    apiKey: '',
    apiUrl: 'https://api.anthropic.com',
    model: DEFAULT_MODEL
  },
  aiSources: {
    version: 2,
    currentId: null,
    sources: []
  },
  permissions: {
    fileAccess: 'allow',
    commandExecution: 'ask',
    networkAccess: 'allow',
    trustMode: false
  },
  appearance: {
    theme: 'system'
  },
  system: {
    autoLaunch: false
  },
  remoteAccess: {
    enabled: false,
    port: 3456
  },
  mcpServers: {},  // Empty by default
  agent: { maxTurns: DEFAULT_MAX_TURNS },  // Agent defaults
  isFirstLaunch: true,
  modelConfigSkipped: false
};

// Helper functions hasAnyAISource and getCurrentModelName are now imported from shared module

// Helper function wrapper for HaloConfig (uses v2 format)
export function hasAnyConfiguredSource(config: HaloConfig): boolean {
  return hasAnyAISource(config.aiSources);
}

// Helper function wrapper for HaloConfig (uses v2 format)
export function getConfigCurrentModelName(config: HaloConfig): string {
  return getCurrentModelName(config.aiSources);
}

// Sent as Space.icon on creation — the backend field is still required, but
// nothing renders a per-space icon anymore (see CreateSpaceForm.tsx).
export const DEFAULT_SPACE_ICON = 'folder';

// File type to icon ID mapping (maps to Lucide icon names)
export const FILE_ICON_IDS: Record<string, string> = {
  html: 'globe',
  htm: 'globe',
  css: 'palette',
  scss: 'palette',
  less: 'palette',
  js: 'file-code',
  jsx: 'file-code',
  ts: 'file-code',
  tsx: 'file-code',
  json: 'file-json',
  md: 'book',
  markdown: 'book',
  txt: 'file-text',
  py: 'file-code',
  rs: 'cpu',
  go: 'file-code',
  java: 'coffee',
  cpp: 'cpu',
  c: 'cpu',
  h: 'cpu',
  hpp: 'cpu',
  rb: 'gem',
  swift: 'apple',
  sql: 'database',
  sh: 'terminal',
  bash: 'terminal',
  zsh: 'terminal',
  yaml: 'file-json',
  yml: 'file-json',
  xml: 'file-json',
  svg: 'image',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  ico: 'image',
  pdf: 'book',
  doc: 'file-text',
  docx: 'file-text',
  xls: 'database',
  xlsx: 'database',
  zip: 'package',
  tar: 'package',
  gz: 'package',
  rar: 'package',
  default: 'file-text'
};

export function getFileIconId(extension: string): string {
  return FILE_ICON_IDS[extension.toLowerCase()] || FILE_ICON_IDS.default;
}

export type { LiveInput } from './live-input'
