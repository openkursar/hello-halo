import { spawn } from 'node:child_process'
import { constants, type BigIntStats } from 'node:fs'
import { open, lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { MediaOptions } from './types'

// Exclude playlists, manifests, image sequences and demuxers that open other resources.
const containers = [
  'mov,mp4,m4a,3gp,3g2,mj2', 'matroska,webm', 'mpegts', 'mpeg', 'mxf', 'avi', 'asf',
  'flv', 'ogg', 'wav', 'aiff', 'flac', 'mp3', 'aac', 'ac3', 'eac3', 'caf', 'w64', 'amr', 'ape', 'wv'
].join(',')

interface Job {
  start?: number
  end?: number
  output: string[]
  maxBytes: number
  probe?: boolean
  preroll?: number
  stream?: { data(chunk: Buffer): void; status(chunk: string): void; finish(): void }
}

export type Decode = (job: Job) => Promise<{ data: Buffer; log: string }>

function fileError(error: NodeJS.ErrnoException): never {
  throw new Error(`Cannot open local media (${error.code ?? 'unknown'}).`)
}

export async function createDecoder(path: string, options: MediaOptions): Promise<Decode> {
  if (!isAbsolute(path) || /^[/\\]{2}/.test(path) || path.includes('\0')) {
    throw new Error('Expected an absolute local media file path.')
  }
  const inspect = () => lstat(path, { bigint: true }).catch(fileError)
  const source = await inspect()
  if (!source.isFile()) throw new Error('Expected one regular media file, not a link or device.')
  const verify = (current: BigIntStats) => {
    if (!current.isFile() || current.ino !== source.ino || current.dev !== source.dev ||
        current.size !== source.size || current.mtimeNs !== source.mtimeNs || current.ctimeNs !== source.ctimeNs) {
      throw new Error('Media file changed while reading. Retry with a stable file.')
    }
  }
  const deadline = Date.now() + 45_000
  return async job => {
    options.signal?.throwIfAborted()
    // Reopen for independent seek offsets. Only the validated descriptor reaches the child.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(fileError)
    try {
      verify(await file.stat({ bigint: true }).catch(fileError))
      const result = await run(file.fd, options, job, deadline - Date.now())
      verify(await inspect())
      options.signal?.throwIfAborted()
      return result
    } finally {
      await file.close().catch(fileError)
    }
  }
}

function run(fd: number, { ffmpegPath, signal }: MediaOptions, job: Job, timeout: number): ReturnType<Decode> {
  signal?.throwIfAborted()
  const timedOut = new Error('Media read timed out. Try a shorter range or fewer frames.')
  if (timeout <= 0) throw timedOut
  // Keep a little preroll so seeking never rounds past the requested source PTS.
  const seek = Math.max(0, (job.start ?? 0) - (job.preroll ?? 0.25))
  const args = [
    // Fatal diagnostics and packet stats share stderr; -xerror still fails the job on decode errors.
    '-nostdin', '-hide_banner', '-nostats', '-loglevel', job.probe ? 'info' : 'fatal', '-xerror',
    '-max_alloc', '268435456', '-max_pixels', '36000000', '-max_streams', '64',
    '-threads', '2', '-filter_threads', '2', '-probesize', '8388608', '-analyzeduration', '5000000',
    '-copyts', ...(seek ? ['-ss', seek.toFixed(6)] : []),
    ...(job.end === undefined ? [] : ['-t', (job.end - seek + 0.25).toFixed(6)]),
    '-protocol_whitelist', 'fd', '-format_whitelist', containers, '-i', 'fd:',
    '-map_metadata', '-1', '-map_chapters', '-1', '-threads', '1', ...job.output, 'pipe:1'
  ]
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      windowsHide: true, stdio: [fd, 'pipe', 'pipe'],
      env: { LC_ALL: 'C', SystemRoot: process.env.SystemRoot }
    })
    let failure: Error | undefined
    const stop = (reason: Error) => {
      if (!failure) {
        failure = reason
        child.kill('SIGKILL')
      }
    }
    const abort = () => stop(new DOMException('Media read cancelled.', 'AbortError'))
    const timer = setTimeout(() => stop(timedOut), timeout)
    signal?.addEventListener('abort', abort, { once: true })
    const data: Buffer[] = []
    let size = 0
    let log = ''
    let statusSize = 0
    const consume = (action: () => void) => {
      if (failure) return
      try {
        action()
      } catch (error) {
        stop(error instanceof Error ? error : new Error('Media stream processing failed.'))
      }
    }
    child.stdout!.on('data', (chunk: Buffer) => consume(() => {
      size += chunk.length
      if (size > job.maxBytes) throw new Error('Media output too large. Try a shorter range or fewer frames.')
      if (job.stream) job.stream.data(chunk)
      else data.push(chunk)
    }))
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => consume(() => {
      statusSize += chunk.length
      if (statusSize > (job.stream ? 1024 : 256) * 1024) throw new Error('Excessive media metadata or decode errors.')
      if (job.stream) job.stream.status(chunk)
      else log += chunk
    }))
    child.stdout!.on('error', () => stop(new Error('Cannot read decoded media.')))
    child.stderr!.on('error', () => stop(new Error('Cannot read decoder status.')))
    child.on('error', () => stop(new Error('Cannot start the local media decoder.')))
    child.once('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (code === 0 && job.stream) consume(() => job.stream!.finish())
      if (failure) reject(failure)
      else if (code !== 0) reject(new Error(`Media ${job.probe ? 'probe' : 'decode'} failed (${code}). Check file format and integrity.`))
      else resolve({ data: job.stream ? Buffer.alloc(0) : Buffer.concat(data, size), log })
    })
  })
}
