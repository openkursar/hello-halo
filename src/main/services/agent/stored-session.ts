/**
 * Removing a session the engine stored on disk, and carrying a working
 * directory's stored sessions over to the directory a space moved to.
 *
 * The default engine keeps each session under `<config dir>/projects/<project dir>/`:
 * `<session id>.jsonl`, and a `<session id>/` folder for its sub-agents and
 * large tool results. The project dir is the working directory, resolved and
 * NFC-normalized, with every non-alphanumeric character turned into '-'; past
 * 200 characters it is cut and a hash of the full path appended, so a long one
 * is found by that prefix.
 *
 * The Halo SDK uses the same config directory and layout (its project dir is
 * the path as given, which is tried too). Codex and dsh store sessions elsewhere
 * and are not covered.
 */

import { randomUUID } from 'crypto'
import { existsSync, readdirSync, realpathSync, rmSync } from 'fs'
import { copyFile, cp, link, mkdir, readdir, rename, rm, stat, utimes } from 'fs/promises'
import { join } from 'path'
import { resolveClaudeConfigDir } from '../../foundation/config.service'
import { whileCopyingHistory } from './conversation-history'

const PROJECT_DIR_MAX_LENGTH = 200

/** Session ids name files below the project dir; anything else is refused. */
const SESSION_ID = /^[A-Za-z0-9_-]+$/

/**
 * Delete what the engine stored for `sessionId` when it ran in `workDir`, so a
 * session that will never be resumed stops taking disk. Missing files are fine.
 */
export function deleteStoredSession(workDir: string, sessionId: string, configDir = resolveClaudeConfigDir()): void {
  if (!workDir || !SESSION_ID.test(sessionId)) return
  const projects = join(configDir, 'projects')
  for (const dir of projectDirs(projects, workDir)) {
    rmSync(join(projects, dir, `${sessionId}.jsonl`), { force: true })
    rmSync(join(projects, dir, sessionId), { recursive: true, force: true })
  }
}

/** The project folders a session run in `workDir` may have been stored under. */
function projectDirs(projects: string, workDir: string): Set<string> {
  const paths = [workDir]
  try {
    paths.push(realpathSync(workDir))
  } catch {
    // Gone: the path as given is all there is to go on.
  }
  const names = new Set(paths.flatMap(path => [path, path.normalize('NFC')]).map(path => path.replace(/[^a-zA-Z0-9]/g, '-')))
  const dirs = new Set<string>()
  let listing: string[] | undefined
  for (const name of names) {
    if (name.length <= PROJECT_DIR_MAX_LENGTH) {
      dirs.add(name)
      continue
    }
    // Matched against what exists: uncut, a long name may exceed what the
    // filesystem accepts as a name at all.
    listing ??= existsSync(projects) ? readdirSync(projects) : []
    const prefix = `${name.slice(0, PROJECT_DIR_MAX_LENGTH)}-`
    for (const entry of listing) if (entry === name || entry.startsWith(prefix)) dirs.add(entry)
  }
  return dirs
}

/**
 * Carry one transcript into the active engine's path convention. CC canonicalizes
 * cwd; Halo uses the supplied cwd, so a symlink alone changes the lookup directory.
 * A newer alias in the same store wins; legacy stores never replace existing history.
 */
export async function prepareStoredSession(options: {
  workDir: string
  sessionId: string
  configDir: string
  legacyConfigDirs?: string[]
  engine: 'halo' | 'anthropic'
  requireCurrentFile?: boolean
}): Promise<boolean> {
  const { workDir, sessionId, configDir, legacyConfigDirs = [], engine } = options
  if (!SESSION_ID.test(sessionId)) {
    console.warn('[Agent] Session history migration refused an invalid session identifier')
    return false
  }
  let canonical = workDir
  try { canonical = realpathSync(workDir).normalize('NFC') } catch { /* The working-directory guard reports a missing folder. */ }
  const targetDir = join(configDir, 'projects', engine === 'halo' ? workDir.replace(/[^a-zA-Z0-9]/g, '-') : projectDirName(canonical))
  const target = join(targetDir, `${sessionId}.jsonl`)
  const targetExists = existsSync(target)
  if (options.requireCurrentFile) return targetExists
  const targetTime = targetExists ? await mtimeOf(target) : -Infinity
  for (const root of new Set([configDir, ...legacyConfigDirs])) {
    if (root !== configDir && targetExists) return true
    const projects = join(root, 'projects')
    const candidates = await Promise.all([...projectDirs(projects, workDir)].map(async directory => ({
      directory, time: await mtimeOf(join(projects, directory, `${sessionId}.jsonl`)),
    })))
    candidates.sort((left, right) => right.time - left.time)
    for (const { directory, time } of candidates) {
      const sourceDir = join(projects, directory)
      const source = join(sourceDir, `${sessionId}.jsonl`)
      if (source === target || !Number.isFinite(time) || (targetExists && time <= targetTime)) continue
      const staged = `${target}.${randomUUID()}.tmp`
      try {
        await mkdir(targetDir, { recursive: true })
        const sidecar = join(sourceDir, sessionId)
        if (existsSync(sidecar)) await cp(sidecar, join(targetDir, sessionId), { recursive: true, force: false, errorOnExist: false })
        await copyFile(source, staged)
        if (targetExists) await rename(staged, target)
        else {
          // A hard link publishes the complete copy without replacing a racing writer.
          try { await link(staged, target) }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        }
        console.log(`[Agent] Session history prepared session=${sessionId} engine=${engine}`)
        return true
      } catch (error) {
        console.error(`[Agent] Session history migration failed session=${sessionId} engine=${engine}:`, error)
        return false
      } finally {
        await rm(staged, { force: true }).catch(error => console.warn(`[Agent] Session migration staging cleanup failed session=${sessionId}:`, error))
      }
    }
  }
  return targetExists
}

/**
 * Make the sessions stored while running in `fromWorkDir` resumable from
 * `toWorkDir`, which a space's working directory was just changed to: the
 * engine looks a session up under the project dir of the directory it runs
 * in, so every conversation would otherwise start afresh. Copies, never moves
 * (another space may still run in the old directory). A session file already
 * there is replaced only by a newer one — after a change back and forth, the
 * conversation resumes from where it last ran — and session folders are
 * merged. A copy carries the time it was made, so it counts as newer than its
 * source until the source is written again. `toWorkDir` must exist.
 *
 * `sessionIds` limits an app move to its own transcripts and exact sidecar
 * directories. It publishes both engine path conventions and preserves source
 * timestamps; omitted preserves the whole-workspace carry-over behavior.
 * @returns how many session files were copied
 */
export async function copyStoredSessions(
  fromWorkDir: string,
  toWorkDir: string,
  configDir = resolveClaudeConfigDir(),
  sessionIds?: ReadonlySet<string>,
): Promise<number> {
  return whileCopyingHistory(() => copyProjectHistory(fromWorkDir, toWorkDir, configDir, sessionIds))
}

async function copyProjectHistory(fromWorkDir: string, toWorkDir: string, configDir: string, sessionIds?: ReadonlySet<string>): Promise<number> {
  if (sessionIds) {
    for (const id of sessionIds) {
      if (!SESSION_ID.test(id)) throw new Error('Stored session copy refused an invalid session identifier')
    }
    if (sessionIds.size === 0) return 0
  }
  const projects = join(configDir, 'projects')
  const targets = new Set([join(projects, projectDirName(realpathSync(toWorkDir).normalize('NFC')))])
  if (sessionIds) targets.add(join(projects, toWorkDir.replace(/[^a-zA-Z0-9]/g, '-')))
  let copied = 0
  for (const dir of projectDirs(projects, fromWorkDir)) {
    const source = join(projects, dir)
    if (!existsSync(source)) continue
    const entries = await readdir(source, { withFileTypes: true })
    // Publish journals only after their referenced media and collaborator directories.
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()))
    for (const target of targets) {
      if (source === target) continue
      await mkdir(target, { recursive: true })
      for (const entry of entries) {
        if (sessionIds && !(entry.isDirectory() ? sessionIds.has(entry.name)
          : entry.isFile() && entry.name.endsWith('.jsonl') && sessionIds.has(entry.name.slice(0, -6)))) continue
        const from = join(source, entry.name)
        const to = join(target, entry.name)
        if (entry.isDirectory()) {
          await cp(from, to, { recursive: true, force: false, errorOnExist: false, preserveTimestamps: Boolean(sessionIds) })
        } else if (entry.isFile() && (await mtimeOf(to)) < (await stat(from)).mtimeMs) {
          await replaceWithCopy(from, to, Boolean(sessionIds))
          copied += 1
        }
      }
    }
  }
  return copied
}

/**
 * Copied beside `to` and renamed over it: a copy cut short (a full disk) never
 * leaves a truncated session that, being newer, no later copy would replace.
 */
async function replaceWithCopy(from: string, to: string, preserveTimestamps = false): Promise<void> {
  const staged = `${to}.${randomUUID()}.tmp`
  try {
    const times = preserveTimestamps ? await stat(from) : undefined
    await copyFile(from, staged)
    if (times) await utimes(staged, times.atime, times.mtime)
    await rename(staged, to)
  } catch (error) {
    await rm(staged, { force: true })
    throw error
  }
}

async function mtimeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs
  } catch {
    return -Infinity
  }
}

/**
 * The engine's own name for the project dir of `path` (already resolved and
 * NFC-normalized): past the length limit, the 31-multiplier string hash it
 * uses when running on Node, not Bun. Exported for its test, which pins it to
 * the engine's output.
 */
export function projectDirName(path: string): string {
  const name = path.replace(/[^a-zA-Z0-9]/g, '-')
  if (name.length <= PROJECT_DIR_MAX_LENGTH) return name
  let hash = 0
  for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0
  return `${name.slice(0, PROJECT_DIR_MAX_LENGTH)}-${Math.abs(hash).toString(36)}`
}
