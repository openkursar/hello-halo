import { describe, expect, it } from 'vitest'
import { measureUsage, mergeUsage, normalizeUsage, splitElapsed, workDuration } from '../../../../src/main/services/usage/metrics'

const range = (startedAt: number, endedAt: number) => ({ startedAt, endedAt })

describe('usage metrics', () => {
  it('keeps a reported zero, estimates, zero fill and omissions distinct', () => {
    const usage = normalizeUsage({ input: 0, cacheRead: 15 }, { input: 200, output: 30 }, ['cacheCreation'])
    expect(usage.input).toEqual({ value: 0, quality: 'reported' })
    expect(usage.output).toEqual({ value: 30, quality: 'estimated' })
    expect(usage.cacheCreation).toEqual({ value: 0, quality: 'zero_filled' })
    expect(usage.reasoning).toEqual({ value: null, quality: 'absent' })
    expect(measureUsage(usage)).toEqual({ total: 45, estimated: 30, coverage: 'partial' })
  })

  it('keeps known component values when another request only has a synthetic zero', () => {
    const reported = normalizeUsage({ input: 15, output: 0 })
    const filled = normalizeUsage({}, {}, ['input', 'output'])
    expect(measureUsage(filled)).toEqual({ total: 0, estimated: 0, coverage: 'none' })
    for (const facts of [[reported, filled], [filled, reported]]) {
      const merged = mergeUsage(facts)
      expect(merged.input).toEqual({ value: 15, quality: 'reported' })
      expect(merged.output).toEqual({ value: 0, quality: 'reported' })
    }
  })

  it('splits inclusive prompt counts and never adds reasoning to output', () => {
    const usage = normalizeUsage({ input: 80, cacheRead: 60, output: 25, reasoning: 19 }, {}, [], true)
    expect(usage.input).toEqual({ value: 20, quality: 'reported' })
    expect(usage.inputInclusive).toBe(false)
    expect(measureUsage(usage).total).toBe(105)
    expect(normalizeUsage({ input: 80 }, {}, [], true).inputInclusive).toBe(true)
  })

  it('does not double-count contradictory provider components', () => {
    const usage = normalizeUsage({ input: 3, cacheRead: 10, output: 2 }, {}, [], true)
    expect(measureUsage(usage)).toEqual({ total: 5, estimated: 0, coverage: 'partial' })
  })

  it('splits overlapping activity intervals with waiting taking precedence', () => {
    expect(splitElapsed(range(1, 101), [range(11, 81)], [range(21, 41), range(31, 51)], [range(36, 61)])).toEqual({
      elapsedMs: 100, modelMs: 30, toolMs: 15, waitMs: 25, otherMs: 30,
    })
    expect(workDuration([range(1, 51), range(31, 81), range(91, 101)], [range(21, 41), range(71, 111)])).toBe(50)
  })
})
