import { RRuleTemporal } from 'rrule-temporal'
import type { CalendarEvent } from './caldav-client'

type Component = { body: string; event: Omit<CalendarEvent, 'start' | 'end'> }
type Instant = ReturnType<RRuleTemporal['options']>['dtstart']
type Occurrence = { time: number; slot: number; event: CalendarEvent }

function normalizeTime(line: string): string {
  return line.replace(/\d{8}T\d{4}(?=Z?(?:,|$))/gi, '$&00')
}

// Use the same timezone parser for detached dates and the series they override.
function dateFromLine(line: string): Instant {
  const start = normalizeTime(line).replace(/^[^;:]+/, 'DTSTART')
  return new RRuleTemporal({ rruleString: `${start}\nRRULE:FREQ=DAILY;COUNT=1` }).options().dtstart
}

function display(date: Instant, allDay: boolean): string {
  const local = date.toPlainDateTime().toString()
  return allDay ? local.slice(0, 10).replace(/-/g, '') : local.slice(0, 16).replace('T', ' ')
}

function* occurrences({ body, event }: Component, from: number, until: number, overrides?: Set<number>, slot?: number): Generator<Occurrence> {
  const startLine = body.match(/^DTSTART[;:].+$/mi)?.[0]
  if (!startLine || !event.uid) throw new Error('Missing event identity or start')
  // Detached instances describe one original slot, even if a server repeats the master rule.
  const lines: string[] = slot === undefined ? body.match(/^(?:RRULE|RDATE|EXDATE)[;:].+$/gmi) ?? [] : []
  if (!lines.some(line => /^RRULE:/i.test(line))) lines.push('RRULE:FREQ=DAILY;COUNT=1')
  const rule = new RRuleTemporal({
    rruleString: [startLine, ...lines].map(normalizeTime).join('\n'),
    maxIterations: 4096,
    maxCandidateEvaluations: 10000,
  })
  const start = rule.options().dtstart
  const allDay = /:\d{8}$/.test(startLine)
  const endLine = body.match(/^DTEND[;:].+$/mi)?.[0]
  const duration = body.match(/^DURATION:(.+)$/mi)?.[1] ?? (allDay ? 'P1D' : 'PT0S')
  const end = endLine ? dateFromLine(endLine) : start.add(duration)
  const length = end.epochMilliseconds - start.epochMilliseconds
  if (length < 0) throw new Error('Negative event duration')

  // A meeting already in progress overlaps the window; one ending at its start does not.
  const lower = !endLine && /[DW]/i.test(duration)
    ? start.add({ milliseconds: from - start.epochMilliseconds }).subtract(duration).epochMilliseconds
    : from - length
  let current = rule.next(new Date(lower), length === 0)
  while (current && current.epochMilliseconds < until) {
    const time = current.epochMilliseconds
    if (slot !== undefined || !overrides?.has(time)) {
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
  const overrides = new Map<string, Set<number>>()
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
        slot = dateFromLine(id).epochMilliseconds
        const slots = overrides.get(event.uid) ?? new Set<number>()
        slots.add(slot)
        overrides.set(event.uid, slots)
        if (/;RANGE=THISANDFUTURE/i.test(id)) unresolved++
      } catch {
        unresolved++
      }
    }
    if (event.status !== 'cancelled') sources.push({ component, slot })
  }

  // Keep one candidate per series. Only the winner needs another lookup.
  const heads: { iterator: Generator<Occurrence>; value: Occurrence }[] = []
  function advance(iterator: Generator<Occurrence>) {
    try {
      const result = iterator.next()
      if (!result.done) heads.push({ iterator, value: result.value })
    } catch {
      unresolved++
    }
  }
  for (const { component, slot } of sources) {
    if (performance.now() >= resumeAt) await yieldTurn()
    advance(occurrences(component, from, until, overrides.get(component.event.uid), slot))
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
      events.push(value.event)
      if (events.length > limit) break
    }
    advance(iterator)
  }
  if (unresolved) console.warn(`[EmailMCP][CalDAV] Incomplete event list: ${unresolved} invalid, unsupported or over-budget calendar entries`)
  return { events: events.slice(0, limit), hasMore: events.length > limit, incomplete: unresolved > 0 }
}
