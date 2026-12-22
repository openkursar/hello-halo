/**
 * Safe extraction of a `.hcli` package (a zip archive) into a staging directory.
 *
 * Zip rather than tar.gz: Windows tooling handles the format natively, and
 * zip.ts reads it without holding the main thread.
 * Every entry is checked before anything is written: allowed top-level layout,
 * relative `/` paths only, no case-insensitive collisions (they would overwrite
 * each other on macOS and Windows), bounded count and decompressed size.
 * Symlinks cannot be produced: entries are always written as regular files.
 */

import { promises as fsp } from 'fs'
import { dirname, join } from 'path'
import { ASAR_FILE } from '../physical-files'
import { CliToolError } from './errors'
import { isSafeRelativePath } from './manifest'
import { readZip, sha256Sliced, type ZipEntryInfo } from './zip'

export interface ArchiveLimits {
  /** Compressed archive size. */
  maxArchiveBytes: number
  /** Sum of declared uncompressed entry sizes, checked before inflating. */
  maxExtractedBytes: number
  maxEntries: number
}

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxArchiveBytes: 128 * 1024 * 1024,
  maxExtractedBytes: 512 * 1024 * 1024,
  maxEntries: 50_000,
}

const ALLOWED_ROOTS = new Set(['payload', 'guide', 'LICENSES'])

export interface ExtractedArchive {
  /** sha256 hex of the archive bytes. */
  archiveSha256: string
  fileCount: number
  extractedBytes: number
  /** Kept off disk until the index, contents and manifest have all passed inspection. */
  asar?: { data: Buffer; remainingEntries: number }
}

function checkEntryName(name: string, packed: boolean): void {
  const path = name.endsWith('/') ? name.slice(0, -1) : name
  if (!isSafeRelativePath(path)) {
    throw new CliToolError('PATH_UNSAFE', `archive entry "${name.slice(0, 200)}" is not a safe relative path`)
  }
  const root = path.split('/')[0]
  if (packed && name === ASAR_FILE) return
  if ((packed && root === 'payload') || (path !== 'manifest.json' && !ALLOWED_ROOTS.has(root))) {
    throw new CliToolError('PACKAGE_INVALID', `archive entry "${name.slice(0, 200)}" is outside the package layout`)
  }
}

/**
 * Extract `archivePath` into the empty directory `destDir`. Throws a typed
 * error before writing when the archive violates a limit or the layout.
 */
export async function extractPackageArchive(
  archivePath: string | Uint8Array,
  destDir: string,
  limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS,
  packed = false,
): Promise<ExtractedArchive> {
  let size: number
  try {
    size = typeof archivePath === 'string' ? (await fsp.stat(archivePath)).size : archivePath.byteLength
  } catch {
    throw new CliToolError('PACKAGE_INVALID', 'package archive cannot be read')
  }
  if (size > limits.maxArchiveBytes) {
    throw new CliToolError('PACKAGE_INVALID', `package archive is ${size} bytes (max ${limits.maxArchiveBytes})`)
  }
  const bytes = typeof archivePath === 'string' ? await fsp.readFile(archivePath) : archivePath
  const archiveSha256 = await sha256Sliced(bytes)

  let declared = 0
  let count = 0
  const folded = new Set<string>()
  let entries: Map<string, Uint8Array>
  try {
    entries = await readZip(bytes, (file: ZipEntryInfo) => {
      checkEntryName(file.name, packed)
      const key = (file.name.endsWith('/') ? file.name.slice(0, -1) : file.name).toLowerCase()
      if (folded.has(key)) {
        throw new CliToolError('PATH_UNSAFE', `archive entry "${file.name.slice(0, 200)}" collides with another entry`)
      }
      folded.add(key)
      count += 1
      declared += file.originalSize
      if (count > limits.maxEntries) {
        throw new CliToolError('PACKAGE_INVALID', `package has more than ${limits.maxEntries} entries`)
      }
      if (declared > limits.maxExtractedBytes) {
        throw new CliToolError('PACKAGE_INVALID', `package expands beyond ${limits.maxExtractedBytes} bytes`)
      }
    }, total => {
      if (total > limits.maxEntries) {
        throw new CliToolError('PACKAGE_INVALID', `package has more than ${limits.maxEntries} entries`)
      }
    })
  } catch (err) {
    if (err instanceof CliToolError) throw err
    throw new CliToolError('PACKAGE_INVALID', 'package archive is not a readable zip file')
  }
  if (!entries.has('manifest.json')) {
    throw new CliToolError('MANIFEST_INVALID', 'package has no manifest.json at its root')
  }

  const payload = entries.get(ASAR_FILE)
  if (packed && !payload) throw new CliToolError('PACKAGE_INVALID', 'missing prebuilt JavaScript archive')
  const asar = payload && {
    data: Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength), remainingEntries: limits.maxEntries - count + 1,
  }
  let fileCount = 0
  let extractedBytes = 0
  for (const [name, data] of entries) {
    if (name.endsWith('/')) {
      await fsp.mkdir(join(destDir, name), { recursive: true })
      continue
    }
    extractedBytes += data.byteLength
    if (extractedBytes > limits.maxExtractedBytes) {
      throw new CliToolError('PACKAGE_INVALID', `package expands beyond ${limits.maxExtractedBytes} bytes`)
    }
    if (name === ASAR_FILE) continue
    const target = join(destDir, name)
    await fsp.mkdir(dirname(target), { recursive: true })
    // 'wx' refuses to follow or replace anything already at the path.
    await fsp.writeFile(target, data, { flag: 'wx', mode: 0o644 })
    fileCount += 1
  }
  return { archiveSha256, fileCount, extractedBytes, ...(asar ? { asar } : {}) }
}
