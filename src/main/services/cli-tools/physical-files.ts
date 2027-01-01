import { createHash } from 'crypto'
import { constants, promises as fsp } from 'fs'
import { join } from 'path'
import { CliToolError } from './contract/errors'

export const ASAR_FILE = 'payload.asar'

/** Electron interprets archives as directories. Only the launched program needs that view. */
export function physicalFiles(): typeof fsp {
  return (process.getBuiltinModule('original-fs') as typeof import('fs') | undefined)?.promises ?? fsp
}

export interface ArchiveIdentity {
  size: number
  sha256: string
}

/** A digest here binds the exact index and data previously checked against the manifest. */
export async function matchesArchive(root: string, expected: ArchiveIdentity): Promise<boolean> {
  const fs = physicalFiles()
  const path = join(root, ASAR_FILE)
  const before = await fs.lstat(path)
  if (!before.isFile() || before.nlink !== 1 || await fs.realpath(path) !== path) {
    throw new CliToolError('PATH_UNSAFE', 'Installed archive is not a private regular file')
  }
  if (before.size !== expected.size) return false
  const file = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await file.stat()
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || !opened.isFile()) return false
    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(Math.min(1024 * 1024, expected.size))
    let offset = 0
    while (offset < expected.size) {
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, expected.size - offset), offset)
      if (!bytesRead) return false
      hash.update(chunk.subarray(0, bytesRead))
      offset += bytesRead
    }
    const after = await fs.lstat(path)
    return after.ino === before.ino && after.dev === before.dev && after.size === before.size && after.nlink === 1 &&
      after.ctimeMs === before.ctimeMs && hash.digest('hex') === expected.sha256
  } finally {
    await file.close()
  }
}
