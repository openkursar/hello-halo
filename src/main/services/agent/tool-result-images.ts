/**
 * File-backed tool media for live thoughts and transcript lines. The engine's
 * message is shared and must not change. Keep this independent of services:
 * apps/runtime supplies the folder beside its own transcript.
 */
import { createHash, randomUUID } from 'crypto'
import { constants, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { open, writeFile } from 'node:fs/promises'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { join } from 'path'
import { isInlineToolAudio, TOOL_AUDIO_FILE_BLOCK, TOOL_IMAGE_FILE_BLOCK, type ToolAudioFileBlock, type ToolImageFileBlock } from '../../../shared/tool-result-images'

const MEDIA_TYPE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'audio/wav': '.wav',
  'audio/mpeg': '.mp3',
}

export function contentAddressedImageName(base64: string, mediaType: string): string {
  const hash = createHash('sha256').update(base64).digest('hex').slice(0, 16)
  return `${hash}${MEDIA_TYPE_EXTENSIONS[mediaType] ?? '.png'}`
}

type InlineMedia = { type: 'image'; data: string; mediaType: string }
  | { type: 'audio'; data: string; mediaType?: 'audio/wav' | 'audio/mpeg' }

/** Recognize even malformed audio so it never falls through to JSON display. */
function inlineMediaOf(block: unknown): InlineMedia | null {
  if (!block || typeof block !== 'object') return null
  const record = block as Record<string, unknown>
  if (record.type !== 'image' && !isInlineToolAudio(record)) return null
  const source = record.source as Record<string, unknown> | undefined
  const nested = source?.type === 'base64' && typeof source.data === 'string' && source.data
  const data = nested || (typeof record.data === 'string' ? record.data : '')
  const mediaType = nested ? source.media_type : record.mimeType
  if (record.type === 'audio') {
    return { type: 'audio', data, mediaType: mediaType === 'audio/wav' || mediaType === 'audio/mpeg' ? mediaType : undefined }
  }
  if (!data) return null
  return { type: 'image', data, mediaType: typeof mediaType === 'string' && mediaType.startsWith('image/') ? mediaType : 'image/png' }
}

function decodedLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor(base64.length * 3 / 4) - padding)
}

type MediaFile = ToolImageFileBlock | ToolAudioFileBlock

/** The writer and live display see the same block; hash its bytes only once. */
const savedBlocks = new WeakMap<object, { dir: string; ref: MediaFile | null }>()
const reportedFolders = new Set<string>()

export interface ToolMediaSource {
  tryCloneMedia?(digest: string, bytes: number, destination: string): boolean
}

/** Only the live session supplies a clone, never a path or digest from the tool. */
export function prepareToolMedia(message: unknown, session: ToolMediaSource, dir: string | null | undefined, isLive: () => boolean): Promise<void> | undefined {
  const record = message as { type?: unknown; message?: { content?: unknown } } | null
  if (!dir || record?.type !== 'user' || !Array.isArray(record.message?.content)) return
  let pending: Promise<void> | undefined
  for (const block of record.message.content) {
    if (block?.type !== 'tool_result' || !Array.isArray(block.content)) continue
    for (const part of block.content) {
      const media = inlineMediaOf(part)
      if (!media?.mediaType || !media.data) continue
      const prepare = () => prepareMediaFile(part, media, session, dir, isLive)
      pending = pending ? pending.then(prepare) : prepare()
    }
  }
  return pending
}

const CHUNK_SIZE = 512 * 1024

async function matchesClone(path: string, data: Buffer, isLive: () => boolean): Promise<boolean> {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || stat.size !== data.length) return false
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, data.length))
    for (let offset = 0; offset < data.length;) {
      if (!isLive()) return false
      const { bytesRead } = await fd.read(chunk, 0, Math.min(chunk.length, data.length - offset), offset)
      if (!bytesRead || !chunk.subarray(0, bytesRead).equals(data.subarray(offset, offset + bytesRead))) return false
      offset += bytesRead
    }
    return true
  } finally {
    await fd.close()
  }
}

async function stageMedia(source: ToolMediaSource, temporary: string, base64: string, isLive: () => boolean): Promise<void> {
  const digest = process.platform === 'darwin' && source.tryCloneMedia ? createHash('sha256') : null
  const data = Buffer.allocUnsafe(Buffer.byteLength(base64, 'base64'))
  let length = 0
  for (let offset = 0; offset < base64.length; offset += CHUNK_SIZE) {
    if (offset) await yieldToHost()
    if (!isLive()) return
    const chunk = base64.slice(offset, offset + CHUNK_SIZE)
    const written = data.write(chunk, length, 'base64')
    // A noncanonical block (e.g. a line-wrapped payload) may split a quartet across chunks.
    if (offset + CHUNK_SIZE < base64.length && written !== CHUNK_SIZE * 3 / 4) {
      await writeFile(temporary, Buffer.from(base64, 'base64'), { flag: 'wx', mode: 0o600 })
      return
    }
    digest?.update(data.subarray(length, length + written))
    length += written
  }
  const decoded = data.subarray(0, length)
  if (digest && length) {
    try {
      if (source.tryCloneMedia?.(digest.digest('hex'), length, temporary)) {
        if (await matchesClone(temporary, decoded, isLive) || !isLive()) return
        throw new Error('Media content mismatch')
      }
    } catch {
      console.warn('[Agent] Could not verify tool media clone; saving the original bytes')
      rmSync(temporary, { force: true })
    }
  }
  if (isLive()) await writeFile(temporary, decoded, { flag: 'wx', mode: 0o600 })
}

async function prepareMediaFile(block: object, media: InlineMedia, source: ToolMediaSource, dir: string, isLive: () => boolean): Promise<void> {
  if (!isLive() || savedBlocks.get(block)?.dir === dir || !media.mediaType) return
  const bytes = decodedLength(media.data)
  const hash = createHash('sha256')
  for (let offset = 0; offset < media.data.length; offset += CHUNK_SIZE) {
    if (offset) await yieldToHost()
    if (!isLive()) return
    hash.update(media.data.slice(offset, offset + CHUNK_SIZE))
  }
  const path = join(dir, hash.digest('hex').slice(0, 16) + (MEDIA_TYPE_EXTENSIONS[media.mediaType] ?? '.png'))
  try {
    if (!existsSync(path)) {
      mkdirSync(dir, { recursive: true })
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        await stageMedia(source, temporary, media.data, isLive)
        if (!isLive()) return
        renameSync(temporary, path)
      } finally {
        rmSync(temporary, { force: true })
      }
    }
    const ref: MediaFile = media.type === 'audio'
      ? { type: TOOL_AUDIO_FILE_BLOCK, path, media_type: media.mediaType, bytes }
      : { type: TOOL_IMAGE_FILE_BLOCK, path, media_type: media.mediaType, bytes }
    savedBlocks.set(block, { dir, ref })
  } catch (error) {
    reportSaveFailure(dir, media, error)
    const ref: MediaFile | null = media.type === 'audio' ? { type: TOOL_AUDIO_FILE_BLOCK, media_type: media.mediaType, bytes } : null
    savedBlocks.set(block, { dir, ref })
  }
}

function reportSaveFailure(dir: string, media: InlineMedia, error: unknown): void {
  if (!reportedFolders.has(dir)) {
    reportedFolders.add(dir)
    console.warn(`[Agent] Could not save tool ${media.type} in ${dir}`, error)
  }
}

function saveMedia(block: object, media: InlineMedia, dir?: string | null): MediaFile | null {
  const known = savedBlocks.get(block)
  if (known && known.dir === dir) return known.ref
  const bytes = decodedLength(media.data)
  const fallback: ToolAudioFileBlock | null = media.type === 'audio'
    ? { type: TOOL_AUDIO_FILE_BLOCK, media_type: media.mediaType, bytes } : null
  if (!dir || !media.mediaType || !media.data) {
    if (fallback) console.warn(`[Agent] Tool audio recorded without file: ${!dir ? 'no display folder' : 'unsupported or empty block'} (${bytes} bytes)`)
    return fallback
  }
  const path = join(dir, contentAddressedImageName(media.data, media.mediaType))
  try {
    if (!existsSync(path)) {
      mkdirSync(dir, { recursive: true })
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        writeFileSync(temporary, Buffer.from(media.data, 'base64'), { flag: 'wx', mode: 0o600 })
        renameSync(temporary, path)
      } finally {
        rmSync(temporary, { force: true })
      }
    }
  } catch (error) {
    reportSaveFailure(dir, media, error)
    return fallback
  }
  const ref: MediaFile = media.type === 'audio'
    ? { type: TOOL_AUDIO_FILE_BLOCK, path, media_type: media.mediaType, bytes }
    : { type: TOOL_IMAGE_FILE_BLOCK, path, media_type: media.mediaType, bytes }
  savedBlocks.set(block, { dir, ref })
  return ref
}

/** Images keep their legacy inline fallback; audio is always reduced to metadata. */
export function withImageFiles(content: unknown, dir?: string | null): unknown {
  if (!Array.isArray(content)) return content
  let changed = false
  const blocks = content.map((block) => {
    const media = inlineMediaOf(block)
    if (!media) return block
    const ref = saveMedia(block, media, dir)
    if (!ref) return block
    changed = true
    return ref
  })
  return changed ? blocks : content
}

export function toolResultDisplayText(content: unknown, imagesDir?: string | null): string {
  if (typeof content === 'string') return content
  return JSON.stringify(withImageFiles(content, imagesDir))
}

/** Whether the display copy needs the conversation's media folder. */
export function hasInlineToolImages(message: unknown): boolean {
  const record = message as { type?: unknown; message?: { content?: unknown } } | null
  if (!record || record.type !== 'user' || !Array.isArray(record.message?.content)) return false
  return record.message.content.some((block) => {
    if (!block || typeof block !== 'object' || (block as { type?: unknown }).type !== 'tool_result') return false
    const inner = (block as { content?: unknown }).content
    return Array.isArray(inner) && inner.some(item => inlineMediaOf(item) !== null)
  })
}

/** Copy only messages whose tool results need file references. */
export function withToolResultImageFiles<T>(message: T, dir: string): T {
  const record = message as { type?: unknown; message?: { content?: unknown } } | null
  if (!record || record.type !== 'user') return message
  const content = record.message?.content
  if (!Array.isArray(content)) return message
  let changed = false
  const blocks = content.map((block) => {
    if (!block || typeof block !== 'object' || (block as { type?: unknown }).type !== 'tool_result') return block
    const inner = (block as { content?: unknown }).content
    const replaced = withImageFiles(inner, dir)
    if (replaced === inner) return block
    changed = true
    return { ...(block as object), content: replaced }
  })
  if (!changed) return message
  return { ...record, message: { ...record.message, content: blocks } } as T
}
