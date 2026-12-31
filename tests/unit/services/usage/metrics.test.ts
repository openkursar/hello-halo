import { describe, expect, it } from 'vitest'
import { measureUsage, mergeUsage, mergeUsageInto, normalizeUsage, reportedInputTokens, splitElapsed, workDuration } from '../../../../src/main/services/usage/metrics'
import { readWireUsage } from '../../../../src/main/openai-compat-router/usage'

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

  it.each([0, 110])('retains a provider total of %i without inventing a split', total => {
    const raw = readWireUsage({ total_tokens: total }, true)
    const usage = normalizeUsage(raw, { input: 210, output: 30 }, [], raw.inclusive, 'openai')
    expect(usage.providerTotal).toEqual({ value: total, quality: 'reported' })
    expect(usage.input.quality).toBe('absent')
    expect(usage.output.quality).toBe('absent')
    expect(measureUsage(usage)).toEqual({ total, estimated: 0, coverage: 'partial' })
  })

  it('reconciles Chat, Responses and SDK observations with the same inclusive counts', () => {
    const sdk = normalizeUsage({ input: 100, cacheRead: 80, output: 10, reasoning: 4, total: 110 }, {}, [], true, 'openai')
    for (const counts of [
      { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 4 } },
      { input_tokens: 100, input_tokens_details: { cached_tokens: 80 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 4 } },
    ]) {
      const raw = readWireUsage({ ...counts, total_tokens: 110 }, true)
      expect(normalizeUsage(raw, {}, [], raw.inclusive, 'openai')).toEqual(sdk)
    }
    expect(sdk).toMatchObject({ normalizationVersion: 2, protocol: 'openai', inputIncludesCacheRead: true,
      outputIncludesReasoning: true, input: { value: 20 }, reasoning: { value: 4 } })
    expect(measureUsage(sdk).total).toBe(110)
    expect(reportedInputTokens(sdk)).toBe(100)
    expect(reportedInputTokens(normalizeUsage({ input: 0 }, {}, [], true, 'openai'))).toBe(0)
    expect(reportedInputTokens(normalizeUsage({ input: 5 }, {}, [], false, 'anthropic'))).toBeUndefined()
    const separate = normalizeUsage({ input: 0, cacheRead: 80, cacheCreation: 20, output: 10 }, {}, [], false, 'anthropic')
    expect(separate).toMatchObject({ inputIncludesCacheRead: false, inputIncludesCacheCreation: false, input: { value: 0, quality: 'reported' } })
    expect(measureUsage(separate)).toEqual({ total: 110, estimated: 0, coverage: 'complete' })
  })

  it('distinguishes legacy Chat increments from contradictory OpenAI cache subsets', () => {
    const gateway = { prompt_tokens: 5, cache_read_input_tokens: 100, completion_tokens: 2 }
    const legacy = readWireUsage(gateway, true)
    expect(measureUsage(normalizeUsage(legacy, {}, [], legacy.inclusive, 'openai')).total).toBe(107)
    const explicit = readWireUsage({ ...gateway, total_tokens: 7 }, true)
    expect(measureUsage(normalizeUsage(explicit, {}, [], explicit.inclusive, 'openai')).total).toBe(7)
    const raw = readWireUsage({ ...gateway, prompt_tokens_details: { cached_tokens: 100 } }, true)
    const contradictory = normalizeUsage(raw, {}, [], raw.inclusive, 'openai')
    expect(contradictory.unsplittable).toBe(true)
    expect(measureUsage(contradictory).total).toBe(7)
    const confirmed = readWireUsage({ ...gateway, total_tokens: 107 }, true)
    const separate = normalizeUsage(confirmed, {}, [], confirmed.inclusive, 'openai')
    expect(separate).toMatchObject({ input: { value: 5 }, cacheRead: { value: 100 }, inputIncludesCacheRead: false })
    expect(measureUsage(separate).total).toBe(107)
    const mixed = { input: 100, cacheRead: 80, cacheCreation: 15, output: 10 }
    const includeWrite = normalizeUsage({ ...mixed, total: 110 }, {}, [], true, 'openai')
    expect(includeWrite).toMatchObject({ input: { value: 5 }, inputIncludesCacheCreation: true })
    const separateWrite = normalizeUsage({ ...mixed, total: 125 }, {}, [], true, 'openai')
    expect(separateWrite).toMatchObject({ input: { value: 20 }, inputIncludesCacheCreation: false })
    const unknownWrite = normalizeUsage(mixed, {}, [], true, 'openai')
    expect(unknownWrite.unsplittable).toBe(true)
    expect(measureUsage(unknownWrite).total).toBe(110)
  })

  it('uses a reported reasoning subset as a floor only for an existing output estimate', () => {
    const raw = readWireUsage({ input_tokens: 10, output_tokens_details: { reasoning_tokens: 200 } }, true)
    const usage = normalizeUsage(raw, { output: 2 }, [], raw.inclusive, 'openai', 'succeeded')
    expect(usage.output).toEqual({ value: 200, quality: 'estimated' })
    expect(usage.reasoning).toEqual({ value: 200, quality: 'reported' })
    expect(measureUsage(usage)).toEqual({ total: 210, estimated: 200, coverage: 'partial' })
    const larger = normalizeUsage(raw, { output: 290 }, [], true, 'openai', 'succeeded')
    expect(measureUsage(mergeUsage([usage, larger]))).toEqual({ total: 510, estimated: 490, coverage: 'partial' })
    expect(normalizeUsage(raw, {}, [], true, 'openai', 'succeeded').output.quality).toBe('absent')
    expect(normalizeUsage(raw, { output: 2 }, [], false, 'custom', 'succeeded').output.value).toBe(2)
    for (const outcome of ['failed', 'cancelled']) {
      expect(measureUsage(normalizeUsage(raw, { output: 2 }, [], true, 'openai', outcome)))
        .toEqual({ total: 10, estimated: 0, coverage: 'partial' })
    }
  })

  it('never counts contradictory subsets over a reported zero or a reported total', () => {
    const usage = normalizeUsage({ input: 0, output: 0, cacheRead: 15, reasoning: 5 }, { input: 20, output: 10 }, [], true, 'openai')
    expect(usage).toMatchObject({ input: { value: 0, quality: 'reported' }, output: { value: 0, quality: 'reported' }, unsplittable: true })
    expect(measureUsage(usage)).toEqual({ total: 0, estimated: 0, coverage: 'partial' })
    const inconsistent = normalizeUsage({ total: 3, input: 3, output: 4, cacheRead: 0, cacheCreation: 0 })
    expect(inconsistent.unsplittable).toBe(true)
    expect(usage.unallocated).toEqual({ cacheRead: 15, reasoning: 5 })
    expect(inconsistent.unallocated).toEqual({ input: 3, output: 4 })
    expect(inconsistent.output.quality).toBe('absent')
    expect(inconsistent.cacheRead.quality).toBe('reported')
    expect(reportedInputTokens(inconsistent)).toBeUndefined()
    expect(measureUsage(inconsistent)).toEqual({ total: 3, estimated: 0, coverage: 'partial' })
  })

  it('distinguishes an empty estimate from reported zero and never adds a full prompt to cache evidence', () => {
    expect(measureUsage(normalizeUsage({}, { input: 0, output: 0 })).coverage).toBe('none')
    expect(measureUsage(normalizeUsage({ input: 0, output: 0 }, { input: 30, output: 5 })))
      .toEqual({ total: 0, estimated: 0, coverage: 'partial' })
    for (const inclusive of [true, false]) {
      for (const cache of [{ cacheRead: 10 }, { cacheCreation: 10 }]) {
        const usage = normalizeUsage(cache, { input: 30, output: 5 }, [], inclusive)
        expect(measureUsage(usage)).toEqual({ total: 15, estimated: 5, coverage: 'partial' })
      }
    }
  })

  it.each(['failed', 'cancelled'])('counts only reports and keeps %s estimates separate', outcome => {
    const usage = normalizeUsage({ input: 0 }, { input: 34, output: 19 }, [], false, 'anthropic', outcome)
    expect(usage.unsettledEstimate).toEqual({ output: 19 })
    expect(measureUsage(usage)).toEqual({ total: 0, estimated: 0, coverage: 'partial' })
    expect(measureUsage(normalizeUsage({ total: 100 }, {}, [], true, 'openai', outcome)).total).toBe(100)
    const unknown = normalizeUsage({}, { input: 70 }, [], true, 'openai', outcome)
    expect(measureUsage(unknown).coverage).toBe('none')
    const combined = mergeUsage([usage, unknown, usage, normalizeUsage({ total: 31 })])
    expect(combined.unsettledEstimate).toEqual({ input: 70, output: 38 })
    expect(measureUsage(combined)).toEqual({ total: 31, estimated: 0, coverage: 'partial' })
  })

  it('merges slowly arriving rows without charging a whole component at its weakest quality', () => {
    const rows = [normalizeUsage({ input: 100, output: 5 }), normalizeUsage({ total: 90 }), normalizeUsage({}, { input: 6 })]
    const result = normalizeUsage()
    for (const row of rows) mergeUsageInto(result, row)
    expect(result).toEqual(mergeUsage(rows))
    expect(measureUsage(result)).toEqual({ total: 201, estimated: 6, coverage: 'partial' })
    expect(result.input.value).toBe(106)
  })

  it('splits overlapping activity intervals with waiting taking precedence', () => {
    expect(splitElapsed(range(1, 101), [range(11, 81)], [range(21, 41), range(31, 51)], [range(36, 61)])).toEqual({
      elapsedMs: 100, modelMs: 30, toolMs: 15, waitMs: 25, otherMs: 30,
    })
    expect(workDuration([range(1, 51), range(31, 81), range(91, 101)], [range(21, 41), range(71, 111)])).toBe(50)
  })
})
