import { nativeImage } from 'electron'
import { setImmediate as yieldToMain } from 'node:timers/promises'
import { MAX_IMAGE_DIMENSION, MAX_IMAGE_SIZE } from '../../../../shared/constants/chat-attachments'
import { detectImageMediaType } from '../../../../shared/image-media-type'
import type { ImageAttachment, ImageMediaType } from '../../../../shared/types/image-attachment'
import { Semaphore } from '../concurrency'

const MIN_COMPRESS_BYTES = 512 * 1024
const MAX_DECODE_EDGE = 16_384
// Allow phone-camera resolution for light inputs, limit denser images to 4K.
const MAX_DECODE_PIXELS = 4096 * 3072
const MAX_DENSE_PIXELS = 4096 * 2160
const JPEG_QUALITY = 90
let decodeSlot: Semaphore | undefined

// Batches retain attachment identity, not array positions. Never serialize
// the derived copy into a user's transcript or pass it to OCR.
const visionCopies = new WeakMap<ImageAttachment, ImageAttachment>()

export async function inboundImage(
  bytes: Buffer,
  metadata: Pick<ImageAttachment, 'id' | 'name' | 'mediaType'>,
  instanceId: string,
): Promise<ImageAttachment> {
  const original: ImageAttachment = { ...metadata, type: 'image', size: bytes.length, data: bytes.toString('base64') }
  try {
    const smaller = await compressImage(bytes, metadata.mediaType)
    if (smaller) {
      visionCopies.set(original, { ...original, mediaType: 'image/jpeg', size: smaller.length, data: smaller.toString('base64') })
    }
  } catch (err) {
    console.warn(`[ImImage:${instanceId}] Compression failed, using original: type=${metadata.mediaType} bytes=${bytes.length}`, err)
  }
  return original
}

export function imagesForVision(images?: ImageAttachment[]): ImageAttachment[] | undefined {
  if (!images?.some(image => visionCopies.has(image))) return images
  return images.map(image => visionCopies.get(image) ?? image)
}

async function compressImage(bytes: Buffer, mediaType: ImageMediaType): Promise<Buffer | undefined> {
  if (bytes.length < MIN_COMPRESS_BYTES || bytes.length > MAX_IMAGE_SIZE) return
  const size = staticImageSize(bytes, mediaType)
  if (!size) return
  const { width, height } = size
  const longest = Math.max(width, height)
  const pixelLimit = bytes.length > 3 * 1024 * 1024 ? MAX_DENSE_PIXELS : MAX_DECODE_PIXELS
  if (!width || !height || longest > MAX_DECODE_EDGE || width * height > pixelLimit) return
  const ratio = Math.min(1, MAX_IMAGE_DIMENSION / longest)
  if (ratio === 1 && bytes.length < 1024 * 1024) return

  // nativeImage decodes synchronously. Bound the bitmap before allocating it,
  // share one slot across bots and let other events run between codec calls.
  const slot = decodeSlot ??= new Semaphore(1)
  if (slot.waitingCount >= 3) throw new Error('Image decoder busy')
  await slot.acquire()
  try {
    await yieldToMain()
    const source = nativeImage.createFromBuffer(bytes)
    if (source.isEmpty()) throw new Error('Could not decode image')
    await yieldToMain()
    const image = ratio === 1 ? source : source.resize({
      width: Math.max(1, Math.round(width * ratio)),
      height: Math.max(1, Math.round(height * ratio)),
      quality: 'better',
    })
    if (image.isEmpty()) throw new Error('Could not resize image')
    // Screenshots often carry an alpha channel but no transparent pixels.
    if (mediaType === 'image/png' && !isOpaque(image.toBitmap())) return
    await yieldToMain()
    const encoded = image.toJPEG(JPEG_QUALITY)
    if (detectImageMediaType(encoded) !== 'image/jpeg') throw new Error('Could not encode image')
    // A dense text screenshot can be smaller and clearer in its original PNG.
    if (encoded.length <= bytes.length * 0.9) return encoded
  } finally {
    slot.release()
  }
}

function isOpaque(bitmap: Buffer): boolean {
  for (let i = 3; i < bitmap.length; i += 4) {
    if (bitmap[i] !== 255) return false
  }
  return bitmap.length > 0
}

/** nativeImage ignores orientation metadata and cannot preserve animation. */
function staticImageSize(bytes: Buffer, mediaType: ImageMediaType): Electron.Size | undefined {
  if (mediaType === 'image/png') {
    if (bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') return
    if (bytes.includes('acTL') || bytes.includes('eXIf')) return
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  }
  if (mediaType !== 'image/jpeg' || bytes.includes('Exif\0\0')) return

  // Skip length-prefixed JPEG segments up to the first frame, never scan pixel data.
  for (let offset = 2; offset < 64 * 1024 && offset + 9 <= bytes.length;) {
    if (bytes[offset] !== 0xff) return
    const marker = bytes[offset + 1]
    const length = bytes.readUInt16BE(offset + 2)
    if (length < 2 || offset + 2 + length > bytes.length) return
    if (marker >= 0xc0 && marker <= 0xc2 && length >= 8) {
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) }
    }
    // Only tables, application data and comments have lengths we can safely skip.
    if (!(marker >= 0xe0 && marker <= 0xef) && marker !== 0xdb && marker !== 0xc4 && marker !== 0xdd && marker !== 0xfe) return
    offset += 2 + length
  }
}
