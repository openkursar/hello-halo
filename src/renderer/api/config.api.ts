/**
 * configApi — config domain slice of the unified api object.
 * Split from the monolithic api/index.ts; transport branch (IPC vs HTTP) preserved.
 */
import {
  httpRequest,
  isElectron,
} from './_shared'
import type {
  ApiResponse,
} from './_shared'
import { setRemoteOrgSignIn } from './enterprise-identity.api'
import type { ModelOption, ModelRefreshSummary } from '../../shared/types'
import type { CatalogModelCapability, ModelCapabilityOverride } from '../../shared/types/model-capabilities'
import { CONFIG_RELOAD_REQUIRED_CODE, CONFIG_UNREADABLE_CODE, type ApiValidationProtocol, type ConfigReadMetadata } from '../../shared/rpc/contracts/config.contract'

/**
 * Window event raised when a settings write came back unsaved: config.json
 * cannot be read, or the settings the write was built on predate a failed
 * read of it. `detail.code` says which.
 */
export const CONFIG_NOT_SAVED_EVENT = 'halo:config-not-saved'

/**
 * Raise CONFIG_NOT_SAVED_EVENT for a write the main process declined, and hand
 * the response back. Many callers ignore the result and show the new value as
 * saved; the event lets the app say otherwise in one place.
 */
export function reportIfNotSaved<T extends ApiResponse>(response: T): T {
  const code = response?.code
  if (code === CONFIG_UNREADABLE_CODE || code === CONFIG_RELOAD_REQUIRED_CODE) {
    window.dispatchEvent(new CustomEvent(CONFIG_NOT_SAVED_EVENT, { detail: { code } }))
  }
  return response
}

/**
 * Stamp of the settings this client keeps (the app store's config), sent with
 * every whole-settings save so main can refuse one built on the defaults it
 * fell back to, or on changes refused, while config.json could not be read.
 * Undefined until those settings are loaded.
 */
let snapshotEpoch: number | undefined

/** Result payload of `validateApi` (connection test). */
export interface ValidateApiResult {
  valid: boolean
  message?: string
  /** The gateway's own words about a refusal, already sanitized. */
  detail?: string
  /** Server-canonicalized base URL; callers adopt it when it differs. */
  normalizedUrl?: string
}

/** Result payload of `fetchModels` (live model-list lookup). */
export interface FetchModelsResult {
  models: ModelOption[]
}

export const configApi = {
  // ===== Config =====
  /** `snapshot`: the caller keeps this read as the client's settings (the app store does). */
  getConfig: async (options?: { snapshot?: boolean }): Promise<ApiResponse & ConfigReadMetadata> => {
    const response: ApiResponse & ConfigReadMetadata = isElectron()
      ? await window.halo.getConfig()
      : await httpRequest('GET', '/api/config')
    if (options?.snapshot && response?.success) {
      if (typeof response.configEpoch === 'number') snapshotEpoch = response.configEpoch
      if (!isElectron()) setRemoteOrgSignIn(response.orgSignIn === true)
    }
    return response
  },

  setConfig: async (updates: Record<string, unknown>): Promise<ApiResponse> => {
    if (isElectron()) {
      return reportIfNotSaved(await window.halo.setConfig(updates, snapshotEpoch))
    }
    const query = snapshotEpoch === undefined ? '' : `?snapshotEpoch=${snapshotEpoch}`
    return reportIfNotSaved(await httpRequest('POST', `/api/config${query}`, updates))
  },

  // Credential fields that could not be decoded at rest (alert banner source).
  getCredentialFailures: async (): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.getCredentialFailures()
    }
    return httpRequest('GET', '/api/config/credential-failures')
  },

  // The config file when it cannot be read, or null (warning banner source).
  getConfigReadFailure: async (): Promise<ApiResponse<{ path: string } | null>> => {
    if (isElectron()) {
      return window.halo.getConfigReadFailure() as Promise<ApiResponse<{ path: string } | null>>
    }
    return httpRequest('GET', '/api/config/read-failure')
  },

  validateApi: async (
    apiKey: string,
    apiUrl: string,
    provider: ApiValidationProtocol,
    model?: string
  ): Promise<ApiResponse<ValidateApiResult>> => {
    if (isElectron()) {
      return window.halo.validateApi(apiKey, apiUrl, provider, model) as Promise<ApiResponse<ValidateApiResult>>
    }
    return httpRequest('POST', '/api/config/validate', { apiKey, apiUrl, provider, model })
  },

  /** `modelsPath` (a preset's) replaces the model-list path derived from `apiUrl`. */
  fetchModels: async (
    apiKey: string,
    apiUrl: string,
    modelsPath?: string
  ): Promise<ApiResponse<FetchModelsResult>> => {
    if (isElectron()) {
      return window.halo.fetchModels(apiKey, apiUrl, modelsPath) as Promise<ApiResponse<FetchModelsResult>>
    }
    return httpRequest('POST', '/api/config/fetch-models', { apiKey, apiUrl, modelsPath })
  },

  refreshAISourcesConfig: async (): Promise<ApiResponse & { modelRefresh?: ModelRefreshSummary }> => {
    if (isElectron()) {
      return window.halo.refreshAISourcesConfig()
    }
    return httpRequest('POST', '/api/config/refresh-ai-sources')
  },

  /** Ask main to refresh out-of-date model lists; changes arrive through onModelCatalogChanged. */
  refreshStaleModelCatalogs: async (): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.refreshStaleModelCatalogs()
    }
    return httpRequest('POST', '/api/ai-sources/refresh-stale-catalogs')
  },

  // ===== AI Sources CRUD (atomic - backend reads from disk, never overwrites rotating tokens) =====
  aiSourcesSwitchSource: async (sourceId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return reportIfNotSaved(await window.halo.aiSourcesSwitchSource(sourceId))
    }
    return reportIfNotSaved(await httpRequest('POST', '/api/ai-sources/switch-source', { sourceId }))
  },

  aiSourcesSetModel: async (modelId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return reportIfNotSaved(await window.halo.aiSourcesSetModel(modelId))
    }
    return reportIfNotSaved(await httpRequest('POST', '/api/ai-sources/set-model', { modelId }))
  },

  aiSourcesAddSource: async (source: unknown): Promise<ApiResponse> => {
    if (isElectron()) {
      return reportIfNotSaved(await window.halo.aiSourcesAddSource(source))
    }
    return reportIfNotSaved(await httpRequest('POST', '/api/ai-sources/sources', source as Record<string, unknown>))
  },

  changeImageSettings: async (change: import('../../shared/image-sources').ImageSettingsChange): Promise<ApiResponse> => {
    if (isElectron()) return reportIfNotSaved(await window.halo.changeImageSettings(change))
    return reportIfNotSaved(await httpRequest('POST', '/api/ai-sources/image-settings', change))
  },

  aiSourcesUpdateSource: async (sourceId: string, updates: unknown): Promise<ApiResponse> => {
    if (isElectron()) {
      return reportIfNotSaved(await window.halo.aiSourcesUpdateSource(sourceId, updates))
    }
    return reportIfNotSaved(
      await httpRequest('PUT', `/api/ai-sources/sources/${sourceId}`, updates as Record<string, unknown>)
    )
  },

  aiSourcesDeleteSource: async (sourceId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return reportIfNotSaved(await window.halo.aiSourcesDeleteSource(sourceId))
    }
    return reportIfNotSaved(await httpRequest('DELETE', `/api/ai-sources/sources/${sourceId}`))
  },

  aiSourcesConnectOrganizationAccount: async (providerType: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return reportIfNotSaved(await window.halo.aiSourcesConnectOrganizationAccount(providerType))
    }
    return reportIfNotSaved(await httpRequest('POST', '/api/ai-sources/connect-organization-account', { providerType }))
  },

  // ===== CLI Config (desktop-only) =====
  cliConfigGetPaths: async (): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.cliConfigGetPaths()
    return { success: false, error: 'CLI config not available in remote mode' }
  },

  cliConfigScanSkills: async (): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.cliConfigScanSkills()
    return { success: false, error: 'CLI config not available in remote mode' }
  },

  cliConfigMigrateSkills: async (
    actions: Array<{ name: string; action: 'skip' | 'overwrite' | 'rename' }>
  ): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.cliConfigMigrateSkills(actions)
    return { success: false, error: 'CLI config not available in remote mode' }
  },

  cliConfigScanMcp: async (): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.cliConfigScanMcp()
    return { success: false, error: 'CLI config not available in remote mode' }
  },

  cliConfigMigrateMcp: async (
    actions: Array<{ name: string; action: 'skip' | 'overwrite' }>
  ): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.cliConfigMigrateMcp(actions)
    return { success: false, error: 'CLI config not available in remote mode' }
  },

  cliConfigSetConfigDir: async (
    mode: 'halo' | 'cc' | 'custom',
    customDir?: string
  ): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.cliConfigSetConfigDir(mode, customDir)
    return { success: false, error: 'CLI config not available in remote mode' }
  },

  // ===== Security Policy =====
  // Renderer-safe slice of the security policy from product.json. The
  // value cannot change at runtime, so consumers should cache the result
  // (see hooks/useSecurityPolicy.ts). Available in both Electron and
  // remote/web mode so every surface gates the same way.
  getSecurityPolicy: async (): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.getSecurityPolicy()
    }
    return httpRequest('GET', '/api/security/policy')
  },

  // ===== Runtime =====
  // Whether the backend is a headless server. The desktop window is never
  // one (server mode opens no window), so only a web client asks.
  getRuntimeInfo: async (): Promise<ApiResponse<{ serverMode: boolean }>> => {
    if (isElectron()) {
      return { success: true, data: { serverMode: false } }
    }
    return httpRequest('GET', '/api/system/runtime')
  },

  // ===== Model Capabilities =====

  /**
   * Resolve the effective capability for a model.
   * Merges preset data and provider catalog data with the supplied user overrides.
   */
  modelCapabilitiesResolve: async (
    modelId: string,
    overrides?: Record<string, ModelCapabilityOverride>,
    catalogCapability?: CatalogModelCapability,
    catalogSupportsVision?: boolean
  ): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.modelCapabilitiesResolve(modelId, overrides, catalogCapability, catalogSupportsVision)
    }
    return httpRequest('POST', '/api/model-capabilities/resolve', {
      modelId,
      overrides,
      catalogCapability,
      catalogSupportsVision
    })
  },

  /**
   * Get the raw preset for a model (no user overrides applied).
   * Returns null data when no preset exists.
   */
  modelCapabilitiesGetPreset: async (modelId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.modelCapabilitiesGetPreset(modelId)
    }
    return httpRequest('GET', `/api/model-capabilities/preset/${encodeURIComponent(modelId)}`)
  },

  /**
   * Get all preset model capability entries as a flat map.
   */
  modelCapabilitiesAll: async (): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.modelCapabilitiesAll()
    }
    return httpRequest('GET', '/api/model-capabilities/all')
  },

}
