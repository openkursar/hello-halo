import { createDecoder } from '../ffmpeg'
import { probe } from '../probe'
import type { MediaInfo, MediaOptions } from '../types'

const frameBytes = 160 * 90
const frameLimit = 4096
const rate = 16000
const sampleBytes = 4
const packetStats = ['-stats_mux_pre', 'pipe:2', '-stats_mux_pre_fmt', '{n} {pts} {tb} {size}']

interface ScanRequest {
  start: number
  end: number
  audioTrack?: number
  video: boolean
  audio: boolean
}

interface ScanSink {
  info(info: MediaInfo): void
  frame(time: number, gray: Uint8Array): void
  samples(time: number, pcm: Uint8Array): void
}

// Packet stats and bytes arrive independently. Bound skew in either direction and reject unmatched tails.
function packetStream(origin: number, signal: AbortSignal | undefined, emit: (time: number, bytes: Buffer) => void) {
  const packets: { time: number; size: number }[] = []
  const chunks: Buffer[] = []
  let buffered = 0
  let partial = ''
  let sequence = 0
  let previous = -Infinity
  function drain() {
    while (packets.length && packets[0].size <= buffered) {
      signal?.throwIfAborted()
      const { time, size } = packets.shift()!
      const bytes = Buffer.allocUnsafeSlow(size)
      let offset = 0
      while (offset < size) {
        const chunk = chunks[0]
        const used = chunk.copy(bytes, offset)
        if (used === chunk.length) chunks.shift()
        else chunks[0] = chunk.subarray(used)
        offset += used
      }
      buffered -= size
      emit(time, bytes)
    }
    if (buffered > 2 * 1024 * 1024 || packets.length > 4096) throw new Error('Media packet timing fell out of sync.')
  }
  return {
    data(chunk: Buffer) {
      chunks.push(chunk)
      buffered += chunk.length
      drain()
    },
    status(chunk: string) {
      const lines = (partial + chunk).split(/\r?\n/)
      partial = lines.pop()!
      if (partial.length > 128) throw new Error('Invalid media packet status.')
      for (const line of lines) {
        const match = /^(\d+) (-?\d+) (\d+)\/(\d+) (\d+)$/.exec(line)
        if (!match) throw new Error('Media packet timing is unavailable.')
        const [index, pts, num, den, size] = match.slice(1).map(Number)
        const ticks = Math.sign(origin) * Math.round(Math.abs(origin) * den / num)
        const time = (pts - ticks) * num / den
        if (index !== sequence++ || !Number.isSafeInteger(pts) || !Number.isFinite(time) || time < previous ||
            !size || size > 1024 * 1024) throw new Error('Invalid media packet sequence, timestamp or size.')
        previous = time
        packets.push({ time, size })
      }
      drain()
    },
    finish() {
      if (partial || buffered || packets.length) throw new Error('Incomplete media packet stream.')
    }
  }
}

/** Called inside a worker with a slot already reserved by the host. Times are absolute playback seconds. */
export async function scanMedia(path: string, request: ScanRequest, options: MediaOptions, sink: ScanSink): Promise<{
  info: MediaInfo; end: number; frames: number; audioEnd?: number; more: boolean
}> {
  options.signal?.throwIfAborted()
  const { start, end: requestedEnd, audioTrack = 0, video, audio } = request
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(requestedEnd) || requestedEnd <= start ||
      requestedEnd > 86400 * 365 || !Number.isInteger(audioTrack) || audioTrack < 0 || audioTrack > 63 || (!video && !audio)) {
    throw new Error('Invalid media analysis range or track.')
  }
  const decode = await createDecoder(path, options)
  const { info, origin, preroll } = await probe(decode)
  if (audio && info.hasAudio && audioTrack >= info.audioTracks) throw new Error('Requested audio track is unavailable.')
  sink.info(info)
  options.signal?.throwIfAborted()
  let end = Math.min(requestedEnd, start + 90)
  let frames = 0
  let audioEnd: number | undefined
  let nextFrame: number | undefined
  if (video && info.hasVideo) {
    let last = -Infinity
    await decode({
      start, end, preroll, maxBytes: (frameLimit + 1) * frameBytes,
      output: [
        '-map', '0:V:0', '-vf', `select='gte((pts-round(${origin.toFixed(6)}/TB))*TB,${start.toFixed(9)}-0.000000001)',scale=160:90,format=gray`,
        '-frames:v', String(frameLimit + 1), '-fps_mode', 'passthrough', '-enc_time_base', 'filter',
        ...packetStats, '-c:v', 'rawvideo', '-f', 'rawvideo'
      ],
      stream: packetStream(origin, options.signal, (time, bytes) => {
        if (bytes.length !== frameBytes || time < start - 1e-8) throw new Error('Invalid analysis frame.')
        if (time >= end - 1e-9) return
        if (frames === frameLimit) {
          if (time === last) throw new Error('Repeated frame times cross the page boundary. Try a shorter range.')
          nextFrame = time
          return
        }
        last = time
        frames++
        sink.frame(time, bytes)
      })
    })
    if (nextFrame !== undefined) end = nextFrame
  }
  const first = Math.round(start * rate)
  const until = Math.round(end * rate)
  if (audio && info.hasAudio && until > first) {
    const filters = [
      `asetpts=PTS-round(${origin.toFixed(6)}/TB)`, `aresample=${rate}`,
      // Keep the PTS offset from sample count N until it moves by more than one Matroska tick.
      // Unlike async resampling, this preserves actual gaps without manufacturing silence.
      "asetpts='N+if(eq(N,0)+gt(abs(PTS-N-ld(0)),0.001*SR),st(0,PTS-N),ld(0))'",
      `atrim=start_pts=${first}:end_pts=${until}`
    ]
    await decode({
      start, end, preroll, maxBytes: (until - first) * sampleBytes,
      output: [
        '-map', `0:a:${audioTrack}`, '-af', filters.join(','), '-ar', String(rate), '-ac', '2',
        ...packetStats, '-c:a', 'pcm_s16le', '-f', 's16le'
      ],
      stream: packetStream(0, options.signal, (time, bytes) => {
        const tick = Math.round(time * rate)
        const stop = tick + bytes.length / sampleBytes
        if (bytes.length % sampleBytes || tick < first || stop > until || (audioEnd !== undefined && time < audioEnd)) {
          throw new Error('Invalid or overlapping audio analysis packet.')
        }
        audioEnd = stop / rate
        sink.samples(time, bytes)
      })
    })
  }
  return { info, end, frames, audioEnd, more: nextFrame !== undefined || end < Math.min(requestedEnd, info.duration ?? Infinity) }
}
