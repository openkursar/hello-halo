import { afterEach, expect, it, vi } from 'vitest'
import { CalDavClient } from '../../../../src/main/services/email-mcp/caldav-client'

const calendar = new CalDavClient(async () => ({
  address: 'me@example.org', username: 'me', password: '', caldavUrl: 'https://example.org/calendar/',
  imap: { host: 'example.org', port: 993 }, smtp: { host: 'example.org', port: 465, secure: true },
}))

afterEach(() => { vi.unstubAllGlobals() })

function report(...components: string[]) {
  const events = components.map(body => `BEGIN:VEVENT\nUID:${body}\nEND:VEVENT`).join('\n')
  const xml = `<cal:calendar-data><![CDATA[BEGIN:VCALENDAR\n${events}\nEND:VCALENDAR]]></cal:calendar-data>`
  vi.stubGlobal('fetch', vi.fn(async () => new Response(xml.replace(/\n/g, '\r\n'), { status: 207 })))
}

it('sorts actual occurrences with single meetings before applying the limit', async () => {
  report(...[1, 2, 3, 4, 5].map(day => `series-${day}\nDTSTART:2023120${day}T090000Z\nDTEND:2023120${day}T100000Z\nRRULE:FREQ=WEEKLY`),
    'single\nDTSTART:20270104T0800Z')
  const page = await calendar.listEvents('2026-12-30', '2027-01-06', 5)
  expect(page.events.map(event => event.start)).toEqual([
    '2027-01-01 09:00', '2027-01-02 09:00', '2027-01-03 09:00', '2027-01-04 08:00', '2027-01-04 09:00',
  ])
  expect(page.events[0].end).toBe('2027-01-01 10:00')
  expect(page.hasMore).toBe(true)
  expect(await calendar.listEvents('2026-12-30', '2027-01-06', 6)).toMatchObject({ hasMore: false, incomplete: false })
})

it('keeps distinct expanded instances and overlaps, not boundary touches or duplicate reports', async () => {
  report('a\nDTSTART:20270103T233000Z\nDURATION:PT1H', 'a\nDTSTART:20270104T120000Z',
    'a\nDTSTART:20270104T120000Z', 'b\nDTSTART;VALUE=DATE:20270104',
    'c\nDTSTART:20270103T230000Z\nDTEND:20270104T000000Z', 'd\nDTSTART:20270105T000000Z',
    'e\nDTSTART;TZID=Asia/Shanghai:20270105T073000', 'f\nDTSTART:20270104T234500Z')
  const page = await calendar.listEvents('2027-01-04', '2027-01-04', 5)
  expect(page.events.map(event => event.start)).toEqual(['2027-01-03 23:30', '20270104', '2027-01-04 12:00', '2027-01-05 07:30', '2027-01-04 23:45'])
  expect(page.hasMore).toBe(false)
})

it('uses the original slot for exclusions and the actual time for moved meetings', async () => {
  report('a\nDTSTART:20270101T090000Z\nRRULE:FREQ=DAILY;COUNT=5\nEXDATE:20270102T090000Z\nRDATE:20270107T090000Z',
    'a\nRECURRENCE-ID:20270101T090000Z\nDTSTART:20270106T150000Z',
    'a\nRECURRENCE-ID:20270103T090000Z\nSTATUS:CANCELLED',
    'a\nRECURRENCE-ID:20270104T090000Z\nDTSTART:20270108T100000Z')
  const page = await calendar.listEvents('2027-01-02', '2027-01-07')
  expect(page.events.map(event => event.start)).toEqual(['2027-01-05 09:00', '2027-01-06 15:00', '2027-01-07 09:00'])
})

it('seeks into old dense series and discloses unresolved rules without losing valid results', async () => {
  report('dense\nDTSTART:20000101T000000Z\nRRULE:FREQ=MINUTELY',
    'over-budget\nDTSTART:20000101T000000Z\nRRULE:FREQ=SECONDLY;COUNT=999999999')
  const page = await calendar.listEvents('2027-01-04', '2027-01-04', 2)
  expect(page.events.map(event => event.start)).toEqual(['2027-01-04 00:00', '2027-01-04 00:01'])
  expect(page).toMatchObject({ hasMore: true, incomplete: true })
})
