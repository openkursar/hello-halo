import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, SlidersHorizontal } from 'lucide-react'
import { USAGE_FILTER_LIMIT, type BreakdownRow, type SourceChip, type UsageBreakdown, type UsagePeriod, type UsageQuery, type UsageSummary } from '../../../shared/types/usage'
import { useTranslation } from '../../i18n'
import { api } from '../../api'
import { formatInteger, formatUsagePeriod } from '../../lib/usage-format'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/Popover'
import { UsageReadError, usageButton, usageLink, usageSelect } from './UsageParts'
import { dimensionLabel, relativePeriodLabel } from './usage-labels'
import { useUsagePage } from '../../hooks/useUsageQuery'
import type { UsageScopeLabel } from '../../stores/usage.store'

export type ChangeQuery = (patch: Partial<UsageQuery>, label?: UsageScopeLabel) => void
const periods: UsagePeriod[] = ['week', 'month', 'year']
const allSources: SourceChip[] = ['all', 'chat', 'automation', 'team', 'other']
const personSources: SourceChip[] = ['all', 'automation', 'chat', 'team']
const moreGroups = [
  { by: 'app', field: 'appIds' },
  { by: 'team', field: 'teamIds' },
  { by: 'model', field: 'models' },
] as const

function calendarStart(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone }).formatToParts(at)
  const part = (type: string) => Number(parts.find(entry => entry.type === type)?.value)
  return Date.UTC(part('year'), part('month') - 1, part('day'))
}

export function hasUsageFilters(query: UsageQuery, person: boolean): boolean {
  return Boolean((query.source && query.source !== 'all') || (!person && (query.workspaceIds?.length || query.appIds?.length || query.teamIds?.length || query.models?.length)))
}

export function UsagePeriodFilters({ query, summary, onChange, person }: { query: UsageQuery; summary?: UsageSummary; onChange: ChangeQuery; person: boolean }) {
  const { t } = useTranslation()
  const periodLabels = { week: t('This week'), month: t('This month'), year: t('This year') }
  const sourceLabels = { all: t('All'), chat: t('Chat'), space_chat: t('Space chat'), human_chat: t('Digital human chat'), automation: t('Independent runs'), team: t('Teams'), other: t('Other') }
  const choices = person && query.source !== 'other' ? personSources : allSources
  const specific = query.source === 'space_chat' || query.source === 'human_chat' ? query.source : null
  const visible = specific ? choices.flatMap(source => source === 'chat' ? [source, specific] : [source]) : choices
  const canGoBack = query.offset > -520 && summary?.recordingStartedAt != null && summary.range.from > calendarStart(summary.recordingStartedAt, query.timezone)
  return <>
    <div className="flex max-w-full flex-wrap items-center gap-2">
      <div role="group" aria-label={t('Period')} className="flex max-w-full rounded-lg bg-secondary p-0.5">
        {periods.map(period => <button type="button" key={period} aria-pressed={query.period === period && query.offset === 0} onClick={() => onChange({ period, offset: 0 })} className={`rounded-md px-2.5 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${query.period === period && query.offset === 0 ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>{periodLabels[period]}</button>)}
      </div>
      <div className="flex items-center gap-1">
        <button type="button" title={t('Previous period')} aria-label={t('Previous period')} disabled={!canGoBack} className={usageButton} onClick={() => onChange({ offset: query.offset - 1 })}><ChevronLeft size={14} aria-hidden="true" /></button>
        <span className="text-xs tabular-nums" aria-live="polite">{summary ? formatUsagePeriod(summary.range, query.period) : relativePeriodLabel(query, t)}</span>
        <button type="button" title={t('Next period')} aria-label={t('Next period')} disabled={query.offset >= 0} className={usageButton} onClick={() => onChange({ offset: query.offset + 1 })}><ChevronRight size={14} aria-hidden="true" /></button>
      </div>
    </div>
    <div role="group" aria-label={t('Sources')} className="flex flex-wrap items-center gap-1.5">
      {visible.map(source => <button type="button" key={source} aria-pressed={(query.source ?? 'all') === source} onClick={() => onChange({ source })} className={`min-h-8 rounded-full border px-2.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${(query.source ?? 'all') === source ? 'border-transparent bg-primary/10 text-primary' : 'border-border-soft text-muted-foreground hover:bg-secondary'}`}>{sourceLabels[source]}</button>)}
    </div>
  </>
}

function useFilterOptions(query: UsageQuery, by: UsageBreakdown, selected?: string[], search?: string) {
  const scope = { period: query.period, offset: query.offset, timezone: query.timezone, by, search }
  return useUsagePage(`Read ${by} filter choices`, JSON.stringify(scope), cursor => api.usageGetBreakdown({ ...scope, selected, cursor }))
}

function FilterGroup({ query, by, title, values, onChange }: { query: UsageQuery; by: UsageBreakdown; title: string; values: string[]; onChange: (values: string[], selected?: BreakdownRow) => void }) {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [term, setTerm] = useState('')
  useEffect(() => {
    const delay = setTimeout(() => setTerm(search.trim()), 180)
    return () => clearTimeout(delay)
  }, [search])
  const options = useFilterOptions(query, by, values, term)
  const pending = term !== search.trim() || options.stale
  const rows = options.page?.rows ?? []
  const shown = expanded || term ? [...rows] : rows.slice(0, 8)
  const selected = new Set(values)
  const missing = new Set(values)
  for (const row of shown) missing.delete(row.key)
  for (const row of [...(options.page?.selected ?? []), ...(!expanded && !term ? rows.slice(8) : [])]) {
    if (missing.delete(row.key)) shown.push(row)
  }
  const selectedMissing = !pending && !options.failed && options.page?.selected ? [...missing] : []
  const full = selected.size >= USAGE_FILTER_LIMIT
  return <fieldset className="min-w-0 space-y-1">
    <legend className="mb-1 text-xs font-medium text-muted-foreground">{title}</legend>
    {(rows.length > 8 || options.page?.nextCursor || search || term || (options.page && options.stale)) && <input maxLength={256} aria-label={t('Search {{group}}', { group: title })} placeholder={t('Search')} type="search" value={search} onChange={event => setSearch(event.target.value)} className="mb-1 w-full rounded-md border border-border-soft bg-input px-2 py-1.5 text-xs focus-visible:ring-2 focus-visible:ring-primary" />}
    {options.failed && <UsageReadError retry={options.reload} />}
    {full && <p className="text-xs text-muted-foreground">{t('Select up to {{n}}', { n: formatInteger(USAGE_FILTER_LIMIT) })}</p>}
    <div aria-busy={pending} className={`space-y-0.5 ${pending ? 'opacity-60' : ''}`}>
      {shown.map(row => <label key={row.key} className="flex min-h-8 items-center gap-2 rounded-md px-1 text-xs hover:bg-secondary"><input type="checkbox" disabled={pending || (full && !selected.has(row.key))} checked={selected.has(row.key)} onChange={event => onChange(event.target.checked ? [...values, row.key] : values.filter(value => value !== row.key), row)} className="size-3.5 shrink-0 accent-primary" /><span className="break-all">{dimensionLabel(by, row.key, row.name, row.deleted, t)}</span></label>)}
      {selectedMissing.map(key => <label key={key} className="flex min-h-8 items-center gap-2 rounded-md px-1 text-xs hover:bg-secondary"><input type="checkbox" checked onChange={() => onChange(values.filter(value => value !== key))} className="size-3.5 shrink-0 accent-primary" />{t('Selected outside this period')}</label>)}
    </div>
    {!rows.length && !pending && !options.failed && <p className="text-xs text-muted-foreground">{t('No matches')}</p>}
    {!expanded && !search && !pending && rows.length > 8 && <button type="button" className={`${usageLink} text-xs`} onClick={() => setExpanded(true)}>{options.page?.nextCursor ? t('Show more') : t('Show all ({{n}})', { n: formatInteger(rows.length) })}</button>}
    {(expanded || search || rows.length <= 8) && options.page?.nextCursor && <button type="button" disabled={options.moreLoading || pending || options.failed} className={`${usageLink} text-xs disabled:opacity-40`} onClick={() => void options.morePage()}>{options.moreFailed ? t('Retry') : t('Load more')}</button>}
  </fieldset>
}

export function UsageScopeFilters({ query, onChange, onClear }: { query: UsageQuery; onChange: ChangeQuery; onClear: () => void }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLDivElement>(null)
  const choices = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open) choices.current?.focus({ preventScroll: true })
  }, [open])
  const toggle = (next: boolean) => {
    setOpen(next)
    if (!next) trigger.current?.querySelector<HTMLElement>('[role="button"]')?.focus({ preventScroll: true })
  }
  const workspaces = useFilterOptions(query, 'workspace', query.workspaceIds)
  const count = moreGroups.reduce((sum, { field }) => sum + (query[field]?.length ?? 0), 0)
  const workspace = query.workspaceIds?.[0] ?? ''
  const selectedWorkspace = workspaces.page?.selected?.find(item => item.key === workspace)
  return <div className="flex max-w-full flex-wrap items-center gap-2">
    <select className={`${usageSelect} max-w-[14rem]`} aria-label={t('Workspace')} value={workspace} onChange={event => onChange({ workspaceIds: event.target.value ? [event.target.value] : undefined }, workspaces.page?.rows.find(row => row.key === event.target.value))}>
      <option value="">{t('All workspaces')}</option>
      {workspace && !workspaces.page?.rows.some(option => option.key === workspace) && <option value={workspace}>{selectedWorkspace ? dimensionLabel('workspace', workspace, selectedWorkspace.name, selectedWorkspace.deleted, t) : t('Selected workspace')}</option>}
      {workspaces.page?.rows.map(option => <option key={option.key} value={option.key} disabled={workspaces.stale}>{dimensionLabel('workspace', option.key, option.name, option.deleted, t)}</option>)}
    </select>
    {workspaces.failed && <UsageReadError retry={workspaces.reload} />}
    {workspaces.page?.nextCursor && <button type="button" className={`${usageLink} text-xs`} disabled={workspaces.moreLoading || workspaces.loading} onClick={() => void workspaces.morePage()}>{workspaces.moreFailed ? t('Retry') : t('More workspaces')}</button>}
    <Popover open={open} onOpenChange={toggle}>
      <div ref={trigger}><PopoverTrigger ariaLabel={count ? t('More filters · {{n}} selected', { n: formatInteger(count) }) : t('More filters')} className="flex min-h-8 items-center gap-1.5 rounded-lg border border-border-soft px-2.5 py-1 text-xs hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"><SlidersHorizontal size={14} aria-hidden="true" />{t('More filters')}{count > 0 && ` · ${formatInteger(count)}`}</PopoverTrigger></div>
      <PopoverContent className="max-h-[min(28rem,75dvh)] w-72 max-w-[calc(100vw-1rem)] space-y-3 overflow-y-auto p-3">
        <div ref={choices} tabIndex={-1} className="space-y-3 outline-none">
          {moreGroups.map(({ by, field }) => <FilterGroup key={by} query={query} by={by} title={by === 'app' ? t('People') : by === 'team' ? t('Teams') : t('Models')} values={query[field] ?? []} onChange={(values, row) => onChange({ [field]: values.length ? values : undefined }, by === 'team' ? row : undefined)} />)}
        </div>
        <div className="sticky -bottom-3 -mx-3 flex items-center justify-between border-t border-border-faint bg-popover px-3 py-1">
          <button type="button" className={`${usageButton} text-xs`} onClick={() => onChange({ appIds: undefined, teamIds: undefined, models: undefined })}>{t('Clear')}</button>
          <button type="button" className={`${usageButton} text-xs text-primary`} onClick={() => toggle(false)}>{t('Done')}</button>
        </div>
      </PopoverContent>
    </Popover>
    {hasUsageFilters(query, false) && <button type="button" className={`${usageLink} min-h-8 text-xs`} onClick={onClear}>{t('Clear filters')}</button>}
  </div>
}
