/**
 * A run's token usage reads like the chat's token hint: the total the model
 * processed, cache included, in K/M, with the split on hover.
 */

import { describe, expect, it } from 'vitest'
import { entryTokenSummary, formatTokenCount, runTokenBreakdown, runTokenTotal } from '../../../src/renderer/components/apps/run-tokens'
import { usageSummaryText } from '../../../src/renderer/lib/usage-summary'

const t = (key: string, values?: Record<string, unknown>) =>
  key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? ''))

describe('run token usage text', () => {
  it('rejects unusable entry summaries without losing measured zeroes from the ledger', () => {
    const empty = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
    expect(entryTokenSummary(empty)).toBeUndefined()
    expect(entryTokenSummary({ ...empty, inputTokens: 20, outputTokens: -1 })).toBeUndefined()
    expect(entryTokenSummary({ ...empty, inputTokens: Number.NaN })).toBeUndefined()
    expect(entryTokenSummary({ ...empty, cacheReadTokens: 32 })).toMatchObject({ cacheReadTokens: 32 })
    expect(usageSummaryText({ total: 0, estimated: 0, coverage: 'complete' }, undefined, 'en', t, 'run')).toBe('Tokens used by this run: 0')
    expect(usageSummaryText({ total: 0, estimated: 0, coverage: 'none' }, undefined, 'en', t, 'run')).toBe('')
  })

  it('keeps estimates and coverage with the correct scope, without adding the owner twice', () => {
    const own = { total: 200, estimated: 0, coverage: 'complete' as const }
    const family = { total: 1200, estimated: 30, coverage: 'partial' as const }
    expect(usageSummaryText(own, family, 'en', t, 'team-review')).toBe(
      'Including collaborators: 1,200 tokens · Including 30 estimated · Incomplete usage record · Lead reviewer: 200 tokens')
    expect(usageSummaryText(own, undefined, 'en', t, 'team-review')).toBe('Lead reviewer: 200 tokens')
    expect(usageSummaryText(own, { total: 0, estimated: 0, coverage: 'none' }, 'en', t, 'run')).toBe('Digital human: 200 tokens')
  })

  it('formats counts the way the chat does, with millions for long runs', () => {
    expect(formatTokenCount(999)).toBe('999')
    expect(formatTokenCount(4_550)).toBe('4.5K')
    expect(formatTokenCount(46_400)).toBe('46K')
    expect(formatTokenCount(5_240_000)).toBe('5.2M')
  })

  it('totals everything the model processed and splits it on hover', () => {
    const usage = { inputTokens: 1_200, outputTokens: 800, cacheReadTokens: 42_000, cacheCreationTokens: 2_400 }

    expect(runTokenTotal(usage)).toBe('46K')
    expect(runTokenBreakdown(usage, t)).toBe('Input: 1.2K\nOutput: 800\nCache read: 42K\nCache write: 2.4K')
  })
})
