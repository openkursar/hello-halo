import { scanMedia } from './scan'
import { SoundAnalyzer } from './sound'
import { VisualAnalyzer } from './visual'
import type { MediaOptions } from '../types'
import type { Inspection, InspectionRequest, MediaEvent } from './types'

const maxEvents = 48

// Keep rare event types even when one source (e.g. music) has hundreds of peaks.
export function summarizeEvents(events: MediaEvent[]): MediaEvent[] {
  if (events.length <= maxEvents) return events.sort((a, b) => a.time - b.time)
  const counts = new Map<string, number>()
  const ranked = events.sort((a, b) => b.score - a.score || a.time - b.time).map(event => {
    const bucket = `${event.type}:${Math.floor(event.time / 5)}`
    const occurrences = counts.get(bucket) ?? 0
    counts.set(bucket, occurrences + 1)
    return { event, rank: event.score / (1 + occurrences) }
  })
  const first = new Map<MediaEvent['type'], MediaEvent>()
  for (const { event } of ranked) if (!first.has(event.type)) first.set(event.type, event)
  const selected = new Set(first.values())
  for (const { event } of ranked.sort((a, b) => b.rank - a.rank)) {
    if (selected.size === maxEvents) break
    selected.add(event)
  }
  return [...selected].sort((a, b) => a.time - b.time)
}

export async function analyzeRecording(path: string, request: InspectionRequest, options: MediaOptions): Promise<Inspection> {
  const { start = 0, end = 86400 * 365, analysis = 'auto', audioTrack } = request
  const video = analysis !== 'audio'
  const audio = analysis !== 'video'
  let visual: VisualAnalyzer | undefined
  let lastTime: number | undefined
  const sound = new SoundAnalyzer()
  const page = await scanMedia(path, { start, end, video, audio, audioTrack }, options, {
    info(info) {
      if (video && info.hasVideo) {
        if (!info.width || !info.height) throw new Error('Missing video dimensions for inspection.')
        visual = new VisualAnalyzer(160, 90, info.width, info.height)
      }
    },
    frame(time, gray) {
      visual!.push(time, gray)
      lastTime = time
    },
    samples: (time, bytes) => sound.push(time, bytes),
  })
  options.signal?.throwIfAborted()
  const { info, frames } = page
  const soundResult = sound.finish()
  if (!frames && !soundResult.audio) throw new Error('No samples from the selected tracks in this time range.')
  // Do not infer a freeze past the last video frame when a soundtrack runs longer.
  const videoEnd = lastTime === undefined ? start : Math.min(page.end, lastTime + (info.fps ? 1 / info.fps : 0))
  const until = page.more ? page.end : Math.max(videoEnd, page.audioEnd ?? start)
  const pictures = visual?.finish(videoEnd)
  const all = [...(pictures?.events ?? []), ...soundResult.events]
  const events = summarizeEvents(all)
  return {
    info, frames, range: { start, end: until }, audio: soundResult.audio,
    representatives: pictures?.representatives ?? [], events, omittedEvents: all.length - events.length,
    ...(page.more ? { nextStart: page.end } : {}),
  }
}
