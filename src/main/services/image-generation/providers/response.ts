const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024

export class ImageProviderError extends Error {}

export async function* readChunks(response: Response, maxBytes = MAX_RESPONSE_BYTES): AsyncGenerator<string> {
  if (!response.body) throw new ImageProviderError('The image provider returned an empty response.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      total += value.length
      if (total > maxBytes) throw new ImageProviderError('The image response exceeded the size limit.')
      yield decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

export function parseJson<T>(data: string): T {
  try {
    const value = JSON.parse(data)
    if (value && typeof value === 'object') return value
  } catch {
    // JSON parser messages may quote the request or image.
  }
  throw new ImageProviderError('The image provider returned an invalid response.')
}

export function decodeImage(data: unknown): Buffer {
  if (typeof data !== 'string' || !data) throw new ImageProviderError('The provider returned no image data.')
  const encoded = data.replace(/^data:image\/(png|jpeg|webp);base64,/, '')
  if (encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) throw new ImageProviderError('The image exceeds 20 MiB.')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    throw new ImageProviderError('The provider returned invalid image data.')
  }
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length > MAX_IMAGE_BYTES) throw new ImageProviderError('The image exceeds 20 MiB.')
  return bytes
}
