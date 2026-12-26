import type { Inspection, MediaEvent } from './types'

const rate = 16000
const windowSamples = rate / 100
const quiet = 10 ** (-55 / 20)
const audible = 10 ** (-48 / 20)
const db = (amplitude: number) => Math.round(200 * Math.log10(Math.max(1 / 65536, amplitude))) / 10

/** Measure channels independently so opposite-phase stereo does not cancel out. */
export class SoundAnalyzer {
  private start?: number
  private until = 0
  private silence?: number
  private baseline?: number
  private previousAttack = -Infinity
  private events: MediaEvent[] = []
  private count = 0
  private energy = 0
  private peak = 0
  private pending = 0
  private sum = 0
  private maximum = 0
  private gaps = 0

  push(time: number, pcm: Uint8Array): void {
    if (!pcm.byteLength) return
    if (!Number.isFinite(time) || pcm.byteLength % 4) throw new Error('Invalid audio sample boundary.')
    if (this.start !== undefined && Math.abs(time - this.until) > 1.5 / rate) {
      this.finishSegment()
      this.gaps++
    }
    this.start ??= time
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    for (let i = 0; i < pcm.byteLength; i += 4) {
      const left = view.getInt16(i, true) / 32768
      const right = view.getInt16(i + 2, true) / 32768
      this.sum += (left * left + right * right) / 2
      this.maximum = Math.max(this.maximum, Math.abs(left), Math.abs(right))
      if (++this.pending === windowSamples) this.flush(time + (i / 4 + 1) / rate)
    }
    this.until = time + pcm.byteLength / 4 / rate
  }

  private flush(end: number): void {
    if (!this.pending) return
    const time = end - this.pending / rate
    const rms = Math.sqrt(this.sum / this.pending)
    const floor = this.baseline ?? rms
    if (rms <= quiet) this.silence ??= time
    const onset = this.silence !== undefined && rms >= audible && time - this.silence >= 0.05
    if (rms >= audible) this.closeSilence(time)
    const attack = rms > Math.max(0.012, floor * 3.5) || this.maximum > Math.max(0.12, floor * 12)
    if (onset || (this.baseline !== undefined && attack && time - this.previousAttack >= 0.12)) {
      const score = Math.min(1, (db(Math.max(rms, this.maximum / 4)) - db(floor)) / 36)
      this.events.push({ type: onset ? 'sound_onset' : 'transient', time, score: Math.max(0.1, score) })
      this.previousAttack = time
    }
    this.baseline = floor + (rms - floor) * (rms > floor ? 0.32 : 0.08)
    this.peak = Math.max(this.peak, this.maximum)
    this.energy += this.sum
    this.count += this.pending
    this.pending = this.sum = this.maximum = 0
  }

  private closeSilence(end: number): void {
    if (this.silence !== undefined && end - this.silence >= 0.2 - 1e-8) {
      this.events.push({ type: 'silence', time: this.silence, end, score: Math.min(1, end - this.silence) })
    }
    this.silence = undefined
  }

  private finishSegment(): void {
    this.flush(this.until)
    this.closeSilence(this.until)
    this.baseline = undefined
  }

  finish(): { audio?: Inspection['audio']; events: MediaEvent[] } {
    this.finishSegment()
    if (this.start === undefined || !this.count) return { events: [] }
    return {
      audio: {
        start: this.start, end: this.until, gaps: this.gaps,
        peakDbfs: db(this.peak), rmsDbfs: db(Math.sqrt(this.energy / this.count)),
      },
      events: this.events,
    }
  }
}
