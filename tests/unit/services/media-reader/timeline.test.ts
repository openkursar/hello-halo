import { expect, it } from 'vitest'
import { SoundAnalyzer } from '../../../../src/main/services/media-reader/analysis/sound'
import { summarizeEvents } from '../../../../src/main/services/media-reader/analysis/timeline'
import type { MediaEvent } from '../../../../src/main/services/media-reader'

function stereo(samples: number, level: number) {
  const bytes = Buffer.alloc(samples * 4)
  for (let i = 0; i < samples; i++) {
    bytes.writeInt16LE(level, i * 4)
    bytes.writeInt16LE(-level, i * 4 + 2)
  }
  return bytes
}

it('locates a stereo attack across arbitrary packet boundaries without cancelling inverted channels', () => {
  const bytes = Buffer.concat([stereo(8800, 0), stereo(3200, 16384), stereo(6400, 0)])
  const audio = new SoundAnalyzer()
  for (let i = 0; i < bytes.length; i += 244) audio.push(50 + i / 64000, bytes.subarray(i, i + 244))
  const result = audio.finish()
  expect(result.audio).toMatchObject({ start: 50, peakDbfs: -6, gaps: 0 })
  expect(result.events.map(event => event.type)).toEqual(['silence', 'sound_onset', 'silence'])
  expect(result.events[1].time).toBeCloseTo(50.55, 6)
  expect(result.events[2].time).toBeCloseTo(50.75, 6)
})

it('does not turn a discontinuity into evidence of silence or an onset', () => {
  const audio = new SoundAnalyzer()
  audio.push(1, stereo(8000, 0))
  audio.push(3, stereo(4000, 16000))
  const result = audio.finish()
  expect(result.audio?.gaps).toBe(1)
  expect(result.events).toMatchObject([{ type: 'silence', time: 1, end: 1.5 }])
})

it('distinguishes a transient over a steady bed from a voice beginning after quiet', () => {
  const audio = new SoundAnalyzer()
  audio.push(0, Buffer.concat([stereo(16000, 600), stereo(4, 30000), stereo(16000, 600)]))
  const result = audio.finish()
  expect(result.events).toMatchObject([{ type: 'transient', time: 1 }])
  expect(result.audio?.peakDbfs).toBeGreaterThan(-1)
})

it('reserves rare visual hints and covers the full timeline under a dense attack budget', () => {
  const events: MediaEvent[] = Array.from({ length: 450 }, (_, i) => ({ time: i / 5, type: 'transient', score: 1 }))
  const change: MediaEvent = { time: 12.34, type: 'local_change', score: 0.17 }
  const result = summarizeEvents([...events, change])
  expect(result).toHaveLength(48)
  expect(result).toContain(change)
  expect(result.at(-1)!.time).toBeGreaterThanOrEqual(85)
  expect(result.every((event, i) => !i || result[i - 1].time <= event.time)).toBe(true)
})
