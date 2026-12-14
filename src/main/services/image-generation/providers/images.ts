import type { ResolvedImageSource } from '../../ai-sources'
import type { ImageRequest } from './index'
import { decodeImage, ImageProviderError, parseJson, readChunks } from './response'

export async function imagesBody(source: ResolvedImageSource, request: ImageRequest, headers: Headers): Promise<string | ArrayBuffer> {
  const { prompt, references, size } = request
  const { model } = source
  const fields = { model, prompt, size, n: 1 }
  if (!references.length) return JSON.stringify(fields)

  const form = new FormData()
  for (const [name, value] of Object.entries(fields)) {
    if (value !== undefined) form.set(name, String(value))
  }
  references.forEach(({ bytes, mime }, index) => {
    const image = new Blob([new Uint8Array(bytes)], { type: mime })
    form.append(references.length === 1 ? 'image' : 'image[]', image, `image-${index}.${mime.slice(6)}`)
  })
  // The Node proxy transport needs serialized bytes, including the matching multipart boundary.
  const multipart = new Response(form)
  headers.set('Content-Type', multipart.headers.get('Content-Type')!)
  return multipart.arrayBuffer()
}

export async function readImages(response: Response): Promise<Buffer> {
  const chunks: string[] = []
  for await (const chunk of readChunks(response)) chunks.push(chunk)
  const result = parseJson<{ data?: { b64_json?: string; url?: string }[] }>(chunks.join(''))
  const image = result.data?.[0]
  if (!image?.b64_json && image?.url) {
    throw new ImageProviderError('This image provider returned a URL. Configure it to return inline base64 image data.')
  }
  return decodeImage(image?.b64_json)
}
