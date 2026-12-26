import { mediaProtocol } from '../../../shared/constants/media-protocol'
import { hasAudioInput, isMediaTimestamp, omittedAudio } from '../converters/audio'
import type { ProviderAdapter } from '../server/provider-adapters'
import type {
  OpenAIChatMessage, OpenAIResponsesInputAudio, OpenAIResponsesInputContentPart, OpenAIResponsesInputItem
} from '../types'

type DashScopePart = Exclude<OpenAIResponsesInputContentPart, OpenAIResponsesInputAudio>
  | { type: 'input_audio'; data: string; format: 'wav' | 'mp3' }

function audioPart(part: OpenAIResponsesInputAudio): DashScopePart {
  if ('audio_url' in part) {
    if (part.audio_url.startsWith('data:audio/wav;base64,')) return { type: 'input_audio', data: part.audio_url, format: 'wav' }
    if (part.audio_url.startsWith('data:audio/mpeg;base64,')) return { type: 'input_audio', data: part.audio_url, format: 'mp3' }
  }
  return { type: 'input_text', text: omittedAudio(true).text }
}

// If any sibling must move, keeping the others inline would reorder them.
function mediaGroup(items: OpenAIResponsesInputItem[], start: number) {
  let end = start
  let move = false
  let count = 0
  while (end < items.length) {
    const item = items[end]
    if (item.type !== 'function_call_output') break
    end++
    if (!Array.isArray(item.output)) continue
    const audio = item.output.some(part => part.type === 'input_audio')
    move ||= audio
    if (audio || item.output.some(part => part.type === 'input_image')) count++
  }
  return { end, move, numbered: count > 1, ordinal: 0 }
}

// DashScope accepts audio only on user messages. Keep mixed media in order,
// after all parallel results, and leave arbitrary text at tool authority.
function responsesInput(items: OpenAIResponsesInputItem[]): unknown[] {
  const result: unknown[] = []
  let pending: DashScopePart[] = []
  const flush = () => {
    if (!pending.length) return
    result.push({ type: 'message', role: 'user', content: pending })
    pending = []
  }
  let group: ReturnType<typeof mediaGroup> | undefined
  for (const [position, item] of items.entries()) {
    if (item.type === 'function_call_output') {
      if (!group || position >= group.end) group = mediaGroup(items, position)
      if (!group.move || !Array.isArray(item.output)) {
        result.push(item)
        continue
      }
      const text: string[] = []
      const start = pending.length
      let marker = ''
      for (const [index, part] of item.output.entries()) {
        if (part.type === 'input_text') {
          text.push(part.text)
          continue
        }
        const media = part.type === 'input_audio' ? audioPart(part) : part
        if (media.type === 'input_text') {
          text.push(media.text)
          continue
        }
        if (group.numbered && pending.length === start) {
          marker = `[Tool media ${++group.ordinal}]`
          pending.push({ type: 'input_text', text: marker })
        }
        const label = item.output[index - 1]
        if (label?.type === 'input_text' && isMediaTimestamp(label.text, media.type === 'input_image' ? 'image' : 'audio')) {
          pending.push(label)
          text.pop()
        }
        pending.push(media)
      }
      if (marker) text.push(`${marker} Attached in the following user message.`)
      result.push({ ...item, output: text.join('\n') || 'Media attached in the following user message.' })
      continue
    }
    if (item.type !== 'function_call' && item.role === 'user' && Array.isArray(item.content)
      && (pending.length || item.content.some(part => part.type === 'input_audio'))) {
      for (const part of item.content) pending.push(part.type === 'input_audio' ? audioPart(part) : part)
      flush()
      continue
    }
    flush()
    result.push(item)
  }
  flush()
  return result
}

// https://help.aliyun.com/zh/model-studio/qwen-omni#qwen38-responses
export const dashScopeAdapter: ProviderAdapter = {
  id: 'dashscope',
  name: 'DashScope',
  match: url => mediaProtocol(url) === 'dashscope',
  transformRequest(body) {
    if (Array.isArray(body.input)) {
      if (hasAudioInput({ input: body.input })) body.input = responsesInput(body.input)
    } else if (Array.isArray(body.messages)) {
      if (typeof body.model === 'string' && /^qwen3\.5-omni-(?:flash|plus)(?:-|$)/i.test(body.model)) {
        body.stream = true
        body.stream_options = { include_usage: true }
        body.modalities = ['text']
      }
      for (const message of body.messages as OpenAIChatMessage[]) {
        if (message.role !== 'user' || !Array.isArray(message.content)) continue
        for (const part of message.content) {
          if (part.type === 'input_audio') part.input_audio.data = `data:;base64,${part.input_audio.data}`
        }
      }
    }
  }
}
