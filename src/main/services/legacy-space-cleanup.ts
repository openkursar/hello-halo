import { constants } from 'fs'
import { lstat, open, opendir, readlink, rmdir, unlink } from 'fs/promises'
import { dirname, isAbsolute, join, parse, resolve, sep } from 'path'
import { isCanonicalWithin } from '../foundation/path-containment'

// This is a main-process verification budget, not a limit on saved conversations.
const MAX_RECORD_BYTES = 4 * 1024 * 1024

async function inspect(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function readRecord(path: string) {
  const stat = await inspect(path)
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > MAX_RECORD_BYTES) return
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = await file.stat()
    if (current.ino !== stat.ino || current.dev !== stat.dev || current.ctimeMs !== stat.ctimeMs) return
    const bytes = Buffer.alloc(stat.size + 1)
    if ((await file.read(bytes)).bytesRead !== stat.size) return
    const data = JSON.parse(bytes.toString('utf8', 0, stat.size))
    return {
      data,
      async remove() {
        const latest = await inspect(path)
        if (latest?.ino === stat.ino && latest.dev === stat.dev && latest.ctimeMs === stat.ctimeMs) await unlink(path)
      }
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  } finally {
    await file.close()
  }
}

async function removeEmpty(path: string) {
  try {
    await rmdir(path)
  } catch (error) {
    if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

async function unlinkedDirectory(path: string): Promise<boolean> {
  const parent = dirname(path)
  if (parent !== path && !await unlinkedDirectory(parent)) return false
  return (await inspect(path))?.isDirectory() === true
}

async function privateDirectory(path: string) {
  return (await inspect(path))?.isDirectory() && !await inspect(join(path, '.git'))
}

function comparisonPath(path: string) {
  const absolute = resolve(path).normalize('NFC')
  return process.platform === 'linux' ? absolute : absolute.toLowerCase()
}

// Stop at the first link. Its text can exclude a path, never authorize access through it.
async function appAlias(path: string) {
  const absolute = resolve(path)
  let current = parse(absolute).root
  const parts = absolute.slice(current.length).split(sep)
  for (const [i, part] of parts.entries()) {
    current = join(current, part)
    const stat = await inspect(current)
    if (!stat) break
    if (stat.isSymbolicLink()) {
      const target = await readlink(current)
      // Resolving a parent segment lexically could hide an intervening link.
      if (target.split(/[\\/]/).includes('..')) return null
      return resolve(dirname(current), target, ...parts.slice(i + 1))
    }
    if (!stat.isDirectory()) break
  }
}

function isConversationMeta(value: Record<string, unknown> | null, spaceId: string) {
  return value?.spaceId === spaceId && typeof value.id === 'string' && typeof value.title === 'string'
    && typeof value.createdAt === 'string' && typeof value.updatedAt === 'string' && Number.isInteger(value.messageCount)
}

export async function cleanLegacyProject(spaceId: string, project: string, resourceIds: readonly string[], custom: readonly string[]) {
  const root = join(project, '.halo')
  const protectedPaths = new Set<string>()
  for (const path of new Set(custom)) {
    if (!isAbsolute(path) || path.split(/[\\/]/).includes('..')) {
      console.warn('[Space] Retained legacy project data: ambiguous app path', { spaceId })
      return
    }
    protectedPaths.add(comparisonPath(path))
    const alias = await appAlias(path)
    if (alias === undefined) continue
    if (!alias || !isCanonicalWithin(alias, resolve(project)) || !await unlinkedDirectory(alias)) {
      console.warn('[Space] Retained legacy project data: shared storage cannot be ruled out', { spaceId })
      return
    }
    protectedPaths.add(comparisonPath(alias))
  }
  const protectedByApp = (path: string) => {
    if (!protectedPaths.size) return false
    let target = comparisonPath(path)
    while (!protectedPaths.has(target)) {
      const parent = dirname(target)
      if (parent === target) return false
      target = parent
    }
    return true
  }
  const metaPath = join(root, 'meta.json')
  if (!isAbsolute(project) || protectedByApp(metaPath)
    || !await unlinkedDirectory(resolve(project)) || !await privateDirectory(root)) {
    console.warn('[Space] Retained legacy project data: missing, linked or shared storage', { spaceId })
    return
  }
  const meta = await readRecord(metaPath)
  if (!meta || meta.data?.id !== spaceId || typeof meta.data.name !== 'string') {
    console.warn('[Space] Retained legacy project data: workspace identity not verified', { spaceId })
    return
  }

  const conversations = join(root, 'conversations')
  if (!protectedByApp(conversations) && await privateDirectory(conversations)) {
    for await (const entry of await opendir(conversations)) {
      if (!entry.isFile() || !/^[\w-]+\.json$/.test(entry.name) || entry.name === 'index.json') continue
      const path = join(conversations, entry.name)
      if (protectedByApp(path)) continue
      const chat = await readRecord(path)
      const id = entry.name.slice(0, -5)
      if (!chat || !isConversationMeta(chat.data, spaceId) || chat.data.id !== id || !Array.isArray(chat.data.messages)) continue
      const sidecar = join(conversations, `${id}.thoughts.json`)
      if (!protectedByApp(sidecar)) {
        const thoughts = await readRecord(sidecar)
        if (thoughts && thoughts.data?.version === 1 && thoughts.data.conversationId === id
          && (thoughts.data.spaceId === undefined || thoughts.data.spaceId === spaceId)
          && thoughts.data.messages && typeof thoughts.data.messages === 'object' && !Array.isArray(thoughts.data.messages)
          && Object.values(thoughts.data.messages).every(Array.isArray)) {
          await thoughts.remove()
        }
      }
      await chat.remove()
    }
    const indexPath = join(conversations, 'index.json')
    if (!protectedByApp(indexPath)) {
      const index = await readRecord(indexPath)
      if (index && index.data?.version === 1 && typeof index.data.updatedAt === 'string' && Array.isArray(index.data.conversations)
        && (index.data.spaceId === undefined || index.data.spaceId === spaceId)
        && index.data.conversations.every((item: Record<string, unknown>) => isConversationMeta(item, spaceId))) {
        await index.remove()
      }
    }
    await removeEmpty(conversations)
  }

  const resources = join(root, 'apps')
  if (!protectedByApp(resources) && await privateDirectory(resources)) {
    for (const id of resourceIds) {
      if (!/^[\w-]+$/.test(id)) continue
      const dir = join(resources, id)
      if (protectedByApp(dir) || !await privateDirectory(dir)) continue
      const memory = join(dir, 'memory')
      if (!protectedByApp(memory) && (await inspect(memory))?.isDirectory()) await removeEmpty(memory)
      await removeEmpty(dir)
    }
    await removeEmpty(resources)
  }
  await meta.remove()
  await removeEmpty(root)
  if (await inspect(root)) {
    console.warn('[Space] Kept project files and unverified legacy data in place', { spaceId })
  }
}
