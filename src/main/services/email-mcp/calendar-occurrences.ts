import { RRuleTemporal } from 'rrule-temporal'
import type { CalendarEvent } from './caldav-client'

type Component = {
  body: string
  event: Omit<CalendarEvent, 'start' | 'end'>
  zones?: ReadonlyMap<string, string | undefined>
}
type Instant = ReturnType<RRuleTemporal['options']>['dtstart']
type Occurrence = { time: number; slot: number; event: CalendarEvent }

type Overrides = { slots: Set<number>; until: number }
type Candidates = Generator<Occurrence | null>

// CLDR territory 001 defaults. Windows 'Standard Time' names also apply during daylight saving.
const windowsZones = new Map([
  ['china standard time', 'Asia/Shanghai'],
  ['tokyo standard time', 'Asia/Tokyo'],
  ['india standard time', 'Asia/Kolkata'],
  ['eastern standard time', 'America/New_York'],
  ['central standard time', 'America/Chicago'],
  ['mountain standard time', 'America/Denver'],
  ['pacific standard time', 'America/Los_Angeles'],
])

function normalizeTime(line: string, zones?: Component['zones']): string {
  return line
    .replace(/;TZID=(?:"([^"]+)"|([^";:]+))(?=[;:])/i, (parameter, quoted: string | undefined, bare: string) => {
      const name = quoted ?? bare
      const zone = windowsZones.get(name.toLowerCase())
      if (zone) return `;TZID=${zone}`
      const offset = zones?.get(name)
      return offset ? `;TZID=${offset}` : parameter
    })
    .replace(/\d{8}T\d{4}(?=Z?(?:,|$))/gi, '$&00')
}

// Use the same timezone parser for detached dates and the series they override.
function dateFromLine(line: string, zones?: Component['zones']): Instant {
  const start = normalizeTime(line, zones).replace(/^[^;:]+/, 'DTSTART')
  return new RRuleTemporal({ rruleString: `${start}\nRRULE:FREQ=DAILY;COUNT=1` }).options().dtstart
}

function display(date: Instant, allDay: boolean): string {
  const local = date.toPlainDateTime().toString()
  return allDay ? local.slice(0, 10).replace(/-/g, '') : local.slice(0, 16).replace('T', ' ')
}

function* occurrences(
  { body, event, zones }: Component, from: number, until: number,
  starts: Map<string, number | 'series'>, overrides?: Overrides, slot?: number,
): Candidates {
  const startLine = body.match(/^DTSTART[;:].+$/mi)?.[0]
  if (!startLine || !event.uid) throw new Error('Missing event identity or start')
  // Detached instances describe one original slot, even if a server repeats the master rule.
  const lines: string[] = slot === undefined ? body.match(/^(?:RRULE|RDATE|EXDATE)[;:].+$/gmi) ?? [] : []
  if (!lines.some(line => /^RRULE:/i.test(line))) lines.push('RRULE:FREQ=DAILY;COUNT=1')
  const rule = new RRuleTemporal({
    rruleString: [startLine, ...lines].map(line => normalizeTime(line, zones)).join('\n'),
    maxIterations: 4096,
    maxCandidateEvaluations: 10000,
  })
  const start = rule.options().dtstart
  // Expanded responses can omit recurrence fields. Duplicate reports of one instant are not a series.
  const first = starts.get(event.uid)
  if (first === undefined) starts.set(event.uid, start.epochMilliseconds)
  else if (first !== start.epochMilliseconds) starts.set(event.uid, 'series')
  const allDay = /:\d{8}$/.test(startLine)
  const endLine = body.match(/^DTEND[;:].+$/mi)?.[0]
  const duration = body.match(/^DURATION:(.+)$/mi)?.[1] ?? (allDay ? 'P1D' : 'PT0S')
  const end = endLine ? dateFromLine(endLine, zones) : start.add(duration)
  const length = end.epochMilliseconds - start.epochMilliseconds
  if (length < 0) throw new Error('Negative event duration')

  // A meeting already in progress overlaps the window; one ending at its start does not.
  const lower = !endLine && /[DW]/i.test(duration)
    ? start.add({ milliseconds: from - start.epochMilliseconds }).subtract(duration).epochMilliseconds
    : from - length
  const stop = slot === undefined && overrides ? overrides.until : until
  let current = rule.next(new Date(lower), length === 0)
  while (current && current.epochMilliseconds < stop) {
    const time = current.epochMilliseconds
    if (slot === undefined && overrides?.slots.has(time)) {
      // Even a skipped slot can require a costly COUNT lookup. Return control to the time slice.
      yield null
    } else {
      const finish = endLine ? current.add({ milliseconds: length }).withTimeZone(end.timeZoneId) : current.add(duration)
      if (time >= from || finish.epochMilliseconds > from) {
        yield {
          time,
          slot: slot ?? time,
          event: {
            ...event,
            start: display(current, allDay),
            end: endLine || length ? display(finish, allDay) : '',
          },
        }
      }
    }
    const next = rule.next(current, false)
    if (next && next.epochMilliseconds <= time) throw new Error('Non-advancing recurrence')
    current = next
  }
}

export async function listOccurrences(components: Iterable<Component>, from: number, until: number, limit: number) {
  const overrides = new Map<string, Overrides>()
  const starts = new Map<string, number | 'series'>()
  const sources: { component: Component; slot?: number }[] = []
  let unresolved = 0
  let resumeAt = performance.now() + 8
  function yieldTurn() {
    return new Promise<void>(resolve => setImmediate(() => {
      resumeAt = performance.now() + 8
      resolve()
    }))
  }

  // An exception can move into or out of the window independently of its original slot.
  for (const component of components) {
    if (performance.now() >= resumeAt) await yieldTurn()
    const { body, event } = component
    const id = body.match(/^RECURRENCE-ID[;:].+$/mi)?.[0]
    let slot: number | undefined
    if (id) {
      try {
        slot = dateFromLine(id, component.zones).epochMilliseconds
        const changes = overrides.get(event.uid) ?? { slots: new Set<number>(), until }
        changes.slots.add(slot)
        if (/;RANGE="?THISANDFUTURE"?(?=[;:])/i.test(id)) {
          changes.until = Math.min(changes.until, slot)
          if (event.status !== 'cancelled') unresolved++
        }
        overrides.set(event.uid, changes)
      } catch {
        unresolved++
      }
    }
    // A cancelled one-off remains searchable; a series cancellation removes occurrences.
    if (/^(?:RECURRENCE-ID|RRULE|RDATE|EXDATE|EXRULE)[;:]/mi.test(body)) {
      starts.set(event.uid, 'series')
      if (event.status === 'cancelled') continue
    }
    // PERIOD has its own end; treating it as a plain RDATE would invent a duration.
    const supported = body.replace(/^RDATE;[^:\r\n]*VALUE="?PERIOD"?[^\r\n]*$/gmi, '')
    if (supported !== body) unresolved++
    sources.push({ component: { ...component, body: supported }, slot })
  }

  // Keep one candidate per series. Only the winner needs another lookup.
  const heads: { iterator: Candidates; value: Occurrence }[] = []
  async function advance(iterator: Candidates) {
    try {
      for (;;) {
        if (performance.now() >= resumeAt) await yieldTurn()
        const result = iterator.next()
        if (result.done) return
        if (result.value) {
          heads.push({ iterator, value: result.value })
          return
        }
      }
    } catch {
      unresolved++
    }
  }
  for (const { component, slot } of sources) {
    await advance(occurrences(component, from, until, starts, overrides.get(component.event.uid), slot))
  }

  const events: CalendarEvent[] = []
  const seen = new Set<string>()
  while (heads.length) {
    if (performance.now() >= resumeAt) await yieldTurn()
    let first = 0
    for (let i = 1; i < heads.length; i++) {
      if (heads[i].value.time < heads[first].value.time) first = i
    }
    const [{ iterator, value }] = heads.splice(first, 1)
    const key = `${value.event.uid}:${value.slot}`
    if (!seen.has(key)) {
      seen.add(key)
      if (starts.get(value.event.uid) === 'series') value.event.delete_scope = 'entire_series'
      events.push(value.event)
      if (events.length > limit) break
    }
    await advance(iterator)
  }
  if (unresolved) console.warn(`[EmailMCP][CalDAV] Incomplete event list: ${unresolved} invalid, unsupported or over-budget calendar entries`)
  return { events: events.slice(0, limit), hasMore: events.length > limit, incomplete: unresolved > 0 }
}
