import type { Decode } from './ffmpeg'
import type { Source } from './probe'
import type { MediaFrame, MediaRequest, MediaResult } from './types'

function seekThreshold(time: number): number {
  return Number(time.toFixed(9)) - 1e-9
}

async function framesAt(
  decode: Decode, source: Source, request: MediaRequest, start: number, end: number | undefined, count: number, maxBytes: number
): Promise<MediaFrame[]> {
  const { crop, maxEdge = 1024, skip = 0 } = request
  const png = request.format === 'png'
  const filters = [
    `select='gte((pts-round(${source.origin.toFixed(6)}/TB))*TB,${seekThreshold(start)})'`,
    ...(skip ? [`trim=start_frame=${skip}`] : []),
    ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`] : []),
    `scale='min(iw,${maxEdge})':'min(ih,${maxEdge})':force_original_aspect_ratio=decrease`
  ]
  const { data, log } = await decode({
    start, end, maxBytes, preroll: source.preroll,
    output: [
      '-map', '0:V:0', '-vf', filters.join(','), '-frames:v', String(count),
      '-fps_mode', 'passthrough', '-enc_time_base', 'filter',
      '-stats_mux_pre', 'pipe:2', '-stats_mux_pre_fmt', '{pts} {tb} {size}',
      ...(png ? ['-c:v', 'png'] : ['-c:v', 'mjpeg', '-pix_fmt', 'yuvj444p', '-q:v', '3']), '-f', 'image2pipe'
    ]
  })
  // Each encoded image is one packet. Use packet lengths rather than scanning compressed bytes for markers.
  const frames: MediaFrame[] = []
  let offset = 0
  for (const line of log.split(/\r?\n/)) {
    if (!line) continue
    const packet = /^(-?\d+) (\d+)\/(\d+) (\d+)$/.exec(line)
    if (!packet) throw new Error('Video decoding failed or frame timing is unavailable.')
    const originTicks = Math.sign(source.origin) * Math.round(Math.abs(source.origin) * Number(packet[3]) / Number(packet[2]))
    const time = (Number(packet[1]) - originTicks) * Number(packet[2]) / Number(packet[3])
    const size = Number(packet[4])
    if (!Number.isFinite(time) || !size || time < start - 1e-8 || time < (frames.at(-1)?.time ?? -Infinity)) {
      throw new Error('Video has invalid or discontinuous frame times.')
    }
    if (end === undefined || time < end - 1e-9) {
      frames.push({ time, bytes: data.subarray(offset, offset + size), mimeType: png ? 'image/png' : 'image/jpeg' })
    }
    offset += size
  }
  if (offset !== data.length || frames.length > count) throw new Error('Incomplete video frame output.')
  return frames
}

export async function readFrames(
  decode: Decode, source: Source, request: MediaRequest, result: MediaResult, end: number | undefined, budget: number
): Promise<void> {
  const { start = 0, limit = 5, interval, times, mode } = request
  const { info, frames } = result
  const crop = request.crop
  if (crop && (!info.width || !info.height || crop.x + crop.width > info.width || crop.y + crop.height > info.height)) {
    throw new Error('Crop is outside the video frame.')
  }
  if (!times && !interval && mode !== 'overview') {
    const page = await framesAt(decode, source, request, start, end, limit + 1, budget)
    frames.push(...page.slice(0, limit))
    const next = page[limit]
    if (next) {
      result.nextStart = next.time
      const repeated = frames.filter(frame => frame.time === next.time).length
      if (repeated) result.nextSkip = repeated + (next.time === start ? request.skip ?? 0 : 0)
    }
    return
  }

  if (interval) {
    // A sample before an audio boundary may resolve to a frame on the next page.
    // Keep the grid position without seeking before the current page.
    const anchor = request.sampleAt ?? start
    let point = anchor
    while (frames.length < limit && (end === undefined || point < end - 1e-9)) {
      const [frame] = await framesAt(decode, source, request, Math.max(point, start), end, 1, budget)
      if (!frame) break
      budget -= frame.bytes.length
      frames.push({ ...frame, requestedTime: point })
      // All grid points through this PTS would select the same source frame, including across pages.
      const index = Math.floor((frame.time - anchor) / interval) + 1
      point = anchor + index * interval
      if (seekThreshold(point) <= frame.time) point = anchor + (index + 1) * interval
    }
    const stop = Math.min(request.end ?? Infinity, info.duration ?? Infinity)
    if (frames.length === limit && point < Math.min(end ?? Infinity, stop) - 1e-9) {
      result.nextStart = point
      if (request.sampleAt !== undefined) result.nextSampleAt = point
    } else if (mode === 'both' && info.hasAudio && end !== undefined && end < stop) {
      if (point !== end || request.sampleAt !== undefined) result.nextSampleAt = Math.min(point, stop)
    }
    return
  }

  const overviewEnd = end ?? info.duration
  if (mode === 'overview' && (!overviewEnd || overviewEnd <= start)) {
    throw new Error('Specify an end time for this overview.')
  }
  const step = ((overviewEnd ?? start) - start) / limit
  const points = times ? [...times].sort((a, b) => a - b) : Array.from({ length: limit }, (_, i) => start + i * step)
  for (const point of points) {
    if (end !== undefined && point >= end - 1e-9) break
    const previous = frames.at(-1)
    if (previous && previous.time >= point) {
      if (times) {
        budget -= previous.bytes.length
        if (budget < 0) throw new Error('Media output too large. Reduce maxEdge or limit, or use JPEG.')
        frames.push({ ...previous, requestedTime: point })
      }
      continue
    }
    const [frame] = await framesAt(decode, source, request, point, end, 1, budget)
    if (!frame) return
    budget -= frame.bytes.length
    frames.push({ ...frame, requestedTime: point })
  }
}
