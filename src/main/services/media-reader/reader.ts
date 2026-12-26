import { audioClip, audioPageSeconds, maxAudioBytes } from './audio'
import { createDecoder } from './ffmpeg'
import { probe } from './probe'
import type { MediaOptions, MediaRequest, MediaResult } from './types'
import { readFrames } from './video'

const maxBytes = 8 * 1024 * 1024
let running = 0

function integer(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max
}

function validTime(time: number): boolean {
  return Number.isFinite(time) && time >= 0 && time <= 86400 * 365
}

function validate(request: MediaRequest): void {
  const { mode, start = 0, end, times, limit = 5, skip = 0, interval, crop } = request
  if (!['info', 'overview', 'audio', 'both', 'frames'].includes(mode) ||
      !integer(limit, 1, 5) || !integer(request.maxEdge ?? 1024, 64, 2048) ||
      !integer(request.audioTrack ?? 0, 0, 63) || !['png', 'jpeg'].includes(request.format ?? 'jpeg')) {
    throw new Error('Invalid media mode, format, track, frame limit (1–5) or maxEdge (64–2048).')
  }
  if (!validTime(start) || (end !== undefined && (!validTime(end) || end <= start))) {
    throw new Error('Expected a nonnegative start time and a later end time in seconds.')
  }
  const dense = mode === 'frames' || mode === 'both'
  if (interval !== undefined && (!dense || !validTime(interval) || interval < 0.000001)) {
    throw new Error('Expected a positive frame interval in seconds.')
  }
  if (request.sampleAt !== undefined && (!interval || !validTime(request.sampleAt))) {
    throw new Error('Use sampleAt only with the returned interval cursor.')
  }
  if (!integer(skip, 0, 1000000) || (skip && (!dense || times || interval))) {
    throw new Error('Use skip only with the returned dense frame cursor.')
  }
  if (times !== undefined && (mode !== 'frames' || interval || !Array.isArray(times) || !times.length ||
      times.length > limit || times.some(time => !validTime(time) || time < start || (end !== undefined && time >= end)))) {
    throw new Error('Supply 1–limit timestamps within the frames range, without interval.')
  }
  if (crop && (!integer(crop.x, 0, 65535) || !integer(crop.y, 0, 65535) ||
      !integer(crop.width, 1, 65535) || !integer(crop.height, 1, 65535))) {
    throw new Error('Expected a crop rectangle in whole pixels.')
  }
}

// Reserve in the main process, including when the decode runs in a worker.
export async function withMediaSlot<T>(signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted()
  if (running >= 2) throw new Error('Media decoder busy. Retry after another read finishes.')
  running++
  try {
    return await action()
  } finally {
    running--
  }
}

export async function readMedia(path: string, request: MediaRequest, options: MediaOptions): Promise<MediaResult> {
  return withMediaSlot(options.signal, async () => {
    validate(request)
    request = structuredClone(request)
    const decode = await createDecoder(path, options)
    const source = await probe(decode)
    const { info } = source
    const result: MediaResult = { info, frames: [] }
    const { mode, start = 0, end, audioTrack = 0 } = request
    if (mode === 'info') return result
    const video = mode !== 'audio' && info.hasVideo
    const audio = (mode === 'both' || mode === 'audio') && info.hasAudio
    if (audio && audioTrack >= info.audioTracks) throw new Error('Requested audio track is unavailable.')
    const pageEnd = audio ? Math.min(end ?? Infinity, start + audioPageSeconds) : end
    if (video) await readFrames(decode, source, request, result, pageEnd, maxBytes - (audio ? maxAudioBytes : 0))
    if (audio && pageEnd !== undefined) {
      const until = Math.min(result.nextStart ?? pageEnd, pageEnd)
      result.audio = await audioClip(decode, start, until, audioTrack, source.origin)
      const more = info.duration !== null ? pageEnd < info.duration : !!result.audio || result.frames.length > 0
      if (result.nextStart === undefined && more && (end === undefined || pageEnd < end)) {
        result.nextStart = pageEnd
      }
    }
    return result
  })
}
