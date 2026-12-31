/**
 * apps/manager -- SQLite Store
 *
 * Low-level CRUD operations for the installed_apps table.
 * This module handles serialization/deserialization between the InstalledApp
 * domain type and the flat SQLite row format.
 *
 * All methods are synchronous (better-sqlite3 is a synchronous API).
 * The store does not enforce business rules -- that is the service layer's job.
 */

import type Database from 'better-sqlite3'
import type { AppSpec, McpSpec } from '../spec'
import type { InstalledApp, AppStatus, RunOutcome, AppListFilter, UpgradeStrategy } from './types'
import { renameInTags } from '../../../shared/apps/app-tags'
import { catalogNaming, markAppName, ownerNaming, type CatalogNaming, type OwnerNaming } from '../../services/analytics/reporting-names'
import { Emitter } from '../../platform/event'

const appLocationChanged = new Emitter<{ appId: string; deleted?: true }>()
export const onAppLocationChanged = appLocationChanged.event

// ============================================
// SQLite Row Type (flat DB representation)
// ============================================

/** Shape of a row from the installed_apps table */
interface AppRow {
  id: string
  spec_id: string
  name_source: string | null
  space_id: string | null
  spec_json: string
  status: string
  pending_escalation_id: string | null
  user_config_json: string
  user_overrides_json: string
  permissions_json: string
  installed_at: number
  last_run_at: number | null
  last_run_outcome: string | null
  error_message: string | null
  uninstalled_at: number | null
  upgrade_strategy: string
  ignored_versions: string
  knowledge_seeded: number
  data_path: string | null
}

/**
 * The columns an InstalledApp is built from. The author's original spec is
 * left out on purpose: only an upgrade reads it, and every list call would
 * otherwise copy a second spec per row.
 */
const APP_COLUMNS = `id, spec_id, space_id, spec_json, status, pending_escalation_id,
  user_config_json, user_overrides_json, permissions_json, installed_at, last_run_at,
  last_run_outcome, error_message, uninstalled_at, upgrade_strategy, ignored_versions,
  knowledge_seeded, data_path, name_source`

// ============================================
// Row <-> Domain Mapping
// ============================================

/**
 * Convert a database row to an InstalledApp domain object.
 */
function rowToInstalledApp(row: AppRow): InstalledApp {
  const userOverrides = JSON.parse(row.user_overrides_json) as InstalledApp['userOverrides']
  const skill = userOverrides.skill
  if (skill?.owners) {
    skill.owners = skill.owners.map(owner => ({ ...owner, kind: owner.kind ?? 'digital-human' }))
  }
  const app: InstalledApp = {
    id: row.id,
    specId: row.spec_id,
    spaceId: row.space_id,  // null for global apps
    dataPath: row.data_path ?? undefined,
    spec: JSON.parse(row.spec_json) as AppSpec,
    status: row.status as AppStatus,
    pendingEscalationId: row.pending_escalation_id ?? undefined,
    userConfig: JSON.parse(row.user_config_json) as Record<string, unknown>,
    userOverrides,
    permissions: JSON.parse(row.permissions_json) as InstalledApp['permissions'],
    installedAt: row.installed_at,
    lastRunAt: row.last_run_at ?? undefined,
    lastRunOutcome: (row.last_run_outcome as RunOutcome) ?? undefined,
    errorMessage: row.error_message ?? undefined,
    uninstalledAt: row.uninstalled_at ?? undefined,
    upgradeStrategy: (row.upgrade_strategy as UpgradeStrategy) ?? 'auto',
    ignoredVersions: row.ignored_versions ? (JSON.parse(row.ignored_versions) as string[]) : [],
    knowledgeSeeded: row.knowledge_seeded === 1,
  }
  if (row.name_source === 'owner') return markAppName(app, ownerNaming)
  if (row.name_source === 'catalog') return markAppName(app, catalogNaming)
  return app
}

function directoryDisplayExpressions(language?: string) {
  const locale = language && /^[A-Za-z0-9-]{1,40}$/.test(language) ? language : 'en'
  const prefix = locale.split('-')[0]
  const block = `COALESCE(json_extract(spec_json, '$.i18n."${locale}"'),
    (SELECT value FROM json_each(json_extract(spec_json, '$.i18n')) WHERE key = '${prefix}' OR key LIKE '${prefix}-%' LIMIT 1))`
  return {
    name: `COALESCE(json_extract(${block}, '$.name'), json_extract(spec_json, '$.display_name'), json_extract(spec_json, '$.name'), '')`,
    description: `COALESCE(json_extract(${block}, '$.description'), json_extract(spec_json, '$.description'), '')`,
  }
}

// ============================================
// AppManagerStore
// ============================================

/**
 * Prepared-statement-based store for the installed_apps table.
 *
 * All statements are prepared once at construction time for performance.
 * The store is stateless beyond the prepared statements -- it does not cache
 * any data in memory.
 */
export class AppManagerStore {
  private readonly stmtInsert: Database.Statement
  private readonly stmtGetById: Database.Statement
  private readonly stmtDeleteById: Database.Statement
  private readonly stmtUpdateStatus: Database.Statement
  private readonly stmtUpdateConfig: Database.Statement
  private readonly stmtUpdateOverrides: Database.Statement
  private readonly stmtUpdatePermissions: Database.Statement
  private readonly stmtUpdateLastRun: Database.Statement
  private readonly stmtUpdateSpec: Database.Statement
  private readonly stmtUpdateMcpConnection: Database.Statement
  private readonly stmtUpdateSpaceId: Database.Statement
  private readonly stmtListAll: Database.Statement
  private readonly stmtGetBySpecAndSpace: Database.Statement
  private readonly stmtGetBySpecGlobal: Database.Statement
  private readonly stmtUpdateUninstalledAt: Database.Statement
  private readonly stmtUpdateUpgradeStrategy: Database.Statement
  private readonly stmtUpdateIgnoredVersions: Database.Statement
  private readonly stmtUpdateKnowledgeSeeded: Database.Statement

  getStudioSummary(language?: string, excludeIds: string[] = []): import('../../../shared/apps/people-directory').StudioSummary {
    const { name, description } = directoryDisplayExpressions(language)
    const rows = this.db.prepare(`WITH summaries AS (
      SELECT id, json_extract(spec_json, '$.type') AS type,
        COUNT(*) OVER (PARTITION BY json_extract(spec_json, '$.type')) AS total,
        ROW_NUMBER() OVER (PARTITION BY json_extract(spec_json, '$.type') ORDER BY installed_at DESC, id ASC) AS position
      FROM installed_apps WHERE status != 'uninstalled' AND id NOT IN (SELECT value FROM json_each(?))
    ) SELECT app.id, app.spec_id AS specId, app.space_id AS spaceId, app.status, app.installed_at AS installedAt,
      ${name} AS name, ${description} AS description, summaries.type, summaries.total, summaries.position
      FROM summaries JOIN installed_apps app ON app.id = summaries.id WHERE summaries.position <= 3
      ORDER BY app.installed_at DESC, app.id ASC`)
      .all(JSON.stringify(excludeIds)) as Array<import('../../../shared/apps/people-directory').AppDirectoryRecord & { type: 'automation' | 'skill' | 'mcp'; total: number; position: number }>
    const result: import('../../../shared/apps/people-directory').StudioSummary = { automation: { total: 0, items: [] }, skill: { total: 0, items: [] }, mcp: { total: 0, items: [] } }
    for (const { type, total, position: _position, ...item } of rows) {
      if (!Object.prototype.hasOwnProperty.call(result, type)) continue
      result[type].total = total
      result[type].items.push(item)
    }
    return result
  }

  /**
   * Ids of digital humans currently in one of the given statuses.
   *
   * Deliberately narrow: the directory needs the membership of a small set
   * before it paginates, and answering through `list()` would deserialize
   * every installed spec to read one column.
   */
  listPersonIdsByStatus(statuses: readonly AppStatus[]): string[] {
    if (statuses.length === 0) return []
    const rows = this.db.prepare(`SELECT id FROM installed_apps
      WHERE json_extract(spec_json, '$.type') = 'automation'
        AND status IN (SELECT value FROM json_each(?))`).all(JSON.stringify(statuses)) as Array<{ id: string }>
    return rows.map(row => row.id)
  }

  listPeopleDirectory(filter: import('../../../shared/apps/people-directory').PersonDirectoryFilter) {
    const limit = Math.min(100, Math.max(1, Math.floor(filter.limit ?? 24)))
    const offset = Math.max(0, Math.floor(filter.offset ?? 0))
    if (!Number.isFinite(limit) || !Number.isFinite(offset)) throw new Error('Invalid directory pagination')
    const where = ["json_extract(spec_json, '$.type') = 'automation'", filter.removed ? "status = 'uninstalled'" : "status != 'uninstalled'"]
    const params: unknown[] = []
    if (filter.spaceId) { where.push('space_id = ?'); params.push(filter.spaceId) }
    if (filter.includeIds) { where.push('id IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(filter.includeIds)) }
    if (filter.excludeIds?.length) { where.push('id NOT IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(filter.excludeIds)) }
    const { name, description } = directoryDisplayExpressions(filter.language)
    if (filter.q?.trim()) {
      where.push(`(instr(lower(${name} || ' ' || ${description}), lower(?)) > 0 OR id IN (SELECT value FROM json_each(?))
        OR EXISTS (SELECT 1 FROM json_each(user_overrides_json, '$.tags') WHERE instr(lower(value), lower(?)) > 0))`)
      params.push(filter.q.trim(), JSON.stringify(filter.searchTeamMemberIds ?? []), filter.q.trim())
    }
    if (filter.tag?.trim()) {
      where.push(`EXISTS (SELECT 1 FROM json_each(user_overrides_json, '$.tags') WHERE lower(value) = lower(?))`)
      params.push(filter.tag.trim())
    }
    const clause = where.join(' AND ')
    const total = (this.db.prepare(`SELECT COUNT(*) AS count FROM installed_apps WHERE ${clause}`).get(...params) as { count: number }).count
    const rows = this.db.prepare(`SELECT id, spec_id AS specId, space_id AS spaceId, status,
      installed_at AS installedAt, ${name} AS name, ${description} AS description,
      json_extract(user_overrides_json, '$.tags') AS tagsJson
      FROM installed_apps WHERE ${clause} ORDER BY installed_at DESC, id ASC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<import('../../../shared/apps/people-directory').PersonDirectoryRecord & { tagsJson: string | null }>
    const items = rows.map(({ tagsJson, ...item }) => ({ ...item, tags: tagsJson ? JSON.parse(tagsJson) as string[] : [] }))
    return { items, total, offset, limit }
  }

  /**
   * Rename a tag (merging into an existing one) or, with `to` null, remove it,
   * on every installed app of one kind that carries it — removed ones too, so a
   * reinstalled item comes back sorted the same way. One transaction.
   *
   * @returns how many items changed
   */
  renameTag(type: string, from: string, to: string | null): number {
    const rows = this.db.prepare(`SELECT id, user_overrides_json AS json FROM installed_apps
      WHERE json_extract(spec_json, '$.type') = ?
        AND EXISTS (SELECT 1 FROM json_each(user_overrides_json, '$.tags') WHERE lower(value) = lower(?))`)
      .all(type, from) as Array<{ id: string; json: string }>
    const update = this.db.prepare('UPDATE installed_apps SET user_overrides_json = ? WHERE id = ?')
    this.db.transaction(() => {
      for (const row of rows) {
        const overrides = JSON.parse(row.json) as InstalledApp['userOverrides']
        const tags = renameInTags(overrides.tags ?? [], from, to)
        if (tags.length > 0) overrides.tags = tags
        else delete overrides.tags
        update.run(JSON.stringify(overrides), row.id)
      }
    })()
    return rows.length
  }

  /**
   * The tags on one kind of installed app, most used first. Removed items and
   * `excludeIds` do not count.
   */
  listTagCounts(type: string, excludeIds: readonly string[] = []): import('../../../shared/apps/app-tags').TagCount[] {
    return this.db.prepare(`SELECT MIN(tag.value) AS name, COUNT(DISTINCT installed_apps.id) AS count
      FROM installed_apps, json_each(installed_apps.user_overrides_json, '$.tags') AS tag
      WHERE json_extract(spec_json, '$.type') = ? AND status != 'uninstalled'
        AND installed_apps.id NOT IN (SELECT value FROM json_each(?))
      GROUP BY lower(tag.value) ORDER BY count DESC, name ASC`)
      .all(type, JSON.stringify(excludeIds)) as import('../../../shared/apps/app-tags').TagCount[]
  }

  constructor(private readonly db: Database.Database) {
    // ── INSERT ────────────────────────────────────
    this.stmtInsert = db.prepare(`
      INSERT INTO installed_apps (
        id, spec_id, space_id, spec_json, status,
        pending_escalation_id, user_config_json, user_overrides_json,
        permissions_json, installed_at, last_run_at, last_run_outcome, error_message,
        upgrade_strategy, ignored_versions, knowledge_seeded, author_spec_json, name_source
      ) VALUES (
        @id, @spec_id, @space_id, @spec_json, @status,
        @pending_escalation_id, @user_config_json, @user_overrides_json,
        @permissions_json, @installed_at, @last_run_at, @last_run_outcome, @error_message,
        @upgrade_strategy, @ignored_versions, @knowledge_seeded, @author_spec_json, @name_source
      )
    `)

    // ── SELECT ────────────────────────────────────
    this.stmtGetById = db.prepare(`
      SELECT ${APP_COLUMNS} FROM installed_apps WHERE id = ?
    `)

    this.stmtGetBySpecAndSpace = db.prepare(`
      SELECT ${APP_COLUMNS} FROM installed_apps WHERE spec_id = ? AND space_id = ?
      ORDER BY status = 'uninstalled', installed_at DESC, id LIMIT 1
    `)

    this.stmtGetBySpecGlobal = db.prepare(`
      SELECT ${APP_COLUMNS} FROM installed_apps WHERE spec_id = ? AND space_id IS NULL
      ORDER BY status = 'uninstalled', installed_at DESC, id LIMIT 1
    `)

    this.stmtListAll = db.prepare(`
      SELECT ${APP_COLUMNS} FROM installed_apps ORDER BY installed_at DESC
    `)

    // ── DELETE ────────────────────────────────────
    this.stmtDeleteById = db.prepare(`
      DELETE FROM installed_apps WHERE id = ?
    `)

    // ── UPDATE ────────────────────────────────────
    this.stmtUpdateStatus = db.prepare(`
      UPDATE installed_apps
      SET status = @status,
          pending_escalation_id = @pending_escalation_id,
          error_message = @error_message
      WHERE id = @id
    `)

    this.stmtUpdateConfig = db.prepare(`
      UPDATE installed_apps
      SET user_config_json = @user_config_json
      WHERE id = @id
    `)

    this.stmtUpdateOverrides = db.prepare(`
      UPDATE installed_apps
      SET user_overrides_json = @user_overrides_json
      WHERE id = @id
    `)

    this.stmtUpdatePermissions = db.prepare(`
      UPDATE installed_apps
      SET permissions_json = @permissions_json
      WHERE id = @id
    `)

    this.stmtUpdateLastRun = db.prepare(`
      UPDATE installed_apps
      SET last_run_at = @last_run_at,
          last_run_outcome = @last_run_outcome,
          error_message = @error_message
      WHERE id = @id
    `)

    this.stmtUpdateSpec = db.prepare(`
      UPDATE installed_apps
      SET spec_json = @spec_json,
          spec_id = @spec_id,
          name_source = CASE WHEN spec_id = @spec_id THEN name_source ELSE @name_source END
      WHERE id = @id
    `)

    this.stmtUpdateMcpConnection = db.prepare(`
      UPDATE installed_apps
      SET spec_json = @spec_json, user_config_json = @user_config_json
      WHERE id = @id
    `)

    this.stmtUpdateSpaceId = db.prepare(`
      UPDATE installed_apps
      SET space_id = @space_id
      WHERE id = @id
    `)

    this.stmtUpdateUninstalledAt = db.prepare(`
      UPDATE installed_apps
      SET uninstalled_at = @uninstalled_at
      WHERE id = @id
    `)

    this.stmtUpdateUpgradeStrategy = db.prepare(`
      UPDATE installed_apps
      SET upgrade_strategy = @upgrade_strategy
      WHERE id = @id
    `)

    this.stmtUpdateIgnoredVersions = db.prepare(`
      UPDATE installed_apps
      SET ignored_versions = @ignored_versions
      WHERE id = @id
    `)

    this.stmtUpdateKnowledgeSeeded = db.prepare(`
      UPDATE installed_apps
      SET knowledge_seeded = 1
      WHERE id = @id
    `)
  }

  // ── Create ─────────────────────────────────────

  /**
   * Insert a new installed App record, with the author's original spec when
   * the App came from one.
   *
   * @throws If the UNIQUE(spec_id, space_id) constraint is violated.
   */
  insert(app: InstalledApp, authorSpec: AppSpec | null = null, naming?: CatalogNaming): void {
    this.stmtInsert.run({
      id: app.id,
      spec_id: app.specId,
      space_id: app.spaceId,
      spec_json: JSON.stringify(app.spec),
      status: app.status,
      pending_escalation_id: app.pendingEscalationId ?? null,
      user_config_json: JSON.stringify(app.userConfig),
      user_overrides_json: JSON.stringify(app.userOverrides),
      permissions_json: JSON.stringify(app.permissions),
      installed_at: app.installedAt,
      last_run_at: app.lastRunAt ?? null,
      last_run_outcome: app.lastRunOutcome ?? null,
      error_message: app.errorMessage ?? null,
      upgrade_strategy: app.upgradeStrategy ?? 'auto',
      ignored_versions: JSON.stringify(app.ignoredVersions ?? []),
      knowledge_seeded: app.knowledgeSeeded ? 1 : 0,
      author_spec_json: authorSpec ? JSON.stringify(authorSpec) : null,
      name_source: naming === catalogNaming ? 'catalog' : null,
    })
    if (naming === catalogNaming) markAppName(app, naming)
  }

  /**
   * Update the upgrade strategy column for an App.
   * Caller is responsible for validating the strategy value.
   */
  updateUpgradeStrategy(appId: string, strategy: UpgradeStrategy): void {
    this.stmtUpdateUpgradeStrategy.run({
      id: appId,
      upgrade_strategy: strategy,
    })
  }

  updateIgnoredVersions(appId: string, versions: string[]): void {
    this.stmtUpdateIgnoredVersions.run({
      id: appId,
      ignored_versions: JSON.stringify(versions),
    })
  }

  /** One-way flag: marks that the one-time knowledge-base seed has run for this App. */
  markKnowledgeSeeded(appId: string): void {
    this.stmtUpdateKnowledgeSeeded.run({ id: appId })
  }

  // ── Read ───────────────────────────────────────

  clearDataPath(appId: string): void {
    this.db.prepare('UPDATE installed_apps SET data_path = NULL WHERE id = ?').run(appId)
  }

  listLegacyDataAppIds(): string[] {
    return (this.db.prepare(`SELECT id FROM installed_apps WHERE data_path IS NOT NULL
      AND json_extract(spec_json, '$.type') = 'automation'`).all() as Array<{ id: string }>).map(row => row.id)
  }

  listDataRelocations(): Array<{ appId: string; journalPath: string; targetSpaceId: string; committed: boolean }> {
    return (this.db.prepare('SELECT app_id, journal_path, target_space_id, committed FROM app_data_relocations').all() as
      Array<{ app_id: string; journal_path: string; target_space_id: string; committed: number }>).map(row => ({
      appId: row.app_id, journalPath: row.journal_path, targetSpaceId: row.target_space_id, committed: row.committed === 1,
    }))
  }

  getDataRelocation(appId: string): { appId: string; journalPath: string; targetSpaceId: string; committed: boolean } | undefined {
    const row = this.db.prepare('SELECT journal_path, target_space_id, committed FROM app_data_relocations WHERE app_id = ?')
      .get(appId) as { journal_path: string; target_space_id: string; committed: number } | undefined
    return row ? { appId, journalPath: row.journal_path, targetSpaceId: row.target_space_id, committed: row.committed === 1 } : undefined
  }

  beginDataRelocation(appId: string, journalPath: string, targetSpaceId: string): void {
    this.db.prepare('INSERT INTO app_data_relocations(app_id, journal_path, target_space_id) VALUES (?, ?, ?)')
      .run(appId, journalPath, targetSpaceId)
  }

  commitDataRelocation(appId: string, spaceId: string, commitEnvironments: () => unknown): void {
    this.db.transaction(() => {
      const changed = this.db.prepare('UPDATE installed_apps SET space_id = ?, data_path = NULL WHERE id = ?')
        .run(spaceId, appId).changes
      if (changed !== 1) throw new Error('Digital human disappeared during relocation')
      const result = commitEnvironments()
      if (result && typeof (result as unknown as Promise<unknown>).then === 'function') {
        throw new Error('Relocation records must commit synchronously')
      }
      this.db.prepare('UPDATE app_data_relocations SET committed = 1 WHERE app_id = ?').run(appId)
    })()
    appLocationChanged.fire({ appId })
  }

  finishDataRelocation(appId: string): void {
    this.db.prepare('DELETE FROM app_data_relocations WHERE app_id = ?').run(appId)
  }

  /**
   * Get an installed App by its unique ID.
   * Returns null if not found.
   */
  getById(appId: string): InstalledApp | null {
    const row = this.stmtGetById.get(appId) as AppRow | undefined
    return row ? rowToInstalledApp(row) : null
  }

  /**
   * Check if an App with the given specId is already installed in the scope.
   * When spaceId is null, checks global scope (space_id IS NULL).
   * Returns the existing InstalledApp if found, null otherwise.
   */
  getBySpecAndSpace(specId: string, spaceId: string | null): InstalledApp | null {
    const row = spaceId === null
      ? this.stmtGetBySpecGlobal.get(specId) as AppRow | undefined
      : this.stmtGetBySpecAndSpace.get(specId, spaceId) as AppRow | undefined
    return row ? rowToInstalledApp(row) : null
  }

  listInstalledPeople(spaceId: string, ids: string[]): string[] {
    return this.db.prepare(`SELECT id FROM installed_apps WHERE id IN (SELECT value FROM json_each(?))
      AND space_id = ? AND status != 'uninstalled' AND json_extract(spec_json, '$.type') = 'automation'`)
      .pluck().all(JSON.stringify(ids), spaceId) as string[]
  }

  listAppLocations(spaceId?: string): Array<{ id: string; spaceId: string; name: string; status: AppStatus }> {
    const statement = this.db.prepare(`SELECT id, space_id AS spaceId, spec_id AS name, status FROM installed_apps
      WHERE ${spaceId === undefined ? 'space_id IS NOT NULL' : 'space_id = @spaceId'}`)
    return statement.all({ spaceId: spaceId ?? null }) as Array<{ id: string; spaceId: string; name: string; status: AppStatus }>
  }

  /**
   * List all installed Apps, optionally filtered.
   *
   * Filtering is done in-memory after fetching all rows. For the expected
   * scale (tens to low hundreds of installed Apps), this is perfectly adequate
   * and simpler than dynamic SQL construction.
   */
  list(filter?: AppListFilter): InstalledApp[] {
    const rows = this.stmtListAll.all() as AppRow[]
    let apps = rows.map(rowToInstalledApp)

    if (filter) {
      if (filter.spaceId !== undefined) {
        if (filter.spaceId === null) {
          // Explicitly filter to global-only apps
          apps = apps.filter(a => a.spaceId === null)
        } else {
          const spaceId = filter.spaceId
          apps = apps.filter(a => a.spaceId === spaceId)
        }
      }
      if (filter.status) {
        const status = filter.status
        apps = apps.filter(a => a.status === status)
      }
      if (filter.type) {
        const type = filter.type
        apps = apps.filter(a => a.spec.type === type)
      }
    }

    return apps
  }

  listSkillRecords(spaceId: string | null): InstalledApp[] {
    const columns = APP_COLUMNS.replace('spec_json',
      "json_remove(spec_json, '$.skill_files', '$.skill_assets', '$.skill_content') AS spec_json")
    const rows = this.db.prepare(`SELECT ${columns} FROM installed_apps
      WHERE space_id IS ? AND json_extract(spec_json, '$.type') = 'skill'
      ORDER BY installed_at DESC, id ASC`).all(spaceId) as AppRow[]
    return rows.map(rowToInstalledApp)
  }

  listManagedToolSkillIds(): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT owner.value ->> '$.id' AS id
      FROM installed_apps, json_each(user_overrides_json, '$.skill.owners') AS owner
      WHERE json_extract(user_overrides_json, '$.skill.managedTool.toolId') = owner.value ->> '$.id'
        AND owner.value ->> '$.kind' = 'cli-tool'
      ORDER BY id`).all() as Array<{ id: string }>
    return rows.map(row => row.id)
  }

  /** Commit the file operation's metadata without exposing a partly updated record. */
  updateSkillRecord(app: InstalledApp, install?: { catalog?: CatalogNaming }): void {
    this.db.prepare(`UPDATE installed_apps SET spec_json = ?, spec_id = ?,
      name_source = CASE WHEN ? THEN ? WHEN spec_id = ? AND json_extract(spec_json, '$.name') = ? THEN name_source END,
      user_overrides_json = ?, space_id = ?, status = ?, uninstalled_at = ? WHERE id = ?`)
      .run(JSON.stringify(app.spec), app.specId, install ? 1 : 0, install?.catalog === catalogNaming ? 'catalog' : null,
        app.specId, app.spec.name, JSON.stringify(app.userOverrides),
        app.spaceId, app.status, app.status === 'uninstalled' ? (app.uninstalledAt ?? Date.now()) : null, app.id)
  }

  // ── Update ─────────────────────────────────────

  /**
   * Update the status and related fields of an installed App.
   */
  updateStatus(
    appId: string,
    status: AppStatus,
    pendingEscalationId: string | null,
    errorMessage: string | null
  ): void {
    this.stmtUpdateStatus.run({
      id: appId,
      status,
      pending_escalation_id: pendingEscalationId,
      error_message: errorMessage,
    })
  }

  /**
   * Update the user configuration JSON for an App.
   */
  updateConfig(appId: string, config: Record<string, unknown>): void {
    this.stmtUpdateConfig.run({
      id: appId,
      user_config_json: JSON.stringify(config),
    })
  }

  /**
   * Update the user overrides JSON for an App.
   */
  updateOverrides(appId: string, overrides: InstalledApp['userOverrides']): void {
    this.stmtUpdateOverrides.run({
      id: appId,
      user_overrides_json: JSON.stringify(overrides),
    })
  }

  /**
   * Update the permissions JSON for an App.
   */
  updatePermissions(appId: string, permissions: InstalledApp['permissions']): void {
    this.stmtUpdatePermissions.run({
      id: appId,
      permissions_json: JSON.stringify(permissions),
    })
  }

  /**
   * Update the App spec and spec_id for an installed App.
   */
  updateSpec(appId: string, spec: AppSpec, naming?: OwnerNaming): void {
    this.stmtUpdateSpec.run({
      id: appId,
      name_source: naming === ownerNaming ? 'owner' : null,
      spec_json: JSON.stringify(spec),
      spec_id: spec.name,
    })
  }

  updateMcpConnection(appId: string, spec: McpSpec, userConfig: Record<string, unknown>): void {
    this.stmtUpdateMcpConnection.run({
      id: appId,
      spec_json: JSON.stringify(spec),
      user_config_json: JSON.stringify(userConfig),
    })
  }

  // ── Author's original spec ─────────────────────

  /** The author's spec as last installed or upgraded, or null when none was recorded. */
  getAuthorSpec(appId: string): AppSpec | null {
    const row = this.db.prepare('SELECT author_spec_json FROM installed_apps WHERE id = ?')
      .get(appId) as { author_spec_json: string | null } | undefined
    return row?.author_spec_json ? JSON.parse(row.author_spec_json) as AppSpec : null
  }

  /**
   * Replace the spec and the author's original together, in one statement, so
   * an upgrade can never leave one without the other.
   */
  updateSpecAndAuthorSpec(appId: string, spec: AppSpec, authorSpec: AppSpec | null, install?: { catalog?: CatalogNaming }): void {
    this.db.prepare(`UPDATE installed_apps SET spec_json = ?, spec_id = ?, author_spec_json = ?,
      name_source = CASE WHEN ? THEN ? WHEN spec_id = ? THEN name_source END WHERE id = ?`)
      .run(JSON.stringify(spec), spec.name, authorSpec ? JSON.stringify(authorSpec) : null,
        install ? 1 : 0, install?.catalog === catalogNaming ? 'catalog' : null, spec.name, appId)
  }

  /** Record the author's original only where none exists. Returns whether it was written. */
  recordAuthorSpec(appId: string, authorSpec: AppSpec): boolean {
    return this.db.prepare('UPDATE installed_apps SET author_spec_json = ? WHERE id = ? AND author_spec_json IS NULL')
      .run(JSON.stringify(authorSpec), appId).changes > 0
  }

  /** Digital humans installed from a store that have no author's original recorded. */
  listStoreInstallsWithoutAuthorSpec(): string[] {
    const rows = this.db.prepare(`SELECT id FROM installed_apps
      WHERE author_spec_json IS NULL AND status != 'uninstalled'
        AND json_extract(spec_json, '$.type') = 'automation'
        AND json_extract(spec_json, '$.store.slug') IS NOT NULL`).all() as Array<{ id: string }>
    return rows.map(row => row.id)
  }

  /**
   * Update the space_id for an installed App.
   * Pass null for global scope.
   *
   * Callers must verify no UNIQUE(spec_id, space_id) collision exists before
   * calling this — the DB constraint will throw if it does.
   */
  updateSpaceId(appId: string, spaceId: string | null): void {
    this.stmtUpdateSpaceId.run({
      id: appId,
      space_id: spaceId,
    })
    appLocationChanged.fire({ appId })
  }

  /**
   * Record the result of a run execution.
   */
  updateLastRun(
    appId: string,
    lastRunAt: number,
    outcome: RunOutcome,
    errorMessage: string | null
  ): void {
    this.stmtUpdateLastRun.run({
      id: appId,
      last_run_at: lastRunAt,
      last_run_outcome: outcome,
      error_message: errorMessage,
    })
  }

  /**
   * Update the uninstalled_at timestamp for an App.
   * Pass a timestamp (ms) for soft-delete, or null to clear (reinstall).
   */
  updateUninstalledAt(appId: string, ts: number | null): void {
    this.stmtUpdateUninstalledAt.run({
      id: appId,
      uninstalled_at: ts,
    })
    appLocationChanged.fire({ appId })
  }

  // ── Delete ─────────────────────────────────────

  /**
   * Delete an installed App record by ID.
   * Returns true if a row was actually deleted, false if it did not exist.
   */
  delete(appId: string): boolean {
    const result = this.stmtDeleteById.run(appId)
    if (result.changes) appLocationChanged.fire({ appId, deleted: true })
    return result.changes > 0
  }

  /**
   * Delete all apps that have been uninstalled for longer than the given retention period.
   * Returns the number of records deleted.
   *
   * @param retentionMs - Retention period in milliseconds (e.g., 30 days)
   */
  async pruneUninstalledApps(retentionMs: number, removePeople: (ids: readonly string[], remove: () => number) => Promise<number>): Promise<number> {
    const cutoff = Date.now() - retentionMs
    const eligible = `status = 'uninstalled' AND uninstalled_at IS NOT NULL AND uninstalled_at < ?
      AND json_extract(spec_json, '$.type') != 'skill'
      AND NOT EXISTS (SELECT 1 FROM app_data_relocations relocation WHERE relocation.app_id = installed_apps.id)`
    const candidates = this.db.prepare(`SELECT id, json_extract(spec_json, '$.type') AS type FROM installed_apps
      WHERE ${eligible} AND id > ? ORDER BY id LIMIT 100`)
    const prune = this.db.prepare(`DELETE FROM installed_apps WHERE ${eligible} AND id IN (SELECT value FROM json_each(?)) RETURNING id`)
    let cursor = ''
    let count = 0
    for (;;) {
      const rows = candidates.all(cutoff, cursor) as { id: string; type: string }[]
      if (!rows.length) return count
      const people = rows.filter(row => row.type === 'automation').map(row => row.id)
      const ids = JSON.stringify(rows.map(row => row.id))
      count += await removePeople(people, () => {
        const removed = prune.all(cutoff, ids) as Array<{ id: string }>
        for (const { id } of removed) appLocationChanged.fire({ appId: id, deleted: true })
        return removed.length
      })
      cursor = rows[rows.length - 1].id
    }
  }
}
