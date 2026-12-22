/**
 * The CLI tool store: installed versions, the current choice per tool, and the
 * launchers that run the current version of each usable tool. See DESIGN.md.
 *
 * Layout under `root` (the caller passes e.g. `<userData>/cli`):
 *
 *   store/<id>/<version>-<digest12>/   immutable, read-only installed package
 *   support/<id>/<version>-<digest12>/<supportDigest>/    immutable runtime variants
 *   staging/<txid>/                    one import transaction; removed on exit
 *   skills/<sha256>/                   skills delivered in bundles, by content (read-only)
 *   tools/<id>/bin/                    launchers for the tool's current version
 *   tools/<id>/install.json            that installation: its id, launchers and skill
 *   tools/<id>/*.cjs                   preloads the launchers load (see shims.ts)
 *   state.json                         versions, current choice, revocation
 *
 * The module is pure Node and takes every environment fact as a parameter
 * (root, runtime path, runtime version, platform), so it imports no Electron
 * or agent code and starts no work on its own.
 */

import { randomUUID } from 'crypto'
import { promises as fsp } from 'fs'
import { isAbsolute, join } from 'path'
import { DEFAULT_ARCHIVE_LIMITS, type ArchiveLimits } from './contract/archive'
import { CliToolError } from './contract/errors'
import { integrityOf, scanPayload } from './contract/payload'
import { matchesArchive } from './physical-files'
import { Emitter } from '../../platform/event'
import { validateCredentialBinding, type CliCredentialBinding } from './launchers/credentials'
import type { CliSupportFilesConfig } from './support-files'
import type { CliToolContext } from './context'
import {
  assignInstallIds, currentToolRecords, currentToolsRevision, dropLegacyGuideFields, readStateFile, serializeState, writeFileAtomic,
  type CliDeliveryFailure, type CliToolInstallRecord, type CliToolRecord, type CliToolState,
} from './state'
import {
  activateDeliveryLocked, importLocked, importBundleLocked, realignBundleLocked, previewPackage, verifyInstalledPreset,
  type ImportOptions, type ImportResult, type PackagePreview,
} from './importer'
import type { VerifiedBundle } from './contract/bundle'
import {
  activateVersion, collectPendingCleanup, removeTool, removeVersion, restorePreset, setDisabled, setRevoked,
} from './lifecycle'
import { checkExternals, reconfirmExternal, registerExternal, type RegisterExternalOptions } from './externals'
import { applyCatalogStatus, recordDeliveryFailure, type CatalogToolStatus } from './catalog-status'
import {
  launcherPath, readInstallRecord, recordSkillLocation, removeLegacyViews, syncLaunchersLocked,
} from './launchers/writer'
import { currentToolSkills, describeToolSkills, readToolGuide, type CliToolSkillSummary } from './skills'

export interface CliToolStoreOptions {
  /** Directory the store owns exclusively. */
  root: string
  /** Executable launched as Node (the headless Electron binary). */
  runtimePath: string
  /** Node version of that runtime (`process.versions.node` under Electron). */
  runtimeNodeVersion: string
  platform?: NodeJS.Platform
  arch?: string
  archiveLimits?: ArchiveLimits
  /** Logger; defaults to console. Messages never contain credentials or file contents. */
  log?: Pick<Console, 'log' | 'error'>
  /** Tools whose process receives a host-held credential (see credentials.ts). */
  credentialBindings?: CliCredentialBinding[]
  supportFiles?: CliSupportFilesConfig
  /** Publish the committed selection before batched listeners run, without rereading state.json. */
  onSelectionCommitted?: (state: CliToolState) => void
}

export class CliToolStore {
  private readonly ctx: CliToolContext
  private readonly onSelectionCommitted: CliToolStoreOptions['onSelectionCommitted']
  private readonly currentToolsChanged = new Emitter<string>()
  readonly onDidChangeCurrentTools = this.currentToolsChanged.event
  private currentRevision: string | undefined
  private currentFingerprint: string | undefined
  /** Serializes every mutation in this process; Halo runs as a single instance. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: CliToolStoreOptions) {
    if (!isAbsolute(options.root)) throw new Error('cli-tools root must be absolute')
    const root = options.root
    this.onSelectionCommitted = options.onSelectionCommitted
    const log = options.log ?? console
    const bindings = new Map<string, CliCredentialBinding>()
    for (const candidate of options.credentialBindings ?? []) {
      const checked = validateCredentialBinding(candidate)
      if (checked.ok) bindings.set(checked.binding.toolId, checked.binding)
      else log.error('[CliTools] Credential binding ignored', { tool: candidate?.toolId, field: checked.field })
    }
    this.ctx = {
      root,
      runtimePath: options.runtimePath,
      runtimeNodeVersion: options.runtimeNodeVersion,
      platform: options.platform ?? process.platform,
      arch: options.arch ?? process.arch,
      limits: options.archiveLimits ?? DEFAULT_ARCHIVE_LIMITS,
      log,
      bindings,
      supportFilesConfig: options.supportFiles,
      launched: new Set<string>(),
      path: (...parts) => join(root, ...parts),
      readState: () => this.readState(),
      writeState: (state, syncLaunchers) => this.writeState(state, syncLaunchers),
    }
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  // ── state ────────────────────────────────────────────────────────────

  /** Read state.json; a missing file is an empty store, an unreadable one is STATE_CORRUPT. */
  readState(): Promise<CliToolState> {
    return readStateFile(this.ctx.path('state.json'), this.ctx.log)
  }

  /** Revision loaded during preparation or assigned by the last committed mutation. */
  get preparedCurrentToolsRevision(): string | undefined {
    return this.currentRevision
  }

  /**
   * Persist state. A changed usable set also rewrites the launchers before
   * anyone is told, so a skill is never published for a launcher that is not
   * there yet; `syncLaunchers` forces that rewrite.
   */
  private async writeState(state: CliToolState, syncLaunchers = false): Promise<void> {
    assignInstallIds(state)
    const previous = state.currentToolsRevision ?? this.currentRevision
    const previousFingerprint = state.currentToolsFingerprint ?? this.currentFingerprint
    const fingerprint = currentToolsRevision(state)
    const revision = previousFingerprint === fingerprint ? previous ?? fingerprint : randomUUID()
    state.currentToolsRevision = revision
    state.currentToolsFingerprint = fingerprint
    await fsp.mkdir(this.ctx.root, { recursive: true })
    await writeFileAtomic(this.ctx.path('state.json'), serializeState(state))
    this.currentRevision = revision
    this.currentFingerprint = fingerprint
    if (syncLaunchers || previousFingerprint !== fingerprint) await syncLaunchersLocked(this.ctx, state)
    if (revision !== previous) {
      this.onSelectionCommitted?.(state)
      this.currentToolsChanged.fire(revision)
    }
  }

  /**
   * The skill of each usable tool. Fingerprints let a caller read guides only
   * for tools whose skill inputs changed.
   */
  readCurrentToolSkills() {
    return this.serialize(async () => currentToolSkills(this.ctx, await this.readState()))
  }

  /** Absolute launcher path of one command of a usable tool. */
  launcherPath(toolId: string, command: string, shell: 'sh' | 'cmd' = 'sh'): string {
    return launcherPath(this.ctx, toolId, command, shell)
  }

  // ── import ───────────────────────────────────────────────────────────

  /**
   * Import a `.hcli` archive as one transaction: extract into a private
   * staging directory, validate manifest, host support, paths, the pure-JS
   * rule and integrity, then publish with a single rename and record it in
   * state.json. Any failure removes the staging directory and leaves the
   * previous state and every installed version untouched.
   */
  importPackage(archivePath: string, options: ImportOptions): Promise<ImportResult> {
    return this.serialize(() => importLocked(this.ctx, archivePath, options))
  }

  /** Reuse installed content or publish a verified bundle as one transaction. */
  importBundle(
    bundle: VerifiedBundle, source: 'preset' | 'catalog', activate: boolean, assertListed?: () => void, firstInstall?: AbortSignal,
  ): Promise<ImportResult> {
    return this.serialize(async () => importBundleLocked(this.ctx, bundle, source, activate, {
      state: await this.readState(), assertListed, firstInstall,
    }))
  }

  /** A background delivery may change only the installation it planned for. */
  realignBundle(bundle: VerifiedBundle, expected: CliToolRecord | null, assertListed?: () => void): Promise<boolean> {
    return this.serialize(() => realignBundleLocked(this.ctx, bundle, expected, assertListed))
  }

  /**
   * Validate a package exactly as an import would and describe it, then
   * discard the staging copy. Nothing is installed and nothing in the package
   * runs; a non-compliant package throws the same typed error an import would.
   */
  previewPackage(archivePath: string): Promise<PackagePreview> {
    return this.serialize(() => previewPackage(this.ctx, archivePath))
  }

  // ── current version, revocation, removal ─────────────────────────────

  /** Make an installed version current (upgrade or rollback). A command already running finishes on its version. */
  activateVersion(id: string, version: string): Promise<{ current: string; previous: string | null }> {
    return this.serialize(() => activateVersion(this.ctx, id, version))
  }

  restorePreset(id: string, snapshot: string): Promise<void> {
    return this.serialize(() => restorePreset(this.ctx, id, snapshot, verifyInstalledPreset))
  }

  /** Recheck a previously installed target before a catalog-driven switch. */
  activateDelivery(id: string, version: string, expected: CliToolRecord, assertListed: () => void): Promise<boolean> {
    return this.serialize(() => activateDeliveryLocked(this.ctx, id, version, expected, assertListed))
  }

  /** Exclude (or re-admit) a tool for new executions. A command already running finishes. */
  setRevoked(id: string, revoked: boolean): Promise<void> {
    return this.serialize(() => setRevoked(this.ctx, id, revoked))
  }

  /** Exclude (or re-admit) a tool for new executions by the user's choice. A command already running finishes. */
  setDisabled(id: string, disabled: boolean): Promise<void> {
    return this.serialize(() => setDisabled(this.ctx, id, disabled))
  }

  /**
   * Delete one installed version's record. The current version is refused
   * (IN_USE: choose another first, or remove the whole tool), and so is a
   * version shipped with the build (PRESET_PROTECTED) or delivered by the
   * catalog (ADMIN_MANAGED): disable those instead.
   * Files a command started earlier may still run from are kept and deleted
   * at the next start; a registered program's file is never touched.
   */
  removeVersion(id: string, version: string): Promise<{ deferred: boolean }> {
    return this.serialize(() => removeVersion(this.ctx, id, version))
  }

  /**
   * Remove a tool and every version of it. Refused while it holds a version
   * shipped with the build or the catalog delivers it. Same reference rule as
   * `removeVersion`.
   */
  removeTool(id: string): Promise<{ deferred: number }> {
    return this.serialize(() => removeTool(this.ctx, id))
  }

  /**
   * Delete directories waiting in `pendingCleanup` that no record refers to
   * any more. Run at the start of a process, before it gives out launchers.
   * Returns the number deleted.
   */
  collectPendingCleanup(): Promise<number> {
    return this.serialize(async () => {
      const state = await this.readState()
      this.currentFingerprint = state.currentToolsFingerprint ?? currentToolsRevision(state)
      this.currentRevision = state.currentToolsRevision ?? this.currentFingerprint
      return collectPendingCleanup(this.ctx, state)
    })
  }

  // ── registered existing programs ─────────────────────────────────────

  /**
   * Register a program already on this computer. Only a record is stored —
   * path, interpreter, fingerprint and time; the file is never copied or
   * changed. The tool becomes current only when it had no current version.
   */
  registerExternal(options: RegisterExternalOptions): Promise<{ id: string; current: string | null }> {
    return this.serialize(() => registerExternal(this.ctx, options))
  }

  /** The user re-confirms a changed program: take its fingerprint again and re-admit it. */
  reconfirmExternal(id: string): Promise<void> {
    return this.serialize(() => reconfirmExternal(this.ctx, id))
  }

  // ── catalog status ───────────────────────────────────────────────────

  /**
   * Apply what a freshly read administrator catalog says. For every listed
   * tool: its revocation flag (any source). For tools with catalog-sourced
   * versions: `delisted` when the catalog has neither an approved version
   * nor a revocation entry for it, `withdrawn` per version the catalog no
   * longer lists. A delivered tool whose versions are all withdrawn
   * stays listed, so it is not delisted. Skills arrive only with bundles, so
   * nothing here changes one. Nothing is downloaded. Returns the ids that
   * changed.
   */
  applyCatalogStatus(catalog: CatalogToolStatus[]): Promise<string[]> {
    return this.serialize(() => applyCatalogStatus(this.ctx, catalog))
  }

  /** Check the delivery snapshot and remember only permanent refusals. */
  recordDeliveryFailure(
    id: string, version: string, failure: Omit<CliDeliveryFailure, 'at'> | null, expected?: CliToolRecord | null, isCurrent?: () => boolean,
  ): Promise<boolean> {
    return this.serialize(() => recordDeliveryFailure(this.ctx, id, version, failure, expected, isCurrent))
  }

  /** Re-hash an installed version and compare it with its recorded integrity. */
  async verifyVersion(id: string, version: string): Promise<boolean> {
    const record = (await this.readState()).tools[id]?.versions[version]
    if (!record) throw new CliToolError('NOT_FOUND', `${id}@${version} is not installed`)
    const ok = record.asar
      ? await matchesArchive(join(await fsp.realpath(this.ctx.root), record.dir), record.asar)
      : integrityOf(await scanPayload(this.ctx.path(record.dir, 'payload'), false)) === record.integrity
    if (!ok) this.ctx.log.error('[CliTools] Installed version no longer matches its integrity', { tool: `${id}@${version}` })
    return ok
  }

  // ── launchers ────────────────────────────────────────────────────────

  /**
   * Bring `tools/` in line with state once per process: re-check registered
   * programs, give usable tools an installation id, and rewrite launchers a
   * moved runtime or changed support files made stale. Later changes keep the
   * launchers current through `writeState`.
   */
  syncLaunchers(): Promise<void> {
    return this.serialize(async () => {
      await removeLegacyViews(this.ctx)
      const state = await this.readState()
      const legacy = dropLegacyGuideFields(state)
      const changed = await checkExternals(this.ctx, state) || legacy
      if (changed || currentToolRecords(state).some(({ tool }) => !tool.installId)) await this.writeState(state, true)
      else await syncLaunchersLocked(this.ctx, state)
    })
  }

  /** Store directories this process gave launchers to (see `CliToolView.inUse`). */
  launchedDirs(): ReadonlySet<string> {
    return new Set(this.ctx.launched)
  }

  /** The installation record of a tool's launchers, or null when it has none. */
  readInstallRecord(toolId: string): Promise<CliToolInstallRecord | null> {
    return readInstallRecord(this.ctx, toolId)
  }

  /**
   * Record where the skill of one installation went (or that it has none), in
   * that installation's own record. Ignored when the tool was reinstalled since.
   */
  recordSkillLocation(toolId: string, installId: string, skill: { name: string; path: string } | null): Promise<boolean> {
    return this.serialize(() => recordSkillLocation(this.ctx, toolId, installId, skill))
  }

  /** Skill summaries for the management view, including disabled tools. */
  describeToolSkills(state: CliToolState): Promise<Record<string, CliToolSkillSummary>> {
    return describeToolSkills(this.ctx, state)
  }

  /** The usage guide of a tool's current version for the management view (see `readToolGuide`). */
  readToolGuide(state: CliToolState, id: string): Promise<{ text: string; truncated: boolean } | null> {
    return readToolGuide(this.ctx, state, id)
  }
}
