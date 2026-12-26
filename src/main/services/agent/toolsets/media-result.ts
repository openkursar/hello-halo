import type { MediaRequest, MediaResult } from '../../media-reader'

export function text(value: string) {
  return { type: 'text' as const, text: value }
}

type Part = ReturnType<typeof text> | { type: 'image' | 'audio'; data: string; mimeType: string }

// A rounded-up label would seek past the frame it describes.
function frameTime(time: number): string {
  const fixed = time.toFixed(6)
  if (Number(fixed) === time) return fixed
  return time < 0.000001 ? time.toFixed(26).replace(/0+$/, '') : String(time)
}

export function formatMediaResult(result: MediaResult, request: MediaRequest, omitted?: string) {
  const { info, frames, audio, nextStart, nextSkip } = result
  const content: Part[] = [text(`Source (seconds): ${JSON.stringify(info)}`)]
  if (omitted) content.push(text(omitted))
  if (request.mode === 'info') return { content }
  if (request.mode !== 'audio' && !frames.length) content.push(text(info.hasVideo ? 'No frame in this range.' : 'No video track.'))
  if (request.times && frames.length < request.times.length) content.push(text('Not all requested times yielded frames.'))
  if (request.mode === 'overview' || request.interval) content.push(text('Sampled frames only. Brief events may be missing.'))
  for (const frame of frames) {
    content.push(text(`Frame at ${frameTime(frame.time)} s`), { type: 'image', mimeType: frame.mimeType, data: frame.bytes.toString('base64') })
  }
  if (audio) {
    content.push(text(`Audio from ${audio.start.toFixed(6)} to ${audio.end.toFixed(6)} s`),
      { type: 'audio', mimeType: audio.mimeType, data: audio.bytes.toString('base64') })
  } else if (request.mode === 'audio' || request.mode === 'both') {
    content.push(text(info.hasAudio ? 'No audio in this range.' : 'No audio track.'))
  }
  if (nextStart !== undefined) {
    const sample = result.nextSampleAt === undefined ? '' : `, sampleAt=${result.nextSampleAt}`
    content.push(text(`Partial result. Continue with start=${nextStart}, skip=${nextSkip ?? 0}${sample}; keep the other options.`))
  }
  return { content }
}
