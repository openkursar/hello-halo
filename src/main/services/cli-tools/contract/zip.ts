/**
 * Reading packages and bundles without holding the main thread.
 *
 * Packages and bundles reach up to 128 MiB and are read in the main process,
 * where a synchronous unzip or digest would stall every window and IPC call.
 * Here only the zip directory is parsed on the calling thread (a few bytes per
 * entry); each entry is inflated by zlib on the libuv thread pool, capped at
 * the size its directory entry declares. Digests are computed in slices that
 * give the event loop a turn between them.
 *
 * Supports what packaging tools write: stored and deflated entries, UTF-8 or
 * Latin-1 names, Zip64. Encrypted entries, other methods and anything
 * inconsistent are refused. Errors are plain; callers map them to their own
 * typed refusal.
 */

import { createHash } from 'crypto'
import { inflateRaw } from 'zlib'

export interface ZipEntryInfo {
  name: string
  /** Compressed size. */
  size: number
  /** Uncompressed size the directory declares. */
  originalSize: number
  compression: number
}

const EOCD = 0x06054b50
const EOCD64 = 0x06064b50
const EOCD64_LOCATOR = 0x07064b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50
const HASH_SLICE_BYTES = 4 * 1024 * 1024

function yieldTurn(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

/** sha256 hex of `bytes`, hashed in slices with a turn of the event loop between them. */
export async function sha256Sliced(bytes: Uint8Array): Promise<string> {
  const hash = createHash('sha256')
  for (let at = 0; at < bytes.byteLength; at += HASH_SLICE_BYTES) {
    hash.update(bytes.subarray(at, Math.min(at + HASH_SLICE_BYTES, bytes.byteLength)))
    if (at + HASH_SLICE_BYTES < bytes.byteLength) await yieldTurn()
  }
  return hash.digest('hex')
}

function inflate(data: Uint8Array, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    inflateRaw(data, { maxOutputLength: Math.max(size, 1) }, (error, result) => error ? reject(error) : resolve(result))
  })
}

class Reader {
  private readonly view: DataView

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  private check(at: number, length: number): void {
    if (at < 0 || at + length > this.bytes.byteLength) throw new Error('zip structure points outside the file')
  }

  u16(at: number): number {
    this.check(at, 2)
    return this.view.getUint16(at, true)
  }

  u32(at: number): number {
    this.check(at, 4)
    return this.view.getUint32(at, true)
  }

  u64(at: number): number {
    const value = this.u32(at) + this.u32(at + 4) * 2 ** 32
    if (!Number.isSafeInteger(value)) throw new Error('zip value too large')
    return value
  }

  slice(at: number, length: number): Uint8Array {
    this.check(at, length)
    return this.bytes.subarray(at, at + length)
  }
}

interface DirectoryEntry extends ZipEntryInfo {
  localOffset: number
}

function findDirectory(r: Reader): { count: number; offset: number } {
  const last = r.bytes.byteLength - 22
  const first = Math.max(0, last - 0xffff)
  for (let at = last; at >= first; at--) {
    if (r.u32(at) !== EOCD) continue
    let count = r.u16(at + 10)
    let offset = r.u32(at + 16)
    if ((count === 0xffff || offset === 0xffffffff) && at >= 20 && r.u32(at - 20) === EOCD64_LOCATOR) {
      const record = r.u64(at - 12)
      if (r.u32(record) !== EOCD64) throw new Error('zip64 directory record missing')
      count = r.u64(record + 32)
      offset = r.u64(record + 48)
    }
    return { count, offset }
  }
  throw new Error('not a zip file')
}

function readDirectory(r: Reader, admitCount?: (count: number) => void): DirectoryEntry[] {
  const { count, offset } = findDirectory(r)
  admitCount?.(count)
  const entries: DirectoryEntry[] = []
  let at = offset
  for (let i = 0; i < count; i++) {
    if (r.u32(at) !== CENTRAL) throw new Error('zip directory entry malformed')
    const flags = r.u16(at + 8)
    const compression = r.u16(at + 10)
    let size = r.u32(at + 20)
    let originalSize = r.u32(at + 24)
    const nameLength = r.u16(at + 28)
    const extraLength = r.u16(at + 30)
    const commentLength = r.u16(at + 32)
    let localOffset = r.u32(at + 42)
    if (flags & 1) throw new Error('encrypted zip entries are not supported')
    const name = Buffer.from(r.slice(at + 46, nameLength)).toString(flags & 0x800 ? 'utf-8' : 'latin1')
    let extra = at + 46 + nameLength
    const extraEnd = extra + extraLength
    while (extra + 4 <= extraEnd) {
      const id = r.u16(extra)
      const length = r.u16(extra + 2)
      if (id === 0x0001) {
        let field = extra + 4
        if (originalSize === 0xffffffff) { originalSize = r.u64(field); field += 8 }
        if (size === 0xffffffff) { size = r.u64(field); field += 8 }
        if (localOffset === 0xffffffff) localOffset = r.u64(field)
      }
      extra += 4 + length
    }
    entries.push({ name, size, originalSize, compression, localOffset })
    at = extraEnd + commentLength
  }
  return entries
}

/**
 * Read every entry of a zip. `admitCount` sees the entry count the end record
 * declares before the directory is parsed, so a crafted count is refused
 * before millions of entries are built; `admit` sees each directory entry
 * before any data is inflated. Either throws to refuse the archive. Directory
 * entries (names ending in `/`) are returned empty.
 */
export async function readZip(
  bytes: Uint8Array,
  admit: (entry: ZipEntryInfo) => void,
  admitCount?: (count: number) => void,
): Promise<Map<string, Uint8Array>> {
  const r = new Reader(bytes)
  const directory = readDirectory(r, admitCount)
  for (const entry of directory) admit({ name: entry.name, size: entry.size, originalSize: entry.originalSize, compression: entry.compression })
  const files = new Map<string, Uint8Array>()
  for (const entry of directory) {
    if (r.u32(entry.localOffset) !== LOCAL) throw new Error('zip entry header malformed')
    const start = entry.localOffset + 30 + r.u16(entry.localOffset + 26) + r.u16(entry.localOffset + 28)
    const data = r.slice(start, entry.size)
    let content: Uint8Array
    if (entry.compression === 0) {
      if (entry.size !== entry.originalSize) throw new Error('stored zip entry has inconsistent sizes')
      content = data
    } else if (entry.compression === 8) {
      content = entry.originalSize === 0 ? new Uint8Array(0) : await inflate(data, entry.originalSize)
      if (content.byteLength !== entry.originalSize) throw new Error('zip entry differs from its declared size')
    } else {
      throw new Error(`zip compression method ${entry.compression} is not supported`)
    }
    files.set(entry.name, content)
  }
  return files
}
