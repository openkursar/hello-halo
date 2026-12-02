import { readSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'

// A full chunk ending in "---" needs the next byte: it may not be a delimiter line.
function* headerChunks(initialBytes: number, maxBytes: number): Generator<Buffer, string, number> {
  const chunks: Buffer[] = []
  let length = 0
  let size = initialBytes
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(size, maxBytes - length))
    const count = yield chunk
    chunks.push(chunk.subarray(0, count))
    length += count
    const text = (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length)).toString('utf8')
    if (count === 0 || length >= maxBytes || !/^\uFEFF?---[^\S\r\n]*\r?\n/.test(text)
      || /\n---[^\S\r\n]*\r?\n/.test(text)) return text
    size *= 2
  }
}

/** Reads the start of a skill, extending it only to finish an open frontmatter block. */
export async function readSkillHeader(handle: FileHandle, initialBytes: number, maxBytes: number): Promise<string> {
  const chunks = headerChunks(initialBytes, maxBytes)
  let next = chunks.next()
  while (!next.done) next = chunks.next((await handle.read(next.value)).bytesRead)
  return next.value
}

export function readSkillHeaderSync(fd: number, initialBytes: number, maxBytes: number): string {
  const chunks = headerChunks(initialBytes, maxBytes)
  let next = chunks.next()
  while (!next.done) next = chunks.next(readSync(fd, next.value))
  return next.value
}
