import { useCallback, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, Loader2, Search, X } from 'lucide-react'
import type { TeamConversation, TeamDetail } from '../../../../shared/apps/team-types'
import { useTranslation } from '../../../i18n'
import { useTeamStore } from '../../../stores/team.store'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/Popover'
import { asksUser, isMoving, isTeamWork, needsUser, sortByState, taskStates, type TaskStateKey } from './status'
import { matchesSource, MoreToggle, sourceLabel, StateIcon, TaskRow, taskTitle, type TaskSource } from './task-ui'

export interface TaskFilters { query: string; source: TaskSource | 'all' }

export const NO_TASK_FILTERS: TaskFilters = { query: '', source: 'all' }

/** Who started the work and which channel it came through are separate questions, so each gets its own group. */
const SOURCE_GROUPS: (TaskSource | 'all')[][] = [['all'], ['mine', 'involved', 'others'], ['scheduled', 'im']]
const PREVIEW = 10
/** Each "more" click mounts at most this many rows, so a long history never lands in one frame. */
const STEP = 20

type Fold = 'yours' | 'moving' | 'others' | 'stopped' | 'done' | 'chats'
const OPEN_BY_DEFAULT: Record<Fold, boolean> = { yours: true, moving: true, others: true, stopped: true, done: true, chats: false }
/** Sections the user folded, kept per team for this session. */
const folds = new Map<string, Record<Fold, boolean>>()

function useFolds(teamId: string) {
  const [, refresh] = useReducer((count: number) => count + 1, 0)
  const open = folds.get(teamId) ?? OPEN_BY_DEFAULT
  const toggle = (fold: Fold) => { folds.set(teamId, { ...open, [fold]: !open[fold] }); refresh() }
  return { open, toggle }
}

/**
 * Every task of the team in groups, those awaiting the person first. There is no
 * separate "Needs you" board: a question is answered in its task's homepage
 * conversation, and here it heads the list as "Awaiting your confirmation".
 */
export function TaskList({ wide, compact = false, detail, tasks, filters, onFilters, selectedId, loading, error, onOpenTask, onStartTask }: {
  wide: boolean
  /** A detail panel is open beside the list: rows drop their second line. */
  compact?: boolean
  detail: TeamDetail
  tasks: readonly TeamConversation[]
  filters: TaskFilters
  onFilters: (filters: TaskFilters) => void
  selectedId: string | null
  loading: boolean
  error: string | null
  onOpenTask: (epochId: string) => void
  /** Absent when the team has no space to hold a task conversation. */
  onStartTask?: () => void
}) {
  const { t } = useTranslation()
  const { open, toggle } = useFolds(detail.team.id)
  const [sourceOpen, setSourceOpen] = useState(false)
  const query = filters.query.trim().toLocaleLowerCase()
  // Each task's state is read for the sort and the grouping; work it out once.
  const states = useMemo(() => taskStates(detail, tasks), [detail, tasks])
  const filtered = useMemo(() => tasks.filter(task => matchesSource(task, filters.source)
    && (!query || [taskTitle(detail, task, t), task.label, task.workItemId, task.epochId].some(value => value?.toLocaleLowerCase().includes(query)))
  ), [detail, filters.source, query, tasks, t])
  const groups = useMemo(() => {
    const sorted = sortByState(detail, filtered, states)
    const yours: TeamConversation[] = []
    const moving: TeamConversation[] = []
    const others: TeamConversation[] = []
    const stopped: TeamConversation[] = []
    const done: TeamConversation[] = []
    const chats: TeamConversation[] = []
    // The folded Q&A heading shows its most pressing live state; rows arrive by priority, so the first one wins.
    let chatState: TaskStateKey | undefined
    for (const task of sorted) {
      const key = states.get(task.epochId)!.key
      // A periodic check keeps the task going between its runs, so it stays with the work in progress
      // whatever it is doing right now; only a question or failure for the person files it higher.
      if (task.checkCount && !needsUser(key)) moving.push(task)
      else if (!isTeamWork(task) && !needsUser(key)) {
        chats.push(task)
        if (!chatState && isMoving(key)) chatState = key
      } else if (key === 'waiting_user' || asksUser(detail, task)) yours.push(task)
      // A failure and work that stopped partway both wait for someone to pick them up, so they share a group.
      else if (key === 'error' || key === 'stalled') stopped.push(task)
      else if (key === 'waiting_member') others.push(task)
      else if (key === 'done') done.push(task)
      // Running, or (rarely) team work in which nothing has happened yet.
      else moving.push(task)
    }
    done.sort((a, b) => (b.finishedAt ?? b.lastActivityAt) - (a.finishedAt ?? a.lastActivityAt))
    return { sorted, yours, moving, others, stopped, done, chats, chatState }
  }, [detail, filtered, states])
  const searching = query !== ''
  const filtering = searching || filters.source !== 'all'
  // One opener for every row, so a memoised row is not redrawn for a new closure.
  const latestOpen = useRef(onOpenTask)
  latestOpen.current = onOpenTask
  const openTask = useCallback((epochId: string) => latestOpen.current(epochId), [])
  const rows = (items: TeamConversation[]) => items.map(task => <TaskRow key={task.epochId} detail={detail} task={task} selected={selectedId === task.epochId}
    onOpen={openTask} />)

  if (!tasks.length && !loading && !error) return <EmptyTeam onStartTask={onStartTask} />

  // Rows here are separated by spacing alone; the shared hairline stays for other lists.
  // Beside an open task the list is only for moving between tasks: each row keeps its name and time,
  // and its second line is left to screen readers and the row's tooltip. Done in CSS, so no row redraws.
  // Search and source stay in reach while the list scrolls: pinned under the team bar (beside a panel that bar sits
  // above the scroller, so the top edge; otherwise its folded header, whose height the page writes to --team-bar-h).
  // As wide as the rows (they bleed 12px each side) and opaque, so rows slide under it without showing at its edges.
  return <div className={`[&_.task-row]:before:hidden ${compact ? '[&_.task-row-line]:sr-only' : ''}`}>
    <div className={`sticky z-10 -mx-3 -mt-3 bg-background px-3 pb-3 pt-3 ${compact ? 'top-0' : 'top-[var(--team-bar-h,48px)]'}`}>
    <div className={`flex items-center ${wide ? 'gap-4' : 'gap-2'}`}>
    <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border border-border-soft bg-card px-3 focus-within:ring-1 focus-within:ring-primary">
      <Search size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
      <input value={filters.query} onChange={event => onFilters({ ...filters, query: event.target.value })} type="search" placeholder={t('Search tasks')} aria-label={t('Search tasks')} className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground/50 [&::-webkit-search-cancel-button]:hidden" />
      {filters.query && <button onClick={() => onFilters({ ...filters, query: '' })} aria-label={t('Clear search')} className="rounded-full p-0.5 text-faint-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"><X size={14} /></button>}
    </label>
    <div className="shrink-0">
      <Popover open={sourceOpen} onOpenChange={setSourceOpen}>
        <PopoverTrigger ariaLabel={t('Task source')} className={`h-7 items-center gap-1 rounded-full px-3 text-[12.5px] transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${filters.source === 'all' ? 'text-subtle-foreground' : 'bg-secondary text-foreground'}`}>
          {sourceLabel(filters.source, t)}<ChevronDown size={13} aria-hidden="true" />
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={6} className="w-44 space-y-2 p-1">
          {SOURCE_GROUPS.map(group => <div key={group[0]}>
            {group.map(value => <button key={value} onClick={() => { onFilters({ ...filters, source: value }); setSourceOpen(false) }} className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[13px] hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
              <span className="min-w-0 flex-1 truncate">{sourceLabel(value, t)}</span>
              {filters.source === value && <Check size={13} className="shrink-0 text-primary" aria-hidden="true" />}
            </button>)}
          </div>)}
        </PopoverContent>
      </Popover>
    </div>
    </div>
    </div>

    {error && <p role="alert" className="mt-1 rounded-xl bg-destructive/10 px-3 py-2 text-[13px] text-destructive">{error} <button onClick={() => void useTeamStore.getState().loadConversations(detail.team.id)} className="underline">{t('Retry')}</button></p>}
    {loading && !tasks.length && <p role="status" className="flex items-center justify-center gap-2 py-10 text-[13px] text-subtle-foreground"><Loader2 size={14} className="animate-spin text-faint-foreground" aria-hidden="true" />{t('Loading tasks…')}</p>}
    {!loading && !filtered.length && <div className="py-10 text-center text-[13px] text-subtle-foreground">
      <p>{tasks.length ? t('No matching tasks.') : t('No tasks yet.')}</p>
      {filtering && <button onClick={() => onFilters(NO_TASK_FILTERS)} className="mt-2 text-subtle-foreground underline hover:text-foreground">{t('Clear filters')}</button>}
    </div>}

    {searching ? <div className="mt-3">{rows(groups.sorted)}</div> : <div className="mt-3 space-y-7">
      {groups.yours.length > 0 && <section>
        <GroupToggle title={t('Awaiting your confirmation')} count={groups.yours.length} open={open.yours} onToggle={() => toggle('yours')} />
        {open.yours && rows(groups.yours)}
      </section>}
      {/* Work that failed or stopped partway needs someone to pick it up, so it comes before what is moving. */}
      {groups.stopped.length > 0 && <SteppedGroup teamId={detail.team.id} title={t('Errored or stopped')} items={groups.stopped} open={open.stopped} onToggle={() => toggle('stopped')} rows={rows}
        moreLabel={count => t('View {{count}} more', { count })} />}
      {groups.moving.length > 0 && <section>
        <GroupToggle title={t('In progress')} count={groups.moving.length} open={open.moving} onToggle={() => toggle('moving')} />
        {open.moving && rows(groups.moving)}
      </section>}
      {groups.others.length > 0 && <section>
        <GroupToggle title={t('Waiting on others')} count={groups.others.length} open={open.others} onToggle={() => toggle('others')} />
        {open.others && rows(groups.others)}
      </section>}
      {/* A whole column of finished work stays quieter than the live groups above it. */}
      {groups.done.length > 0 && <SteppedGroup teamId={detail.team.id} title={t('Completed')} items={groups.done} open={open.done} onToggle={() => toggle('done')} rows={rows}
        moreLabel={count => t('View {{count}} earlier', { count })} className="[&_[data-done]]:opacity-[.55]" />}
      {groups.chats.length > 0 && <section>
        <GroupToggle title={t('Q&A')} count={groups.chats.length} open={open.chats} onToggle={() => toggle('chats')}>
          {groups.chatState && !open.chats && <StateIcon state={groups.chatState} className="self-center" />}
        </GroupToggle>
        {open.chats && rows(groups.chats)}
      </section>}
    </div>}
  </div>
}

/** A long group shows its first rows and opens the rest a step at a time. */
function SteppedGroup({ teamId, title, items, open, onToggle, rows, moreLabel, className }: {
  teamId: string
  title: string
  items: TeamConversation[]
  open: boolean
  onToggle: () => void
  rows: (items: TeamConversation[]) => ReactNode
  moreLabel: (count: number) => string
  className?: string
}) {
  const { t } = useTranslation()
  const [shown, setShown] = useState({ teamId, limit: PREVIEW })
  const limit = shown.teamId === teamId ? shown.limit : PREVIEW
  const left = Math.max(0, items.length - limit)
  const ref = useRef<HTMLElement>(null)
  return <section ref={ref} className={className}>
    <GroupToggle title={title} count={items.length} open={open} onToggle={onToggle} />
    {open && rows(items.slice(0, limit))}
    {open && left > 0 && <MoreToggle onClick={() => setShown({ teamId, limit: limit + STEP })}>{moreLabel(Math.min(STEP, left))}</MoreToggle>}
    {open && left === 0 && items.length > PREVIEW && <MoreToggle up onClick={() => {
      setShown({ teamId, limit: PREVIEW })
      // Collapsing removes rows above the viewport; bring the group back instead of leaving the user far below it.
      requestAnimationFrame(() => ref.current?.scrollIntoView({ block: 'nearest' }))
    }}>{t('Show less')}</MoreToggle>}
  </section>
}

function GroupToggle({ title, count, open, onToggle, children }: { title: string; count: number; open: boolean; onToggle: () => void; children?: ReactNode }) {
  return <button onClick={onToggle} aria-expanded={open} className="mb-1.5 ml-0.5 flex items-baseline gap-1.5 text-[13px] font-medium text-foreground/85 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
    {title}<span className="tabular-nums text-subtle-foreground">{count}</span>
    {children}
    <ChevronDown size={13} aria-hidden="true" className={`self-center text-faint-foreground transition-transform ${open ? '' : '-rotate-90'}`} />
  </button>
}

/** Faint stand-ins for the rows a group will hold: widths of the title and summary lines. */
const GHOST_ROWS: [string, string][][] = [
  [['w-[34%]', 'w-[58%]'], ['w-[26%]', 'w-[44%]']],
  [['w-[30%]', 'w-[50%]'], ['w-[22%]', 'w-[38%]']],
]

/**
 * A team without tasks shows the outline of the list to come, fading out under a note,
 * so the page keeps its shape instead of a bare line of text. Static: loading has its own spinner.
 */
function EmptyTeam({ onStartTask }: { onStartTask?: () => void }) {
  const { t } = useTranslation()
  return <div className="relative min-h-[23rem]">
    <div aria-hidden="true" className="pointer-events-none select-none">
      <div className="flex h-9 items-center gap-2 rounded-lg border border-border-soft bg-card px-3 text-[13px] text-muted-foreground/40">
        <Search size={16} className="shrink-0" />{t('Search tasks')}
      </div>
      <div className="mt-6 space-y-7">
        {[t('In progress'), t('Completed')].map((title, group) => <div key={group}>
          <p className="mb-1.5 ml-0.5 text-[13px] font-medium text-subtle-foreground">{title}</p>
          {GHOST_ROWS[group].map(([line, summary], index) => <div key={index} className="flex items-start gap-3 py-2">
            <span className="flex h-[22px] w-[18px] shrink-0 items-center justify-center"><i className="size-2 rounded-full bg-foreground/10" /></span>
            <span className="min-w-0 flex-1 pt-1.5">
              <span className={`block h-2.5 rounded-full bg-foreground/[0.06] ${line}`} />
              <span className={`mt-2 block h-2 rounded-full bg-foreground/[0.04] ${summary}`} />
            </span>
            <span className="mt-2 h-2 w-14 shrink-0 rounded-full bg-foreground/[0.04]" />
          </div>)}
        </div>)}
      </div>
    </div>
    {/* The first group stays readable; the note sits where the outline has faded out. */}
    <div aria-hidden="true" className="absolute inset-0 bg-[linear-gradient(180deg,hsl(var(--background)/0)_0%,hsl(var(--background)/0.1)_35%,hsl(var(--background)/0.9)_60%,hsl(var(--background))_78%)]" />
    <div className="absolute inset-x-0 top-[14.5rem] flex flex-col items-center px-6 text-center">
      <h2 className="text-[15px] font-semibold text-foreground">{t('No tasks yet')}</h2>
      <p className="mt-1 text-[13px] text-subtle-foreground">{t('Tasks you start are listed here, grouped by in progress and completed.')}</p>
      {onStartTask && <button onClick={onStartTask} className="mt-4 inline-flex h-9 items-center rounded-lg border border-border-soft bg-background px-4 text-[13px] text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
        {t('Start task')}
      </button>}
    </div>
  </div>
}
