import type { MediaEvent } from './types'

const tileSize = 10
const maxRepresentatives = 12
const similarDistance = 10
const flashSeconds = 0.25
const freezeSeconds = 0.5

interface Frame {
  time: number
  mean: number
  tiles: Uint8Array
}

function distance(a: Frame, b: Frame): number {
  let sum = 0
  for (let i = 0; i < a.tiles.length; i++) sum += Math.abs(a.tiles[i] - b.tiles[i])
  return sum / a.tiles.length
}

// Choose the most dissimilar remaining view each time, not just the first twelve scenes.
function representatives(frames: Frame[]): number[] {
  if (!frames.length) return []
  const nearest = new Float32Array(frames.length).fill(Infinity)
  const times: number[] = []
  let next = 0
  while (next >= 0 && times.length < maxRepresentatives) {
    const selected = frames[next]
    times.push(selected.time)
    next = -1
    let best = similarDistance
    for (let i = 0; i < frames.length; i++) {
      if (nearest[i] <= similarDistance) continue
      nearest[i] = Math.min(nearest[i], distance(selected, frames[i]))
      if (nearest[i] > best) {
        best = nearest[i]
        next = i
      }
    }
  }
  return times.sort((a, b) => a - b)
}

export class VisualAnalyzer {
  private readonly previous: Uint8Array
  private readonly columns: number
  private readonly activity: Float32Array
  private readonly peaks: Uint16Array
  private readonly events: MediaEvent[] = []
  private readonly views: Frame[] = []
  private last?: Frame
  private brightening?: { before: Frame; cut: MediaEvent }
  private blackStart?: number
  private stillStart?: Frame
  private lastLocal?: { time: number; x: number; y: number }
  private lastCut = -Infinity

  constructor(
    private readonly width: number, private readonly height: number,
    private readonly sourceWidth: number, private readonly sourceHeight: number
  ) {
    this.previous = new Uint8Array(width * height)
    this.columns = Math.ceil(width / tileSize)
    this.activity = new Float32Array(this.columns * Math.ceil(height / tileSize))
    this.peaks = new Uint16Array(this.activity.length)
  }

  push(time: number, gray: Uint8Array): void {
    const { width, height, previous, peaks, last } = this
    const tiles = new Uint8Array(peaks.length)
    let total = 0
    let difference = 0
    let lit = 0
    let active = 0
    let tile = 0
    for (let y = 0; y < height; y += tileSize) {
      const bottom = Math.min(height, y + tileSize)
      for (let x = 0; x < width; x += tileSize) {
        const right = Math.min(width, x + tileSize)
        let sum = 0
        let peak = 0
        for (let row = y; row < bottom; row++) {
          let i = row * width + x
          for (let col = x; col < right; col++, i++) {
            const value = gray[i]
            sum += value
            if (value > 24) lit++
            const delta = value - previous[i]
            difference += Math.abs(delta)
            // A coherent 2x2 patch can survive downscaling even when its tile mean barely moves.
            if (Math.abs(delta) >= 24 && col && row) {
              const patch = delta + gray[i - 1] - previous[i - 1] + gray[i - width] - previous[i - width]
                + gray[i - width - 1] - previous[i - width - 1]
              if (Math.abs(patch - delta) >= 72) peak = Math.max(peak, Math.abs(patch))
            }
          }
        }
        if (peak >= 120) active++
        total += sum
        tiles[tile] = Math.round(sum / ((right - x) * (bottom - y)))
        peaks[tile++] = peak
      }
    }
    previous.set(gray)
    const frame = { time, mean: total / gray.length, tiles }
    const black = frame.mean <= 12 && lit <= gray.length * 0.01
    const change = difference / gray.length
    const global = last && change >= 28 && distance(last, frame) >= 24 && active >= tile * 0.25
    if (global) this.transition(last, frame)
    else if (last) this.localChange(time, change)

    if (black) this.blackStart ??= time
    else this.closeBlack(time)
    if (last && !black && change <= 1 && !active && last.mean > 12 && distance(this.stillStart ?? last, frame) <= 2) {
      this.stillStart ??= last
    } else {
      this.closeFreeze(time)
    }
    const view = this.views.at(-1)
    if (!view || (view.time !== time && distance(view, frame) > similarDistance)) this.views.push(frame)
    this.last = frame
  }

  private transition(before: Frame, frame: Frame): void {
    const { time } = frame
    this.activity.fill(0)
    this.lastLocal = undefined
    const rise = this.brightening
    this.brightening = undefined
    if (rise && time - rise.cut.time <= flashSeconds && distance(rise.before, frame) <= 18) {
      rise.cut.type = 'flash'
      rise.cut.end = time
      return
    }
    if (time - this.lastCut < 0.1) return
    const cut: MediaEvent = { type: 'cut', time, score: Math.min(1, distance(before, frame) / 100) }
    this.events.push(cut)
    this.lastCut = time
    if (frame.mean - before.mean >= 40) this.brightening = { before, cut }
  }

  private localChange(time: number, change: number): void {
    let sum = 0
    let best = Math.max(120, change * 12)
    let index = -1
    for (let i = 0; i < this.peaks.length; i++) {
      const peak = this.peaks[i]
      sum += peak
      const novelty = peak - this.activity[i]
      this.activity[i] = Math.max(peak * 0.8, this.activity[i] * 0.85)
      if (novelty > best) {
        index = i
        best = novelty
      }
    }
    // Even in a moving scene, keep a new peak that stands out from the surrounding motion.
    if (index < 0 || best < 2.5 * sum / this.peaks.length) return
    const x = index % this.columns
    const y = Math.floor(index / this.columns)
    const last = this.lastLocal
    this.lastLocal = { time, x, y }
    if (last && time - last.time < 0.16 && Math.abs(last.x - x) <= 1 && Math.abs(last.y - y) <= 1) return
    const scaleX = this.sourceWidth / this.width
    const scaleY = this.sourceHeight / this.height
    const left = Math.floor(Math.max(0, x - 1) * tileSize * scaleX)
    const top = Math.floor(Math.max(0, y - 1) * tileSize * scaleY)
    const right = Math.min(this.sourceWidth, Math.ceil((x + 2) * tileSize * scaleX))
    const bottom = Math.min(this.sourceHeight, Math.ceil((y + 2) * tileSize * scaleY))
    this.events.push({
      type: 'local_change', time, score: Math.min(1, best / 800),
      region: { x: left, y: top, width: right - left, height: bottom - top }
    })
  }

  private closeBlack(end: number): void {
    if (this.blackStart === undefined) return
    this.events.push({ type: 'black', time: this.blackStart, end, score: 1 })
    this.blackStart = undefined
  }

  private closeFreeze(end: number): void {
    if (this.stillStart === undefined) return
    const { time } = this.stillStart
    const duration = end - time
    if (duration >= freezeSeconds) {
      this.events.push({ type: 'freeze', time, end, score: Math.min(1, duration / 2) })
    }
    this.stillStart = undefined
  }

  finish(end: number): { events: MediaEvent[]; representatives: number[] } {
    this.closeBlack(end)
    this.closeFreeze(end)
    return { events: this.events.sort((a, b) => a.time - b.time), representatives: representatives(this.views) }
  }
}
