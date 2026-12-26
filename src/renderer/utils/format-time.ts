/**
 * Shared relative-time / elapsed-time formatters for anything showing "when
 * did this last run" or "how long has this been running" — the automation
 * detail header, its card-wall equivalent, the overview tab, and the task
 * panel's running items all need the identical wording/format.
 */

/**
 * "just now" / "{{count}}m ago" / "{{count}}h ago" / "{{count}}d ago".
 *
 * A future timestamp reads as "just now": clocks across the machines in one
 * office are never exactly aligned, so a member's event can legitimately carry
 * a stamp ahead of this one.
 */
export function formatTimeAgo(timestamp: number, t: (s: string, opts?: Record<string, unknown>) => string, now = Date.now()): string {
  const diff = now - timestamp
  if (diff <= 0) return t('just now')
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return t('just now')
  if (mins < 60) return t('{{count}}m ago', { count: mins })
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return t('{{count}}h ago', { count: hrs })
  const days = Math.floor(hrs / 24)
  return t('{{count}}d ago', { count: days })
}

const TIME_OPTIONS = { hour: '2-digit', minute: '2-digit' } as const
const DAY_OPTIONS = { month: '2-digit', day: '2-digit' } as const
const STAMP_OPTIONS = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } as const

interface DayTimeFormat { time: Intl.DateTimeFormat; day: Intl.DateTimeFormat }
interface StampFormat { thisYear: Intl.DateTimeFormat; otherYear: Intl.DateTimeFormat }

/**
 * A formatter keeps the time zone it was built in. Reading the system's zone
 * costs as much as building a formatter, so the rows of one render share a
 * check, and a change of zone applies within this long.
 */
const ZONE_RECHECK_MS = 1_000
let zoneCheckedAt = Number.NEGATIVE_INFINITY
let builtForZone: string | undefined
const formatsByLocale = new Map<string | undefined, DayTimeFormat>()
const stampsByLocale = new Map<string | undefined, StampFormat>()

/** Drops the formatters built for another time zone, at most once per `ZONE_RECHECK_MS`. */
function syncZone(): void {
  const checkAt = Date.now()
  // A clock set back would otherwise postpone the next check by as much.
  if (checkAt - zoneCheckedAt >= ZONE_RECHECK_MS || checkAt < zoneCheckedAt) {
    zoneCheckedAt = checkAt
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone
    if (zone !== builtForZone) {
      formatsByLocale.clear()
      stampsByLocale.clear()
      builtForZone = zone
    }
  }
}

/** Building a formatter costs far more than using one, and a list formats a time per row. */
function dayTimeFormat(locale: string | undefined): DayTimeFormat {
  syncZone()
  let format = formatsByLocale.get(locale)
  if (!format) {
    format = { time: new Intl.DateTimeFormat(locale, TIME_OPTIONS), day: new Intl.DateTimeFormat(locale, DAY_OPTIONS) }
    formatsByLocale.set(locale, format)
  }
  return format
}

function stampFormat(locale: string | undefined): StampFormat {
  syncZone()
  let format = stampsByLocale.get(locale)
  if (!format) {
    format = {
      thisYear: new Intl.DateTimeFormat(locale, STAMP_OPTIONS),
      otherYear: new Intl.DateTimeFormat(locale, { year: 'numeric', ...STAMP_OPTIONS }),
    }
    stampsByLocale.set(locale, format)
  }
  return format
}

/**
 * When a run started or a message arrived, the one way every list says it: the
 * time alone for today, the month and day before it otherwise. `locale`
 * defaults to the system's.
 */
export function formatRunStart(timestamp: number, now = Date.now(), locale?: string): string {
  const date = new Date(timestamp)
  // A formatter throws on an unreadable time, which reads "Invalid Date" as it always has.
  const format = Number.isNaN(date.getTime()) ? null : dayTimeFormat(locale)
  const time = format ? format.time.format(date) : date.toLocaleTimeString(locale, TIME_OPTIONS)
  if (new Date(now).toDateString() === date.toDateString()) return time
  return `${format ? format.day.format(date) : date.toLocaleDateString(locale, DAY_OPTIONS)} ${time}`
}

const DAY_MS = 24 * 3600e3
/** Up to this many days back, how long ago reads at a glance; past it, a date does. */
const RECENT_DAYS = 7
type DateKind = 'date' | 'dateYear' | 'dateTime'
const DATE_KIND_OPTIONS: Record<DateKind, Intl.DateTimeFormatOptions> = {
  date: { month: 'short', day: 'numeric' },
  dateYear: { year: 'numeric', month: 'short', day: 'numeric' },
  dateTime: { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
}
const datesByLocale = new Map<string, Intl.DateTimeFormat>()
let datesForZone: string | undefined

/** Built only when a list first needs one, and rebuilt with the others when the time zone changes. */
function dateFormat(locale: string | undefined, kind: DateKind): Intl.DateTimeFormat {
  dayTimeFormat(locale)
  if (datesForZone !== builtForZone) {
    datesByLocale.clear()
    datesForZone = builtForZone
  }
  const key = `${kind}|${locale ?? ''}`
  let format = datesByLocale.get(key)
  if (!format) {
    format = new Intl.DateTimeFormat(locale, DATE_KIND_OPTIONS[kind])
    datesByLocale.set(key, format)
  }
  return format
}

function startOfDay(timestamp: number): number {
  const date = new Date(timestamp)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/**
 * When a list's item last moved: how long ago while that is recent ("3h ago",
 * "Yesterday", "5d ago"), the date once it is not ("Nov 11"), with the year
 * once it is another year's. Sorted by time, old items' "days ago" would only count up.
 */
export function formatListTime(timestamp: number, t: (s: string, opts?: Record<string, unknown>) => string, now = Date.now(), locale?: string): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  if (now - timestamp < DAY_MS) return formatTimeAgo(timestamp, t, now)
  // Calendar days, so 23:00 yesterday reads "Yesterday" at 09:00, and a clock change never makes a day 23 or 25 hours.
  const days = Math.round((startOfDay(now) - startOfDay(timestamp)) / DAY_MS)
  if (days <= 1) return t('Yesterday')
  if (days <= RECENT_DAYS) return t('{{count}}d ago', { count: days })
  return dateFormat(locale, date.getFullYear() === new Date(now).getFullYear() ? 'date' : 'dateYear').format(date)
}

/** The whole moment, for a hover that backs up a short list time. */
export function formatFullTime(timestamp: number, locale?: string): string {
  const date = new Date(timestamp)
  return Number.isNaN(date.getTime()) ? '' : dateFormat(locale, 'dateTime').format(date)
}

/**
 * When a stretch of conversation began, the way a chat app puts it above the
 * messages: "Today 09:41", "Yesterday 15:20", then the date with its time, and
 * the year too once it is not this one. An unreadable time reads as nothing.
 * A time ahead of `now` (clocks across machines drift) reads as today.
 */
export function formatTranscriptTime(
  timestamp: number,
  t: (s: string) => string,
  now = Date.now(),
  locale?: string,
): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const daysAgo = Math.round((startOfDay(now) - startOfDay(timestamp)) / DAY_MS)
  if (daysAgo <= 1) {
    const time = dayTimeFormat(locale).time.format(date)
    return `${daysAgo === 1 ? t('Yesterday') : t('Today')} ${time}`
  }
  const stamp = stampFormat(locale)
  return (date.getFullYear() === new Date(now).getFullYear() ? stamp.thisYear : stamp.otherYear).format(date)
}

/** mm:ss for under an hour, h:mm:ss past that — running tasks rarely run long. */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}
