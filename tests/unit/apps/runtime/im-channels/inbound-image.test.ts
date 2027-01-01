import { afterEach, describe, expect, it, vi } from 'vitest'
import { imagesForVision, inboundImage } from '../../../../../src/main/apps/runtime/im-channels/inbound-image'
import type { ImageMediaType } from '../../../../../src/shared/types/image-attachment'

async function prepare(bytes: Buffer, mediaType: ImageMediaType, instanceId: string) {
  const original = await inboundImage(bytes, { id: 'same', name: 'screen.png', mediaType }, instanceId)
  expect(original.data === bytes.toString('base64')).toBe(true)
  expect(original.mediaType).toBe(mediaType)
  return original
}

const decode = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ nativeImage: { createFromBuffer: decode } }))

// Real header layouts; the platform codec is the only stand-in.
function png(width: number, height: number, chunk = 'IDAT'): Buffer {
  const bytes = Buffer.alloc(1024 * 1024)
  bytes.write('89504e470d0a1a0a0000000d49484452', 'hex')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  bytes.set([8, 6], 24)
  bytes.write(chunk, 37)
  return bytes
}

function jpeg(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(1024 * 1024)
  bytes.write('ffd8ffe000104a46494600010100000100010000ffc0001108', 'hex')
  bytes.writeUInt16BE(height, 25)
  bytes.writeUInt16BE(width, 27)
  return bytes
}

function image(encoded: Buffer = Buffer.from('ffd8ffdb00040203ffd9', 'hex'), alpha = 255) {
  return {
    isEmpty: () => false,
    resize: vi.fn().mockReturnThis(),
    toBitmap: () => Buffer.from([1, 1, 1, 255, 1, 1, 1, alpha]),
    toJPEG: vi.fn(() => encoded),
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  decode.mockReset()
})

describe('model copies of inbound IM images', () => {
  it('fits an opaque RGBA screenshot and a portrait photo without overlapping their bitmaps', async () => {
    const screen = image()
    const photo = image(Buffer.from('ffd8ffdb00041122ffd9', 'hex'))
    decode.mockReturnValueOnce(screen).mockReturnValueOnce(photo)
    const [first, second] = await Promise.all([
      prepare(png(3840, 2160), 'image/png', 'one'),
      prepare(jpeg(1800, 3200), 'image/jpeg', 'two'),
    ])
    expect(screen.resize).toHaveBeenCalledWith(expect.objectContaining({ width: 1568, height: 882 }))
    expect(photo.resize).toHaveBeenCalledWith(expect.objectContaining({ width: 882, height: 1568 }))
    expect(screen.toJPEG.mock.invocationCallOrder[0]).toBeLessThan(decode.mock.invocationCallOrder[1])
    const restored = JSON.parse(JSON.stringify(first))
    const batch = [[second], [restored, first]].flat()
    const copies = imagesForVision(batch)!
    expect(copies[1]).toBe(restored)
    expect(copies[0].data).toBe(photo.toJPEG.mock.results[0].value.toString('base64'))
    expect(copies[2].data).toBe(screen.toJPEG.mock.results[0].value.toString('base64'))
    expect(copies[2].mediaType).toBe('image/jpeg')
    expect(copies[2].size).toBe(Buffer.from(copies[2].data, 'base64').length)
    expect(batch[2]).toEqual(restored)
    expect(imagesForVision([first])![0]).toBe(copies[2])
  })

  it('compresses a heavy image already within the dimension limit without enlarging it', async () => {
    const small = image()
    decode.mockReturnValueOnce(small)
    const original = await prepare(png(1440, 1100), 'image/png', 'one')
    expect(small.resize).not.toHaveBeenCalled()
    expect(imagesForVision([original])![0].mediaType).toBe('image/jpeg')
  })

  it('keeps small, animated, oriented, unsafe and malformed inputs out of the decoder', async () => {
    const oriented = jpeg(3000, 2000)
    oriented.write('Exif\0\0', 6)
    const broken = jpeg(3000, 2000)
    broken.writeUInt16BE(0, 4)
    for (const [original, type] of [
      [png(500, 400).subarray(0, 2048), 'image/png'],
      [png(2100, 1800, 'acTL'), 'image/png'],
      [png(2100, 1800, 'eXIf'), 'image/png'],
      [png(5000, 5000), 'image/png'],
      [png(0, 1800), 'image/png'],
      [jpeg(65000, 32), 'image/jpeg'],
      [oriented, 'image/jpeg'],
      [broken, 'image/jpeg'],
      [Buffer.alloc(1024 * 1024, 'GIF89a'), 'image/gif'],
      [Buffer.alloc(1024 * 1024, 'RIFF....WEBP'), 'image/webp'],
    ] as const) {
      const result = await prepare(original, type, 'one')
      expect(imagesForVision([result])![0]).toBe(result)
    }
    expect(decode).not.toHaveBeenCalled()
  })

  it('preserves transparency, avoids larger output and falls back after codec failures', async () => {
    const original = png(2560, 1440)
    const transparent = image(undefined, 128)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    decode.mockReturnValueOnce(transparent)
      .mockReturnValueOnce(image(jpeg(1568, 882)))
      .mockReturnValueOnce({ isEmpty: () => true })
      .mockReturnValueOnce(image(Buffer.from('wrong format')))
      .mockImplementationOnce(() => { throw new Error('decode failed') })
      .mockReturnValueOnce(image())
    for (let i = 0; i < 5; i++) {
      const result = await prepare(original, 'image/png', 'one')
      expect(imagesForVision([result])![0]).toBe(result)
    }
    expect(transparent.toJPEG).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(3)
    const retry = await prepare(original, 'image/png', 'one')
    expect(imagesForVision([retry])![0].mediaType).toBe('image/jpeg')
  })
})
