import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'

export function imageBudgetPng(seed: number): Buffer {
  const chunk = (name: string, data: Buffer) => {
    const type = Buffer.from(name)
    const body = Buffer.concat([type, data])
    let crc = 0xffffffff
    for (const byte of body) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
    const header = Buffer.alloc(4)
    header.writeUInt32BE(data.length)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
    return Buffer.concat([header, body, checksum])
  }
  const width = 768
  const height = 640
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const pixels = Buffer.alloc((width * 3 + 1) * height)
  createHash('shake256', { outputLength: pixels.length }).update(`image-budget-${seed}`).digest().copy(pixels)
  for (let row = 0; row < height; row++) pixels[row * (width * 3 + 1)] = 0
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))])
}

export function imageDigest(data: string) {
  return createHash('sha256').update(data).digest('hex')
}
