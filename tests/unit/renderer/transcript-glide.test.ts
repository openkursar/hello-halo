/**
 * While a reply streams, the transcript glides to its new end instead of
 * jumping per burst: each frame covers a share of what is left, the same over
 * time at any frame rate, and it never overshoots.
 */

import { describe, expect, it } from 'vitest'
import { glideStep, movedUpUnseen } from '../../../src/renderer/components/chat/transcript/useStickToBottom'

const FRAME = 1000 / 60

describe('glideStep', () => {
  it('covers a share of the distance per frame', () => {
    expect(glideStep(400, FRAME)).toBeCloseTo(100, 5)
  })

  it('moves as far over the same time at 120 Hz as at 60 Hz', () => {
    const first = glideStep(400, FRAME / 2)
    const second = glideStep(400 - first, FRAME / 2)
    expect(first + second).toBeCloseTo(glideStep(400, FRAME), 5)
  })

  it('keeps moving at a minimum pace near the end, and lands on it', () => {
    expect(glideStep(4, FRAME)).toBeCloseTo(1.5, 5)
    expect(glideStep(1.2, FRAME)).toBe(1.2)
  })

  it('catches up with a burst of text within a few hundred milliseconds', () => {
    let remaining = 120
    let elapsed = 0
    while (remaining > 1) {
      remaining -= glideStep(remaining, FRAME)
      elapsed += FRAME
    }
    expect(elapsed).toBeLessThan(300)
  })

  it('does not leap after a long pause between frames', () => {
    expect(glideStep(1000, 1000)).toBeLessThan(1000)
  })
})

/**
 * A reveal (jumping to a waiting decision card) scrolls inside a frame callback;
 * its scroll event comes a frame later, after a resize may already have pinned
 * the view back to the end. The resize reads the move itself instead.
 */
describe('movedUpUnseen', () => {
  it('sees a jump up to an older card before its scroll event arrives', () => {
    expect(movedUpUnseen(1875, 3750, 1875)).toBe(true)
  })

  it('does not count content shrinking under the end, which leaves the view at the end', () => {
    expect(movedUpUnseen(3500, 3750, 0)).toBe(false)
  })

  it('does not count staying put or moving down', () => {
    expect(movedUpUnseen(3750, 3750, 400)).toBe(false)
    expect(movedUpUnseen(3800, 3750, 400)).toBe(false)
  })

  it('ignores sub-pixel rounding', () => {
    expect(movedUpUnseen(3749.5, 3750, 400)).toBe(false)
  })
})
