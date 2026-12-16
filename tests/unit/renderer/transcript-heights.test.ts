import { expect, it } from 'vitest'
import type { Message } from '../../../src/renderer/types'
import { nextTranscriptRows } from '../../../src/renderer/components/chat/transcript/transcript-rows'
import { HistoryHeights } from '../../../src/renderer/components/chat/transcript/history-heights'

it('keeps measured heights and scrollbar hits across a distant jump, an edit and a prepended page', () => {
  const messages: Message[] = Array.from({ length: 1024 }, (_, i) => ({
    id: String(i), timestamp: '', role: 'user', content: 'text',
  }))
  const rows = nextTranscriptRows(null, messages, false)
  const heights = new HistoryHeights(rows)
  expect(heights.locate(0, 1024).top).toBe(1024 * 96)
  heights.measure(130, 50.5)
  heights.measure(131, 0)
  expect(heights.locate(0, 1024, 130 * 96 + 50.5)).toEqual({ index: 132, top: 130 * 96 + 50.5 })
  expect(heights.locate(100, 900).top).toBe(798 * 96 + 50.5)
  const changed = [...messages]
  changed[300] = { ...changed[300], role: 'assistant', content: 'x'.repeat(4000) }
  const edited = nextTranscriptRows(rows, changed, false)
  heights.update(edited)
  expect(heights.locate(0, 1024).top).toBe(1021 * 96 + 50.5 + 1000)
  heights.update(nextTranscriptRows(edited, [{ ...messages[0], id: 'older' }, ...changed], false))
  expect(heights.locate(1, 1025, 130 * 96 + 50.5).index).toBe(133)
  expect(heights.locate(0, 1025).top).toBe(1022 * 96 + 50.5 + 1000)
})
