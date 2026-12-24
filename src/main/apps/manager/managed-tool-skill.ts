import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { SkillInstallationState } from '../../../shared/types/skills'
import {
  canonicalSkillPath, classifySkillSource, HALO_SKILL_MARK, moveSkillFiles, parseSkillMetadata, prepareSkillRemoval,
  readMarkedSkillPackage, skillFilePath, skillPackageDigest, skillPackageFromBytes, skillRevision, skillSearchRoots,
  validateSkillName, writeMarkedSkillPackage, writeSkillContent,
} from '../../services/skills'
import type { SkillPackage } from '../../services/skills'
import type { SkillSpec } from '../spec'
import type { AppManagerDeps } from './service'
import type { InstalledApp, ManagedToolSkillInput } from './types'

type ManagedState = SkillInstallationState & { managedTool: NonNullable<SkillInstallationState['managedTool']> }

/** Halo's working folder beside the skill folders, on the same file system, for staged packages and marks being written. */
const STAGING_FOLDER = '.halo-managed-tool-skills'

/**
 * Halo's mark in a tool skill folder. The folder is shared by every Halo
 * installation on the computer that has the tool: the mark says which
 * installations use it, what Halo last wrote there (`digest`, and `pending`
 * while a write is in progress) and which files that content depends on. A
 * folder without it, or whose files are not what it says, is the user's.
 * A skill package as read leaves the mark out.
 */
const MARKER = HALO_SKILL_MARK
const MARKER_MAX_BYTES = 64 * 1024
const GUIDE_STAMP_MAX_LENGTH = 128
/** Marks already reported as unreadable, so a broken one is logged once per process. */
const reportedMarks = new Set<string>()

interface SkillMarker {
  managedBy: 'halo'
  version: 1
  toolId: string
  digest: string
  pending?: string
  /** Identity of a verified guide left for another installation, not authority to mutate any file. */
  guideStamp?: string
  /** Fingerprint of the content apart from the paths it names; equal content is not rewritten. */
  contentKey: string
  /** Files the written content names (the writer's launchers). */
  dependsOn: string[]
  /** Each installation using the folder, with the files its own content would name. */
  users: Record<string, string[]>
}

/**
 * One record per tool and skill name in this installation; the shared folder
 * carries no installation id. A new name (the tool's command changed) is a new
 * record, and the earlier one makes way like a legacy folder.
 */
function recordId(toolId: string, name: string): string {
  return `managed-tool-skill:shared:${createHash('sha256').update(`${toolId}\u0000${name}`).digest('hex')}`
}

/** Whether an app id is the record of a tool skill, in this scheme or the earlier per-installation one. */
export function isManagedToolSkillRecordId(id: string): boolean {
  return /^managed-tool-skill:(?:shared:)?[a-f0-9]{64}$/.test(id)
}

function entryOf(path: string) {
  try { return lstatSync(path, { bigint: true }) }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
    throw error
  }
}

function directoryEntry(filePath: string) {
  return entryOf(dirname(filePath))
}

function directoryId(entry: NonNullable<ReturnType<typeof directoryEntry>>): string {
  return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`
}

function stagingFolder(filePath: string): string {
  return join(dirname(dirname(filePath)), STAGING_FOLDER)
}

function stagingPath(filePath: string, id: string): string {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid managed skill staging ID')
  return join(stagingFolder(filePath), id, 'SKILL.md')
}

/** Fingerprint of everything in a package except SKILL.md, which alone can be rewritten in place. */
function attachmentsDigest(pkg: Pick<SkillPackage, 'files' | 'assets'>): string {
  const files = { ...pkg.files }
  delete files['SKILL.md']
  return skillPackageDigest({ files, assets: pkg.assets })
}

/** The package in the folder Halo wrote, read only while that folder is the same one and unchanged meanwhile. */
function currentPackage(filePath: string, identity: string) {
  const entry = directoryEntry(filePath)
  if (!entry?.isDirectory() || directoryId(entry) !== identity) return undefined
  try {
    const { pkg, markBytes } = readMarkedSkillPackage(filePath)
    const latest = directoryEntry(filePath)
    if (!latest?.isDirectory() || directoryId(latest) !== identity || latest.ctimeNs !== entry.ctimeNs
      || latest.mtimeNs !== entry.mtimeNs) return undefined
    const digest = skillPackageDigest(pkg)
    return { revision: pkg.revision, digest, attachments: attachmentsDigest(pkg), markBytes, guide: pkg.files['SKILL.md'] }
  } catch (error) {
    console.warn('[SkillLifecycle] Managed CLI skill could not be verified', { code: (error as NodeJS.ErrnoException).code })
    return undefined
  }
}

function markerPath(filePath: string): string {
  return join(dirname(filePath), MARKER)
}

const isPathList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

/** A folder whose mark cannot be read counts as the user's; that is said once per mark and process. */
function unreadableMark(path: string, reason: string): undefined {
  if (!reportedMarks.has(path)) {
    reportedMarks.add(path)
    console.warn('[SkillLifecycle] Mark in a CLI skill folder is not readable; the folder counts as the user\'s', { path, reason })
  }
  return undefined
}

function readMarker(filePath: string, entry = entryOf(markerPath(filePath))): SkillMarker | undefined {
  const path = markerPath(filePath)
  if (!entry) return undefined
  if (!entry.isFile() || entry.size > BigInt(MARKER_MAX_BYTES)) return unreadableMark(path, 'not a small regular file')
  try {
    const value = JSON.parse(readFileSync(path, 'utf-8')) as SkillMarker
    if (value?.managedBy !== 'halo' || value.version !== 1 || typeof value.toolId !== 'string' || typeof value.digest !== 'string'
      || (value.pending !== undefined && typeof value.pending !== 'string') || typeof value.contentKey !== 'string'
      || !isPathList(value.dependsOn) || !value.users || typeof value.users !== 'object' || !Object.values(value.users).every(isPathList)) {
      return unreadableMark(path, 'unexpected content')
    }
    return value
  } catch (error) {
    return unreadableMark(path, (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error)))
  }
}

function serializeMarker(marker: SkillMarker, stamp: string): string {
  return `${JSON.stringify({ ...marker, guideStamp: stamp }, null, 2)}\n`
}

// The replacement guide has no file identity yet. Tight fits use the staged writer's exact check.
function markerFits(marker: SkillMarker, available: number): boolean {
  return Buffer.byteLength(serializeMarker(marker, '')) + GUIDE_STAMP_MAX_LENGTH <= Math.min(available, MARKER_MAX_BYTES)
}

function markerText(marker: SkillMarker, guide: NonNullable<ReturnType<typeof entryOf>>): string {
  const text = serializeMarker(marker, guideStamp(guide))
  if (Buffer.byteLength(text) > MARKER_MAX_BYTES) throw new Error('CLI skill mark exceeds 64 KiB')
  return text
}

/** What a mark says, independent of how its file is laid out. */
function markerKey(marker: SkillMarker): string {
  const users = Object.entries(marker.users).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify([marker.toolId, marker.digest, marker.pending ?? null, marker.contentKey, marker.dependsOn, users])
}

/**
 * Replaces the mark in one rename, so another installation never reads half
 * of it. The new mark is written in the staging folder first: a temporary
 * file left in the skill folder would make its files differ from the mark.
 */
function writeMarker(filePath: string, marker: SkillMarker, markBytes: number): void {
  const staging = stagingFolder(filePath)
  const path = markerPath(filePath)
  const guide = entryOf(filePath)
  if (!guide?.isFile()) throw new Error('Cannot mark a missing CLI skill')
  const text = markerText(marker, guide)
  if (Buffer.byteLength(text) > markBytes) throw new Error('CLI skill mark exceeds the remaining package limit')
  mkdirSync(staging, { recursive: true })
  const temporary = join(staging, `${randomUUID()}.mark`)
  try {
    writeFileSync(temporary, text, { encoding: 'utf-8', flag: 'wx', mode: 0o644 })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function withoutUsers({ users: _users, ...rest }: SkillMarker): Omit<SkillMarker, 'users'> {
  return rest
}

/** Installations whose own files are all gone (an uninstalled Halo) no longer count as users. */
function liveUsers(users: Record<string, string[]>): Record<string, string[]> {
  const live = Object.fromEntries(Object.entries(users).filter(([, paths]) => paths.length === 0 || paths.some(path => !!entryOf(path))))
  const gone = Object.keys(users).length - Object.keys(live).length
  if (gone > 0) console.log('[SkillLifecycle] Installations whose files are all gone no longer use a CLI skill folder', { gone })
  return live
}

/** The folder is Halo's for this tool: it carries the mark and its files are what the mark says Halo wrote. */
function sharedFolder(filePath: string, toolId: string) {
  const marker = readMarker(filePath)
  if (!marker || marker.toolId !== toolId) return undefined
  const entry = directoryEntry(filePath)
  if (!entry?.isDirectory()) return undefined
  const identity = directoryId(entry)
  const current = currentPackage(filePath, identity)
  if (!current || (current.digest !== marker.digest && current.digest !== marker.pending)) return undefined
  return { marker, current, identity }
}

// Discovery only. Mutations must always verify the current mark and the complete package.
const sharedGuides = new Map<string, { marker: string; guide?: string }>()
const MAX_SHARED_GUIDES = 256

/** Unregistered here, but still a generated guide in another installation's shared folder. */
export function isSharedToolSkill(filePath: string): boolean {
  try {
    const mark = entryOf(markerPath(filePath))
    if (!mark) return false
    const stamp = guideStamp(mark)
    let cached = sharedGuides.get(filePath)
    if (cached?.marker !== stamp) {
      const marker = readMarker(filePath, mark)
      if (!marker) return false
      const guide = Object.keys(marker.users).length && typeof marker.guideStamp === 'string' && marker.guideStamp.length <= GUIDE_STAMP_MAX_LENGTH
        ? marker.guideStamp : undefined
      cached = { marker: stamp, guide }
      if (!sharedGuides.has(filePath) && sharedGuides.size >= MAX_SHARED_GUIDES) sharedGuides.delete(sharedGuides.keys().next().value!)
      sharedGuides.set(filePath, cached)
    }
    if (!cached.guide) return false
    const entry = entryOf(filePath)
    return !!entry?.isFile() && cached.guide === guideStamp(entry)
  } catch (error) {
    unreadableMark(markerPath(filePath), (error as NodeJS.ErrnoException).code ?? 'cannot inspect shared guide')
    return false
  }
}

function guideStamp(entry: NonNullable<ReturnType<typeof entryOf>>): string {
  return `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`
}

function owns(state: SkillInstallationState, toolId: string): boolean {
  return !!state.owners?.some(owner => owner.kind === 'cli-tool' && owner.id === toolId)
}

/**
 * `installation` names this Halo installation in the shared folders' marks;
 * it is stable for one data folder and differs between installations.
 */
export function createManagedToolSkillLifecycle(store: AppManagerDeps['store'], trash: (path: string) => Promise<void>, installation: string) {
  const pending = new Map<string, Promise<unknown>>()
  /**
   * Ids of the records that manage a tool's skill: read from the table once
   * per process, then kept as this lifecycle creates records, so a restricted
   * turn on a computer without tool skills reads no skill rows at all.
   */
  let managedIds: Set<string> | null = null

  function knownManagedIds(): Set<string> {
    managedIds ??= new Set(store.listSkillRecords(null).filter(app => app.userOverrides.skill?.managedTool).map(app => app.id))
    return managedIds
  }

  function enqueue<T>(toolId: string, work: () => Promise<T>): Promise<T> {
    const previous = pending.get(toolId)
    const task = (previous ? previous.then(work, work) : work()).finally(() => {
      if (pending.get(toolId) === task) pending.delete(toolId)
    })
    pending.set(toolId, task)
    return task
  }

  /** Records whose skill Halo still manages for the tool, of any installation. */
  function ownedRecords(toolId: string): InstalledApp[] {
    return store.listSkillRecords(null).filter(app => {
      const state = stateOf(app, toolId)
      return !!state && owns(state, toolId)
    })
  }

  /**
   * Withdraw one managed skill. A folder other installations still use only
   * loses this installation's entry; otherwise the files go to the trash
   * unless the user changed them.
   */
  async function removeRecord(app: InstalledApp, toolId: string, rechecked = false): Promise<void> {
    let state = stateOf(app, toolId)
    if (!state || !owns(state, toolId)) return
    if (!state.managedTool.stagingId && !state.managedTool.removalId) {
      const shared = sharedFolder(state.filePath, toolId)
      if (shared) {
        const adopted = adoptShared(app, state, toolId)
        if (adopted && adopted !== state) {
          app = store.getById(app.id) ?? app
          state = adopted
        }
        const users = liveUsers(shared.marker.users)
        delete users[installation]
        if (Object.keys(users).length > 0 && !protectedReason(app, state, skillFilePath(null, app.spec.name))) {
          writeMarker(state.filePath, { ...shared.marker, users }, shared.current.markBytes)
          store.delete(app.id)
          managedIds?.delete(app.id)
          console.log('[SkillLifecycle] CLI skill left to the other installations that use it', { toolId, remaining: Object.keys(users).length })
          return
        }
      }
    }
    const expected = skillFilePath(null, app.spec.name)
    const reason = protectedReason(app, state, expected)
    if (reason) return relinquish(app, state, reason)
    if (state.managedTool.removalId) return finishRemoval(app, state)
    const { filePath, managedTool } = state
    const target = managedTool.stagingId && !directoryEntry(filePath) ? stagingPath(filePath, managedTool.stagingId) : filePath
    const current = currentPackage(target, managedTool.directoryId)
    if (!current || (current.digest !== managedTool.writtenDigest && current.digest !== managedTool.pendingDigest)) {
      // Another installation may have rewritten the folder meanwhile; it is still Halo's if it matches its mark.
      if (!rechecked && target === filePath && sharedFolder(filePath, toolId)) return removeRecord(store.getById(app.id) ?? app, toolId, true)
      return relinquish(app, state, 'files no longer match the package Halo wrote')
    }
    state = { ...state, managedTool: { ...managedTool, writtenDigest: current.digest,
      stagingId: undefined, pendingDigest: undefined, removalId: managedTool.stagingId && target !== filePath ? managedTool.stagingId : randomUUID(),
    } }
    commit(app, state)
    await finishRemoval(app, state)
  }

  /** The file Halo manages under `id` once nothing is in flight, or null. */
  function managedPath(id: string, toolId: string): string | null {
    const app = store.getById(id)
    const state = app && stateOf(app, toolId)
    if (!app || !state || !owns(state, toolId) || state.deleted || app.status !== 'active') return null
    const { stagingId, removalId } = state.managedTool
    return stagingId || removalId ? null : state.filePath
  }

  function commit(app: InstalledApp, state: ManagedState, change?: Partial<Pick<InstalledApp, 'status' | 'uninstalledAt' | 'spec'>>): void {
    store.updateSkillRecord({ ...app, ...change, userOverrides: { ...app.userOverrides, skill: state } })
  }

  function relinquish(app: InstalledApp, state: ManagedState, reason: string): void {
    const { toolId } = state.managedTool
    commit(app, {
      ...state, customized: true, managedTool: { ...state.managedTool, pendingDigest: undefined, stagingId: undefined, removalId: undefined },
      owners: state.owners?.filter(owner => owner.kind !== 'cli-tool' || owner.id !== toolId),
    })
    console.warn('[SkillLifecycle] Preserved CLI skill and dropped tool ownership', { toolId, reason })
  }

  function stateOf(app: InstalledApp, toolId: string): ManagedState | undefined {
    const state = app.userOverrides.skill
    return app.spec.type === 'skill' && state?.managedTool?.toolId === toolId ? state as ManagedState : undefined
  }

  /**
   * Lets this record manage the folder at its path when the folder is exactly
   * what Halo wrote for the tool (its files equal its mark). The record then
   * takes what another installation wrote as its baseline, joins a folder
   * another installation published while its own install waited, or takes
   * back a folder it gave up, as an older Halo that does not know the mark
   * does. A folder the user edited no longer equals its mark and is never
   * taken; neither is one the user deleted here, moved, shares with another
   * owner or has a personal namesake of. Returns the state to go on with, or
   * undefined when the folder cannot be taken. Runs only during a sync.
   */
  function adoptShared(app: InstalledApp, state: ManagedState, toolId: string): ManagedState | undefined {
    const { managedTool } = state
    if (managedTool.removalId) return undefined
    if (!managedTool.stagingId && (state.deleted || state.digest !== managedTool.writtenDigest)) return undefined
    if (app.spaceId !== null || resolve(state.filePath) !== resolve(skillFilePath(null, app.spec.name))) return undefined
    if (state.owners?.some(owner => owner.kind !== 'cli-tool' || owner.id !== toolId)) return undefined
    const shared = sharedFolder(state.filePath, toolId)
    if (!shared) return undefined
    const taken = owns(state, toolId) && !state.customized
    if (taken && !managedTool.stagingId && !managedTool.pendingDigest && managedTool.directoryId === shared.identity
      && managedTool.writtenDigest === shared.current.digest) return state
    const next: ManagedState = {
      ...state, customized: false, deleted: false, digest: shared.current.digest,
      owners: [{ kind: 'cli-tool', id: toolId, name: app.spec.display_name ?? toolId }],
      managedTool: { ...managedTool, directoryId: shared.identity, writtenDigest: shared.current.digest, pendingDigest: undefined, stagingId: undefined },
    }
    if (hasPersonalNamesake(app.spec.name, next)) return undefined
    commit(app, next, app.status === 'uninstalled' ? { status: 'active', uninstalledAt: undefined } : undefined)
    if (managedTool.stagingId) dropStaged(state.filePath, managedTool.stagingId, toolId)
    if (!taken || managedTool.stagingId) {
      console.log('[SkillLifecycle] Managing the shared CLI skill folder; its files are what Halo wrote', {
        toolId, name: app.spec.name, joined: !!managedTool.stagingId,
      })
    }
    return next
  }

  /** Removes this installation's unpublished copy of a skill once it uses the folder another installation published. */
  function dropStaged(filePath: string, stagingId: string, toolId: string): void {
    try {
      rmSync(dirname(stagingPath(filePath, stagingId)), { recursive: true, force: true })
    } catch (error) {
      console.warn('[SkillLifecycle] An unpublished CLI skill copy could not be removed from the staging folder', {
        toolId, code: (error as NodeJS.ErrnoException).code,
      })
    }
  }

  /** Records this installation in the folder's mark, and what it wrote when it wrote; an unchanged mark is left as it is. */
  function register(filePath: string, marker: SkillMarker | undefined, base: Omit<SkillMarker, 'users'>, dependsOn: string[], markBytes: number): void {
    const users = liveUsers(marker?.users ?? {})
    users[installation] = dependsOn
    const next = { ...base, users }
    if (marker?.guideStamp && markerKey(marker) === markerKey(next)) return
    writeMarker(filePath, next, markBytes)
  }

  // Replaying this installation's snapshot could undo another installation's newer guide.
  function repairGuideMark(app: InstalledApp, state: ManagedState): void {
    const { toolId } = state.managedTool
    try {
      const shared = sharedFolder(state.filePath, toolId)
      if (!shared || shared.marker.guideStamp || !Object.hasOwn(shared.marker.users, installation)) return
      const verified = { ...state, managedTool: { ...state.managedTool, directoryId: shared.identity } }
      if (protectedReason(app, verified, skillFilePath(null, app.spec.name))) return
      writeMarker(state.filePath, shared.marker, shared.current.markBytes)
    } catch (error) {
      console.warn('[SkillLifecycle] Could not repair a shared CLI guide mark; will retry at next sync', { toolId, error })
    }
  }

  function hasPersonalNamesake(name: string, state: ManagedState): boolean {
    const managedPath = canonicalSkillPath(state.filePath)
    const entry = directoryEntry(state.filePath)
    const ownsDirectory = entry?.isDirectory() && directoryId(entry) === state.managedTool.directoryId
    const candidates = new Set<string>()
    for (const { path } of skillSearchRoots(null)) {
      for (const candidate of [join(path, name, 'SKILL.md'), join(path, `${name}.md`)]) {
        if (!entryOf(candidate)) continue
        const canonical = canonicalSkillPath(candidate)
        if (!ownsDirectory || canonical !== managedPath) candidates.add(canonical)
      }
    }
    if (!candidates.size) return false
    for (const other of store.listSkillRecords(null)) {
      const skill = other.userOverrides.skill
      if (other.spec.type === 'skill' && classifySkillSource(other.spec) !== 'personal'
        && other.status !== 'uninstalled' && skill?.filePath && !skill.deleted && skill.filePath !== state.filePath) {
        candidates.delete(canonicalSkillPath(skill.filePath))
      }
    }
    return candidates.size > 0
  }

  function protectedReason(app: InstalledApp, state: ManagedState, expected: string): string | undefined {
    if (app.spaceId !== null || resolve(state.filePath) !== resolve(expected)) return 'skill moved or renamed'
    if (state.owners?.length !== 1) return 'skill is shared with another owner'
    // A withdrawn record owns only its staged copy. Another installation may now own the visible folder.
    let visible = state
    if (state.deleted && state.managedTool.removalId && app.status === 'uninstalled' && directoryEntry(expected)) {
      const shared = sharedFolder(expected, state.managedTool.toolId)
      if (shared && Object.keys(shared.marker.users).some(id => id !== installation)) {
        visible = { ...state, managedTool: { ...state.managedTool, directoryId: shared.identity } }
      }
    }
    if (hasPersonalNamesake(app.spec.name, visible)) return 'a personal skill has the same name'
    if (!state.managedTool.stagingId && !state.managedTool.removalId && state.digest !== state.managedTool.writtenDigest) {
      return 'skill metadata no longer matches the managed baseline'
    }
    if (state.customized || (!state.managedTool.stagingId && !state.managedTool.removalId && (state.deleted || app.status === 'uninstalled'))) {
      return 'skill was customized or removed'
    }
  }

  function finishInstall(app: InstalledApp, state: ManagedState): boolean {
    const { stagingId, directoryId, writtenDigest } = state.managedTool
    if (!stagingId) return true
    // Another installation published the shared folder first: this one uses it instead of its own copy.
    if (directoryEntry(state.filePath) && adoptShared(app, state, state.managedTool.toolId)) return true
    if (hasPersonalNamesake(app.spec.name, state)) {
      relinquish(app, state, 'a personal skill has the same name')
      return false
    }
    const filePath = state.filePath
    const staged = stagingPath(filePath, stagingId)
    if (!directoryEntry(filePath)) {
      const candidate = currentPackage(staged, directoryId)
      if (candidate?.digest !== writtenDigest) {
        relinquish(app, state, 'staged install could not be proven')
        return false
      }
      moveSkillFiles(staged, filePath, candidate.revision)
    }
    if (currentPackage(filePath, directoryId)?.digest !== writtenDigest) {
      relinquish(app, state, 'install destination contains another skill')
      return false
    }
    commit(app, { ...state, deleted: false, managedTool: { ...state.managedTool, stagingId: undefined } },
      { status: 'active', uninstalledAt: undefined })
    return true
  }

  async function finishRemoval(app: InstalledApp, state: ManagedState): Promise<void> {
    const { removalId, directoryId, writtenDigest } = state.managedTool
    const filePath = state.filePath
    const staged = stagingPath(filePath, removalId!)
    const existing = currentPackage(filePath, directoryId)
    if (existing?.digest === writtenDigest && !directoryEntry(staged)) moveSkillFiles(filePath, staged, existing.revision)
    const candidate = currentPackage(staged, directoryId)
    if (candidate?.digest === writtenDigest) {
      // Withdrawal has succeeded. The journal now owns only the isolated copy.
      if (!state.deleted || app.status !== 'uninstalled') {
        commit(app, { ...state, deleted: true }, { status: 'uninstalled', uninstalledAt: Date.now() })
      }
      const target = prepareSkillRemoval(staged, candidate.revision)
      try {
        await trash(target)
      } catch (error) {
        console.warn('[SkillLifecycle] Withdrawn CLI skill kept in staging because trash is unavailable', {
          toolId: state.managedTool.toolId, message: error instanceof Error ? error.message : String(error),
        })
        return
      }
    } else if (directoryEntry(staged) || directoryEntry(filePath)) {
      relinquish(app, state, 'removal destination or source changed')
      return
    }
    const latest = store.getById(app.id)
    const latestState = latest && stateOf(latest, state.managedTool.toolId)
    if (latest && latestState && latestState.managedTool.removalId === removalId) {
      if (latestState.owners?.length === 1 && owns(latestState, state.managedTool.toolId)) store.delete(app.id)
      else relinquish(latest, latestState, 'ownership changed during removal')
    }
  }

  /**
   * Replaces the folder when files beside SKILL.md change: the new package,
   * mark included, is staged, takes the old folder's place, and the old
   * folder (checked to be what Halo wrote just before) goes to the trash.
   * Returns the new folder's identity.
   */
  async function replaceFolder(filePath: string, toolId: string, replacement: string): Promise<string> {
    const previous = stagingPath(filePath, randomUUID())
    moveSkillFiles(filePath, previous, skillRevision(filePath))
    try {
      moveSkillFiles(replacement, filePath, skillRevision(replacement))
    } catch (error) {
      moveSkillFiles(previous, filePath, skillRevision(previous))
      throw error
    }
    const entry = directoryEntry(filePath)
    if (!entry?.isDirectory()) throw new Error('Managed CLI skill folder could not be verified after replacing it')
    try {
      await trash(prepareSkillRemoval(previous, skillRevision(previous)))
    } catch (error) {
      console.warn('[SkillLifecycle] The previous CLI skill folder could not be moved to the trash; it stays in the staging folder', {
        toolId, message: error instanceof Error ? error.message : String(error),
      })
    }
    return directoryId(entry)
  }

  function create(
    id: string, spec: SkillSpec, toolId: string, installId: string, filePath: string,
    pkg: Pick<SkillPackage, 'files' | 'assets'>, digest: string, mark: Omit<SkillMarker, 'users'>, dependsOn: string[],
  ): 'created' | 'adopted' | 'kept' {
    const ownerName = spec.display_name ?? toolId
    const ownFolder = join(dirname(dirname(filePath)), spec.name)
    const shared = sharedFolder(filePath, toolId)
    const occupied = skillSearchRoots(null).some(({ path }) => {
      const folder = join(path, spec.name)
      return (!!entryOf(folder) && !(shared && resolve(folder) === resolve(ownFolder))) || !!entryOf(join(path, `${spec.name}.md`))
    })
    if (occupied || store.getBySpecAndSpace(spec.name, null)) {
      console.warn('[SkillLifecycle] A skill of the same name that Halo does not manage is kept; the CLI skill is not installed', { toolId, name: spec.name })
      return 'kept'
    }
    if (shared) {
      // Another installation (or this one before its data folder was reset) wrote it: use it as it is.
      const state: ManagedState = {
        version: 1, filePath, deleted: false, digest: shared.current.digest,
        owners: [{ kind: 'cli-tool', id: toolId, name: ownerName }],
        managedTool: { toolId, installId, directoryId: shared.identity, writtenDigest: shared.current.digest },
      }
      const app: InstalledApp = {
        id, specId: id, spec, spaceId: null, status: 'active', installedAt: Date.now(),
        userConfig: {}, userOverrides: { skill: state }, permissions: { granted: [], denied: [] },
        upgradeStrategy: 'manual', knowledgeSeeded: false,
      }
      store.insert(app)
      managedIds?.add(app.id)
      console.log('[SkillLifecycle] Using the CLI skill folder another Halo installation wrote', { toolId, name: spec.name })
      return 'adopted'
    }
    const stagingId = randomUUID()
    const staged = stagingPath(filePath, stagingId)
    writeMarkedSkillPackage(staged, pkg, guide => markerText({ ...mark, users: { [installation]: dependsOn } }, guide))
    const entry = directoryEntry(staged)
    if (!entry?.isDirectory()) throw new Error('Managed CLI skill staging directory could not be verified')
    const state: ManagedState = {
      version: 1, filePath, deleted: true, digest,
      owners: [{ kind: 'cli-tool', id: toolId, name: ownerName }],
      managedTool: { toolId, installId, directoryId: directoryId(entry), writtenDigest: digest, stagingId },
    }
    const app: InstalledApp = {
      id, specId: id, spec, spaceId: null, status: 'uninstalled', installedAt: Date.now(),
      userConfig: {}, userOverrides: { skill: state }, permissions: { granted: [], denied: [] },
      upgradeStrategy: 'manual', knowledgeSeeded: false,
    }
    // Commit provenance before publication; the staging directory keeps its identity across the rename.
    try {
      store.insert(app)
      managedIds?.add(app.id)
    } catch (error) {
      console.warn('[SkillLifecycle] Preserved unpublished CLI skill after record failure', { toolId })
      throw error
    }
    if (!finishInstall(app, state)) return 'kept'
    // A folder another installation published meanwhile is used like one found already there.
    return store.getById(id)?.userOverrides.skill?.managedTool?.directoryId === state.managedTool.directoryId ? 'created' : 'adopted'
  }

  async function reconcile(input: ManagedToolSkillInput): Promise<void> {
    const { toolId, installId, description, body } = input
    const name = validateSkillName(input.name)
    const id = recordId(toolId, name)
    const filePath = skillFilePath(null, name)
    const content = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}`
    if (!toolId.trim() || !installId.trim() || !description.trim() || parseSkillMetadata(content, name).error ||
      input.attachments?.some(file => file.path === 'SKILL.md' || file.path === MARKER)) {
      throw new Error('Invalid managed CLI skill input')
    }
    const pkg = skillPackageFromBytes([
      ['SKILL.md', Buffer.from(content, 'utf-8')],
      ...(input.attachments ?? []).map(file => [file.path, file.bytes] as [string, Uint8Array]),
    ])
    const displayName = input.displayName?.trim() || undefined
    const spec: SkillSpec = {
      type: 'skill', name, ...(displayName ? { display_name: displayName } : {}), description, version: '1', spec_version: '1',
      store: { install_source: 'store', registry_id: id, tags: [] }, skill_files: { 'SKILL.md': content },
    }
    const digest = skillPackageDigest(pkg)
    const dependsOn = [...(input.dependsOn ?? [])]
    const mark = { managedBy: 'halo' as const, version: 1 as const, toolId, digest, contentKey: input.contentKey ?? digest, dependsOn }
    if (await update(id, spec, toolId, installId, filePath, content, pkg, digest, mark)) {
      // The legacy per-installation folders make way once the shared one is in place.
      for (const earlier of ownedRecords(toolId)) {
        if (earlier.id !== id) await removeRecord(earlier, toolId)
      }
    }
  }

  /** Brings the shared folder to this installation's content; true once Halo manages it for this installation. */
  async function update(
    id: string, spec: SkillSpec, toolId: string, installId: string, filePath: string, content: string,
    pkg: Pick<SkillPackage, 'files' | 'assets'>, digest: string, mark: Omit<SkillMarker, 'users'>,
  ): Promise<boolean> {
    let app = store.getById(id)
    if (!app) {
      const result = create(id, spec, toolId, installId, filePath, pkg, digest, mark, mark.dependsOn)
      if (result !== 'adopted') return result === 'created'
      app = store.getById(id)!
    }
    let state = stateOf(app, toolId)
    if (!state) return false
    const adopted = adoptShared(app, state, toolId)
    if (adopted && adopted !== state) {
      app = store.getById(id)!
      state = adopted
    }
    if (!owns(state, toolId)) return false
    if (state.managedTool.installId !== installId) {
      state = { ...state, managedTool: { ...state.managedTool, installId } }
      commit(app, state)
    }
    const reason = protectedReason(app, state, filePath)
    if (reason) {
      relinquish(app, state, reason)
      return false
    }
    if (state.managedTool.removalId) {
      const { removalId, directoryId, writtenDigest } = state.managedTool
      const staged = stagingPath(filePath, removalId)
      if (!directoryEntry(filePath) && digest === writtenDigest && currentPackage(staged, directoryId)?.digest === digest) {
        state = { ...state, managedTool: { ...state.managedTool, stagingId: removalId, removalId: undefined } }
        commit(app, state, { spec })
        app = store.getById(id)!
      } else {
        await finishRemoval(app, state)
        const remaining = store.getById(id)
        if (remaining) {
          const retired = stateOf(remaining, toolId)
          if (!retired?.deleted || retired.managedTool.removalId !== removalId || !owns(retired, toolId)
            || remaining.status !== 'uninstalled' || protectedReason(remaining, retired, filePath)) return false
          // As with a replaced package, a failed trash operation must not prevent publishing its successor.
          store.delete(id)
          managedIds?.delete(id)
        }
        return update(id, spec, toolId, installId, filePath, content, pkg, digest, mark)
      }
    }
    if (state.managedTool.stagingId) {
      if (!finishInstall(app, state)) return false
      app = store.getById(id)!
      state = stateOf(app, toolId)!
    }
    const matches = (found: ReturnType<typeof currentPackage>, at: ManagedState) =>
      !!found && (found.digest === at.managedTool.writtenDigest || found.digest === at.managedTool.pendingDigest)
    let current = currentPackage(filePath, state.managedTool.directoryId)
    if (!matches(current, state)) {
      // Another installation may have rewritten the folder while it was read; it is still Halo's if it matches its mark.
      const rechecked = adoptShared(app, state, toolId)
      if (rechecked) {
        if (rechecked !== state) app = store.getById(id)!
        state = rechecked
        current = currentPackage(filePath, state.managedTool.directoryId)
      }
    }
    if (!current || !matches(current, state)) {
      relinquish(app, state, 'files no longer match the package Halo wrote')
      return false
    }
    // An independent pause belongs to the user unless the files still belong to the tool.
    if (app.status === 'paused') {
      commit(app, state, { status: 'active' })
      app = store.getById(id)!
      console.log('[SkillLifecycle] Resumed a CLI skill paused on its own; its tool turns it on and off', { toolId })
    }
    const { managedTool } = state
    const marker = readMarker(filePath)
    // Content another installation wrote equal to ours, naming files that exist, stays as it is.
    const sameContent = !!marker && marker.contentKey === mark.contentKey && marker.dependsOn.every(path => !!entryOf(path))
    let written = current.digest
    if (current.digest !== digest && !sameContent) {
      if (current.digest === managedTool.pendingDigest) {
        state = { ...state, digest: current.digest, managedTool: { ...managedTool, writtenDigest: current.digest, pendingDigest: undefined } }
      }
      const users = liveUsers(marker?.users ?? {})
      const finalMark = { ...mark, users: { ...users, [installation]: mark.dependsOn } }
      const interim = {
        ...(marker ?? { ...mark, digest: current.digest }), pending: digest,
        users: { ...users, [installation]: marker?.users[installation] ?? mark.dependsOn },
      }
      const finalRoom = current.markBytes + Buffer.byteLength(current.guide) - Buffer.byteLength(content)
      // The interim mark must fit alongside both the old and the new guide.
      const inPlace = current.attachments === attachmentsDigest(pkg)
        && markerFits(interim, Math.min(current.markBytes, finalRoom)) && markerFits(finalMark, finalRoom)
      const replacement = inPlace ? undefined : stagingPath(filePath, randomUUID())
      if (replacement) writeMarkedSkillPackage(replacement, pkg, guide => markerText(finalMark, guide))
      state = { ...state, managedTool: { ...state.managedTool, pendingDigest: digest } }
      commit(app, state)
      if (replacement) {
        const directoryId = await replaceFolder(filePath, toolId, replacement)
        state = { ...state, managedTool: { ...state.managedTool, directoryId } }
      } else {
        writeMarker(filePath, interim, current.markBytes)
        const previous = readMarkedSkillPackage(filePath)
        writeSkillContent(filePath, content, previous.pkg.revision)
        register(filePath, readMarker(filePath), mark, mark.dependsOn, finalRoom)
      }
      written = digest
    } else {
      // The content is what Halo wrote (checked above); an unfinished write's mark is completed here. Exactly this
      // installation's content takes its own mark, naming the files it depends on now (its runtime may have moved).
      const ownContent = current.digest === digest || !marker
      register(filePath, marker, ownContent ? { ...mark, digest: current.digest } : { ...withoutUsers(marker), digest: current.digest, pending: undefined },
        mark.dependsOn, current.markBytes)
    }
    if (state.managedTool.pendingDigest !== undefined || state.managedTool.writtenDigest !== written || state.digest !== written) {
      commit(app, { ...state, digest: written, managedTool: { ...state.managedTool, writtenDigest: written, pendingDigest: undefined } }, { spec })
    } else if (app.spec.display_name !== spec.display_name) {
      // Only what people see changed (a renamed tool, or a skill written before tools named theirs).
      const owners = state.owners?.map(owner => owner.kind === 'cli-tool' && owner.id === toolId ? { ...owner, name: spec.display_name ?? toolId } : owner)
      commit(app, { ...state, owners }, { spec })
    }
    return true
  }

  return {

    reconcileManagedToolSkill(input: ManagedToolSkillInput): Promise<string | null> {
      return enqueue(input.toolId, async () => {
        await reconcile(input)
        return managedPath(recordId(input.toolId, validateSkillName(input.name)), input.toolId)
      })
    },

    removeManagedToolSkill(toolId: string): Promise<void> {
      return enqueue(toolId, async () => {
        for (const app of ownedRecords(toolId)) await removeRecord(app, toolId)
      })
    },

    /**
     * Folders of the tool skills Halo installed and still manages, whose files
     * are exactly what it wrote. Nothing in flight, customized or moved counts.
     */
    listManagedToolSkillFolders(include?: (toolId: string) => boolean): string[] {
      const folders: string[] = []
      const ids = knownManagedIds()
      for (const id of [...ids]) {
        const app = store.getById(id)
        if (!app) {
          ids.delete(id)
          continue
        }
        const state = app.userOverrides.skill
        const toolId = state?.managedTool?.toolId
        if (!toolId || app.spec.type !== 'skill' || app.status !== 'active' || pending.has(toolId)) continue
        if (include && !include(toolId)) continue
        const managed = stateOf(app, toolId)
        if (!managed || !owns(managed, toolId) || managed.deleted || managed.customized) continue
        const { stagingId, removalId, directoryId, writtenDigest } = managed.managedTool
        if (stagingId || removalId || managed.digest !== writtenDigest) continue
        if (currentPackage(managed.filePath, directoryId)?.digest !== writtenDigest && !sharedFolder(managed.filePath, toolId)) continue
        // Both spellings, so a folder reached through a linked home directory still matches.
        folders.push(dirname(managed.filePath), dirname(canonicalSkillPath(managed.filePath)))
      }
      return [...new Set(folders)]
    },

    /**
     * Reconcile older marks without a guide identity and shared guides whose
     * launchers disappeared. Reads only the managed folders.
     */
    listStaleToolSkills(): string[] {
      // Runs at every start: without tool skills the skill table is not read.
      if (!managedIds && store.listManagedToolSkillIds().length === 0) return []
      const stale = new Set<string>()
      for (const id of knownManagedIds()) {
        const app = store.getById(id)
        const toolId = app?.userOverrides.skill?.managedTool?.toolId
        const managed = app && toolId ? stateOf(app, toolId) : undefined
        if (!app || !toolId || !managed || !owns(managed, toolId) || managed.deleted || managed.customized || pending.has(toolId)) continue
        if (managed.managedTool.stagingId || managed.managedTool.removalId) continue
        const marker = readMarker(managed.filePath)
        if (marker?.toolId !== toolId) continue
        if (marker.dependsOn.some(path => !entryOf(path))) {
          if (sharedFolder(managed.filePath, toolId)) stale.add(toolId)
        } else if (!marker.guideStamp && Object.hasOwn(marker.users, installation)) {
          repairGuideMark(app, managed)
        }
      }
      if (stale.size) console.log('[SkillLifecycle] CLI skills need updated launcher paths', { tools: [...stale] })
      return [...stale]
    },
  }
}
