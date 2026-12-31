import { setImmediate as yieldTurn } from 'node:timers/promises'
import type { ArchiveLimits } from './archive'
import { CliToolError } from './errors'
import { assertPureJsFile, createPayloadIntegrity, type PayloadInspection } from './payload'
import { sha256Sliced } from './zip'

const MAX_INDEX_BYTES = 16 * 1024 * 1024
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024
const MAX_DEPTH = 64
const MAX_PATH = 512 - 'payload/'.length
const SLICE_MS = 5
const SORT_BATCH = 2048

interface FileEntry {
  path: string
  size: number
  offset: number
}

function invalid(reason: string): CliToolError {
  return new CliToolError('PACKAGE_INVALID', `Invalid ASAR payload: ${reason}`)
}

function indexBytes(data: Buffer): Buffer {
  if (data.length < 16) throw invalid('truncated pickle')
  const length = data.readUInt32LE(12)
  if (length > MAX_INDEX_BYTES) throw invalid('index exceeds size limit')
  // A pickle containing the size of the second pickle, which contains one padded string.
  const padded = Math.ceil(length / 4) * 4
  if (data.readUInt32LE(0) !== 4 || data.readUInt32LE(4) !== 8 + padded ||
      data.readUInt32LE(8) !== 4 + padded || 16 + padded > data.length) throw invalid('inconsistent pickle sizes')
  for (let i = length; i < padded; i++) {
    if (data[16 + i] !== 0) throw invalid('nonzero padding')
  }
  return data.subarray(16, 16 + length)
}

// Parse just the registry's compact grammar. A whole-index JSON.parse would both
// discard duplicate names and block the main thread before depth/count checks.
class IndexReader {
  private at = 0
  private count = 0
  private readonly decoder = new TextDecoder('utf-8', { fatal: true })
  private readonly files: FileEntry[] = []
  private deadline = performance.now() + SLICE_MS

  constructor(private readonly bytes: Buffer, private readonly maxEntries: number) {}

  private expect(literal: string): void {
    for (let i = 0; i < literal.length; i++) {
      if (this.bytes[this.at++] !== literal.charCodeAt(i)) throw invalid('unexpected index field or delimiter')
    }
  }

  private decimal(): number {
    const start = this.at
    let value = 0
    while (this.bytes[this.at] >= 48 && this.bytes[this.at] <= 57) {
      value = 10 * value + this.bytes[this.at++] - 48
      if (value > 0x7fffffff) throw invalid('number out of range')
      if (value === 0) break
    }
    if (this.at === start) throw invalid('expected unsigned decimal')
    return value
  }

  private name(): string {
    const start = this.at
    this.expect('"')
    while (this.at < this.bytes.length && this.bytes[this.at] !== 34) {
      if (this.bytes[this.at++] === 92) this.at++
      if (this.at - start > 1 + 6 * MAX_PATH) throw new CliToolError('PATH_UNSAFE', 'ASAR name exceeds path limit')
    }
    this.expect('"')
    let raw: string
    let name: string
    try {
      raw = this.decoder.decode(this.bytes.subarray(start, this.at))
      name = JSON.parse(raw)
    } catch {
      throw invalid('invalid UTF-8 or JSON name')
    }
    // Go escapes line separators even with SetEscapeHTML(false). Escaped lone surrogates
    // cannot be represented in the UTF-8 path Electron uses to find a file.
    if (/[\ud800-\udfff]/u.test(name) || JSON.stringify(name).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') !== raw) {
      throw invalid('noncanonical name')
    }
    return name
  }

  private async directory(prefix: string, depth: number): Promise<void> {
    this.expect('files":{')
    let previous: Buffer | undefined
    const seen = new Set<string>()
    do {
      if (++this.count > this.maxEntries) throw invalid('too many entries')
      if (performance.now() >= this.deadline) {
        await yieldTurn()
        this.deadline = performance.now() + SLICE_MS
      }
      const name = this.name()
      const path = prefix + name
      if (!name || name === '.' || name === '..' || /[\x00-\x1f\x7f/\\:]/.test(name) || /\.asar$/i.test(name) ||
          path.length > MAX_PATH || depth > MAX_DEPTH) throw new CliToolError('PATH_UNSAFE', 'Unsafe ASAR payload path')
      const folded = name.toLowerCase()
      if (seen.has(folded)) throw new CliToolError('PATH_UNSAFE', 'Duplicate or conflicting ASAR path')
      seen.add(folded)
      const key = Buffer.from(name)
      if (previous && previous.compare(key) >= 0) throw invalid('directory names are out of order')
      previous = key
      this.expect(':{"')
      if (this.bytes[this.at] === 'f'.charCodeAt(0)) {
        await this.directory(`${path}/`, depth + 1)
      } else {
        this.expect('size":')
        const size = this.decimal()
        this.expect(',"offset":"')
        const offset = this.decimal()
        this.expect('"}')
        if (name === 'package.json' && size > MAX_PACKAGE_JSON_BYTES) throw invalid('package.json exceeds size limit')
        this.files.push({ path, size, offset })
      }
      if (this.bytes[this.at] !== 44) break
      this.at++
    } while (true)
    this.expect('}}')
  }

  async read(): Promise<FileEntry[]> {
    this.expect('{"')
    await this.directory('', 1)
    if (this.at !== this.bytes.length) throw invalid('extra index data')
    return this.files
  }
}

// The data section follows full UTF-16 paths, not directory key order (UTF-8).
// Sort bounded batches so a large index with long shared prefixes cannot stall IPC.
async function inPayloadOrder(files: FileEntry[]): Promise<FileEntry[]> {
  const compare = (a: FileEntry, b: FileEntry) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  if (files.length <= SORT_BATCH) return files.sort(compare)
  const batches: FileEntry[][] = []
  let deadline = performance.now() + SLICE_MS
  for (let i = 0; i < files.length; i += SORT_BATCH) {
    batches.push(files.slice(i, i + SORT_BATCH).sort(compare))
    if (performance.now() >= deadline) {
      await yieldTurn()
      deadline = performance.now() + SLICE_MS
    }
  }
  await yieldTurn()
  while (batches.length > 1) {
    const left = batches.shift()!
    const right = batches.shift()!
    const merged: FileEntry[] = []
    let i = 0, j = 0
    while (i < left.length && j < right.length) {
      merged.push(left[i].path < right[j].path ? left[i++] : right[j++])
      if (merged.length % 256 === 0 && performance.now() >= deadline) {
        await yieldTurn()
        deadline = performance.now() + SLICE_MS
      }
    }
    batches.push(merged.concat(left.slice(i), right.slice(j)))
  }
  return batches[0]
}

/** Inspect the physical archive, not Electron's virtual directory view. */
export async function inspectAsar(
  data: Buffer, limits: ArchiveLimits,
): Promise<PayloadInspection & { entries: ReadonlySet<string> }> {
  if (data.length > limits.maxExtractedBytes) throw invalid('expanded size limit exceeded')
  const index = indexBytes(data)
  const files = await new IndexReader(index, limits.maxEntries).read()
  const start = 8 + data.readUInt32LE(4)
  const entries = new Set<string>()
  const integrity = createPayloadIntegrity()
  const ordered = await inPayloadOrder(files)
  let bytes = 0
  let deadline = performance.now() + SLICE_MS
  for (const file of ordered) {
    if (file.offset !== bytes || start + bytes + file.size > data.length) throw invalid('inconsistent file range')
    const content = data.subarray(start + bytes, start + bytes + file.size)
    assertPureJsFile(file.path, content)
    integrity.add(file.path, await sha256Sliced(content))
    entries.add(file.path)
    bytes += file.size
    if (performance.now() >= deadline) {
      await yieldTurn()
      deadline = performance.now() + SLICE_MS
    }
  }
  if (start + bytes !== data.length) throw invalid('unreferenced data')
  return { entries, integrity: integrity.digest(), files: files.length, bytes }
}
