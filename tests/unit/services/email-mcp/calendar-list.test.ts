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

it('reads XML carriage returns and orders Windows time zones by instant without decoding CDATA', async () => {
  const xml = `<c:calendar-data>BEGIN:VEVENT&#xD;\nUID:east&#xD;\nDTSTART;TZID=Eastern Standard Time:20270701T090000&#xD;\nEND:VEVENT</c:calendar-data>
    <c:calendar-data><![CDATA[BEGIN:VEVENT\nUID:china\nSUMMARY:A &amp; B\nDTSTART;TZID="China Standard Time":20270701T090000\nEND:VEVENT
    ]]></c:calendar-data>
    <c:calendar-data>BEGIN:VEVENT\nUID:utc\nDTSTART:20270701T133000Z\nEND:VEVENT</c:calendar-data>
    <c:calendar-data>BEGIN:VEVENT\nUID:later\nDTSTART:20270701T163000Z\nEND:VEVENT</c:calendar-data>
    <c:calendar-data>BEGIN:VEVENT\nUID:pacific\nDTSTART;TZID="Pacific Standard Time":20270701T090000\nEND:VEVENT</c:calendar-data>
    <c:calendar-data>BEGIN:VEVENT\nUID:mountain\nDTSTART;TZID=Mountain Standard Time:20270701T090000\nEND:VEVENT</c:calendar-data>
    <c:calendar-data>BEGIN:VEVENT\nUID:central\nDTSTART;TZID=Central Standard Time:20270701T090000\nEND:VEVENT</c:calendar-data>`
  vi.stubGlobal('fetch', async () => new Response(xml, { status: 207 }))
  const page = await calendar.listEvents('2027-07-01', '2027-07-01')
  expect(page.events.map(event => event.uid)).toEqual(['china', 'east', 'utc', 'central', 'mountain', 'pacific', 'later'])
  expect(page.events[0].summary).toBe('A &amp; B')
  expect(page.incomplete).toBe(false)
})

function fixedZone(name: string, offset: string) {
  return `BEGIN:VTIMEZONE\nTZID:${name}\nBEGIN:STANDARD\nDTSTART:19700101T000000\nTZOFFSETFROM:${offset}\nTZOFFSETTO:${offset}\nEND:STANDARD\nEND:VTIMEZONE`
}

it.each(['Singapore Standard Time', 'Local/Fixed8', 'Local/UTC+08:00', 'Local/UTC-03:00'])('uses the supplied offset for %s before limiting', async name => {
  const xml = `<c:calendar-data>BEGIN:VCALENDAR\n${fixedZone(name, '+0800')}
BEGIN:VEVENT\nUID:local\nSUMMARY:Lunch\nLOCATION:West\nDTSTART;TZID="${name}":20270104T120000\nDTEND;TZID="${name}":20270104T130000\nEND:VEVENT
BEGIN:VEVENT\nUID:utc\nDTSTART:20270104T080000Z\nEND:VEVENT\nEND:VCALENDAR</c:calendar-data>`
  vi.stubGlobal('fetch', async () => new Response(xml.replace(/\n/g, '\r\n'), { status: 207 }))
  const page = await calendar.listEvents('2027-01-04', '2027-01-04', 1)
  expect(page).toMatchObject({ hasMore: true, incomplete: false,
    events: [{ uid: 'local', summary: 'Lunch', location: 'West', start: '2027-01-04 12:00', end: '2027-01-04 13:00' }] })
})

it('does not infer an offset from a quoted name without a definition', async () => {
  report('local\nDTSTART;TZID="Local/UTC+08:00":20270104T120000')
  const page = await calendar.listEvents('2027-01-04', '2027-01-04')
  expect(page).toMatchObject({ events: [], incomplete: true })
})

it('isolates calendar-local offsets and refuses ambiguous or changing definitions', async () => {
  const east = fixedZone('Local/Test', '+0800')
  const west = fixedZone('Local/Test', '-0530')
  const calendars = [east, west, '', `${east}\n${west}`, east.replace('END:STANDARD', 'RRULE:FREQ=YEARLY\nEND:STANDARD'),
    east.replace('TZOFFSETFROM:+0800', 'TZOFFSETFROM:+0700')]
  const xml = calendars.map((zones, index) => `BEGIN:VCALENDAR\n${zones}\nBEGIN:VEVENT\nUID:${index}\nDTSTART;TZID=Local/Test:20270103T230000\nEND:VEVENT\nEND:VCALENDAR`).join('\n')
  vi.stubGlobal('fetch', async () => new Response(`<c:calendar-data>${xml}</c:calendar-data>`, { status: 207 }))
  const page = await calendar.listEvents('2027-01-04', '2027-01-04')
  expect(page.events.map(event => event.uid)).toEqual(['1'])
  const bothDays = await calendar.listEvents('2027-01-03', '2027-01-04')
  expect(bothDays.events.map(event => event.uid)).toEqual(['0', '1'])
  expect(bothDays.incomplete).toBe(true)
})

it('orders Tokyo and India meetings before limiting a UTC day', async () => {
  report('utc\nDTSTART:20270104T080000Z', 'india\nDTSTART;TZID=India Standard Time:20270104T120000',
    'tokyo\nDTSTART;TZID=Tokyo Standard Time:20270104T120000')
  const page = await calendar.listEvents('2027-01-04', '2027-01-04', 2)
  expect(page.events.map(event => event.uid)).toEqual(['tokyo', 'india'])
  expect(page).toMatchObject({ hasMore: true, incomplete: false })
})

it('uses the same UTC bounds for the REPORT and local results with unpadded dates', async () => {
  report('before\nDTSTART:20270103T235900Z', 'first\nDTSTART:20270104T000000Z',
    'last\nDTSTART:20270106T170000Z', 'after\nDTSTART:20270107T000000Z')
  const page = await calendar.listEvents('2027-1-4', '2027-1-6')
  expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    body: expect.stringContaining('start="20270104T000000Z" end="20270107T000000Z"'),
  }))
  expect(page.events.map(event => event.uid)).toEqual(['first', 'last'])
})

it('keeps a cancelled one-off without expanding a cancelled series', async () => {
  report('one\nDTSTART:20270104T090000Z\nDTEND:20270104T100000Z\nstatus:cancelled',
    'series\nDTSTART:20270104T080000Z\nRRULE:FREQ=DAILY\nSTATUS:CANCELLED')
  const page = await calendar.listEvents('2027-01-04', '2027-01-06')
  expect(page.events).toMatchObject([{ uid: 'one', status: 'cancelled' }])
  expect(page).toMatchObject({ hasMore: false, incomplete: false })
})

it('stops the original schedule at a range cancellation but keeps independent changes', async () => {
  report('a\nDTSTART:20270101T090000Z\nRRULE:FREQ=DAILY',
    'a\nRECURRENCE-ID;RANGE=THISANDFUTURE:20270102T090000Z\nstatus:CANCELLED',
    'a\nRECURRENCE-ID:20270103T090000Z\nDTSTART:20270104T150000Z')
  const page = await calendar.listEvents('2027-01-01', '2027-01-07', 2)
  expect(page.events.map(event => event.start)).toEqual(['2027-01-01 09:00', '2027-01-04 15:00'])
  expect(page).toMatchObject({ hasMore: false, incomplete: false })
})

it('does not assign a master duration to an unsupported period', async () => {
  report('a\nDTSTART:20261229T090000Z\nRRULE:FREQ=DAILY\nRDATE;VALUE=PERIOD:20261229T230000Z/20261230T020000Z')
  const page = await calendar.listEvents('2026-12-29', '2026-12-30')
  expect(page.events.map(event => event.start)).toEqual(['2026-12-29 09:00', '2026-12-30 09:00'])
  expect(page.incomplete).toBe(true)
})

it.each([
  'DTSTART:20261228T090000Z\nRRULE:FREQ=WEEKLY',
  'DTSTART:20261228T090000Z\nRDATE:20270104T090000Z',
  'DTSTART:20270104T090000Z\nRECURRENCE-ID:20270103T090000Z',
])('identifies whole-series deletion even when only one occurrence matches: %s', async body => {
  report(`meeting\n${body}`)
  const page = await calendar.listEvents('2027-01-04', '2027-01-04', 1)
  expect(page.events).toMatchObject([{ uid: 'meeting', delete_scope: 'entire_series' }])
  expect(page.hasMore).toBe(false)
})

it('recognizes distinct expanded slots before limiting but not repeated copies of a standalone event', async () => {
  report('a\nDTSTART:20270104T090000Z', 'a\nDTSTART:20270104T100000Z',
    'b\nDTSTART:20270104T110000Z', 'b\nDTSTART:20270104T110000Z', 'b\nDTSTART;TZID=Asia/Shanghai:20270104T190000')
  const first = await calendar.listEvents('2027-01-04', '2027-01-04', 1)
  expect(first.events).toMatchObject([{ uid: 'a', delete_scope: 'entire_series' }])
  expect(first.hasMore).toBe(true)
  const all = await calendar.listEvents('2027-01-04', '2027-01-04')
  expect(all.events.map(event => event.delete_scope)).toEqual(['entire_series', 'entire_series', undefined])
})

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
