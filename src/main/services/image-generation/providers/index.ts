import type { ResolvedImageSource } from '../../ai-sources'
import { isProxyRequiredError, proxyFetch } from '../../proxy-fetch'
import { chatGPTBody, readChatGPT } from './chatgpt'
import { imagesBody, readImages } from './images'
import { ImageProviderError } from './response'

export { ImageProviderError }

export interface ImageRequest {
  prompt: string
  size?: string
  references: Array<{ bytes: Buffer; mime: string }>
  signal: AbortSignal
  isCurrent?: () => boolean
}

export async function generateImage(source: ResolvedImageSource, request: ImageRequest): Promise<Buffer> {
  const { signal } = request
  const chatGPT = source.kind === 'chatgpt'
  const endpoint = chatGPT ? 'responses' : request.references.length ? 'images/edits' : 'images/generations'
  const url = `${source.baseUrl}/${endpoint}`
  if (chatGPT && (url !== 'https://chatgpt.com/backend-api/codex/responses' || !source.responsesModel)) {
    throw new ImageProviderError('Invalid ChatGPT image source configuration.')
  }
  let response: Response | undefined
  try {
    signal.throwIfAborted()
    const headers = new Headers(source.headers)
    headers.set('Accept', chatGPT ? 'text/event-stream' : 'application/json')
    headers.set('Content-Type', 'application/json')
    const body = chatGPT ? chatGPTBody(source, request) : await imagesBody(source, request, headers)
    signal.throwIfAborted()
    if (request.isCurrent && !request.isCurrent()) throw new ImageProviderError('The image account changed before sending. Check the image service in Settings.')
    response = await proxyFetch(url, { method: 'POST', headers, body, signal, redirect: 'manual' }, {
      guarded: chatGPT, privateDiagnostics: true
    })
    if (!response.ok) {
      const { status } = response
      const advice = status === 401 || status === 403 ? 'Check sign-in and image permissions.'
        : status === 429 ? 'Check quota or wait before trying again.'
        : status >= 500 ? 'The provider is unavailable.' : 'Check the image source, model and request.'
      throw new ImageProviderError(`Image request failed (HTTP ${status}). ${advice}`)
    }
    return await (chatGPT ? readChatGPT(response) : readImages(response))
  } catch (error) {
    if (signal.aborted) throw new ImageProviderError('The image request was cancelled or timed out.')
    if (error instanceof ImageProviderError) throw error
    if (isProxyRequiredError(error)) throw new ImageProviderError('Check the required proxy for the ChatGPT account.')
    throw new ImageProviderError('Could not complete the image request. Check the provider connection and proxy.')
  } finally {
    if (response?.body) void response.body.cancel().catch(() => console.warn('[ImageGeneration] Response cleanup failed'))
  }
}
