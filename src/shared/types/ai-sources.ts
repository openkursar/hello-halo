/**
 * AI Sources - Unified Type Definitions (v2)
 *
 * This module defines all types related to AI source providers.
 * These types are shared between main process and renderer.
 *
 * Design Principles:
 * - Single source of truth for all AI-related types
 * - Extensible for future providers
 * - Minimal coupling with specific provider implementations
 * - All sources use unified AISource structure
 *
 * Version History:
 * - v1: Separate custom/oauth configs with dynamic keys
 * - v2: Unified AISource array structure (current)
 */

import { v4 as uuidv4 } from 'uuid'
import type { CatalogModelCapability, ModelCapabilityOverride } from './model-capabilities'
import type { ReasoningEffortLevel, ReasoningEffortSetting } from '../constants/reasoning-effort'

// ============================================================================
// Localization Utilities
// ============================================================================

/**
 * Localized text - either a plain string or an object keyed by locale code
 */
export type LocalizedText = string | Record<string, string>

/**
 * Resolve LocalizedText to a string for the given locale.
 * Falls back: exact match -> prefix match -> 'en' -> first value.
 */
export function resolveLocalizedText(value: LocalizedText, locale: string): string {
  if (typeof value === 'string') return value
  if (value[locale]) return value[locale]
  const prefix = locale.split('-')[0]
  const match = Object.keys(value).find(k => k.startsWith(prefix))
  if (match) return value[match]
  return value['en'] || Object.values(value)[0] || ''
}

// ============================================================================
// Core Enums and Constants
// ============================================================================

/**
 * Authentication method type
 *
 * `delegated` sources hold no credential at all: the bundled Claude Code CLI
 * authenticates itself from its own credential store, so Halo never sees a
 * token. Distinct from `oauth` because every token-management path
 * (accessToken presence checks, refresh, logout) must skip these sources.
 */
export type AuthType = 'api-key' | 'oauth' | 'delegated'

/** Non-secret source and model captured by a running agent for its children. */
export interface AgentModelSelection {
  readonly modelSourceId: string
  readonly modelId: string
}

/**
 * Built-in provider IDs
 * - anthropic: Anthropic Claude API (supports custom URL for proxies)
 * - openai: OpenAI Compatible API (supports any OpenAI-compatible endpoint)
 * - deepseek: DeepSeek API
 * - github-copilot: GitHub Copilot OAuth
 * - claude: Claude.ai OAuth (Claude Pro/Max subscription)
 */
export type BuiltinProviderId =
  | 'anthropic'
  | 'openai'
  | 'deepseek'
  | 'siliconflow'
  | 'aliyun'
  | 'moonshot'
  | 'moonshot-global'
  | 'zhipu'
  | 'zhipu-coding'
  | 'minimax'
  | 'minimax-global'
  | 'minimax-token-plan'
  | 'minimax-token-plan-global'
  | 'yi'
  | 'stepfun'
  | 'openrouter'
  | 'orcarouter'
  | 'cheaperinference'
  | 'atlascloud'
  | 'runcrate'
  | 'martllm'
  | 'standardcompute'
  | 'requesty'
  | 'groq'
  | 'mistral'
  | 'deepinfra'
  | 'together'
  | 'fireworks'
  | 'xai'
  | 'litellm'
  | 'github-copilot'
  | 'claude'

/**
 * Provider ID (built-in + future extensions)
 */
export type ProviderId = BuiltinProviderId | string

/**
 * Login status for OAuth-based sources
 */
export type LoginStatus = 'idle' | 'starting' | 'waiting' | 'completing' | 'success' | 'error'

/**
 * Legacy API Provider type (for backward compatibility)
 */
export type ApiProvider = 'anthropic' | 'openai'

// ============================================================================
// Model Definitions
// ============================================================================

/**
 * A section of a source's model list, listed after the vendor's own models.
 * `enterprise`: models the user's organization added to the account itself.
 */
export type ModelGroup = 'enterprise'

/** A short vendor label on one model (an offer, a priority tier), shown as the vendor wrote it. */
export interface ModelBadge {
  label: string
  /** The vendor's longer explanation, shown on hover. */
  detail?: string
}

/**
 * How a picker presents a model beyond its name. Every field is optional and
 * comes from the vendor's catalog; a source that reports none looks as before.
 */
export interface ModelPresentation {
  group?: ModelGroup
  badge?: ModelBadge
  /** Credits one use costs relative to the vendor's base rate, as it applies now (1 = base). */
  costMultiplier?: number
  /** The usual multiplier while an offer lowers `costMultiplier`; shown struck through. */
  regularCostMultiplier?: number
}

/**
 * Model option for UI display
 */
export interface ModelOption extends ModelPresentation {
  id: string
  name: string
  description?: string
  /** Whether the catalog explicitly declares image input support. */
  supportsVision?: boolean
  /** A declared input list without audio is false; no list is unknown. */
  audioInput?: boolean
  /** Numeric limits reported by the provider's model catalog. */
  capabilities?: CatalogModelCapability
  /** The person typed this id; a refresh never withdraws or replaces it. */
  userAdded?: true
}

/** A model the account's catalog stopped listing, kept so a selection still naming it can say so. */
export interface WithdrawnModel {
  id: string
  name: string
  /** When a refresh first found it missing (ISO 8601). */
  at: string
}

/** A refresh moved the account's own model because the vendor stopped offering it. */
export interface ModelReplacement {
  from: string
  fromName: string
  to: string
  /** ISO 8601 */
  at: string
}

/**
 * Available Claude models (legacy, for backward compatibility)
 */
export const AVAILABLE_MODELS: ModelOption[] = [
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    description: 'Best combination of speed and intelligence, suitable for most tasks'
  },
  {
    id: 'claude-fable-5-2',
    name: 'Claude Fable 5.2',
    description: 'Frontier model with native 1M context, strongest coding and agentic performance'
  },
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    description: 'Most capable model for long-running agentic coding and knowledge work'
  },
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    description: 'Powerful model, great for complex reasoning and architecture decisions'
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    description: 'Fast and lightweight, ideal for simple tasks'
  }
]

export const DEFAULT_MODEL = 'claude-sonnet-5-5'

/** Model ids retired upstream — requests with them are rejected by the API. */
const RETIRED_MODEL_IDS = new Set(['claude-mythos-preview'])

/**
 * Resolve a stored model id to a usable one: fills empty values and remaps
 * retired ids to DEFAULT_MODEL so persisted configs keep working after a
 * model is delisted.
 */
export function resolveModelId(model?: string | null): string {
  if (!model || RETIRED_MODEL_IDS.has(model)) return DEFAULT_MODEL
  return model
}

// ============================================================================
// AI Source Configuration Types (v2)
// ============================================================================

/**
 * User info from OAuth provider
 */
export interface AISourceUser {
  name: string
  avatar?: string
  /** Verified stable account identity, separate from provider-owned routing context. */
  uid?: string
}

/** Only fields consumed by the ChatGPT picker and request adapter are cached. */
export interface CodexCatalogEntry {
  slug: string
  display_name?: string
  visibility?: string
  priority?: number
  input_modalities?: string[]
  context_window?: number
  supports_reasoning_summary_parameter?: boolean
  use_responses_lite?: boolean
  /** Effort levels the model accepts (the wire's `{ effort }` presets, flattened). */
  supported_reasoning_levels?: string[]
}

export interface ModelCatalogCache {
  provider: 'chatgpt'
  version: 1
  fetchedAt: string
  entries: CodexCatalogEntry[]
}

export interface ModelRefreshSummary {
  degradedSourceIds: string[]
  failedSourceIds: string[]
}

/** Payload of `ai-sources:catalog-changed`: sources or groups whose saved listing changed (added, removed, edited, models, selection). */
export interface ModelCatalogChangedEvent {
  sourceIds: string[]
}

/**
 * AI Source - Unified configuration for all sources
 * Both API Key and OAuth sources use this same structure
 */
export interface AISource {
  // ===== Basic Info (Required) =====
  /** Unique identifier, UUID format */
  id: string
  /**
   * Who maintains this account instead of the user: `server-env` — the server
   * deployment environment; `organization` — the one account of its type, which
   * the organization sign-in presents and signs in.
   */
  managedBy?: 'server-env' | 'organization'
  /**
   * The organization's account signed in through the account's own login
   * instead of the organization sign-in: it renews and signs out like any
   * account and outlasts the organization sign-in. Set only by sign-ins.
   */
  signedInWith?: 'direct'
  /** Display name, user-defined */
  name: string
  /** Provider ID (e.g., 'anthropic', 'deepseek', 'custom') */
  provider: ProviderId
  /** Authentication method */
  authType: AuthType

  // ===== API Configuration (Required) =====
  /** API endpoint URL (base URL, e.g., https://api.openai.com/v1) */
  apiUrl: string
  /** Provider-owned workspace used for account routing, separate from user identity. */
  accountId?: string
  /** Provider-owned account routing context (Kiro Desktop). */
  profileArn?: string
  /** API type for OpenAI compatible providers (default: chat_completions) */
  apiType?: 'chat_completions' | 'responses' | 'anthropic_passthrough' | 'kiro'

  // ===== Authentication Credentials (Based on authType) =====
  /** API Key (for authType = 'api-key') */
  apiKey?: string

  /** OAuth Access Token (for authType = 'oauth') */
  accessToken?: string
  /** OAuth Refresh Token */
  refreshToken?: string
  /** Token expiration timestamp (Unix ms) */
  tokenExpires?: number
  /** OAuth user info */
  user?: AISourceUser

  // ===== Model Configuration (Required) =====
  /** Currently selected model ID */
  model: string
  /** Available models list (at least one required) */
  availableModels: ModelOption[]
  /** Last successful remote overlay, including explicitly hidden models. */
  modelCatalogCache?: ModelCatalogCache
  /**
   * Models a fresh catalog dropped, newest first and bounded. Written only by
   * catalog refreshes and logins; an id the vendor lists again is removed.
   */
  withdrawnModels?: WithdrawnModel[]
  /** Set when a refresh replaced `model`; cleared when the user next sets this account's model. */
  modelReplacement?: ModelReplacement
  /**
   * The endpoint refused this account's key (401/403) at the last background
   * model refresh, with the gateway's own text. Written only by refreshes;
   * cleared by the next successful read or when the key or endpoint changes.
   */
  keyRejected?: { detail?: string; at: string }
  /**
   * A refresh has read this API-key account's model list from its endpoint, so
   * every entry without `userAdded` is one the endpoint listed. Without it a
   * client wrote the list and any entry may have been typed. Written only by
   * the main process: by a refresh, or when a saved list holds only models a
   * read of its endpoint returned. Cleared when a saved list holds one that no
   * read vouches for, or the endpoint changes.
   */
  liveCatalog?: true

  // ===== Metadata (Required) =====
  /** Creation timestamp (ISO 8601) */
  createdAt: string
  /** Last update timestamp (ISO 8601) */
  updatedAt: string

  // ===== Model Capability Overrides (Optional) =====
  /**
   * Per-model capability overrides for this source.
   * Keys are model IDs; values are partial capability overrides.
   * Takes precedence over the preset data in model-capabilities.json.
   *
   * Example: override context window for a local Ollama model:
   *   { "llama3": { "contextWindow": 8192 } }
   */
  modelOverrides?: Record<string, ModelCapabilityOverride>

  // ===== Origin Marker (Optional) =====
  /**
   * Set to `true` when the source was created via a preset-API auth provider
   * entry (`product.json authProviders[].preset`). The renderer settings editor
   * uses this to switch into a stripped-down "rotate key + pick model" form
   * (apiUrl is fixed, provider switching is hidden) instead of the generic
   * builtin-provider editor — which cannot represent preset sources because
   * `provider: 'custom'` has no `BuiltinProvider` entry.
   *
   * Persisted on disk; older sources without this flag remain editable via the
   * legacy code paths (backward compatible).
   */
  isPreset?: boolean
}

/**
 * The one model id a group offers. The engine sees a single stable model, and
 * the router picks the account and model that serves each request.
 */
export const GROUP_MODEL_ID = 'halo-auto'

/** How a group picks among its models for a conversation that has none yet. */
export type AIGroupStrategy = 'priority' | 'spread'

/** One account and model a group may use. The list order is the priority order. */
export interface AIGroupMember {
  sourceId: string
  modelId: string
}

/**
 * A load-balancing group: several accounts × models selectable as one target.
 * It holds no credentials; every member keeps its own account, and requests
 * fail over between members at the router.
 */
export interface AIGroup {
  /** Unique identifier, UUID format; a stored selection's `modelSourceId` may name it */
  id: string
  name: string
  strategy: AIGroupStrategy
  members: AIGroupMember[]
  /** ISO 8601 */
  createdAt: string
  /** ISO 8601 */
  updatedAt: string
}

/**
 * AI Sources configuration (stored in config.json)
 */
export interface AISourcesConfig {
  /** Schema version, currently 2 */
  version: 2
  /** Currently active source ID, null if not configured */
  currentId: string | null
  /** All configured sources */
  sources: AISource[]
  /** Load-balancing groups; absent until the user creates one */
  groups?: AIGroup[]
  images?: import('../image-sources').ImageSettings
  subagentModels?: import('./subagent-models').SubagentModelSettings
  /**
   * The group the user chose last. New conversations are pinned to it while it
   * exists; `currentId` stays a real account, which features that cannot use a
   * group (direct calls, background tasks) run on.
   */
  currentGroupId?: string | null
}

// ============================================================================
// Legacy Types (For Backward Compatibility and Migration)
// ============================================================================

/**
 * Legacy OAuth source configuration (v1)
 */
export interface OAuthSourceConfig {
  sourceId?: string
  apiUrl?: string
  accountId?: string
  profileArn?: string
  loggedIn: boolean
  user?: AISourceUser
  model: string
  availableModels: string[]
  modelNames?: Record<string, string>
  modelCapabilities?: Record<string, CatalogModelCapability>
  modelVision?: Record<string, boolean>
  modelAudioInput?: Record<string, boolean>
  modelPresentation?: Record<string, ModelPresentation>
  modelCatalogCache?: ModelCatalogCache
  accessToken?: string
  refreshToken?: string
  tokenExpires?: number
}

/**
 * Legacy Custom API source configuration (v1)
 */
export interface CustomSourceConfig {
  provider: ApiProvider
  apiKey: string
  apiUrl: string
  model: string
  id?: string
  name?: string
  type?: 'custom'
  availableModels?: string[]
}

/**
 * Legacy AI Sources configuration (v1)
 */
export interface LegacyAISourcesConfig {
  current: string
  oauth?: OAuthSourceConfig
  custom?: CustomSourceConfig
  [key: string]: string | OAuthSourceConfig | CustomSourceConfig | undefined
}

// ============================================================================
// Backend Configuration Types (for request routing)
// ============================================================================

/**
 * Ready-to-POST descriptor for a direct, non-streaming HTTP call to the active
 * source — the path used by callers that bypass the SDK and the compat router
 * (e.g. Tlon ingest). Resolved by `AISourceManager.getDirectCallEndpoint()`
 * from the same `getBackendConfig()` logic the agent path uses, so URL
 * normalization, wire format and auth headers stay defined in one place.
 */
export interface DirectCallEndpoint {
  /** Fully composed endpoint URL (auth path already appended). */
  url: string
  /** Auth + content-type headers, ready to send as-is. */
  headers: Record<string, string>
  /** Which request/response shape the caller must speak. */
  wireFormat: 'anthropic' | 'openai'
  /** Model id to send on the wire. */
  model: string
  /**
   * Resolved apiType, when known. Callers that cannot speak `responses` / `kiro`
   * (which need the router's translation layer) should reject those values.
   */
  apiType?: 'chat_completions' | 'responses' | 'anthropic_passthrough' | 'kiro'
}

/**
 * Configuration for making API requests
 * Used by OpenAI compat router
 */
export interface CodexModelCapability {
  reasoningSummary: boolean
  responsesLite: boolean
  reasoningLevels?: readonly string[]
}

export interface BackendRequestConfig {
  sourceId?: string
  codexModelCapabilities?: CodexModelCapability
  url: string
  key: string
  model?: string
  headers?: Record<string, string>
  apiType?: 'chat_completions' | 'responses' | 'anthropic_passthrough' | 'kiro'
  /** Halo switched a native OpenAI Chat endpoint to Responses, not an explicit Responses selection. */
  autoResponses?: true
  forceStream?: boolean
  filterContent?: boolean
  /** AWS CodeWhisperer profile ARN (Kiro Desktop auth only) */
  profileArn?: string
  /** Provider adapter ID — selects a registered adapter for request/response transformations */
  adapterId?: string
  /**
   * The source's effective vision capability for this model, as resolved by
   * `resolveModelVision` (per-model override → provider declaration → id
   * heuristic). Decides whether image content is kept or stripped.
   * `undefined` only for configs not built by AISourceManager; the OpenAI-compat
   * converter then falls back to its own id heuristic (`supportsVisionById`).
   */
  visionOverride?: boolean
  /** Only true when both the model and its wire protocol accept audio input. */
  audioInput?: boolean
  /**
   * Reasoning effort the user set for this model in Settings > Provider >
   * Model Config. Forwarded to the OpenAI-compat converters, which shape it
   * into the upstream's own effort field. `undefined` = the converter infers
   * the level from the request's thinking budget.
   */
  reasoningEffort?: ReasoningEffortSetting
  /**
   * Level picked for this session — a conversation's or digital human's own
   * level, or one an API send carried — which wins over `reasoningEffort`.
   * It rides here because the engine cannot state it on the wire: Claude Code
   * sends a non-Claude model only an adaptive thinking block. A Halo ladder
   * level, not a value typed for this model, so the converter clamps it to
   * what the upstream accepts.
   */
  pickedReasoningEffort?: ReasoningEffortLevel
  /**
   * The CLI subprocess authenticates itself; `key` carries no credential.
   * Routes the SDK env away from `ANTHROPIC_API_KEY` and tells the router to
   * forward the subprocess's own Authorization header untouched.
   */
  delegatedAuth?: boolean
  /**
   * The account must not connect directly when Settings requires a proxy
   * (Claude and ChatGPT accounts). Whether it is required is read from
   * Settings on every request, so toggling it needs no session rebuild.
   */
  proxyGuard?: boolean
}

// ============================================================================
// Login Flow Types
// ============================================================================

/**
 * OAuth login state tracking
 */
export interface OAuthLoginState {
  status: LoginStatus
  state?: string
  error?: string
}

/**
 * Result from starting an OAuth login flow
 */
export interface OAuthStartResult {
  loginId?: string
  loginUrl: string
  state: string
  /** User code for device code flow (e.g., GitHub Copilot) */
  userCode?: string
  /** Verification URL for device code flow */
  verificationUri?: string
  /**
   * Redirect URI for redirect-flow OAuth (PKCE).
   * Returned by providers that need the renderer to know which URL the
   * BrowserWindow should intercept. Owning this value in the provider keeps
   * the renderer free of provider-specific endpoint constants.
   */
  redirectUri?: string
}

/** Rejects empty, padded or oversized identifiers before they reach the account manager. */
export function isAuthRequestString(value: unknown, maxLength = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value === value.trim()
}

/** Allowlist of what leaves the main process; providers may attach credentials to their results. */
export function toPublicOAuthCompleteResult(data: OAuthCompleteResult): OAuthCompleteResult {
  return {
    success: data.success,
    sourceId: data.sourceId,
    sourceIds: data.sourceIds ? [...data.sourceIds] : undefined,
    user: data.user ? { name: data.user.name, avatar: data.user.avatar, uid: data.user.uid } : undefined,
    error: data.error,
  }
}

export function toPublicOAuthStartResult(data: OAuthStartResult): OAuthStartResult {
  return {
    loginId: data.loginId,
    loginUrl: data.loginUrl,
    state: data.state,
    redirectUri: data.redirectUri,
    userCode: data.userCode,
    verificationUri: data.verificationUri,
  }
}

/**
 * Result from completing an OAuth login flow
 */
export interface OAuthCompleteResult {
  sourceId?: string
  sourceIds?: string[]
  success: boolean
  user?: AISourceUser
  error?: string
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Create empty AI Sources config
 */
export function createEmptyAISourcesConfig(): AISourcesConfig {
  return {
    version: 2,
    currentId: null,
    sources: []
  }
}

/**
 * Get current active source
 */
export function getCurrentSource(config: AISourcesConfig): AISource | null {
  if (!config.currentId) return null
  return config.sources.find(s => s.id === config.currentId) || null
}

/**
 * The organization's account holding a credential the organization sign-in
 * issued, as opposed to one from the account's own login, which renews and
 * signs out like any account's.
 */
export function isOrganizationIssued(source: Pick<AISource, 'managedBy' | 'signedInWith'>): boolean {
  return source.managedBy === 'organization' && !source.signedInWith
}

/**
 * Get source by ID
 */
export function getSourceById(config: AISourcesConfig, id: string): AISource | null {
  return config.sources.find(s => s.id === id) || null
}

/** Group by ID; null when it does not exist. */
export function getGroupById(config: AISourcesConfig, id: string): AIGroup | null {
  return config.groups?.find(group => group.id === id) ?? null
}

/** Whether `id`, an account or a group, is what the configuration has selected for new conversations. */
export function isSelected(config: AISourcesConfig, id: string): boolean {
  return config.currentGroupId ? config.currentGroupId === id : config.currentId === id
}

/** The signed-in account a source shows: OAuth and Claude Code CLI sources have one. */
export function getSourceAccountName(source: AISource): string | undefined {
  return source.authType === 'oauth' || source.authType === 'delegated' ? source.user?.name : undefined
}

/**
 * Get current model display name
 */
export function getCurrentModelName(config: AISourcesConfig): string {
  const source = getCurrentSource(config)
  if (!source) return 'No model'

  const modelOption = source.availableModels.find(m => m.id === source.model)
  return modelOption?.name || source.model
}

/** A stored model selection: a conversation's pin or a digital human's override. */
export interface StoredModelSelection {
  modelSourceId?: string
  modelId?: string
}

/**
 * The account and model a stored selection runs on; `own` when they are the
 * selection's. A selection naming a group has no single account: the group
 * decides per request, so only the group is known.
 */
export type ResolvedModelSelection =
  | { source: AISource; modelId: string; own: boolean; group?: undefined }
  | { source: null; modelId: undefined; own: false; group?: undefined }
  | { source: null; modelId: typeof GROUP_MODEL_ID; own: true; group: AIGroup }

/**
 * What a stored selection runs on. A selection naming an account or group that
 * no longer exists is the same as no selection: the current global account and
 * its model — the rule the main process resolves credentials by
 * (services/agent helpers `getApiCredentialsForSelection`).
 */
export function resolveModelSelection(
  config: AISourcesConfig,
  selection: StoredModelSelection | null | undefined
): ResolvedModelSelection {
  const pinnedId = selection?.modelSourceId
  const pinned = pinnedId ? getSourceById(config, pinnedId) : null
  if (pinned) return { source: pinned, modelId: selection?.modelId || pinned.model, own: true }
  const group = pinnedId ? getGroupById(config, pinnedId) : null
  if (group) return { source: null, modelId: GROUP_MODEL_ID, own: true, group }
  const source = getCurrentSource(config)
  return source ? { source, modelId: source.model, own: false } : { source: null, modelId: undefined, own: false }
}

/** The name of the model a stored selection runs on (see resolveModelSelection); a group's own name for a group. */
export function getModelDisplayName(
  config: AISourcesConfig,
  sourceId?: string,
  modelId?: string
): string {
  const selected = resolveModelSelection(config, { modelSourceId: sourceId, modelId })
  if (selected.group) return selected.group.name
  if (!selected.source) return 'No model'

  const modelOption = selected.source.availableModels.find(m => m.id === selected.modelId)
  return modelOption?.name || findWithdrawnModel(selected.source, selected.modelId)?.name || selected.modelId
}

/** The withdrawn entry for a model the account's catalog no longer lists, if it was ever listed. */
export function findWithdrawnModel(source: AISource, modelId: string | undefined): WithdrawnModel | undefined {
  if (!modelId || source.availableModels?.some(model => model.id === modelId)) return undefined
  return source.withdrawnModels?.find(model => model.id === modelId)
}

/** How long the picker mentions that the account's model was replaced. */
export const MODEL_REPLACEMENT_NOTICE_MS = 7 * 24 * 60 * 60 * 1000

/** A replacement still worth mentioning: recent, and the account still uses the model it moved to. */
export function activeModelReplacement(source: AISource, now: number = Date.now()): ModelReplacement | undefined {
  const replacement = source.modelReplacement
  if (!replacement || replacement.to !== source.model) return undefined
  const at = Date.parse(replacement.at)
  return Number.isFinite(at) && now - at < MODEL_REPLACEMENT_NOTICE_MS ? replacement : undefined
}

/**
 * Check if any AI source is configured and ready to use
 */
export function hasAnyAISource(config: AISourcesConfig): boolean {
  return config.sources.length > 0 && config.sources.some(s => {
    if (s.authType === 'api-key') {
      return !!s.apiKey
    }
    return !!s.accessToken
  })
}

/**
 * Check if a specific source is configured
 */
export function isSourceConfigured(source: AISource): boolean {
  if (source.authType === 'api-key') {
    return !!source.apiKey
  }
  return !!source.accessToken
}

/**
 * Create a new AI Source
 */
export function createSource(params: {
  name: string
  provider: ProviderId
  authType: AuthType
  apiUrl: string
  apiKey?: string
  accessToken?: string
  refreshToken?: string
  tokenExpires?: number
  user?: AISourceUser
  model: string
  availableModels: ModelOption[]
}): AISource {
  const now = new Date().toISOString()
  return {
    id: uuidv4(),
    name: params.name,
    provider: params.provider,
    authType: params.authType,
    apiUrl: params.apiUrl,
    apiKey: params.apiKey,
    accessToken: params.accessToken,
    refreshToken: params.refreshToken,
    tokenExpires: params.tokenExpires,
    user: params.user,
    model: params.model,
    availableModels: params.availableModels,
    createdAt: now,
    updatedAt: now
  }
}

/**
 * Add source to config
 */
export function addSource(config: AISourcesConfig, source: AISource): AISourcesConfig {
  return {
    ...config,
    sources: [...config.sources, source],
    // Auto-select if no current source
    currentId: config.currentId || source.id
  }
}

/**
 * Update a source
 */
export function updateSource(
  config: AISourcesConfig,
  id: string,
  updates: Partial<AISource>
): AISourcesConfig {
  return {
    ...config,
    sources: config.sources.map(s =>
      s.id === id
        ? { ...s, ...updates, updatedAt: new Date().toISOString() }
        : s
    )
  }
}

/**
 * Groups without the models of a source that is going away. A group left with
 * no models stays, so its owner can repair or delete it. Returns the same
 * array when no group used the source.
 */
export function removeSourceFromGroups(
  groups: AIGroup[] | undefined,
  sourceId: string,
  now: string = new Date().toISOString()
): AIGroup[] | undefined {
  if (!groups?.some(group => group.members.some(member => member.sourceId === sourceId))) return groups
  return groups.map(group =>
    group.members.some(member => member.sourceId === sourceId)
      ? { ...group, members: group.members.filter(member => member.sourceId !== sourceId), updatedAt: now }
      : group
  )
}

/**
 * Delete a source
 */
export function deleteSource(config: AISourcesConfig, id: string): AISourcesConfig {
  const newSources = config.sources.filter(s => s.id !== id)
  let newCurrentId = config.currentId

  // If deleted was current, switch to first available
  if (config.currentId === id) {
    newCurrentId = newSources.length > 0 ? newSources[0].id : null
  }

  const groups = removeSourceFromGroups(config.groups, id)
  return {
    ...config,
    sources: newSources,
    currentId: newCurrentId,
    ...(groups ? { groups } : {})
  }
}

/**
 * Set current source
 */
export function setCurrentSource(config: AISourcesConfig, id: string): AISourcesConfig {
  if (!config.sources.some(s => s.id === id)) {
    return config // ID doesn't exist
  }
  return { ...config, currentId: id }
}

/**
 * Set model for current source
 */
export function setCurrentModel(config: AISourcesConfig, modelId: string): AISourcesConfig {
  if (!config.currentId) return config
  return updateSource(config, config.currentId, { model: modelId })
}

/**
 * Get available models for a source
 */
export function getAvailableModels(source: AISource): ModelOption[] {
  return source.availableModels || []
}

/**
 * Backward compatibility alias
 */
export type AISourceType = string
export type AISourceUserInfo = AISourceUser

// ============================================================================
// Auth Provider Configuration (shared between main loader and renderer UI)
// ============================================================================

/**
 * Documentation link shown alongside a login entry (e.g. how to apply for an
 * account or API key). Rendered on the login selector card and inside preset
 * API-key forms.
 */
export interface ProviderDocsLink {
  url: string
  /** Localized link label. Defaults to a generic "Learn more" string. */
  label?: LocalizedText
}

/**
 * Metered-quota snapshot reported by a provider that implements getQuota().
 * Pure display view-model: the provider translates whatever its server exposes
 * into this uniform report, and no backend field shapes leak into this type.
 */
export interface AuthQuotaSnapshot {
  /** Number shown on the pill; progress = remaining / total */
  remaining: number
  total: number
  used: number
  /** Display label for the number, e.g. { 'zh-CN': '积分', en: 'credits' } */
  unit?: LocalizedText
  /**
   * Currency-style prefix symbol (e.g. "$", "¥") shown before the number when
   * the amounts are money-denominated. Mutually exclusive with `unit` (a
   * suffix). Absent for point/token quotas.
   */
  symbol?: string
  /** Epoch seconds of the next quota reset; renders a countdown when present */
  nextResetTime?: number
  /** Breakdown rows shown in the popover, e.g. base / bonus pools */
  segments?: { label: LocalizedText; value: number }[]
  /** External page for topping up / earning quota; opens in system browser */
  detailsUrl?: string
  /** Button label for detailsUrl. Defaults to a generic "Manage quota" */
  detailsLabel?: LocalizedText
}

/**
 * Authentication provider entry as declared in product.json `authProviders[]`.
 *
 * Used as the single source of truth across the main process loader
 * (`src/main/services/ai-sources/auth-loader.ts`) and the renderer setup UI
 * (`LoginSelector.tsx`, `SetupPage.tsx`, `SetupProviderConfig.tsx`). Keeping the type here
 * prevents the two layers from drifting as fields are added (e.g. `preset`).
 *
 * Three mutually-exclusive shapes are supported by the loader:
 *   1. `builtin: true`              — provider code is bundled in-tree.
 *   2. `path: '...'`                — external OAuth provider module loaded via dynamic import.
 *   3. `preset: { ... }`            — fixed-baseUrl API-key form, no provider module loaded.
 */
export interface AuthProviderConfig {
  /** Provider type identifier (e.g., 'oauth', 'custom', 'preset-api') */
  type: AISourceType
  /** Display name for UI (supports i18n: string or { "en": "...", "zh-CN": "..." }) */
  displayName: LocalizedText
  /** Description text for UI (supports i18n: string or { "en": "...", "zh-CN": "..." }) */
  description: LocalizedText
  /** Lucide icon name */
  icon: string
  /** Icon background color (hex color like '#24292e') */
  iconBgColor: string
  /** Whether this is the recommended option */
  recommended: boolean
  /** Whether this provider is enabled */
  enabled: boolean
  /**
   * Platforms this entry is offered on (`process.platform` values). Absent
   * means every platform. Used to ship a login path whose mechanism is only
   * verified on some systems, instead of exposing it everywhere untested.
   */
  platforms?: NodeJS.Platform[]
  /**
   * Hide this entry from the first-run login selector while keeping it available
   * in the in-app AI source settings. For providers that are valid but should not
   * lead onboarding (e.g. an account type most users won't have on first run).
   * Defaults to visible when absent. Orthogonal to `enabled`, which removes the
   * provider everywhere.
   */
  setupHidden?: boolean
  /** Path to an external provider module, resolved relative to product.json */
  path?: string
  /** Whether this is a built-in provider (loaded by manager, no path required) */
  builtin?: boolean
  /**
   * Preset API configuration. When present, the renderer routes this entry to
   * an API-key form with a fixed baseUrl (no provider module is loaded).
   * Mutually exclusive with `path`.
   */
  preset?: PresetApiConfig
  /**
   * Optional documentation link rendered on the login selector card (e.g. how to
   * apply for an account). For `preset` entries the link also appears inside the
   * API-key form via `preset.docs`.
   */
  docs?: ProviderDocsLink
  /**
   * Set by the host from `enterpriseIdentity.modelAccounts`, never by
   * product.json here: this account comes with the organization sign-in, which
   * is offered in place of the provider's own login.
   */
  organizationSignIn?: true
}

// ============================================================================
// Preset API Configuration (for preset-api login entries in product.json)
// ============================================================================

/**
 * Preset API configuration declared in product.json `authProviders[].preset`.
 *
 * When an auth provider entry carries this object, the renderer presents an
 * "API Key only" login form with a fixed baseUrl — the user does not see (or
 * configure) the gateway URL. The persisted AISource records `apiType` so the
 * chat dispatcher routes the right protocol upstream.
 *
 * Mutually exclusive with `path` (dynamic OAuth provider modules).
 */
export interface PresetApiConfig {
  /** Fixed base URL of the gateway (no /v1 or path suffix is required) */
  baseUrl: string
  /**
   * Persisted to AISource.apiType. Determines dispatch path for the in-process
   * router used by the Anthropic / Halo SDK engines. The Codex engine ignores
   * this field and uses the OpenAI protocol directly against the same baseUrl.
   */
  apiType: 'chat_completions' | 'responses' | 'anthropic_passthrough' | 'kiro'
  /** Path appended to baseUrl for GET model list. Defaults to '/v1/models'. */
  modelsPath?: string
  /** Used when the live /models call fails or returns an empty list */
  fallbackModels?: ModelOption[]
  /**
   * Model ids in order of preference. A new account starts on the first one the
   * endpoint's live list contains and the list shows them first; ids the list
   * lacks are ignored. Before any list has been read, a new account offers
   * these ids and starts on the first.
   */
  preferredModels?: string[]
  /** The name a new account gets, where the entry's own title would read badly as one. Defaults to the entry's `displayName`. */
  accountName?: LocalizedText
  /** Optional documentation link rendered next to the API Key input */
  docs?: ProviderDocsLink
}
