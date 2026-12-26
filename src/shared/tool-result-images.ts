/** File-backed media in Halo's display copy of a tool result, separate from engine history. */
export const TOOL_IMAGE_FILE_BLOCK = 'image_file'
export const TOOL_AUDIO_FILE_BLOCK = 'audio_file'

export interface ToolImageFileBlock {
  type: typeof TOOL_IMAGE_FILE_BLOCK
  path: string
  media_type: string
  bytes: number
}

export interface ToolAudioFileBlock {
  type: typeof TOOL_AUDIO_FILE_BLOCK
  /** Missing when only the size could be recorded. Audio never falls back to inline data. */
  path?: string
  media_type?: 'audio/wav' | 'audio/mpeg'
  bytes: number
}

export type ToolOutputPart =
  | { type: 'text'; text: string }
  | ToolImageFileBlock
  | ToolAudioFileBlock

const IMAGE_MARKER = `"type":"${TOOL_IMAGE_FILE_BLOCK}"`
const AUDIO_MARKER = `"type":"${TOOL_AUDIO_FILE_BLOCK}"`

export function hasToolMediaMarker(output: string): boolean {
  return output.startsWith('[') && (output.includes(IMAGE_MARKER) || output.includes(AUDIO_MARKER))
}

const SAVED_IMAGE_PATH = /[\\/][^\\/]+\.images[\\/][0-9a-f]{16}\.(png|jpg|gif|webp)$/
const SAVED_AUDIO_PATH = /[\\/][^\\/]+\.images[\\/][0-9a-f]{16}\.(wav|mp3)$/

function isImageFileBlock(value: Record<string, unknown>): value is Record<string, unknown> & ToolImageFileBlock {
  return value.type === TOOL_IMAGE_FILE_BLOCK
    && typeof value.path === 'string' && SAVED_IMAGE_PATH.test(value.path)
    && typeof value.media_type === 'string' && value.media_type.startsWith('image/')
    && typeof value.bytes === 'number' && Number.isFinite(value.bytes) && value.bytes >= 0
}

/** Only clearly descriptive fields may bypass audio redaction. */
function isTrackDescription(record: Record<string, unknown>): boolean {
  if (typeof record.duration !== 'number' || !Number.isFinite(record.duration) || record.duration < 0) return false
  if (record.codec === undefined && record.name === undefined) return false
  return Object.entries(record).every(([key, value]) => {
    if (key === 'duration') return true
    if (key === 'track') return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    if (key === 'codec') return typeof value === 'string' && /^[a-z0-9_.-]{1,24}$/i.test(value)
    return key === 'name' && typeof value === 'string' && /^[\p{L}\p{N} _.-]{1,80}$/u.test(value)
  })
}

export function isInlineToolAudio(record: Record<string, unknown>): boolean {
  if (record.type !== 'audio') return false
  if (record.source != null || record.path != null) return true
  if (record.data == null) return false
  return typeof record.data !== 'object' || Object.keys(record).length !== 2
    || !isTrackDescription(record.data as Record<string, unknown>)
}

function isAudioFile(record: Record<string, unknown>): boolean {
  if (record.type !== TOOL_AUDIO_FILE_BLOCK) return false
  if (record.bytes != null || record.path != null || record.data != null || record.source != null) return true
  const { type: _type, ...description } = record
  return !isTrackDescription(description)
}

function audioPart(record: Record<string, unknown>): ToolAudioFileBlock {
  const bytes = typeof record.bytes === 'number' && Number.isSafeInteger(record.bytes) && record.bytes >= 0 ? record.bytes : 0
  const part: ToolAudioFileBlock = { type: TOOL_AUDIO_FILE_BLOCK, bytes }
  if (record.type === TOOL_AUDIO_FILE_BLOCK && (record.media_type === 'audio/wav' || record.media_type === 'audio/mpeg')) {
    part.media_type = record.media_type
    if (typeof record.path === 'string' && SAVED_AUDIO_PATH.exec(record.path)?.[1] === (record.media_type === 'audio/wav' ? 'wav' : 'mp3')) {
      part.path = record.path
    }
  }
  return part
}

/** Preserve block order. Never expose inline audio or unvalidated audio paths as JSON text. */
export function readToolOutputImages(output: string): ToolOutputPart[] | null {
  if (!hasToolMediaMarker(output) && !(/^\s*\[/.test(output) && /"type"\s*:\s*"audio(?:_file)?"/.test(output))) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const parts: ToolOutputPart[] = []
  let hasMedia = false
  for (const block of parsed) {
    if (!block || typeof block !== 'object') {
      parts.push({ type: 'text', text: JSON.stringify(block) })
      continue
    }
    const record = block as Record<string, unknown>
    if (isImageFileBlock(record)) {
      parts.push({ type: TOOL_IMAGE_FILE_BLOCK, path: record.path, media_type: record.media_type, bytes: record.bytes })
      hasMedia = true
    } else if (isAudioFile(record) || isInlineToolAudio(record)) {
      parts.push(audioPart(record))
      hasMedia = true
    } else if (record.type === 'text' && typeof record.text === 'string') {
      parts.push({ type: 'text', text: record.text })
    } else {
      parts.push({ type: 'text', text: JSON.stringify(record) })
    }
  }
  return hasMedia ? parts : null
}
