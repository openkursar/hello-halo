import { afterEach, expect, it, vi } from 'vitest'
import { diffLines } from 'diff'
import { dshToolUsage } from '../../../../../src/main/services/agent/dsh/usage'

vi.mock('diff', async importOriginal => {
  const actual = await importOriginal<typeof import('diff')>()
  return { ...actual, diffLines: vi.fn(actual.diffLines) }
})
const usage = (diffs: unknown[]) => dshToolUsage({ name: 'edit' }, 'call', 'Edit', { meta: { diffs } }, 100, false)
const hunk = { path: 'x', oldText: 'a\n', newText: 'b\n' }
const gap = [expect.objectContaining({ subtype: 'tool_outcome', outcome: 'succeeded' }), expect.objectContaining({ subtype: 'usage_gap', reason: 'file_change_unavailable' })]

afterEach(() => { vi.restoreAllMocks() })

it('passes only the time left to each diff and discards all file counts when the invocation expires', () => {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  vi.mocked(diffLines).mockImplementation(() => { now += 3; return [] })
  expect(usage(Array.from({ length: 128 }, () => hunk))).toEqual(gap)
  expect(vi.mocked(diffLines).mock.calls.map(call => call[2])).toEqual([
    { maxEditLength: 4096, timeout: 8 }, { maxEditLength: 4096, timeout: 5 }, { maxEditLength: 4096, timeout: 2 },
  ])
})

it('skips inputs that would exceed the tokenizer line budget before the library timeout starts', () => {
  expect(usage([{ ...hunk, oldText: '\n'.repeat(120_000) }])).toEqual(gap)
  expect(diffLines).not.toHaveBeenCalled()
})
