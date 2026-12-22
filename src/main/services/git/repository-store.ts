import { randomUUID } from 'crypto'
import { lstat, mkdir, open, rename, unlink } from 'fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { getSpace, getSpaceDir } from '../space.service'
import { GitError } from './errors'

const MAX_ROOTS = 320
const MAX_FILE_BYTES = 1024 * 1024
const MAX_PENDING_FILES = 32
const MAX_PENDING_WRITES = 128

export interface RepositoryRecords {
  roots: string[]
  manualRoots: string[]
  dismissedRoots?: string[]
}

interface RepositoryFile extends RepositoryRecords {
  version: 4
  workingDir: string
}

// Only pending writes are resident; each file's queue disappears when idle.
const writes = new Map<string, Promise<boolean>>()
let pendingWrites = 0

function storeFile(spaceId: string): string {
  const space = getSpace(spaceId)
  if (!space) throw new GitError('GIT_INVALID_ARGUMENT', `Unknown space: ${spaceId}`)
  return join(space.isTemp ? space.path : join(space.path, '.halo'), 'git', 'repositories.json')
}

function isNormalizedPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !value.includes('\0') && isAbsolute(value) && resolve(value) === value
}

function isInside(workingDir: string, root: string): boolean {
  const path = relative(workingDir, root)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

function isDirectChild(workingDir: string, root: string): boolean {
  const path = relative(workingDir, root)
  return path !== '' && !path.includes(sep)
}

function isRootList(value: unknown, workingDir: string, limit: number): value is string[] {
  return Array.isArray(value) && value.length <= limit &&
    value.every((root) => isNormalizedPath(root) && isInside(workingDir, root)) && new Set(value).size === value.length
}

function requireSpaceIdentity(spaceId: string, workingDir: string, file: string): void {
  const currentDir = getSpaceDir(spaceId)
  if (!currentDir || resolve(currentDir) !== workingDir || storeFile(spaceId) !== file) {
    throw new GitError('GIT_INVALID_ARGUMENT', 'The space changed while saving repositories; retry the selection')
  }
}

async function readRecords(file: string, workingDir: string): Promise<RepositoryRecords> {
  try {
    const entry = await lstat(file)
    if (!entry.isFile() || entry.size > MAX_FILE_BYTES) throw new Error('Unexpected file type or size')
    const handle = await open(file, 'r')
    let text: string
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error('Unexpected file type or size')
      const buffer = Buffer.alloc(info.size + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null)
        if (!bytesRead) break
        length += bytesRead
      }
      if (length > info.size) throw new Error('Repository records changed while reading; retry the request')
      text = buffer.subarray(0, length).toString('utf8')
    } finally {
      await handle.close()
    }
    const value = JSON.parse(text) as Record<string, unknown> | null
    if ((value?.version !== 1 && value?.version !== 2 && value?.version !== 3 && value?.version !== 4) ||
        !isNormalizedPath(value.workingDir) || !isRootList(value.roots, value.workingDir, value.version >= 3 ? MAX_ROOTS : 64)) {
      throw new Error('Unexpected repository records format')
    }
    let roots = value.roots
    if (value.version === 2) {
      const dismissedRoots = value.dismissedRoots
      if (!isRootList(dismissedRoots, value.workingDir, 256) || roots.some((root) => dismissedRoots.includes(root))) {
        throw new Error('Unexpected repository records format')
      }
      // Previously hidden paths are still known repositories, including unavailable ones.
      roots = [...roots, ...dismissedRoots]
    }
    const records: RepositoryRecords = { roots, manualRoots: [] }
    if (value.version === 4) {
      const known = new Set(roots)
      const dir = value.workingDir
      const { manualRoots, dismissedRoots } = value
      if (!isRootList(manualRoots, dir, roots.length) || manualRoots.some((root) => !known.has(root) || !relative(dir, root))) {
        throw new Error('Unexpected manual repository roots')
      }
      records.manualRoots = manualRoots
      if (dismissedRoots !== undefined) {
        if (!isRootList(dismissedRoots, dir, MAX_ROOTS) || dismissedRoots.some((root) => known.has(root) || !isDirectChild(dir, root))) {
          throw new Error('Unexpected dismissed repository roots')
        }
        if (dismissedRoots.length) records.dismissedRoots = dismissedRoots
      }
    }
    return value.workingDir === workingDir ? records : { roots: [], manualRoots: [] }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { roots: [], manualRoots: [] }
    throw new GitError('GIT_FAILED', `Cannot read saved repositories ${file}: ${(error as Error).message}`)
  }
}

/** Read known path identities without probing repository directories or rewriting records. */
export async function readRepositoryRecords(spaceId: string, workingDir: string): Promise<RepositoryRecords> {
  if (!isNormalizedPath(workingDir)) throw new GitError('GIT_INVALID_ARGUMENT', 'A normalized absolute working directory is required')
  return readRecords(storeFile(spaceId), workingDir)
}

/** Remember a verified root; obsolete requests never replace records. */
export async function rememberRepositoryRoot(
  spaceId: string,
  workingDir: string,
  root: string,
  isCurrent?: () => boolean,
  manual = false,
): Promise<boolean> {
  return updateRecords(spaceId, workingDir, root, isCurrent, ({ roots, manualRoots, dismissedRoots }) => {
    const known = roots.includes(root)
    const promote = manual && relative(workingDir, root) !== '' && !manualRoots.includes(root)
    if (known && !promote) return true
    if (!known && roots.length >= MAX_ROOTS) {
      throw new GitError('GIT_FAILED', `At most ${MAX_ROOTS} repositories can be saved in a space`)
    }
    return {
      roots: known ? roots : [...roots, root],
      manualRoots: promote ? [...manualRoots, root] : manualRoots,
      dismissedRoots: dismissedRoots?.filter((path) => path !== root),
    }
  })
}

/** Recheck the record's origin inside the write queue; a concurrent open can promote a missing root. */
export async function removeRepositoryRoot(
  spaceId: string,
  workingDir: string,
  root: string,
  mode: 'manual' | 'missing',
  isCurrent: () => boolean,
): Promise<boolean> {
  if ((mode !== 'manual' && mode !== 'missing') || !isNormalizedPath(root) || !isNormalizedPath(workingDir) || !relative(workingDir, root)) {
    throw new GitError('GIT_INVALID_ARGUMENT', 'Only a manual or missing child repository can be removed')
  }
  return updateRecords(spaceId, workingDir, root, isCurrent, ({ roots, manualRoots, dismissedRoots }) => {
    if (!roots.includes(root) || manualRoots.includes(root) !== (mode === 'manual')) {
      console.warn(`[Git] Skipping ${mode} repository removal in space ${spaceId}: no matching record for ${root}`)
      return false
    }
    return {
      roots: roots.filter((path) => path !== root),
      manualRoots: manualRoots.filter((path) => path !== root),
      dismissedRoots: mode === 'manual' && isDirectChild(workingDir, root)
        ? [...(dismissedRoots ?? []), root].slice(-MAX_ROOTS)
        : dismissedRoots,
    }
  })
}

async function updateRecords(
  spaceId: string,
  workingDir: string,
  root: string,
  isCurrent: (() => boolean) | undefined,
  update: (records: RepositoryRecords) => RepositoryRecords | boolean,
): Promise<boolean> {
  if (!isNormalizedPath(workingDir) || !isNormalizedPath(root) || !isInside(workingDir, root)) {
    throw new GitError('GIT_INVALID_ARGUMENT', 'A normalized absolute repository root inside the space is required')
  }
  const file = storeFile(spaceId)
  if (pendingWrites >= MAX_PENDING_WRITES || (!writes.has(file) && writes.size >= MAX_PENDING_FILES)) {
    throw new GitError('GIT_BUSY', 'Too many repository record writes are waiting')
  }
  const obsolete = (): boolean => {
    if (!isCurrent || isCurrent()) return false
    console.warn(`[Git] Ignoring obsolete repository save in space ${spaceId}: ${root}`)
    return true
  }
  pendingWrites++
  const previous = writes.get(file) ?? Promise.resolve()
  const next = previous.catch(() => { /* The previous caller receives its failure; this write re-reads the file. */ }).then(async () => {
    if (obsolete()) return false
    requireSpaceIdentity(spaceId, workingDir, file)
    const records = await readRecords(file, workingDir)
    if (obsolete()) return false
    requireSpaceIdentity(spaceId, workingDir, file)
    const result = update(records)
    if (typeof result === 'boolean') return result
    const content: RepositoryFile = { version: 4, workingDir, ...result }
    if (!content.dismissedRoots?.length) delete content.dismissedRoots
    const text = `${JSON.stringify(content, null, 2)}\n`
    if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) throw new GitError('GIT_FAILED', 'Repository records exceed the file size limit')
    const temporary = `${file}.${randomUUID()}.tmp`
    let temporaryCreated = false
    await mkdir(dirname(file), { recursive: true })
    try {
      const handle = await open(temporary, 'wx', 0o600)
      temporaryCreated = true
      try {
        await handle.writeFile(text)
        await handle.sync()
      } finally {
        await handle.close()
      }
      if (obsolete()) return false
      requireSpaceIdentity(spaceId, workingDir, file)
      await rename(temporary, file)
      temporaryCreated = false
      return true
    } finally {
      if (temporaryCreated) {
        await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') console.warn(`[Git] Cannot remove temporary repository records ${temporary}: ${error.message}`)
        })
      }
    }
  })
  writes.set(file, next)
  try {
    return await next
  } catch (error) {
    if (error instanceof GitError) throw error
    throw new GitError('GIT_FAILED', `Cannot save repositories ${file}: ${(error as Error).message}`)
  } finally {
    pendingWrites--
    if (writes.get(file) === next) writes.delete(file)
  }
}
