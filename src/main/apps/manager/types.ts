/**
 * apps/manager -- Type Definitions
 *
 * Public types for the App lifecycle management layer.
 * Consumed by apps/runtime, IPC handlers, and renderer (via shared types).
 */

import type { AppSpec, AppType, McpSpec, SkillSpec } from '../spec'
import type { SkillInstallationState } from '../../../shared/types/skills'
import { isBuiltinApp } from '../../../shared/apps/app-types'
import type { SpecUpgradeOutcome } from '../../../shared/apps/app-types'

export interface ManagedToolSkillInput {
  toolId: string
  /** One installation of the tool; a new one replaces the skill of the previous. */
  installId: string
  name: string
  /** What people see for the skill: the tool's own name. */
  displayName?: string
  description: string
  body: string
  /**
   * Fingerprint of the content apart from the files it names. Another
   * installation's copy with the same key, naming files that exist, is kept.
   */
  contentKey?: string
  /** Files the content names (the tool's launchers); a copy naming missing ones is rewritten. */
  dependsOn?: readonly string[]
  /** Files placed beside SKILL.md, paths relative to the skill folder. */
  attachments?: ReadonlyArray<{ path: string; bytes: Uint8Array }>
}

// ============================================
// App Status
// ============================================

/**
 * Runtime status of an installed App.
 *
 * - active:        Running normally (automation) or available for use (mcp/skill)
 * - paused:        User manually paused; subscriptions inactive
 * - error:         Consecutive failures hit threshold; auto-disabled
 * - needs_login:   AI Browser detected expired login session
 * - waiting_user:  AI triggered escalation; awaiting user decision
 * - uninstalled:   Soft-deleted; hidden from default views, can be reinstalled or permanently deleted
 */
export type AppStatus = 'active' | 'paused' | 'error' | 'needs_login' | 'waiting_user' | 'uninstalled'

/**
 * Outcome of a single App execution run.
 * Matches the scheduler's RunOutcome type.
 */
export type RunOutcome = 'useful' | 'noop' | 'error' | 'skipped'

// ============================================
// Installed App
// ============================================

/**
 * Full representation of an installed App instance.
 *
 * Each installed App has a unique `id` (UUID). It may belong to a specific
 * `spaceId` or be global (`spaceId = null`), available across all spaces.
 * Stores a snapshot of the AppSpec at install time plus user configuration.
 */
export interface InstalledApp {
  /** Unique installation ID (UUID v4) */
  id: string

  /** App specification identifier (from spec.name or a registry ID) */
  specId: string

  /** Space this App is installed in (null = global, available in all spaces) */
  spaceId: string | null

  /** Legacy storage root awaiting repair into this person's current workspace. */
  dataPath?: string

  /** Full AppSpec (initially set at install time, updatable via updateSpec) */
  spec: AppSpec

  /** Current runtime status */
  status: AppStatus

  /**
   * Opaque escalation ID set when status is 'waiting_user'.
   * Points to an activity_entries record (managed by apps/runtime).
   * No FK constraint -- decoupled from runtime schema.
   */
  pendingEscalationId?: string

  /** User-provided configuration values (corresponds to spec.config_schema) */
  userConfig: Record<string, unknown>

  /** User overrides for tunable per-app settings */
  userOverrides: {
    /** Explicit engine; existing sessions retain their binding until a safe handoff. */
    engineId?: import('../../../shared/types/engine').EngineId
    /** Notification level: 'all' | 'important' | 'none'. Defaults to 'important'. */
    notificationLevel?: 'all' | 'important' | 'none'
    /**
     * Observability export override for this digital human: true/false flips the
     * switch, unset follows the global setting (digital-human > global > off).
     * Connection fields (baseUrl/keys) stay global; this only scopes the switch.
     */
    observabilityEnabled?: boolean
    /** Override AI source for this App. When set, uses this source instead of the global one. */
    modelSourceId?: string
    /** Override model within the selected AI source. Used together with modelSourceId. */
    modelId?: string
    /** How hard it thinks, on every entry; see the shared InstalledApp for the contract. */
    chatReasoningEffort?: import('../../../shared/constants/reasoning-effort').ReasoningEffortLevel
    /**
     * Offer this digital human its space's memory topics, read-only, in every
     * turn. Off by default.
     */
    spaceMemoryAccess?: boolean
    /** The user's own labels for sorting their lists; see the shared InstalledApp. */
    tags?: string[]
    /** This digital human's memory: on/off, auto-consolidation, cadence. */
    memory?: import('../../../shared/types/memory').MemorySettings
    /** MCP servers only: tools turned off on the card; see the shared InstalledApp. */
    disabledTools?: string[]
    disabledToolNames?: string[]
    /** MCP servers only: Halo SDK loading preferences; see the shared InstalledApp. */
    mcpContext?: import('../../../shared/apps/mcp-context').McpContextPreferences
    /** Internal file authority; never writable through updateOverrides. */
    skill?: SkillInstallationState
  }

  /** Permission grants and denials */
  permissions: {
    granted: string[]
    denied: string[]
  }

  /** Unix timestamp (ms) when the App was installed */
  installedAt: number

  /** Unix timestamp (ms) of the last execution run */
  lastRunAt?: number

  /** Outcome of the last execution run */
  lastRunOutcome?: RunOutcome

  /** Error message from the last failed run or status change */
  errorMessage?: string

  /** Unix timestamp (ms) when the App was soft-deleted (uninstalled). Undefined if active. */
  uninstalledAt?: number

  /**
   * User-controlled upgrade strategy for this App.
   *
   * - 'auto'    (default): patch/minor versions install silently; majors notify
   * - 'notify':  never silent — surface every available update as a notification
   * - 'manual':  no automatic checks; user must trigger upgrade explicitly
   *
   * See `src/main/store/upgrade.service.ts` for the dispatch logic.
   */
  upgradeStrategy: UpgradeStrategy

  /** Versions the user chose to skip; they no longer surface as available updates. */
  ignoredVersions?: string[]

  /**
   * Whether the one-time knowledge-base seed (space bindings + default KB
   * snapshotted into each KB's `appIds`, see tlon `seedAppKnowledgeBases`)
   * has already run for this App. Prevents reinstall / restart from
   * re-seeding over a user's manual unbind. Always `false` for non-automation
   * apps (they are never seeded).
   */
  knowledgeSeeded: boolean
}

/**
 * User-controlled upgrade strategy. Persisted per installed App.
 *
 * See `src/main/store/upgrade.service.ts` for how strategies are applied.
 */
export type UpgradeStrategy = 'auto' | 'notify' | 'manual'

// ============================================
// Service Interface
// ============================================

/** Filter criteria for listApps() */
export interface AppListFilter {
  /** Filter by space: string = specific space, null = global only, undefined = all */
  spaceId?: string | null
  status?: AppStatus
  type?: AppType
}

/** Callback signature for status change notifications */
export type StatusChangeHandler = (appId: string, oldStatus: AppStatus, newStatus: AppStatus) => void

/** Callback fired after a successful install. Receives the fully-persisted app. */
export type AppInstalledHandler = (app: InstalledApp) => void

/**
 * Why an app went away: the user uninstalled it, an AI acting for the user did,
 * the app cleaned up after itself (built-in retirement, rolled-back install,
 * disposable team members), or its whole space was deleted.
 */
export type AppUninstallReason = 'user' | 'ai' | 'system' | 'space-deleted'

/**
 * Callback fired after a successful uninstall. Receives the app record captured
 * just before the status transition so subscribers still see the full spec.
 */
export type AppUninstalledHandler = (app: InstalledApp, reason: AppUninstallReason) => void

/** Callback fired after an author's new version was applied with `upgradeSpec`. */
export type SpecUpgradedHandler = (appId: string, outcome: SpecUpgradeOutcome) => void

/** Callback fired after a spec change gave an App a different `name`. */
export type AppRenamedHandler = (appId: string, previousName: string, name: string) => void
export type AppAuthorityChangedHandler = (appId: string) => void

/** Unsubscribe function returned by event registration */
export type Unsubscribe = () => void

/** Options for the uninstall operation */
export interface UninstallOptions {
  /** If true, delete the App's work directory. Default: false (preserve data). */
  purge?: boolean
  /** Who asked, for the uninstall notification. Default: 'user'. */
  reason?: Exclude<AppUninstallReason, 'space-deleted'>
}

/**
 * Options for `deleteApp`.
 *
 * `allowBuiltin` is an internal contract reserved for two callers:
 *   1. `apps/manager/builtin-loader.ts` GC, when removing a built-in row whose
 *      manifest entry has been removed (variant switch, rename in SSOT).
 *   2. `service.deleteAppsInSpace`, when the entire enclosing space is being
 *      destroyed and every row inside it must go.
 *
 * IPC and HTTP layers MUST NOT forward this option from external input —
 * doing so would defeat the user-facing protection that prevents accidental
 * permanent deletion of bundled built-in apps.
 */
export interface DeleteAppOptions {
  /** Internal: bypass the BuiltinAppProtectedError guard. Default: false. */
  allowBuiltin?: boolean
}

// ============================================
// Built-in App Helpers
// ============================================

/**
 * Returns true when the given app was installed by the built-in loader
 * (apps/manager/builtin-loader.ts) rather than by the user via the store
 * or direct IPC.
 *
 * Built-in apps:
 *   - are bundled with the application binary (resources/builtin-apps/)
 *   - get re-synced from disk on every launch (auto-upgrade)
 *   - are protected from permanent deletion (deleteApp is rejected)
 *   - honor user pause / soft-uninstall persistently across boots
 *
 * Re-exported from shared/apps/app-types so renderer and main share one
 * implementation of the `install_source === 'builtin'` check.
 */
export { isBuiltinApp }

/**
 * App Manager Service -- lifecycle management for installed Apps.
 *
 * This is the public API consumed by apps/runtime and IPC handlers.
 * All mutations are persisted to SQLite immediately.
 */
export interface AppManagerService {
  // ── Installation ────────────────────────────────

  /**
   * Install an App into a space (or globally).
   *
   * Creates the App record in SQLite, generates a UUID, creates the work directory
   * at `{space.path}/.halo/apps/{appId}/` (for space-scoped apps) or
   * `{haloDir}/apps/{appId}/` (for global apps).
   *
   * @param spaceId - Target space ID, or null for a global install (MCP servers and skills only)
   * @param spec - Validated AppSpec
   * @param userConfig - User-provided config values (optional)
   * @returns The generated App ID (UUID)
   * @throws AutomationSpaceRequiredError if a digital human is installed with a null spaceId
   * @throws AppAlreadyInstalledError if same specId+spaceId combination exists
   */
  install(spaceId: string | null, spec: AppSpec, userConfig?: Record<string, unknown>): Promise<string>

  /**
   * Explicitly import an MCP connection. An installed same-name MCP keeps its
   * identity and state while its connection and userConfig are replaced atomically.
   * Missing or uninstalled MCPs use install; other app types remain a conflict.
   */
  importMcpConnection(spaceId: string | null, spec: McpSpec, userConfig: Record<string, unknown>): Promise<string>

  /**
   * Uninstall an App. Skills go to OS trash and retain a deleted tombstone.
   * Other app types retain their reversible soft-delete lifecycle.
   *
   * @throws AppNotFoundError if the App does not exist
   */
  uninstall(appId: string, options?: UninstallOptions): Promise<void>

  /**
   * Reinstall a previously uninstalled App.
   *
   * Transitions the App from 'uninstalled' back to 'active' and clears uninstalled_at.
   *
   * @throws AppNotFoundError if the App does not exist
   * @throws InvalidStatusTransitionError if the App is not in 'uninstalled' status
   */
  reinstall(appId: string): void

  /**
   * Permanently delete an uninstalled App from the database.
   *
   * Skills use the same one-step trash lifecycle as uninstall and keep the
   * deletion tombstone. Other types must be uninstalled before removing the
   * record and purging their work directory.
   *
   * Built-in apps (spec.store.install_source === 'builtin') are protected:
   * the call rejects with `BuiltinAppProtectedError` unless the caller passes
   * `options.allowBuiltin = true`. That option is reserved for internal
   * callers (loader GC, full-space deletion) and must never be forwarded
   * from IPC / HTTP input.
   *
   * @throws AppNotFoundError if the App does not exist
   * @throws InvalidStatusTransitionError if the App is not in 'uninstalled' status
   * @throws BuiltinAppProtectedError if the App is built-in and allowBuiltin is not set
   */
  deleteApp(appId: string, options?: DeleteAppOptions): Promise<void>

  /**
   * Delete all Apps belonging to a space (for space deletion cleanup).
   *
   * Hard-deletes resource records and purges their private work directories.
   * Refuses while any digital human still belongs to this space; runtime must
   * relocate them first. Called by space.service.ts after that preparation.
   *
   * @param spaceId - The space ID whose apps should be deleted
   * @returns Number of apps deleted
   */
  deleteAppsInSpace(spaceId: string): Promise<number>

  /**
   * Garbage collect old uninstalled apps.
   *
   * Permanently deletes non-skill apps uninstalled beyond the retention period.
   * Skill recovery records and deleted tombstones are never pruned.
   *
   * @param retentionMs - Retention period in milliseconds (default: 30 days)
   * @returns Number of apps pruned
   */
  pruneUninstalledApps(retentionMs?: number): number

  // ── Status Management ──────────────────────────

  /**
   * Pause an App (user action).
   * Only valid from 'active' status.
   *
   * @throws AppNotFoundError if the App does not exist
   * @throws InvalidStatusTransitionError if current status is not 'active'
   */
  pause(appId: string): void

  /**
   * Resume an App (user action).
   * Valid from 'paused', 'error', or 'needs_login' status.
   *
   * @throws AppNotFoundError if the App does not exist
   * @throws InvalidStatusTransitionError if current status does not allow resume
   */
  resume(appId: string): void

  /**
   * Update App status (runtime action).
   * Used by apps/runtime to set error, needs_login, or waiting_user states.
   * Enforces the state machine -- throws on illegal transitions.
   *
   * @param extra - Optional metadata: errorMessage, pendingEscalationId
   * @throws AppNotFoundError if the App does not exist
   * @throws InvalidStatusTransitionError if the transition is not allowed
   */
  updateStatus(
    appId: string,
    status: AppStatus,
    extra?: { errorMessage?: string; pendingEscalationId?: string }
  ): void

  // ── Configuration ──────────────────────────────

  /**
   * Update user configuration for an App.
   * Replaces the entire userConfig object.
   */
  updateConfig(appId: string, config: Record<string, unknown>): void

  /**
   * Update the user's frequency override for a specific subscription.
   */
  updateFrequency(appId: string, subscriptionId: string, frequency: string): void

  /**
   * Update user overrides for an App (e.g. notificationLevel, model).
   * Merges the provided partial overrides into the existing overrides object.
   */
  updateOverrides(appId: string, overrides: Partial<InstalledApp['userOverrides']>): void

  /**
   * Update the upgrade strategy for an installed App.
   *
   * Persisted to the `installed_apps.upgrade_strategy` column.
   * Read by `upgrade.service.ts` on every check tick.
   *
   * @throws AppNotFoundError if the App does not exist
   */
  setUpgradeStrategy(appId: string, strategy: UpgradeStrategy): void

  /**
   * Record a version the user chose to skip, so it no longer surfaces as an
   * available update. Higher versions still surface. No-op if already ignored.
   *
   * @throws AppNotFoundError if the App does not exist
   */
  addIgnoredVersion(appId: string, version: string): void

  /**
   * Update the App spec (JSON Merge Patch semantics).
   *
   * Provided fields overwrite existing values. Fields set to `null` are
   * removed from the spec. Omitted fields are preserved.
   *
   * The merged result is re-validated through the AppSpec Zod schema
   * before being persisted, so callers cannot produce invalid specs.
   *
   * @throws AppNotFoundError if the App does not exist
   * @throws AppSpecValidationError if the merged spec is invalid
   */
  updateSpec(appId: string, specPatch: Record<string, unknown>): void

  /** Internal record-only commit after a validated file operation; performs no file writes. */
  updateSkillRecord(appId: string, change: {
    spec?: SkillSpec
    skill?: SkillInstallationState
    spaceId?: string | null
    status?: AppStatus
  }): void

  /** Only this scope, including migration records/tombstones, without package bodies. */
  listSkillRecords(spaceId: string | null): InstalledApp[]

  /** Stored package for migration; never hydrates or rewrites personal files. */
  getSkillRecord(appId: string): InstalledApp | null

  /** Resolves to the skill file Halo now manages for the tool, or null when it manages none. */
  reconcileManagedToolSkill(input: ManagedToolSkillInput): Promise<string | null>
  removeManagedToolSkill(toolId: string): Promise<void>
  listManagedToolSkillIds(): string[]
  /** Tools whose shared skill folder names files that are gone, so this installation writes its own copy. */
  listStaleToolSkills(): string[]
  /**
   * Folders of the tool skills Halo installed whose files are unchanged, of the
   * tools `include` accepts when given; see the runtime's skill gate.
   */
  listManagedToolSkillFolders(include?: (toolId: string) => boolean): string[]

  /**
   * Apply an author's new version — a store or bundled upgrade — without
   * overwriting the user's edits. For a digital human, a field the user changed
   * since the author's original keeps the user's value, every other field takes
   * the new version, and the new version becomes the recorded original.
   * Customized skills retain their complete package and current version; other
   * managed skills take a complete replacement without changing availability.
   *
   * Normal upgrades use this entry; explicit whole skill replacement uses
   * `replaceSkillFromAuthor`. User and AI edits keep using `updateSpec`,
   * which never touches the original.
   *
   * @throws AppNotFoundError if the App does not exist
   * @throws AppSpecValidationError if the author's spec is invalid
   */
  upgradeSpec(appId: string, authorSpec: AppSpec): SpecUpgradeOutcome

  /** Replace files and the stored package baseline, reset customization and emit the upgrade outcome; preserve pause, source and deletion guards. */
  replaceSkillFromAuthor(appId: string, authorSpec: SkillSpec): SpecUpgradeOutcome

  /** What `upgradeSpec` would keep for this author's spec, without applying it. */
  previewUpgradeSpec(appId: string, authorSpec: AppSpec): SpecUpgradeOutcome

  /**
   * Switch fields of a digital human to the author's original, after which
   * upgrades update them again. Release fields and fields already equal to the
   * original are left alone.
   *
   * @returns the fields that changed
   * @throws AppNotFoundError if the App does not exist
   * @throws Error if no author's original is recorded
   * @throws AppSpecValidationError if the result is invalid (a field depending on another one kept)
   */
  adoptAuthorVersion(appId: string, fields: readonly string[]): string[]

  /**
   * Record the author's original for a digital human installed before
   * originals were kept. Only the spec of the installed version qualifies, and
   * an original already recorded is never replaced.
   *
   * @returns whether it was recorded
   * @throws AppNotFoundError if the App does not exist
   */
  recordAuthorSpec(appId: string, authorSpec: AppSpec): boolean

  /** The author's original that upgrades compare against, or null when none is recorded. */
  getAuthorSpec(appId: string): AppSpec | null

  /** Store-installed digital humans that have no author's original recorded yet. */
  listStoreInstallsWithoutAuthorSpec(): string[]

  /**
   * Move an App to a different space (or to/from global scope).
   *
   * Skills move their current complete files after revision and destination
   * checks; a failed record commit restores their previous location.
   *
   * For MCP apps: emits an MCP change notification for both the old and new
   * spaceId so affected sessions are invalidated.
   *
   * Constraints:
   * - App must not be in 'uninstalled' status.
   * - The target space must exist (unless newSpaceId is null = global).
   * - No other app with the same specId may be installed in the target scope.
   *
   * @param appId      - The ID of the app to move
   * @param newSpaceId - Target space ID, or null to move to global scope
   * @throws AppNotFoundError if the App does not exist
   * @throws SpaceNotFoundError if newSpaceId is non-null and space does not exist
   * @throws AutomationSpaceRequiredError if a digital human is moved to global scope
   * @throws AppAlreadyInstalledError if target scope already has the same specId
   */
  moveToSpace(appId: string, newSpaceId: string | null): Promise<void>

  /** Stops destructive data/config mutations and new installations into a retiring space; does not stop executions. */
  holdWorkspaceData(appIds: Iterable<string>, retiringSpaceId?: string): () => void

  /** Quiescence belongs to runtime; this operation moves only app data and commits its records atomically. */
  relocateAutomationData(appId: string, spaceId: string, options: {
    sources: Array<{ path: string; spaceId: string; targetPath?: string }>
    commitEnvironments: () => unknown
  }): Promise<{ fileCount: number }>
  /** In-memory recovery check shared by the person and its temporary descendants. */
  assertAppDataAvailable(appId: string): void
  /** Legacy split layouts only; no directory scan or full spec read. */
  listLegacyDataAppIds(): string[]
  /** Resolve interrupted file transactions before admitting work. Returns app IDs still needing recovery. */
  recoverDataRelocations(): Promise<string[]>

  // ── Knowledge Base ─────────────────────────────

  /**
   * Ensure the one-time knowledge-base seed has run for an App.
   *
   * No-op if `knowledgeSeeded` is already true or the App is not an
   * automation (only digital humans get knowledge base bindings). On first
   * qualifying call, snapshots the space-bound + default knowledge bases
   * into the App's `appIds` binding (see `services/tlon`'s
   * `seedAppKnowledgeBases`) and persists the `knowledgeSeeded` flag.
   *
   * Called from the new-install path in `install()`, and from
   * `apps/runtime`'s startup backfill for pre-existing apps that predate
   * this feature. Seeding failures are logged, never thrown — they must not
   * block installation or startup.
   *
   * @throws AppNotFoundError if the App does not exist
   */
  ensureKnowledgeSeeded(appId: string): void

  // ── Run Tracking ───────────────────────────────

  /**
   * Record the result of an App execution run.
   * Called by apps/runtime after each run completes.
   */
  updateLastRun(appId: string, outcome: RunOutcome, errorMessage?: string): void

  // ── Queries ────────────────────────────────────

  /**
   * Get a single installed App by ID.
   * Returns null if not found.
   */
  getApp(appId: string): InstalledApp | null

  /**
   * List installed Apps with optional filtering.
   * Supports filtering by spaceId, status, and App type.
   */
  getStudioSummary(language?: string, excludeIds?: string[]): import('../../../shared/apps/people-directory').StudioSummary
  listPeopleDirectory(filter: import('../../../shared/apps/people-directory').PersonDirectoryFilter): { items: import('../../../shared/apps/people-directory').PersonDirectoryRecord[]; total: number; offset: number; limit: number }
  /**
   * Rename a tag (merging into an existing one), or remove it with `to` null,
   * on every installed app of `type` carrying it. Returns how many changed.
   */
  renameTag(type: import('../../../shared/apps/spec-types').AppType, from: string, to: string | null): number
  /** The tags on one kind of installed app, with how many carry each; removed and excluded items do not count. */
  listTagCounts(type: import('../../../shared/apps/spec-types').AppType, excludeIds?: readonly string[]): import('../../../shared/apps/app-tags').TagCount[]

  /**
   * Ids of digital humans currently in one of the given statuses, without
   * loading their records. For callers that need set membership before they
   * paginate, such as the directory's "needs you" filter.
   */
  listPersonIdsByStatus(statuses: readonly AppStatus[]): string[]

  /** Restrict an explicit set of IDs to digital humans installed in this workspace. */
  listInstalledPeople(spaceId: string, ids: string[]): string[]

  /** Space membership and canonical names only, including uninstalled records, without loading packages. */
  listAppLocations(spaceId?: string): Array<{ id: string; spaceId: string; name: string; status: AppStatus }>
  listApps(filter?: AppListFilter): InstalledApp[]

  /**
   * List effective MCP apps for a space.
   * Returns global MCPs + space-scoped MCPs, with space-scoped overriding
   * global when they share the same specId.
   */
  listEffectiveMcpApps(spaceId: string): InstalledApp[]

  /**
   * List effective Skill apps for a space.
   * Returns global skills + space-scoped skills, with space-scoped overriding
   * global when they share the same specId.
   */
  listEffectiveSkillApps(spaceId: string): InstalledApp[]

  // ── Permissions ────────────────────────────────

  /** Grant a permission to an App. */
  grantPermission(appId: string, permission: string): void

  /** Revoke a previously granted permission. */
  revokePermission(appId: string, permission: string): void

  // ── File System ────────────────────────────────

  /**
   * Get the work directory path for an App.
   * Creates initial storage; an unavailable persisted data path blocks instead of recreating memory.
   *
   * @returns Absolute path to `{space.path}/.halo/apps/{appId}/`
   * @throws AppNotFoundError if the App does not exist
   */
  getAppWorkDir(appId: string): string

  /**
   * Clear all memory for an App.
   *
   * Deletes `memory.md` and all files under `memory/` (run summaries and
   * compaction archives). The directory structure is preserved so the App
   * can start fresh on its next run.
   *
   * @returns Number of files removed
   * @throws AppNotFoundError if the App does not exist
   */
  clearAppMemory(appId: string): number

  // ── Events ─────────────────────────────────────

  /**
   * Register a callback for App status changes.
   * Returns an unsubscribe function.
   */
  onAppStatusChange(handler: StatusChangeHandler): Unsubscribe

  /**
   * Register a callback fired after a new install (including reinstall).
   * Returns an unsubscribe function.
   */
  onAppInstalled(handler: AppInstalledHandler): Unsubscribe

  /**
   * Register a callback fired after a soft-delete (uninstall).
   * Returns an unsubscribe function.
   */
  onAppUninstalled(handler: AppUninstalledHandler): Unsubscribe

  /**
   * Register a callback fired after every `upgradeSpec`, whichever path
   * upgraded the App. Returns an unsubscribe function.
   */
  onAppSpecUpgraded(handler: SpecUpgradedHandler): Unsubscribe

  /**
   * Register a callback fired after `updateSpec` or `upgradeSpec` changed the
   * App's name. Returns an unsubscribe function.
   */
  onAppRenamed(handler: AppRenamedHandler): Unsubscribe
  /** Permission or workspace changes invalidate outstanding authority-bound work. */
  onAppAuthorityChanged(handler: AppAuthorityChangedHandler): Unsubscribe
}
