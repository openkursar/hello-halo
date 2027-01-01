/**		      	    				  	  	  	 		 		       	 	 	         	 	    					 
 * Config Service - Manages application configuration
 */

import { app } from 'electron'
import { dirname, join } from 'path'
import { homedir } from 'os'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'fs'
import { v4 as uuidv4 } from 'uuid'
import { getDataFolderName, getProductFederationGatewayUrl, getServiceDefaults } from './product-config'
import { isServerMode } from './runtime-mode'

// Import analytics config type
import type { AnalyticsConfig } from '../services/analytics/types'
import type {
  AISourcesConfig,
  AISource,
  LegacyAISourcesConfig,
  OAuthSourceConfig,
  CustomSourceConfig,
  ModelOption
} from '../../shared/types'
import { DEFAULT_MODEL } from '../../shared/types'
import { getGroupEnvelopeSignature, normalizeGroups } from '../../shared/ai-groups'
import type { CcRuntimeConfig } from '../../shared/types/cc-runtime'
import type { RuntimeConfig } from '../../shared/types/external-runtime'
import { BUILTIN_PROVIDERS, getBuiltinProvider } from '../../shared/constants'
import { applyNewToolsetDefaults } from '../../shared/constants/toolsets'
import {
  DEFAULT_MAX_TURNS,
  LEGACY_DEFAULT_MAX_TURNS,
  LEGACY_TEAM_DEFAULT_FORWARD_DEPTH,
} from '../../shared/constants/agent-limits'
import { decryptString } from './secure-storage.service'
import {
  encryptConfigFields,
  decryptConfigFields,
  configHasUnmigratedCredentials,
  applyFailedDecodeGuard,
  type CredentialDecodeFailure,
} from './config-encryption'
import { encodeForStorage, decodeFromStorage, needsKeyMigration } from './crypto-envelope'
import { isCredentialAtRestSafe } from './credential-safety'

// ============================================================================
// ENCRYPTED DATA MIGRATION
// ============================================================================
// v1.2.10 and earlier used Electron's safeStorage to encrypt API keys/tokens.
// v1.2.12 removed encryption (causes macOS Keychain prompts) but kept decryption
// for backward compatibility. However, if decryption fails (Keychain unavailable,
// cross-machine migration, data corruption), decryptString() returns empty string,
// causing the app to think no API key is configured.
//
// This migration runs once at startup (before any service reads config) to:
// 1. Detect encrypted values (enc: prefix)
// 2. Attempt decryption
// 3. On success, re-store via encodeForStorage — plaintext on open-source
//    builds, v2 envelope on enterprise (so a decrypted secret is never left in
//    plaintext at rest); on failure, preserve the original value (recoverable)
// 4. Ensure subsequent reads get valid data
// ============================================================================

const ENCRYPTED_PREFIX = 'enc:'

interface MigrationResult {
  migrated: boolean
  fields: string[]
  failures: string[]
}

/**
 * Check if a value is encrypted (has enc: prefix)
 */
function isEncryptedValue(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX)
}

/**
 * Attempt to decrypt a value and return the result
 * @returns { success: true, value: decrypted } or { success: false }
 */
function tryDecrypt(value: string): { success: true; value: string } | { success: false } {
  const decrypted = decryptString(value)

  // decryptString returns empty string on failure, or the original value if not encrypted
  // For encrypted values, success means we got a non-empty, non-enc: prefixed result
  if (decrypted && !decrypted.startsWith(ENCRYPTED_PREFIX)) {
    return { success: true, value: decrypted }
  }

  return { success: false }
}

/**
 * Migrate encrypted credentials to plaintext
 *
 * This function reads the config file directly (bypassing getConfig() to avoid
 * triggering decryption in ai-sources/manager.ts) and migrates any encrypted
 * values to plaintext.
 *
 * Called once at app startup, before any IPC handlers are registered.
 */
function migrateEncryptedCredentials(): void {
  const configPath = getConfigPath()

  if (!existsSync(configPath)) {
    return // No config file, nothing to migrate
  }

  let parsed: Record<string, any>
  try {
    const content = readFileSync(configPath, 'utf-8')
    parsed = JSON.parse(content)
  } catch (error) {
    console.error('[Config Migration] Failed to read config file:', error)
    return // Don't block startup on migration failure
  }

  const result: MigrationResult = {
    migrated: false,
    fields: [],
    failures: []
  }

  // Re-store a successfully decrypted legacy value. encodeForStorage keeps the
  // at-rest contract: open-source builds get plaintext (unchanged), while
  // enterprise (credentialAtRestSafe) builds get the v2 envelope directly — so
  // this startup pass never leaves a decrypted secret in plaintext on disk
  // waiting for the later re-encryption idle task.
  const restore = (plain: string): string => encodeForStorage(plain)

  // 1. Migrate legacy api.apiKey (if exists and encrypted)
  if (parsed.api && isEncryptedValue(parsed.api.apiKey)) {
    const decryptResult = tryDecrypt(parsed.api.apiKey)
    if (decryptResult.success) {
      parsed.api.apiKey = restore(decryptResult.value)
      result.migrated = true
      result.fields.push('api.apiKey')
    } else {
      // Non-destructive: leave the original enc: value on disk so a transient
      // safeStorage failure (locked Keychain, etc.) can recover on a later run
      // instead of wiping a recoverable credential.
      result.failures.push('api.apiKey')
    }
  }

  // 2. Migrate aiSources.custom.apiKey
  if (parsed.aiSources?.custom && isEncryptedValue(parsed.aiSources.custom.apiKey)) {
    const decryptResult = tryDecrypt(parsed.aiSources.custom.apiKey)
    if (decryptResult.success) {
      parsed.aiSources.custom.apiKey = restore(decryptResult.value)
      result.migrated = true
      result.fields.push('aiSources.custom.apiKey')
    } else {
      result.failures.push('aiSources.custom.apiKey')
    }
  }

  // 3. Migrate OAuth provider tokens (accessToken, refreshToken)
  // OAuth providers are stored as aiSources[providerName] where providerName != 'current' and != 'custom'
  if (parsed.aiSources && typeof parsed.aiSources === 'object') {
    for (const [key, value] of Object.entries(parsed.aiSources)) {
      // Skip non-provider keys
      if (key === 'current' || key === 'custom' || !value || typeof value !== 'object') {
        continue
      }

      const provider = value as Record<string, any>

      // Migrate accessToken
      if (isEncryptedValue(provider.accessToken)) {
        const decryptResult = tryDecrypt(provider.accessToken)
        if (decryptResult.success) {
          provider.accessToken = restore(decryptResult.value)
          result.migrated = true
          result.fields.push(`aiSources.${key}.accessToken`)
        } else {
          result.failures.push(`aiSources.${key}.accessToken`)
        }
      }

      // Migrate refreshToken
      if (isEncryptedValue(provider.refreshToken)) {
        const decryptResult = tryDecrypt(provider.refreshToken)
        if (decryptResult.success) {
          provider.refreshToken = restore(decryptResult.value)
          result.migrated = true
          result.fields.push(`aiSources.${key}.refreshToken`)
        } else {
          result.failures.push(`aiSources.${key}.refreshToken`)
        }
      }
    }
  }

  // Save migrated config only when at least one value was successfully
  // converted. Pure-failure runs intentionally write nothing, leaving the
  // original enc: values on disk for a later recovery attempt.
  if (result.migrated) {
    try {
      writeFileSync(configPath, JSON.stringify(parsed, null, 2))
      if (result.fields.length > 0) {
        console.log(`[Config Migration] Successfully migrated: ${result.fields.join(', ')}`)
      }
    } catch (error) {
      console.error('[Config Migration] Failed to save migrated config:', error)
      // Don't throw - let the app continue, user can re-enter credentials
    }
  }

  if (result.failures.length > 0) {
    console.warn(
      `[Config Migration] Could not decrypt (preserved on disk): ${result.failures.join(', ')}. ` +
        'Original values are kept so a transient failure can recover; the user is alerted to re-enter if it persists.'
    )
  }
}

// ============================================================================
// AI SOURCES V1 → V2 MIGRATION (ONE-TIME, PERSISTED)
// ============================================================================
// v1 stored aiSources as { current, custom: { apiKey, ... }, [provider]: { ... } }
// v2 uses { version: 2, currentId, sources: AISource[] }
//
// Previously, migrateAiSourcesToV2() ran inside every getConfig() call without
// persisting results to disk, generating a new UUID each time. This caused:
// 1. Redundant migration on every config read (~6+ times during startup)
// 2. Different currentId seen by different callers (UUID instability)
//
// This function runs once at startup and writes the result to disk, so
// subsequent getConfig() calls see version:2 and skip migration entirely.
// ============================================================================

/**
 * One-time migration: convert v1 aiSources to v2 format and persist to disk.
 *
 * Reads the config file directly (like migrateEncryptedCredentials), applies
 * the migration, and writes back. After this, the file has version:2 and
 * migrateAiSourcesToV2() in getConfig() becomes a no-op (isV2AiSources check).
 *
 * Safe to call multiple times — skips if already v2.
 */
function migrateAiSourcesToV2OnDisk(): void {
  const configPath = getConfigPath()

  if (!existsSync(configPath)) {
    return // No config file, nothing to migrate
  }

  let parsed: Record<string, any>
  try {
    const content = readFileSync(configPath, 'utf-8')
    parsed = JSON.parse(content)
  } catch (error) {
    console.error('[Config Migration] Failed to read config for v2 aiSources migration:', error)
    return
  }

  // Already v2 — nothing to do
  if (isV2AiSources(parsed?.aiSources)) {
    return
  }

  // Run the existing migration logic (produces v2 in-memory)
  const migrated = migrateAiSourcesToV2(parsed)

  // Only persist if migration produced sources or the file had v1 data
  // (even an empty sources array with version:2 is valid — means nothing to migrate)
  parsed.aiSources = migrated

  try {
    writeFileSync(configPath, JSON.stringify(parsed, null, 2))
    console.log('[Config Migration] Persisted v2 aiSources to disk:', {
      sourceCount: migrated.sources.length,
      currentId: migrated.currentId
    })
  } catch (error) {
    console.error('[Config Migration] Failed to persist v2 aiSources:', error)
    // Non-fatal: getConfig() will still do in-memory migration as fallback
  }
}

// ============================================================================
// WECOM BOT → IM CHANNEL INSTANCES MIGRATION
// ============================================================================
// Old format: config.wecomBot (single) + config.imChannels.defaultAppId
// New format: config.imChannels.instances[] (multi-instance, each binds an appId)
//
// Migration runs once at startup. The old `wecomBot` key is removed after migration.
// ============================================================================

/**
 * Migrate legacy single wecomBot config to multi-instance imChannels.instances[].
 * Safe to call multiple times — skips if already migrated.
 */
function migrateWecomBotToImChannelInstances(): void {
  const configPath = getConfigPath()
  if (!existsSync(configPath)) return

  let parsed: Record<string, any>
  try {
    const content = readFileSync(configPath, 'utf-8')
    parsed = JSON.parse(content)
  } catch {
    return
  }

  // Already has instances — nothing to do
  if (Array.isArray(parsed.imChannels?.instances) && parsed.imChannels.instances.length > 0) {
    return
  }

  const wecomBot = parsed.wecomBot
  if (!wecomBot || (!wecomBot.botId && !wecomBot.secret)) {
    return // No legacy config to migrate
  }

  const defaultAppId =
    parsed.imChannels?.defaultAppId ??
    (wecomBot as any)?.defaultAppId // backward compat

  const instance = {
    id: uuidv4(),
    type: 'wecom-bot',
    enabled: wecomBot.enabled ?? false,
    appId: defaultAppId ?? '',
    config: {
      botId: wecomBot.botId ?? '',
      secret: wecomBot.secret ?? '',
      wsUrl: wecomBot.wsUrl ?? '',
    },
  }

  // Write migrated config
  if (!parsed.imChannels || typeof parsed.imChannels !== 'object') {
    parsed.imChannels = {}
  }
  parsed.imChannels.instances = [instance]

  // Remove legacy keys
  delete parsed.wecomBot
  delete parsed.imChannels.defaultAppId

  try {
    writeFileSync(configPath, JSON.stringify(parsed, null, 2))
    console.log('[Config Migration] Migrated wecomBot → imChannels.instances:', {
      instanceId: instance.id,
      appId: instance.appId || '(none)',
      enabled: instance.enabled,
    })
  } catch (error) {
    console.error('[Config Migration] Failed to persist wecomBot migration:', error)
  }
}

// ============================================================================
// DEFAULT TOOLSETS CARRY-FORWARD
// ============================================================================
// A saved `lastToolsets` is the user's own choice, but it predates any toolset
// that became a default later. Each new default is added to it once, and
// `toolsetDefaultsSeen` records that it was offered so turning it off sticks.
// ============================================================================

function applyNewToolsetDefaultsOnDisk(): void {
  const configPath = getConfigPath()
  if (!existsSync(configPath)) return

  let parsed: Record<string, any>
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf-8'))
  } catch (error) {
    console.error('[Config Migration] Skipped default toolsets: config unreadable, will retry next start:', (error as Error).message)
    return
  }

  const saved: string[] | undefined = Array.isArray(parsed.lastToolsets) ? parsed.lastToolsets : undefined
  const previousSeen: string[] | undefined = Array.isArray(parsed.toolsetDefaultsSeen)
    ? parsed.toolsetDefaultsSeen
    : undefined
  const result = applyNewToolsetDefaults(saved, previousSeen)
  if (previousSeen && result.seen.length === previousSeen.length) return

  const added = saved && result.lastToolsets ? result.lastToolsets.filter(id => !saved.includes(id)) : []
  if (result.lastToolsets) parsed.lastToolsets = result.lastToolsets
  parsed.toolsetDefaultsSeen = result.seen

  try {
    writeFileSync(configPath, JSON.stringify(parsed, null, 2))
    console.log('[Config Migration] Recorded default toolsets:', { seen: result.seen, addedToLastToolsets: added })
  } catch (error) {
    console.error('[Config Migration] Failed to persist default toolsets:', error)
  }
}

// ============================================================================
// LEGACY MAX TURNS UPGRADE
// ============================================================================
// Configs saved before the default rose to DEFAULT_MAX_TURNS still carry the
// old default, which silently caps every session. It is raised once; the
// marker keeps a value the user sets afterwards from being touched again.
// ============================================================================

function upgradeLegacyMaxTurnsOnDisk(): void {
  const configPath = getConfigPath()
  if (!existsSync(configPath)) return

  let parsed: Record<string, any>
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf-8'))
  } catch {
    return
  }

  const agent = parsed.agent && typeof parsed.agent === 'object' ? parsed.agent : {}
  if (agent.maxTurnsDefaultUpgraded) return

  const upgraded = agent.maxTurns === LEGACY_DEFAULT_MAX_TURNS
  parsed.agent = {
    ...agent,
    ...(upgraded ? { maxTurns: DEFAULT_MAX_TURNS } : {}),
    maxTurnsDefaultUpgraded: true,
  }

  try {
    writeFileSync(configPath, JSON.stringify(parsed, null, 2))
    if (upgraded) {
      console.log(`[Config Migration] Raised legacy maxTurns ${LEGACY_DEFAULT_MAX_TURNS} → ${DEFAULT_MAX_TURNS}`)
    }
  } catch (error) {
    console.error('[Config Migration] Failed to persist maxTurns upgrade:', error)
  }
}

// ============================================================================
// LEGACY TEAM FORWARD DEPTH CLEANUP
// ============================================================================
// Settings used to write both team circuit limits on every blur, so touching
// either field stored the then-default 8 without the user choosing it. That
// value is removed once so it follows the new default; any other stored value
// is a real choice and stays. The marker keeps a later choice of 8 untouched.
// ============================================================================

function clearLegacyTeamForwardDepthOnDisk(): void {
  const configPath = getConfigPath()
  if (!existsSync(configPath)) return

  let parsed: Record<string, any>
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf-8'))
  } catch {
    return
  }

  if (parsed.teamForwardDepthDefaultCleared) return

  const agent = parsed.agent && typeof parsed.agent === 'object' ? parsed.agent : {}
  const limits = agent.teamCircuitLimits && typeof agent.teamCircuitLimits === 'object'
    ? agent.teamCircuitLimits
    : undefined
  const cleared = limits?.maxForwardDepth === LEGACY_TEAM_DEFAULT_FORWARD_DEPTH

  if (cleared && limits) {
    const { maxForwardDepth: _removed, ...rest } = limits
    if (Object.keys(rest).length > 0) {
      parsed.agent = { ...agent, teamCircuitLimits: rest }
    } else {
      const { teamCircuitLimits: _emptied, ...agentRest } = agent
      parsed.agent = agentRest
    }
  }
  parsed.teamForwardDepthDefaultCleared = true

  try {
    writeFileSync(configPath, JSON.stringify(parsed, null, 2))
    if (cleared) {
      console.log(`[Config Migration] Cleared legacy team maxForwardDepth ${LEGACY_TEAM_DEFAULT_FORWARD_DEPTH}`)
    }
  } catch (error) {
    console.error('[Config Migration] Failed to clear legacy team maxForwardDepth:', error)
  }
}

// ============================================================================
// EMAIL CHANNEL SEED
// ============================================================================
// Enterprise builds declare their corporate SMTP endpoint in product.json
// `serviceDefaults.email`. It is written into the user's config once so the
// settings form opens with real, editable values, and so every consumer
// (settings test, notification send, email MCP) resolves one identical config.
//
// Seeding only ever creates the block. An existing block is left untouched —
// including values the user deliberately cleared.
// ============================================================================

function seedEmailChannelDefaults(): void {
  const defaults = getServiceDefaults()?.email
  if (!defaults) return

  const configPath = getConfigPath()
  if (!existsSync(configPath)) return

  let parsed: Record<string, any>
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf-8'))
  } catch {
    return
  }

  if (parsed.notificationChannels?.email) return

  parsed.notificationChannels = {
    ...parsed.notificationChannels,
    email: { enabled: false, ...defaults },
  }

  try {
    writeFileSync(configPath, JSON.stringify(parsed, null, 2))
    console.log('[Config Seed] Seeded email channel from product.json:', {
      host: defaults.smtp?.host ?? '(none)',
      port: defaults.smtp?.port ?? '(none)',
    })
  } catch (error) {
    console.error('[Config Seed] Failed to persist email channel defaults:', error)
  }
}

// ============================================================================
// API Config Change Notification (Callback Pattern)
// ============================================================================
// When API config changes (provider/apiKey/apiUrl), subscribers are notified.
// This allows agent.service to invalidate sessions without circular dependency.
// agent.service imports onApiConfigChange (agent → config, existing direction)
// config.service calls registered callbacks (no import from agent)
// ============================================================================

export interface ApiConfigChange {
  sourceIds?: string[]
  selectionChanged?: boolean
}

type ApiConfigChangeHandler = (change?: ApiConfigChange) => void
const apiConfigChangeHandlers: ApiConfigChangeHandler[] = []

type AiSourcesConfigChangeHandler = (sources: AISourcesConfig | undefined) => void
const aiSourcesConfigChangeHandlers = new Set<AiSourcesConfigChangeHandler>()

/** Saved account/group snapshots for memory-only routing; does not invalidate engine sessions. */
export function onAiSourcesConfigChange(handler: AiSourcesConfigChangeHandler): () => void {
  aiSourcesConfigChangeHandlers.add(handler)
  return () => { aiSourcesConfigChangeHandlers.delete(handler) }
}

// ============================================================================
// CREDENTIALS GENERATION COUNTER
// ============================================================================
// The global epoch is reserved for legacy API changes. Source epochs track
// independent managed accounts and are retained only while a source exists.
// ============================================================================

let credentialsGeneration = 0
let nextSourceCredentialsGeneration = 0
const sourceCredentialsGenerations = new Map<string, number>()

function syncSourceCredentialsGenerations(aiSources?: AISourcesConfig): void {
  // A group's id stands for it the way an account's does: a session on it is stale when what it took from the group changed.
  const sourceIds = new Set([...(aiSources?.sources.map(source => source.id) ?? []), ...(aiSources?.groups?.map(group => group.id) ?? [])])
  for (const id of sourceCredentialsGenerations.keys()) {
    if (!sourceIds.has(id)) sourceCredentialsGenerations.delete(id)
  }
  for (const id of sourceIds) {
    if (!sourceCredentialsGenerations.has(id)) {
      sourceCredentialsGenerations.set(id, ++nextSourceCredentialsGeneration)
    }
  }
}

/** No disk reads; a deleted source has no epoch and re-adding it gets a fresh one. */
export function getCredentialsGeneration(): number
export function getCredentialsGeneration(sourceId: string): string
export function getCredentialsGeneration(sourceId: string | undefined): number | string
export function getCredentialsGeneration(sourceId?: string): number | string {
  return sourceId === undefined
    ? credentialsGeneration
    : JSON.stringify([credentialsGeneration, sourceId, sourceCredentialsGenerations.get(sourceId) ?? 0])
}

// Tracks sensitive fields that could not be decoded at rest. The consumer gets
// an empty value, but the original ciphertext is kept here so saveConfig's write
// guard never persists empty over a recoverable credential, and the renderer can
// alert the user to re-enter it. Process-scoped; getConfig() rebuilds it per read.

const failedDecode = new Map<string, { label: string; ciphertext: string }>()

/** Paths already pushed to the renderer, so the live alert fires once per field. */
const alertedCredentialPaths = new Set<string>()

/** Renderer-facing failure record (never carries ciphertext). */
export interface CredentialDecodeFailureInfo {
  path: string
  label: string
}

type CredentialFailureNotifier = (failures: CredentialDecodeFailureInfo[]) => void
let credentialFailureNotifier: CredentialFailureNotifier | null = null

/**
 * Register the transport-aware notifier used to push newly-detected credential
 * decode failures to clients (IPC renderer + remote WS). Foundation stays
 * decoupled from the http/ipc tiers via this seam, mirroring onApiConfigChange.
 */
export function setCredentialFailureNotifier(fn: CredentialFailureNotifier | null): void {
  credentialFailureNotifier = fn
}

/**
 * Refresh the failed-decode map from the supplied decrypt report and push any
 * newly-seen failures to the registered notifier exactly once.
 */
function syncCredentialDecodeFailures(failures: CredentialDecodeFailure[]): void {
  // Diagnostics: one line per failed field with its storage-format reason and
  // recovery path — never the ciphertext. Enough to root-cause from a shipped
  // log without another round of guesswork.
  for (const f of failures) {
    console.warn(
      `[Config] Credential decode failed: path=${f.path} reason=${f.reason} recovery=${f.recoverable}`,
    )
  }

  // Auto-recoverable secrets (device identity, named tunnel) are re-minted by
  // their consumer, so they are neither preserved on disk nor surfaced to the
  // user. Excluding them from the failed-decode map lets the empty in-memory
  // value flow through, which is exactly what triggers the consumer to re-issue.
  const userFailures = failures.filter(f => f.recoverable === 'user')

  failedDecode.clear()
  for (const f of userFailures) {
    failedDecode.set(f.path, { label: f.label, ciphertext: f.ciphertext })
  }

  if (!credentialFailureNotifier) return
  const fresh = userFailures.filter(f => !alertedCredentialPaths.has(f.path))
  if (fresh.length === 0) return
  try {
    credentialFailureNotifier(fresh.map(f => ({ path: f.path, label: f.label })))
    for (const f of fresh) alertedCredentialPaths.add(f.path)
  } catch (err) {
    console.error('[Config] Credential failure notifier threw:', (err as Error).message)
  }
}

/**
 * Current credential fields that could not be decoded, for the renderer alert.
 * Refreshes from disk first so a late-subscribing client (or one that pulls on
 * mount) always sees the authoritative state. Never returns ciphertext.
 */
export function getCredentialDecodeFailures(): CredentialDecodeFailureInfo[] {
  getConfig()
  return Array.from(failedDecode, ([path, info]) => ({ path, label: info.label }))
}

/**
 * Register a callback to be notified when API config changes.
 * Used by agent.service to invalidate sessions on config change.
 *
 * @returns Unsubscribe function
 */
export function onApiConfigChange(handler: ApiConfigChangeHandler): () => void {
  apiConfigChangeHandlers.push(handler)
  return () => {
    const idx = apiConfigChangeHandlers.indexOf(handler)
    if (idx >= 0) apiConfigChangeHandlers.splice(idx, 1)
  }
}

// ============================================================================
// Network config change subscribers
// Notified synchronously when network.proxy is saved, so proxy-fetch can keep
// an in-memory cache instead of reading config.json on every request.
// ============================================================================

/** Payload delivered to network config change subscribers */
export interface NetworkConfigPayload {
  proxy: string | undefined
  browserUseProxy: boolean
  imUseProxy: boolean
  noProxy: string | undefined
  proxyOnly: string[] | undefined
  requireProxyForOAuth: boolean
}

type NetworkConfigChangeHandler = (network: NetworkConfigPayload) => void
const networkConfigChangeHandlers: NetworkConfigChangeHandler[] = []

/**
 * Register a callback to be notified when network config changes.
 * Called synchronously inside saveConfig so the cache is hot before the
 * next proxyFetch() call.
 *
 * @returns Unsubscribe function
 */
export function onNetworkConfigChange(handler: NetworkConfigChangeHandler): () => void {
  networkConfigChangeHandlers.push(handler)
  return () => {
    const idx = networkConfigChangeHandlers.indexOf(handler)
    if (idx >= 0) networkConfigChangeHandlers.splice(idx, 1)
  }
}

// ============================================================================
// Agent config change subscribers
// Notified synchronously when agent config is saved, so modules like http-logger
// can update their in-memory state without reading config.json on every request.
// ============================================================================

type AgentConfigChangeHandler = (agent: HaloConfig['agent']) => void
const agentConfigChangeHandlers: AgentConfigChangeHandler[] = []
let agentEngineChoiceRevision = 0

/** Explicit settings choices supersede a pending install even when the value is unchanged. */
export function recordAgentEngineChoice(): void { agentEngineChoiceRevision++ }
export function getAgentEngineChoiceRevision(): number { return agentEngineChoiceRevision }

/**
 * Register a callback to be notified when agent config changes.
 * Called synchronously inside saveConfig so the state is hot before the
 * next operation.
 *
 * @returns Unsubscribe function
 */
export function onAgentConfigChange(handler: AgentConfigChangeHandler): () => void {
  agentConfigChangeHandlers.push(handler)
  return () => {
    const idx = agentConfigChangeHandlers.indexOf(handler)
    if (idx >= 0) agentConfigChangeHandlers.splice(idx, 1)
  }
}

// ============================================================================
// Browser config change subscribers
// Notified synchronously when browser config is saved, so BrowserViewManager
// can apply a new User-Agent to active views without a restart.
// ============================================================================

type BrowserConfigChangeHandler = (browser: HaloConfig['browser']) => void
type ObservabilityConfigChangeHandler = (observability: HaloConfig['observability']) => void
const browserConfigChangeHandlers: BrowserConfigChangeHandler[] = []
const observabilityConfigChangeHandlers: ObservabilityConfigChangeHandler[] = []

/**
 * Register a callback to be notified when browser config changes.
 * Called synchronously inside saveConfig so views update immediately.
 *
 * @returns Unsubscribe function
 */
export function onBrowserConfigChange(handler: BrowserConfigChangeHandler): () => void {
  browserConfigChangeHandlers.push(handler)
  return () => {
    const idx = browserConfigChangeHandlers.indexOf(handler)
    if (idx >= 0) browserConfigChangeHandlers.splice(idx, 1)
  }
}

/** Fired synchronously inside saveConfig when `observability` changes. */
export function onObservabilityConfigChange(handler: ObservabilityConfigChangeHandler): () => void {
  observabilityConfigChangeHandlers.push(handler)
  return () => {
    const idx = observabilityConfigChangeHandlers.indexOf(handler)
    if (idx >= 0) observabilityConfigChangeHandlers.splice(idx, 1)
  }
}

// Types (shared with renderer)
interface HaloConfig {
  api: {
    provider: 'anthropic' | 'openai' | 'custom'
    apiKey: string
    apiUrl: string
    model: string
  }
  // Multi-source AI configuration (OAuth + Custom API)
  aiSources?: AISourcesConfig
  /**
   * Last-used toolset selection, the toolset analog of the global model
   * selection in `aiSources`. Updated only on a user toggle (broker.ts,
   * opener='user') and stamped onto each new conversation's `toolsets` in
   * `createConversation`, so a new conversation inherits the previous window's
   * enabled toolsets. Per-conversation state stays authoritative on the
   * conversation record — this is purely the seed for the next new conversation.
   */
  lastToolsets?: string[]
  /**
   * Default toolsets this install has already been offered. A default added
   * later is carried into `lastToolsets` once at startup
   * (`applyNewToolsetDefaultsOnDisk`).
   */
  toolsetDefaultsSeen?: string[]
  /**
   * Set once the legacy team chain-depth default has been cleared at startup
   * (`clearLegacyTeamForwardDepthOnDisk`).
   */
  teamForwardDepthDefaultCleared?: boolean
  permissions: {
    fileAccess: 'allow' | 'ask' | 'deny'
    commandExecution: 'allow' | 'ask' | 'deny'
    networkAccess: 'allow' | 'ask' | 'deny'
    trustMode: boolean
  }
  appearance: {
    theme: 'light' | 'dark' | 'system'
    /** UI zoom factor (webContents.setZoomFactor). 1 = default. */
    displayScale?: number
  }
  system: {
    autoLaunch: boolean
    autoLaunchDefaultApplied?: true
  }
  notifications?: {
    taskComplete: boolean
  }
  // Agent behavior configuration
  agent?: {
    maxTurns: number
    /** Set once `maxTurns` has been checked for the legacy default (`upgradeLegacyMaxTurnsOnDisk`). */
    maxTurnsDefaultUpgraded?: boolean
    configDirMode?: 'halo' | 'cc' | 'custom'
    customConfigDir?: string
    includeClaudePluginSkills?: boolean
    includeProjectMcp?: boolean
    /** Default for new work; an absent legacy choice uses Halo. */
    sdkEngine?: 'anthropic' | 'halo' | 'codex' | 'dsh'
    /** Default that legacy sessions used before the first live default-engine change. */
    legacySdkEngine?: 'anthropic' | 'halo' | 'codex' | 'dsh'
    ccRuntime?: CcRuntimeConfig
    codexRuntime?: RuntimeConfig
    /** Enable Digital Humans MCP tools (automation app management) */
    enableDigitalHumans?: boolean
    /** Master switch for Cross-Conversation Interop (conversation_read/conversation_send). Undefined/true = on. */
    enableConversationInterop?: boolean
    /** Sub-switch, only meaningful when enableConversationInterop is on: false = read-only (no conversation_send). */
    enableConversationSend?: boolean
    /** Tools disabled by user (Extended Capabilities toggles) */
    disabledTools?: string[]
    /** Developer: enable verbose diagnostic logging (HTTP payloads, session lifecycle, stream events, scheduler) */
    developerMode?: boolean
    /** Team member turn timeout in ms. Overrides the built-in default when set. */
    teamTurnTimeoutMs?: number
    /** Team circuit breaker overrides (per-epoch limits). Unset fields fall back to defaults. */
    teamCircuitLimits?: {
      maxMessages?: number
      maxForwardDepth?: number
    }
    /** Cap on team member turns running at once on this machine. Overrides the built-in default when set. */
    teamMaxConcurrentTurns?: number
    /** Most engine sessions kept resident at once (halved under memory pressure). Default in shared/constants/session-budget. */
    maxResidentSessions?: number
  }
  remoteAccess: {
    enabled: boolean
    port: number
    /**
     * Persisted access PIN/password. Restored on next start so paired devices
     * keep working after a restart. Generated on first enable when absent.
     */
    password?: string
    /**
     * User turned the internet tunnel on. Restored on next start together
     * with the HTTP server so the fixed hostname comes back automatically.
     */
    tunnelEnabled?: boolean
    /**
     * Named-tunnel grant issued by the tunnel issuer service, bound to
     * `deviceIdentity`. Same device always receives the same hostname.
     * `tunnelSecret` is in the sensitive-field roster (encrypted at rest
     * when credentialAtRestSafe is on, always masked on output).
     */
    namedTunnel?: {
      hostname: string
      tunnelId: string
      accountTag: string
      tunnelSecret: string
      issuerUrl: string
      issuedAt: number
    }
  }
  /**
   * Persistent per-installation identity — see foundation/device-identity.ts.
   * `deviceSecret` is in the sensitive-field roster.
   */
  deviceIdentity?: {
    deviceId: string
    deviceSecret: string
  }
  onboarding: {
    completed: boolean
  }
  // MCP servers configuration (compatible with Cursor / Claude Desktop format)
  mcpServers: Record<string, McpServerConfig>
  isFirstLaunch: boolean
  // True when the user deferred model configuration in the first-run wizard.
  modelConfigSkipped?: boolean
  // External notification channels (email, WeCom, DingTalk, Feishu, webhook)
  notificationChannels?: import('../../shared/types/notification-channels').NotificationChannelsConfig
  /** Client password for the mailbox an organization sign-in brings, when that mailbox requires one. */
  organizationMailbox?: import('../../shared/types/enterprise-identity').OrgMailboxClientPassword
  /**
   * @deprecated Migrated to imChannels.instances[] on startup.
   * Kept only for backward-compatible migration detection.
   */
  wecomBot?: import('../../shared/types/notification-channels').WecomBotConfig
  // IM channel configuration (multi-instance: WeCom Bot, Feishu Bot, DingTalk Bot, etc.)
  imChannels?: import('../../shared/types/notification-channels').ImChannelsConfig
  // Analytics configuration (auto-generated on first launch)
  analytics?: AnalyticsConfig
  /**
   * Observability export (Langfuse primary, OTLP/HTTP second channel).
   * `langfuse.secretKey` is in the sensitive-field roster: encrypted at rest
   * when credentialAtRestSafe is on, and masked to '***' on remote-output
   * paths (HTTP); the desktop renderer receives it in plaintext per the
   * existing credential convention (editable values round-trip IPC openly).
   * See docs/langfuse-observability.md.
   */
  observability?: import('../../shared/types/observability').ObservabilityConfig
  // Global layout preferences (panel sizes and visibility)
  layout?: {
    sidebarWidth?: number
    artifactRailWidth?: number
  }
  // GitHub Copilot configuration (identity + simulation parameters)
  copilot?: {
    /** Persistent device identity (generated once, never rotated) */
    identity?: {
      /** 64-char lowercase hex — sent as vscode-machineid */
      machineId: string
      /** UUID v4 — sent as editor-device-id */
      deviceId: string
    }
    /** ID rotation simulation parameters.
     *
     *  Safe partial config rules:
     *    - Set only idReuseMin OR only idReuseMax → fixed count (both treated as that value).
     *    - Omit idReuseHighMin → auto-computed as midpoint of [min, max].
     *    - idReuseHighMin outside [min, max] → clamped automatically.
     *    - idReuseHighWeight outside [0, 1] → clamped automatically.
     *    - idReuseMin > idReuseMax → swapped automatically.
     */
    simulation?: {
      /** Minimum reuse count per ID set (default: 10). Set equal to idReuseMax for a fixed count. */
      idReuseMin?: number
      /** Maximum reuse count per ID set (default: 20). Set equal to idReuseMin for a fixed count. */
      idReuseMax?: number
      /** High-range start point — [idReuseHighMin, idReuseMax] is the high-probability range.
       *  Omit to auto-compute as midpoint of [idReuseMin, idReuseMax]. */
      idReuseHighMin?: number
      /** Probability of landing in the high range, clamped to [0, 1] (default: 0.6). */
      idReuseHighWeight?: number
      /** Maximum wall-clock age of a single ID cycle in minutes (default: 15).
       *  The cycle rotates when this limit is reached, regardless of use count. */
      idMaxAgeMinutes?: number
    }
  }
  // Git Bash configuration (Windows only)
  gitBash?: {
    installed: boolean
    path: string | null
    skipped: boolean
  }
  // App Store / Registry configuration
  appStore?: {
    registries: Array<{
      id: string
      name: string
      url: string
      enabled: boolean
      isDefault?: boolean
    }>
    cacheTtlMs: number
    autoCheckUpdates: boolean
  }
  // Network configuration (proxy, etc.)
  network?: {
    proxy?: string  // Manual proxy URL. Empty string or undefined = use system proxy.
    browserUseProxy?: boolean  // When true, AI Browser also uses the Settings proxy. Default false = system proxy.
    imUseProxy?: boolean  // When false, IM channels (WeCom, Feishu, WeChat) connect directly. Default true = same route as other requests.
    noProxy?: string  // Hosts reached directly, NO_PROXY style ("a.com, .b.com"); local addresses always are.
    proxyOnly?: string[]  // Server mode only: when non-empty, the only hosts that take the proxy. Replaces product.json networkPolicy.proxyOnly; [] proxies every host.
    requireProxyForOAuth?: boolean  // When true, Claude and ChatGPT accounts never connect directly: without a usable proxy their requests are refused. Default false.
  }
  // Browser configuration
  browser?: {
    /**
     * User-added allowlist patterns merged on top of product.json
     * browserPolicy.allowlist. Only honored when the build sets
     * browserPolicy.userExtensible — see browser-policy.service.ts.
     */
    customAllowlist?: string[]
    /**
     * Custom User-Agent string for the embedded AI Browser. When set and
     * non-empty, overrides the built-in desktop/mobile UAs on all browser
     * views (user-visible tabs, AI automation views, and login windows).
     * Issue #124.
     */
    userAgent?: string
  }
  // Office federation configuration
  federation?: {
    /**
     * Federation gateway base URL used to relay office collaboration across
     * networks. Empty/undefined falls back to the product.json default; no
     * default anywhere = pure-LAN behaviour.
     */
    gatewayUrl?: string
  }
}

// MCP server configuration types
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig | McpSseServerConfig

interface McpStdioServerConfig {
  type?: 'stdio'  // Optional, defaults to stdio
  command: string
  args?: string[]
  env?: Record<string, string>
  timeout?: number
  disabled?: boolean  // Halo extension: temporarily disable this server
}

interface McpHttpServerConfig {
  type: 'http'
  url: string
  headers?: Record<string, string>
  disabled?: boolean  // Halo extension: temporarily disable this server
}

interface McpSseServerConfig {
  type: 'sse'
  url: string
  headers?: Record<string, string>
  disabled?: boolean  // Halo extension: temporarily disable this server
}

// Paths
// Use os.homedir() instead of app.getPath('home') to respect HOME environment variable
// This is essential for E2E tests to run in isolated test directories
export function getHaloDir(): string {
  // 1. Support custom data directory via environment variable
  //    Useful for development to avoid conflicts with production data
  if (process.env.HALO_DATA_DIR) {
    let dir = process.env.HALO_DATA_DIR
    // Expand ~ to home directory (shell doesn't expand in env vars)
    if (dir.startsWith('~')) {
      dir = join(homedir(), dir.slice(1))
    }
    return dir
  }

  // 2. Auto-detect development mode: use separate directory
  //    app.isPackaged is false when running via electron-vite dev
  if (!app.isPackaged) {
    return join(homedir(), `.${getDataFolderName()}-dev`)
  }

  // 3. Production: use dataFolderName from product.json for per-variant isolation
  //    e.g. 'halo' → ~/.halo/, 'halo-enterprise' → ~/.halo-enterprise/
  const folderName = getDataFolderName()
  return join(homedir(), `.${folderName}`)
}

export function getConfigPath(): string {
  return join(getHaloDir(), 'config.json')
}

export function getTempSpacePath(): string {
  return join(getHaloDir(), 'temp')
}

export function getSpacesDir(): string {
  return join(getHaloDir(), 'spaces')
}

/**
 * Where collaborations keep their in-between files (see apps/runtime/team
 * `team-folder.ts`). Per Halo instance, and outside every space: a team can span
 * spaces, and a remote member's machine has no copy of the owning one.
 */
export function getTeamFolderRoot(): string {
  return join(getHaloDir(), 'team-work')
}

/**
 * Resolve the effective CLAUDE_CONFIG_DIR based on the user's configDirMode setting.
 *
 * Centralised so that both IPC handlers (cli-config) and SDK env (sdk-config)
 * resolve the path identically. Callers that already have mode/customDir can
 * pass them directly; otherwise they are read from the persisted config.
 */
export function resolveClaudeConfigDir(
  mode?: 'halo' | 'cc' | 'custom',
  customDir?: string
): string {
  const effectiveMode = mode ?? getConfig().agent?.configDirMode ?? 'halo'
  switch (effectiveMode) {
    case 'cc':
      return join(homedir(), '.claude')
    case 'custom':
      return (customDir ?? getConfig().agent?.customConfigDir) || join(app.getPath('userData'), 'claude-config')
    default:
      return join(app.getPath('userData'), 'claude-config')
  }
}

// Default configuration
const DEFAULT_CONFIG: HaloConfig = {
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
    theme: 'system',
    displayScale: 1
  },
  system: {
    autoLaunch: false
  },
  agent: {
    maxTurns: DEFAULT_MAX_TURNS,
    sdkEngine: 'halo'
  },
  remoteAccess: {
    enabled: false,
    port: 3456
  },
  onboarding: {
    completed: false
  },
  mcpServers: {},  // Empty by default
  isFirstLaunch: true,
  modelConfigSkipped: false
}

// ============================================================================
// AI SOURCES V2 MIGRATION
// ============================================================================
// v1 format: { current: 'custom', custom: {...}, oauth: {...}, 'github-copilot': {...} }
// v2 format: { version: 2, currentId: 'uuid', sources: [...] }
//
// Migration handles:
// 1. Legacy api field only (no aiSources)
// 2. v1 aiSources with custom/oauth/dynamic keys
// 3. Pre-release formats with custom_xxx keys (cleared)
// ============================================================================

/**
 * Check if aiSources is already v2 format
 */
function isV2AiSources(raw: unknown): raw is AISourcesConfig {
  if (!raw || typeof raw !== 'object') return false
  const obj = raw as Record<string, unknown>
  return obj.version === 2 && Array.isArray(obj.sources)
}

/**
 * Migrate legacy aiSources (v1) to v2 format
 */
function migrateAiSourcesToV2(parsed: Record<string, any>): AISourcesConfig {
  const raw = parsed?.aiSources
  const now = new Date().toISOString()

  // Already v2 format - return as is, with any stored groups repaired of damage
  if (isV2AiSources(raw)) {
    return raw.groups === undefined ? raw : { ...raw, groups: normalizeGroups(raw.groups) }
  }

  // Initialize empty v2 config
  const newConfig: AISourcesConfig = {
    version: 2,
    currentId: null,
    sources: []
  }

  // Check for pre-release format (custom_xxx keys) - clear these
  if (raw && typeof raw === 'object') {
    const keys = Object.keys(raw)
    const hasPreRelease = keys.some(k => k.startsWith('custom_'))
    if (hasPreRelease) {
      console.log('[Config Migration] Pre-release format detected (custom_xxx keys), resetting aiSources')
      return newConfig
    }
  }

  // Migrate from legacy api field (no aiSources)
  const legacyApi = parsed?.api
  const hasLegacyApiOnly = !raw && legacyApi?.apiKey

  if (hasLegacyApiOnly) {
    const provider = legacyApi.provider === 'openai' ? 'openai' : 'anthropic'
    const builtin = getBuiltinProvider(provider)
    const builtinModels = builtin?.models ?? []

    const source: AISource = {
      id: uuidv4(),
      name: builtin?.name || 'Default API',
      provider,
      authType: 'api-key',
      apiUrl: legacyApi.apiUrl || builtin?.apiUrl || 'https://api.anthropic.com',
      apiKey: legacyApi.apiKey,
      model: legacyApi.model || DEFAULT_MODEL,
      availableModels: builtinModels.length > 0
        ? builtinModels
        : [{ id: legacyApi.model || DEFAULT_MODEL, name: legacyApi.model || 'Default' }],
      createdAt: now,
      updatedAt: now
    }

    newConfig.sources.push(source)
    newConfig.currentId = source.id
    console.log('[Config Migration] Migrated legacy api field to v2 aiSources')
    return newConfig
  }

  // Migrate from v1 aiSources format
  if (raw && typeof raw === 'object') {
    const v1Config = raw as LegacyAISourcesConfig

    // Migrate custom API source
    if (v1Config.custom?.apiKey) {
      const custom = v1Config.custom
      const provider = custom.provider === 'openai' ? 'openai' : 'anthropic'
      const builtin = getBuiltinProvider(provider)
      const builtinModels = builtin?.models ?? []

      const source: AISource = {
        id: custom.id || uuidv4(),
        name: custom.name || builtin?.name || 'Custom API',
        provider,
        authType: 'api-key',
        apiUrl: custom.apiUrl || builtin?.apiUrl || 'https://api.anthropic.com',
        apiKey: custom.apiKey,
        model: custom.model || DEFAULT_MODEL,
        availableModels: custom.availableModels?.map(id => ({ id, name: id })) ||
          (builtinModels.length > 0
            ? builtinModels
            : [{ id: custom.model || DEFAULT_MODEL, name: custom.model || 'Default' }]),
        createdAt: now,
        updatedAt: now
      }

      newConfig.sources.push(source)

      // Set as current if v1 current was 'custom'
      if (v1Config.current === 'custom') {
        newConfig.currentId = source.id
      }
    }

    // Migrate OAuth providers (any key except 'current' and 'custom')
    // DISABLED: OAuth migration is skipped to avoid complexity and bugs
    // Users with OAuth sources will need to re-login after upgrade
    /*
    for (const [key, value] of Object.entries(v1Config)) {
      if (key === 'current' || key === 'custom' || !value || typeof value !== 'object') {
        continue
      }

      const oauthConfig = value as OAuthSourceConfig

      // Skip if not logged in or no access token
      if (!oauthConfig.loggedIn || !oauthConfig.accessToken) {
        continue
      }

      const builtin = getBuiltinProvider(key)

      // Convert model names to ModelOption format
      const availableModels: ModelOption[] = (oauthConfig.availableModels || []).map(id => ({
        id,
        name: oauthConfig.modelNames?.[id] || id
      }))

      // Ensure at least one model
      if (availableModels.length === 0 && oauthConfig.model) {
        availableModels.push({
          id: oauthConfig.model,
          name: oauthConfig.modelNames?.[oauthConfig.model] || oauthConfig.model
        })
      }

      const source: AISource = {
        id: uuidv4(),
        name: builtin?.name || key,
        provider: key,
        authType: 'oauth',
        apiUrl: '',
        accessToken: oauthConfig.accessToken,
        refreshToken: oauthConfig.refreshToken,
        tokenExpires: oauthConfig.tokenExpires,
        user: oauthConfig.user,
        model: oauthConfig.model || '',
        availableModels,
        createdAt: now,
        updatedAt: now
      }

      newConfig.sources.push(source)

      // Set as current if v1 current matches this provider
      if (v1Config.current === key) {
        newConfig.currentId = source.id
      }
    }
    */

    // If no currentId set but we have sources, use the first one
    if (!newConfig.currentId && newConfig.sources.length > 0) {
      newConfig.currentId = newConfig.sources[0].id
    }

    console.log('[Config Migration] Migrated v1 aiSources to v2:', {
      sourceCount: newConfig.sources.length,
      currentId: newConfig.currentId
    })
  }

  return newConfig
}

/**
 * Normalize aiSources - handles migration from all legacy formats to v2
 */
function normalizeAiSources(parsed: Record<string, any>): AISourcesConfig {
  // Migrate to v2 format (handles all legacy formats)
  return migrateAiSourcesToV2(parsed)
}

function getSourceCredentialsSignature(source: AISource): string {
  const overrides = Object.entries(source.modelOverrides ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, value]) => [
      id, value.maxOutputTokens, value.contextWindow, value.reasoningEffort,
      value.vision, value.thinking, value.adaptiveThinking
    ])
  // Conversations can pin a model other than the source's default.
  const models = [...(source.availableModels ?? [])]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(model => [model.id, model.supportsVision, model.capabilities?.contextWindow, model.capabilities?.maxOutputTokens])
  const codexCapabilities = [...(source.modelCatalogCache?.entries ?? [])]
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map(entry => [entry.slug, entry.supports_reasoning_summary_parameter, entry.use_responses_lite, entry.supported_reasoning_levels])

  // OAuth tokens are absent on purpose: the router resolves each request's
  // credential, so a rotation must not rebuild the sessions using the account.
  return JSON.stringify([
    source.provider, source.authType, source.apiUrl, source.apiType, source.apiKey,
    source.user?.uid, source.accountId, source.profileArn, source.model,
    overrides, models, codexCapabilities
  ])
}

function getAiSourcesChange(previous?: AISourcesConfig, next?: AISourcesConfig): ApiConfigChange {
  const previousSources = new Map(previous?.sources.map(source => [source.id, source]) ?? [])
  const nextSources = new Map(next?.sources.map(source => [source.id, source]) ?? [])
  const sourceIds: string[] = []
  for (const id of new Set([...previousSources.keys(), ...nextSources.keys()])) {
    const before = previousSources.get(id)
    const after = nextSources.get(id)
    if (!before || !after || getSourceCredentialsSignature(before) !== getSourceCredentialsSignature(after)) {
      sourceIds.push(id)
    }
  }
  // A group's id stands for it the way a source's id stands for an account: sessions on it rebuild when what they took from it changed.
  const previousGroups = new Map(previous?.groups?.map(group => [group.id, group]) ?? [])
  const nextGroups = new Map(next?.groups?.map(group => [group.id, group]) ?? [])
  for (const id of new Set([...previousGroups.keys(), ...nextGroups.keys()])) {
    const before = previousGroups.get(id)
    const after = nextGroups.get(id)
    if (
      !before || !after ||
      getGroupEnvelopeSignature(before, previous?.sources) !== getGroupEnvelopeSignature(after, next?.sources)
    ) {
      sourceIds.push(id)
    }
  }
  const previousModel = previousSources.get(previous?.currentId ?? '')?.model
  const nextModel = nextSources.get(next?.currentId ?? '')?.model
  return {
    sourceIds,
    selectionChanged: previous?.currentId !== next?.currentId || previousModel !== nextModel
  }
}

// Initialize app directories
export async function initializeApp(): Promise<void> {
  const haloDir = getHaloDir()
  const tempDir = getTempSpacePath()
  const spacesDir = getSpacesDir()
  const tempArtifactsDir = join(tempDir, 'artifacts')
  const tempConversationsDir = join(tempDir, 'conversations')

  // Create directories if they don't exist
  const dirs = [haloDir, tempDir, spacesDir, tempArtifactsDir, tempConversationsDir]
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
  }

  // Create default config if it doesn't exist
  const configPath = getConfigPath()
  if (!existsSync(configPath)) {
    writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2))
  }

  // Migrate encrypted credentials to plaintext (v1.2.10 -> v1.2.12+)
  // This must run before any service reads the config to ensure decryption
  // happens at the file level, not at read time where failures cause issues.
  migrateEncryptedCredentials()

  // Migrate aiSources from v1 to v2 format (one-time, persisted to disk)
  // This must run after migrateEncryptedCredentials() so apiKeys are already plaintext.
  // Previously, migration ran inside every getConfig() call without persisting,
  // generating new UUIDs each time and causing inconsistent currentIds.
  migrateAiSourcesToV2OnDisk()

  // Migrate single wecomBot config to multi-instance imChannels.instances[]
  migrateWecomBotToImChannelInstances()

  applyNewToolsetDefaultsOnDisk()

  upgradeLegacyMaxTurnsOnDisk()

  clearLegacyTeamForwardDepthOnDisk()

  // Seed the email channel from product.json on first run (enterprise builds)
  seedEmailChannelDefaults()
}

/**
 * Set while the on-disk config exists but cannot be read into a trustworthy
 * in-memory shape (unreadable bytes, JSON.parse failure, or a decode/normalize
 * step throwing). While set, saveConfig refuses to persist: the only base it
 * could merge onto is DEFAULT_CONFIG, and writing that back wipes every key
 * the defaults lack (imChannels, notificationChannels, spaces, ...). The
 * corrupt-but-present file keeps all user data until a human repairs it.
 * A later successful read clears the flag, so a transient failure heals
 * itself on the next getConfig().
 */
let configReadFailed = false

/** Failed reads of an existing config.json since startup; never decreases. */
let configReadFailures = 0

let projectMcpEnabled = false
let taskCompletionNotificationsEnabled = false

function syncRuntimeFlags(config: HaloConfig): void {
  projectMcpEnabled = config.agent?.includeProjectMcp === true
  taskCompletionNotificationsEnabled = config.notifications?.taskComplete === true
}

/** Work changes must not read and decrypt the configuration on every event. */
export function areTaskCompletionNotificationsEnabled(): boolean {
  return taskCompletionNotificationsEnabled
}

/** Current project MCP opt-in, refreshed by ordinary config reads and persisted writes. */
export function isProjectMcpEnabled(): boolean {
  return projectMcpEnabled
}

// Get configuration
export function getConfig(): HaloConfig {
  const configPath = getConfigPath()

  if (!existsSync(configPath)) {
    configReadFailed = false
    syncRuntimeFlags(DEFAULT_CONFIG)
    syncSourceCredentialsGenerations(DEFAULT_CONFIG.aiSources)
    return DEFAULT_CONFIG
  }

  try {
    const content = readFileSync(configPath, 'utf-8')
    const parsed = JSON.parse(content)

    // Migrate legacy copilotIdentity → copilot.identity (one-time).
    // MUST run before decryptConfigFields: it persists `parsed` to disk, and at
    // this point sensitive fields are still in their on-disk ciphertext form.
    // Doing it after decrypt would write decrypted plaintext (defeating at-rest
    // encryption) and, worse, persist the empty placeholder a failed-decode
    // leaves behind — silently overwriting a recoverable credential. copilot
    // identity fields are not sensitive, so writing them here is safe.
    if (parsed.copilotIdentity && !parsed.copilot?.identity) {
      parsed.copilot = { ...parsed.copilot, identity: parsed.copilotIdentity }
      delete parsed.copilotIdentity
      try {
        writeFileSync(configPath, JSON.stringify(parsed, null, 2))
      } catch { /* non-fatal */ }
    }

    // Decrypt sensitive fields that were encrypted at rest (no-op when
    // credentialAtRestSafe is off or the values are still plain). Failures are
    // reported (not silently zeroed) so the write guard can preserve the
    // original ciphertext and the user can be alerted.
    const decodeFailures = decryptConfigFields(parsed)
    syncCredentialDecodeFailures(decodeFailures)

    const aiSources = normalizeAiSources(parsed)

    // Deep merge to ensure all nested defaults are applied
    const merged: HaloConfig = {
      ...DEFAULT_CONFIG,
      ...parsed,
      api: { ...DEFAULT_CONFIG.api, ...parsed.api },
      aiSources,
      permissions: { ...DEFAULT_CONFIG.permissions, ...parsed.permissions },
      appearance: { ...DEFAULT_CONFIG.appearance, ...parsed.appearance },
      system: { ...DEFAULT_CONFIG.system, ...parsed.system },
      agent: { ...DEFAULT_CONFIG.agent, ...parsed.agent },
      onboarding: { ...DEFAULT_CONFIG.onboarding, ...parsed.onboarding },
      // mcpServers is a flat map, just use parsed value or default
      mcpServers: parsed.mcpServers || DEFAULT_CONFIG.mcpServers,
      // analytics: keep as-is (managed by analytics.service.ts)
      analytics: parsed.analytics,
      // layout: keep persisted values (panel sizes and visibility)
      layout: parsed.layout,
      // copilot: keep as-is (identity + simulation)
      copilot: parsed.copilot
    }
    configReadFailed = false
    syncSourceCredentialsGenerations(aiSources)
    syncRuntimeFlags(merged)
    return merged
  } catch (error) {
    configReadFailed = true
    syncRuntimeFlags(DEFAULT_CONFIG)
    configReadFailures++
    console.error('Failed to read config:', error)
    return DEFAULT_CONFIG
  }
}

/**
 * Whether the last read found config.json present but unreadable. While it
 * is, saveConfig keeps changes in memory only, so a save reported to the user
 * must be reported as not saved.
 */
export function isConfigUnreadable(): boolean {
  return configReadFailed
}

/**
 * How many reads of an existing config.json have failed since startup.
 *
 * A failed read clears itself on the next good one, so the flag alone cannot
 * tell a client that the settings it loaded may be the built-in defaults: by
 * the time it saves, the file may read fine again. Comparing this count with
 * the one at its last load can.
 */
export function getConfigReadFailureCount(): number {
  return configReadFailures
}

/**
 * The unreadable config file, for the warning shown to the user; null when it
 * reads fine or does not exist yet. Reads it again, so a repaired file clears
 * the warning on the next call.
 */
export function getConfigReadFailure(): { path: string } | null {
  getConfig()
  return configReadFailed ? { path: getConfigPath() } : null
}

/**
 * Patch accepted by `saveConfig`. `api` is deep-merged onto the stored value,
 * so a caller may send only the credential fields it is changing.
 */
type HaloConfigPatch = Partial<Omit<HaloConfig, 'api'>> & { api?: Partial<HaloConfig['api']> }

/** Thrown in strict mode when saveConfig skips writing because config.json is unreadable. */
export class ConfigWriteSkippedError extends Error {
  readonly code = 'CONFIG_UNREADABLE'
  constructor() {
    super('Config file is unreadable/corrupt — write skipped to protect its contents')
    this.name = 'ConfigWriteSkippedError'
  }
}

// Save configuration. `strict: true` throws ConfigWriteSkippedError on a skipped write so
// user-initiated saves never report success when nothing was persisted.
/** Thrown when an editor's expected destination no longer matches the committed destination at commit time. */
export class ConfigDestinationConflictError extends Error {
  readonly code = 'CONFIG_DESTINATION_CONFLICT'
  constructor() {
    super('Observability destination changed since this form loaded — refresh and review before applying this edit')
    this.name = 'ConfigDestinationConflictError'
  }
}

/** Destination identity used for commit-time conflict checks (format + normalized host). */
export function observabilityDestinationKey(langfuse: { baseUrl?: string; format?: string } | null | undefined): string {
  const format = langfuse?.format === 'otlp' || langfuse?.format === 'langsmith' ? langfuse.format : 'langfuse'
  return JSON.stringify([format, (langfuse?.baseUrl ?? '').trim().replace(/\/+$/, '')])
}

export function saveConfig(
  config: HaloConfigPatch,
  options?: { strict?: boolean; expectedDestination?: string; explicitSecretClear?: boolean },
): HaloConfig {
  let skipObservabilitySecretRestore = options?.explicitSecretClear === true
  const currentConfig = getConfig()
  // Commit-time destination check (CAS) for destination-dependent changes:
  // activation (enabling) or connection/credential edits. Turning reporting
  // off ({ enabled: false } only) is NEVER blocked by destination conflict.
  if (options?.expectedDestination !== undefined && config.observability?.langfuse !== undefined) {
    const inc = config.observability.langfuse as Record<string, unknown>
    const destinationDependent =
      Object.hasOwn(inc, 'baseUrl') || Object.hasOwn(inc, 'format') ||
      Object.hasOwn(inc, 'publicKey') || Object.hasOwn(inc, 'secretKey') ||
      inc.enabled === true
    if (destinationDependent && observabilityDestinationKey(currentConfig.observability?.langfuse) !== options.expectedDestination) {
      throw new ConfigDestinationConflictError()
    }
  }
  const newConfig: HaloConfig = {
    ...currentConfig,
    ...config,
    api: { ...currentConfig.api, ...config.api }
  }

  // Deep merge for nested objects
  if (config.permissions) {
    newConfig.permissions = { ...currentConfig.permissions, ...config.permissions }
  }
  if (config.appearance) {
    newConfig.appearance = { ...currentConfig.appearance, ...config.appearance }
  }
  if (config.system !== undefined) {
    newConfig.system = { ...currentConfig.system, ...config.system }
    if (currentConfig.system.autoLaunchDefaultApplied) newConfig.system.autoLaunchDefaultApplied = true
  }
  if (config.agent) {
    newConfig.agent = { ...currentConfig.agent, ...config.agent }
    // Notify synchronously — consumers update in-memory state immediately
    if (agentConfigChangeHandlers.length > 0) {
      agentConfigChangeHandlers.forEach(handler => {
        try { handler(newConfig.agent) } catch (e) {
          console.error('[Config] Error in agent config change handler:', e)
        }
      })
    }
  }
  if (config.onboarding) {
    newConfig.onboarding = { ...currentConfig.onboarding, ...config.onboarding }
  }
  // mcpServers: replace entirely when provided (not merged)
  if (config.mcpServers !== undefined) {
    newConfig.mcpServers = config.mcpServers
  }
  // analytics: replace entirely when provided (managed by analytics.service.ts)
  if (config.analytics !== undefined) {
    newConfig.analytics = config.analytics
  }
  // gitBash: replace entirely when provided (Windows only)
  if ((config as any).gitBash !== undefined) {
    (newConfig as any).gitBash = (config as any).gitBash
  }
  // layout: shallow merge (panel sizes and visibility)
  if (config.layout !== undefined) {
    newConfig.layout = { ...currentConfig.layout, ...config.layout }
  }
  // copilot: shallow merge (identity + simulation)
  if (config.copilot !== undefined) {
    newConfig.copilot = { ...currentConfig.copilot, ...config.copilot }
  }
  // observability: shallow merge — a partial patch must not wipe the
  // connection fields it does not mention (the secret key above all).
  // Shape is validated: remote clients can POST arbitrary JSON.
  if (config.observability !== undefined) {
    if (config.observability === null || typeof config.observability !== 'object') {
      throw new Error('Invalid observability config: expected an object')
    }
    const incoming = config.observability
    if (incoming.langfuse !== undefined && (incoming.langfuse === null || typeof incoming.langfuse !== 'object')) {
      throw new Error('Invalid observability.langfuse config: expected an object')
    }
    const prevLangfuse = currentConfig.observability?.langfuse
    const incomingLangfuse = incoming.langfuse
    if (incomingLangfuse !== undefined) {
      const format = incomingLangfuse.format ?? prevLangfuse?.format
      if (format !== undefined && !['langfuse', 'otlp', 'langsmith', 'ingestion'].includes(format as string)) {
        throw new Error(`Invalid observability.langfuse.format: ${String(format)}`)
      }
      // Destination boundary enforced at persistence: a partial patch that
      // changes target or host (without an explicit new secretKey) must not
      // carry the old destination's secret forward. Controller/HTTP callers
      // run unmaskSentinels before saveConfig, so an unchanged credential
      // sent explicitly is a real value here, not the sentinel.
      const prevFormat = prevLangfuse?.format ?? 'langfuse'
      const nextFormat = incomingLangfuse.format ?? prevFormat
      const nextBase = incomingLangfuse.baseUrl !== undefined ? incomingLangfuse.baseUrl : (prevLangfuse?.baseUrl ?? '')
      const normBase = (v: string) => v.trim().replace(/\/+$/, '')
      const baseChanged = normBase(prevLangfuse?.baseUrl ?? '') !== normBase(nextBase)
      const targetChanged = prevFormat !== nextFormat || baseChanged
      // A literal '***' sentinel is never a real secret — never persist it
      // directly, and never treat it as an explicit replacement.
      const cleanIncoming = { ...incomingLangfuse } as Record<string, unknown>
      if (cleanIncoming.secretKey === '***') delete cleanIncoming.secretKey
      const hasExplicitSecret = Object.hasOwn(cleanIncoming, 'secretKey') && String(cleanIncoming.secretKey ?? '').trim() !== ''
      const mergedLangfuse: Record<string, unknown> = { ...prevLangfuse, ...cleanIncoming }
      if (targetChanged && !hasExplicitSecret) { mergedLangfuse.secretKey = ''; skipObservabilitySecretRestore = true }
      // Explicit removal (dedicated explicitSecretClear flag) is honoured over
      // decode-failure preservation; a plain '' value without that flag can be
      // a temporarily undecodable field in a full-config save and keeps its
      // preserved ciphertext via applyFailedDecodeGuard. The destination-change
      // safeguard above (targetChanged) still skips restoration regardless.
      newConfig.observability = { ...currentConfig.observability, ...incoming, langfuse: mergedLangfuse as HaloConfig['observability'] extends infer O ? (O extends { langfuse?: infer L } ? L : never) : never }
    } else {
      newConfig.observability = { ...currentConfig.observability, ...incoming }
    }
  }
  // browser: shallow merge
  if (config.browser !== undefined) {
    newConfig.browser = { ...currentConfig.browser, ...config.browser }
    if (browserConfigChangeHandlers.length > 0) {
      browserConfigChangeHandlers.forEach(handler => {
        try { handler(newConfig.browser!) } catch (e) { console.error('[Config] Error in browser config change handler:', e) }
      })
    }
  }
  // network: shallow merge (proxy, future fields)
  if (config.network !== undefined) {
    newConfig.network = { ...currentConfig.network, ...config.network }
    // Notify synchronously — proxy-fetch updates its in-memory cache immediately
    if (networkConfigChangeHandlers.length > 0) {
      const payload: NetworkConfigPayload = {
        proxy: newConfig.network?.proxy,
        browserUseProxy: newConfig.network?.browserUseProxy === true,
        imUseProxy: newConfig.network?.imUseProxy !== false,
        noProxy: newConfig.network?.noProxy,
        proxyOnly: newConfig.network?.proxyOnly,
        requireProxyForOAuth: newConfig.network?.requireProxyForOAuth === true,
      }
      networkConfigChangeHandlers.forEach(handler => {
        try { handler(payload) } catch (e) {
          console.error('[Config] Error in network config change handler:', e)
        }
      })
    }
  }
  // federation: shallow merge (gatewayUrl, future fields)
  if (config.federation !== undefined) {
    newConfig.federation = { ...currentConfig.federation, ...config.federation }
  }

  const configPath = getConfigPath()

  // The last read found the file existing but untrustworthy (corrupt bytes,
  // JSON.parse failure). getConfig() above already retried the read; if it
  // still fails, merging onto DEFAULT_CONFIG and writing back would wipe
  // every key the defaults lack. Skip the write and keep the in-memory merge
  // for the caller — throwing instead would crash the many startup callers
  // (env overrides, device identity, migrations) that save unguarded.
  if (configReadFailed) {
    if (options?.strict) throw new ConfigWriteSkippedError()
    console.error(
      '[Config] Skipping persist: config.json is unreadable/corrupt; ' +
      'a write now would replace it with defaults and destroy user data. ' +
      'Repair the file to re-enable saving.',
    )
    return newConfig
  }

  const configDir = dirname(configPath)
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true })
  }
  // Encrypt sensitive fields on a clone before writing to disk. The
  // in-memory newConfig stays plaintext for downstream change-detection
  // and for the return value that callers read.
  const toWrite = JSON.parse(JSON.stringify(newConfig))
  encryptConfigFields(toWrite)
  // A field that failed to decode is empty in memory; restore its original
  // ciphertext so the write never wipes a recoverable credential. A value the
  // user re-entered is non-empty and wins (see applyFailedDecodeGuard).
  if (failedDecode.size > 0) {
    const preserved = new Map<string, string>()
    for (const [path, info] of failedDecode) preserved.set(path, info.ciphertext)
    applyFailedDecodeGuard(toWrite, preserved, skipObservabilitySecretRestore ? new Set(['observability.langfuse.secretKey']) : undefined)
  }
  // rename(2) is atomic on POSIX and Windows: a crash mid-write can never
  // leave a truncated/half-encrypted config that would corrupt credentials.
  const tmpPath = `${configPath}.tmp`
  writeFileSync(tmpPath, JSON.stringify(toWrite, null, 2))
  renameSync(tmpPath, configPath)
  syncRuntimeFlags(newConfig)

  // Observability notifies AFTER persistence succeeds and hands subscribers
  // the COMMITTED object — never make them re-read a previous file on disk.
  if (config.observability !== undefined) {
    for (const handler of observabilityConfigChangeHandlers) {
      try { handler(newConfig.observability) } catch (e) {
        console.error('[Config] Error in observability config change handler:', e)
      }
    }
  }

  if (config.aiSources !== undefined) {
    for (const handler of aiSourcesConfigChangeHandlers) {
      try { handler(newConfig.aiSources) } catch (error) {
        console.error('[Config] Saved AI source snapshot could not reach a subscriber:', error)
      }
    }
  }

  if (config.api || config.aiSources) {
    const apiChanged = !!config.api && (
      newConfig.api.provider !== currentConfig.api.provider ||
      newConfig.api.apiKey !== currentConfig.api.apiKey ||
      newConfig.api.apiUrl !== currentConfig.api.apiUrl ||
      newConfig.api.model !== currentConfig.api.model
    )
    const sourceChange = getAiSourcesChange(currentConfig.aiSources, newConfig.aiSources)
    const sourceIds = sourceChange.sourceIds ?? []
    syncSourceCredentialsGenerations(newConfig.aiSources)
    for (const id of sourceIds) {
      if (sourceCredentialsGenerations.has(id)) {
        sourceCredentialsGenerations.set(id, ++nextSourceCredentialsGeneration)
      }
    }
    if (apiChanged) credentialsGeneration++

    if (apiChanged || sourceIds.length > 0 || sourceChange.selectionChanged) {
      console.log(`[Config] Credentials changed: global=${apiChanged}, sources=${sourceIds.length}, selection=${sourceChange.selectionChanged}`)
      if (apiConfigChangeHandlers.length > 0) {
        const change = apiChanged ? undefined : sourceChange
        // Epochs advance synchronously; teardown retains its asynchronous boundary.
        setTimeout(() => {
          apiConfigChangeHandlers.forEach(handler => {
            try {
              handler(change)
            } catch (e) {
              console.error('[Config] Error in API config change handler:', e)
            }
          })
        }, 0)
      }
    }
  }

  return newConfig
}

/**
 * One-time, idempotent migration: re-encrypt every stored credential under the
 * persisted master key. getConfig() falls back to the legacy seed on read, and
 * this rewrites the config under the stable key before further drift can make
 * a value undecryptable. No-op (single file read) once fully migrated.
 */
export function migrateCredentialEncryption(): void {
  if (!isCredentialAtRestSafe()) return

  const configPath = getConfigPath()
  if (!existsSync(configPath)) return

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf-8'))
  } catch (err) {
    console.warn('[Config] Credential migration skipped (unreadable config):', (err as Error).message)
    return
  }

  const fieldsNeedMigration = configHasUnmigratedCredentials(parsed)

  // The remote-access PIN is envelope-encoded by remote.service, so it sits
  // outside visitSensitiveFields and needs a dedicated check + re-encode here.
  const remoteAccess = parsed.remoteAccess as Record<string, unknown> | undefined
  const storedPin = typeof remoteAccess?.password === 'string' ? remoteAccess.password : ''
  const pinNeedsMigration = !!storedPin && needsKeyMigration(storedPin)

  if (!fieldsNeedMigration && !pinNeedsMigration) return

  if (pinNeedsMigration) {
    const plainPin = decodeFromStorage(storedPin)
    if (plainPin) {
      // Pass the full remoteAccess object: saveConfig replaces it wholesale,
      // not deep-merged. The same saveConfig also re-encrypts the field set.
      const current = getConfig()
      saveConfig({
        remoteAccess: { ...current.remoteAccess, password: encodeForStorage(plainPin) },
      })
      console.log('[Config] Re-encrypted stored credentials (incl. remote PIN) under static product key (v2)')
      return
    }
    // Undecodable PIN: leave it for remote.service to regenerate on next enable;
    // still migrate the remaining fields below.
    console.warn('[Config] Remote PIN could not be decoded for migration; it will be regenerated on next remote-access enable')
  }

  // An empty patch still re-encrypts every sensitive field under the v2 key on
  // write, while touching no fields that would fire change handlers.
  saveConfig({})
  console.log('[Config] Re-encrypted stored credentials under static product key (v2)')
}

function updateLoginItem(enabled: boolean): void {
  app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: true })
}

export function setAutoLaunch(enabled: boolean): void {
  updateLoginItem(enabled)
  saveConfig({ system: { autoLaunch: enabled, autoLaunchDefaultApplied: true } })
  console.log(`[Config] Auto launch set to: ${enabled}`)
}

export function applyAutoLaunchDefault(system: HaloConfig['system']): void {
  if (system.autoLaunchDefaultApplied || isConfigUnreadable()) return
  if (!app.isPackaged || process.env.HALO_E2E_TEST || isServerMode()) return
  if (process.platform !== 'darwin' && process.platform !== 'win32') return

  try {
    if (process.platform === 'darwin' && !app.isInApplicationsFolder()) return
    // Claim the attempt before touching the OS: a crash or denied registration
    // must not turn a later opt-out into another registration on next launch.
    saveConfig({ system: { ...system, autoLaunchDefaultApplied: true } })
    if (isConfigUnreadable()) return

    let enabled = getAutoLaunch()
    if (!enabled) {
      updateLoginItem(true)
      enabled = getAutoLaunch()
    }
    if (system.autoLaunch !== enabled) saveConfig({ system: { autoLaunch: enabled } })
    if (enabled) console.log('[Config] Auto launch default applied: login item enabled')
    else console.warn('[Config] Auto launch default requested but not enabled by the OS; not retrying')
  } catch (error) {
    console.warn('[Config] Could not apply the auto launch default:', error)
  }
}

/**
 * Get current auto launch status
 */
export function getAutoLaunch(): boolean {
  if (process.platform === 'win32') {
    // Electron parses the lookup path as a command line. The effective flag
    // accounts for Task Manager disabling a still-registered executable.
    return app.getLoginItemSettings({ path: `"${process.execPath}"` }).executableWillLaunchAtLogin
  }
  return app.getLoginItemSettings().openAtLogin
}

/**
 * Effective federation gateway URL: user config first, then the product.json
 * default. Null when neither is set (pure-LAN behaviour).
 */
export function getFederationGatewayUrl(): string | null {
  const user = getConfig().federation?.gatewayUrl?.trim()
  if (user) return user
  const product = getProductFederationGatewayUrl()?.trim()
  return product || null
}
