import type {
  AnthropicTextBlock, OpenAIChatInputAudio, OpenAIChatRequest, OpenAIResponsesInputAudio, OpenAIResponsesRequest, RouterAudioBlock
} from '../types'

// Only bounded timing labels may accompany tool media promoted to user content.
export function isMediaTimestamp(text: unknown, kind: 'image' | 'audio'): text is string {
  if (typeof text !== 'string') return false
  return kind === 'image' ? /^Frame at \d{1,8}\.\d{6,26} s$/.test(text) : /^Audio from \d+\.\d{6} to \d+\.\d{6} s$/.test(text)
}

type MediaRequest = Pick<OpenAIChatRequest, 'messages'> | Pick<OpenAIResponsesRequest, 'input'>

export function hasAudioInput(request: MediaRequest): boolean {
  return hasMediaInput(request, false)
}

// Inspect the converted parts, not model capabilities or the encoded payload.
export function hasMediaInput(request: MediaRequest, images = true): boolean {
  const items = 'messages' in request ? request.messages : request.input
  if (!Array.isArray(items)) return false
  return items.some(item => {
    const parts = 'content' in item ? item.content : 'output' in item ? item.output : undefined
    return Array.isArray(parts) && parts.some(part => part.type === 'input_audio' ||
      (images && (part.type === 'input_image' || part.type === 'image_url')))
  })
}

export function parseResponsesAudio(url: unknown, fileId: unknown): RouterAudioBlock | AnthropicTextBlock {
  if (typeof fileId === 'string' && fileId && url == null) {
    return { type: 'audio', source: { type: 'file', file_id: fileId } }
  }
  if (typeof url === 'string' && fileId == null) {
    const prefix = /^data:(audio\/[a-z0-9-]{1,24});base64,/.exec(url)
    if (prefix && url.length > prefix[0].length) {
      return { type: 'audio', source: { type: 'base64', media_type: prefix[1], data: url.slice(prefix[0].length) } }
    }
  }
  return omittedAudio(true)
}

function containerType(mime: string) {
  switch (mime) {
    case 'audio/x-wav': return 'audio/wav'
    case 'audio/mp3': return 'audio/mpeg'
    case 'audio/wav': case 'audio/mpeg': case 'audio/mp4': case 'audio/webm': case 'audio/ogg': return mime
  }
}

export function convertResponsesAudio(block: RouterAudioBlock, enabled?: boolean): OpenAIResponsesInputAudio | AnthropicTextBlock {
  if (enabled !== true) return omittedAudio(false)
  const source = block.source
  if (source?.type === 'file' && typeof source.file_id === 'string' && source.file_id) {
    return { type: 'input_audio', file_id: source.file_id }
  }
  if (source?.type === 'base64' && typeof source.data === 'string' && source.data) {
    const mime = containerType(source.media_type)
    if (mime) return { type: 'input_audio', audio_url: `data:${mime};base64,${source.data}` }
  }
  return omittedAudio(true)
}

export function convertChatAudio(block: RouterAudioBlock, enabled?: boolean): OpenAIChatInputAudio | AnthropicTextBlock {
  if (enabled !== true) return omittedAudio(false)
  const source = block.source
  if (source?.type === 'base64' && typeof source.data === 'string' && source.data) {
    const mime = containerType(source.media_type)
    const format = mime === 'audio/wav' ? 'wav' : mime === 'audio/mpeg' ? 'mp3' : undefined
    if (format) return { type: 'input_audio', input_audio: { data: source.data, format } }
  }
  return omittedAudio(true)
}

export function omittedAudio(enabled: boolean): AnthropicTextBlock {
  const reason = enabled ? 'invalid or unsupported audio format' : 'this route does not accept audio'
  console.warn(`[openai-compat] Audio omitted: ${reason}`)
  return { type: 'text', text: `[Audio omitted: ${reason}.]` }
}
