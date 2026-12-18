import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { detectImageMediaType } from '../../../shared/image-media-type'
import type { ImageAttachment } from '../../../shared/types/image-attachment'
import { isPathWithin } from '../../foundation/path-containment'

const MAX_BYTES = 20 * 1024 * 1024
export class ImageFileError extends Error {}

function inspect(bytes: Buffer) {
  const mime = detectImageMediaType(bytes)
  if (bytes.length > MAX_BYTES || bytes.length < 32 || !mime || mime === 'image/gif') {
    throw new ImageFileError('Expected a PNG, JPEG or WebP image up to 20 MiB.')
  }
  const valid = mime === 'image/png' ? bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.toString('ascii', bytes.length - 8, bytes.length - 4) === 'IEND'
    : mime === 'image/jpeg' ? bytes.readUInt16BE(bytes.length - 2) === 0xffd9
      : bytes.readUInt32LE(4) + 8 === bytes.length
  if (!valid) throw new ImageFileError('The image is incomplete or damaged.')
  return { mime, bytes }
}

async function readWorkspaceImage(root: string, input: string, remaining: number, signal: AbortSignal) {
  const path = await realpath(resolve(root, input))
  if (!isPathWithin(path, root) || !(await lstat(path)).isFile()) {
    throw new ImageFileError('Use an image file inside this workspace or an image attached to this message.')
  }
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > remaining) throw new ImageFileError('Reference images must be files totaling at most 20 MiB.')
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new ImageFileError('The reference changed while it was being read.')
      offset += bytesRead
    }
    return bytes
  } finally {
    await file.close()
  }
}

export async function readReferences(root: string, inputs: string[], images: readonly ImageAttachment[], signal: AbortSignal) {
  const result = []
  let remaining = MAX_BYTES
  for (const input of inputs) {
    signal.throwIfAborted()
    const attachment = /^attachment:([1-9]\d*)$/.exec(input)
    let bytes: Buffer
    if (attachment) {
      const data = images[Number(attachment[1]) - 1]?.data
      if (!data) throw new ImageFileError('That attachment is unavailable. Ask for the original image again.')
      if (Buffer.byteLength(data, 'base64') > remaining) throw new ImageFileError('Reference images exceed 20 MiB in total.')
      bytes = Buffer.from(data, 'base64')
    } else {
      bytes = await readWorkspaceImage(root, input, remaining, signal)
    }
    remaining -= bytes.length
    result.push(inspect(bytes))
  }
  return result
}

export async function outputDirectory(workDir: string) {
  const root = await realpath(workDir)
  const directory = join(root, 'generated-images')
  await mkdir(directory, { recursive: true })
  if (!(await lstat(directory)).isDirectory() || !isPathWithin(directory, root)) {
    throw new ImageFileError('The generated-images folder must be a directory inside this workspace, not a link.')
  }
  return directory
}

export async function saveImage(directory: string, bytes: Buffer, signal: AbortSignal) {
  const { mime } = inspect(bytes)
  const extension = mime === 'image/jpeg' ? 'jpg' : mime.slice(6)
  const path = join(directory, `${randomUUID()}.${extension}`)
  const temporary = `${path}.part`
  signal.throwIfAborted()
  if (!(await lstat(directory)).isDirectory()) throw new ImageFileError('The output directory changed during generation.')
  try {
    await writeFile(temporary, bytes, { flag: 'wx', signal, mode: 0o600 })
    signal.throwIfAborted()
    await rename(temporary, path)
    return path
  } catch (error) {
    await unlink(temporary).catch((failure: NodeJS.ErrnoException) => {
      if (failure.code !== 'ENOENT') console.warn('[ImageGeneration] Cannot remove partial image', { code: failure.code })
    })
    throw error
  }
}
