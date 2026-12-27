/**
 * AI Source Manager (v2)
 *
 * Central manager for all AI source providers.
 * Responsible for:
 * - Provider registration and lifecycle
 * - Configuration management (v2 format with sources array)
 * - Backend config generation for OpenAI compat router
 * - OAuth flow coordination
 *
 * Design Principles:
 * - Single point of access for all AI source operations
 * - Decoupled from specific provider implementations
 * - Dynamic provider loading via auth-loader
 * - Thread-safe singleton pattern
 * - Supports v2 AISourcesConfig format
 */

import { app } from 'electron'
import { seedSubagentModelSettings } from './subagent-models'
import { v4 as uuidv4 } from 'uuid'
import type {
  AISourceProvider,
  OAuthAISourceProvider,
  OrganizationSignInProof,
  ProviderResult
} from '../../../shared/interfaces'
import {
  getCurrentSource,
  getGroupById,
  isOrganizationIssued,
  removeSourceFromGroups,
  createEmptyAISourcesConfig,
  resolveLocalizedText,
  toPublicOAuthStartResult,
  toPublicOAuthCompleteResult,
  type AISourceType,
  type AISourcesConfig,
  type AISource,
  type OAuthSourceConfig,
  type AISourceUser,
  type BackendRequestConfig,
  type DirectCallEndpoint,
  type OAuthStartResult,
  type OAuthCompleteResult,
  type ModelOption,
  type ModelRefreshSummary,
  type ProviderId,
  type AuthQuotaSnapshot,
  DEFAULT_MODEL
} from '../../../shared/types'
import {
  getBuiltinProvider,
  isAnthropicProvider,
  resolveModelVision,
  resolveModelAudioInput,
  CLAUDE_SUBSCRIPTION_MODELS
} from '../../../shared/constants'
import { getConfig, saveConfig, onAiSourcesConfigChange, onApiConfigChange } from '../../foundation/config.service'
import { getCustomProvider } from './providers/custom.provider'
import { getGitHubCopilotProvider } from './providers/github-copilot.provider'
import { getClaudeProvider } from './providers/claude.provider'
import { getZhipuCodingOAuthProvider } from './providers/zhipu-coding-oauth.provider'
import { getChatGPTProvider } from './providers/chatgpt.provider'
import { getCliDelegatedProvider } from './providers/cli-delegated.provider'
import { getEnabledAuthProviderConfigs, loadAuthProvidersAsync } from './auth-loader'
import { loadProductConfig, getOrganizationModelProviderTypes } from '../../foundation/product-config'
import { decryptString } from '../../foundation/secure-storage.service'
import { MASK_SENTINEL } from '../../foundation/config-encryption'
import { normalizeApiUrl, resolveOpenAIWireEndpoint, resetGroupSource, type RequestCredentials } from '../../openai-compat-router'
import { analytics } from '../analytics/analytics.service'
import { AnalyticsEvents } from '../analytics/types'
import { CatalogReadSlots, CatalogSchedule } from './catalog-schedule'
import {
  applyLiveCatalog,
  catalogStamp,
  curatedBuiltinModels,
  endpointVersion,
  presetOf,
  readsLiveCatalog,
  sameEndpoint,
  withBackendMarks,
  withKeyRejected
} from './api-key-catalog'
import { fetchModelList, type FetchedModel } from './model-list'
import { modelListReadFrom, noteModelListRead } from './model-list-reads'
import {
  catalogModel,
  presentationMap,
  recordCatalogChange,
  withLegacyCatalogOverrides,
  withoutServerValues
} from './catalog-models'
import { selectGroup } from './groups'
import type { ModelCapabilityOverride } from '../../../shared/types/model-capabilities'
import { trimPastedValue } from '../../../shared/pasted-value'
import { ModelFetchError } from '../../../shared/model-fetch-error'
import { normalizeApiKey } from '../../../shared/api-key'

/**
 * Extended OAuth provider interface for token management
 */
interface OAuthProviderWithTokenManagement extends OAuthAISourceProvider {
  checkTokenWithConfig?(config: any): { valid: boolean; expiresIn?: number; needsRefresh: boolean }
  refreshTokenWithConfig?(config: any): Promise<ProviderResult<{
    accessToken: string
    refreshToken: string
    expiresAt: number
    apiUrl?: string
    profileArn?: string
  }>>
}

interface OAuthLoginAccount {
  key: string
  label: string
  id: string
}

interface OAuthLoginPayload extends OAuthCompleteResult {
  _tokenData?: { accessToken?: string; refreshToken?: string; expiresAt?: number; uid?: string }
  _accounts?: OAuthLoginAccount[]
  _availableModels?: string[]
  _modelNames?: Record<string, string>
  _modelCapabilities?: Record<string, ModelOption['capabilities']>
  _modelVision?: Record<string, boolean>
  _modelAudioInput?: Record<string, boolean>
  _modelOverrides?: Record<string, ModelCapabilityOverride>
  _modelPresentation?: Record<string, unknown>
  _modelCatalogCache?: AISource['modelCatalogCache']
  _defaultModel?: string
  _catalogDegraded?: boolean
  _apiUrl?: string
  _accountId?: string
  _profileArn?: string
}

/** `refused`: an API-key account's endpoint refused it; asking again is worth it only after the fresh window. */
type CatalogRefreshResult = ProviderResult<{ degraded: boolean; refused?: boolean }>

interface ManagedCatalogRefresh {
  source: AISource
  promise: Promise<CatalogRefreshResult>
}

/**
 * One pending authorization per provider. A newer start supersedes it; the slot
 * stays mapped to the newest login while older ones drain.
 */
interface ManagedOAuthLogin {
  loginId: string
  sourceId?: string
  target?: AISource
  context?: OAuthStartResult
  startPromise?: Promise<ProviderResult<OAuthStartResult>>
  completionPromise?: Promise<ProviderResult<OAuthCompleteResult>>
  cancellation?: Promise<void>
  cancelled: boolean
  expiresAt: number
  timer?: ReturnType<typeof setTimeout>
}

const OAUTH_LOGIN_TIMEOUT_MS = 10 * 60 * 1000
/** Providers renew a token minutes before it expires, so a minute-old answer is still current. */
const REQUEST_CREDENTIAL_RECHECK_MS = 60_000
/** An organization token closer than this to expiry is exchanged again before use. */
const ORGANIZATION_RENEW_MARGIN_MS = 5 * 60_000
/** A background model-list read gives up sooner than a form's, so unreachable gateways pass quickly. */
const MODEL_LIST_TIMEOUT_MS = 10_000
const ACCOUNT_REMOVED_ERROR = 'This account was removed. The next message runs on the current account.'
const MEMBER_REMOVED_ERROR = 'This account was removed.'
/** Models of groups, at most `MAX_GROUP_MEMBERS` per group; the oldest answers go first. */
const MAX_MEMBER_BACKENDS = 128
/** Upper bound on waiting for a superseded login whose provider work cannot be interrupted. */
const OAUTH_SUPERSEDE_DRAIN_MS = 15_000

/** Token and account identity change on every login and refresh, so they version a source's credential. */
function sameCredentials(current: AISource | null | undefined, captured: AISource): boolean {
  return !!current && current.accessToken === captured.accessToken &&
    current.refreshToken === captured.refreshToken && current.user?.uid === captured.user?.uid
}

/** An API-key account is the same one while it reaches the same endpoint with the same key. */
function sameAccount(current: AISource | null | undefined, captured: AISource): boolean {
  return sameCredentials(current, captured) && (captured.authType !== 'api-key' || sameEndpoint(current!, captured))
}

/** What a catalog refresh can change that people or sessions see; fetch timestamps excluded. */
function catalogFingerprint(source: AISource): string {
  return JSON.stringify([
    source.availableModels, source.model, source.modelOverrides ?? null, source.modelCatalogCache?.entries ?? null
  ])
}

/** Multi-account providers list every authorized account; the others authorize exactly one. */
function loginAccounts(data: OAuthLoginPayload): OAuthLoginAccount[] {
  if (data._accounts?.length) return data._accounts
  return [{
    key: data._tokenData?.accessToken || '',
    id: data._tokenData?.uid || data.user?.uid || '',
    label: data.user?.name || ''
  }]
}

function findOrganizationSource(sources: AISource[], providerType: ProviderId): AISource | undefined {
  return sources.find(source => source.provider === providerType && source.managedBy === 'organization')
}

/**
 * The sources an organization account of a type merges into one: its own and
 * every personal account of the type, so no other account of the type stays.
 */
function organizationTypeSources(sources: AISource[], providerType: ProviderId): AISource[] {
  return sources.filter(source => source.provider === providerType && source.authType === 'oauth' &&
    (!source.managedBy || source.managedBy === 'organization'))
}

/**
 * The one of those a sign-in of the organization account lands on, keeping its
 * id so whatever used it follows. A personal account goes first, since it is
 * the one used longest: the login's target, else the selected personal account,
 * else the signed-in person's, else the first, else the organization's own.
 * The others retire.
 */
function organizationSlot(
  sources: AISource[],
  providerType: ProviderId,
  prefer: { targetId?: string; currentId?: string | null; uids: ReadonlySet<string> }
): { slot?: AISource; retired: AISource[] } {
  const candidates = organizationTypeSources(sources, providerType)
  const personal = candidates.filter(source => !source.managedBy)
  const slot = candidates.find(source => source.id === prefer.targetId) ??
    personal.find(source => source.id === prefer.currentId) ??
    personal.find(source => !!source.user?.uid && prefer.uids.has(source.user.uid)) ??
    personal[0] ??
    candidates[0]
  return { slot, retired: candidates.filter(source => source !== slot) }
}

/**
 * Get display name for a provider type from product.json config
 */
function getProviderDisplayName(providerType: ProviderId): string {
  const config = loadProductConfig()
  const provider = config.authProviders.find(p => p.type === providerType)
  if (provider?.displayName) return resolveLocalizedText(provider.displayName, app.getLocale())
  return providerType
}

/**
 * AISourceManager - Singleton manager for AI sources
 */
class AISourceManager {
  private providers: Map<AISourceType, AISourceProvider> = new Map()
  private initialized = false
  private initPromise: Promise<void> | null = null
  private logins = new Map<ProviderId, ManagedOAuthLogin>()
  private tokenRefreshes = new Map<string, { source: AISource; model: string; promise: Promise<ProviderResult<void>> }>()
  private organizationProof?: (providerType: ProviderId) => Promise<OrganizationSignInProof | undefined>
  private organizationName?: () => string | undefined
  private organizationSignIns = new Map<ProviderId, { task: Promise<ProviderResult<void>>; epoch: number }>()
  /** Bumped by every organization sign-out, so an exchange it overtook is dropped. */
  private organizationEpoch = 0
  private catalogRefreshes = new Map<string, ManagedCatalogRefresh>()
  private readonly catalogSchedule = new CatalogSchedule()
  /** The reads in flight at once, shared by every batch. */
  private readonly catalogSlots = new CatalogReadSlots()
  /** The failure last logged per API-key account, so a repeating one is logged once. */
  private modelListFailures = new Map<string, string>()
  private savedSources: AISourcesConfig
  private readonly accountGenerations = new Map<string, number>()
  private nextAccountGeneration = 0
  /** Keyed by source and model; see resolveRequestCredentials. */
  private requestCredentials = new Map<string, { sourceId: string; credentials: RequestCredentials | null; checkedAt: number }>()
  /** What a group's member was last asked with, kept for the same minute as `requestCredentials`. */
  private memberBackends = new Map<string, { sourceId: string; backend: BackendRequestConfig; checkedAt: number }>()

  constructor() {
    // Register built-in providers immediately
    this.registerProvider(getCustomProvider())
    this.registerProvider(getGitHubCopilotProvider())
    this.registerProvider(getClaudeProvider())
    this.registerProvider(getZhipuCodingOAuthProvider())
    this.registerProvider(getChatGPTProvider())
    // Delegated auth depends on the CLI's credential store, whose layout is
    // only verified on macOS. Registering it elsewhere would surface a source
    // that cannot be logged into. See product.json `platforms`.
    if (process.platform === 'darwin') {
      this.registerProvider(getCliDelegatedProvider())
    }

    const aiSources = this.getAiSourcesConfig()
    this.savedSources = aiSources
    onAiSourcesConfigChange(saved => this.updateCatalogAccounts(saved ?? createEmptyAISourcesConfig()))
    this.syncBuiltinModels(aiSources)

    // Edits that bypass this manager (settings saved as a whole) still reach cached request credentials.
    onApiConfigChange(change => this.dropRequestCredentials(change?.sourceIds))

    // Start async initialization (optional providers + dynamic loading)
    this.initPromise = this.initializeAsync()
  }

  /**
   * Async initialization - loads providers from product.json configuration
   */
  private async initializeAsync(): Promise<void> {
    const loadedProviders = await loadAuthProvidersAsync()

    for (const loaded of loadedProviders) {
      if (loaded.config.builtin) {
        continue
      }

      if (loaded.provider) {
        this.registerProvider(loaded.provider)
      } else if (loaded.loadError) {
        console.warn(`[AISourceManager] Provider ${loaded.config.type} not loaded: ${loaded.loadError}`)
      }
    }

    this.initialized = true
    console.log('[AISourceManager] Initialization complete, providers:', Array.from(this.providers.keys()).join(', '))
  }

  /**
   * Ensure manager is fully initialized before operations
   */
  async ensureInitialized(): Promise<void> {
    if (this.initPromise) {
      await this.initPromise
    }
  }

  /**
   * Register a new provider
   */
  registerProvider(provider: AISourceProvider): void {
    this.providers.set(provider.type, provider)
    console.log(`[AISourceManager] Registered provider: ${provider.type}`)
  }

  /**
   * Get a specific provider
   */
  getProvider(type: AISourceType): AISourceProvider | undefined {
    return this.providers.get(type)
  }

  /**
   * Get all registered providers
   */
  getAllProviders(): AISourceProvider[] {
    return Array.from(this.providers.values())
  }

  /**
   * Get aiSources config from HaloConfig (v2 format)
   */
  private getAiSourcesConfig(): AISourcesConfig {
    const config = getConfig() as any
    const aiSources = config.aiSources
    seedSubagentModelSettings(aiSources)
    if (aiSources?.version === 2 && Array.isArray(aiSources.sources)) {
      return aiSources
    }
    return createEmptyAISourcesConfig()
  }

  /**
   * Get the current active source
   */
  getCurrentSourceConfig(): AISource | null {
    const aiSources = this.getDecryptedAiSources()
    return getCurrentSource(aiSources)
  }

  getSourceConfig(sourceId: string): AISource | null {
    return this.getDecryptedAiSources().sources.find(source => source.id === sourceId) ?? null
  }

  /**
   * Store identity follows the selected account, otherwise the first signed-in
   * personal one, otherwise the organization's: either way of signing in to it
   * holds a token of the person's own account with the provider.
   */
  getOAuthSource(providerType: ProviderId): AISource | null {
    const config = this.getDecryptedAiSources()
    const ofType = (source: AISource | null): source is AISource => !!source &&
      source.provider === providerType && source.authType === 'oauth'
    const current = getCurrentSource(config)
    if (ofType(current)) return current
    return config.sources.find(source => ofType(source) && source.managedBy !== 'organization' && !!source.accessToken) ??
      findOrganizationSource(config.sources, providerType) ?? null
  }

  /**
   * Return a valid OAuth access token for a provider type, or null when no such
   * source is signed in. Refreshes an expiring token first. Used by the
   * store to authenticate to an identity-bound registry server.
   */
  async getOAuthAccessToken(providerType: ProviderId): Promise<string | null> {
    const source = this.getOAuthSource(providerType)
    if (!source) return null
    const result = await this.ensureValidToken(source.id)
    if (!result.success) return null
    const refreshed = this.getDecryptedAiSources().sources.find(s => s.id === source.id)
    return refreshed?.accessToken ?? null
  }

  /** The signed-in OAuth user for a provider, or null when not signed in. */
  getOAuthIdentity(providerType: ProviderId): AISourceUser | null {
    const source = this.getOAuthSource(providerType)
    return source?.user ?? null
  }

  /**
   * Get backend request configuration for the current source
   * This is the main method used by agent.service.ts
   */
  getBackendConfig(): BackendRequestConfig | null {
    const aiSources = this.getDecryptedAiSources()
    const source = getCurrentSource(aiSources)

    console.log('[AISourceManager] getBackendConfig called')
    console.log('[AISourceManager] currentId:', aiSources.currentId)
    console.log('[AISourceManager] sources count:', aiSources.sources.length)

    if (!source) {
      console.warn('[AISourceManager] No current source configured')
      return null
    }

    console.log('[AISourceManager] Found source:', source.name, 'provider:', source.provider)

    // Check if source is configured
    if (source.authType === 'api-key' && !source.apiKey) {
      console.warn('[AISourceManager] API key source missing apiKey')
      return null
    }
    if (source.authType === 'oauth' && !source.accessToken) {
      console.warn('[AISourceManager] OAuth source missing accessToken')
      return null
    }

    // Provider-built: OAuth handles token exchange and custom headers;
    // delegated builds a keyless config the CLI subprocess authenticates itself.
    if (source.authType === 'oauth' || source.authType === 'delegated') {
      const provider = this.providers.get(source.provider)
      if (!provider) {
        console.warn(`[AISourceManager] No provider found for ${source.authType} source: ${source.provider}`)
        return null
      }
      const legacyConfig = this.buildLegacyOAuthConfig(source)
      const result = provider.getBackendConfig(legacyConfig)
      console.log(`[AISourceManager] ${source.authType} provider returned adapterId: ${result?.adapterId || 'none'}`)
      this.stampInputCapabilities(source, result)
      return result
    }

    const config = this.buildApiKeyBackendConfig(source, source.model)

    console.log('[AISourceManager] getBackendConfig result:', {
      url: config.url,
      model: config.model,
      hasKey: !!config.key,
      apiType: config.apiType,
      adapterId: config.adapterId || 'none',
      path: 'api-key'
    })

    return config
  }

  /**
   * Resolve the current source into a ready-to-POST descriptor for a direct,
   * non-streaming HTTP call that bypasses the SDK and the compat router (e.g.
   * Tlon ingest). Built on getBackendConfig() so URL normalization, wire
   * format and auth headers are defined in one place rather than re-derived by
   * each direct caller.
   *
   * `apiType` is passed through so callers can reject `responses` / `kiro`,
   * which need the router's request/response translation and cannot be spoken
   * directly. Returns null when no source is configured.
   */
  getDirectCallEndpoint(): DirectCallEndpoint | null {
    const source = getCurrentSource(this.getDecryptedAiSources())
    if (!source) return null
    const backend = this.getBackendConfig()
    if (!backend) return null

    const wireFormat: 'anthropic' | 'openai' =
      isAnthropicProvider(source.provider) || backend.apiType === 'anthropic_passthrough'
        ? 'anthropic'
        : 'openai'

    const headers: Record<string, string> = { 'content-type': 'application/json' }
    let url = backend.url

    if (wireFormat === 'anthropic') {
      // getBackendConfig leaves a native-Anthropic url as the base (the SDK
      // appends /v1/messages); a direct call must append it itself.
      if (!/\/v1\/messages$/.test(url)) {
        url = `${url.replace(/\/+$/, '')}/v1/messages`
      }
      headers['anthropic-version'] = '2023-06-01'
    }

    const hasAuth =
      !!backend.headers &&
      Object.keys(backend.headers).some(k => k.toLowerCase() === 'authorization')
    if (hasAuth) {
      // OAuth providers (claude/copilot) inject their own Authorization + betas.
      Object.assign(headers, backend.headers)
    } else if (wireFormat === 'anthropic') {
      headers['x-api-key'] = backend.key
    } else {
      headers['authorization'] = `Bearer ${backend.key}`
    }

    // The [1m] suffix is an SDK-only context-window hint stripped at the router
    // wire boundary; the real Anthropic API rejects non-canonical model ids.
    const rawModel = backend.model || source.model
    const model = wireFormat === 'anthropic' ? rawModel.replace(/\[1m\]$/i, '') : rawModel

    return { url, headers, wireFormat, model, apiType: backend.apiType }
  }

  /**
   * Check if any AI source is configured
   */
  hasAnySource(): boolean {
    const aiSources = this.getAiSourcesConfig()
    return aiSources.sources.some(s => {
      if (s.authType === 'api-key') return !!s.apiKey
      // Delegated sources hold no credential — their existence is the config.
      if (s.authType === 'delegated') return true
      return !!s.accessToken
    })
  }

  /**
   * Check if a specific source is configured
   */
  isSourceConfigured(sourceId: string): boolean {
    const aiSources = this.getAiSourcesConfig()
    const source = aiSources.sources.find(s => s.id === sourceId)
    if (!source) return false

    if (source.authType === 'api-key') return !!source.apiKey
    if (source.authType === 'delegated') return true
    return !!source.accessToken
  }

  /**
   * Get backend request configuration for a specific source (used for per-app model overrides).
   * Unlike getBackendConfig() which uses the current/global source, this targets a specific source+model.
   */
  getBackendConfigForSource(sourceId: string, modelId?: string): BackendRequestConfig | null {
    const aiSources = this.getDecryptedAiSources()
    const source = aiSources.sources.find(s => s.id === sourceId)

    if (!source) {
      console.warn(`[AISourceManager] getBackendConfigForSource: source not found: ${sourceId}`)
      return null
    }

    // Check if source is configured
    if (source.authType === 'api-key' && !source.apiKey) {
      console.warn('[AISourceManager] getBackendConfigForSource: API key source missing apiKey')
      return null
    }
    if (source.authType === 'oauth' && !source.accessToken) {
      console.warn('[AISourceManager] getBackendConfigForSource: OAuth source missing accessToken')
      return null
    }

    // Provider-built: see getBackendConfig() for the OAuth/delegated split.
    if (source.authType === 'oauth' || source.authType === 'delegated') {
      const provider = this.providers.get(source.provider)
      if (!provider) {
        console.warn(`[AISourceManager] No provider found for ${source.authType} source: ${source.provider}`)
        return null
      }
      // Substitute the override model into the legacy config BEFORE calling
      // provider.getBackendConfig, so model-derived fields (anthropic-beta
      // header, endpoint URL, etc.) are computed against the effective model
      // — not against source.model. See buildLegacyOAuthConfig() for the full
      // rationale; a post-call `config.model = modelId` patch (the previous
      // behaviour) is unsafe because it leaves derived headers stale.
      const legacyConfig = this.buildLegacyOAuthConfig(source, modelId)
      const result = provider.getBackendConfig(legacyConfig)
      this.stampInputCapabilities(source, result)
      return result
    }

    return this.buildApiKeyBackendConfig(source, modelId || source.model)
  }

  private buildApiKeyBackendConfig(source: AISource, model: string): BackendRequestConfig {
    const isAnthropic = isAnthropicProvider(source.provider)
    let url = trimPastedValue(source.apiUrl)
    if (url && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) {
      url = `http://${url}`
    }
    // The native Anthropic SDK appends /v1/messages; routed APIs need the full endpoint.
    const config: BackendRequestConfig = { url, key: normalizeApiKey(source.apiKey), model }
    if (!isAnthropic) {
      const wire = source.apiType === 'anthropic_passthrough' || source.apiType === 'responses' ? source.apiType : 'openai'
      const normalized = normalizeApiUrl(url, wire)
      if (source.apiType) config.apiType = source.apiType
      Object.assign(config, resolveOpenAIWireEndpoint(normalized, model, source.apiType))
    }
    this.stampInputCapabilities(source, config)
    return config
  }

  /** Provider-built configs need the same account-specific input policy as API-key accounts. */
  private stampInputCapabilities(source: AISource, config: BackendRequestConfig | null): void {
    if (!config) return
    config.sourceId = source.id
    config.visionOverride = resolveModelVision(source, config.model)
    config.audioInput = resolveModelAudioInput(source, config.model, config.apiType, config.audioInput)
  }

  // ========== Source CRUD Operations ==========

  /**
   * Add a new source
   */
  addSource(source: AISource): AISourcesConfig {
    if (source.authType !== 'api-key') throw new Error('Managed accounts must be added through their login flow')
    const { managedBy: _clientMarker, ...editable } = source
    return this.appendSource(withBackendMarks(editable))
  }

  private appendSource(source: AISource): AISourcesConfig {
    const aiSources = this.getAiSourcesConfig()
    if (aiSources.sources.some(item => item.id === source.id)) throw new Error('Source already exists')

    const newSources = [...aiSources.sources, source]
    const newConfig: AISourcesConfig = {
      ...aiSources,
      currentId: aiSources.currentId || source.id,
      sources: newSources
    }

    saveConfig({ aiSources: newConfig } as any)
    console.log(`[AISourceManager] Added source: ${source.name} (${source.id})`)

    return newConfig
  }

  /**
   * Create or refresh the delegated source and make it current.
   *
   * The delegated counterpart of completeOAuthLogin: there is no token to
   * store, so this only records that the CLI slot is signed in and which
   * account it holds. One source per install, because the slot is singular.
   */
  upsertDelegatedSource(account: string): AISource {
    const provider = getCliDelegatedProvider()
    const models = Object.entries(CLAUDE_SUBSCRIPTION_MODELS).map(([id, name]) => ({ id, name }))
    const aiSources = this.getAiSourcesConfig()
    const existing = aiSources.sources.find(s => s.authType === 'delegated' && s.provider === provider.type)
    const now = new Date().toISOString()

    if (existing) {
      const source: AISource = {
        ...existing,
        user: { name: account, uid: '' },
        availableModels: models,
        updatedAt: now
      }
      this.writeSource(existing.id, source)
      this.setCurrentSource(existing.id)
      return source
    }

    const source: AISource = {
      id: uuidv4(),
      name: provider.displayName,
      provider: provider.type,
      authType: 'delegated',
      apiUrl: '',
      user: { name: account, uid: '' },
      model: DEFAULT_MODEL,
      availableModels: models,
      createdAt: now,
      updatedAt: now
    }

    this.appendSource(source)
    this.setCurrentSource(source.id)
    console.log(`[AISourceManager] Delegated source created: ${source.id}`)
    return source
  }

  /**
   * Update an existing source
   */
  updateSource(sourceId: string, updates: Partial<AISource>): AISourcesConfig {
    const aiSources = this.getAiSourcesConfig()
    const source = aiSources.sources.find(item => item.id === sourceId)
    if (!source) throw new Error('Source not found')
    const metadata = { ...updates }
    delete metadata.id
    delete metadata.createdAt
    delete metadata.managedBy
    delete metadata.signedInWith
    if (source.managedBy === 'server-env') delete metadata.provider
    // The organization's account carries the sign-in's name, set by its sign-ins.
    if (source.managedBy === 'organization') delete metadata.name
    delete metadata.authType
    // Written only by catalog refreshes and sign-ins; a client's copy may be stale.
    delete metadata.withdrawnModels
    delete metadata.modelReplacement
    delete metadata.keyRejected
    delete metadata.liveCatalog
    if (metadata.model !== undefined) metadata.modelReplacement = undefined
    if (metadata.apiKey === MASK_SENTINEL) delete metadata.apiKey
    if (source.authType === 'oauth' || source.authType === 'delegated') {
      delete metadata.provider
      delete metadata.authType
      delete metadata.apiKey
      delete metadata.accessToken
      delete metadata.refreshToken
      delete metadata.tokenExpires
      delete metadata.user
      delete metadata.apiUrl
      delete metadata.apiType
      delete metadata.accountId
      delete metadata.profileArn
      delete metadata.modelCatalogCache
    }
    const updated = { ...source, ...metadata, updatedAt: new Date().toISOString() }
    const account = source.authType === 'api-key' ? withBackendMarks(updated, source) : updated
    const result = this.saveAccount(aiSources, account)
    this.dropRequestCredentials([sourceId])
    if ((['apiKey', 'apiUrl', 'apiType'] as const).some(field => account[field] !== source[field])) resetGroupSource(sourceId)
    return result
  }

  private writeSource(sourceId: string, updates: Partial<AISource>): void {
    this.dropRequestCredentials([sourceId])
    const aiSources = this.getAiSourcesConfig()
    const source = aiSources.sources.find(item => item.id === sourceId)
    if (source) this.saveAccount(aiSources, { ...source, ...updates, updatedAt: new Date().toISOString() })
  }

  /**
   * Delete a source
   */
  deleteSource(sourceId: string): AISourcesConfig {
    const aiSources = this.getAiSourcesConfig()

    this.tokenRefreshes.delete(sourceId)
    this.dropRequestCredentials([sourceId])
    resetGroupSource(sourceId)
    for (const [providerType, login] of this.logins) {
      if (login.sourceId === sourceId) void this.abandonLogin(providerType, login)
    }
    const newSources = aiSources.sources.filter(s => s.id !== sourceId)
    let newCurrentId = aiSources.currentId

    // If deleted was current, switch to first available
    if (aiSources.currentId === sourceId) {
      newCurrentId = newSources.length > 0 ? newSources[0].id : null
    }

    // A group keeps working with the models that remain; one left empty stays for its owner to repair.
    const groups = removeSourceFromGroups(aiSources.groups, sourceId)
    const newConfig: AISourcesConfig = {
      ...aiSources,
      currentId: newCurrentId,
      sources: newSources,
      ...(groups ? { groups } : {})
    }

    saveConfig({ aiSources: newConfig } as any)
    console.log(`[AISourceManager] Deleted source: ${sourceId}`)

    return newConfig
  }

  /**
   * Set current source
   */
  setCurrentSource(sourceId: string, options?: { clearGroup?: boolean }): AISourcesConfig {
    const aiSources = this.getAiSourcesConfig()

    if (!aiSources.sources.some(s => s.id === sourceId)) {
      console.warn(`[AISourceManager] Source not found: ${sourceId}`)
      return aiSources
    }

    const { currentGroupId, ...rest } = aiSources
    const newConfig: AISourcesConfig = {
      ...rest,
      currentId: sourceId,
      ...(currentGroupId && !options?.clearGroup ? { currentGroupId } : {})
    }

    saveConfig({ aiSources: newConfig } as any)
    console.log(`[AISourceManager] Set current source: ${sourceId}`)

    return newConfig
  }

  /**
   * Set model for current source
   */
  setCurrentModel(modelId: string): AISourcesConfig {
    const aiSources = this.getAiSourcesConfig()
    if (!aiSources.currentId) return aiSources

    return this.updateSource(aiSources.currentId, { model: modelId })
  }

  /**
   * User-initiated source switch (Settings UI). Distinct from
   * `setCurrentSource`, which also runs during login/token-refresh flows
   * (`upsertDelegatedSource`) to auto-select the only available source —
   * that isn't a choice the user made among alternatives, so it must not
   * inflate this metric. Shared by IPC and HTTP so both transports are
   * covered from one call site.
   */
  switchCurrentSource(sourceId: string): AISourcesConfig {
    // Choosing a group leaves the selected account alone: features that cannot use a group keep running on it.
    if (getGroupById(this.getAiSourcesConfig(), sourceId)) return selectGroup(sourceId)
    const result = this.setCurrentSource(sourceId, { clearGroup: true })
    if (result.currentId === sourceId) {
      const switched = getCurrentSource(result)
      void analytics.track(AnalyticsEvents.SETTINGS_SOURCE_SWITCH, {
        sourceId,
        sourceName: switched?.name,
        provider: switched?.provider,
        authType: switched?.authType,
      })
    }
    return result
  }

  /**
   * User-initiated model switch (Settings UI). Shared by IPC and HTTP so
   * both transports are covered from one call site.
   */
  switchCurrentModel(modelId: string): AISourcesConfig {
    const before = this.getAiSourcesConfig()
    const result = this.setCurrentModel(modelId)
    if (before.currentId) {
      const source = getCurrentSource(result)
      console.log(
        `[AISourceManager] Set current model: ${modelId} ` +
        `(source=${before.currentId}, provider=${source?.provider ?? 'unknown'})`
      )
      void analytics.track(AnalyticsEvents.SETTINGS_MODEL_SWITCH, {
        sourceId: before.currentId,
        sourceName: source?.name,
        provider: source?.provider,
        modelName: modelId,
      })
    }
    return result
  }

  // ========== OAuth Methods ==========

  /**
   * Start adding (no sourceId) or reauthenticating (sourceId) an OAuth account.
   * A newer start for the same provider supersedes the pending one; it waits
   * for that login to drain, so the provider's single authorization slot is
   * never shared between two logins.
   */
  async startOAuthLogin(providerType: ProviderId, sourceId?: string): Promise<ProviderResult<OAuthStartResult>> {
    await this.ensureInitialized()
    const provider = this.providers.get(providerType)
    if (!provider || !this.isOAuthProvider(provider)) {
      console.warn(`[AISourceManager] OAuth start refused: provider=${providerType} source=${sourceId ?? 'new'} provider unavailable or unsupported`)
      return { success: false, error: `Provider ${providerType} does not support OAuth` }
    }
    const target = sourceId ? this.getSourceConfig(sourceId) : undefined
    if (sourceId && (!target || target.provider !== providerType || target.authType !== 'oauth')) {
      console.warn(`[AISourceManager] OAuth start refused: provider=${providerType} source=${sourceId} target unavailable or mismatched`)
      return { success: false, error: 'OAuth source not found for this provider' }
    }
    if (target && isOrganizationIssued(target)) {
      console.warn(`[AISourceManager] OAuth start refused: source=${sourceId} comes with the organization sign-in`)
      return { success: false, error: 'This account comes with the organization sign-in. Sign in with the organization instead.' }
    }
    const previous = this.logins.get(providerType)
    const login: ManagedOAuthLogin = {
      loginId: uuidv4(), sourceId, target: target ?? undefined,
      cancelled: false, expiresAt: Date.now() + OAUTH_LOGIN_TIMEOUT_MS
    }
    this.logins.set(providerType, login)
    login.timer = setTimeout(() => {
      console.warn(`[AISourceManager] OAuth authorization timed out: provider=${providerType}`)
      void this.abandonLogin(providerType, login)
    }, OAUTH_LOGIN_TIMEOUT_MS)
    login.timer.unref?.()
    login.startPromise = this.startProviderLogin(providerType, provider, login, previous)
    return login.startPromise
  }

  private async startProviderLogin(
    providerType: ProviderId,
    provider: OAuthAISourceProvider,
    login: ManagedOAuthLogin,
    previous?: ManagedOAuthLogin
  ): Promise<ProviderResult<OAuthStartResult>> {
    try {
      if (previous) {
        console.log(`[AISourceManager] OAuth login superseded: provider=${providerType} source=${previous.sourceId ?? 'new'}`)
        await this.drainLogin(providerType, previous)
      }
      if (login.cancelled) {
        console.warn(`[AISourceManager] OAuth start discarded: provider=${providerType} cancelled while the previous login drained`)
        return { success: false, error: 'Login cancelled' }
      }
      const result = await provider.startLogin()
      if (login.cancelled || Date.now() >= login.expiresAt) {
        console.warn(`[AISourceManager] Discarded OAuth start: provider=${providerType} source=${login.sourceId ?? 'new'} authorization cancelled`)
        await login.cancellation
        // The cancellation ran before this authorization existed; clear what
        // the start created — only when it created something. A start that
        // failed late (a request stuck past the drain) left nothing in the
        // provider, and its single pending slot may now hold the login that
        // superseded this one.
        if (result.success) {
          try {
            await provider.cancelLogin?.()
          } catch (error) {
            console.warn(`[AISourceManager] OAuth cancellation cleanup failed: provider=${providerType}`, error)
          }
        }
        return { success: false, error: 'Login cancelled or expired' }
      }
      if (!result.success || !result.data) {
        console.warn(`[AISourceManager] OAuth start failed: provider=${providerType} source=${login.sourceId ?? 'new'} ${result.success ? 'missing authorization context' : 'provider rejected authorization'}`)
        return { success: false, error: result.error || 'Failed to start login' }
      }
      login.context = toPublicOAuthStartResult({ ...result.data, loginId: login.loginId })
      return { success: true, data: login.context }
    } catch (error) {
      console.error(`[AISourceManager] OAuth start failed: provider=${providerType}`, error)
      return { success: false, error: 'Failed to start login' }
    } finally {
      if (!login.context) this.finishOAuthLogin(providerType, login)
    }
  }

  getOAuthLoginContext(providerType: ProviderId, loginId?: string): OAuthStartResult | null {
    const login = this.logins.get(providerType)
    return loginId && login?.loginId === loginId && !login.cancelled && Date.now() < login.expiresAt && login.context
      ? toPublicOAuthStartResult(login.context) : null
  }

  /** Cancels only the caller's own login; a superseded or finished one is already gone. */
  async cancelOAuthLogin(providerType: ProviderId, loginId?: string): Promise<ProviderResult<void>> {
    if (!loginId) {
      console.warn(`[AISourceManager] OAuth cancellation refused: provider=${providerType} missing login id`)
      return { success: false, error: 'Login ID is required' }
    }
    const login = this.logins.get(providerType)
    if (!login || login.loginId !== loginId) return { success: true }
    await this.abandonLogin(providerType, login)
    return { success: true }
  }

  /** Idempotent. The slot is released once the login's own provider work has settled. */
  private abandonLogin(providerType: ProviderId, login: ManagedOAuthLogin): Promise<void> {
    if (login.cancellation) return login.cancellation
    login.cancelled = true
    if (login.timer) clearTimeout(login.timer)
    login.cancellation = (async () => {
      try {
        const provider = this.providers.get(providerType)
        if (provider && this.isOAuthProvider(provider)) await provider.cancelLogin?.()
      } catch (error) {
        console.warn(`[AISourceManager] OAuth cancellation cleanup failed: provider=${providerType}`, error)
      }
    })()
    void Promise.allSettled([login.startPromise, login.completionPromise, login.cancellation])
      .then(() => this.finishOAuthLogin(providerType, login))
    return login.cancellation
  }

  private async drainLogin(providerType: ProviderId, login: ManagedOAuthLogin): Promise<void> {
    await this.abandonLogin(providerType, login)
    let timer: ReturnType<typeof setTimeout> | undefined
    const drained = await Promise.race([
      Promise.allSettled([login.startPromise, login.completionPromise]).then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), OAUTH_SUPERSEDE_DRAIN_MS) })
    ])
    clearTimeout(timer)
    if (!drained) {
      console.warn(`[AISourceManager] Superseded OAuth login still running after ${OAUTH_SUPERSEDE_DRAIN_MS}ms: provider=${providerType}; starting the new login anyway`)
    }
  }

  private finishOAuthLogin(providerType: ProviderId, login: ManagedOAuthLogin): void {
    if (login.timer) clearTimeout(login.timer)
    if (this.logins.get(providerType) === login) this.logins.delete(providerType)
  }

  /**
   * Complete OAuth login for a provider type
   */
  async completeOAuthLogin(
    providerType: ProviderId,
    state: string,
    loginId?: string
  ): Promise<ProviderResult<OAuthCompleteResult>> {
    await this.ensureInitialized()
    const provider = this.providers.get(providerType)
    if (!provider || !this.isOAuthProvider(provider)) {
      console.warn(`[AISourceManager] OAuth completion refused: provider=${providerType} provider unavailable or unsupported`)
      return { success: false, error: `Provider ${providerType} does not support OAuth` }
    }
    const login = this.logins.get(providerType)
    if (!loginId || !login || login.cancelled || login.loginId !== loginId || !login.context) {
      console.warn(`[AISourceManager] OAuth completion refused: provider=${providerType} no matching active authorization`)
      return { success: false, error: 'No matching pending authentication' }
    }
    if (Date.now() >= login.expiresAt) {
      console.warn(`[AISourceManager] OAuth completion refused: provider=${providerType} authorization expired`)
      await this.abandonLogin(providerType, login)
      return { success: false, error: 'Login expired' }
    }
    if (login.completionPromise) return login.completionPromise
    login.completionPromise = this.completeProviderLogin(providerType, provider, login, state)
    return login.completionPromise
  }

  private async completeProviderLogin(
    providerType: ProviderId,
    provider: OAuthAISourceProvider,
    login: ManagedOAuthLogin,
    state: string
  ): Promise<ProviderResult<OAuthCompleteResult>> {
    try {
      const result = await provider.completeLogin(state)
      if (login.cancelled || Date.now() >= login.expiresAt) {
        console.warn(`[AISourceManager] Discarded cancelled OAuth completion: provider=${providerType}`)
        return { success: false, error: 'Login cancelled or expired' }
      }
      if (!result.success || !result.data) {
        console.warn(`[AISourceManager] OAuth completion failed: provider=${providerType} source=${login.sourceId ?? 'new'} ${result.success ? 'missing account credentials' : 'provider rejected authorization'}`)
        return { success: false, error: result.error || 'Login failed' }
      }
      const data = result.data as OAuthLoginPayload
      const storedMatches = await this.matchStoredAccounts(providerType, provider, loginAccounts(data), login.target)
      if (login.cancelled || Date.now() >= login.expiresAt) {
        console.warn(`[AISourceManager] Discarded OAuth completion after identity verification: provider=${providerType} cancelled or expired`)
        return { success: false, error: 'Login cancelled or expired' }
      }
      if (login.target && !sameCredentials(this.getSourceConfig(login.target.id), login.target)) {
        console.warn(`[AISourceManager] Discarded obsolete reauthentication: source=${login.target.id}`)
        return { success: false, error: 'Account changed or was removed during login. Please retry.' }
      }
      const sourceIds = this.handleOAuthLoginSuccess(providerType, data, login.target?.id, storedMatches)
      return {
        success: true,
        data: toPublicOAuthCompleteResult({ success: true, user: data.user, sourceId: sourceIds[0], sourceIds })
      }
    } catch (error) {
      console.error(`[AISourceManager] OAuth completion failed: provider=${providerType}`, error)
      return { success: false, error: error instanceof Error ? error.message : 'Login failed' }
    } finally {
      this.finishOAuthLogin(providerType, login)
    }
  }

  /**
   * Stored sources whose identity predates the provider's current format,
   * keyed by the account id the provider now reports for them. Only accounts
   * without an exact identity match are looked up, so a normal login makes no
   * extra request.
   */
  private async matchStoredAccounts(
    providerType: ProviderId,
    provider: OAuthAISourceProvider,
    accounts: OAuthLoginAccount[],
    target?: AISource
  ): Promise<Map<string, string>> {
    const matches = new Map<string, string>()
    const accountIds = new Set(accounts.map(account => account.id).filter(Boolean))
    if (!provider.getAccountId || accountIds.size === 0) return matches
    const sources = this.getAiSourcesConfig().sources
      .filter(source => source.provider === providerType && source.authType === 'oauth' && source.managedBy !== 'organization')
    // A reauthentication only needs its target's current id; a new login only
    // considers accounts no stored source already claims.
    const claimed = new Set(sources.map(source => source.user?.uid).filter((uid): uid is string => !!uid))
    const unmatched = target ? accountIds : new Set([...accountIds].filter(id => !claimed.has(id)))
    const candidates = target
      ? (target.user?.uid && !accountIds.has(target.user.uid) ? [target] : [])
      : sources.filter(source => !accountIds.has(source.user?.uid ?? ''))
    if (unmatched.size === 0 || candidates.length === 0) return matches

    await Promise.all(candidates.map(async candidate => {
      try {
        // A target is checked with the credential the login captured, so the
        // later unchanged-credential check still holds; other accounts may
        // need a renewed token before the provider can name them.
        const refreshed: ProviderResult<void> = target ? { success: true } : await this.ensureValidToken(candidate.id)
        const current = refreshed.success ? this.getSourceConfig(candidate.id) : null
        if (!current) {
          console.warn(`[AISourceManager] Stored account identity unavailable: source=${candidate.id} ${refreshed.error || 'source removed'}`)
          return
        }
        const accountId = await provider.getAccountId!(this.buildLegacyOAuthConfig(current))
        if (accountId && unmatched.has(accountId) && !matches.has(accountId)) {
          matches.set(accountId, candidate.id)
          console.log(`[AISourceManager] Matched stored account by provider identity: provider=${providerType} source=${candidate.id}`)
        }
      } catch (error) {
        console.warn(`[AISourceManager] Stored account identity unavailable: source=${candidate.id}`, error)
      }
    }))
    return matches
  }

  private handleOAuthLoginSuccess(
    providerType: ProviderId,
    data: OAuthLoginPayload,
    targetId: string | undefined,
    storedMatches: Map<string, string>,
    exchange = false
  ): string[] {
    const tokenData = data._tokenData
    const defaultModel = data._defaultModel || ''
    const loginCatalog = withLegacyCatalogOverrides({
      modelNames: data._modelNames,
      modelCapabilities: data._modelCapabilities,
      modelVision: data._modelVision,
      modelAudioInput: data._modelAudioInput,
      modelPresentation: data._modelPresentation
    }, data._modelOverrides)
    const models: ModelOption[] = (data._availableModels || []).map(id => catalogModel(id, loginCatalog))
    if (!models.length && defaultModel) models.push({ id: defaultModel, name: data._modelNames?.[defaultModel] || defaultModel })
    const aiSources = this.getAiSourcesConfig()
    const target = targetId ? aiSources.sources.find(source => source.id === targetId) : undefined
    if (targetId && !target) throw new Error('Source was removed during login')
    // Every login to a type that comes with the organization sign-in signs in the organization's
    // account; only an exchange issues its credential, any other login is the account's own.
    const organization = exchange || getOrganizationModelProviderTypes().includes(providerType)
    const direct = organization && !exchange
    if (target?.managedBy === 'organization' && !organization) {
      throw new Error('This account comes with the organization sign-in. Sign in with the organization instead.')
    }
    const accounts = loginAccounts(data)
    if (accounts.some(account => !account.key)) throw new Error('Login returned no access token')
    const matchesTarget = (account: OAuthLoginAccount) => !target?.user?.uid ||
      (!!account.id && (account.id === target.user.uid || storedMatches.get(account.id) === target.id))
    const selectedAccounts = target
      ? [accounts.find(matchesTarget) ?? (() => { throw new Error('A different account was authorized. Add it as a new account instead.') })()]
      : accounts
    let sources = [...aiSources.sources]
    const ids: string[] = []
    const addedIds: string[] = []
    const now = new Date().toISOString()
    const sameProvider = (source: AISource) => source.provider === providerType && source.authType === 'oauth' &&
      source.managedBy !== 'organization'
    const { slot, retired } = organization
      ? organizationSlot(sources, providerType, {
        targetId,
        currentId: aiSources.currentId,
        uids: new Set(selectedAccounts.map(account => account.id).filter(Boolean))
      })
      : { slot: undefined, retired: [] as AISource[] }
    const signingIn = organization
      ? [selectedAccounts.find(account => !!account.id && account.id === slot?.user?.uid) ?? selectedAccounts[0]]
      : selectedAccounts
    if (signingIn.length < selectedAccounts.length) {
      console.warn(`[AISourceManager] Organization account holds one account per type: provider=${providerType} kept 1 of ${selectedAccounts.length}`)
    }
    const previous = slot?.accessToken ? this.getSourceConfig(slot.id) : null
    for (const account of signingIn) {
      let existing = organization ? slot : target
      if (!existing && !organization && account.id) {
        const storedId = storedMatches.get(account.id)
        existing = sources.find(source => sameProvider(source) && source.user?.uid === account.id) ??
          (storedId ? sources.find(source => source.id === storedId) : undefined)
      } else if (!existing && !organization) {
        // Without a verified identity, multiple accounts cannot be told apart:
        // reuse the provider's only unverified source instead of adding another.
        const unverified = sources.filter(source => sameProvider(source) && !source.user?.uid)
        existing = unverified.length === 1 ? unverified[0] : undefined
        console.warn(`[AISourceManager] OAuth login without verified account identity: provider=${providerType} ${existing ? `reusing source=${existing.id}` : 'adding a new source'}`)
      }
      const id = existing?.id || uuidv4()
      const offline = data._catalogDegraded && existing
        ? this.providers.get(providerType)?.getOfflineConfig?.(this.buildLegacyOAuthConfig(existing))
        : undefined
      const offlineData = (offline as Record<string, OAuthSourceConfig> | undefined)?.[providerType]
      const loginModels = offlineData?.availableModels?.map(modelId => ({
        ...existing?.availableModels.find(model => model.id === modelId),
        ...catalogModel(modelId, offlineData)
      })) ?? (models.length ? models : existing?.availableModels || [])
      const name = (organization && this.organizationName?.()) || existing?.name || (data._accounts?.length
        ? account.label : getBuiltinProvider(providerType)?.name || getProviderDisplayName(providerType))
      const { signedInWith: _signedInWith, ...existingFields } = existing ?? {}
      const signedIn: AISource = {
        ...existingFields,
        id, name, provider: providerType, authType: 'oauth',
        apiUrl: data._apiUrl ?? existing?.apiUrl ?? '',
        accountId: data._accountId ?? existing?.accountId,
        profileArn: data._profileArn ?? existing?.profileArn,
        accessToken: account.key,
        // An organization-issued credential renews through the sign-in only; the
        // account's own login brings its own refresh token or none.
        refreshToken: data._accounts?.length || exchange ? '' : tokenData?.refreshToken || (direct ? '' : existing?.refreshToken) || '',
        tokenExpires: tokenData?.expiresAt,
        user: { ...data.user, name: account.label, uid: account.id || existing?.user?.uid || '' },
        model: existing?.model || defaultModel,
        availableModels: loginModels,
        modelCatalogCache: data._modelCatalogCache ?? existing?.modelCatalogCache,
        createdAt: existing?.createdAt || now, updatedAt: now,
        ...(organization ? { managedBy: 'organization' as const } : {}),
        ...(direct ? { signedInWith: 'direct' as const } : {})
      }
      // Only a list the provider sent; `models` may hold just the default Halo filled in.
      const source = existing && !data._catalogDegraded && data._availableModels?.length
        ? recordCatalogChange(existing, signedIn, now)
        : signedIn
      sources = existing ? sources.map(item => item.id === id ? source : item) : [...sources, source]
      this.tokenRefreshes.delete(id)
      this.catalogRefreshes.delete(id)
      this.dropRequestCredentials([id])
      if (existing) resetGroupSource(id)
      ids.push(id)
      if (!existing) addedIds.push(id)
    }
    // Adding an account means the user wants to use it now; signing in again to
    // a listed account (expired token, reauthentication) keeps their selection.
    // An exchange arrives unasked, so it never replaces a selection. A selected
    // account that retires leaves its place to the one signed in.
    const current = aiSources.currentId
    const selected = current && sources.some(source => source.id === current) && !retired.some(source => source.id === current)
      ? current : null
    const currentId = (exchange ? selected || ids[0] : addedIds[0] || selected || ids[0]) || null
    saveConfig({ aiSources: { ...aiSources, currentId, sources }, isFirstLaunch: false } as any)
    console.log(`[AISourceManager] OAuth account credentials saved: provider=${providerType} sources=${ids.join(',')} current=${currentId}${direct ? ' signed in with its own login' : ''}`)
    if ((slot && !slot.managedBy) || retired.length) {
      console.log(`[AISourceManager] Organization account took the place of its type's accounts: provider=${providerType} source=${ids[0]} retiring=${retired.map(source => source.id).join(',') || 'none'}`)
    }
    // The type's other accounts are logged out like any account: removed now, revoked after.
    for (const source of retired) {
      this.logout(source.id).catch(error => console.warn(`[AISourceManager] Retired account not logged out: source=${source.id}`, error))
    }
    // The credential this sign-in replaced goes too, except the organization's own renewed for the same person.
    const renewed = !!previous && exchange && isOrganizationIssued(previous) &&
      (!previous.user?.uid || previous.user.uid === signingIn[0]?.id)
    if (previous?.accessToken && previous.accessToken !== signingIn[0]?.key && !renewed) void this.revoke(previous)
    return ids
  }

  /**
   * Logout from a source (for OAuth sources)
   */
  async logout(sourceId: string): Promise<ProviderResult<void>> {
    const aiSources = this.getAiSourcesConfig()
    const source = aiSources.sources.find(s => s.id === sourceId)

    if (!source) {
      return { success: false, error: 'Source not found' }
    }

    const decrypted = this.getSourceConfig(sourceId) || source
    // Remove locally before awaiting revocation so late refreshes cannot revive
    // the account or delete credentials obtained by a subsequent login.
    this.deleteSource(sourceId)
    if (source.authType === 'oauth') {
      // Providers may still be loading at startup; the account is already gone here.
      await this.ensureInitialized()
      const provider = this.providers.get(source.provider)
      if (provider && this.isOAuthProvider(provider)) {
        try {
          await provider.logout(this.buildLegacyOAuthConfig(decrypted))
        } catch (error) {
          console.warn(`[AISourceManager] Account removed; upstream logout failed: source=${sourceId}`, error)
        }
      }
    }

    console.log(`[AISourceManager] Logout complete for source: ${sourceId}`)

    return { success: true }
  }

  // ========== Organization Accounts ==========

  /**
   * The host's proof of the organization sign-in for a model account type, and
   * the sign-in's name, which the organization accounts always carry.
   */
  setOrganizationSignIn(
    issue: (providerType: ProviderId) => Promise<OrganizationSignInProof | undefined>,
    name?: () => string | undefined,
  ): void {
    this.organizationProof = issue
    this.organizationName = name
  }

  /**
   * Signs in each account that comes with the organization sign-in, of the
   * given types when named, and is missing, signed out or signed in with its
   * own login; `renew` signs in the signed-in ones again too. One kept signed
   * in takes the sign-in's name.
   */
  async signInOrganizationAccounts(renew = false, providerTypes?: readonly string[]): Promise<void> {
    await this.ensureInitialized()
    for (const providerType of getOrganizationModelProviderTypes() as ProviderId[]) {
      if (providerTypes && !providerTypes.includes(providerType)) continue
      const sources = this.getAiSourcesConfig().sources
      const kept = findOrganizationSource(sources, providerType)
      // An exchange still replaces a credential from the account's own login and
      // takes the place of the type's other accounts.
      if (!renew && kept?.accessToken && isOrganizationIssued(kept) &&
          organizationTypeSources(sources, providerType).length === 1) {
        const name = this.organizationName?.()
        if (name && kept.name !== name) {
          this.writeSource(kept.id, { name })
          console.log(`[AISourceManager] Organization account takes the sign-in's name: source=${kept.id}`)
        }
        continue
      }
      const result = await this.signInOrganizationAccount(providerType)
      if (!result.success) console.warn(`[AISourceManager] Organization account not signed in: provider=${providerType} ${result.error}`)
    }
  }

  /** Signs in one account that comes with the organization sign-in now, when the person asks to. */
  async connectOrganizationAccount(providerType: ProviderId): Promise<ProviderResult<void>> {
    await this.ensureInitialized()
    const result = await this.signInOrganizationAccount(providerType)
    if (!result.success) console.warn(`[AISourceManager] Organization account not connected: provider=${providerType} ${result.error}`)
    return result
  }

  /**
   * Logs the organization accounts out when the organization sign-in ends, as
   * any account is logged out: each is removed at once and revoked after. One
   * signed in with its own login holds no credential of the sign-in and stays.
   */
  async signOutOrganizationAccounts(): Promise<void> {
    this.organizationEpoch++
    const accounts = this.getAiSourcesConfig().sources.filter(isOrganizationIssued)
    if (accounts.length) console.log(`[AISourceManager] Organization sign-in ended; logging out sources=${accounts.map(source => source.id).join(',')}`)
    // Every removal happens before the first revocation is awaited.
    await Promise.all(accounts.map(source => this.logout(source.id)))
  }

  private async ensureOrganizationToken(source: AISource): Promise<ProviderResult<void>> {
    const provider = this.providers.get(source.provider) as OAuthProviderWithTokenManagement | undefined
    if (source.accessToken) {
      const status = provider?.checkTokenWithConfig
        ? provider.checkTokenWithConfig(this.buildLegacyOAuthConfig(source))
        : { valid: (source.tokenExpires ?? 0) > Date.now() + ORGANIZATION_RENEW_MARGIN_MS, needsRefresh: false }
      if (status.valid && !status.needsRefresh) return { success: true }
    }
    const result = await this.signInOrganizationAccount(source.provider)
    if (!result.success) console.warn(`[AISourceManager] Token preparation refused: source=${source.id} ${result.error}`)
    return result
  }

  /** One exchange per type at a time; a first sign-in and a renewal share it. */
  private signInOrganizationAccount(providerType: ProviderId): Promise<ProviderResult<void>> {
    const pending = this.organizationSignIns.get(providerType)
    // An exchange started before a sign-out is dropped when it lands, so it is not joined.
    if (pending?.epoch === this.organizationEpoch) return pending.task
    const task = this.exchangeOrganizationSignIn(providerType).catch((error): ProviderResult<void> => {
      console.error(`[AISourceManager] Organization sign-in failed: provider=${providerType}`, error)
      return { success: false, error: error instanceof Error ? error.message : 'Organization sign-in failed' }
    }).finally(() => {
      if (this.organizationSignIns.get(providerType)?.task === task) this.organizationSignIns.delete(providerType)
    })
    this.organizationSignIns.set(providerType, { task, epoch: this.organizationEpoch })
    return task
  }

  private async exchangeOrganizationSignIn(providerType: ProviderId): Promise<ProviderResult<void>> {
    const provider = this.providers.get(providerType)
    if (!provider || !this.isOAuthProvider(provider) || !provider.signInWithOrganization ||
        !getOrganizationModelProviderTypes().includes(providerType)) {
      return { success: false, error: 'This account does not come with the organization sign-in.' }
    }
    const epoch = this.organizationEpoch
    const proof = await this.organizationProof?.(providerType)
    if (!proof) return { success: false, error: 'Sign in with your organization to use this account.' }
    const sources = this.getDecryptedAiSources().sources
    const before = findOrganizationSource(sources, providerType)
    // Only the organization's own credential on the type's only account is renewed; one from the
    // account's own login is replaced, and taking another account's place starts afresh.
    const renewing = before && isOrganizationIssued(before) && organizationTypeSources(sources, providerType).length === 1
      ? before.accessToken || undefined : undefined
    const result = await provider.signInWithOrganization(proof, renewing)
    const data = result.data as OAuthLoginPayload | undefined
    if (!result.success || !data?._tokenData?.accessToken) {
      return { success: false, error: result.error || 'Organization sign-in returned no access token' }
    }
    if (epoch !== this.organizationEpoch) {
      void this.revoke({
        ...before, provider: providerType, managedBy: 'organization', signedInWith: undefined, accessToken: data._tokenData.accessToken
      } as AISource)
      return { success: false, error: 'The organization sign-in ended during sign-in.' }
    }
    // Never outlives the sign-in it came from.
    const expiresAt = Math.min(data._tokenData.expiresAt ?? proof.expiresAt, proof.expiresAt)
    this.handleOAuthLoginSuccess(providerType, { ...data, _tokenData: { ...data._tokenData, expiresAt } }, undefined, new Map(), true)
    return { success: true }
  }

  private async revoke(source: AISource): Promise<void> {
    const provider = this.providers.get(source.provider)
    if (!provider || !this.isOAuthProvider(provider)) {
      console.warn(`[AISourceManager] Token not revoked, provider unavailable: provider=${source.provider}`)
      return
    }
    try {
      await provider.logout(this.buildLegacyOAuthConfig(source))
    } catch (error) {
      console.warn(`[AISourceManager] Token revocation failed: provider=${source.provider}`, error)
    }
  }

  // ========== Token Management ==========

  /**
   * Check and refresh token if needed (for OAuth sources)
   */
  async ensureValidToken(sourceId: string, modelId?: string): Promise<ProviderResult<void>> {
    const source = this.getSourceConfig(sourceId)
    if (!source) {
      console.warn(`[AISourceManager] Token preparation refused: source=${sourceId} source not found`)
      return { success: false, error: 'Source not found' }
    }
    if (source.authType !== 'oauth') return { success: true }
    if (isOrganizationIssued(source)) return this.ensureOrganizationToken(source)
    if (!source.accessToken) {
      console.warn(`[AISourceManager] Token preparation refused: source=${sourceId} account is not signed in`)
      return { success: false, error: 'Account is not signed in. Please sign in again.' }
    }
    const provider = this.providers.get(source.provider) as OAuthProviderWithTokenManagement | undefined
    if (!provider) {
      console.warn(`[AISourceManager] Token preparation refused: source=${sourceId} provider=${source.provider} provider unavailable`)
      return { success: false, error: 'Authentication provider is unavailable' }
    }
    if (!provider.checkTokenWithConfig || !provider.refreshTokenWithConfig) return { success: true }
    const model = modelId || source.model
    const pending = this.tokenRefreshes.get(sourceId)
    if (pending && sameCredentials(source, pending.source)) {
      if (pending.model === model) return pending.promise
      await pending.promise
      return this.ensureValidToken(sourceId, modelId)
    }
    const legacyConfig = this.buildLegacyOAuthConfig(source, modelId)
    const tokenStatus = provider.checkTokenWithConfig(legacyConfig)
    if (tokenStatus.valid && !tokenStatus.needsRefresh) return { success: true }
    const refresh = { source, model, promise: Promise.resolve<ProviderResult<void>>({ success: true }) }
    this.tokenRefreshes.set(sourceId, refresh)
    refresh.promise = (async (): Promise<ProviderResult<void>> => {
      try {
        const result = await provider.refreshTokenWithConfig!(legacyConfig)
        const current = this.getSourceConfig(sourceId)
        if (this.tokenRefreshes.get(sourceId) !== refresh || !sameCredentials(current, source)) {
          console.warn(`[AISourceManager] Discarded obsolete token refresh: source=${sourceId}`)
          return current?.accessToken
            ? { success: true } : { success: false, error: 'Account was removed during token refresh' }
        }
        if (!result.success || !result.data?.accessToken) {
          console.warn(`[AISourceManager] Token refresh failed: source=${sourceId} reason=${result.error || 'No access token'}`)
          return { success: false, error: result.error || 'Token refresh returned no access token' }
        }
        this.writeSource(sourceId, {
          accessToken: result.data.accessToken,
          refreshToken: result.data.refreshToken || source.refreshToken,
          tokenExpires: result.data.expiresAt,
          ...(result.data.apiUrl ? { apiUrl: result.data.apiUrl } : {}),
          ...(result.data.profileArn ? { profileArn: result.data.profileArn } : {})
        })
        return { success: true }
      } catch (error) {
        console.error(`[AISourceManager] Token refresh failed: source=${sourceId}`, error)
        return { success: false, error: error instanceof Error ? error.message : 'Token refresh failed' }
      } finally {
        if (this.tokenRefreshes.get(sourceId) === refresh) this.tokenRefreshes.delete(sourceId)
      }
    })()
    return refresh.promise
  }

  /**
   * The current credential for a request the router proxies on an account's
   * behalf. Answers from memory for up to a minute; any write to the account
   * drops its answers at once. Null keeps the session's encoded credential.
   * Throws when the account can no longer be used, so the request fails with
   * a clear reason instead of borrowing a credential the user removed.
   */
  async resolveRequestCredentials(sourceId: string, model?: string): Promise<RequestCredentials | null> {
    const key = `${sourceId}\u0000${model ?? ''}`
    const cached = this.requestCredentials.get(key)
    if (cached && Date.now() - cached.checkedAt < REQUEST_CREDENTIAL_RECHECK_MS) return cached.credentials

    const source = this.getSourceConfig(sourceId)
    if (!source) throw new Error(ACCOUNT_REMOVED_ERROR)
    let credentials: RequestCredentials | null = null
    if (source.authType === 'oauth') {
      if (!source.accessToken) throw new Error('This account is signed out. Sign in again to continue.')
      const token = await this.ensureValidToken(sourceId, model)
      if (token.success) {
        const backend = this.getBackendConfigForSource(sourceId, model)
        credentials = backend
          ? { key: backend.key, headers: backend.headers, profileArn: backend.profileArn }
          : null
      } else if (!this.getSourceConfig(sourceId)) {
        throw new Error(ACCOUNT_REMOVED_ERROR)
      } else {
        // The renewal may have failed transiently; the encoded token can still be valid. Retried after the recheck interval.
        console.warn(`[AISourceManager] Request credential not renewed: source=${sourceId} ${token.error ?? 'unknown error'}; keeping the session credential`)
      }
    }
    this.requestCredentials.set(key, { sourceId, credentials, checkedAt: Date.now() })
    return credentials
  }

  /**
   * A group member's backend config with its account's current credential.
   * Rejects, with a reason a person can act on, when the account cannot serve.
   */
  async resolveMemberBackend(sourceId: string, modelId: string): Promise<BackendRequestConfig> {
    const key = `${sourceId}\u0000${modelId}`
    const cached = this.memberBackends.get(key)
    if (cached && Date.now() - cached.checkedAt < REQUEST_CREDENTIAL_RECHECK_MS) return cached.backend

    const source = this.getSourceConfig(sourceId)
    if (!source) throw new Error(MEMBER_REMOVED_ERROR)
    if (source.authType === 'delegated') throw new Error('This account cannot be used in a group.')
    if (source.authType === 'oauth') {
      if (!source.accessToken) throw new Error('This account is signed out. Sign in again to continue.')
      const token = await this.ensureValidToken(sourceId, modelId)
      if (!token.success) {
        if (!this.getSourceConfig(sourceId)) throw new Error(MEMBER_REMOVED_ERROR)
        // The renewal may have failed transiently; the stored token can still be valid, and if it is not the provider's answer rests the account.
        console.warn(`[AISourceManager] Member credential not renewed: source=${sourceId} ${token.error ?? 'unknown error'}; using the stored token`)
      }
    } else if (!source.apiKey) {
      throw new Error('This account has no API key.')
    }
    const backend = this.getBackendConfigForSource(sourceId, modelId)
    if (!backend) throw new Error('This account is not configured.')
    if (this.memberBackends.size >= MAX_MEMBER_BACKENDS) this.memberBackends.delete(this.memberBackends.keys().next().value as string)
    this.memberBackends.set(key, { sourceId, backend, checkedAt: Date.now() })
    return backend
  }

  /** Undefined drops every cached answer. */
  private dropRequestCredentials(sourceIds?: string[]): void {
    if (!sourceIds) {
      this.requestCredentials.clear()
      this.memberBackends.clear()
      return
    }
    for (const cache of [this.requestCredentials, this.memberBackends]) {
      for (const [key, entry] of cache) {
        if (sourceIds.includes(entry.sourceId)) cache.delete(key)
      }
    }
  }

  // ========== Configuration Refresh ==========

  /** Only legacy curated lists are updated from built-ins; live or hand-typed lists are never replaced here. */
  private syncBuiltinModels(aiSources: AISourcesConfig): void {
    if (aiSources.sources.length === 0) return

    let dirty = false
    const updatedSources = aiSources.sources.map(source => {
      const builtinModels = curatedBuiltinModels(source)
      if (!builtinModels) return source
      const existingIds = new Set(source.availableModels.map(model => model.id))
      const newModels = builtinModels.filter(m => !existingIds.has(m.id))
      if (newModels.length === 0) return source

      dirty = true
      console.log(`[AISourceManager] Syncing ${newModels.length} new model(s) to source "${source.name}":`, newModels.map(m => m.id).join(', '))

      return {
        ...source,
        availableModels: [...builtinModels]
      }
    })

    if (dirty) {
      const newConfig: AISourcesConfig = {
        ...aiSources,
        sources: updatedSources
      }
      saveConfig({ aiSources: newConfig } as any)
      console.log('[AISourceManager] Builtin models synced to config')
    }
  }

  /**
   * Refresh configuration for a specific source.
   *
   * Delegates to the provider's refreshConfig() to fetch the latest model
   * list from the remote API, then merges the result back into stored config.
   *
   * Only non-sensitive fields (availableModels, model, modelOverrides,
   * updatedAt) are written; encrypted tokens on disk are never touched.
   */
  async refreshSourceConfig(sourceId: string): Promise<CatalogRefreshResult> {
    await this.ensureInitialized()
    const source = this.getSourceConfig(sourceId)
    if (!source) {
      console.warn(`[AISourceManager] Catalog refresh refused: source=${sourceId} no longer exists`)
      return { success: false, error: 'Source not found' }
    }
    return this.startCatalogRefresh(source)
  }

  /**
   * One refresh of an account, given its decrypted state as the caller read it.
   * A saved endpoint change invalidates the in-flight refresh, even if a later
   * save restores the old values. Requests for the same endpoint share it.
   */
  private startCatalogRefresh(source: AISource): Promise<CatalogRefreshResult> {
    const sourceId = source.id
    const pending = this.catalogRefreshes.get(sourceId)
    if (pending && sameAccount(source, pending.source)) return pending.promise
    const refresh: ManagedCatalogRefresh = { source, promise: Promise.resolve({ success: true }) }
    this.catalogRefreshes.set(sourceId, refresh)
    const endpoint = source.authType === 'api-key' ? endpointVersion(source) : undefined
    refresh.promise = this.refreshSourceCatalog(sourceId, refresh)
      .then(result => {
        this.recordCatalogRead(refresh, endpoint, result.success ? !result.data?.degraded : result.data?.refused === true)
        return result
      }, (error: unknown) => {
        this.recordCatalogRead(refresh, endpoint, false)
        throw error
      })
      .finally(() => {
        if (this.catalogRefreshes.get(sourceId) === refresh) this.catalogRefreshes.delete(sourceId)
      })
    return refresh.promise
  }

  /** What a read tells the schedule; only the account's current refresh may say anything about its endpoint. */
  private recordCatalogRead(refresh: ManagedCatalogRefresh, endpoint: string | undefined, current: boolean): void {
    if (this.catalogRefreshes.get(refresh.source.id) !== refresh) return
    this.catalogSchedule.record(refresh.source.id, current, endpoint)
  }

  /**
   * Refresh the catalogs that are due (see CatalogSchedule). Nearly free when
   * none is, so any sign the user may be about to look at models can call it.
   * Saved changes reach every client through watchListedSources. Never rejects.
   */
  async refreshStaleCatalogs(reason: string): Promise<void> {
    try {
      await this.ensureInitialized()
      // The batch's one read of the configuration; every account is handed down from it.
      const sources = this.getDecryptedAiSources().sources
      this.catalogSchedule.retain(sources.map(source => source.id))
      const due = sources.filter(source => this.readsCatalog(source) && this.isCatalogDue(source))
      if (due.length === 0) return
      const generations = new Map(due.map(source => {
        const generation = this.accountGenerations.get(source.id) ?? ++this.nextAccountGeneration
        this.accountGenerations.set(source.id, generation)
        return [source.id, generation]
      }))

      let skipped = 0
      const results = await Promise.all(due.map(source => this.catalogSlots.run(async (): Promise<CatalogRefreshResult> => {
        try {
          // Another batch may have read it while this one waited for a slot, and an account
          // changed or removed meanwhile must not be asked with the key this batch saw.
          if ((this.accountGenerations.get(source.id) ?? 0) !== generations.get(source.id) || !this.isCatalogDue(source)) {
            skipped += 1
            return { success: true, data: { degraded: false } }
          }
          return await this.startCatalogRefresh(source)
        } catch (error) {
          console.error(`[AISourceManager] Catalog refresh threw for ${source.id} (${source.provider}):`, error)
          return { success: false, error: (error as Error).message }
        }
      })))
      const failed = due.filter((_, i) => !results[i].success).map(source => source.id)
      const degraded = due.filter((_, i) => results[i].success && results[i].data?.degraded).map(source => source.id)
      console.log(
        `[AISourceManager] Stale catalog refresh (${reason}): due=${due.length}/${sources.length} ` +
          `failed=[${failed.join(',')}] degraded=[${degraded.join(',')}]${skipped ? ` skipped=${skipped}` : ''}`
      )
    } catch (error) {
      console.error(`[AISourceManager] Stale catalog refresh (${reason}) aborted:`, error)
    }
  }

  getSavedSources(): Readonly<AISourcesConfig> {
    return this.savedSources
  }

  private updateCatalogAccounts(config: AISourcesConfig): void {
    const previous = this.savedSources.sources
    this.savedSources = config
    const { sources } = config
    if (sources === previous) return
    const byId = new Map(previous.map(source => [source.id, source]))
    for (const source of sources) {
      const before = byId.get(source.id)
      byId.delete(source.id)
      if (!before || (before !== source && (
        before.authType !== source.authType ||
        (source.authType === 'api-key' && !sameEndpoint(before, source))
      ))) {
        this.invalidateCatalogAccount(source.id)
        this.accountGenerations.set(source.id, ++this.nextAccountGeneration)
      }
    }
    for (const id of byId.keys()) {
      this.invalidateCatalogAccount(id)
      this.accountGenerations.delete(id)
    }
    if (byId.size > 0) this.catalogSchedule.retain(sources.map(source => source.id))
  }

  private invalidateCatalogAccount(sourceId: string): void {
    this.catalogRefreshes.delete(sourceId)
    this.catalogSchedule.resetEndpoint(sourceId)
    this.modelListFailures.delete(sourceId)
  }

  private isCatalogDue(source: AISource): boolean {
    return this.catalogSchedule.isDue(source.id, source.authType === 'api-key' ? endpointVersion(source) : undefined)
  }

  /** Whether a refresh of this account asks anyone anything: its provider's catalog, or an API-key account's endpoint. */
  private readsCatalog(source: AISource): boolean {
    return source.authType === 'api-key'
      ? readsLiveCatalog(source)
      : !!this.providers.get(source.provider)?.refreshConfig
  }

  private async refreshSourceCatalog(sourceId: string, refresh: ManagedCatalogRefresh): Promise<CatalogRefreshResult> {
    if (refresh.source.authType === 'api-key') return this.refreshApiKeyCatalog(refresh)

    // Capability check first — decide "unsupported" without an unrelated token
    // refresh. Uses the plain (non-decrypted) config since only provider type
    // is needed here.
    const source = this.getAiSourcesConfig().sources.find(s => s.id === sourceId)
    if (!source) {
      return { success: false, error: 'Source not found' }
    }

    const provider = this.providers.get(source.provider)
    if (!provider?.refreshConfig) {
      // Provider does not support refresh — not an error
      return { success: true }
    }

    // Renew an expired OAuth token before the provider calls its server;
    // providers never retry internally. Without this, a refresh scheduled at
    // startup runs against whatever token was on disk — expired after the app
    // was closed overnight — and the resulting 401 degrades the source to its
    // hardcoded fallback catalog for the rest of the session.
    const tokenResult = await this.ensureValidToken(sourceId)
    if (!tokenResult.success) {
      console.warn(`[AISourceManager] Catalog refresh authentication failed for ${source.id} (${source.provider}); offline reconstruction: ${Boolean(provider.getOfflineConfig)}`)
      if (!provider.getOfflineConfig) {
        return { success: false, error: tokenResult.error || 'Token refresh failed' }
      }
    }

    // Re-read decrypted config AFTER refresh so a rotated token is carried in.
    // Decrypted config is needed so providers can make authenticated API calls.
    const refreshed = this.getDecryptedAiSources().sources.find(s => s.id === sourceId)
    if (!refreshed) {
      console.warn(`[AISourceManager] Catalog refresh discarded after authentication: source=${sourceId} was removed`)
      return { success: false, error: 'Source not found' }
    }

    if (this.catalogRefreshes.get(sourceId) !== refresh) {
      console.warn(`[AISourceManager] Catalog refresh discarded before fetch: source=${sourceId} account changed`)
      return { success: false, error: 'Account changed during model refresh. Please retry.' }
    }
    refresh.source = refreshed
    // Build legacy config format that all providers consume
    const legacyConfig = this.buildLegacyOAuthConfig(refreshed)

    console.log(`[AISourceManager] Refreshing source "${source.name}" (${source.provider})`)

    const result = tokenResult.success
      ? await provider.refreshConfig(legacyConfig)
      : { success: true, data: provider.getOfflineConfig!(legacyConfig) }

    if (!result.success || !result.data) {
      console.warn(`[AISourceManager] Refresh failed for "${source.name}":`, result.error)
      return { success: false, error: result.error || 'Refresh failed' }
    }

    // Provider returns { [providerType]: { availableModels, modelNames, model, ... } }
    const providerData = (result.data as Record<string, any>)[source.provider]
    if (!providerData) {
      return { success: true } // No updates from provider
    }

    // Unreconciled fallback lists from other providers must not erase fetched metadata.
    if (providerData.degraded && !providerData.catalogReconciled) {
      console.warn(
        `[AISourceManager] Refresh degraded for "${source.name}" (${source.provider}): ` +
          `provider served a fallback catalog, keeping stored models and capabilities`
      )
      return { success: true, data: { degraded: true } }
    }

    // Convert provider's string[] + per-model maps to v2 ModelOption[]
    const modelIds: string[] = providerData.availableModels || []
    const catalogMaps = withLegacyCatalogOverrides(
      providerData,
      providerData.modelOverrides as Record<string, ModelCapabilityOverride> | undefined
    )
    const models: ModelOption[] = modelIds.map(id => catalogModel(id, catalogMaps))

    // Read fresh config from disk to avoid overwriting concurrent token rotations
    const freshAiSources = this.getAiSourcesConfig()
    const current = this.getSourceConfig(sourceId)
    if (this.catalogRefreshes.get(sourceId) !== refresh || !sameCredentials(current, refreshed)) {
      console.warn(`[AISourceManager] Discarded obsolete model catalog: source=${sourceId}`)
      return { success: false, error: 'Account changed during model refresh. Please retry.' }
    }
    const now = new Date().toISOString()

    const degraded = Boolean(providerData.degraded)
    let changed = false

    const updatedSources = freshAiSources.sources.map(s => {
      if (s.id !== sourceId) return s
      const next: AISource = {
        ...s,
        availableModels: models.length > 0 || providerData.catalogReconciled
          ? models.map(model => providerData.degraded
            ? { ...s.availableModels.find(item => item.id === model.id), ...model }
            : model)
          : s.availableModels,
        model: providerData.degraded || s.model !== refreshed.model ? s.model : (providerData.model || s.model),
        modelCatalogCache: providerData.modelCatalogCache ?? s.modelCatalogCache,
        modelOverrides: JSON.stringify(s.modelOverrides) === JSON.stringify(refreshed.modelOverrides)
          ? withoutServerValues(s.modelOverrides, models) : s.modelOverrides,
        updatedAt: now
      }
      const recorded = degraded || models.length === 0 ? next : recordCatalogChange(s, next, now)
      changed = catalogFingerprint(recorded) !== catalogFingerprint(s)
      return recorded
    })

    if (!changed) {
      return { success: true, data: { degraded } }
    }

    saveConfig({
      aiSources: {
        ...freshAiSources,
        sources: updatedSources
      }
    } as any)

    console.log(`[AISourceManager] Catalog ${degraded ? 'reconstructed offline' : 'refreshed'} for ${source.id} (${source.provider}): ${models.length} models, changed`)
    return { success: true, data: { degraded } }
  }

  /**
   * Read an API-key account's model list from its endpoint and fold it into
   * the account (see applyLiveCatalog), working from the account as the caller
   * read it: the configuration is read again only to write, and only if the
   * account still reaches the endpoint this read asked. A failed read never
   * touches the stored list: a refused key is recorded on the account, an
   * endpoint with no model list (404) is left alone until its URL or key
   * changes, anything else retries with growing waits (see CatalogSchedule).
   */
  private async refreshApiKeyCatalog(refresh: ManagedCatalogRefresh): Promise<CatalogRefreshResult> {
    const source = refresh.source
    if (!readsLiveCatalog(source)) return { success: true }

    const presets = getEnabledAuthProviderConfigs().flatMap(config => config.preset ? [config.preset] : [])
    const preset = presetOf(source, presets)
    let models: FetchedModel[]
    try {
      models = await fetchModelList({
        apiKey: source.apiKey!,
        apiUrl: source.apiUrl,
        modelsPath: preset?.modelsPath,
        timeoutMs: MODEL_LIST_TIMEOUT_MS
      })
    } catch (error) {
      return this.settleModelListFailure(refresh, error)
    }

    if (this.catalogRefreshes.get(source.id) !== refresh) {
      console.warn(`[AISourceManager] Discarded obsolete model list: source=${source.id}`)
      return { success: false, error: 'Account changed during model refresh. Please retry.' }
    }
    this.modelListFailures.delete(source.id)
    // A later form save must not resurrect a declaration this refresh superseded.
    if (modelListReadFrom(source.apiKey, source.apiUrl)) noteModelListRead(source.apiKey, source.apiUrl, models)
    const now = new Date().toISOString()
    const next = applyLiveCatalog(source, models, preset?.preferredModels, now)
    // An account that already says what the endpoint says needs no second look at the configuration.
    if (catalogStamp(next) === catalogStamp(source)) return { success: true, data: { degraded: false } }

    const stored = this.writableAccount(refresh)
    if (!stored) return { success: false, error: 'Account changed during model refresh. Please retry.' }
    const latest = applyLiveCatalog(stored.account, models, preset?.preferredModels, now)
    if (catalogStamp(latest) === catalogStamp(stored.account)) return { success: true, data: { degraded: false } }

    this.saveAccount(stored.config, latest)
    console.log(
      `[AISourceManager] Model list refreshed for ${source.id} (${source.provider}): ${models.length} listed, ` +
        `${latest.availableModels.length} stored${latest.model !== stored.account.model ? ', account model replaced' : ''}`
    )
    return { success: true, data: { degraded: false } }
  }

  /**
   * The latest saved state of the account a read is about to change, or null
   * when the read no longer belongs to it: nothing a person or a rotation just
   * wrote is overwritten, and an answer for a replaced key or endpoint is dropped.
   * The configuration is kept exactly as saved (only this account's key is
   * decrypted, to compare), since writing back every other account's decrypted
   * credentials would replace one that could not be decrypted with nothing.
   */
  private writableAccount(refresh: ManagedCatalogRefresh): { config: AISourcesConfig; account: AISource } | null {
    const sourceId = refresh.source.id
    const config = this.getAiSourcesConfig()
    const account = config.sources.find(candidate => candidate.id === sourceId)
    const decrypted = account?.apiKey ? { ...account, apiKey: decryptString(account.apiKey) } : account
    if (this.catalogRefreshes.get(sourceId) !== refresh || !account || !decrypted || !sameEndpoint(decrypted, refresh.source)) {
      console.warn(`[AISourceManager] Discarded obsolete model list: source=${sourceId}`)
      return null
    }
    return { config, account }
  }

  /** Save `account` among the others exactly as `config` holds them. */
  private saveAccount(config: AISourcesConfig, account: AISource): AISourcesConfig {
    const aiSources = { ...config, sources: config.sources.map(item => item.id === account.id ? account : item) }
    saveConfig({ aiSources })
    return aiSources
  }

  private settleModelListFailure(refresh: ManagedCatalogRefresh, error: unknown): CatalogRefreshResult {
    const source = refresh.source
    if (this.catalogRefreshes.get(source.id) !== refresh) {
      console.warn(`[AISourceManager] Discarded obsolete model list failure: source=${source.id}`)
      return { success: false, error: 'Account changed during model refresh. Please retry.' }
    }
    const code = error instanceof ModelFetchError ? error.code : 'MODEL_FETCH_FAILED'
    const detail = error instanceof ModelFetchError ? error.detail : undefined

    const signature = `${endpointVersion(source)}|${code}|${detail ?? ''}`
    if (this.modelListFailures.get(source.id) !== signature) {
      this.modelListFailures.set(source.id, signature)
      console.warn(
        `[AISourceManager] Model list read failed: source=${source.id} (${source.provider}) ${code}` +
          (detail ? ` "${detail}"` : '') +
          (code === 'MODEL_FETCH_NOT_FOUND' ? '; not asked again until its URL or key changes' : '')
      )
    }

    if (code === 'MODEL_FETCH_NOT_FOUND') {
      this.catalogSchedule.park(source.id, endpointVersion(source))
      return { success: true, data: { degraded: true } }
    }
    if (code === 'MODEL_FETCH_UNAUTHORIZED') {
      const at = new Date().toISOString()
      // The same refusal again changes nothing, so it costs no read of the configuration.
      if (withKeyRejected(source, detail, at) !== source) {
        const stored = this.writableAccount(refresh)
        if (!stored) return { success: false, error: 'Account changed during model refresh. Please retry.' }
        const rejected = withKeyRejected(stored.account, detail, at)
        if (rejected !== stored.account) this.saveAccount(stored.config, rejected)
      }
      return { success: false, error: detail || code, data: { degraded: false, refused: true } }
    }
    return { success: false, error: detail || code }
  }

  async refreshAllConfigs(): Promise<ModelRefreshSummary> {
    await this.ensureInitialized()
    const aiSources = this.getAiSourcesConfig()
    const summary: ModelRefreshSummary = { degradedSourceIds: [], failedSourceIds: [] }

    const results = await Promise.all(aiSources.sources.map(source => this.catalogSlots.run(async () => {
      try {
        return await this.refreshSourceConfig(source.id)
      } catch (error) {
        console.error(`[AISourceManager] Failed to refresh ${source.name}:`, error)
        return null
      }
    })))
    aiSources.sources.forEach((source, index) => {
      const result = results[index]
      if (!result?.success) summary.failedSourceIds.push(source.id)
      else if (result.data?.degraded) summary.degradedSourceIds.push(source.id)
    })
    return summary
  }

  // ========== Metered Quota ==========

  /**
   * Report the current metered quota for a source. The provider owns the
   * semantics: it queries its own server with a fresh token and returns a
   * uniform AuthQuotaSnapshot. A provider that is not OAuth or lacks getQuota()
   * has no quota concept and returns `data: null` (unsupported, not an error).
   */
  async getSourceQuota(sourceId: string): Promise<ProviderResult<AuthQuotaSnapshot | null>> {
    await this.ensureInitialized()

    // Capability check first — decide "unsupported" without an unrelated token
    // refresh. Uses the plain (non-decrypted) config since only provider type is
    // needed here.
    const source = this.getAiSourcesConfig().sources.find(s => s.id === sourceId)
    if (!source) {
      return { success: false, error: 'Source not found' }
    }

    const provider = this.providers.get(source.provider)
    if (!provider || !this.isOAuthProvider(provider) || !provider.getQuota) {
      return { success: true, data: null }
    }

    // Renew an expired OAuth token before the provider calls its server;
    // providers never retry internally.
    const tokenResult = await this.ensureValidToken(sourceId)
    if (!tokenResult.success) {
      return { success: false, error: tokenResult.error || 'Token refresh failed' }
    }

    // Re-read decrypted config AFTER refresh so a rotated token is carried in.
    const refreshed = this.getDecryptedAiSources().sources.find(s => s.id === sourceId)
    if (!refreshed) {
      return { success: false, error: 'Source not found' }
    }

    const legacyConfig = this.buildLegacyOAuthConfig(refreshed)
    const result = await provider.getQuota(legacyConfig)
    if (!result.success) {
      console.warn(`[AISourceManager] Quota fetch failed for "${refreshed.name}":`, result.error)
      return { success: false, error: result.error || 'Quota fetch failed' }
    }

    return { success: true, data: result.data ?? null }
  }

  // ========== Helper Methods ==========

  private isOAuthProvider(provider: AISourceProvider): provider is OAuthAISourceProvider {
    return 'startLogin' in provider && 'completeLogin' in provider
  }

  /**
   * Build legacy OAuth config format for provider.getBackendConfig()
   * Converts v2 AISource to v1 format expected by OAuth providers.
   *
   * IMPORTANT — single source of truth for model-derived fields:
   *   Some providers (e.g. claude, github-copilot) derive other fields from
   *   `model` inside getBackendConfig() — for example, claude.provider adds
   *   the `context-1m-2025-08-07` anthropic-beta header iff the model has a
   *   `[1m]` suffix; github-copilot picks the Anthropic vs OpenAI endpoint
   *   based on `model.startsWith('claude-')`.
   *
   *   When a per-app override model is in play, we MUST substitute it into
   *   the legacy config BEFORE handing it to the provider — otherwise the
   *   provider sees the source's default model, computes derived fields
   *   against that, and any later `config.model = overrideModel` patch is
   *   incomplete (model field is right, headers/url are wrong). That mismatch
   *   has caused production 429s when the source default was a `[1m]` variant
   *   but a digital human override picked a non-1m model: the request body
   *   carried the non-1m model id, but the header still requested the 1m beta,
   *   pinning the call to the long-context billing tier.
   *
   * @param source         The v2 AISource record
   * @param overrideModel  Optional per-call model override (e.g. from an
   *                       app's userOverrides.modelId). When provided, it
   *                       fully replaces source.model in the legacy config
   *                       so all derived fields are computed against it.
   */
  private buildLegacyOAuthConfig(source: AISource, overrideModel?: string): any {
    const effectiveModel = overrideModel || source.model
    return {
      current: source.provider,
      [source.provider]: {
        sourceId: source.id,
        apiUrl: source.apiUrl,
        accountId: source.accountId,
        profileArn: source.profileArn,
        loggedIn: true,
        user: source.user,
        model: effectiveModel,
        // Runtime-tolerant: a legacy or externally written source can omit the
        // list, and a throw here would abort logout before the source is deleted.
        availableModels: (source.availableModels || []).map(m => m.id),
        modelNames: Object.fromEntries((source.availableModels || []).map(m => [m.id, m.name])),
        modelCapabilities: Object.fromEntries((source.availableModels || []).filter(m => m.capabilities).map(m => [m.id, m.capabilities])),
        modelVision: Object.fromEntries((source.availableModels || []).filter(m => typeof m.supportsVision === 'boolean').map(m => [m.id, m.supportsVision])),
        modelAudioInput: Object.fromEntries((source.availableModels || []).filter(m => typeof m.audioInput === 'boolean').map(m => [m.id, m.audioInput])),
        modelPresentation: presentationMap(source.availableModels || []),
        modelCatalogCache: source.modelCatalogCache,
        accessToken: source.accessToken,
        refreshToken: source.refreshToken,
        tokenExpires: source.tokenExpires,
        // A provider handles a credential from its own login as any account's, whichever card holds it.
        ...(source.managedBy && !source.signedInWith ? { managedBy: source.managedBy } : {})
      }
    }
  }

  /**
   * Get AISourcesConfig with decrypted tokens and API keys
   */
  private getDecryptedAiSources(): AISourcesConfig {
    const aiSources = this.getAiSourcesConfig()

    const decryptedSources = aiSources.sources.map(source => {
      const decrypted = { ...source }

      if (source.authType === 'api-key' && source.apiKey) {
        decrypted.apiKey = decryptString(source.apiKey)
      }
      if (source.authType === 'oauth') {
        if (source.accessToken) {
          decrypted.accessToken = decryptString(source.accessToken)
        }
        if (source.refreshToken) {
          decrypted.refreshToken = decryptString(source.refreshToken)
        }
      }

      return decrypted
    })

    return {
      ...aiSources,
      sources: decryptedSources
    }
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

let managerInstance: AISourceManager | null = null

export function peekSavedSources(): Readonly<AISourcesConfig> | undefined {
  return managerInstance?.getSavedSources()
}

export function getAISourceManager(): AISourceManager {
  if (!managerInstance) {
    managerInstance = new AISourceManager()
  }
  return managerInstance
}

export { AISourceManager }
