/**
 * Agent Module - SDK Configuration Builder
 *
 * Pure functions for building SDK configuration.
 * Centralizes all SDK-related configuration logic to ensure consistency
 * between send-message.ts and session-manager.ts.
 */

import path from 'path'
import { createHash } from 'crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'fs'
import { resolveClaudeConfigDir, getConfig } from '../../foundation/config.service'
import {
  ensureOpenAICompatRouter,
  ROUTER_MAX_REQUEST_BYTES,
  encodeBackendConfig,
  decodeBackendConfig,
  DELEGATED_ROUTING_HEADER
} from '../../openai-compat-router'
import type { ApiCredentials, ResolvedModelCapabilities } from './types'
import type { ReasoningEffortLevel } from '../../../shared/constants/reasoning-effort'
import { inferOpenAIWireApi, credentialsToBackendConfig, getDisabledMcpTools } from './helpers'
import { mcpToolName, normalizeMcpName } from './mcp/tool-name'
import { resolveModelId } from '../../../shared/types/ai-sources'
import { readUserAgentSettings, INTERNAL_TASK_SETTINGS, type UserAgentSettings } from './user-agent-settings'
import { buildSystemPrompt, DEFAULT_ALLOWED_TOOLS, hostSystemPromptText, toEngineSystemPrompt } from './system-prompt'
import { createCanUseTool } from './permission-handler'
import { DEFAULT_DISABLED_TOOLS, TEAM_TOOLS } from '../../../shared/constants/disabled-tools'
import { DEFAULT_MAX_TURNS } from '../../../shared/constants/agent-limits'
import {
  MAX_OUTPUT_TOKENS_HARD_MIN,
  MAX_OUTPUT_TOKENS_HARD_CAP,
  RECOMMENDED_MIN_MAX_OUTPUT_TOKENS,
  CONTEXT_WINDOW_HARD_MIN,
  CONTEXT_WINDOW_HARD_CAP,
} from '../../../shared/constants/model-runtime-limits'
import { getEngineCapabilities, resolveDefaultEngine } from './resolved-sdk'
import type { EngineId } from '../../../shared/types/engine'
import type { ToolsetExecutionOptions } from './toolsets/types'
import { getSubagentModelSettings } from '../ai-sources'
import { assertEngineSourceCompatible } from '../../../shared/engine-source'
import { assertDelegatedAuthReady } from './cli-auth'
import { waitForSdkInitialization } from './initialization'
import { getDeviceIdentity } from '../../foundation/device-identity'
import { applyOfficeRuntimeEnv } from '../office-runtime'
import { applyOrganizationEnvironment } from './session-host-env'
import { orgConversationKey, orgReminderHooks } from './org-context'
import { applyProxyEnv, mcpServerUrls } from '../proxy-policy'
import { WorkingDirectoryUnavailableError } from './working-dir'
import { createMemoryWriteHooks, type MemoryWriteGuardConfig } from '../../platform/memory'
import { buildModelPricingTable } from '../../../shared/constants/model-pricing'
import { mountedMcpAppId, toolDiscoveryFingerprint } from './tool-discovery'

// ============================================
// Configuration
// ============================================

/**
 * When true, Anthropic requests route through the local router for interceptor
 * coverage (warmup, preflight, etc.) with zero-conversion passthrough.
 * When false, Anthropic requests go directly to the API via the SDK's built-in
 * HTTP client — no router, no interceptors, no overhead.
 *
 * Toggle this to A/B test proxy overhead vs direct SDK performance.
 * OpenAI/OAuth providers always route through the router regardless of this flag.
 */
const PROXY_ANTHROPIC = true

// ============================================
// Types
// ============================================

/**
 * Resolved credentials ready for SDK use.
 * This is the output of credential resolution process.
 */
export interface ResolvedSdkCredentials {
  engineId?: EngineId
  sourceId?: string
  credentialsGeneration?: number | string
  /** Captured source credentials for adapters; never re-resolve global selection. */
  apiCredentials?: Readonly<ApiCredentials>
  /** Base URL for Anthropic API (may be OpenAI compat router) */
  anthropicBaseUrl: string
  /** API key for Anthropic API (may be encoded backend config) */
  anthropicApiKey: string
  /** Model to pass to SDK (may be fake Claude model for compat) */
  sdkModel: string
  /** User's actual configured model name (for display) */
  displayModel: string
  /**
   * Effective per-model capability numbers (preset + user override merged).
   * Carried through to buildSdkEnv so CLI subprocess env reflects what the
   * user actually configured in Settings > Provider > Model Config.
   */
  capabilities?: ResolvedModelCapabilities
  /**
   * Backend routing identity for delegated sources, as a `Name: value` header
   * line. Present only when the CLI subprocess authenticates itself: the auth
   * channel then carries its own OAuth token, so the router cannot recover the
   * backend from `x-api-key` and reads this header instead.
   */
  delegatedRoutingHeader?: string
}

/**
 * Parameters for building SDK environment variables
 */
export interface SdkEnvParams {
  sourceId?: string
  anthropicApiKey: string
  anthropicBaseUrl: string
  /** See ResolvedSdkCredentials.delegatedRoutingHeader. */
  delegatedRoutingHeader?: string
  /**
   * Resolved per-model capability numbers (preset + user override merged).
   * When present, drives CLAUDE_CODE_MAX_OUTPUT_TOKENS and
   * CLAUDE_CODE_AUTO_COMPACT_WINDOW env injection so the CC subprocess
   * honors what the user configured in Settings > Provider > Model Config.
   * When absent, no env override is injected (callers like api-validator
   * that don't have a resolved model can omit this safely).
   */
  capabilities?: ResolvedModelCapabilities
  /** Self-API loopback info. Omitted (env vars absent, not empty-string) when the listener failed to start. */
  selfApi?: { url: string; token: string }
  /** Current session's space, exported as HALO_SPACE_ID alongside `selfApi` and only with it. */
  spaceId?: string
  /** The session's MCP servers; the remote ones' hosts are subject to the proxy policy. */
  mcpServers?: Record<string, unknown> | null
}

// ============================================
// CC SDK Runtime Limit Resolution
// ============================================

/**
 * Bounds for CC env-var injection. See `shared/constants/model-runtime-limits.ts`
 * for the rationale split between hard floors (correctness) and the recommended
 * floor for `maxOutputTokens` (quality — surfaced as WARN + UI hint, not clamped).
 */

// CC's MODEL_CONTEXT_WINDOW_DEFAULT for unknown models. CC's `[1m]` suffix
// is the documented opt-in to raise the intrinsic to 1M.
const CC_INTRINSIC_DEFAULT_CONTEXT = 200_000

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.round(value)))
}

/**
 * Append CC's `[1m]` suffix to the SDK-facing model id so `has1mContext`
 * unlocks the 1M intrinsic. Only decorates the SDK-facing copy — the wire
 * id encoded into the API key stays clean so non-Anthropic upstreams never
 * see the synthetic suffix. Threshold is strict `>` to avoid opening
 * unaudited CC `[1m]` branches for models that don't need them.
 *
 * The effective window is the only input: Model Config shows no separate
 * opt-in, so gating on anything else would leave a window the user can read
 * on screen silently capped at the intrinsic default.
 */
export function applyCC1mContextUnlock(
  sdkModel: string,
  capabilities: ResolvedModelCapabilities | undefined
): string {
  if (!sdkModel) return sdkModel
  if (/\[1m\]$/i.test(sdkModel)) return sdkModel
  if (!capabilities) return sdkModel
  if (!Number.isFinite(capabilities.contextWindow)) return sdkModel
  if (capabilities.contextWindow <= CC_INTRINSIC_DEFAULT_CONTEXT) return sdkModel
  return `${sdkModel}[1m]`
}

/**
 * Translate resolved model capabilities into the actual env-var pair that
 * controls the CC subprocess. Returns `undefined` for an env var when the
 * input is missing or non-finite — caller then skips injection so CC falls
 * back to its own internal defaults.
 *
 * Exported for unit testing; not part of the public agent surface.
 */
export function resolveSdkRuntimeLimits(
  capabilities: ResolvedModelCapabilities | undefined
): { maxOutputTokens?: number; autoCompactWindow?: number } {
  if (!capabilities) return {}
  const out: { maxOutputTokens?: number; autoCompactWindow?: number } = {}

  // maxOutputTokens: pass through, only sanity-bounded. Below the recommended
  // floor we log a WARN so users who intentionally go low see why
  // auto-compact later fails — but we no longer silently rewrite their value
  // (the UI shows the same warning so the choice is explicit).
  if (
    Number.isFinite(capabilities.maxOutputTokens)
    && capabilities.maxOutputTokens > 0
  ) {
    const value = clampInt(
      capabilities.maxOutputTokens,
      MAX_OUTPUT_TOKENS_HARD_MIN,
      MAX_OUTPUT_TOKENS_HARD_CAP
    )
    out.maxOutputTokens = value
    if (value < RECOMMENDED_MIN_MAX_OUTPUT_TOKENS) {
      console.warn(
        `[SDK Config] maxOutputTokens=${value} is below recommended ${RECOMMENDED_MIN_MAX_OUTPUT_TOKENS}. ` +
        `CC auto-compact summary may truncate (summary p99.99 ≈ 17_387 tokens).`
      )
    }
  }

  // contextWindow keeps a hard floor: below ~33K the auto-compact threshold
  // goes negative and compaction fires every turn — that's a correctness
  // failure, not a quality tradeoff, so silent clamp is justified here.
  if (Number.isFinite(capabilities.contextWindow) && capabilities.contextWindow > 0) {
    out.autoCompactWindow = clampInt(
      capabilities.contextWindow,
      CONTEXT_WINDOW_HARD_MIN,
      CONTEXT_WINDOW_HARD_CAP
    )
  }
  return out
}

/**
 * What describes the session itself. The user's global AI settings are not
 * here: the entry points below read them (see user-agent-settings.ts), so a
 * caller cannot forget one.
 */
export interface SessionSdkOptionsParams {
  engineId?: EngineId
  /** Resolved SDK credentials */
  credentials: ResolvedSdkCredentials
  /** Working directory for the agent */
  workDir: string
  /** Path to headless Electron binary */
  electronPath: string
  /** Space ID */
  spaceId: string
  /** Conversation ID */
  conversationId: string
  /** Optional stderr handler (for error accumulation) */
  stderrHandler?: (data: string) => void
  /** Optional MCP servers configuration */
  mcpServers?: Record<string, any> | null
  /**
   * Whether this session gets Halo's self-API credentials.
   *
   * Must be the same condition that loads the `halo-api-ref` toolset — the
   * open-set for chat, the app permission for a digital human. A session
   * holding the token without the manual cannot discover the API, so the
   * credential adds no capability and only widens what an injected
   * instruction can reach.
   */
  selfApiAccess?: boolean
  /**
   * Enabled-toolset guides section for toolset-broker sessions (main chat).
   * Chat callers pass buildToolsetSection(spaceId, conversationId) — possibly ''.
   * Leave undefined for legacy static-injection sessions (apps/runtime), which
   * override systemPrompt entirely after this builder returns.
   */
  toolsetIndex?: string
  /**
   * Memory instructions appended to the Halo system prompt (space chat). Callers
   * that replace the system prompt afterwards (apps/runtime) carry their own.
   */
  memoryInstructions?: string
  /**
   * Memories this session writes or may only read. Enforced on the agent's file
   * tools through engine hooks where the engine runs them; see
   * platform/memory guard.ts.
   */
  memoryGuard?: MemoryWriteGuardConfig
}

/** A session the user is, in effect, running: chat, automation, a team member's turn. */
export interface UserSessionSdkOptionsParams extends SessionSdkOptionsParams {
  /**
   * Whether the session's programs get the organization sign-in's variables:
   * only a session serving the owner, never one built for someone else's turn.
   */
  organizationAccess: boolean
}

/** A background task nobody asked for by name. It carries no session-shaped extras. */
export type InternalTaskSdkOptionsParams = Pick<
  SessionSdkOptionsParams,
  'engineId' | 'credentials' | 'workDir' | 'electronPath' | 'spaceId' | 'conversationId' | 'stderrHandler' | 'mcpServers'
>

// ============================================
// Hooks
// ============================================

const guardDegradationLogged = new Set<EngineId>()

type SdkHookMatchers = Record<string, unknown[]>

/**
 * Add engine hooks to options that may already carry some, event by event.
 *
 * `hooks` is one option shared by every concern that watches tool calls (the
 * memory guard set here, a caller's audit), so assigning it would silently
 * drop whatever an earlier concern installed. Every writer goes through this.
 */
export function addSdkHooks(sdkOptions: Record<string, any>, hooks: SdkHookMatchers): void {
  const merged: SdkHookMatchers = { ...(sdkOptions.hooks ?? {}) }
  for (const [event, matchers] of Object.entries(hooks)) {
    merged[event] = [...(merged[event] ?? []), ...matchers]
  }
  sdkOptions.hooks = merged
}

// ============================================
// Tool Filtering
// ============================================

/**
 * Build the final disallowed tools list from user config + implicit rules.
 * When userDisabledTools is undefined (not yet configured), applies defaults.
 * Deduplicates to avoid passing the same tool name twice.
 */
function buildDisallowedTools(userDisabledTools?: string[]): string[] {
  const set = new Set<string>()

  // User-configured disabled tools, or defaults for unconfigured users
  const effectiveDisabled = userDisabledTools ?? [...DEFAULT_DISABLED_TOOLS]
  for (const tool of effectiveDisabled) set.add(tool)

  // Native CC Teams are intentionally unavailable. Halo's Team MCP is the
  // only supported collaboration surface and is mounted by the broker.
  for (const tool of TEAM_TOOLS) set.add(tool)

  return Array.from(set)
}

// ============================================
// Credential Resolution
// ============================================

/**
 * Resolve API credentials for SDK use.
 *
 * This function handles the complexity of different providers:
 * - Anthropic: Routed through OpenAI compat router (PROXY_ANTHROPIC=true)
 * - OpenAI/OAuth: Route through OpenAI compat router with encoded config
 *
 * Important: The model is encoded into the apiKey (ANTHROPIC_API_KEY env var)
 * at session creation time. Model changes require session rebuild — they cannot
 * be switched dynamically via setModel(). See config.service.ts getAiSourcesChange().
 *
 * @param credentials - Raw API credentials from getApiCredentials()
 * @param pickedReasoningEffort - Level picked for this session, which a router
 *        upstream is told directly (see `setPickedEffort` in reasoning-effort.ts).
 *        Must be the same pick later handed to `applyReasoningEffort`.
 * @returns Resolved credentials ready for SDK
 */
export async function resolveCredentialsForSdk(
  credentials: ApiCredentials,
  pickedReasoningEffort?: ReasoningEffortLevel,
  selectedEngine?: EngineId
): Promise<ResolvedSdkCredentials> {
  await waitForSdkInitialization()
  const engineId = selectedEngine ?? await resolveDefaultEngine()
  assertEngineSourceCompatible(engineId, credentials)
  if (engineId === 'codex' && !credentials.model) throw new Error('Choose a model before starting Codex.')
  console.debug(`[SDK Config] resolveCredentialsForSdk: provider=${credentials.provider}, model=${credentials.model}, baseUrl=${credentials.baseUrl}`)

  if (credentials.delegatedAuth) {
    assertDelegatedAuthReady(engineId)
    return { ...await resolveDelegatedAuth(credentials, pickedReasoningEffort), engineId }
  }

  // Experimental: route Anthropic through local router for interceptor coverage
  if (PROXY_ANTHROPIC && credentials.provider === 'anthropic') {
    return { ...await resolveAnthropicPassthrough(credentials, pickedReasoningEffort), engineId }
  }

  // ── Original logic (identical to pre-optimization code) ──
  // Start with direct values
  let anthropicBaseUrl = credentials.baseUrl
  let anthropicApiKey = credentials.apiKey
  const preservesModelId = engineId === 'codex' || credentials.apiType === 'chat_completions' || credentials.apiType === 'responses'
  let sdkModel = preservesModelId ? credentials.model : resolveModelId(credentials.model)
  const displayModel = credentials.displayModel || credentials.model

  // For non-Anthropic providers (openai or OAuth), use the OpenAI compat router
  if (credentials.provider !== 'anthropic') {
    const router = await ensureOpenAICompatRouter({ debug: false })
    anthropicBaseUrl = router.baseUrl

    // Use apiType from credentials (set by provider), fallback to inference
    const apiType = credentials.apiType
      || (credentials.provider === 'oauth' ? 'chat_completions' : inferOpenAIWireApi(credentials.baseUrl))

    // Encode with real wire id BEFORE sdkModel decoration so [1m] never leaks upstream.
    anthropicApiKey = encodeBackendConfig(credentialsToBackendConfig(credentials, { apiType, pickedReasoningEffort }))

    console.log(`[SDK Config] ${credentials.provider} provider: routing via ${anthropicBaseUrl}, apiType=${apiType}, sdkModel=${sdkModel}${pickedReasoningEffort ? `, effort=${pickedReasoningEffort}` : ''}`)
  }

  const decoratedSdkModel = engineId === 'codex' ? sdkModel : applyCC1mContextUnlock(sdkModel, credentials.capabilities)
  if (decoratedSdkModel !== sdkModel) {
    console.log(`[SDK Config] CC 1M context unlock: sdkModel "${sdkModel}" → "${decoratedSdkModel}" (contextWindow=${credentials.capabilities?.contextWindow})`)
    sdkModel = decoratedSdkModel
  }

  return {
    engineId,
    anthropicBaseUrl,
    anthropicApiKey,
    sdkModel,
    displayModel,
    capabilities: credentials.capabilities,
    sourceId: credentials.sourceId,
    credentialsGeneration: credentials.credentialsGeneration,
    apiCredentials: credentials,
  }
}

/**
 * Compute a per-session credential fingerprint from built SDK options.
 *
 * The model is baked into the encoded `ANTHROPIC_API_KEY` at session creation
 * (see resolveCredentialsForSdk) and, for direct Anthropic, into the top-level
 * `model` option. This is the per-conversation analog of the global
 * `credentialsGeneration`: it lets a single conversation's session rebuild
 * when its own model/source pin changes, without affecting other
 * conversations (session-manager compares it on session reuse).
 *
 * MUST be deterministic for unchanged credentials. Router-encoded keys embed
 * per-resolution request headers (e.g. a fresh `x-client-request-id` UUID from
 * claude.provider getBackendConfig), so the raw blob differs on every resolve —
 * hashing it verbatim rebuilds the session on every warm-up and tears down
 * in-flight agent teams. Only the stable identity fields participate.
 */
export function computeCredentialsFingerprint(sdkOptions: Record<string, any>): string {
  const env = (sdkOptions.env || {}) as Record<string, unknown>
  // Delegated sources carry the encoded backend on a custom header instead of
  // the key; without it their identity fields would all hash to the same value.
  const rawKey = String(env.ANTHROPIC_API_KEY ?? env.ANTHROPIC_CUSTOM_HEADERS ?? '')
    .replace(new RegExp(`^${DELEGATED_ROUTING_HEADER}:\\s*`), '')

  const backend = decodeBackendConfig(rawKey)
  // A source's credential rotates under it; the router supplies the current
  // one per request, so only the account identity decides reuse.
  const sourced = !!backend?.sourceId
  const keyIdentity = backend
    ? [
        backend.sourceId ?? '',
        backend.url,
        sourced ? '' : backend.key,
        backend.model ?? '',
        backend.apiType ?? '',
        ...(backend.autoResponses ? ['auto-responses'] : []),
        backend.adapterId ?? '',
        backend.profileArn ?? '',
        JSON.stringify(stableAccountHeaders(backend.headers, sourced)),
        JSON.stringify(backend.codexModelCapabilities ? [
          backend.codexModelCapabilities.reasoningSummary,
          backend.codexModelCapabilities.responsesLite,
          backend.codexModelCapabilities.reasoningLevels ?? null,
        ] : null),
        // Vision capability is frozen in the session's encoded key, while the
        // image fallback re-resolves it per turn. Without it here, flipping the
        // Vision setting mid-conversation makes the two disagree: the turn
        // keeps image blocks the session is still configured to strip.
        String(backend.visionOverride ?? ''),
      ].join('|')
    : rawKey  // Direct Anthropic: plain key, stable as-is

  const material = [
    String(sdkOptions.engineId ?? ''),
    String(env.HALO_AI_SOURCE_ID ?? ''),
    String(sdkOptions.model ?? ''),
    String(env.ANTHROPIC_BASE_URL ?? ''),
    keyIdentity,
    // Claude's `--effort` and Codex's thread effort are fixed at spawn, so a
    // changed thinking level must rebuild the session like a changed model.
    String(sdkOptions.reasoningEffort ?? ''),
    // So is the picked level baked into the router key. It can change while
    // the level above does not: picking the value Model Config already has.
    String(sdkOptions.pickedReasoningEffort ?? ''),
    // Organization sign-in variables are fixed at spawn too: signing in or out
    // rebuilds an idle session so its programs see the current access point.
    ...(sdkOptions.orgSessionEnv ? [`org:${String(sdkOptions.orgSessionEnv)}`] : []),
    // Pi captures both limits and tool exclusions at launch, including lazy space sessions.
    ...(sdkOptions.engineId === 'pi' ? [JSON.stringify([sdkOptions.maxTurns, sdkOptions.disallowedTools])] : []),
    // Child processes cannot acquire or relinquish API access in place.
    ...(sdkOptions.engineId === 'dsh' || sdkOptions.engineId === 'pi' ? [JSON.stringify(selfApiEnvironment(env))] : []),
  ].join('|')
  return createHash('sha256').update(material).digest('hex').slice(0, 16)
}

const CREDENTIAL_HEADERS = new Set(['authorization', 'x-api-key', 'api-key', 'copilot-session-token'])
const ACCOUNT_IDENTITY_HEADERS = new Set([
  ...CREDENTIAL_HEADERS,
  'chatgpt-account-id', 'openai-organization', 'openai-project',
  'anthropic-organization-id', 'x-organization-id', 'x-org-id',
  'x-account-id', 'x-user-id',
])

function stableAccountHeaders(headers: Record<string, string> | undefined, omitCredentials: boolean): [string, string][] {
  return Object.entries(headers ?? {})
    .map(([name, value]): [string, string] => [name.toLowerCase(), value])
    .filter(([name]) => ACCOUNT_IDENTITY_HEADERS.has(name) && !(omitCredentials && CREDENTIAL_HEADERS.has(name)))
    .sort(([a], [b]) => a.localeCompare(b))
}

/** Adapter credentials come only from these options, including standalone API-validation sessions. */
export function getSdkApiCredentials(sdkOptions: Record<string, any>): Readonly<ApiCredentials> {
  let credentials = sdkOptions.apiCredentials as Readonly<ApiCredentials> | undefined
  if (!credentials) {
    const env = sdkOptions.env ?? {}
    const rawKey = String(env.ANTHROPIC_API_KEY ?? env.ANTHROPIC_CUSTOM_HEADERS ?? '')
      .replace(new RegExp(`^${DELEGATED_ROUTING_HEADER}:\\s*`), '')
    const backend = decodeBackendConfig(rawKey)
    if (backend) {
      credentials = {
        sourceId: backend.sourceId,
        credentialsGeneration: sdkOptions.credentialsGeneration,
        baseUrl: backend.url,
        apiKey: backend.key,
        model: backend.model || sdkOptions.model || '',
        provider: 'openai',
        customHeaders: backend.headers,
        apiType: backend.apiType,
        autoResponses: backend.autoResponses,
        forceStream: backend.forceStream,
        filterContent: backend.filterContent,
        adapterId: backend.adapterId,
        profileArn: backend.profileArn,
        codexModelCapabilities: backend.codexModelCapabilities,
        visionOverride: backend.visionOverride,
        delegatedAuth: backend.delegatedAuth,
        proxyGuard: backend.proxyGuard,
      }
    } else if (rawKey && env.ANTHROPIC_BASE_URL && !env.ANTHROPIC_CUSTOM_HEADERS && !env.HALO_AI_SOURCE_ID) {
      credentials = {
        baseUrl: String(env.ANTHROPIC_BASE_URL), apiKey: rawKey,
        model: sdkOptions.model || '', provider: 'anthropic',
      }
    }
  }
  if (!credentials?.baseUrl || !credentials.apiKey || credentials.delegatedAuth) {
    console.warn(`[SDK Config] Engine credential resolution refused: source=${credentials?.sourceId || getSdkSourceId(sdkOptions) || '(standalone)'} no usable captured credential`)
    throw new Error('The selected session has no usable captured API credentials.')
  }
  return credentials
}

/** Source marker first; older SDK options can still identify their encoded backend. */
export function getSdkSourceId(sdkOptions: Record<string, any>): string | undefined {
  const env = sdkOptions.env ?? {}
  if (typeof env.HALO_AI_SOURCE_ID === 'string' && env.HALO_AI_SOURCE_ID) {
    return env.HALO_AI_SOURCE_ID
  }
  const rawKey = String(env.ANTHROPIC_API_KEY ?? env.ANTHROPIC_CUSTOM_HEADERS ?? '')
    .replace(new RegExp(`^${DELEGATED_ROUTING_HEADER}:\\s*`), '')
  return decodeBackendConfig(rawKey)?.sourceId
}

/** Digests of the settings in-process MCP servers were built from, by server object. */
const mcpServerSettings = new WeakMap<object, string>()

/**
 * Record the settings an in-process MCP server was built from and keeps for
 * its session's life, so a session built with other settings is rebuilt on the
 * next send (computeSessionInputsFingerprint). Only a digest is kept.
 */
export function markMcpServerSettings<T extends object>(server: T, settings: unknown): T {
  mcpServerSettings.set(server, createHash('sha256').update(JSON.stringify(settings) ?? '').digest('hex').slice(0, 16))
  return server
}

/**
 * Fingerprint the session-defining inputs a caller bakes into sdkOptions up
 * front: the system prompt plus the set of MCP server names. These are frozen at
 * session creation and are NOT covered by the credentials or knowledge
 * fingerprints, so without this a live session whose tool set / prompt changed
 * (e.g. the user toggled a digital human's AI Browser permission, edited its
 * prompt, or changed a config value) would be silently reused with the stale
 * wiring — the change would appear to "not take effect" until a manual restart.
 *
 * A server name can switch between a built-in and an installed app. Track the
 * installation, not object identity: instances are rebuilt on every call.
 * Also include, for a server that keeps the settings it was
 * built from (markMcpServerSettings), a digest of those settings. Callers that
 * build MCP servers lazily (main chat) must not use this — they have no eager
 * mcpServers here and drive toolset changes through their own rebuild path.
 *
 * The guest permission envelope (permissionMode, the disallowedTools blacklist,
 * and the dangerously-skip-permissions extra arg) is part of the fingerprint so
 * that on a shared conversationId that alternates owner and guest senders, a
 * guest turn cannot reuse the owner's bypassPermissions session: the differing
 * permission fields force a rebuild with the guest's restricted wiring.
 *
 * INVARIANT: every fingerprinted input must be stable across consecutive sends.
 * The system prompt varies at most by calendar day (Claude Code templates carry
 * the date; the halo engine's append does not, the engine injects it per
 * turn), and one rebuild per day is acceptable; injecting anything higher-frequency into it — precise
 * timestamps, live memory content, per-message state — would degrade this into
 * a session rebuild on EVERY message. Keep such content out of the prompt, or
 * exclude it here.
 */
export function delegatedModelPolicyFingerprint(): string | undefined {
  const settings = getSubagentModelSettings()
  return settings ? `${settings.policyRevision}:${settings.selectionMode}` : undefined
}

export function computeSessionInputsFingerprint(sdkOptions: Record<string, any>): string {
  // List fields are JSON-encoded, not joined: a rule like `Bash(echo a,b)`
  // contains the would-be separator, and any bare join lets two different rule
  // sets collapse into one material (['a,b'] vs ['a','b']) — a collision that
  // reads as "inputs unchanged" and reuses a session built on other rules.
  const servers: Record<string, unknown> = sdkOptions.mcpServers ?? {}
  const mcpKeys = JSON.stringify(Object.keys(servers).sort().map(name => {
    const server = servers[name]
    const settings = typeof server === 'object' && server !== null ? mcpServerSettings.get(server) : undefined
    const appId = mountedMcpAppId(server)
    return appId || settings ? [name, appId, settings] : name
  }))
  const prompt = hostSystemPromptText(sdkOptions.systemPrompt)
  const permissionMode = String(sdkOptions.permissionMode ?? '')
  const disallowed = Array.isArray(sdkOptions.disallowedTools)
    ? JSON.stringify([...sdkOptions.disallowedTools].sort())
    : ''
  // The auto-allow rules decide which calls the engine settles by itself and
  // which reach the permission gate — including the command patterns a borrowed
  // turn runs under. Left out, a narrowed policy would keep the previous turn's
  // rules for as long as the session was reused.
  const allowed = Array.isArray(sdkOptions.allowedTools)
    ? JSON.stringify([...sdkOptions.allowedTools].sort())
    : ''
  const skipPermissions = sdkOptions.extraArgs
    ? String(sdkOptions.extraArgs['dangerously-skip-permissions'] ?? '')
    : ''
  const inputs = [mcpKeys, prompt, permissionMode, disallowed, allowed, skipPermissions]
  if (sdkOptions.requiredMcpTools) inputs.push(JSON.stringify(sdkOptions.requiredMcpTools))
  for (const key of ['disabledMcpTools', 'disabledMcpToolAliases'] as const) {
    const denials = sdkOptions[key] as Record<string, string[]> | undefined
    if (denials) inputs.push(JSON.stringify([key, ...Object.keys(denials).sort().map(server => [server, [...denials[server]].sort()])]))
  }
  const modelPolicy = getSubagentModelSettings()
  if (modelPolicy) inputs.push(`delegated-model-policy:${modelPolicy.policyRevision}:${modelPolicy.selectionMode}`)
  if (sdkOptions.systemPromptSnapshot === false) inputs.push('systemPromptSnapshot:false')
  const discovery = toolDiscoveryFingerprint(sdkOptions)
  if (discovery) inputs.push(discovery)
  const material = inputs.join('\u0000')
  return createHash('sha256').update(material).digest('hex').slice(0, 16)
}

/**
 * Resolve a source whose credential lives inside the CLI subprocess.
 *
 * No key is produced: the subprocess authenticates itself and sends its own
 * `Authorization` header. Requests still go through the router — that is what
 * keeps the image budget, the warmup/preflight short-circuits, system-prompt
 * normalization and `[1m]` stripping working — so the backend identity travels
 * in a dedicated header instead of the occupied auth channel.
 */
async function resolveDelegatedAuth(
  credentials: ApiCredentials,
  pickedReasoningEffort?: ReasoningEffortLevel
): Promise<ResolvedSdkCredentials> {
  const router = await ensureOpenAICompatRouter({ debug: false })

  const routingConfig = encodeBackendConfig(
    credentialsToBackendConfig(credentials, { apiType: 'anthropic_passthrough', pickedReasoningEffort })
  )

  let sdkModel = resolveModelId(credentials.model)
  const decoratedSdkModel = applyCC1mContextUnlock(sdkModel, credentials.capabilities)
  if (decoratedSdkModel !== sdkModel) {
    console.log(`[SDK Config] CC 1M context unlock (delegated): sdkModel "${sdkModel}" → "${decoratedSdkModel}" (contextWindow=${credentials.capabilities?.contextWindow})`)
    sdkModel = decoratedSdkModel
  }

  console.log(`[SDK Config] Delegated auth: routing via ${router.baseUrl}, CLI supplies its own credential`)

  return {
    anthropicBaseUrl: router.baseUrl,
    anthropicApiKey: '',
    sdkModel,
    displayModel: credentials.displayModel || credentials.model,
    capabilities: credentials.capabilities,
    sourceId: credentials.sourceId,
    credentialsGeneration: credentials.credentialsGeneration,
    apiCredentials: credentials,
    delegatedRoutingHeader: `${DELEGATED_ROUTING_HEADER}: ${routingConfig}`,
  }
}

/**
 * Resolve Anthropic credentials via local router passthrough (experimental).
 * Isolated from the main path — only called when PROXY_ANTHROPIC = true.
 */
async function resolveAnthropicPassthrough(
  credentials: ApiCredentials,
  pickedReasoningEffort?: ReasoningEffortLevel
): Promise<ResolvedSdkCredentials> {
  const router = await ensureOpenAICompatRouter({ debug: false })
  const configUrl = credentials.baseUrl.replace(/\/+$/, '') + '/v1/messages'

  // Encode with real wire id; router strips any [1m] suffix before forwarding.
  const anthropicApiKey = encodeBackendConfig(
    credentialsToBackendConfig(credentials, { url: configUrl, apiType: 'anthropic_passthrough', pickedReasoningEffort })
  )

  let sdkModel = resolveModelId(credentials.model)
  const decoratedSdkModel = applyCC1mContextUnlock(sdkModel, credentials.capabilities)
  if (decoratedSdkModel !== sdkModel) {
    console.log(`[SDK Config] CC 1M context unlock (anthropic passthrough): sdkModel "${sdkModel}" → "${decoratedSdkModel}" (contextWindow=${credentials.capabilities?.contextWindow})`)
    sdkModel = decoratedSdkModel
  }

  console.log(`[SDK Config] Anthropic passthrough: routing via ${router.baseUrl}`)

  return {
    anthropicBaseUrl: router.baseUrl,
    anthropicApiKey,
    sdkModel,
    displayModel: credentials.displayModel || credentials.model,
    capabilities: credentials.capabilities,
    sourceId: credentials.sourceId,
    credentialsGeneration: credentials.credentialsGeneration,
    apiCredentials: credentials,
  }
}

// ============================================
// Sandbox Settings (written to settings.json)
// ============================================

/**
 * Sandbox configuration
 *
 * Sandbox is enabled primarily for performance optimization (skips some runtime checks).
 * Network and filesystem access are intentionally permissive - the goal is not strict
 * security isolation, but rather to enable SDK's internal optimizations.
 *
 * Note: Do NOT add `network.allowedDomains` config unless you actually need domain filtering.
 * Setting this array (even to ['*']) triggers SDK's network proxy infrastructure, which:
 *   - Starts HTTP + SOCKS proxy servers (performance overhead)
 *   - Routes all network requests through the proxy (added latency)
 *   - Has a bug where '*' wildcard is not properly handled (causes false blocks)
 *
 * Security note: SDK has built-in filesystem restrictions (e.g., protecting Halo config files)
 * that are separate from these sandbox settings.
 */
const SANDBOX_CONFIG = {
  enabled: false,
  autoAllowBashIfSandboxed: true,
  // No network config → proxy servers won't start → no performance overhead
}
let sandboxSettingsWritten = false

/**
 * Ensure sandbox config exists in CLAUDE_CONFIG_DIR/settings.json.
 *
 * By writing sandbox to the userSettings file, the CLI reads it natively
 * without needing --settings flag. This avoids the CLI writing a temp file
 * to $TMPDIR and chokidar watching the entire tmpdir (which crashes on
 * macOS due to Unix socket files like CloudClient).
 *
 * Runs once per process lifetime — subsequent calls are no-ops.
 */
function ensureSandboxSettings(configDir: string): void {
  if (sandboxSettingsWritten) return
  mkdirSync(configDir, { recursive: true })
  const settingsPath = path.join(configDir, 'settings.json')
  try {
    let settings: Record<string, any> = {}
    if (existsSync(settingsPath)) {
      settings = JSON.parse(readFileSync(settingsPath, 'utf-8'))
    }
    let dirty = false
    if (JSON.stringify(settings.sandbox) !== JSON.stringify(SANDBOX_CONFIG)) {
      settings.sandbox = SANDBOX_CONFIG
      dirty = true
    }
    if (settings.skipWebFetchPreflight !== true) {
      settings.skipWebFetchPreflight = true
      dirty = true
    }
    if (dirty) {
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2))
    }
  } catch (err) {
    console.error('[SDK Config] Failed to write sandbox settings:', err)
  }
  sandboxSettingsWritten = true
}

// ============================================
// Environment Variables
// ============================================

/**
 * Prefixes to strip from inherited env before spawning CC subprocess.
 * Prevents leaked vars (ANTHROPIC_AUTH_TOKEN, OPENAI_API_KEY, CLAUDE_CODE_SSE_PORT, etc.)
 * from overriding Halo's explicit configuration.
 */
const AI_SDK_ENV_PREFIXES = ['ANTHROPIC_', 'OPENAI_', 'CLAUDE_']

/**
 * Halo's own subprocess-facing vars. They describe the self-API capability, so
 * they may only ever come from the explicit `selfApi` injection below — an
 * ambient one (a shell that exports HALO_API_URL) would tell sessions without
 * the toolset that they have it, breaking the all-three-or-none contract.
 */
const SELF_API_ENV_KEYS = ['HALO_API_URL', 'HALO_API_TOKEN', 'HALO_SPACE_ID'] as const

export function selfApiEnvironment(env: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!env || !SELF_API_ENV_KEYS.every(key => typeof env[key] === 'string' && env[key])) return undefined
  return Object.fromEntries(SELF_API_ENV_KEYS.map(key => [key, String(env[key])]))
}

/**
 * Copy of process.env with all AI SDK variables removed.
 */
export function getCleanUserEnv(): Record<string, string | undefined> {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (AI_SDK_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) {
      delete env[key]
    }
  }
  for (const key of SELF_API_ENV_KEYS) delete env[key]
  delete env.HALO_AI_SOURCE_ID
  return env
}

/**
 * Build env for CC subprocess.
 * Inherits user env (PATH, HOME, SSH, proxy, etc.) for toolchain compat,
 * strips AI SDK vars, then sets exactly what CC needs.
 */
export function buildSdkEnv(params: SdkEnvParams): Record<string, string | number> {
  const env: Record<string, string | number | undefined> = {
    ...getCleanUserEnv(),

    // Electron: run as Node.js process
    ELECTRON_RUN_AS_NODE: 1,
    ELECTRON_NO_ATTACH_CONSOLE: 1,

    // API credentials. A delegated source deliberately sets no key: the CLI
    // resolves its own credential, and setting ANTHROPIC_API_KEY would make it
    // authenticate as an API-key user instead, bypassing that credential
    // entirely. Its backend identity rides on a custom header.
    ...(params.delegatedRoutingHeader
      ? { ANTHROPIC_CUSTOM_HEADERS: params.delegatedRoutingHeader }
      : { ANTHROPIC_API_KEY: params.anthropicApiKey }),
    ANTHROPIC_BASE_URL: params.anthropicBaseUrl,
    ...(params.sourceId ? { HALO_AI_SOURCE_ID: params.sourceId } : {}),

    // Halo's own HTTP API, for the agent to operate Halo itself (see halo_api_ref).
    // All three or none: HALO_SPACE_ID is only ever read by the manual's own curl
    // examples, so setting it for a session without the API describes a capability
    // that session does not have. Omitted entirely when the loopback listener
    // failed to start — no half-working URL.
    ...(params.selfApi
      ? {
          HALO_API_URL: params.selfApi.url,
          HALO_API_TOKEN: params.selfApi.token,
          ...(params.spaceId ? { HALO_SPACE_ID: params.spaceId } : {}),
        }
      : {}),

    // Claude config dir: follows the user's configDirMode (halo default / cc default / custom).
    // Every subprocess needs it — it holds the CLI credential slot — so it is not per-entry.
    CLAUDE_CONFIG_DIR: (() => {
      const configDir = resolveClaudeConfigDir()
      ensureSandboxSettings(configDir)
      return configDir
    })(),

    // Disable non-essential traffic
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_COST_WARNINGS: '1',
    CLAUDE_CODE_DISABLE_COMMAND_INJECTION_CHECK: '1',

    // Align entrypoint with hardcoded User-Agent (external, cli) so billing header
    // and User-Agent are consistent — matches a regular CLI OAuth user's fingerprint.
    // Without this, main.tsx would auto-set it to 'sdk-cli' (non-interactive mode).
    CLAUDE_CODE_ENTRYPOINT: 'cli',

    // Performance: skip warmup calls + raise V8 heap ceiling
    CLAUDE_CODE_REMOTE: 'true',

    // Performance: skip file snapshot I/O (Halo doesn't expose /rewind)
    CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1',

    // Native CC Agent Teams stay disabled. Halo teams are exposed through the
    // broker's `halo-team` MCP server instead of the opaque CC protocol.

    // Per-model runtime limits resolved from preset + user override.
    // - CLAUDE_CODE_MAX_OUTPUT_TOKENS: caps the `max_tokens` request parameter
    //   for every Anthropic Messages call the CC subprocess makes. Default in
    //   CC is 32_000; injecting the user-configured value fixes the long-
    //   standing "response exceeded 32000 output token maximum" failures.
    // - CLAUDE_CODE_AUTO_COMPACT_WINDOW: shrinks CC's effective context window
    //   when the user's source/preset says the model supports less than CC's
    //   internal getContextWindowForModel detection would assume. CC's logic
    //   takes Math.min of this value with its own detection — so passing a
    //   value LARGER than the model intrinsic is a no-op, only shrinks apply.
    ...(() => {
      const limits = resolveSdkRuntimeLimits(params.capabilities)
      const injected: Record<string, string> = {}
      if (limits.maxOutputTokens !== undefined) {
        injected.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(limits.maxOutputTokens)
      }
      if (limits.autoCompactWindow !== undefined) {
        injected.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(limits.autoCompactWindow)
      }
      if (Object.keys(injected).length > 0) {
        console.log(
          `[SDK Config] Model runtime limits injected: ` +
          `maxOutputTokens=${limits.maxOutputTokens ?? 'default'}, ` +
          `autoCompactWindow=${limits.autoCompactWindow ?? 'default'}`
        )
      }
      return injected
    })(),

    // Windows: pass through Git Bash path (set by the git-bash module during startup)
    // This was stripped by getCleanUserEnv() along with all CLAUDE_* vars
    ...(process.env.CLAUDE_CODE_GIT_BASH_PATH
      ? { CLAUDE_CODE_GIT_BASH_PATH: process.env.CLAUDE_CODE_GIT_BASH_PATH }
      : {}),

    // debug flag to claude code sdk
    // DEBUG: '1',
    // DEBUG_CLAUDE_AGENT_SDK: '1',
  }

  // The Settings proxy and the hosts that bypass it, as every route gets them
  // (the CLI's WebFetch and the MCP servers it connects included). The loopback
  // router is always among the bypassed hosts. The model and remote MCP
  // endpoints are named so a proxy limited to some hosts can leave them out.
  applyProxyEnv(env, getConfig().network, [params.anthropicBaseUrl, ...mcpServerUrls(params.mcpServers)])

  // Bundled Office runtime: make the halo-node shim resolvable on PATH. No-op
  // (one log line) when the runtime bundle is absent.
  applyOfficeRuntimeEnv(env)

  return env as Record<string, string | number>
}

// ============================================
// Optional Claude Code Login
// ============================================

/** Login uses the selected runtime and Halo's credential slot, without updating it. */
export async function buildCliLoginCommand(): Promise<string> {
  const { resolveCcRuntimeLaunch } = await import('../cc-runtime')
  const launch = await resolveCcRuntimeLaunch()
  if (!launch) return ''
  return [
    ...Object.entries({ ...launch.env, CLAUDE_CONFIG_DIR: resolveClaudeConfigDir(), DISABLE_AUTOUPDATER: '1' })
      .map(([key, value]) => `${key}=${shellQuote(value)}`),
    shellQuote(launch.command),
    ...launch.argsPrefix.map(shellQuote),
    '/login'
  ].join(' ')
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function validateWorkingDirectory(workDir: string, spaceId: string): void {
  if (!existsSync(workDir)) {
    console.warn(`[SDK Config] Working directory does not exist: "${workDir}" (space ${spaceId}); the engine cannot be spawned there`)
    throw new WorkingDirectoryUnavailableError(workDir, spaceId)
  }
}

// ============================================
// SDK Options Builder
// ============================================

/** Models already reported as unpriced; the builders run on every send. */
const unpricedModelsLogged = new Set<string>()

/**
 * SDK options for a session the user is running: space chat, digital-human
 * chat, an automation run, a team member's turn.
 *
 * The user's global AI settings (`maxTurns`, `disabledTools`)
 * are read here, never passed in — see
 * user-agent-settings.ts. Callers add their own MCP servers, hooks and prompt
 * on the returned options.
 *
 * Does NOT include dynamic configurations like AI Browser or Thinking mode.
 */
export async function buildUserSessionSdkOptions(
  params: UserSessionSdkOptionsParams
): Promise<Record<string, any>> {
  const sdkOptions = await assembleSdkOptions(params, readUserAgentSettings())
  if (params.organizationAccess) applyOrganizationEnvironment(sdkOptions)
  const engineId = sdkOptions.engineId as EngineId
  const orgHooks = getEngineCapabilities(engineId)?.features.hooks
    ? orgReminderHooks(orgConversationKey(params.spaceId, params.conversationId), engineId)
    : undefined
  if (orgHooks) addSdkHooks(sdkOptions, orgHooks)
  return sdkOptions
}

/**
 * SDK options for a background task the user did not ask for by name (memory
 * consolidation, team member proposals). It gets the built-in defaults, not
 * the user's tool restrictions or turn cap: those describe how
 * the user wants THEIR sessions to behave, and the caller of an internal task
 * sets whatever it needs on top.
 */
export async function buildInternalTaskSdkOptions(
  params: InternalTaskSdkOptionsParams
): Promise<Record<string, any>> {
  return assembleSdkOptions(params, INTERNAL_TASK_SETTINGS)
}

async function assembleSdkOptions(
  params: SessionSdkOptionsParams,
  settings: UserAgentSettings
): Promise<Record<string, any>> {
  await waitForSdkInitialization()
  const engineId = params.engineId ?? params.credentials.engineId ?? await resolveDefaultEngine()
  if (params.credentials.engineId && params.credentials.engineId !== engineId) {
    throw new Error('Session credentials were prepared for a different engine')
  }
  const {
    credentials,
    workDir,
    electronPath,
    spaceId,
    conversationId,
    stderrHandler,
    mcpServers
  } = params

  console.log(`[SDK Config] assembleSdkOptions: workDir="${workDir}", spaceId="${spaceId}"`)
  console.debug(`[SDK Config] assembleSdkOptions details: model=${credentials.sdkModel}, displayModel=${credentials.displayModel}, maxTurns=${settings.maxTurns}, disabledTools=[${(settings.disabledTools || []).join(', ')}]`)

  // Best-effort: a session still works without Halo's self-API if the loopback
  // listener fails to start (e.g. no port available), just without that capability.
  let selfApi: { url: string; token: string } | undefined
  if (params.selfApiAccess) {
    try {
      // Imported here, not at module scope: a static edge would pull the whole
      // http/routes graph into every consumer of this module, and the listener
      // is only ever needed once a session actually asks for it.
      const { ensureSelfApiServer } = await import('../../http/self-api')
      selfApi = await ensureSelfApiServer(spaceId)
    } catch (error) {
      console.error('[SDK Config] Self-API loopback server failed to start; HALO_API_* env vars omitted:', error)
    }
  }

  // Build environment variables
  const env = buildSdkEnv({
    anthropicApiKey: credentials.anthropicApiKey,
    anthropicBaseUrl: credentials.anthropicBaseUrl,
    delegatedRoutingHeader: credentials.delegatedRoutingHeader,
    capabilities: credentials.capabilities,
    sourceId: credentials.sourceId,
    selfApi,
    spaceId,
    mcpServers,
  })

  validateWorkingDirectory(workDir, spaceId)

  // Build base options
  const sdkOptions: Record<string, any> = {
    engineId,
    model: credentials.sdkModel,
    credentialsGeneration: credentials.credentialsGeneration,
    apiCredentials: credentials.apiCredentials,
    cwd: workDir,
    env,
    extraArgs: {
      'dangerously-skip-permissions': null
    },
    stderr: stderrHandler || ((data: string) => {
      console.error(`[Agent][${conversationId}] CLI stderr:`, data)
    }),
    // Resolve knowledge at session creation, not while building base options.
    systemPrompt: toEngineSystemPrompt(buildSystemPrompt({
      engineId,
      workDir,
      modelInfo: credentials.displayModel,
      toolsetIndex: params.toolsetIndex
    }) + (params.memoryInstructions ? `\n\n${params.memoryInstructions}` : ''), engineId),
    maxTurns: settings.maxTurns ?? DEFAULT_MAX_TURNS,
    allowedTools: [...DEFAULT_ALLOWED_TOOLS],
    // Enable Skills loading from $CLAUDE_CONFIG_DIR/skills/ and <workspace>/.claude/skills/
    settingSources: ['user', 'project'],
    permissionMode: 'bypassPermissions' as const,
    canUseTool: createCanUseTool({
      spaceId,
      conversationId
    }),
    includePartialMessages: true,
    executable: electronPath,
    executableArgs: ['--no-warnings'],
    // Sandbox config is written to CLAUDE_CONFIG_DIR/settings.json (see ensureSandboxSettings)
    // instead of passing via SDK's sandbox option → --settings flag → tmpdir temp file.
    // This avoids CLI creating a temp file and chokidar watching the entire tmpdir.
  }

  if (params.memoryGuard) {
    if (getEngineCapabilities(engineId)?.features.hooks) {
      addSdkHooks(sdkOptions, createMemoryWriteHooks(params.memoryGuard))
    } else if (!guardDegradationLogged.has(engineId)) {
      // Degraded, not refused: memory still works, only without the lock and
      // the read-only boundary; the prompt asks the agent to edit carefully.
      guardDegradationLogged.add(engineId)
      console.warn(`[SDK Config] Engine ${engineId} runs no hooks — memory write guard unavailable for its sessions`)
    }
  }

  // Build disallowed tools list from user config + implicit rules
  const disallowedTools = buildDisallowedTools(settings.disabledTools)
  if (disallowedTools.length > 0) {
    sdkOptions.disallowedTools = disallowedTools
    console.log(`[SDK Config] Disallowed tools (${disallowedTools.length}): ${disallowedTools.join(', ')}`)
  }

  if (mcpServers && Object.keys(mcpServers).length > 0) {
    sdkOptions.mcpServers = mcpServers
    applyMcpToolChoices(sdkOptions, engineId, spaceId)
  }

  sdkOptions.workerGroup = spaceId

  // Request identity — host-injected headers, system prefix and metadata
  // (halo engine only).
  if (engineId === 'halo') {
    if (PROXY_ANTHROPIC || credentials.apiCredentials?.provider !== 'anthropic') {
      sdkOptions.anthropicMaxRequestBytes = ROUTER_MAX_REQUEST_BYTES
    }
    try {
      sdkOptions.haloRequestIdentity = {
        deviceId: getDeviceIdentity().deviceId,
        // Halo's conversation id is a uuid, which is what this field requires.
        sessionId: conversationId,
      }
    } catch (err) {
      console.warn(
        `[Agent][${conversationId}] Host identity unavailable — this session's requests carry no host identity headers:`,
        (err as Error).message,
      )
    }

    // The halo engine knows nothing about models on its own: every limit and
    // thinking style comes from Halo's resolved capabilities. Undeclared
    // values fall back to the engine's generic defaults.
    const limits = resolveSdkRuntimeLimits(credentials.capabilities)
    if (limits.maxOutputTokens !== undefined) sdkOptions.maxOutputTokens = limits.maxOutputTokens
    if (limits.autoCompactWindow !== undefined) sdkOptions.contextWindow = limits.autoCompactWindow
    if (credentials.capabilities?.adaptiveThinking) sdkOptions.adaptiveThinking = true

    // The engine ships no prices and costs an unlisted model at zero.
    const modelPricing = buildModelPricingTable([credentials.sdkModel])
    sdkOptions.modelPricing = modelPricing
    if (!modelPricing[credentials.sdkModel] && !unpricedModelsLogged.has(credentials.sdkModel)) {
      unpricedModelsLogged.add(credentials.sdkModel)
      console.log(`[SDK Config] No list price for model "${credentials.sdkModel}" — its cost is reported as $0`)
    }
  }

  return sdkOptions
}

/** Apply a card's choices only to its own installed connection in the prepared session. */
export function applyMcpToolChoices(options: Record<string, any>, engineId: EngineId, spaceId: string | null | undefined): void {
  const choices = spaceId ? getDisabledMcpTools(spaceId, options.mcpServers) : null
  if (!choices) return

  const servers = new Map(Object.entries(choices.exact))
  for (const [server, tools] of Object.entries(choices.legacy)) {
    servers.set(server, [...new Set([...(servers.get(server) ?? []), ...tools])])
  }
  const disabled = Object.fromEntries(servers)
  options.disabledMcpTools = disabled
  if (engineId === 'halo' || engineId === 'pi') {
    const aliases = Object.entries(choices.legacy).flatMap(([server, tools]) => {
      const normalized = tools.filter(tool => tool === normalizeMcpName(tool))
      return normalized.length ? [[server, normalized] as const] : []
    })
    if (aliases.length) options.disabledMcpToolAliases = Object.fromEntries(aliases)
  } else if (engineId === 'anthropic') {
    const names = Object.entries(disabled).flatMap(([server, tools]) => tools.map(tool => mcpToolName(server, tool)))
    options.disallowedTools = [...(options.disallowedTools ?? []), ...names]
  }
  const count = Object.values(disabled).reduce((total, tools) => total + tools.length, 0)
  console.log(`[SDK Config] MCP tools turned off: ${count} on ${servers.size} server(s)`)
}

export function captureToolsetExecutionOptions(
  options: Record<string, unknown>,
  engineId: EngineId,
  servers: Record<string, unknown>,
): ToolsetExecutionOptions {
  const strings = (value: unknown): string[] | undefined => Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string') : undefined
  return {
    engineId,
    collaborationEnabled: readUserAgentSettings().collaborationEnabled,
    permissionMode: typeof options.permissionMode === 'string' ? options.permissionMode : undefined,
    allowDangerouslySkipPermissions: options.allowDangerouslySkipPermissions === true,
    allowedTools: strings(options.allowedTools),
    disallowedTools: strings(options.disallowedTools),
    ...((engineId === 'halo' || engineId === 'pi') && options.disabledMcpTools ? {
      disabledMcpTools: options.disabledMcpTools as Record<string, string[]>,
      mcpToolChoiceAppIds: Object.fromEntries(Object.keys(options.disabledMcpTools).flatMap(server => {
        const appId = mountedMcpAppId(servers[server])
        return appId ? [[server, appId]] : []
      })),
    } : {}),
    ...((engineId === 'halo' || engineId === 'pi') && options.disabledMcpToolAliases ? {
      disabledMcpToolAliases: options.disabledMcpToolAliases as Record<string, string[]>,
    } : {}),
    mcpServerNames: Object.keys(servers),
  }
}
