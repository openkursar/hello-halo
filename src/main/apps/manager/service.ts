/**
 * apps/manager -- Service Implementation
 *
 * Implements the AppManagerService interface with:
 * - State machine enforcement for status transitions
 * - Work directory creation on install
 * - Event notification on status changes
 * - Delegation to AppManagerStore for persistence
 *
 * This is the single implementation class. It is created by initAppManager()
 * in index.ts and returned as the AppManagerService interface.
 */

import { existsSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync } from 'fs'
import { join } from 'path'
import { mkdir } from 'fs/promises'
import { v4 as uuidv4 } from 'uuid'
import { isReasoningEffortLevel } from '../../../shared/constants/reasoning-effort'
import { isEngineId } from '../../../shared/types/engine'
import { assertEngineSourceCompatible } from '../../../shared/engine-source'
import { resolveModelSelection } from '../../../shared/types/ai-sources'
import { getConfig } from '../../foundation/config.service'

import type { AppSpec, SkillSpec, McpSpec } from '../spec'
import { validateAppSpec } from '../spec'
import type {
  AppManagerService,
  InstalledApp,
  AppStatus,
  RunOutcome,
  AppListFilter,
  StatusChangeHandler,
  AppInstalledHandler,
  AppUninstalledHandler,
  SpecUpgradedHandler,
  AppRenamedHandler,
  AppAuthorityChangedHandler,
  AppUninstallReason,
  Unsubscribe,
  UninstallOptions,
  UpgradeStrategy,
  DeleteAppOptions,
} from './types'
import { AppManagerStore } from './store'
import {
  AppNotFoundError,
  AppAlreadyInstalledError,
  InvalidStatusTransitionError,
  SpaceNotFoundError,
  AutomationSpaceRequiredError,
  BuiltinAppProtectedError,
  McpCommandBlockedError,
} from './errors'
import { isMcpCommandBlocked } from '../../services/security-policy'
import { seedAppKnowledgeBases, unbindAppFromAllKBs } from '../../services/tlon'
import { getTaskStateService } from '../../platform/task-state'
import type { McpAppChange } from '../../services/app-bridge'
import { createSkillLifecycle, readPersonalSkill } from './skill-lifecycle'
import { classifySkillSource } from '../../services/skills'
import { isBuiltinApp } from './types'
import { catalogNaming, ownerNaming, type CatalogNaming, type OwnerNaming } from '../../services/analytics/reporting-names'
import { sanitizeMemorySettings } from '../../../shared/types/memory'
import { cleanTag, normalizeTags, requireTag } from '../../../shared/apps/app-tags'
import { mcpContextPreferencesKey, mergeMcpContextPreferences } from '../../../shared/apps/mcp-context'
import { compareDotVersions } from '../../../shared/store/version-compare'
import type { SpecUpgradeOutcome } from '../../../shared/apps/app-types'
import { authorVersionPatch, mergeAuthorUpgrade } from './spec-upgrade'
import { prepareAppDataRelocation, recoverAppDataRelocation } from './data-relocation'

// ============================================
// MCP Apps Change Event
//
// Notifies subscribers (session-manager) when MCP app status changes,
// so active sessions can be invalidated and rebuilt with the new config.
//
// Pattern: same as onApiConfigChange in config.service.ts.
// Low-level module (apps/manager) exposes subscription API.
// High-level module (services/agent) subscribes without creating circular deps.
// ============================================

type McpChangeHandler = (spaceId: string | null, change?: McpAppChange) => void
const mcpChangeHandlers: McpChangeHandler[] = []

/**
 * Register a callback to be notified when MCP app configuration changes.
 * Called by session-manager to invalidate sessions when an MCP app is
 * installed, uninstalled, reinstalled, paused, resumed, its status changes
 * (e.g. active→error or error→active), or its spec is updated.
 *
 * @returns Unsubscribe function
 */
export function onMcpAppsChange(handler: McpChangeHandler): () => void {
  mcpChangeHandlers.push(handler)
  return () => {
    const idx = mcpChangeHandlers.indexOf(handler)
    if (idx >= 0) mcpChangeHandlers.splice(idx, 1)
  }
}

/** Bounds on an MCP app's list of turned-off tools, which the HTTP API also writes. */
const MAX_DISABLED_TOOLS = 1000
const MAX_TOOL_NAME_LENGTH = 256

function emitMcpChange(spaceId: string | null, change?: McpAppChange): void {
  for (const handler of mcpChangeHandlers) {
    try {
      handler(spaceId, change)
    } catch (err) {
      console.error('[AppManager] mcpChange handler error:', err)
    }
  }
}

// ============================================
// State Machine
// ============================================

/**
 * Defines which status transitions are legal.
 *
 * Key: current status
 * Value: set of statuses that can be transitioned TO
 */
const VALID_TRANSITIONS: Record<AppStatus, ReadonlySet<AppStatus>> = {
  active: new Set<AppStatus>(['paused', 'error', 'needs_login', 'waiting_user', 'uninstalled']),
  paused: new Set<AppStatus>(['active', 'uninstalled']),
  error: new Set<AppStatus>(['active', 'paused', 'uninstalled']),
  needs_login: new Set<AppStatus>(['active', 'paused', 'uninstalled']),
  waiting_user: new Set<AppStatus>(['active', 'paused', 'error', 'uninstalled']),
  uninstalled: new Set<AppStatus>(['active']),
}

/**
 * Check if a status transition is legal according to the state machine.
 */
function isValidTransition(from: AppStatus, to: AppStatus): boolean {
  return VALID_TRANSITIONS[from]?.has(to) ?? false
}

/**
 * A digital human shipped by an author — through a store or the Halo bundle —
 * receives upgrades over the user's edits, so its original is kept to tell the
 * two apart. Digital humans created locally are never upgraded.
 */
function hasUpgradeSource(spec: AppSpec): boolean {
  return spec.type === 'automation' && (!!spec.store?.slug || spec.store?.install_source === 'builtin')
}

// ============================================
// Service Implementation
// ============================================

/** Dependencies injected from the outside */
export interface AppManagerDeps {
  /** SQLite store for installed_apps CRUD */
  store: AppManagerStore
  /** Must settle before uninstalled people are permanently removed. */
  onDigitalHumansDeleted?: (ids: readonly string[]) => Promise<void> | void

  /**
   * Resolve a space ID to its filesystem path for skill sync.
   * For halo-temp this returns the artifacts/ subdirectory (Claude SDK workDir).
   * Returns null if the space does not exist.
   */
  getSpacePath: (spaceId: string) => string | null

  /**
   * Resolve a space ID to its raw data path for app work directories.
   * Always returns space.path directly — never the artifacts/ subdirectory —
   * so that .halo/apps/{appId}/ is co-located with where the runtime writes memory.
   * Returns null if the space does not exist.
   */
  getAppDataPath: (spaceId: string) => string | null

  /**
   * Get the root directory for global app data (haloDir).
   * Global apps store work data at `{haloDir}/apps/{appId}/`.
   */
  getGlobalAppDir: () => string

  /** Injectable OS trash for isolated tests; production uses Electron shell. */
  trashItem?: (path: string) => Promise<void>
}

/**
 * Create the AppManagerService implementation.
 *
 * @param deps - Injected dependencies
 * @returns A fully functional AppManagerService
 */
export function createAppManagerService(deps: AppManagerDeps): AppManagerService {
  const { store, getSpacePath, getAppDataPath, getGlobalAppDir } = deps
  const skills = createSkillLifecycle(deps)
  const relocating = new Set<string>()
  const dataHolds = new Map<string, number>()
  const retiringSpaces = new Map<string, number>()
  const recoveryRequired = new Set(store.listDataRelocations().filter(relocation => !relocation.committed).map(relocation => relocation.appId))

  // Status change event listeners
  const statusChangeHandlers: StatusChangeHandler[] = []
  // Install / uninstall event listeners (used by analytics subscribers).
  // Separate from status-change because the install path transitions from
  // undefined → active (no prior status) and therefore does not fire the
  // status-change listeners.
  const appInstalledHandlers: AppInstalledHandler[] = []
  const appUninstalledHandlers: AppUninstalledHandler[] = []
  const specUpgradedHandlers: SpecUpgradedHandler[] = []
  const appRenamedHandlers: AppRenamedHandler[] = []
  const appAuthorityChangedHandlers: AppAuthorityChangedHandler[] = []

  /**
   * Notify all registered status change handlers.
   * Errors in handlers are caught and logged (do not propagate).
   */
  function notifyStatusChange(appId: string, oldStatus: AppStatus, newStatus: AppStatus): void {
    for (const handler of statusChangeHandlers) {
      try {
        handler(appId, oldStatus, newStatus)
      } catch (error) {
        console.error('[AppManager] Status change handler error:', error)
      }
    }
  }

  /** Fire app-installed handlers. Errors are isolated per subscriber. */
  function notifyInstalled(app: InstalledApp): void {
    for (const handler of appInstalledHandlers) {
      try {
        handler(app)
      } catch (error) {
        console.error('[AppManager] Install handler error:', error)
      }
    }
  }

  /** Fire app-uninstalled handlers. Errors are isolated per subscriber. */
  function notifyUninstalled(app: InstalledApp, reason: AppUninstallReason): void {
    for (const handler of appUninstalledHandlers) {
      try {
        handler(app, reason)
      } catch (error) {
        console.error('[AppManager] Uninstall handler error:', error)
      }
    }
  }

  const deleting = new Set<string>()
  function requireRemovable(id: string) {
    if (deleting.has(id)) throw new Error('This digital human is being permanently deleted.')
    if (dataHolds.has(id) || relocating.has(id) || store.getDataRelocation(id)) throw new Error('This digital human is moving to another workspace. Retry after the move finishes.')
  }

  async function removePeople<T>(ids: readonly string[], remove: () => T): Promise<T> {
    if (!ids.length) return remove()
    for (const id of ids) requireRemovable(id)
    for (const id of ids) deleting.add(id)
    try {
      await deps.onDigitalHumansDeleted?.(ids)
      return remove()
    } finally { for (const id of ids) deleting.delete(id) }
  }

  /** Fire spec-upgraded handlers. Errors are isolated per subscriber. */
  function notifySpecUpgraded(appId: string, outcome: SpecUpgradeOutcome): void {
    for (const handler of specUpgradedHandlers) {
      try {
        handler(appId, outcome)
      } catch (error) {
        console.error('[AppManager] Spec upgrade handler error:', error)
      }
    }
  }

  function notifyAuthorityChanged(appId: string): void {
    for (const handler of appAuthorityChangedHandlers) {
      try { handler(appId) }
      catch (error) { console.error(`[AppManager] Authority-change handler failed: appId=${appId}`, error) }
    }
  }

  function notifyRenamed(appId: string, previousName: string, name: string, naming?: OwnerNaming): void {
    if (previousName === name) return
    for (const handler of appRenamedHandlers) {
      try {
        if (naming === ownerNaming) handler(appId, previousName, name, naming)
        else handler(appId, previousName, name)
      } catch (error) {
        console.error('[AppManager] Rename handler error:', error)
      }
    }
  }

  /**
   * What an author's new version makes of an App, without writing anything.
   * A digital human is merged over the user's edits (spec-upgrade.ts); any
   * other App simply becomes the new version.
   */
  function planUpgrade(app: InstalledApp, authorSpec: AppSpec): {
    next: AppSpec
    merged: AppSpec | null
    outcome: SpecUpgradeOutcome
  } {
    const next = validateAppSpec(authorSpec)
    const fromVersion = app.spec.version
    if (app.spec.type === 'skill' && next.type === 'skill' &&
      (classifySkillSource(app.spec) === 'personal' || app.userOverrides.skill?.customized || app.userOverrides.skill?.deleted || app.status === 'uninstalled'
        || skills.editedOutside(app))) {
      return { next, merged: null, outcome: { fromVersion, toVersion: fromVersion, kept: ['skill_files', 'skill_assets', 'skill_content'], editsKnown: true } }
    }
    if (next.type !== 'automation' || app.spec.type !== 'automation') {
      return { next, merged: null, outcome: { fromVersion, toVersion: next.version, kept: [], editsKnown: true } }
    }

    const recorded = store.getAuthorSpec(app.id)
    const original = recorded?.type === 'automation' ? recorded : null
    let merge = mergeAuthorUpgrade(app.spec, original, next)
    let editsKnown = original !== null
    let merged: AppSpec
    try {
      merged = validateAppSpec(merge.spec)
    } catch (err) {
      // Fields from two versions can break a rule spanning fields, such as a
      // kept config_schema lacking a key that a new trigger refers to.
      // Keeping every differing field is the current spec at the new version.
      console.warn('[AppManager] Upgrade merge produced an invalid spec; keeping every differing field', {
        appId: app.id,
        error: err instanceof Error ? err.message : String(err),
      })
      merge = mergeAuthorUpgrade(app.spec, null, next)
      editsKnown = false
      merged = validateAppSpec(merge.spec)
    }
    return { next, merged, outcome: { fromVersion, toVersion: next.version, kept: merge.kept, editsKnown } }
  }

  /**
   * Get an App or throw if not found.
   * Internal helper used by most methods.
   */
  function requireApp(appId: string): InstalledApp {
    if (deleting.has(appId)) throw new Error('This digital human is being permanently deleted.')
    const app = store.getById(appId)
    if (!app) {
      throw new AppNotFoundError(appId)
    }
    return app
  }

  /**
   * Resolve the work directory path for an App.
   * Space-scoped: {spacePath}/.halo/apps/{appId}/
   * Global: {haloDir}/apps/{appId}/
   */
  function resolveWorkDir(appId: string, spaceId: string | null): string {
    const app = store.getById(appId)
    if (app?.dataPath) return app.dataPath
    if (spaceId === null) {
      return join(getGlobalAppDir(), 'apps', appId)
    }
    const spacePath = getAppDataPath(spaceId)
    if (!spacePath) {
      throw new SpaceNotFoundError(spaceId)
    }
    return join(spacePath, '.halo', 'apps', appId)
  }

  /**
   * Ensure a directory exists, creating it recursively if needed.
   */
  function ensureDir(dirPath: string): void {
    if (!existsSync(dirPath)) {
      mkdirSync(dirPath, { recursive: true })
    }
  }

  /**
   * One-time knowledge-base seed for an already-loaded App record.
   * No-op for non-automation types and apps already seeded. Failures are
   * logged only -- seeding must never block install or startup.
   */
  function seedKnowledgeIfNeeded(app: InstalledApp): void {
    if (app.knowledgeSeeded) return
    if (app.spec.type !== 'automation') return
    try {
      seedAppKnowledgeBases(app.id, app.spaceId)
      store.markKnowledgeSeeded(app.id)
      // The caller's record outlives this call (install emits it as the
      // install-event payload), so it must not keep reporting `false`.
      app.knowledgeSeeded = true
    } catch (err) {
      console.error(`[AppManager] Knowledge base seeding failed for ${app.id}:`, err)
    }
  }

  /**
   * Recursively delete all contents of a directory without removing the directory itself.
   * Returns the number of files removed.
   */
  function clearDirContents(dirPath: string): number {
    let removed = 0
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      const fullPath = join(dirPath, entry.name)
      if (entry.isDirectory()) {
        removed += clearDirContents(fullPath)
        rmSync(fullPath, { recursive: true, force: true })
      } else {
        unlinkSync(fullPath)
        removed++
      }
    }
    return removed
  }

  /**
   * List effective apps of a given type for a space.
   * Merges global (spaceId=null) + space-scoped apps.
   * Space-scoped apps override global ones sharing the same specId.
   * Only returns active (non-uninstalled) apps.
   */
  function listEffectiveByType(type: 'mcp' | 'skill', spaceId: string): InstalledApp[] {
    // Get global apps of this type
    const globalApps = store.list({ spaceId: null, type }).filter(a => a.status !== 'uninstalled')
    // Get space-scoped apps of this type
    const spaceApps = store.list({ spaceId, type }).filter(a => a.status !== 'uninstalled')

    // Build effective set: space overrides global by specId
    const spaceSpecIds = new Set(spaceApps.map(a => a.specId))
    const effective: InstalledApp[] = [
      ...spaceApps,
      ...globalApps.filter(a => !spaceSpecIds.has(a.specId)),
    ]
    return effective
  }

  /** Only different authored names may receive a derived-name collision suffix. */
  function isSameSkill(occupant: InstalledApp, spec: SkillSpec): boolean {
    if (occupant.spec.type !== 'skill') return false
    const occupantSpec = occupant.spec
    return (occupantSpec.display_name ?? occupantSpec.name) === (spec.display_name ?? spec.name)
  }

  /**
   * Command-name derivation can map two different authored names onto the same
   * result. Sharing a specId would mean sharing a directory, so installing one
   * would overwrite the other's files and uninstalling one would delete them;
   * a numeric suffix keeps them apart. Only derived names need this — a name
   * the author typed verbatim collides exactly as it always has.
   */
  function withUniqueSkillName(spec: SkillSpec, spaceId: string | null): SkillSpec {
    if (!spec.display_name) return spec
    const base = spec.name
    let candidate = base
    for (let suffix = 2; ; suffix++) {
      const occupant = store.getBySpecAndSpace(candidate, spaceId)
      if (!occupant || isSameSkill(occupant, spec)) {
        return candidate === base ? spec : { ...spec, name: candidate }
      }
      candidate = `${base}-${suffix}`
    }
  }

  // ── Service Interface Implementation ─────────

  const service: AppManagerService = {
    // ── Installation ──────────────────────────

    async install(
      spaceId: string | null,
      spec: AppSpec,
      userConfig?: Record<string, unknown>,
      naming?: CatalogNaming,
    ): Promise<string> {
      if (spaceId && retiringSpaces.has(spaceId)) throw new Error('This workspace is being deleted. Choose another workspace for the installation.')
      // For space-scoped installs, validate space exists
      if (spaceId !== null) {
        const spacePath = getSpacePath(spaceId)
        if (!spacePath) {
          throw new SpaceNotFoundError(spaceId)
        }
      }

      // Validate spec before any DB operations. The validated result is what
      // gets persisted: parsing is also where a skill's identifier is
      // normalized, so discarding it would let an un-normalized name through.
      const validated = validateAppSpec(spec)
      if (validated.type === 'automation' && spaceId === null) {
        throw new AutomationSpaceRequiredError(validated.name)
      }
      const installSpec: AppSpec = validated.type === 'skill'
        ? withUniqueSkillName(validated, spaceId)
        : validated

      // Security policy: reject MCP installs whose stdio command matches the
      // configured blacklist. The predicate short-circuits to false on
      // open-source builds (no policy → no blacklist → never blocked), so
      // this branch is free except in enterprise variants that opt in.
      if (installSpec.type === 'mcp') {
        const mcpCommand = installSpec.mcp_server?.command
        if (mcpCommand && isMcpCommandBlocked(mcpCommand)) {
          throw new McpCommandBlockedError(mcpCommand)
        }
      }

      const source = installSpec.store?.install_source
      const catalog = naming === catalogNaming && installSpec.name === validated.name &&
        (source === 'store' || source === 'builtin' || source === 'bundled') ? catalogNaming : undefined
      if (installSpec.type === 'skill') {
        const result = skills.install(spaceId, installSpec, userConfig, catalog)
        if (!result.reused) notifyInstalled(result.app)
        console.log(`[AppManager] ${result.reused ? 'Reused' : 'Installed'} skill ${result.app.id}`)
        return result.app.id
      }

      const authorSpec = hasUpgradeSource(installSpec) ? installSpec : null

      // Check for duplicate installation
      const specId = installSpec.name // Use spec name as the canonical spec identifier
      const existing = store.getBySpecAndSpace(specId, spaceId)
      if (existing) {
        if (existing.spec.type === 'skill' || deleting.has(existing.id)) throw new AppAlreadyInstalledError(specId, spaceId)
        // If the existing record is uninstalled, reinstall it with the new spec
        if (existing.status === 'uninstalled') {
          // Update spec in case it changed
          store.updateSpecAndAuthorSpec(existing.id, installSpec, authorSpec, { catalog })
          // Update config if provided
          if (userConfig) {
            store.updateConfig(existing.id, userConfig)
          }
          // Reinstall (transitions from uninstalled -> active)
          service.reinstall(existing.id)
          console.log(
            `[AppManager] Reinstalled previously uninstalled app '${specId}' (${existing.id})`
          )
          // Re-emit install event: from analytics' perspective a reinstall is
          // a fresh install (the app re-enters the active population).
          const reinstalled = store.getById(existing.id)
          if (reinstalled) {
            // Catches Apps that predate the knowledge-base feature: the
            // startup backfill skips uninstalled records, so this is their
            // first moment back in the live population. Already-seeded Apps
            // no-op, so a user's manual unbind is never overwritten.
            seedKnowledgeIfNeeded(reinstalled)
            notifyInstalled(reinstalled)
          }
          return existing.id
        }

        throw new AppAlreadyInstalledError(specId, spaceId)
      }

      // Generate unique ID
      const appId = uuidv4()

      // Build the InstalledApp record
      const app: InstalledApp = {
        id: appId,
        specId,
        spaceId,
        spec: installSpec,
        status: 'active',
        userConfig: userConfig ?? {},
        userOverrides: {},
        permissions: {
          granted: [],
          denied: [],
        },
        installedAt: Date.now(),
        upgradeStrategy: 'auto',
        knowledgeSeeded: false,
      }

      // Persist to SQLite first (atomic: if this fails, no filesystem side effects).
      try {
        store.insert(app, authorSpec, catalog)
      } catch (dbError: unknown) {
        const sqliteCode = (dbError as { code?: string })?.code
        if (sqliteCode === 'SQLITE_CONSTRAINT_UNIQUE' || sqliteCode === 'SQLITE_CONSTRAINT') {
          throw new AppAlreadyInstalledError(specId, spaceId)
        }
        throw dbError
      }

      // Create work directories after the DB record is committed.
      const workDir = resolveWorkDir(appId, spaceId)
      const memoryDir = join(workDir, 'memory')

      try {
        ensureDir(workDir)
        ensureDir(memoryDir)
      } catch (dirError) {
        // Roll back the DB record to keep the install atomic
        try { store.delete(appId) } catch { /* best-effort rollback */ }
        throw dirError
      }

      // Seeding writes into knowledge-base metadata, which the rollback above
      // cannot undo -- so it runs only once the install can no longer fail.
      seedKnowledgeIfNeeded(app)

      const scope = spaceId ? `space ${spaceId}` : 'global'
      console.log(
        `[AppManager] Installed app '${specId}' (${appId}) in ${scope}`
      )

      // Notify session-manager to invalidate affected sessions
      if (installSpec.type === 'mcp') {
        emitMcpChange(spaceId, { appId, specId, action: 'installed' })
      }

      // Fire install event for analytics / external subscribers.
      // Handlers run in try/catch so business flow is unaffected.
      notifyInstalled(app)

      return appId
    },

    async importMcpConnection(spaceId: string | null, spec: McpSpec, userConfig: Record<string, unknown>): Promise<string> {
      const incoming = validateAppSpec(spec)
      if (incoming.type !== 'mcp') throw new Error('Only MCP connections can be imported')

      const existing = store.getBySpecAndSpace(incoming.name, spaceId)
      if (existing && existing.spec.type !== 'mcp') {
        throw new AppAlreadyInstalledError(incoming.name, spaceId)
      }
      if (!existing || existing.status === 'uninstalled') {
        return service.install(spaceId, incoming, userConfig)
      }

      const nextSpec = validateAppSpec({ ...existing.spec, mcp_server: incoming.mcp_server }) as McpSpec
      if (isMcpCommandBlocked(nextSpec.mcp_server.command)) {
        throw new McpCommandBlockedError(nextSpec.mcp_server.command)
      }

      // Notify only after both the connection and its credentials are committed.
      store.updateMcpConnection(existing.id, nextSpec, userConfig)
      emitMcpChange(existing.spaceId, { appId: existing.id, specId: existing.specId, action: 'updated' })
      console.log(`[AppManager] Updated MCP connection ${existing.id}`)
      return existing.id
    },

    async uninstall(appId: string, options?: UninstallOptions): Promise<void> {
      const app = requireApp(appId)
      if (dataHolds.has(appId) || relocating.has(appId) || store.getDataRelocation(appId)) throw new Error('This digital human is moving to another workspace. Retry the move before removing or changing its data.')
      if (app.spec.type === 'skill') {
        await skills.trash(app)
        if (app.status !== 'uninstalled') {
          notifyStatusChange(appId, app.status, 'uninstalled')
          notifyUninstalled(app, options?.reason ?? 'user')
        }
        return
      }

      // Soft-delete: transition to 'uninstalled' status and record timestamp
      const oldStatus = app.status
      const newStatus: AppStatus = 'uninstalled'

      if (!isValidTransition(oldStatus, newStatus)) {
        throw new InvalidStatusTransitionError(appId, oldStatus, newStatus)
      }

      store.updateStatus(appId, newStatus, null, null)
      store.updateUninstalledAt(appId, Date.now())
      notifyStatusChange(appId, oldStatus, newStatus)

      // Notify session-manager to invalidate affected sessions
      if (app.spec.type === 'mcp') {
        emitMcpChange(app.spaceId, { appId, specId: app.specId, action: 'uninstalled' })
      }

      console.log(
        `[AppManager] Soft-deleted app ${appId} (was: ${oldStatus})`
      )

      // Fire uninstall event. `app` was captured by requireApp() before the
      // status transition so subscribers receive the original spec metadata.
      notifyUninstalled(app, options?.reason ?? 'user')
    },

    reinstall(appId: string): void {
      const app = requireApp(appId)
      const oldStatus = app.status
      const newStatus: AppStatus = 'active'

      if (oldStatus !== 'uninstalled') {
        throw new InvalidStatusTransitionError(appId, oldStatus, newStatus)
      }

      if (app.spec.type === 'skill') {
        skills.reinstall(app)
      } else {
        store.updateStatus(appId, newStatus, null, null)
        store.updateUninstalledAt(appId, null)
      }
      notifyStatusChange(appId, oldStatus, newStatus)

      // Notify session-manager to invalidate affected sessions
      if (app.spec.type === 'mcp') {
        emitMcpChange(app.spaceId, { appId, specId: app.specId, action: 'reinstalled' })
      }

      console.log(`[AppManager] Reinstalled app ${appId}`)
    },

    async deleteApp(appId: string, options?: DeleteAppOptions): Promise<void> {
      const app = requireApp(appId)
      if (dataHolds.has(appId) || relocating.has(appId) || store.getDataRelocation(appId)) throw new Error('This digital human is moving to another workspace. Retry the move before removing or changing its data.')
      if (app.spec.type === 'skill') {
        await service.uninstall(appId)
        return
      }

      // Built-in apps are bundled with the build itself and cannot be permanently
      // deleted by user-initiated paths — the loader would just re-create them on
      // next launch, silently reviving userConfig the user thought they erased.
      // Internal callers (loader GC, full-space deletion) may bypass via the
      // `allowBuiltin` option. IPC / HTTP layers must NOT forward that option.
      if (isBuiltinApp(app) && options?.allowBuiltin !== true) {
        throw new BuiltinAppProtectedError(appId, app.specId, 'deleteApp')
      }

      if (app.status !== 'uninstalled') {
        throw new InvalidStatusTransitionError(
          appId,
          app.status,
          'uninstalled' as AppStatus,
          'App must be uninstalled before permanent deletion'
        )
      }

      // The row is gone after this, so any KB still bound to it would be a
      // dangling reference. Only done here (not on soft uninstall) — see
      // unbindAppFromAllKBs's doc comment.
      await removePeople(app.spec.type === 'automation' ? [app.id] : [], () => {
        unbindAppFromAllKBs(appId)
        getTaskStateService()?.removeAppConversations(appId)
        store.delete(app.id)
      })

      // Purge the work directory
      try {
        const workDir = resolveWorkDir(appId, app.spaceId)
        if (existsSync(workDir)) {
          rmSync(workDir, { recursive: true, force: true })
          console.log(`[AppManager] Purged work directory: ${workDir}`)
        }
      } catch (error) {
        console.error(`[AppManager] Failed to purge work directory for ${appId}:`, error)
      }

      console.log(`[AppManager] Permanently deleted app ${appId}`)
    },

    // ── Status Management ─────────────────────

    pause(appId: string): void {
      const app = requireApp(appId)
      const oldStatus = app.status
      const newStatus: AppStatus = 'paused'

      if (!isValidTransition(oldStatus, newStatus)) {
        throw new InvalidStatusTransitionError(appId, oldStatus, newStatus)
      }

      if (app.spec.type === 'skill') skills.setAvailability(app, false)
      store.updateStatus(appId, newStatus, null, null)
      notifyStatusChange(appId, oldStatus, newStatus)

      // MCP paused = no longer available in sessions
      if (app.spec.type === 'mcp') {
        emitMcpChange(app.spaceId, { appId, specId: app.specId, action: 'paused' })
      }

      console.log(`[AppManager] App ${appId}: ${oldStatus} -> ${newStatus}`)
    },

    resume(appId: string): void {
      const app = requireApp(appId)
      const oldStatus = app.status
      const newStatus: AppStatus = 'active'

      if (!isValidTransition(oldStatus, newStatus)) {
        throw new InvalidStatusTransitionError(appId, oldStatus, newStatus)
      }

      if (app.spec.type === 'skill') {
        skills.assertAvailable(app)
        skills.setAvailability(app, true)
      }

      // Clear error-related fields on resume
      store.updateStatus(appId, newStatus, null, null)
      notifyStatusChange(appId, oldStatus, newStatus)

      // MCP resumed = available again in sessions
      if (app.spec.type === 'mcp') {
        emitMcpChange(app.spaceId, { appId, specId: app.specId, action: 'resumed' })
      }

      console.log(`[AppManager] App ${appId}: ${oldStatus} -> ${newStatus}`)
    },

    updateStatus(
      appId: string,
      status: AppStatus,
      extra?: { errorMessage?: string; pendingEscalationId?: string }
    ): void {
      const app = requireApp(appId)
      const oldStatus = app.status
      if (app.spec.type === 'skill') {
        if (status === 'uninstalled') throw new Error('Use skill deletion to remove a skill')
        if (status === 'active') skills.assertAvailable(app)
      }

      if (oldStatus === status) {
        // No-op: already in the target status.
        // Still update extra fields if provided.
        store.updateStatus(
          appId,
          status,
          extra?.pendingEscalationId ?? app.pendingEscalationId ?? null,
          extra?.errorMessage ?? app.errorMessage ?? null
        )
        return
      }

      if (!isValidTransition(oldStatus, status)) {
        throw new InvalidStatusTransitionError(appId, oldStatus, status)
      }

      store.updateStatus(
        appId,
        status,
        extra?.pendingEscalationId ?? null,
        extra?.errorMessage ?? null
      )

      notifyStatusChange(appId, oldStatus, status)

      // MCP availability changed: invalidate affected sessions so they
      // rebuild with the correct tool set (e.g. active→error stops the
      // server; error/needs_login→active makes it available again).
      if (app.spec.type === 'mcp') {
        emitMcpChange(app.spaceId, { appId, specId: app.specId, action: 'status' })
      }

      console.log(`[AppManager] App ${appId}: ${oldStatus} -> ${status}`)
    },

    // ── Configuration ─────────────────────────

    updateConfig(appId: string, config: Record<string, unknown>): void {
      const app = requireApp(appId) // Throws if not found
      // Skip the write when nothing actually changed. Compare by value; a key
      // reorder at worst falls through to a harmless no-op write.
      if (JSON.stringify(app.userConfig ?? {}) === JSON.stringify(config)) return
      store.updateConfig(appId, config)
    },

    // Writes the spec, which is the only interval the scheduler reads. An
    // earlier implementation stored it as a user override instead, so the
    // settings panel and this API wrote to two different places and the
    // override silently won.
    updateFrequency(appId: string, subscriptionId: string, frequency: string): void {
      const app = requireApp(appId)
      if (app.spec.type !== 'automation') {
        throw new Error(`App ${appId} has no subscriptions to schedule`)
      }

      const subscriptions = app.spec.subscriptions ?? []
      const index = subscriptions.findIndex(
        (sub, i) => (sub.id ?? String(i)) === subscriptionId && sub.source.type === 'schedule'
      )
      if (index === -1) {
        throw new Error(`Schedule subscription not found: ${appId}/${subscriptionId}`)
      }

      // Callers pass either an interval ("30m") or a cron expression
      // ("0 8 * * *"). They occupy the same slot and are mutually exclusive, so
      // the one not being set is cleared — a leftover would keep competing for
      // the schedule. The spec's own validation rejects a malformed value.
      const isInterval = /^\d+[smhd]$/.test(frequency.trim())
      const schedule = isInterval
        ? { every: frequency.trim(), cron: undefined }
        : { every: undefined, cron: frequency.trim() }

      const target = subscriptions[index]
      const next = subscriptions.map((sub, i) =>
        i === index
          ? { ...sub, source: { ...target.source, config: { ...target.source.config, ...schedule } } }
          : sub
      )

      service.updateSpec(appId, { subscriptions: next })
    },

    updateOverrides(appId: string, partial: Partial<InstalledApp['userOverrides']>): void {
      if (Object.hasOwn(partial, 'skill')) {
        console.warn('[AppManager] External skill installation metadata was rejected', { appId })
        throw new Error('Skill installation metadata cannot be changed through user overrides')
      }
      const app = requireApp(appId)
      // JSON Merge Patch semantics: null or undefined removes the key.
      // This ensures both the IPC path (undefined via structured clone) and the
      // HTTP path (null via JSON serialization) correctly clear optional fields.
      const merged: Record<string, unknown> = { ...app.userOverrides }
      const patch = partial as Record<string, unknown>
      if (Object.hasOwn(patch, 'disabledToolNames') ||
          (Object.hasOwn(patch, 'legacyDisabledTools') && !Object.hasOwn(patch, 'disabledTools'))) {
        throw new Error('Use disabledTools to replace tool choices')
      }
      for (const [key, value] of Object.entries(patch)) {
        if (key === 'disabledTools' || key === 'legacyDisabledTools') {
          if (app.spec.type !== 'mcp') throw new Error(`${key} applies to MCP servers only`)
          if (value != null && (!Array.isArray(value) || value.length > MAX_DISABLED_TOOLS ||
              !value.every(tool => typeof tool === 'string' && tool.trim() && tool.length <= MAX_TOOL_NAME_LENGTH))) {
            throw new Error(`${key} must be a list of at most ${MAX_DISABLED_TOOLS} tool names`)
          }
          const tools = [...new Set((value as string[] | null | undefined) ?? [])]
          if (key === 'legacyDisabledTools') {
            const stored = new Set(app.userOverrides.disabledTools)
            if (tools.some(tool => !stored.has(tool))) throw new Error('Cannot add legacy tool choices')
            if (tools.length) merged.disabledTools = tools
            else delete merged.disabledTools
          } else {
            if (!Object.hasOwn(patch, 'legacyDisabledTools')) delete merged.disabledTools
            if (tools.length) merged.disabledToolNames = tools
            else delete merged.disabledToolNames
          }
          continue
        }
        if (key === 'mcpContext') {
          if (app.spec.type !== 'mcp') throw new Error('mcpContext applies to MCP servers only')
          const context = mergeMcpContextPreferences(app.userOverrides.mcpContext, value)
          if (context) merged.mcpContext = context
          else delete merged.mcpContext
          continue
        }
        if (key === 'engineId' && value != null && (app.spec.type !== 'automation' || !isEngineId(value))) {
          console.warn('[AppManager] Engine preference was rejected', { appId, reason: app.spec.type !== 'automation' ? 'not-automation' : 'unknown-engine' })
          throw new Error(app.spec.type !== 'automation' ? 'engineId applies to digital humans only' : 'Invalid engineId')
        }
        if (value == null) {
          delete merged[key]
        } else if (key === 'chatReasoningEffort' && !isReasoningEffortLevel(value)) {
          throw new Error(`Invalid chatReasoningEffort: ${String(value)}`)
        } else if (key === 'tags') {
          const tags = normalizeTags(value)
          if (tags.length > 0) merged[key] = tags
          else delete merged[key]
        } else {
          // Memory settings merge field by field, so a change to one never
          // resets another that a concurrent change just saved.
          merged[key] = key === 'memory'
            ? { ...(merged.memory as object | undefined), ...sanitizeMemorySettings(value) }
            : value
        }
      }
      if (isEngineId(merged.engineId) && ['engineId', 'modelSourceId', 'modelId'].some(key => Object.hasOwn(partial, key))) {
        const sources = getConfig().aiSources
        const selected = sources?.version === 2 ? resolveModelSelection(sources, merged as InstalledApp['userOverrides']) : null
        if (selected?.source) assertEngineSourceCompatible(merged.engineId, selected.source)
        else if (selected?.group) assertEngineSourceCompatible(merged.engineId, { isGroup: true })
      }
      store.updateOverrides(appId, merged as InstalledApp['userOverrides'])

      if (app.userOverrides.engineId !== merged.engineId) {
        console.log('[AppManager] Digital human engine preference saved', { appId, engineId: merged.engineId ?? 'default' })
      }

      // Sessions were given the server's tools when they were built.
      const toolChoicesChanged = (['disabledTools', 'disabledToolNames'] as const).some(key =>
        JSON.stringify([...(app.userOverrides[key] ?? [])].sort()) !==
        JSON.stringify([...((merged[key] as string[] | undefined) ?? [])].sort()))
      if (toolChoicesChanged || (app.userOverrides.spaceMemoryAccess === true) !== (merged.spaceMemoryAccess === true)) notifyAuthorityChanged(appId)
      if (toolChoicesChanged) {
        console.log(`[AppManager] App ${appId}: MCP tool choices changed`)
        emitMcpChange(app.spaceId, { appId, specId: app.specId, action: 'tools' })
      } else if (mcpContextPreferencesKey(app.userOverrides.mcpContext) !==
        mcpContextPreferencesKey((merged as InstalledApp['userOverrides']).mcpContext)) {
        emitMcpChange(app.spaceId, { appId, specId: app.specId, action: 'context' })
      }
    },

    setUpgradeStrategy(appId: string, strategy: UpgradeStrategy): void {
      requireApp(appId) // Throws if not found
      if (strategy !== 'auto' && strategy !== 'notify' && strategy !== 'manual') {
        throw new Error(`Invalid upgrade strategy: ${strategy}`)
      }
      store.updateUpgradeStrategy(appId, strategy)
      console.log(`[AppManager] App ${appId}: upgradeStrategy -> ${strategy}`)
    },

    addIgnoredVersion(appId: string, version: string): void {
      const app = requireApp(appId)
      const current = app.ignoredVersions ?? []
      if (current.includes(version)) return
      store.updateIgnoredVersions(appId, [...current, version])
      console.log(`[AppManager] App ${appId}: ignore version ${version}`)
    },

    updateSpec(appId: string, specPatch: Record<string, unknown>, naming?: OwnerNaming): void {
      const app = requireApp(appId)
      if (dataHolds.has(appId) || relocating.has(appId) || store.getDataRelocation(appId)) throw new Error('This digital human is moving to another workspace. Retry the move before removing or changing its data.')
      if (app.spec.type === 'skill') {
        skills.update(app, specPatch)
        return
      }
      if (specPatch.type === 'skill') throw new Error('Install a skill independently instead of changing an app type')

      // JSON Merge Patch: merge top-level fields, null = delete
      const currentSpec = app.spec as unknown as Record<string, unknown>
      const merged: Record<string, unknown> = { ...currentSpec }

      for (const [key, value] of Object.entries(specPatch)) {
        if (value === null) {
          delete merged[key]
        } else {
          merged[key] = value
        }
      }

      // Re-validate the merged spec through Zod
      const validatedSpec = validateAppSpec(merged)

      // Security policy: a spec update can change `mcp_server.command` (or
      // flip a non-MCP app into an MCP app). Re-run the blacklist check on
      // the merged result so a PATCH cannot bypass the install-time gate.
      if (validatedSpec.type === 'mcp') {
        const mcpCommand = validatedSpec.mcp_server?.command
        if (mcpCommand && isMcpCommandBlocked(mcpCommand)) {
          throw new McpCommandBlockedError(mcpCommand)
        }
      }

      const renamed = naming === ownerNaming && specPatch.name === validatedSpec.name ? ownerNaming : undefined
      store.updateSpec(appId, validatedSpec, renamed)
      notifyRenamed(appId, app.spec.name, validatedSpec.name, renamed)

      // MCP server definition may have changed (command/args/env/etc.):
      // invalidate affected sessions so they reconnect with the new config.
      if (validatedSpec.type === 'mcp') {
        emitMcpChange(app.spaceId, { appId, specId: app.specId, action: 'updated' })
      }

      console.log(`[AppManager] Updated spec for app ${appId}`)
    },

    updateSkillRecord(appId, change): void {
      const app = requireApp(appId)
      skills.updateRecord(app, change)
      if (change.status && change.status !== app.status) notifyStatusChange(appId, app.status, change.status)
    },

    listSkillRecords(spaceId): InstalledApp[] {
      return store.listSkillRecords(spaceId)
    },

    getSkillRecord(appId): InstalledApp | null {
      const app = store.getById(appId)
      return app?.spec.type === 'skill' ? app : null
    },

    reconcileManagedToolSkill: skills.reconcileManagedToolSkill,
    removeManagedToolSkill: skills.removeManagedToolSkill,
    listStaleToolSkills: skills.listStaleToolSkills,
    listManagedToolSkillIds: () => store.listManagedToolSkillIds(),
    listManagedToolSkillFolders: skills.listManagedToolSkillFolders,

    upgradeSpec(appId: string, authorSpec: AppSpec): SpecUpgradeOutcome {
      if (dataHolds.has(appId) || relocating.has(appId) || store.getDataRelocation(appId)) throw new Error('This digital human is moving to another workspace. Retry after the move finishes.')
      const app = requireApp(appId)
      const { next, merged, outcome } = planUpgrade(app, authorSpec)
      if (app.spec.type === 'skill') {
        if (outcome.kept.length > 0) {
          console.log('[AppManager] Kept customized or deleted skill at its current version', { appId, version: app.spec.version })
          return outcome
        }
        skills.update(app, next as unknown as Record<string, unknown>, true)
      } else if (merged) {
        store.updateSpecAndAuthorSpec(appId, merged, next)
        notifyRenamed(appId, app.spec.name, merged.name)
        const keptNote = outcome.kept.length > 0
          ? ` keeping ${outcome.editsKnown ? 'edited' : 'undetermined'} fields: ${outcome.kept.join(', ')}`
          : ''
        console.log(`[AppManager] Upgraded app ${appId} ${outcome.fromVersion} -> ${outcome.toVersion}${keptNote}`)
      } else {
        service.updateSpec(appId, next as unknown as Record<string, unknown>)
      }
      notifySpecUpgraded(appId, outcome)
      return outcome
    },

    replaceSkillFromAuthor(appId: string, authorSpec: SkillSpec): SpecUpgradeOutcome {
      const app = requireApp(appId)
      const next = validateAppSpec(authorSpec)
      if (app.spec.type !== 'skill' || next.type !== 'skill' || classifySkillSource(app.spec) === 'personal') {
        console.warn('[AppManager] Author package replacement requires a managed skill', { appId })
        throw new Error('Only a managed skill can take an author package replacement')
      }
      if (app.status === 'uninstalled' || app.userOverrides.skill?.deleted) {
        console.warn('[AppManager] Author package replacement refused a deleted skill', { appId })
        throw new Error('This skill was deleted. Explicitly reinstall it before changing its files.')
      }
      skills.update(app, next as unknown as Record<string, unknown>, true)
      const outcome = { fromVersion: app.spec.version, toVersion: next.version, kept: [], editsKnown: true }
      notifySpecUpgraded(appId, outcome)
      return outcome
    },

    previewUpgradeSpec(appId: string, authorSpec: AppSpec): SpecUpgradeOutcome {
      return planUpgrade(requireApp(appId), authorSpec).outcome
    },

    adoptAuthorVersion(appId: string, fields: readonly string[]): string[] {
      const app = requireApp(appId)
      const original = store.getAuthorSpec(appId)
      if (app.spec.type !== 'automation' || original?.type !== 'automation') {
        throw new Error('No author’s version is recorded for this digital human')
      }
      const patch = authorVersionPatch(app.spec, original, fields)
      const changed = Object.keys(patch)
      if (changed.length === 0) return []
      service.updateSpec(appId, patch)
      console.log(`[AppManager] App ${appId} switched to the author's version of: ${changed.join(', ')}`)
      return changed
    },

    recordAuthorSpec(appId: string, authorSpec: AppSpec): boolean {
      const app = requireApp(appId)
      const spec = validateAppSpec(authorSpec)
      if (app.spec.type !== 'automation' || spec.type !== 'automation') return false
      // Another version's spec would attribute the differences between the two
      // versions to the user.
      if (compareDotVersions(spec.version, app.spec.version) !== 0) return false
      const recorded = store.recordAuthorSpec(appId, spec)
      if (recorded) console.log(`[AppManager] Recorded the author's original of app ${appId} at ${spec.version}`)
      return recorded
    },

    getAuthorSpec(appId: string): AppSpec | null {
      return store.getAuthorSpec(appId)
    },

    listStoreInstallsWithoutAuthorSpec(): string[] {
      return store.listStoreInstallsWithoutAuthorSpec()
    },

    async moveToSpace(appId: string, newSpaceId: string | null): Promise<void> {
      if (newSpaceId && retiringSpaces.has(newSpaceId)) throw new Error('This workspace is being deleted. Choose another workspace.')
      const app = requireApp(appId)

      // Cannot move an uninstalled app
      if (app.status === 'uninstalled') {
        throw new InvalidStatusTransitionError(
          appId,
          app.status,
          app.status,
          `App ${appId} is uninstalled and cannot be moved to a different space`
        )
      }

      // No-op: already in the target scope
      if (app.spaceId === newSpaceId) {
        return
      }

      if (app.spec.type === 'automation') {
        if (newSpaceId === null) throw new AutomationSpaceRequiredError(app.spec.name)
        throw new Error('Digital humans must move through the runtime workspace relocation')
      }

      // Validate that the target space exists (if non-global)
      if (newSpaceId !== null) {
        const spacePath = getSpacePath(newSpaceId)
        if (!spacePath) {
          throw new SpaceNotFoundError(newSpaceId)
        }
      }

      if (app.spec.type === 'skill') {
        skills.move(app, newSpaceId)
        return
      }

      // Guard: reject if the same specId is already installed (and active) in the target scope.
      // Uninstalled records are ignored — moving an app to a scope with an uninstalled
      // record of the same specId would first require hard-deleting that record, but
      // that's an edge case we handle by failing gracefully rather than silently overwriting.
      const conflict = store.getBySpecAndSpace(app.specId, newSpaceId)
      if (conflict && conflict.status !== 'uninstalled') {
        throw new AppAlreadyInstalledError(app.specId, newSpaceId)
      }
      // If there's an uninstalled conflict, hard-delete it first to make room
      if (conflict && conflict.status === 'uninstalled') {
        if (conflict.spec.type === 'skill') throw new AppAlreadyInstalledError(app.specId, newSpaceId)
        if (conflict.spec.type === 'automation') await removePeople([conflict.id], () => store.delete(conflict.id))
        else store.delete(conflict.id)
        console.log(
          `[AppManager] Removed stale uninstalled record '${conflict.specId}' (${conflict.id}) to make room for move`
        )
      }

      const oldSpaceId = app.spaceId

      // Persist the new spaceId. The DB unique-index guards against races.
      store.updateSpaceId(appId, newSpaceId)
      notifyAuthorityChanged(appId)

      // For MCP apps: notify both old and new scopes so session-manager
      // can invalidate the affected sessions on both sides.
      if (app.spec.type === 'mcp') {
        emitMcpChange(oldSpaceId, { appId, specId: app.specId, action: 'moved' })
        emitMcpChange(newSpaceId, { appId, specId: app.specId, action: 'moved' })
      }

      // Knowledge base bindings are deliberately NOT reseeded on move: the
      // binding set became the user's own after the initial seed, and a
      // cross-space move is a relocation, not a re-birth of the app.
      const fromScope = oldSpaceId === null ? 'global' : `space ${oldSpaceId}`
      const toScope   = newSpaceId === null ? 'global' : `space ${newSpaceId}`
      console.log(`[AppManager] Moved app ${appId} from ${fromScope} to ${toScope}`)
    },

    holdWorkspaceData(appIds, retiringSpaceId): () => void {
      const ids = [...new Set(appIds)]
      if (ids.some(id => deleting.has(id))) throw new Error('A digital human is being permanently deleted.')
      for (const id of ids) dataHolds.set(id, (dataHolds.get(id) ?? 0) + 1)
      if (retiringSpaceId) retiringSpaces.set(retiringSpaceId, (retiringSpaces.get(retiringSpaceId) ?? 0) + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        for (const id of ids) {
          const count = dataHolds.get(id)! - 1
          if (count > 0) dataHolds.set(id, count)
          else dataHolds.delete(id)
        }
        if (retiringSpaceId) {
          const count = retiringSpaces.get(retiringSpaceId)! - 1
          if (count > 0) retiringSpaces.set(retiringSpaceId, count)
          else retiringSpaces.delete(retiringSpaceId)
        }
      }
    },

    async relocateAutomationData(appId, spaceId, options): Promise<{ fileCount: number }> {
      const app = requireApp(appId)
      if (app.spec.type !== 'automation') throw new Error('Only digital humans have workspace data to relocate')
      const spacePath = getAppDataPath(spaceId)
      if (!spacePath) throw new SpaceNotFoundError(spaceId)
      if (relocating.has(appId)) throw new Error('This digital human is already moving to another workspace')
      const journalPath = join(getGlobalAppDir(), 'app-relocations', appId)
      const target = join(spacePath, '.halo', 'apps', appId)
      relocating.add(appId)
      let committed = false
      let began = false
      let transfer: Awaited<ReturnType<typeof prepareAppDataRelocation>> | undefined
      try {
        const previous = store.getDataRelocation(appId)
        if (previous) {
          await recoverAppDataRelocation(previous.journalPath, previous.committed)
          store.finishDataRelocation(appId)
        }
        await mkdir(join(getGlobalAppDir(), 'app-relocations'), { recursive: true })
        store.beginDataRelocation(appId, journalPath, spaceId)
        began = true
        transfer = await prepareAppDataRelocation({ appId, target, sources: options.sources, journalPath, reloadInstructions: true })
        store.commitDataRelocation(appId, spaceId, options.commitEnvironments)
        committed = true
        recoveryRequired.delete(appId)
        notifyAuthorityChanged(appId)
        try {
          await transfer.commit()
          store.finishDataRelocation(appId)
        } catch (error) {
          console.error('[AppManager] Workspace relocation committed; cleanup will be retried', { appId, spaceId, error })
        }
        return { fileCount: transfer.fileCount }
      } catch (error) {
        if (began && !committed) {
          try {
            if (transfer) await transfer.rollback()
            else await recoverAppDataRelocation(journalPath, false)
            store.finishDataRelocation(appId)
          } catch (rollbackError) {
            recoveryRequired.add(appId)
            console.error('[AppManager] Workspace relocation rollback failed; recovery retained', { appId, spaceId, error, rollbackError })
            throw new AggregateError([error, rollbackError], 'The workspace move could not finish or restore all files. Retained data will be recovered before work resumes.')
          }
        }
        console.error('[AppManager] Workspace relocation failed', { appId, spaceId, error })
        throw error
      } finally {
        relocating.delete(appId)
      }
    },

    assertAppDataAvailable(appId: string): void {
      if (recoveryRequired.has(appId)) throw new Error('A workspace move needs file recovery before this digital human can write again. Retry the move or restart Halo.')
    },

    listLegacyDataAppIds(): string[] {
      return store.listLegacyDataAppIds()
    },

    async recoverDataRelocations(): Promise<string[]> {
      const failed: string[] = []
      for (const relocation of store.listDataRelocations()) {
        try {
          await recoverAppDataRelocation(relocation.journalPath, relocation.committed)
          store.finishDataRelocation(relocation.appId)
          recoveryRequired.delete(relocation.appId)
          console.warn('[AppManager] Interrupted workspace relocation recovered', { appId: relocation.appId, committed: relocation.committed })
        } catch (error) {
          failed.push(relocation.appId)
          console.error('[AppManager] Workspace relocation recovery failed; files retained for retry', { appId: relocation.appId, error })
        }
      }
      return failed
    },

    // ── Knowledge Base ────────────────────────

    ensureKnowledgeSeeded(appId: string): void {
      const app = requireApp(appId)
      seedKnowledgeIfNeeded(app)
    },

    // ── Run Tracking ──────────────────────────

    updateLastRun(appId: string, outcome: RunOutcome, errorMessage?: string): void {
      requireApp(appId) // Throws if not found
      store.updateLastRun(appId, Date.now(), outcome, errorMessage ?? null)
    },

    // ── Queries ───────────────────────────────

    getApp(appId: string): InstalledApp | null {
      const app = store.getById(appId)
      return app ? readPersonalSkill(app) : null
    },

    getStudioSummary(language, excludeIds) { return store.getStudioSummary(language, excludeIds) },

    listPeopleDirectory(filter) { return store.listPeopleDirectory(filter) },
    listTagCounts(type, excludeIds) { return store.listTagCounts(type, excludeIds) },

    renameTag(type, from, to) {
      const source = cleanTag(from)
      if (!source) throw new Error('Name the tag to change')
      const target = to == null ? null : requireTag(to)
      const changed = store.renameTag(type, source, target)
      if (changed > 0) console.log(`[AppManager] Tag ${target ? 'renamed' : 'removed'} on ${changed} ${type} item(s)`)
      return changed
    },

    listPersonIdsByStatus(statuses) { return store.listPersonIdsByStatus(statuses) },

    listInstalledPeople(spaceId, ids) { return store.listInstalledPeople(spaceId, ids) },
    listAppLocations(spaceId) { return store.listAppLocations(spaceId) },

    listApps(filter?: AppListFilter): InstalledApp[] {
      return store.list(filter)
    },

    listEffectiveMcpApps(spaceId: string): InstalledApp[] {
      return listEffectiveByType('mcp', spaceId)
    },

    listEffectiveSkillApps(spaceId: string): InstalledApp[] {
      const local = store.listSkillRecords(spaceId).filter(app => app.status === 'active' && !app.userOverrides.skill?.deleted)
      const names = new Set(local.map(app => app.spec.name))
      return [...local, ...store.listSkillRecords(null).filter(app =>
        app.status === 'active' && !app.userOverrides.skill?.deleted && !names.has(app.spec.name))]
        .map(app => service.getApp(app.id)!)
    },

    // ── Permissions ───────────────────────────

    grantPermission(appId: string, permission: string): void {
      const app = requireApp(appId)

      // Skip the write when the permission is already in the target state.
      if (app.permissions.granted.includes(permission) &&
          !app.permissions.denied.includes(permission)) {
        return
      }

      const permissions = { ...app.permissions }
      if (!permissions.granted.includes(permission)) {
        permissions.granted = [...permissions.granted, permission]
      }
      permissions.denied = permissions.denied.filter(p => p !== permission)

      store.updatePermissions(appId, permissions)
      notifyAuthorityChanged(appId)
    },

    revokePermission(appId: string, permission: string): void {
      const app = requireApp(appId)

      // Skip the write when the permission is already in the target state.
      if (app.permissions.denied.includes(permission) &&
          !app.permissions.granted.includes(permission)) {
        return
      }

      const permissions = { ...app.permissions }
      permissions.granted = permissions.granted.filter(p => p !== permission)
      if (!permissions.denied.includes(permission)) {
        permissions.denied = [...permissions.denied, permission]
      }

      store.updatePermissions(appId, permissions)
      notifyAuthorityChanged(appId)
    },

    // ── File System ───────────────────────────

    getAppWorkDir(appId: string): string {
      if (relocating.has(appId)) throw new Error('This digital human is moving to another workspace. Its storage will be available when the move finishes.')
      service.assertAppDataAvailable(appId)
      let app = requireApp(appId)
      if (app.spec.type === 'automation' && (!app.spaceId || !getAppDataPath(app.spaceId))) {
        if (!getAppDataPath('halo-temp')) throw new SpaceNotFoundError('halo-temp')
        store.updateSpaceId(appId, 'halo-temp')
        console.warn('[AppManager] Digital human reconnected to Halo workspace after its workspace disappeared', { appId, previousSpaceId: app.spaceId })
        notifyAuthorityChanged(appId)
        app = requireApp(appId)
      }
      if (app.dataPath) {
        try {
          if (!statSync(app.dataPath).isDirectory()) throw new Error('The digital human memory location is not a directory')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          store.clearDataPath(appId)
          console.warn('[AppManager] Missing legacy digital human storage reset to current workspace', { appId, spaceId: app.spaceId })
        }
      }
      const workDir = resolveWorkDir(appId, app.spaceId)

      // Auto-create if missing (contract: returned path always exists)
      ensureDir(workDir)

      // Also ensure the memory subdirectory exists
      ensureDir(join(workDir, 'memory'))

      return workDir
    },

    clearAppMemory(appId: string): number {
      if (dataHolds.has(appId) || relocating.has(appId) || store.getDataRelocation(appId)) throw new Error('This digital human is moving to another workspace. Retry after the move finishes.')
      const app = requireApp(appId)
      const workDir = resolveWorkDir(appId, app.spaceId)
      let removed = 0

      // Remove memory.md (active memory file)
      const memoryFile = join(workDir, 'memory.md')
      if (existsSync(memoryFile)) {
        unlinkSync(memoryFile)
        removed++
      }

      // Remove all files under memory/ recursively (run summaries + compaction archives)
      // Preserve the directory itself so the next run can write immediately.
      const memoryDir = join(workDir, 'memory')
      if (existsSync(memoryDir)) {
        removed += clearDirContents(memoryDir)
      }

      // Remove all files under runs/ (full session execution logs written by sessionWriter)
      // Preserve the directory itself.
      const runsDir = join(workDir, 'runs')
      if (existsSync(runsDir)) {
        removed += clearDirContents(runsDir)
      }

      console.log(`[AppManager] clearAppMemory: appId=${appId}, filesRemoved=${removed}`)
      return removed
    },

    // ── Events ────────────────────────────────

    onAppStatusChange(handler: StatusChangeHandler): Unsubscribe {
      statusChangeHandlers.push(handler)

      return () => {
        const index = statusChangeHandlers.indexOf(handler)
        if (index > -1) {
          statusChangeHandlers.splice(index, 1)
        }
      }
    },

    onAppInstalled(handler: AppInstalledHandler): Unsubscribe {
      appInstalledHandlers.push(handler)
      return () => {
        const index = appInstalledHandlers.indexOf(handler)
        if (index > -1) {
          appInstalledHandlers.splice(index, 1)
        }
      }
    },

    onAppUninstalled(handler: AppUninstalledHandler): Unsubscribe {
      appUninstalledHandlers.push(handler)
      return () => {
        const index = appUninstalledHandlers.indexOf(handler)
        if (index > -1) {
          appUninstalledHandlers.splice(index, 1)
        }
      }
    },

    onAppSpecUpgraded(handler: SpecUpgradedHandler): Unsubscribe {
      specUpgradedHandlers.push(handler)
      return () => {
        const index = specUpgradedHandlers.indexOf(handler)
        if (index > -1) {
          specUpgradedHandlers.splice(index, 1)
        }
      }
    },

    onAppRenamed(handler: AppRenamedHandler): Unsubscribe {
      appRenamedHandlers.push(handler)
      return () => {
        const index = appRenamedHandlers.indexOf(handler)
        if (index > -1) appRenamedHandlers.splice(index, 1)
      }
    },

    onAppAuthorityChanged(handler: AppAuthorityChangedHandler): Unsubscribe {
      appAuthorityChangedHandlers.push(handler)
      return () => {
        const index = appAuthorityChangedHandlers.indexOf(handler)
        if (index > -1) appAuthorityChangedHandlers.splice(index, 1)
      }
    },

    // ── Space Cleanup ────────────────────────

    async deleteAppsInSpace(spaceId: string): Promise<number> {
      // Get all apps in this space (including uninstalled)
      const apps = store.list({ spaceId })
      if (apps.some(app => app.spec.type === 'automation')) {
        console.error('[AppManager] Space cleanup refused before digital humans were relocated', { spaceId })
        throw new Error('Digital humans must be relocated before deleting their workspace')
      }
      let deleted = 0
      let builtinCount = 0

      for (const app of apps) {
        try {
          // Built-in apps in this space are deleted as part of the cascade — the
          // enclosing space no longer exists, so the BuiltinAppProtectedError
          // guard does not apply (it protects against accidental single-app
          // delete from the UI, not against legitimate space teardown). On the
          // next launch, the loader will re-install them in the spaceId declared
          // by the manifest, which is typically `halo-temp` — a different space
          // from the one being destroyed here. Worst case, userConfig for that
          // builtin in this destroyed space is lost, which is the expected
          // outcome of destroying a space.
          if (isBuiltinApp(app)) builtinCount++

          // A skill's files sit in the user's own skill folder, so only its record goes with the space.

          // Purge the work directory
          try {
            const workDir = resolveWorkDir(app.id, spaceId)
            if (existsSync(workDir)) {
              rmSync(workDir, { recursive: true, force: true })
            }
          } catch (dirErr) {
            console.warn(`[AppManager] Failed to purge work dir for ${app.id}:`, dirErr)
          }

          // Hard-delete the DB record
          store.delete(app.id)
          deleted++

          // An app the user never uninstalled still holds live state (runs,
          // browser contexts, chat consumers) that subscribers release on
          // uninstall; one that was uninstalled already announced it then.
          if (app.status !== 'uninstalled') notifyUninstalled(app, 'space-deleted')

          console.log(`[AppManager] Deleted app ${app.id} (${app.spec.name}) from space ${spaceId}`)
        } catch (err) {
          console.error(`[AppManager] Failed to delete app ${app.id}:`, err)
        }
      }

      if (deleted > 0) {
        const builtinNote = builtinCount > 0 ? ` (incl. ${builtinCount} built-in)` : ''
        console.log(`[AppManager] Deleted ${deleted} apps from space ${spaceId}${builtinNote}`)
      }

      return deleted
    },

    // ── Garbage Collection ───────────────────

    async pruneUninstalledApps(retentionMs?: number): Promise<number> {
      const retention = retentionMs ?? 30 * 24 * 60 * 60 * 1000
      const pruned = await store.pruneUninstalledApps(retention, removePeople)

      if (pruned > 0) {
        console.log(`[AppManager] Pruned ${pruned} stale uninstalled apps (retention: ${retention}ms)`)
      }

      return pruned
    },
  }

  return service
}
