/**
 * Email MCP — CalDAV Client
 *
 * Handles calendar operations via CalDAV protocol.
 * Stateless HTTP client — each request is independent with Basic auth.
 *
 * The CalDAV URL comes with the mailbox (supports {host}, {email} and {username}
 * placeholders).
 */

import https from 'https'
import { calendarUrl, refusedPassword, type MailConnection } from './accounts'

// ============================================
// Types
// ============================================

export interface CalendarEvent {
  uid: string
  delete_scope?: 'entire_series'
  summary: string
  description: string
  start: string
  end: string
  location: string
  organizer: string
  attendees: EventAttendee[]
  status: string
  categories: string[]
}

export interface EventAttendee {
  name: string
  email: string
  status: string
}

export interface CreateEventOptions {
  summary: string
  start: string
  end: string
  description?: string
  location?: string
  attendees?: string[]
  reminderMinutes?: number
}

// ============================================
// CalDAV Client
// ============================================

export class CalDavClient {
  /** @param connection - Read for each request; the password is not kept here */
  constructor(private readonly connection: () => Promise<MailConnection>) {}

  /** Where requests go and how they authenticate, from the mailbox's current settings. */
  private async target(): Promise<{ calendarUrl: string; authHeader: string; agent: https.Agent; address: string; refused: () => Error }> {
    const connection = await this.connection()
    const url = calendarUrl(connection)
    if (!url) throw new Error('No calendar is set up for this mailbox')
    const tlsOptions: Record<string, unknown> = { rejectUnauthorized: connection.verifyCertificate === true }
    if (connection.tlsCiphers) tlsOptions.ciphers = connection.tlsCiphers
    return {
      calendarUrl: url,
      authHeader: 'Basic ' + Buffer.from(`${connection.username}:${connection.password}`).toString('base64'),
      agent: new https.Agent(tlsOptions),
      address: connection.address,
      refused: () => refusedPassword(connection, 'HTTP 401'),
    }
  }

  /**
   * List calendar events within a date range.
   */
  async listEvents(startDate: string, endDate: string, limit = 100) {
    const from = calendarDayUTC(startDate)
    const until = calendarDayUTC(endDate, 1)

    const body = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${toUTCCalendarFormat(from)}" end="${toUTCCalendarFormat(until)}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`

    console.log(`[EmailMCP][CalDAV] Listing events from ${startDate} to ${endDate}`)

    const target = await this.target()
    const response = await this.request(target, 'REPORT', target.calendarUrl, body, { 'Depth': '1' })
    const { listOccurrences } = await import('./calendar-occurrences')
    return listOccurrences(parseCalDavResponse(response), from.getTime(), until.getTime(), limit)
  }

  /**
   * Create a new calendar event.
   */
  async createEvent(options: CreateEventOptions): Promise<string> {
    const { randomUUID } = await import('crypto')
    const uid = randomUUID()
    const target = await this.target()
    const icsContent = buildICalEvent(uid, options, target.address)
    const eventUrl = `${target.calendarUrl}${uid}.ics`

    console.log(`[EmailMCP][CalDAV] Creating event: uid=${uid}, summary="${options.summary}"`)

    await this.request(target, 'PUT', eventUrl, icsContent, {
      'Content-Type': 'text/calendar; charset=utf-8',
      'If-None-Match': '*',
    })

    return uid
  }

  /**
   * Delete a calendar event by UID.
   */
  async deleteEvent(uid: string): Promise<void> {
    const target = await this.target()
    const eventUrl = `${target.calendarUrl}${uid}.ics`
    console.log(`[EmailMCP][CalDAV] Deleting event: uid=${uid}`)
    await this.request(target, 'DELETE', eventUrl)
  }

  /**
   * Send an HTTP request to the CalDAV server.
   */
  private async request(
    target: { authHeader: string; agent: https.Agent; refused: () => Error },
    method: string,
    url: string,
    body?: string,
    extraHeaders?: Record<string, string>
  ): Promise<string> {
    const headers: Record<string, string> = {
      'Authorization': target.authHeader,
      'Content-Type': 'application/xml; charset=utf-8',
      ...extraHeaders,
    }

    const response = await fetch(url, {
      method,
      headers,
      body: body || undefined,
      // @ts-expect-error - Node.js fetch supports agent option
      agent: target.agent,
    })

    // Accept 200, 201, 204, 207 (Multi-Status) as success
    if (response.status >= 200 && response.status < 300 || response.status === 207) {
      return await response.text()
    }

    if (response.status === 401) throw target.refused()
    const errorText = await response.text().catch(() => '')
    throw new Error(`CalDAV ${method} failed: HTTP ${response.status} ${response.statusText}. ${errorText.slice(0, 200)}`)
  }
}

// ============================================
// iCalendar Builder
// ============================================

function buildICalEvent(uid: string, options: CreateEventOptions, organizerEmail: string): string {
  const now = new Date()
  const dtstamp = toICalDateTime(now)
  const dtstart = toICalDateTime(parseLocalDateTime(options.start))
  const dtend = toICalDateTime(parseLocalDateTime(options.end))

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Halo//Email MCP//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VTIMEZONE',
    'TZID:Asia/Shanghai',
    'BEGIN:STANDARD',
    'DTSTART:19700101T000000',
    'TZOFFSETFROM:+0800',
    'TZOFFSETTO:+0800',
    'TZNAME:CST',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${dtstamp}`,
    `DTSTART;TZID=Asia/Shanghai:${dtstart}`,
    `DTEND;TZID=Asia/Shanghai:${dtend}`,
    `SUMMARY:${escapeICalText(options.summary)}`,
    `ORGANIZER;CN=${organizerEmail}:mailto:${organizerEmail}`,
  ]

  if (options.description) {
    lines.push(`DESCRIPTION:${escapeICalText(options.description)}`)
  }
  if (options.location) {
    lines.push(`LOCATION:${escapeICalText(options.location)}`)
  }

  // Add attendees
  if (options.attendees?.length) {
    for (const email of options.attendees) {
      lines.push(`ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${email}`)
    }
  }

  // Add reminder
  const reminderMinutes = options.reminderMinutes ?? 15
  if (reminderMinutes > 0) {
    lines.push('BEGIN:VALARM')
    lines.push('ACTION:DISPLAY')
    lines.push('DESCRIPTION:Reminder')
    lines.push(`TRIGGER:-PT${reminderMinutes}M`)
    lines.push('END:VALARM')
  }

  lines.push('END:VEVENT')
  lines.push('END:VCALENDAR')

  return lines.join('\r\n')
}

// ============================================
// iCalendar Parser (Simple)
// ============================================

function* parseCalDavResponse(xmlResponse: string) {
  const data = /<(?:[\w.-]+:)?calendar-data\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?calendar-data>/gi
  for (const [, block] of xmlResponse.matchAll(data)) {
    const text = block.trim()
    const ics = text.startsWith('<![CDATA[') ? text.slice(9, -3) : decodeXmlEntities(text)
    const unfolded = unfoldICalLine(ics)
    // A response may also contain bare VEVENTs. Only a VCALENDAR scopes zone definitions.
    const calendars = /^BEGIN:VCALENDAR\r?\n([\s\S]*?)^END:VCALENDAR|(^BEGIN:VEVENT\r?\n[\s\S]*?^END:VEVENT)/gim
    for (const [, wrapped, bare] of unfolded.matchAll(calendars)) {
      const calendar = wrapped ?? bare
      const zones = wrapped && /^BEGIN:VTIMEZONE/mi.test(wrapped) ? fixedOffsets(wrapped) : undefined
      for (const [, component] of calendar.matchAll(/^BEGIN:VEVENT\r?\n([\s\S]*?)^END:VEVENT/gim)) {
        const body = component.replace(/^BEGIN:VALARM[\s\S]*?^END:VALARM/gim, '')
        yield { body, event: parseVEvent(body), zones }
      }
    }
  }
}

function fixedOffsets(calendar: string) {
  const offsets = new Map<string, string | undefined>()
  for (const [, zone] of calendar.matchAll(/^BEGIN:VTIMEZONE\r?\n([\s\S]*?)^END:VTIMEZONE/gim)) {
    const name = extractICalProp(zone, 'TZID')
    if (!name) continue
    const offset = standardOffset(zone)
    // A conflicting or dynamic definition invalidates the fallback regardless of order.
    offsets.set(name, offsets.has(name) && offsets.get(name) !== offset ? undefined : offset)
  }
  for (const [name, offset] of offsets) {
    if (!offset) continue
    try {
      // Never substitute a snapshot for the host's time zone and its DST history.
      new Intl.DateTimeFormat('en', { timeZone: name })
      offsets.delete(name)
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
    }
  }
  return offsets
}

function standardOffset(zone: string): string | undefined {
  if (zone.match(/^TZID[;:]/gmi)?.length !== 1 || zone.match(/^BEGIN:/gmi)?.length !== 1) return
  if (/^(?:RRULE|RDATE|EXDATE|EXRULE)[;:]/mi.test(zone)) return
  const standard = zone.match(/^BEGIN:STANDARD\r?\n([\s\S]*?)^END:STANDARD/mi)?.[1]
  if (!standard || standard.match(/^TZOFFSET(?:FROM|TO):/gmi)?.length !== 2) return
  const from = extractICalProp(standard, 'TZOFFSETFROM')
  const to = extractICalProp(standard, 'TZOFFSETTO')
  if (from && from === to && /^[+-](?:[01]\d|2[0-3])[0-5]\d(?:00)?$/.test(from)) return from.slice(0, 5)
}

function parseVEvent(vevent: string): Omit<CalendarEvent, 'start' | 'end'> {
  const uid = extractICalProp(vevent, 'UID') || ''

  const summary = extractICalProp(vevent, 'SUMMARY') || ''
  const description = extractICalProp(vevent, 'DESCRIPTION') || ''
  const location = extractICalProp(vevent, 'LOCATION') || ''
  const status = extractICalProp(vevent, 'STATUS') || 'confirmed'

  // Parse organizer
  const organizerLine = extractICalLine(vevent, 'ORGANIZER')
  const organizer = organizerLine
    ? (organizerLine.match(/mailto:(.+)/i)?.[1] || organizerLine)
    : ''

  // Parse attendees
  const attendees = parseAttendees(vevent)

  // Parse categories
  const categoriesStr = extractICalProp(vevent, 'CATEGORIES')
  const categories = categoriesStr ? categoriesStr.split(',').map(c => c.trim()) : []

  return {
    uid,
    summary: unescapeICalText(summary),
    description: unescapeICalText(description),
    location: unescapeICalText(location),
    organizer,
    attendees,
    status: status.toLowerCase(),
    categories,
  }
}

function extractICalProp(vevent: string, prop: string): string | null {
  // Match property with possible parameters (e.g., DTSTART;TZID=...)
  const regex = new RegExp(`^${prop}(?:;[^:]*)?:(.*)$`, 'mi')
  const match = vevent.match(regex)
  return match ? unfoldICalLine(match[1].replace(/\r/g, '').trim()) : null
}

function extractICalLine(vevent: string, prop: string): string | null {
  const regex = new RegExp(`^${prop}(?:;[^:]*)?:(.*)$`, 'mi')
  const match = vevent.match(regex)
  return match ? match[1].replace(/\r/g, '').trim() : null
}

function parseAttendees(vevent: string): EventAttendee[] {
  const attendees: EventAttendee[] = []
  const regex = /^ATTENDEE(;[^:]*)?:(.*)$/gm
  let match: RegExpExecArray | null

  while ((match = regex.exec(vevent)) !== null) {
    const params = (match[1] || '').replace(/\r/g, '')
    const value = match[2].replace(/\r/g, '').trim()

    const email = value.match(/mailto:(.+)/i)?.[1] || value
    const name = params.match(/CN=([^;]*)/)?.[1] || email
    const partstat = params.match(/PARTSTAT=([^;]*)/)?.[1] || 'NEEDS-ACTION'

    attendees.push({
      name: name.replace(/"/g, ''),
      email,
      status: partstat.toLowerCase().replace(/-/g, '-'),
    })
  }

  return attendees
}

// ============================================
// Date/Time Helpers
// ============================================

// Date.parse can interpret unpadded dates as local midnight rather than UTC.
export function calendarDayUTC(date: string, offsetDays = 0): Date {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day + offsetDays))
}

function toUTCCalendarFormat(date: Date): string {
  return date.toISOString().slice(0, 10).replace(/-/g, '') + 'T000000Z'
}

/**
 * Parse "YYYY-MM-DD HH:MM" to Date.
 */
function parseLocalDateTime(str: string): Date {
  // Handle format "2026-04-15 10:00"
  const [datePart, timePart] = str.split(' ')
  const [year, month, day] = datePart.split('-').map(Number)
  const [hours, minutes] = (timePart || '00:00').split(':').map(Number)
  return new Date(year, month - 1, day, hours, minutes)
}

/**
 * Convert Date to iCalendar local datetime format "YYYYMMDDTHHMMSS".
 */
function toICalDateTime(date: Date): string {
  const y = date.getFullYear()
  const m = (date.getMonth() + 1).toString().padStart(2, '0')
  const d = date.getDate().toString().padStart(2, '0')
  const h = date.getHours().toString().padStart(2, '0')
  const min = date.getMinutes().toString().padStart(2, '0')
  const s = date.getSeconds().toString().padStart(2, '0')
  return `${y}${m}${d}T${h}${min}${s}`
}

// ============================================
// Text Helpers
// ============================================

function escapeICalText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n')
}

function unescapeICalText(text: string): string {
  return text
    .replace(/\\n/g, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
}

function unfoldICalLine(line: string): string {
  return line.replace(/\r?\n[ \t]/g, '')
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#(?:0*13|x0*d);/gi, '\r')
    .replace(/&#(?:0*10|x0*a);/gi, '\n')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}
