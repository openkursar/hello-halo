import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ActivityRow, RecentActivityRow } from '../../../shared/types/usage'
import { getCurrentLanguage, useTranslation } from '../../i18n'
import { formatInteger, formatWorkTime } from '../../lib/usage-format'
import { activityHeading, activityMember, statusLabel, taskHeading, usageQualityLabel } from './usage-labels'
import { UsageTokenValue } from './UsageParts'

export function activityTime(row: RecentActivityRow) {
  return 'activityId' in row ? row.lastAt ?? row.startedAt : row.observedAt
}

type Entry = { index: number; item: RecentActivityRow; turns?: ActivityRow[]; day?: string; groupKey?: string }
type Group = { key: string; day: string; sourceKey: string }

function timelineKey({ label }: RecentActivityRow) {
  return label.feature ? undefined : label.teamTask?.key ?? label.chatKey
}

function timeline(rows: RecentActivityRow[], language: string, timezone?: string) {
  const days = timezone && new Intl.DateTimeFormat(language, { timeZone: timezone, dateStyle: 'medium' })
  const entries: Entry[] = []
  let lastDay: string | undefined
  rows.forEach((item, index) => {
    const day = days ? days.format(activityTime(item)) : undefined
    const previous = entries.at(-1)
    const key = timelineKey(item)
    if (day && day === lastDay && key && 'activityId' in item && previous && 'activityId' in previous.item && timelineKey(previous.item) === key) {
      previous.turns ??= [previous.item]
      previous.turns.push(item)
    } else {
      entries.push({ item, index, day: day !== lastDay ? day : undefined })
    }
    lastDay = day
  })
  return entries
}

export function useTimeline(rows: RecentActivityRow[], timezone?: string) {
  const language = getCurrentLanguage()
  const previous = useRef<{ byTurn: Map<string, Group>; sequence: number }>()
  const { entries, groups } = useMemo(() => {
    const entries = timeline(rows, language, timezone)
    if (!timezone) return { entries }
    const groups = { byTurn: new Map<string, Group>(), sequence: previous.current?.sequence ?? 0 }
    const claimed = new Set<Group>()
    let day = ''
    // Refresh and pagination can change either end. Reuse a group only once, through a turn still in it.
    for (const entry of entries) {
      day = entry.day ?? day
      const sourceKey = timelineKey(entry.item)
      if (!entry.turns || !sourceKey) continue
      let group: Group | undefined
      for (const turn of entry.turns) {
        const match = previous.current?.byTurn.get(turn.activityId)
        if (match && match.day === day && match.sourceKey === sourceKey && !claimed.has(match)) {
          group = match
          claimed.add(match)
          break
        }
      }
      group ??= { key: `group:${++groups.sequence}`, day, sourceKey }
      entry.groupKey = group.key
      for (const turn of entry.turns) groups.byTurn.set(turn.activityId, group)
    }
    return { entries, groups }
  }, [rows, language, timezone])
  useLayoutEffect(() => { previous.current = groups }, [groups])
  return entries
}

export function RecentActivityGroup({ turns, timezone, more, children, disabled }: {
  turns: ActivityRow[]; timezone: string; more: boolean; children: ReactNode; disabled?: boolean
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const id = useId()
  const { label } = turns[0]
  const members = label.teamTask && new Set<string | undefined>()
  const { title, context } = members ? taskHeading(label, t) : activityHeading(label, t, true)
  let tokens = 0, estimated = 0, work = 0, unknown = 0, complete = 0
  const exceptions = new Map<ActivityRow['status'], number>()
  for (const row of turns) {
    members?.add(row.label.teamTask?.memberId)
    if (row.coverage === 'none') unknown++
    else { tokens += row.tokens; estimated += row.estimated }
    if (row.coverage === 'complete') complete++
    work += row.workMs
    if (row.status !== 'succeeded') exceptions.set(row.status, (exceptions.get(row.status) ?? 0) + 1)
  }
  const participants = members && !members.has(undefined) && (members.size === 1
    ? activityMember(label, t) : t('{{n}} members', { n: formatInteger(members.size) }))
  const n = formatInteger(turns.length)
  const countLabel = members ? t('{{n}} activities', { n }) : more ? t('{{n}} turns loaded', { n }) : t('{{n}} turns', { n })
  const unavailable = unknown === turns.length
  const quality = usageQualityLabel({ estimated, coverage: unavailable ? 'none' : complete === turns.length ? 'complete' : 'partial' }, t)
  const clock = new Intl.DateTimeFormat(getCurrentLanguage(), { timeZone: timezone, hour: '2-digit', minute: '2-digit' })
  const from = clock.format(activityTime(turns[turns.length - 1]))
  const to = clock.format(activityTime(turns[0]))
  return <li className="py-1">
    <button type="button" disabled={disabled} aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}
      className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 rounded-lg py-2.5 text-left text-xs tabular-nums hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary sm:px-2">
      <ChevronRight size={15} aria-hidden="true" className={open ? 'rotate-90 text-primary' : 'text-muted-foreground'} />
      <span className="line-clamp-2 break-words text-sm font-medium" title={title}>{title}</span>
      <span className="max-w-[40vw] break-words text-right font-medium sm:max-w-none"><UsageTokenValue value={unavailable ? undefined : tokens} /> <span className="font-normal text-muted-foreground">{t('tokens', { context: 'usage' })}</span></span>
      <span className="col-span-2 col-start-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
        <span className="font-medium text-foreground">{members && more && <>{t('Loaded')} · </>}{countLabel}</span>
        <span>{from === to ? from : `${from} – ${to}`}</span>
        {!exceptions.size && <span className="text-halo-success">{statusLabel('succeeded', t)}</span>}
        {Array.from(exceptions, ([status, count]) => <span key={status} className={status === 'failed' ? 'text-destructive' : 'text-foreground'}>
          {status === 'failed' ? t('{{n}} failed', { n: formatInteger(count) }) : `${statusLabel(status, t)} · ${formatInteger(count)}`}
        </span>)}
        <span className="ml-auto">{t('Work: {{time}}', { time: formatWorkTime(work) })}</span>
      </span>
      {(context || participants || quality) && <span className="col-span-2 col-start-2 flex flex-wrap gap-x-2 gap-y-1 text-muted-foreground">
        {context && <span className="truncate" title={context}>{context}</span>}
        {participants && <span className="truncate">{participants}</span>}
        {quality && <span className="ml-auto">{quality}</span>}
      </span>}
    </button>
    {open && <ul id={id} className="mb-2 ml-2 divide-y divide-border-faint border-l border-border-soft pl-3 sm:ml-4 sm:pl-4">{children}</ul>}
  </li>
}
