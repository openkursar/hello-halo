import type { ResolvedImageSource } from '../../ai-sources'
import type { ImageRequest } from './index'
import { ImageProviderError, decodeImage, parseJson, readChunks } from './response'

export function chatGPTBody(source: ResolvedImageSource, request: ImageRequest): string {
  const { references, prompt, size } = request
  return JSON.stringify({
    model: source.responsesModel,
    instructions: 'Use image_generation exactly once to return one image matching the request. Do not respond with text.',
    input: [{ role: 'user', content: [
      { type: 'input_text', text: prompt },
      ...references.map(({ mime, bytes }) => ({
        type: 'input_image', image_url: `data:${mime};base64,${bytes.toString('base64')}`
      }))
    ] }],
    tools: [{ type: 'image_generation', model: source.model, action: references.length ? 'edit' : 'generate', size }],
    tool_choice: { type: 'image_generation' },
    parallel_tool_calls: false,
    store: false,
    stream: true
  })
}

interface OutputItem {
  type?: string
  status?: string
  result?: string
}

interface ImageEvent {
  type?: string
  item?: OutputItem
  response?: { output?: OutputItem[] }
}

function imageResult(item: OutputItem): boolean {
  return item?.type === 'image_generation_call' && (!item.status || item.status === 'completed') && !!item.result
}

export async function readChatGPT(response: Response): Promise<Buffer> {
  // The same base64 image can appear in both output_item.done and response.completed.
  const lines: string[] = []
  let pending: string | undefined
  let tail = ''
  for await (const chunk of readChunks(response, 64 * 1024 * 1024)) {
    let start = 0
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      const line = (tail + chunk.slice(start, end)).replace(/\r$/, '')
      tail = ''
      start = end + 1
      if (line.startsWith('data:')) lines.push(line.slice(5).trimStart())
      if (line || !lines.length) continue
      const data = lines.join('\n')
      lines.length = 0
      if (data === '[DONE]') throw new ImageProviderError('The ChatGPT stream ended without a completed response.')
      const event = parseJson<ImageEvent>(data)
      if (event.type === 'response.output_item.done' && event.item && imageResult(event.item)) {
        pending ??= event.item.result
      }
      if (event.type === 'response.completed') {
        const output = event.response?.output
        return decodeImage(pending ?? (Array.isArray(output) ? output.find(imageResult)?.result : undefined))
      }
      if (['error', 'response.failed', 'response.incomplete'].includes(event.type ?? '')) {
        throw new ImageProviderError('ChatGPT could not complete image generation. Check the account and request.')
      }
    }
    tail += chunk.slice(start)
  }
  throw new ImageProviderError('The ChatGPT stream ended without a completed image.')
}
