import { estimatedRowHeight } from './row'
import type { TranscriptRows } from './transcript-rows'

const BLOCK = 128

/** Two spacers can cover thousands of rows. Sum untouched blocks once, on demand. */
export class HistoryHeights {
  private measured = new Map<string, number>()
  private blocks: number[] = []

  constructor(private rows: TranscriptRows) {}

  update(rows: TranscriptRows) {
    if (this.rows === rows) return
    this.blocks.length = Math.min(this.blocks.length, Math.floor(rows.unchangedRows / BLOCK))
    if (!rows.messages.length) this.measured.clear()
    this.rows = rows
  }

  measure(index: number, height: number) {
    const key = this.rows.keys[index]
    if (key === undefined || this.measured.get(key) === height) return
    this.measured.set(key, height)
    delete this.blocks[Math.floor(index / BLOCK)]
  }

  private height(index: number) {
    return this.measured.get(this.rows.keys[index]) ?? estimatedRowHeight(this.rows.messages[index])
  }

  private block(start: number) {
    const slot = start / BLOCK
    if (this.blocks[slot] !== undefined) return this.blocks[slot]
    let sum = 0
    for (let i = start; i < start + BLOCK; i++) sum += this.height(i)
    this.blocks[slot] = sum
    return sum
  }

  /** The row and its top within a spacer, or the spacer's total height without a hit. */
  locate(start: number, end: number, offset = Infinity) {
    let index = start
    let top = 0
    while (index < end) {
      if (index % BLOCK === 0 && index + BLOCK <= end) {
        const height = this.block(index)
        if (top + height <= offset) {
          top += height
          index += BLOCK
          continue
        }
      }
      const height = this.height(index)
      if (top + height > offset) break
      top += height
      index++
    }
    return { index, top }
  }
}
