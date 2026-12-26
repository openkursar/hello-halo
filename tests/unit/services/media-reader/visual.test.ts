import { describe, expect, it } from 'vitest'
import { VisualAnalyzer } from '../../../../src/main/services/media-reader/analysis/visual'

const width = 160
const height = 90
const frame = (value: number) => new Uint8Array(width * height).fill(value)
const analyzer = () => new VisualAnalyzer(width, height, 1920, 1080)

function light(gray: Uint8Array, x: number, y: number): void {
  for (let row = y; row < y + 2; row++) gray.fill(245, row * width + x, row * width + x + 2)
}

describe('visual events', () => {
  it('separates a brief flash from a lasting change, even with a reused decoder buffer', () => {
    const video = analyzer()
    const buffer = Buffer.alloc(width * height)
    for (const [time, level] of [[5, 60], [5.117, 250], [5.18, 238], [5.21, 61], [5.5, 165]]) {
      video.push(time, buffer.fill(level))
    }
    expect(video.finish(5.6).events).toMatchObject([
      { type: 'flash', time: 5.117, end: 5.21 }, { type: 'cut', time: 5.5 }
    ])
  })

  it('recognizes a spatial cut without a change in average brightness', () => {
    const video = analyzer()
    video.push(0, frame(40).fill(200, 0, width * 45))
    video.push(0.04, frame(200).fill(40, 0, width * 45))
    expect(video.finish(0.08).events).toMatchObject([{ type: 'cut', time: 0.04 }])
  })

  it('reports black and still intervals from PTS, including a trailing freeze', () => {
    const video = analyzer()
    for (const [time, level] of [[1, 0], [1.1, 2], [1.8, 60], [1.85, 60], [2.5, 130], [2.52, 130]]) {
      video.push(time, frame(level))
    }
    expect(video.finish(3.1).events.filter(event => event.end)).toMatchObject([
      { type: 'black', time: 1, end: 1.8 }, { type: 'freeze', time: 1.8, end: 2.5 },
      { type: 'freeze', time: 2.5, end: 3.1 }
    ])
  })

  it('locates a one-frame lamp at a tile corner despite background motion and sensor noise', () => {
    const video = analyzer()
    for (let i = 0; i < 30; i++) {
      const gray = frame(60 + i % 4)
      gray.fill(i % 2 ? 155 : 30, 0, width * 15)
      gray[5000 + i * 31] = 255
      if (i === 12) light(gray, 129, 59)
      video.push(i / 30, gray)
    }
    const events = video.finish(1).events
    expect(events.length).toBeLessThanOrEqual(2)
    const region = events.find(event => event.time === 0.4 && event.type === 'local_change')?.region
    expect(region).toBeDefined()
    expect(region!.x).toBeLessThanOrEqual(129 * 12)
    expect(region!.x + region!.width).toBeGreaterThanOrEqual(131 * 12)
    expect(region!.y).toBeLessThanOrEqual(59 * 12)
    expect(region!.y + region!.height).toBeGreaterThanOrEqual(61 * 12)
    expect(region!.width).toBeLessThan(480)
  })

  it('keeps a small flash against motion in every tile without interpreting a fade as still', () => {
    const video = analyzer()
    for (let i = 0; i < 30; i++) {
      const gray = frame(60)
      for (let row = 0; row < height; row += 10) gray.fill(i % 2 ? 100 : 60, row * width, (row + 2) * width)
      if (i === 10) light(gray, 84, 45)
      video.push(i / 30, gray)
    }
    expect(video.finish(1).events).toMatchObject([{ type: 'local_change', time: 10 / 30 }])
    const fade = analyzer()
    for (let i = 0; i < 30; i++) fade.push(i / 30, frame(80 + i))
    expect(fade.finish(1).events).toEqual([])
  })

  it('keeps edge crops inside a portrait source and detects a later repeat', () => {
    const video = new VisualAnalyzer(width, height, 719, 1281)
    for (let i = 0; i < 24; i++) {
      const gray = frame(0)
      if (i === 1 || i === 19) light(gray, 158, 88)
      video.push(i / 30, gray)
    }
    const events = video.finish(0.8).events.filter(event => event.type === 'local_change')
    expect(events.map(event => event.time)).toEqual([1 / 30, 19 / 30])
    for (const { region } of events) {
      expect(region!.x + region!.width).toBe(719)
      expect(region!.y + region!.height).toBe(1281)
    }
  })

  it('does not emit local changes for global shifts or isolated hot pixels', () => {
    const video = analyzer()
    for (let i = 0; i < 18; i++) {
      const gray = frame(i % 2 ? 55 : 75)
      gray[750 + i * 100] = 255
      video.push(i / 30, gray)
    }
    expect(video.finish(0.6).events).toEqual([])
  })

  it('clusters returning scenes and gives late views a chance within the frame budget', () => {
    const video = analyzer()
    ;[60, 61, 180, 60, 178].forEach((level, i) => video.push(i, frame(level)))
    expect(video.finish(5).representatives).toEqual([0, 2])
    const long = analyzer()
    for (let i = 0; i < 20; i++) long.push(i, frame(i * 13))
    const selected = long.finish(20).representatives
    expect(selected).toHaveLength(12)
    expect(selected.at(-1)).toBe(19)
  })
})
