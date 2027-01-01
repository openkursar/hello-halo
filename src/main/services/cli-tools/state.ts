/** state.json records and rules (usable tools, revision, installation ids), plus the store's file helpers. */

import { createHash, randomBytes, randomUUID } from 'crypto'
import { existsSync, promises as fsp } from 'fs'
import { isAbsolute, join } from 'path'
import { CliToolError, isCliToolError, type CliToolErrorCode } from './contract/errors'
import type { CliManifest } from './contract/manifest'
import type { BundleSkillSource } from './contract/bundle'
import { physicalFiles, type ArchiveIdentity } from './physical-files'

/**
 * Where an installed version came from. `external` is a program already on the
 * computer that the user registered: Halo keeps only a record of it.
 */
export type CliToolSource = 'preset' | 'catalog' | 'user-import' | 'external'

function toolOrigin(source: CliToolSource) {
  return source === 'preset' || source === 'catalog' ? 'managed' : source
}

/** Older stores may contain several origins; neither the current choice nor a colliding version can be taken over. */
export function assertToolOrigin(tool: CliToolRecord | undefined, source: CliToolSource, version: string): void {
  if (!tool) return
  const current = tool.current && tool.versions[tool.current]
  const target = tool.versions[version]
  if ((current && toolOrigin(current.source) !== toolOrigin(source)) || (target && toolOrigin(target.source) !== toolOrigin(source))) {
    throw new CliToolError('VERSION_CONFLICT', 'This tool is managed by another source')
  }
}

/** Version key of a registered existing program; a tool has at most one. */
export const EXTERNAL_VERSION = 'external'

/** A registered program Halo does not manage: never copied, changed or deleted. */
export interface CliExternalRecord {
  /** Absolute path of the executable or script. */
  path: string
  /** `halo-node` runs a .js/.mjs/.cjs script on the bundled runtime; null runs the file itself. */
  interpreter: 'halo-node' | null
  sha256: string
  size: number
  mtimeMs: number
  registeredAt: string
  /** Set when the file went missing or changed since it was confirmed; excluded from new executions. */
  changed?: 'missing' | 'modified'
}

export interface CliToolVersionRecord {
  /** Payload integrity, `sha256-<base64>`; the content address. */
  integrity: string
  /** sha256 hex of the imported archive. */
  archiveSha256: string
  /** Store directory relative to `root`, `/`-separated. */
  dir: string
  source: CliToolSource
  /** Set only on a new copy created by automatic catalog delivery, never inferred for existing files. */
  autoCached?: true
  importedAt: string
  commands: Array<{ name: string; entry: string }>
  /** Only a verified, platform-specific catalog delivery can set this. */
  nativePlatform?: string
  /** Physical identity of an inspected, prebuilt JS archive. Absent for directory installs. */
  asar?: ArchiveIdentity
  minNode?: string
  guide?: string
  sideEffects?: CliManifest['sideEffects']
  auth?: NonNullable<CliManifest['auth']>['method']
  /** Display name and description from the manifest (or the registration). */
  name?: string
  description?: string
  /** A catalog version the catalog no longer lists. Informational: it stays usable. */
  withdrawn?: boolean
  /**
   * The delivery bundle revision this version last took (preset and catalog
   * versions only). A version installed before bundles has none, and takes
   * the next bundle of the same content without a reinstall.
   */
  bundle?: { revision: number; sha256: string }
  /**
   * The skill that bundle carried (`skills/<sha256>/`); absent when it carried
   * none, and then the package guide applies.
   */
  skill?: { sha256: string; files: number; source: BundleSkillSource }
  /** Present only for `source: 'external'`; `dir` is then empty. */
  external?: CliExternalRecord
  /** Digest of the support files included when this immutable directory was published. */
  baseSupportDigest?: string
}

export interface CliToolRecord {
  current: string | null
  /** Set by an administrator catalog; keeps the tool out of new executions. */
  revoked: boolean
  /** Set by the user; kept apart from `revoked` so neither overrides the other. */
  disabled?: boolean
  /** The catalog no longer lists this catalog-sourced tool at all. */
  delisted?: boolean
  /**
   * The catalog delivers this tool to every device: the host installs its
   * versions without asking, and its catalog versions cannot be deleted.
   */
  autoInstall?: true
  /**
   * This tool's installation on this device, set when it first becomes usable
   * and kept across version changes; removing the tool drops it. Part of the
   * skill's name, so installations sharing a skill folder never touch each
   * other's skill.
   */
  installId?: string
  versions: Record<string, CliToolVersionRecord>
}

/** A delivered bundle this device refused; not tried again while the catalog lists the same bundle. */
export interface CliDeliveryFailure {
  /** sha256 of the refused bundle. */
  bundle: string
  /** The catalog's display name, when it gives one; the tool may never have been installed here. */
  name?: string
  code: CliToolErrorCode
  at: string
}

export interface CliToolState {
  schema: 1
  /** Changes on each committed change to the usable tool set, including a return to an earlier set. */
  currentToolsRevision?: string
  currentToolsFingerprint?: string
  tools: Record<string, CliToolRecord>
  /**
   * Store directories (relative to root) whose records were removed while a
   * command started earlier in that process could still be running them;
   * deleted by `collectPendingCleanup` at the next start.
   */
  pendingCleanup?: string[]
  /** Keyed `id@version`; dropped once the catalog stops listing that bundle. */
  deliveryFailures?: Record<string, CliDeliveryFailure>
}

/** `tools/<id>/install.json`: one usable tool's launchers and where its skill went. */
export interface CliToolInstallRecord {
  schema: 1
  toolId: string
  installId: string
  version: string
  integrity: string
  /** Digest of everything the launchers were written from; a different one rewrites them. */
  launchKey: string
  commands: Array<{ name: string; launcher: string; cmdLauncher?: string }>
  /** The skill file the host installed for this installation; absent until it exists. */
  skill?: { name: string; path: string }
}

const STATE_MAX_BYTES = 1024 * 1024
/** Same rule as manifest command names: bare, lowercase, never the reserved `halo-` prefix. */
export const COMMAND_NAME_PATTERN = /^(?!halo-)[a-z0-9][a-z0-9._-]{0,63}$/

/**
 * Whether a tool may enter a new execution, and why not. Withdrawn versions
 * stay usable; everything else listed here keeps the tool out.
 */
export function toolBlock(tool: CliToolRecord): 'no-current' | 'revoked' | 'delisted' | 'external-changed' | 'disabled' | null {
  const record = tool.current ? tool.versions[tool.current] : undefined
  if (!tool.current || !record) return 'no-current'
  if (tool.revoked) return 'revoked'
  if (tool.delisted && record.source === 'catalog') return 'delisted'
  if (record.external?.changed) return 'external-changed'
  if (tool.disabled) return 'disabled'
  return null
}

/** Null means an administrator's first install. A disabled installation still receives updates. */
export function matchesDeliveryTarget(tool: CliToolRecord | undefined, version: string, expected: CliToolRecord | null): boolean {
  if (expected === null) return !tool
  if (!tool || !expected.installId || tool.installId !== expected.installId || !tool.current ||
      tool.current !== expected.current || tool.revoked || tool.delisted) return false
  const current = tool.versions[tool.current]
  const original = expected.versions[tool.current]
  const target = tool.versions[version]
  const prior = expected.versions[version]
  return !!current && !!original && toolOrigin(current.source) === 'managed' && current.source === original.source &&
    current.importedAt === original.importedAt && current.bundle?.sha256 === original.bundle?.sha256 &&
    (!target || (toolOrigin(target.source) === 'managed' && !target.withdrawn)) &&
    target?.importedAt === prior?.importedAt && target?.bundle?.sha256 === prior?.bundle?.sha256
}

export function dropDeliveryFailure(state: CliToolState, label: string): boolean {
  if (!state.deliveryFailures?.[label]) return false
  delete state.deliveryFailures[label]
  if (Object.keys(state.deliveryFailures).length === 0) delete state.deliveryFailures
  return true
}

const MAX_PATH_ENTRIES = 256
/** Bumped when launcher layout or skill text changes, so every tool gets new ones. */
export const LAUNCH_FORMAT = 1

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function currentToolRecords(state: CliToolState) {
  return Object.keys(state.tools).sort().flatMap(id => {
    const tool = state.tools[id]
    if (toolBlock(tool) !== null) return []
    const record = tool.versions[tool.current!]
    return record.commands.length > 0 ? [{ id, tool, version: tool.current!, record }] : []
  })
}

export function toolSkillFingerprint(tool: CliToolRecord, record: CliToolVersionRecord): string {
  return sha256(JSON.stringify([
    LAUNCH_FORMAT, tool.installId, record.integrity, record.skill?.sha256, record.name, record.description,
    record.commands.map(command => command.name),
  ]))
}

export function currentToolsRevision(state: CliToolState): string {
  return sha256(JSON.stringify(currentToolRecords(state).map(({ id, tool, version, record }) => [
    id, version, toolSkillFingerprint(tool, record), record.external?.sha256,
  ])))
}

/**
 * Earlier builds recorded catalog guide texts per version; skills now arrive
 * in bundles, so those records go. True when any was dropped.
 */
export function dropLegacyGuideFields(state: CliToolState): boolean {
  let dropped = false
  for (const tool of Object.values(state.tools)) {
    for (const record of Object.values(tool.versions) as Array<CliToolVersionRecord & Record<string, unknown>>) {
      for (const key of ['guideOverride', 'liveGuideSeen']) {
        if (!(key in record)) continue
        delete record[key]
        dropped = true
      }
    }
  }
  return dropped
}

/** Give every usable tool an installation id; true when one was added. */
export function assignInstallIds(state: CliToolState): boolean {
  let added = false
  for (const { tool } of currentToolRecords(state)) {
    if (tool.installId) continue
    tool.installId = randomBytes(3).toString('hex')
    added = true
  }
  return added
}

/** Read state.json; a missing file is an empty store, an unreadable one is STATE_CORRUPT. */
export async function readStateFile(file: string, log: Pick<Console, 'log' | 'error'>): Promise<CliToolState> {
  let text: string
  try {
    const stat = await fsp.stat(file)
    if (stat.size > STATE_MAX_BYTES) throw new CliToolError('STATE_CORRUPT', 'state.json exceeds its size limit')
    text = await fsp.readFile(file, 'utf-8')
  } catch (err) {
    if (isCliToolError(err)) throw err
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { schema: 1, tools: {} }
    throw err
  }
  try {
    const state = JSON.parse(text) as CliToolState
    if (state?.schema !== 1 || typeof state.tools !== 'object' || state.tools === null) throw new Error('shape')
    for (const tool of Object.values(state.tools)) {
      for (const version of Object.values(tool.versions)) {
        if (version.asar !== undefined && (!version.asar || version.nativePlatform || version.external ||
            (version.source !== 'preset' && version.source !== 'catalog') || !version.bundle ||
            !Number.isSafeInteger(version.asar.size) || version.asar.size < 16 || !/^[a-f0-9]{64}$/.test(version.asar.sha256))) {
          throw new Error('invalid archive record')
        }
        if (!version.nativePlatform) continue
        const stored = version as CliToolVersionRecord & { nativeCommand?: string }
        const name = stored.nativeCommand
        if (!name || !COMMAND_NAME_PATTERN.test(name) || name.includes('.') || stored.commands.length !== 0 ||
            stored.source !== 'catalog' || !stored.bundle || stored.external) throw new Error('native command')
        version.commands = [{ name, entry: `bin/${name}${version.nativePlatform.startsWith('win32-') ? '.exe' : ''}` }]
        delete stored.nativeCommand
      }
    }
    return state
  } catch {
    log.error('[CliTools] state.json is unreadable; refusing to reset it')
    throw new CliToolError('STATE_CORRUPT', 'state.json cannot be parsed')
  }
}

// Older builds run every managed command through Node. Give them no commands for native versions.
export function serializeState(state: CliToolState): string {
  return `${JSON.stringify(state, (_key, value) => {
    if (!value?.nativePlatform || !Array.isArray(value.commands)) return value
    return { ...value, nativeCommand: value.commands[0].name, commands: [] }
  }, 2)}\n`
}

export async function writeFileAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.tmp-${randomUUID()}`
  try {
    await fsp.writeFile(tmp, content, 'utf-8')
    await fsp.rename(tmp, file)
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

/** Mark an installed tree read-only (files 0444, dirs 0555 on POSIX; files only on Windows). */
export async function setTreeReadOnly(dir: string, readOnly: boolean, platform: NodeJS.Platform): Promise<void> {
  const fs = physicalFiles()
  const entries = await fs.readdir(dir, { withFileTypes: true })
  if (!readOnly && platform !== 'win32') await fs.chmod(dir, 0o755)
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      await setTreeReadOnly(path, readOnly, platform)
    } else if (entry.isFile()) {
      await fs.chmod(path, readOnly ? 0o444 : 0o644)
    }
  }
  if (readOnly && platform !== 'win32') await fsp.chmod(dir, 0o555)
}

/** Delete a tree whatever its modes: a copy cut short by a crash leaves read-only directories a plain delete cannot enter. */
export async function removeTree(dir: string, platform: NodeJS.Platform): Promise<void> {
  await setTreeReadOnly(dir, false, platform).catch(() => undefined)
  await physicalFiles().rm(dir, { recursive: true, force: true })
}

/** Whether `name` resolves through `pathValue` (Windows: with PATHEXT extensions). */
export function commandOnPath(
  name: string,
  pathValue: string,
  platform: NodeJS.Platform,
  ignoreDirs: string[] = []
): boolean {
  const delimiter = platform === 'win32' ? ';' : ':'
  const extensions = platform === 'win32' ? ['', '.com', '.exe', '.bat', '.cmd'] : ['']
  const dirs = pathValue.split(delimiter).filter(Boolean).slice(0, MAX_PATH_ENTRIES)
  for (const dir of dirs) {
    if (!isAbsolute(dir) || ignoreDirs.some(ignored => dir.startsWith(ignored))) continue
    for (const ext of extensions) {
      if (existsSync(join(dir, name + ext))) return true
    }
  }
  return false
}
