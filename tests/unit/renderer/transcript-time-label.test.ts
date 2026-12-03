/**
 * The time above a stretch of conversation: when it appears, and how it reads.
 * Rows are decided from their neighbour alone, so a label never depends on
 * which rows are mounted.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { showsTimeLabel, previousDrawn } from '../../../src/renderer/components/chat/transcript/time-label'
import { formatTranscriptTime } from '../../../src/renderer/utils/format-time'
import type { Message } from '../../../src/renderer/types'

const at = (...args: [number, number, number, number, number]) => new Date(args[0], args[1], args[2], args[3], args[4]).toISOString()
const row = (role: Message['role'], timestamp: string, source?: Message['source']) => ({ role, timestamp, source }) as Pick<Message, 'role' | 'timestamp' | 'source'>

describe('showsTimeLabel', () => {
  it('labels the first row, however it reads', () => {
    expect(showsTimeLabel(row('user', at(2026, 11, 3, 9, 0)), undefined)).toBe(true)
    expect(showsTimeLabel(row('assistant', at(2026, 11, 3, 9, 0)), undefined)).toBe(true)
  })

  it('stays quiet through a continuous conversation', () => {
    const q = row('user', at(2026, 11, 3, 9, 0))
    expect(showsTimeLabel(row('user', at(2026, 11, 3, 9, 29)), q)).toBe(false)
    expect(showsTimeLabel(row('user', at(2026, 11, 3, 9, 0)), row('assistant', at(2026, 11, 3, 9, 0)))).toBe(false)
  })

  it('labels a message after a pause of 30 minutes or more', () => {
    const before = row('assistant', at(2026, 11, 3, 9, 0))
    expect(showsTimeLabel(row('user', at(2026, 11, 3, 9, 30)), before)).toBe(true)
    expect(showsTimeLabel(row('user', at(2026, 11, 3, 9, 29)), before)).toBe(false)
  })

  it('labels the first message of a new calendar day even after a short pause', () => {
    expect(showsTimeLabel(row('user', at(2026, 11, 4, 0, 5)), row('assistant', at(2026, 11, 3, 23, 50)))).toBe(true)
  })

  it('never splits a reply from the question it answers, however long the turn ran', () => {
    const question = row('user', at(2026, 11, 3, 23, 50))
    expect(showsTimeLabel(row('assistant', at(2026, 11, 4, 3, 0)), question)).toBe(false)
  })

  it('labels a message the assistant sends on its own after a pause', () => {
    expect(showsTimeLabel(row('assistant', at(2026, 11, 3, 15, 0)), row('assistant', at(2026, 11, 3, 9, 0)))).toBe(true)
  })

  it('labels a push that follows the owner\u2019s message days later, which answers nothing', () => {
    const asked = row('user', at(2026, 11, 1, 9, 0))
    expect(showsTimeLabel(row('assistant', at(2026, 11, 4, 9, 0), 'push'), asked)).toBe(true)
    expect(showsTimeLabel(row('assistant', at(2026, 11, 1, 9, 1), 'push'), asked)).toBe(false)
  })

  it('does not label what is not drawn or cannot be read', () => {
    expect(showsTimeLabel(row('system', at(2026, 11, 3, 9, 0), 'environment-notice'), undefined)).toBe(false)
    expect(showsTimeLabel(row('user', 'not a time'), row('user', at(2026, 11, 3, 9, 0)))).toBe(false)
  })

  it('labels a row whose predecessor has no readable time', () => {
    expect(showsTimeLabel(row('user', at(2026, 11, 3, 9, 0)), row('assistant', ''))).toBe(true)
  })
})

describe('previousDrawn', () => {
  const rows = [
    row('user', at(2026, 11, 1, 9, 0)),
    row('system', at(2026, 11, 3, 9, 0), 'environment-notice'),
    row('system', at(2026, 11, 3, 9, 1), 'environment-notice'),
    row('user', at(2026, 11, 3, 9, 2)),
  ]

  it('skips rows that are not drawn, so they cannot take a pause or a new day from the next message', () => {
    expect(previousDrawn(rows, 3)).toBe(rows[0])
    expect(showsTimeLabel(rows[3], previousDrawn(rows, 3))).toBe(true)
  })

  it('finds nothing before the first drawn row, so that row is labelled', () => {
    const hiddenFirst = [rows[1], rows[3]]
    expect(previousDrawn(hiddenFirst, 1)).toBeUndefined()
    expect(showsTimeLabel(hiddenFirst[1], previousDrawn(hiddenFirst, 1))).toBe(true)
    expect(previousDrawn(rows, 0)).toBeUndefined()
  })
})

describe('formatTranscriptTime', () => {
  const NOW = new Date(2026, 11, 3, 14, 0).getTime()
  const t = (text: string) => ({ Today: 'Today', Yesterday: 'Yesterday' })[text] ?? text
  const ZONE = process.env.TZ

  afterEach(() => {
    vi.restoreAllMocks()
    if (ZONE === undefined) delete process.env.TZ
    else process.env.TZ = ZONE
  })

  it('says today and yesterday in words, with the time', () => {
    expect(formatTranscriptTime(new Date(2026, 11, 3, 9, 41).getTime(), t, NOW, 'en')).toBe('Today 09:41 AM')
    expect(formatTranscriptTime(new Date(2026, 11, 2, 15, 20).getTime(), t, NOW, 'en')).toBe('Yesterday 03:20 PM')
    expect(formatTranscriptTime(new Date(2026, 11, 3, 9, 41).getTime(), t, NOW, 'zh-CN')).toBe('Today 09:41')
  })

  it('reads the late hours of yesterday as yesterday, not as today', () => {
    expect(formatTranscriptTime(new Date(2026, 11, 2, 23, 59).getTime(), t, new Date(2026, 11, 3, 0, 1).getTime(), 'zh-CN')).toBe('Yesterday 23:59')
  })

  it('gives the date and time from the day before yesterday, with the year only when it is not this one', () => {
    const thisYear = formatTranscriptTime(new Date(2026, 10, 12, 15, 20).getTime(), t, NOW, 'zh-CN')
    expect(thisYear).toContain('11月12日')
    expect(thisYear).toContain('15:20')
    expect(thisYear).not.toContain('2026')
    const earlier = formatTranscriptTime(new Date(2025, 10, 12, 15, 20).getTime(), t, NOW, 'zh-CN')
    expect(earlier).toContain('2025')
    expect(earlier).toContain('11月12日')
    expect(formatTranscriptTime(new Date(2026, 10, 12, 15, 20).getTime(), t, NOW, 'en')).toMatch(/Nov 12/)
  })

  it('reads a time ahead of now as today and an unreadable one as nothing', () => {
    expect(formatTranscriptTime(NOW + 5 * 60_000, t, NOW, 'en')).toMatch(/^Today /)
    expect(formatTranscriptTime(Number.NaN, t, NOW, 'en')).toBe('')
  })

  it('builds its formatters once for a transcript, not once per label', () => {
    const built = vi.spyOn(Intl, 'DateTimeFormat')
    const times = Array.from({ length: 100 }, (_, index) => NOW - index * 86_400_000 * 3)
    times.forEach(time => formatTranscriptTime(time, t, NOW, 'ko'))
    // Time, day, this year and other years, and at most one look at the system's zone.
    expect(built.mock.calls.filter(args => args.length > 0).length).toBeLessThanOrEqual(4)
  })
})
