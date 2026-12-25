import type { AnthropicContentBlock, AnthropicMessage } from '../types'
import type { RequestInterceptor } from './types'

const UNSUPPORTED_IMAGE_PLACEHOLDER = '[Image omitted: the current model cannot view images. Do not infer its contents; use a text description or OCR to inspect it.]'

function withoutImages(blocks: AnthropicContentBlock[], insideTool = false): AnthropicContentBlock[] {
  let result: AnthropicContentBlock[] | undefined
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'image') {
      result ??= blocks.slice()
      result[index] = {
        type: 'text', text: UNSUPPORTED_IMAGE_PLACEHOLDER,
        ...(block.cache_control ? { cache_control: block.cache_control } : {})
      }
    } else if (!insideTool && block.type === 'tool_result' && Array.isArray(block.content)) {
      const content = withoutImages(block.content, true)
      if (content !== block.content) {
        result ??= blocks.slice()
        result[index] = { ...block, content }
      }
    }
  }
  return result ?? blocks
}

// Transport limits apply before parsing. Only non-vision passthrough needs filtering here.
export const imageBudgetInterceptor: RequestInterceptor = {
  name: 'image-budget',
  shouldIntercept(request, context) {
    return context.stripImages === true && Array.isArray(request.messages)
  },
  intercept(request) {
    let messages: AnthropicMessage[] | undefined
    for (const [index, message] of request.messages.entries()) {
      if (!Array.isArray(message.content)) continue
      const content = withoutImages(message.content)
      if (content === message.content) continue
      messages ??= request.messages.slice()
      messages[index] = { ...message, content }
    }
    return messages ? { handled: true, modified: { ...request, messages } } : { handled: false }
  }
}
