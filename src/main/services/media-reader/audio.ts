import type { Decode } from './ffmpeg'
import type { MediaResult } from './types'

const rate = 24000
const bytesPerSample = 4
export const audioPageSeconds = 30
export const maxAudioBytes = audioPageSeconds * rate * bytesPerSample + 44

export async function audioClip(decode: Decode, start: number, end: number, track: number, origin: number): Promise<MediaResult['audio']> {
  const first = Math.round(start * rate)
  const samples = Math.round(end * rate) - first
  if (samples <= 0) return undefined
  // Shift by the requested time, not STARTPTS. A delayed audio track must retain its leading gap.
  const filters = [
    `asetpts=PTS-round(${origin.toFixed(6)}/TB)`, `atrim=start=${start.toFixed(6)}:end=${end.toFixed(6)}`,
    `aresample=${rate}`, `asetpts=PTS-${first}`,
    `aresample=${rate}:async=1:first_pts=0:min_hard_comp=0.001`, `atrim=end_sample=${samples}`
  ]
  const { data } = await decode({
    start, end, maxBytes: samples * bytesPerSample,
    output: ['-map', `0:a:${track}`, '-af', filters.join(','), '-ar', String(rate), '-ac', '2', '-c:a', 'pcm_s16le', '-f', 's16le']
  })
  if (!data.length) return undefined
  // WAV muxed directly to a pipe has unknown chunk sizes, rejected by some readers.
  const bytes = Buffer.alloc(44 + data.length)
  bytes.write('RIFF', 0)
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(2, 22)
  bytes.writeUInt32LE(rate, 24)
  bytes.writeUInt32LE(rate * bytesPerSample, 28)
  bytes.writeUInt16LE(bytesPerSample, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(data.length, 40)
  data.copy(bytes, 44)
  return { start: first / rate, end: (first + data.length / bytesPerSample) / rate, bytes, mimeType: 'audio/wav' }
}
