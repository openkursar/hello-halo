import { afterEach, expect, it, vi } from 'vitest'
import { codexToolUsage, countPatchLines } from '../../../../../src/main/services/agent/codex/usage'
import type { FileChangeItem } from '../../../../../src/main/services/agent/codex/types/codex-protocol'

const files = (changes: FileChangeItem['changes']) => codexToolUsage({ type: 'fileChange', status: 'completed', changes }, 'call', 'Edit', 1, 2)
const added = (path: string, diff: string) => ({ path, kind: { type: 'add' as const }, diff })
const gap = [expect.objectContaining({ subtype: 'tool_outcome', outcome: 'succeeded' }), expect.objectContaining({ subtype: 'usage_gap', reason: 'file_change_unavailable' })]

afterEach(() => { vi.restoreAllMocks() })

it.each([
  [true, undefined, 'succeeded'], [false, undefined, 'failed'], [false, 'completed', 'failed'],
  [null, undefined, 'unknown'], [true, 'failed', 'failed'], [false, 'cancelled', 'cancelled'],
] as const)('uses the dynamic tool result %s with execution status %s', (success, status, outcome) => {
  expect(codexToolUsage({ type: 'dynamicToolCall', success, status }, 'dynamic', 'custom', 10, 30)[0]).toMatchObject({ outcome })
})

it('rejects the entire observation when individually eligible files exceed the receipt limit', () => {
  const diff = 'line\n'.repeat(36_000)
  expect(files(Array.from({ length: 128 }, (_, index) => added(String(index), diff)))).toEqual(gap)
  expect(files(Array.from({ length: 129 }, () => added('x', '')))).toEqual(gap)
})

it('shares the deadline across files and does not emit a counted prefix', () => {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now++)
  expect(files(Array.from({ length: 128 }, (_, index) => added(String(index), 'a\n')))).toEqual(gap)
  expect(now).toBeLessThan(16)
})

it('honors the deadline inside one patch and counts bounded CRLF patches normally', () => {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now++)
  expect(countPatchLines('@@ -0,0 +1,5000 @@\n' + '+added\n'.repeat(5000))).toBeUndefined()
  expect(countPatchLines('@@ -1 +1 @@\r\n-removed\r\n+added\r\n')).toEqual({ added: 1, removed: 1 })
})
