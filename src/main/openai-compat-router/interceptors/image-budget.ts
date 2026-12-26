import type { AnthropicContentBlock, AnthropicMessage } from '../types'
import { omittedAudio } from '../converters/audio'
import type { InterceptorContext, RequestInterceptor } from './types'

const UNSUPPORTED_IMAGE_PLACEHOLDER = '[Image omitted: the current model cannot view images. Do not infer its contents; use a text description or OCR to inspect it.]'

function filterMedia(blocks: AnthropicContentBlock[], context: InterceptorContext, insideTool = false): AnthropicContentBlock[] {
  let result: AnthropicContentBlock[] | undefined
  for (const [index, block] of blocks.entries()) {
    if ((context.stripImages && block.type === 'image') || (context.stripAudio && block.type === 'audio')) {
      result ??= blocks.slice()
      result[index] = {
        type: 'text', text: block.type === 'audio' ? omittedAudio(false).text : UNSUPPORTED_IMAGE_PLACEHOLDER,
        ...(block.cache_control ? { cache_control: block.cache_control } : {})
      }
    } else if (!insideTool && block.type === 'tool_result' && Array.isArray(block.content)) {
      const content = filterMedia(block.content, context, true)
      if (content !== block.content) {
        result ??= blocks.slice()
        result[index] = { ...block, content }
      }
    }
  }
  return result ?? blocks
}

// Transport limits apply before parsing. OpenAI routes filter during conversion.
export const imageBudgetInterceptor: RequestInterceptor = {
  name: 'image-budget',
  shouldIntercept(request, context) {
    return (context.stripImages === true || context.stripAudio === true) && Array.isArray(request.messages)
  },
  intercept(request, context) {
    let messages: AnthropicMessage[] | undefined
    for (const [index, message] of request.messages.entries()) {
      if (!Array.isArray(message.content)) continue
      const content = filterMedia(message.content, context)
      if (content === message.content) continue
      messages ??= request.messages.slice()
      messages[index] = { ...message, content }
    }
    return messages ? { handled: true, modified: { ...request, messages } } : { handled: false }
  }
}
