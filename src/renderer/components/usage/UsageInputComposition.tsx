import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { DrillTarget, UsageInputProfile } from '../../../shared/types/usage'
import { useTranslation } from '../../i18n'
import { formatInteger, tokenShareFormatter, UNKNOWN_USAGE } from '../../lib/usage-format'
import { inputCategoryLabel, inputFlagLabel, inputSourceLabel } from './usage-labels'
import { usageLink } from './UsageParts'

const visibleCategories = 4
const visibleSources = 5

type Sources = UsageInputProfile['sources']

export type InputFocus = Extract<DrillTarget, { by: 'input' }> & { title: string; tokens: number | null }

function sourceParts([, , , repeated, first, unknown]: Sources[number], t: ReturnType<typeof useTranslation>['t']) {
  return [`${t('First input')} ${formatInteger(first)}`, `${t('Repeated input')} ${formatInteger(repeated)}`,
    unknown > 0 && t('Unknown: {{n}}', { n: formatInteger(unknown) })].filter(Boolean).join(' · ')
}

export function selectedSource(profile: UsageInputProfile | undefined, focus: InputFocus) {
  if (profile?.basis !== focus.basis || profile.estimatorVersion !== focus.estimatorVersion) return
  return profile.sources.find(([category, ref]) => category === focus.category && ref === focus.key)
}

export function SelectedInputSource({ focus, source }: { focus: InputFocus; source?: Sources[number] }) {
  const { t } = useTranslation()
  const amount = focus.tokens ?? source?.[2]
  return <section aria-label={t('Selected input source')} className="space-y-1.5 break-words py-4 tabular-nums">
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h3 className="min-w-0 text-base font-semibold">{focus.title}</h3>
      <strong className="text-xl font-semibold">{amount == null ? UNKNOWN_USAGE : t('≈ {{n}} tokens', { n: formatInteger(amount) })}</strong>
    </div>
    <p className="text-sm">{inputCategoryLabel(focus.category, t)} · {t('Input from this source')}</p>
    <p className="text-xs text-muted-foreground">{source && source[2] === amount ? sourceParts(source, t) : t('Source breakdown unavailable')}</p>
  </section>
}

function CategorySources({ sources, names, total, selected }: { sources: Sources; names?: Record<string, string>; total: number; selected?: Sources[number] }) {
  const { t } = useTranslation()
  const id = useId()
  const ranked = useMemo(() => [...sources].sort((a, b) => {
    if (a === selected || b === selected) return Number(b === selected) - Number(a === selected)
    return b[2] - a[2]
  }), [sources, selected])
  const [expanded, setExpanded] = useState(false)
  const more = ranked.length - visibleSources
  const remainder = total - sources.reduce((sum, row) => sum + row[2], 0)
  const showUnknown = sources.some(source => source[5] > 0)
  const columns: { label: string; index: 3 | 4 | 5 }[] = [
    { label: t('First input'), index: 4 },
    { label: t('Repeated input'), index: 3 },
  ]
  if (showUnknown) columns.push({ label: t('Repeat status unknown'), index: 5 })
  const rowLayout = `grid items-end gap-x-2 gap-y-1 py-2 sm:table-row ${showUnknown ? 'grid-cols-3' : 'grid-cols-2'}`
  const nameStyle = `min-w-0 text-left font-normal [overflow-wrap:anywhere] sm:py-1.5 sm:pr-3 ${showUnknown ? 'col-span-2' : ''}`
  const totalStyle = 'col-end-[-1] row-start-1 min-w-0 break-words text-right font-medium sm:py-1.5'
  return <div className="mb-2 ml-5 border-y border-border-faint pb-2 text-xs sm:ml-6">
    <table id={id} className="block w-full table-fixed text-right text-xs sm:table sm:text-[13px]">
      <thead className="sr-only text-xs text-muted-foreground sm:not-sr-only">
        <tr className="[&>th]:py-2 [&>th]:font-normal">
          <th scope="col" className="text-left">{t('Source')}</th>
          {columns.map(({ label }) => <th key={label} scope="col" className="w-[18%] pl-1 [overflow-wrap:anywhere]">{label}</th>)}
          <th scope="col" className="w-[17%]">{t('Total')}</th>
        </tr>
      </thead>
      <tbody className="block divide-y divide-border-faint sm:table-row-group sm:border-t sm:border-border-faint">
        {ranked.slice(0, expanded ? ranked.length : visibleSources).map(source => <tr key={source[1]} aria-current={selected === source || undefined} className={`${rowLayout} ${source === selected ? 'font-medium text-primary' : ''}`}>
          <th scope="row" className={nameStyle}>{inputSourceLabel(names?.[source[1]], t)}</th>
          {columns.map(({ label, index }) => <td key={label} className="flex min-w-0 flex-col break-words sm:table-cell sm:py-1.5">
            <span>{formatInteger(source[index])}</span>
            <span aria-hidden="true" className="order-first block text-[11px] text-muted-foreground sm:hidden">{label}</span>
          </td>)}
          <td className={totalStyle}>{formatInteger(source[2])}</td>
        </tr>)}
        {remainder > 0 && <tr className={`${rowLayout} text-muted-foreground`}>
          <th scope="row" className={nameStyle}>{t('Source not recorded')}</th>
          <td colSpan={columns.length} className="hidden text-xs sm:table-cell">{t('No further breakdown is available.')}</td>
          <td className={totalStyle}>{formatInteger(remainder)}</td>
        </tr>}
      </tbody>
    </table>
    {more > 0 && <button type="button" className={`${usageLink} min-h-9`} aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
      {expanded ? t('Show less') : t('Show {{count}} more', { count: more })}
    </button>}
    <p className="mt-1 leading-5 text-muted-foreground">{t('Repeated input is content sent to the model before. It does not imply a cache hit.')}</p>
  </div>
}

function CategoryRow({ category, value, total, percentage, sources, names, open, toggle, selected }: {
  category: string; value: number; total: number; percentage: string; sources?: Sources; names?: Record<string, string>
  open: boolean; toggle: () => void; selected?: Sources[number]
}) {
  const { t } = useTranslation()
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (open && button.current === document.activeElement) button.current?.scrollIntoView({ block: 'nearest' })
  }, [open])
  const layout = 'grid min-h-10 w-full grid-cols-[minmax(0,40%)_minmax(0,1fr)_3.5rem_4.75rem] items-center gap-x-1 py-1 text-left sm:grid-cols-[minmax(0,32%)_minmax(0,1fr)_4rem_5.5rem] sm:gap-x-3'
  const content = <>
    <span className="flex min-w-0 items-center gap-1.5 sm:gap-2">
      {sources ? <ChevronRight size={15} aria-hidden="true" className={`shrink-0 text-muted-foreground ${open ? 'rotate-90' : ''}`} /> : <span className="w-[15px] shrink-0" />}
      <span className="min-w-0 break-words font-medium">{inputCategoryLabel(category, t)}
        {category === 'host' && !sources && value > 0 && <span className="block text-xs font-normal text-muted-foreground">{t('Source not recorded')}</span>}
      </span>
    </span>
    <span aria-hidden="true" className="h-1 overflow-hidden rounded-full bg-muted-foreground/10">{total > 0 && value > 0 && <span className="block h-full rounded-full bg-primary/60" style={{ width: `${value / total * 100}%` }} />}</span>
    <span className="text-right text-xs text-muted-foreground sm:text-sm">{percentage}</span>
    <span className="break-words text-right font-medium">{formatInteger(value)}</span>
  </>
  return <li>
    {sources ? <button ref={button} type="button" className={`${layout} scroll-mb-32 rounded-md hover:bg-secondary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary`} aria-expanded={open} aria-controls={open ? id : undefined} onClick={toggle}>{content}</button>
      : <div className={layout}>{content}</div>}
    {sources && open && <div id={id}><CategorySources sources={sources} names={names} total={value} selected={selected} /></div>}
  </li>
}

export function UsageInputComposition({ profile, names, selected }: {
  profile: UsageInputProfile; names?: Record<string, string>; selected?: Sources[number]
}) {
  const { t } = useTranslation()
  const id = useId()
  const categories = [...profile.categories].sort((a, b) =>
    Number(b[0] === selected?.[0]) - Number(a[0] === selected?.[0]) || b[1] - a[1])
  const [openCategory, setOpenCategory] = useState(selected?.[0])
  const [expanded, setExpanded] = useState(false)
  const total = categories.reduce((sum, [, value]) => sum + value, 0)
  const sources = new Map<string, Sources>()
  for (const source of profile.sources) {
    const entries = sources.get(source[0])
    if (entries) entries.push(source)
    else sources.set(source[0], [source])
  }
  const formatShare = tokenShareFormatter(total)
  const more = categories.length - visibleCategories
  const history = profile.flags.includes('history')
  return <div className="pb-2 tabular-nums">
    <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-sm">
      <h4 className="font-medium">{t('Input composition')}</h4>
      <span className="text-xs text-muted-foreground">{t('Local estimate')} · {t('tokens', { context: 'usage' })}</span>
    </div>
    {profile.coverage === 'partial' && <p className="mt-1 text-xs text-muted-foreground">{t('Shares of the estimated portion only')}</p>}
    {history && <p className="mt-1 text-xs text-muted-foreground">{inputFlagLabel('history', t)}</p>}
    {!categories.length && <p className="mt-2 text-xs text-muted-foreground">{t('No category estimates available.')}</p>}
    <ul id={id} className="mt-1 text-[13px]">
      {categories.slice(0, expanded ? categories.length : visibleCategories).map(([category, value]) => <CategoryRow
        key={category} category={category} value={value} total={total} percentage={formatShare(value)}
        sources={sources.get(category)} names={names} selected={selected} open={openCategory === category}
        toggle={() => setOpenCategory(openCategory === category ? undefined : category)} />)}
    </ul>
    {more > 0 && <button type="button" aria-expanded={expanded} aria-controls={id} className={`${usageLink} ml-5 inline-flex min-h-10 items-center gap-2 text-[13px] font-medium sm:ml-6 sm:text-sm`} onClick={() => setExpanded(!expanded)}>
      {expanded ? t('Show less') : more === 1 ? t('Show 1 more category') : t('Show {{n}} more categories', { n: formatInteger(more) })}
      <ChevronDown size={15} aria-hidden="true" className={expanded ? 'rotate-180' : ''} />
    </button>}
  </div>
}
