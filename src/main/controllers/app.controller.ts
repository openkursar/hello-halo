/**
 * App Controller - Unified business logic for App import/export
 *
 * Used by both IPC handlers and HTTP routes to avoid duplicating
 * the spec serialization, validation, install, and activation logic.
 */

import { stringify as stringifyYaml } from 'yaml'
import { getAppManager } from '../apps/manager'
import { AppAlreadyInstalledError, McpCommandBlockedError } from '../apps/manager/errors'
import { getAppRuntime, listAppTags } from '../apps/runtime'
import { parseAndValidateAppSpec, validateAppSpec, AppSpecValidationError, type AppSpec, type AutomationSpec } from '../apps/spec'
import { createAutomationWithSkills, SkillDependencyInstallError } from '../apps/automation-creation'
import { MCP_COMMAND_BLOCKED_MESSAGE } from '../services/security-policy'
import { assertEngineSourceSelection, ensureEngineAvailable, resolveDefaultEngine } from '../services/agent'
import { isEngineId } from '../../shared/types/engine'
import type { InstalledApp } from '../../shared/apps/app-types'
import { TAGGABLE_APP_TYPES, type RenameTagInput, type TagCount, type TaggableAppType } from '../../shared/apps/app-tags'

/**
 * Both install entry points here (a pre-built spec object, or a pasted/dropped
 * YAML file) mean the user assembled the spec by hand rather than picking it
 * from the store — store installs are stamped separately in
 * registry.service.ts's withInstallStoreMetadata(), which runs before specs
 * ever reach this controller.
 */
function withManualInstallSource(spec: AppSpec): AppSpec {
  return { ...spec, store: { tags: [], ...(spec.store ?? {}), install_source: spec.store?.install_source ?? 'manual' } }
}

// ============================================================================
// Error Codes
// ============================================================================

/**
 * Structured error codes returned by controller functions.
 *
 * Callers (IPC/HTTP) use these to map to appropriate transport-level
 * responses (HTTP status codes, IPC error formats) without relying
 * on fragile error message string matching.
 */
export type AppErrorCode =
  | 'NOT_INITIALIZED'      // AppManager not ready yet (→ HTTP 503)
  | 'NOT_FOUND'            // App ID does not exist (→ HTTP 404)
  | 'INVALID_YAML'         // YAML parse error (→ HTTP 400)
  | 'VALIDATION_FAILED'    // Spec schema validation error (→ HTTP 422)
  | 'ALREADY_INSTALLED'    // Same-name app already installed in target scope (→ HTTP 409)
  | 'MCP_COMMAND_BLOCKED'  // MCP stdio command matches security.mcpCommandBlacklist (→ HTTP 403)

/** Controller error response with optional structured code */
export interface AppControllerError {
  success: false
  error: string
  code?: AppErrorCode
}

/** Controller success response */
export interface AppControllerSuccess<T> {
  success: true
  data: T
}

export type AppControllerResponse<T> = AppControllerSuccess<T> | AppControllerError

export async function updateOverrides(appId: string, partial: Record<string, unknown>): Promise<AppControllerResponse<void>> {
  const manager = getAppManager()
  if (!manager) return { success: false, error: 'App Manager is not yet initialized. Please try again shortly.', code: 'NOT_INITIALIZED' }
  const app = manager.getApp(appId)
  if (!app) return { success: false, error: `App not found: ${appId}`, code: 'NOT_FOUND' }
  const selectionKeys = ['engineId', 'modelSourceId', 'modelId'] as const
  const selectionSignature = (overrides: InstalledApp['userOverrides']) => JSON.stringify(selectionKeys.map(key => overrides[key]))
  try {
    if (app.spec.type === 'automation' && selectionKeys.some(key => Object.hasOwn(partial, key))) {
      const before = selectionSignature(app.userOverrides)
      const merged = { ...app.userOverrides }
      for (const key of selectionKeys) {
        if (!Object.hasOwn(partial, key)) continue
        const value = partial[key]
        if (value == null) delete merged[key]
        else if (typeof value !== 'string' || (key === 'engineId' && !isEngineId(value))) throw new Error(`Invalid ${key}`)
        else Object.assign(merged, { [key]: value })
      }
      const engineId = merged.engineId ?? await resolveDefaultEngine()
      if (engineId === 'pi' && !merged.engineId && app.userOverrides.engineId) {
        throw new Error('Choose another default engine before clearing this digital human’s selection. Pi cannot be inherited as the default.')
      }
      if (merged.engineId === 'pi' && app.userOverrides.engineId !== 'pi') await ensureEngineAvailable('pi')
      await assertEngineSourceSelection(engineId, merged, { choosingAccount: Object.hasOwn(partial, 'modelSourceId') })
      const current = manager.getApp(appId)
      if (!current || selectionSignature(current.userOverrides) !== before || (!merged.engineId && await resolveDefaultEngine() !== engineId)) {
        throw new Error('The engine or model selection changed while saving. Please try again.')
      }
    }
    manager.updateOverrides(appId, partial as Partial<InstalledApp['userOverrides']>)
    return { success: true, data: undefined }
  } catch (error) {
    console.warn('[AppController] App preferences were rejected', { appId, error: error instanceof Error ? error.message : 'Unknown error' })
    return { success: false, error: error instanceof Error ? error.message : 'The engine selection could not be saved. Please try again.', code: 'VALIDATION_FAILED' }
  }
}

/** The tags on one list, with how many items carry each. */
export function listTags(type: unknown): AppControllerResponse<TagCount[]> {
  if (typeof type !== 'string' || !(TAGGABLE_APP_TYPES as readonly string[]).includes(type)) {
    return { success: false, error: 'Name the list: automation, skill or mcp', code: 'VALIDATION_FAILED' }
  }
  try {
    return { success: true, data: listAppTags(type as TaggableAppType) }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error), code: 'NOT_INITIALIZED' }
  }
}

/**
 * Rename a tag across one list (merging into an existing one), or remove it
 * with `to` null.
 */
export function renameTag(input: unknown): AppControllerResponse<{ changed: number }> {
  const manager = getAppManager()
  if (!manager) return { success: false, error: 'App Manager is not yet initialized. Please try again shortly.', code: 'NOT_INITIALIZED' }
  const { type, from, to } = (input ?? {}) as Partial<RenameTagInput>
  if (!type || !(TAGGABLE_APP_TYPES as readonly string[]).includes(type) || typeof from !== 'string' || (to !== null && typeof to !== 'string')) {
    return { success: false, error: 'Name the list (automation, skill or mcp), the tag, and its new name or null', code: 'VALIDATION_FAILED' }
  }
  try {
    return { success: true, data: { changed: manager.renameTag(type, from, to) } }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error), code: 'VALIDATION_FAILED' }
  }
}

// ============================================================================
// Export
// ============================================================================

export interface ExportSpecResult {
  yaml: string
  filename: string
}

/**
 * Export an app's spec as a clean YAML string with a suggested filename.
 */
export function exportSpec(appId: string): AppControllerResponse<ExportSpecResult> {
  try {
    const manager = getAppManager()
    if (!manager) {
      return { success: false, error: 'App Manager is not yet initialized. Please try again shortly.', code: 'NOT_INITIALIZED' }
    }

    const app = manager.getApp(appId)
    if (!app) {
      return { success: false, error: `App not found: ${appId}`, code: 'NOT_FOUND' }
    }

    // Strip undefined/null fields for clean YAML output
    const clean = JSON.parse(JSON.stringify(app.spec))
    const yaml = stringifyYaml(clean, { lineWidth: 0 })

    // Derive a safe filename: "{name}-{version}.yaml"
    const slug = app.spec.name
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9-]/g, '')
    const filename = `${slug}-${app.spec.version ?? '1.0'}.yaml`

    return { success: true, data: { yaml, filename } }
  } catch (error: unknown) {
    const err = error as Error
    return { success: false, error: err.message }
  }
}

// ============================================================================
// Install (from a parsed/validated spec object)
// ============================================================================

export interface InstallAppResult {
  appId: string
  /** Non-fatal runtime activation error message, if activation failed. */
  activationWarning?: string
}

/**
 * Install an app from an already-parsed spec object: install + auto-activate,
 * returning structured error codes. Shared by `ipc/app.ts` (app:install) and
 * `http/routes/apps.routes.ts` (POST /api/apps/install) so the install +
 * activation orchestration and error-code mapping live in one place.
 *
 * Note: MCP-policy gating (`security.mcpCommandBlacklist`) is enforced inside
 * `manager.install()`; transport-layer pre-checks (e.g. remote-MCP rejection)
 * stay at the boundary where the response shape differs per transport.
 */
export async function installApp(
  spaceId: string | null,
  spec: AppSpec,
  userConfig?: Record<string, unknown>,
  opts?: {
    /**
     * Whether to auto-activate non-automation apps (MCP/Skill) after install.
     * Defaults to true (IPC + importSpec behavior). The HTTP install route
     * passes false to keep its original "activate automation apps only"
     * semantics — preserved here rather than silently unified.
     */
    activateNonAutomation?: boolean
  },
): Promise<AppControllerResponse<InstallAppResult>> {
  try {
    const manager = getAppManager()
    if (!manager) {
      return { success: false, error: 'App Manager is not yet initialized. Please try again shortly.', code: 'NOT_INITIALIZED' }
    }

    const appId = await manager.install(spaceId, withManualInstallSource(spec), userConfig)

    // Auto-activate in runtime if available (non-fatal on failure)
    const runtime = getAppRuntime()
    const activateNonAutomation = opts?.activateNonAutomation ?? true
    const shouldActivate = !!runtime && (activateNonAutomation || (spec as { type?: string }).type === 'automation')
    let activationWarning: string | undefined
    if (runtime && shouldActivate) {
      try {
        await runtime.activate(appId)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        console.warn(`[AppController] installApp: runtime activate failed (non-fatal): ${errMsg}`)
        activationWarning = errMsg
      }
    }

    return { success: true, data: { appId, activationWarning } }
  } catch (error: unknown) {
    const err = error as Error
    if (error instanceof McpCommandBlockedError) {
      console.warn(`[AppController] installApp: blocked MCP command '${error.command}'`)
      return { success: false, error: MCP_COMMAND_BLOCKED_MESSAGE, code: 'MCP_COMMAND_BLOCKED' }
    }
    if (error instanceof AppAlreadyInstalledError) {
      return { success: false, error: err.message, code: 'ALREADY_INSTALLED' }
    }
    return { success: false, error: err.message }
  }
}

/**
 * Create a digital human from an AI-authored spec with the same lifecycle as
 * create_automation_app: declared skills are installed after the app and the
 * app is removed if one fails. Only the local assistant's install route calls
 * this; an authorized HTTP client keeps installApp()'s raw install contract.
 */
export async function createAutomationApp(
  spaceId: string | null,
  input: unknown,
  userConfig?: Record<string, unknown>,
): Promise<AppControllerResponse<InstallAppResult>> {
  if (!input || typeof input !== 'object') {
    return { success: false, error: 'Missing required field: spec', code: 'VALIDATION_FAILED' }
  }
  try {
    const manager = getAppManager()
    if (!manager) {
      return { success: false, error: 'App Manager is not yet initialized. Please try again shortly.', code: 'NOT_INITIALIZED' }
    }

    const parsedSpec: Record<string, unknown> = { ...(input as Record<string, unknown>) }
    parsedSpec.type = 'automation'
    if (!parsedSpec.version) parsedSpec.version = '1.0'
    if (!parsedSpec.author) parsedSpec.author = 'Halo'
    const validated = validateAppSpec(parsedSpec)
    if (validated.type !== 'automation') {
      return { success: false, error: 'Only a digital human can be created here.', code: 'VALIDATION_FAILED' }
    }

    const created = await createAutomationWithSkills(
      manager,
      spaceId,
      withManualInstallSource(validated) as AutomationSpec,
      userConfig,
    )
    return { success: true, data: { appId: created.appId, activationWarning: created.activationWarning } }
  } catch (error: unknown) {
    if (error instanceof AppSpecValidationError) {
      return { success: false, error: error.message, code: 'VALIDATION_FAILED' }
    }
    if (error instanceof AppAlreadyInstalledError) {
      return { success: false, error: error.message, code: 'ALREADY_INSTALLED' }
    }
    if (error instanceof SkillDependencyInstallError) {
      return {
        success: false,
        error: `The digital human was removed because a declared skill could not be installed: ${error.message}`,
      }
    }
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

// ============================================================================
// Import
// ============================================================================

export interface ImportSpecInput {
  spaceId: string | null
  yamlContent: string
  userConfig?: Record<string, unknown>
}

export interface ImportSpecResult {
  appId: string
  activationWarning?: string
}

/**
 * Import an app from a YAML spec string: parse, validate, install, and auto-activate.
 *
 * Returns structured error codes so callers can map to appropriate HTTP status
 * codes without relying on error message string matching.
 */
export async function importSpec(
  input: ImportSpecInput
): Promise<AppControllerResponse<ImportSpecResult>> {
  try {
    const manager = getAppManager()
    if (!manager) {
      return { success: false, error: 'App Manager is not yet initialized. Please try again shortly.', code: 'NOT_INITIALIZED' }
    }

    // Parse YAML and validate spec in one step
    let spec
    try {
      spec = parseAndValidateAppSpec(input.yamlContent)
    } catch (parseErr) {
      const msg = parseErr instanceof Error ? parseErr.message : String(parseErr)
      if (parseErr instanceof AppSpecValidationError) {
        return { success: false, error: `Spec validation failed: ${msg}`, code: 'VALIDATION_FAILED' }
      }
      return { success: false, error: `Invalid YAML: ${msg}`, code: 'INVALID_YAML' }
    }

    const appId = await manager.install(input.spaceId, withManualInstallSource(spec), input.userConfig)

    // Auto-activate in runtime if available
    const runtime = getAppRuntime()
    let activationWarning: string | undefined
    if (runtime) {
      try {
        await runtime.activate(appId)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        console.warn(`[AppController] importSpec: runtime activate failed (non-fatal): ${errMsg}`)
        activationWarning = errMsg
      }
    }

    return { success: true, data: { appId, activationWarning } }
  } catch (error: unknown) {
    const err = error as Error
    if (error instanceof McpCommandBlockedError) {
      console.warn(`[AppController] importSpec: blocked MCP command '${error.command}'`)
      return { success: false, error: MCP_COMMAND_BLOCKED_MESSAGE, code: 'MCP_COMMAND_BLOCKED' }
    }
    if (error instanceof AppAlreadyInstalledError) {
      return { success: false, error: err.message, code: 'ALREADY_INSTALLED' }
    }
    return { success: false, error: err.message }
  }
}
