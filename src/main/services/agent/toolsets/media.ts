import { z } from 'zod'
import { MEDIA_SERVER_ID } from '../../../../shared/apps/builtin-mcp'
import { resolveToolPath } from '../../../foundation/path-containment'
import type { MediaRequest } from '../../media-reader'
import { createSdkMcpServer, tool } from '../mcp/sdk-server'
import { formatMediaResult, text } from './media-result'

function mediaSchema() {
  const pixel = z.number().int().min(0).max(65535)
  const size = pixel.min(1)
  const seconds = z.number().finite().nonnegative()
  return {
    path: z.string().trim().min(1).max(4096).describe('Local video or audio file.'),
    mode: z.enum(['info', 'overview', 'frames', 'audio', 'both']).describe('Metadata, sparse visual overview, frames, sound, or frames with sound.'),
    start: seconds.optional().describe('Start in seconds, inclusive. Default 0.'),
    end: seconds.optional().describe('End in seconds, exclusive.'),
    times: z.array(seconds).min(1).max(5).optional().describe('frames only: first source frame at or after each given second.'),
    interval: seconds.positive().optional().describe('Seconds between samples in frames or both. Omit for consecutive frames. Not with times.'),
    sampleAt: seconds.optional().describe('Only with start as returned for interval paging.'),
    limit: z.number().int().min(1).max(5).optional().describe('Frames per page (1–5, default 5).'),
    skip: z.number().int().min(0).max(1_000_000).optional().describe('Only as returned for duplicate frame timestamps.'),
    maxEdge: z.number().int().min(64).max(2048).optional().describe('Longest side in px. Default 1024.'),
    crop: z.object({ x: pixel, y: pixel, width: size, height: size }).optional().describe('Displayed source pixels before resizing; top-left origin.'),
    format: z.enum(['jpeg', 'png']).optional(),
    audioTrack: z.number().int().min(0).max(63).optional().describe('Zero-based sound track index.'),
  }
}

const partial = 'Finish what you can. Mention the limitation only if it matters to the request.'
const noSound = 'You cannot hear audio with the current model.'
const alternatives = 'Complete what you can. If understanding the audio is necessary, tell the user and ask before trying alternative methods, unless they have already requested one.'
const soundGuidance = `${noSound} You can still analyze video frames and sound timing, but not speech or music. ${alternatives}`
const timingGuidance = `${noSound} You can only analyze local event timing, not video frames, speech or music. ${alternatives}`

function advertisedRead(inputs: ReturnType<typeof mediaSchema>, images: boolean, sound: boolean) {
  if (images && sound) return undefined
  const { path, start, end, audioTrack, times, skip, limit, maxEdge, crop, format } = inputs
  // An enum would reject legacy calls in the engine before we can return partial results.
  if (!images) return { path, start, end, audioTrack, mode: z.string().describe('Use info or audio.') }
  return {
    path, start, end, times, skip, limit, maxEdge, crop, format,
    mode: z.string().describe('Use info, overview or frames.'),
    interval: inputs.interval.describe('Seconds between frames. Omit for consecutive frames. Not with times.'),
  }
}

function failedRead(error: unknown, abort: AbortSignal, mode: MediaRequest['mode'] | 'inspect') {
  if (abort.aborted) return { isError: true, content: [text('Media read cancelled.')] }
  const reason = error instanceof Error && !('code' in error) ? error.message : 'Media could not be read.'
  console.warn('[Media] Local read failed', { mode, reason })
  return { isError: true, content: [text(reason)] }
}

let schema: ReturnType<typeof mediaSchema> | undefined
const turnSignals = new WeakMap<object, { current?: () => AbortSignal | undefined }>()

export function bindMediaTurn(server: object, current: () => AbortSignal | undefined): void {
  const context = turnSignals.get(server)
  if (context) context.current = current
}

export function createMediaMcpServer(workDir: string, images: boolean, sound: boolean, signal?: AbortSignal) {
  const context: { current?: () => AbortSignal | undefined } = {}
  const receives = images && sound ? 'frames and sound' : images ? 'frames only' : sound ? 'sound only' : 'text only'
  const availability = `This session receives ${receives}.`
  const description = `${availability} Locate changes and sound timing with inspect_media.${images || sound ? ' Review passages with read_media.' : ''}${sound ? '' : ' No listening. If audio understanding is necessary, tell the user and ask before trying alternatives unless already requested.'}`
  const guidance = [`Read a local recording by time. ${availability}`]
  if (!sound) guidance.push(soundGuidance)
  if (!images) guidance.push('You cannot see the recording here. Use inspect_media for visual timing only.', partial)
  if (images) guidance.push('Overview can miss brief events; check consecutive frames.')
  if (sound) guidance.push('Up to 30 seconds of sound per page.')
  if (images && sound) guidance.push('For longer scenes use interval with both, or audio alone.')
  guidance.push('Follow the cursor. Report only what samples establish.')
  const inputs = schema ??= mediaSchema()
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  const cancellation = (extra: unknown) => {
    const call = extra && typeof extra === 'object' && 'signal' in extra ? extra.signal : undefined
    const signals = [signal ?? context.current?.(), call].filter((s): s is AbortSignal => s instanceof AbortSignal)
    return AbortSignal.any(signals)
  }
  const inspect = tool('inspect_media', [
    availability, 'Local event and frame hints only: grayscale and 10 ms sound energy. Still shots may look frozen.',
    'Up to 90 s or 4096 frames. Resume at nextStart; overlap or narrow the range for boundary or omitted events.',
    images ? 'Verify frames with read_media at event times, using region as crop.' : 'Do not claim to have seen the recording.',
    sound ? 'Verify sound with read_media.' : images ? soundGuidance : timingGuidance,
    ...(!images && sound ? [partial] : []),
  ].join(' '), {
    path: inputs.path, start: inputs.start, end: inputs.end, audioTrack: inputs.audioTrack,
    analysis: z.enum(['auto', 'video', 'audio']).optional().describe('Default: all available. Pick one to save work.'),
  }, async ({ path, ...request }, extra) => {
    const abort = cancellation(extra)
    try {
      abort.throwIfAborted()
      const [reader, runtime] = await Promise.all([import('../../media-reader'), import('../../media-runtime')])
      const result = await reader.inspectMedia(resolveToolPath(path, workDir), request, {
        ffmpegPath: runtime.resolveFfmpegPath(), workerPath: runtime.resolveAnalysisWorker(), signal: abort,
      })
      return { content: [text(JSON.stringify(result))] }
    } catch (error) {
      return failedRead(error, abort, 'inspect')
    }
  }, { annotations })
  const advertised = advertisedRead(inputs, images, sound)
  const validation = advertised ? {
    ...inputs,
    mode: z.string().refine((value): value is MediaRequest['mode'] => inputs.mode.options.some(mode => mode === value),
      { message: advertised.mode.description }),
  } : inputs
  const read = tool('read_media', guidance.join(' '), validation, async ({ path, ...options }, extra) => {
    const abort = cancellation(extra)
    const request: MediaRequest = options
    let omitted: string | undefined
    if (!sound && (request.mode === 'audio' || request.mode === 'both')) {
      omitted = soundGuidance
      if (request.mode === 'audio') return { isError: true, content: [text(omitted)] }
      request.mode = 'frames'
    } else if (!images && request.mode !== 'info' && request.mode !== 'audio') {
      omitted = `You cannot see the recording here. Use inspect_media for visual timing only. ${partial}`
      if (request.mode !== 'both') return { isError: true, content: [text(omitted)] }
      request.mode = 'audio'
      delete request.interval
      delete request.sampleAt
      delete request.skip
    }
    try {
      abort.throwIfAborted()
      const [{ readMedia }, { resolveFfmpegPath }] = await Promise.all([import('../../media-reader'), import('../../media-runtime')])
      const result = await readMedia(resolveToolPath(path, workDir), request, { ffmpegPath: resolveFfmpegPath(), signal: abort })
      abort.throwIfAborted()
      return formatMediaResult(result, request, omitted)
    } catch (error) {
      return failedRead(error, abort, request.mode)
    }
  }, { annotations, advertisedInputSchema: advertised })
  const server = createSdkMcpServer({ name: MEDIA_SERVER_ID, description, tools: images || sound ? [inspect, read] : [inspect], toolCallTimeoutMs: 55_000 })
  if (!signal) turnSignals.set(server, context)
  return server
}
