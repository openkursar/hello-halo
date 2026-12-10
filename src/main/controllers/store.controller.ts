/**
 * Store Controller
 *
 * Business logic for the Store feature.
 * Used by both IPC handlers and HTTP routes.
 *
 * Each method returns { success: true, data } or { success: false, error }.
 * All methods are wrapped in try/catch to prevent unhandled exceptions
 * from propagating to transport layers.
 */

import type { StoreQuery, StoreQueryParams, StoreQueryResponse } from '../../shared/store/store-types'
import type { RegistryEntry, StoreAppDetail, UpdateInfo, RegistrySource, StoreCapabilities, CategoryTaxonomy, DiscoverLayout, ResolvedDiscover, MyPublication, StoreCollection, CliCatalog, CliCatalogErrorCode, CliCatalogTool, CliCatalogSyncResult } from '../../shared/store/store-types'
import { DISCOVER_CATALOG_PAGE_SIZE } from '../../shared/store/store-types'
import type { AppType } from '../../shared/apps/spec-types'
import {
  listApps,
  queryStore,
  getAppDetail,
  getAppDocument,
  installFromStore,
  unpackDhpkg,
  refreshIndex,
  checkUpdates,
  getRegistries,
  addRegistry,
  removeRegistry,
  toggleRegistry,
  updateRegistryAdapterConfig,
  getCategoryTaxonomy,
  invalidateServerTaxonomyCache,
  getDiscoverPage,
  invalidateDiscoverLayoutCache,
  fetchMyPublications,
  unpublishApp,
  CliCatalogError,
  fetchCliCatalog,
  installCliTool,
  requestCliCatalogSync,
  syncCliCatalogNow,
  ensureStoreIdentity,
  // Aliased: this controller exports same-named wrappers, and an unaliased
  // import would bind to the wrapper instead of the store function.
  getStoreCapabilities as resolveStoreCapabilities,
  getStoreIdentity as resolveStoreIdentity,
  getStoreSignInStatus as resolveStoreSignInStatus,
  inspectSkillDeps,
} from '../store'
import type { StoreIdentity } from '../store/backend/identity'
import type { SkillDepInspection, StoreSignInStatus } from '../../shared/store/store-types'
import type { AppSpec } from '../apps/spec'
import { getAppManager } from '../apps/manager'
import { getAppRuntime } from '../apps/runtime'
import { resolveInstallSpaceId } from '../../shared/apps/install-scope'
import { McpCommandBlockedError } from '../apps/manager/errors'
import { MCP_COMMAND_BLOCKED_MESSAGE } from '../services/security-policy'
import { trackEvent, AnalyticsEvents } from '../services/analytics'
import { isSemver } from '../../shared/semver'
import { isCliToolError } from '../services/cli-tools'
import type { CliToolsErrorCode } from '../../shared/types/cli-tools'

const ALLOWED_APP_TYPES: ReadonlySet<AppType> = new Set<AppType>(['automation', 'skill', 'mcp', 'extension'])

// ============================================================================
// Response Types
// ============================================================================

/** Controller success response */
export interface StoreControllerSuccess<T> {
  success: true
  data: T
}

/**
 * Stable error codes returned by Store controller methods. Callers
 * (HTTP / IPC) translate these into transport-specific responses
 * without parsing error message strings.
 *
 * Used by installStoreApp and the command-line tool catalog methods. Other
 * Store methods return `code === undefined`.
 */
export type StoreErrorCode =
  | 'MCP_COMMAND_BLOCKED' // MCP install rejected by security.mcpCommandBlacklist (→ HTTP 403)
  | CliCatalogErrorCode // a command-line tool catalog action (see cli-catalog.ts)
  | CliToolsErrorCode // a refused command-line tool package or bundle
  | 'UNEXPECTED' // any other command-line tool catalog failure (network, server)

/** Controller error response */
export interface StoreControllerError {
  success: false
  error: string
  code?: StoreErrorCode
}

export type StoreControllerResponse<T> = StoreControllerSuccess<T> | StoreControllerError

// ============================================================================
// List / Query
// ============================================================================

/**
 * Paginated query — the new primary query entry point.
 */
export async function queryStoreApps(
  params: Partial<StoreQueryParams>
): Promise<StoreControllerResponse<StoreQueryResponse>> {
  try {
    if (params.type && !ALLOWED_APP_TYPES.has(params.type)) {
      return { success: false, error: `Unknown app type: ${String(params.type)}` }
    }
    const result = await queryStore({
      ...params,
      page: Number.isInteger(params.page) && params.page! >= 1 ? params.page! : 1,
      pageSize: Number.isInteger(params.pageSize) && params.pageSize! >= 1 ? params.pageSize! : DISCOVER_CATALOG_PAGE_SIZE,
    })
    return { success: true, data: result }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] queryStoreApps error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * List apps from the store with optional filtering (legacy compat).
 */
export async function listStoreApps(
  query?: StoreQuery | { search?: string; locale?: string; category?: string; type?: string; tags?: string[] }
): Promise<StoreControllerResponse<RegistryEntry[]>> {
  try {
    if (query?.type && !ALLOWED_APP_TYPES.has(query.type as AppType)) {
      return { success: false, error: `Unknown app type: ${String(query.type)}` }
    }
    const apps = await listApps(normalizeStoreQuery(query))
    return { success: true, data: apps }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] listStoreApps error:', err.message)
    return { success: false, error: err.message }
  }
}

// ============================================================================
// App Detail
// ============================================================================

/**
 * Get detailed information about a store app by slug.
 */
export async function getStoreAppDetail(
  slug: string
): Promise<StoreControllerResponse<StoreAppDetail>> {
  try {
    if (!slug) {
      return { success: false, error: 'App slug is required' }
    }
    const detail = await getAppDetail(slug)
    return { success: true, data: detail }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] getStoreAppDetail error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Get the SKILL.md / README document for a store app, for the detail page.
 * Returns { content: null } when the source has no document for this entry.
 */
export async function getStoreAppDocument(
  slug: string
): Promise<StoreControllerResponse<{ content: string | null }>> {
  try {
    if (!slug) {
      return { success: false, error: 'App slug is required' }
    }
    const doc = await getAppDocument(slug)
    return { success: true, data: doc }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] getStoreAppDocument error:', err.message)
    return { success: false, error: err.message }
  }
}

// ============================================================================
// Install
// ============================================================================

/**
 * Install an app from the store into a specific space.
 */
export async function installStoreApp(
  slug: string,
  spaceId: string | null,
  userConfig?: Record<string, unknown>,
  onProgress?: (filesComplete: number, filesTotal: number, currentFile: string) => void,
): Promise<StoreControllerResponse<{ appId: string }>> {
  try {
    if (!slug) {
      return { success: false, error: 'App slug is required' }
    }
    // spaceId may be null for global installs (MCP/Skill available across all spaces)
    const appId = await installFromStore(slug, spaceId, userConfig, onProgress)
    // Analytics signal for the store funnel, distinct from the store's install
    // ledger: this one marks the user-initiated action, so it stays at this
    // entry point rather than following the download.
    const appType = getAppManager()?.getApp(appId)?.spec.type
    void trackEvent(AnalyticsEvents.STORE_INSTALL_DONE, appType ? { appId: slug, appType } : { appId: slug })
    return { success: true, data: { appId } }
  } catch (error: unknown) {
    const err = error as Error
    if (error instanceof McpCommandBlockedError) {
      console.warn(`[StoreController] installStoreApp: blocked MCP command '${error.command}' (slug=${slug})`)
      return { success: false, error: MCP_COMMAND_BLOCKED_MESSAGE, code: 'MCP_COMMAND_BLOCKED' }
    }
    console.error('[StoreController] installStoreApp error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Install an app from a `.dhpkg` archive and activate it.
 *
 * A package that holds a digital human always lands in a space: when the
 * caller names none it goes to the Halo space.
 */
export const APP_MANAGER_NOT_READY = 'App Manager not ready'

export async function importDhpkg(
  archive: Buffer,
  spaceId: string | null | undefined,
): Promise<StoreControllerResponse<{ appId: string }>> {
  try {
    const { spec } = await unpackDhpkg(archive)

    const manager = getAppManager()
    if (!manager) {
      return { success: false, error: APP_MANAGER_NOT_READY }
    }

    const appId = await manager.install(resolveInstallSpaceId(spaceId, spec.type), spec, {})
    try {
      await getAppRuntime()?.activate(appId)
    } catch (err) {
      console.warn(`[StoreController] importDhpkg: activate failed (non-fatal): ${(err as Error).message}`)
    }
    return { success: true, data: { appId } }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] importDhpkg error:', err.stack || err.message)
    return { success: false, error: err.message }
  }
}

// ============================================================================
// Refresh Index
// ============================================================================

/**
 * Freshness check for when the user comes back to the store. Drops the
 * server-config caches so the next read revalidates, and re-checks the index —
 * both are conditional requests, so an unchanged store costs a few 304s. A
 * source that cannot revalidate is left on its TTL, since re-reading it would
 * mean downloading its whole index on every arrival.
 *
 * `changed` reports whether the index itself moved, letting the caller leave the
 * browse list alone when only ops config could have shifted.
 */
export async function revalidateStore(): Promise<StoreControllerResponse<{ changed: boolean }>> {
  try {
    invalidateServerTaxonomyCache()
    invalidateDiscoverLayoutCache()
    const changed = await refreshIndex('conditional')
    return { success: true, data: { changed } }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] revalidateStore error:', err.message)
    return { success: false, error: err.message }
  }
}

export async function refreshStoreIndex(): Promise<StoreControllerResponse<void>> {
  try {
    invalidateServerTaxonomyCache()
    invalidateDiscoverLayoutCache()
    await refreshIndex()
    return { success: true, data: undefined }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] refreshStoreIndex error:', err.message)
    return { success: false, error: err.message }
  }
}

// ============================================================================
// Updates
// ============================================================================

/**
 * Check for available updates for all installed apps.
 *
 * Queries the App Manager for installed apps that have store metadata,
 * then checks the registry for newer versions.
 */
export async function checkStoreUpdates(): Promise<StoreControllerResponse<UpdateInfo[]>> {
  try {
    const manager = getAppManager()
    if (!manager) {
      return { success: false, error: 'App Manager is not yet initialized. Please try again shortly.' }
    }

    const installedApps = manager.listApps().filter(app => app.status !== 'uninstalled')
    const appsWithStore = installedApps.map(app => ({
      id: app.id,
      upgradeStrategy: app.upgradeStrategy,
      ignoredVersions: app.ignoredVersions,
      spec: {
        name: app.spec.name,
        version: app.spec.version,
        store: app.spec.store,
      },
    }))

    const updates = await checkUpdates(appsWithStore)
    return { success: true, data: updates }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] checkStoreUpdates error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Record a version the user chose to skip for an installed app, so it no longer
 * surfaces as an available update.
 */
export function ignoreStoreVersion(input: { appId: string; version: string }): StoreControllerResponse<null> {
  try {
    const manager = getAppManager()
    if (!manager) {
      return { success: false, error: 'App Manager is not yet initialized. Please try again shortly.' }
    }
    if (!input.appId || !input.version) {
      return { success: false, error: 'appId and version are required' }
    }
    manager.addIgnoredVersion(input.appId, input.version)
    return { success: true, data: null }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] ignoreStoreVersion error:', err.message)
    return { success: false, error: err.message }
  }
}

// ============================================================================
// Registry Source Management
// ============================================================================

/**
 * Get the list of configured registry sources.
 */
export function getStoreRegistries(): StoreControllerResponse<RegistrySource[]> {
  try {
    const registries = getRegistries()
    return { success: true, data: registries }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] getStoreRegistries error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Resolve the renderer-safe store capabilities used to gate UI surfaces.
 */
export async function getStoreCapabilities(): Promise<StoreControllerResponse<StoreCapabilities>> {
  try {
    const capabilities = await resolveStoreCapabilities()
    return { success: true, data: capabilities }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] getStoreCapabilities error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Resolve the scene-category taxonomy used for store chips and the publish form.
 */
export async function getStoreCategoryTaxonomy(): Promise<StoreControllerResponse<CategoryTaxonomy>> {
  try {
    return { success: true, data: await getCategoryTaxonomy() }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] getStoreCategoryTaxonomy error:', err.message)
    return { success: false, error: err.message }
  }
}

/** The discover page with every section's data resolved against the full index. */
export async function getStoreDiscoverPage(
  input?: { locale?: string; pageSize?: number }
): Promise<StoreControllerResponse<ResolvedDiscover>> {
  try {
    const pageSize = input?.pageSize && input.pageSize > 0 ? input.pageSize : DISCOVER_CATALOG_PAGE_SIZE
    return { success: true, data: await getDiscoverPage(input?.locale ?? '', pageSize) }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] getStoreDiscoverPage error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Ensure the creator identity is signed in, launching the OAuth flow when no
 * token is held. Returns whether a token is available afterwards.
 */
export async function ensureStoreSignedIn(force = false): Promise<StoreControllerResponse<boolean>> {
  try {
    return { success: true, data: await ensureStoreIdentity(force) }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] ensureStoreSignedIn error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Classify whether a creator sign-in is possible, so the "not signed in" notice
 * can explain a provider-less-but-identity-required misconfiguration instead of
 * offering a sign-in button that can never succeed.
 */
export async function getStoreSignInStatus(): Promise<StoreControllerResponse<StoreSignInStatus>> {
  try {
    return { success: true, data: await resolveStoreSignInStatus() }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] getStoreSignInStatus error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Resolve the signed-in creator identity (uid/name) for prefilling the publish
 * author under account identity. Null when not signed in or no identity provider.
 */
export async function getStoreIdentity(): Promise<StoreControllerResponse<StoreIdentity | null>> {
  try {
    return { success: true, data: resolveStoreIdentity() }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] getStoreIdentity error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Fetch the signed-in creator's own publications from the store server.
 */
export async function getStoreMyPublications(): Promise<StoreControllerResponse<MyPublication[]>> {
  try {
    return { success: true, data: await fetchMyPublications() }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] getStoreMyPublications error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Take down one of the creator's own published apps.
 */
export async function unpublishStoreApp(input: { slug: string }): Promise<StoreControllerResponse<null>> {
  try {
    if (!input?.slug) {
      return { success: false, error: 'slug is required' }
    }
    await unpublishApp(input.slug)
    return { success: true, data: null }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] unpublishStoreApp error:', err.message)
    return { success: false, error: err.message }
  }
}

/** A failed command-line tool catalog action, with the code the renderer translates. */
function cliCatalogFailure(action: string, error: unknown): StoreControllerError {
  const message = error instanceof Error ? error.message : String(error)
  const code: StoreErrorCode = error instanceof CliCatalogError || isCliToolError(error) ? error.code : 'UNEXPECTED'
  console.error(`[StoreController] ${action} failed`, { code, message })
  return { success: false, error: message, code }
}

/**
 * The store's CLI tool catalog merged with what is installed on this device.
 * Listing never downloads a package.
 */
export async function getStoreCliCatalog(): Promise<StoreControllerResponse<CliCatalog>> {
  try {
    return { success: true, data: await fetchCliCatalog() }
  } catch (error: unknown) {
    return cliCatalogFailure('getStoreCliCatalog', error)
  }
}

const CLI_ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/

/**
 * Install one catalog version of a CLI tool on this device, verified against
 * the catalog, and make it the version new executions use.
 */
export async function installStoreCliTool(
  input: { id: string; version: string },
): Promise<StoreControllerResponse<CliCatalogTool>> {
  try {
    const id = typeof input?.id === 'string' ? input.id : ''
    const version = typeof input?.version === 'string' ? input.version : ''
    if (!CLI_ID.test(id) || id.length > 128) return { success: false, error: 'a valid tool id is required', code: 'CLI_INVALID_REQUEST' }
    if (!isSemver(version) || version.length > 64) return { success: false, error: 'a valid version is required', code: 'CLI_INVALID_REQUEST' }
    return { success: true, data: await installCliTool({ id, version }) }
  } catch (error: unknown) {
    return cliCatalogFailure('installStoreCliTool', error)
  }
}

/**
 * Read the CLI catalog and install what the administrator delivers. Forced
 * reads ignore freshness and report failures; otherwise null means the
 * catalog was still fresh and nothing was read.
 */
export async function syncStoreCliCatalog(
  input?: { force?: boolean },
): Promise<StoreControllerResponse<CliCatalogSyncResult | null>> {
  try {
    const data = input?.force === true ? await syncCliCatalogNow() : await requestCliCatalogSync('page')
    return { success: true, data }
  } catch (error: unknown) {
    return cliCatalogFailure('syncStoreCliCatalog', error)
  }
}

/**
 * Add a new registry source.
 */
export function addStoreRegistry(
  input: { name: string; url: string; sourceType?: string; adapterConfig?: Record<string, unknown> }
): StoreControllerResponse<RegistrySource> {
  try {
    if (!input.name || !input.name.trim()) {
      return { success: false, error: 'Registry name is required' }
    }
    if (!input.url || !input.url.trim()) {
      return { success: false, error: 'Registry URL is required' }
    }

    // Basic URL validation
    let parsedUrl: URL
    try {
      parsedUrl = new URL(input.url)
    } catch {
      return { success: false, error: 'Invalid registry URL format' }
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      return { success: false, error: 'Registry URL must use http:// or https://' }
    }

    const registry = addRegistry({
      name: input.name.trim(),
      url: input.url.trim().replace(/\/+$/, ''),
      enabled: true,
      ...(input.sourceType ? { sourceType: input.sourceType as RegistrySource['sourceType'] } : {}),
      ...(input.adapterConfig ? { adapterConfig: input.adapterConfig } : {}),
    })
    return { success: true, data: registry }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] addStoreRegistry error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Remove a registry source.
 */
export function removeStoreRegistry(
  registryId: string
): StoreControllerResponse<void> {
  try {
    if (!registryId) {
      return { success: false, error: 'Registry ID is required' }
    }
    removeRegistry(registryId)
    return { success: true, data: undefined }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] removeStoreRegistry error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Enable or disable a registry source.
 */
export function toggleStoreRegistry(
  registryId: string,
  enabled: boolean
): StoreControllerResponse<void> {
  try {
    if (!registryId) {
      return { success: false, error: 'Registry ID is required' }
    }
    toggleRegistry(registryId, enabled)
    return { success: true, data: undefined }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] toggleStoreRegistry error:', err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Update adapter config (e.g. API keys) for a registry source.
 */
export function updateStoreRegistryAdapterConfig(
  registryId: string,
  adapterConfig: Record<string, unknown>
): StoreControllerResponse<void> {
  try {
    if (!registryId) {
      return { success: false, error: 'Registry ID is required' }
    }
    updateRegistryAdapterConfig(registryId, adapterConfig)
    return { success: true, data: undefined }
  } catch (error: unknown) {
    const err = error as Error
    console.error('[StoreController] updateStoreRegistryAdapterConfig error:', err.message)
    return { success: false, error: err.message }
  }
}

function normalizeStoreQuery(
  query?: StoreQuery | { search?: string; locale?: string; category?: string; type?: string; tags?: string[] }
): StoreQuery | undefined {
  if (!query) return undefined

  const normalized: StoreQuery = {}
  const search = query.search?.trim()
  const locale = query.locale?.trim()
  const category = query.category?.trim()
  if (search) normalized.search = search
  if (locale) normalized.locale = locale
  if (category) normalized.category = category

  if (query.type && ALLOWED_APP_TYPES.has(query.type as AppType)) {
    normalized.type = query.type as AppType
  }

  if (Array.isArray(query.tags)) {
    const tags = query.tags
      .map(tag => tag.trim())
      .filter(tag => tag.length > 0)
    if (tags.length > 0) {
      normalized.tags = tags
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined
}

/**
 * How publishing would handle each skill a digital human depends on: for an
 * installed app in its own space, or for a spec not installed yet against
 * global skills only.
 */
export function inspectAppSkillDeps(
  target: { appId: string } | { spec: AppSpec },
): StoreControllerResponse<SkillDepInspection[]> {
  try {
    const manager = getAppManager()
    if (!manager) return { success: false, error: APP_MANAGER_NOT_READY }
    if ('spec' in target) return { success: true, data: inspectSkillDeps(target.spec, manager, null) }
    const app = manager.getApp(target.appId)
    if (!app) return { success: false, error: `App not found: ${target.appId}` }
    return { success: true, data: inspectSkillDeps(app.spec, manager, app.spaceId) }
  } catch (error) {
    const err = error as Error
    console.error('[StoreController] inspectAppSkillDeps error:', err.message)
    return { success: false, error: err.message }
  }
}
