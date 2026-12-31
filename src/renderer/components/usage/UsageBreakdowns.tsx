import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import type { BreakdownRow, DrillTarget, UsageBreakdown, UsageQuery, UsageSourceRow, UsageToolView } from '../../../shared/types/usage'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { formatInteger, formatTokens, formatUsageDay, formatUsageRatio, formatWorkTime, tokenShareFormatter, UNKNOWN_USAGE } from '../../lib/usage-format'
import { UsageWork } from './UsageWork'
import type { OpenActivity } from './UsageActivities'
import { type UsagePosition, type UsageTab, usageTabsFor } from '../../stores/usage.store'
import { LineChanges, PreviousUsage, UsageReadError, UsageSkeleton, UsageTokenValue, usageButton, usageLink, usageSelect } from './UsageParts'
import type { ChangeQuery } from './UsageFilters'
import { dimensionLabel, inputBasisLabel, inputCategoryLabel, inputSourceLabel, skillScopeLabel, sourceChipFor, toolLabel, usageQualityLabel } from './usage-labels'
import { useUsagePage, useUsageQuery } from '../../hooks/useUsageQuery'

const toolViews = ['tools', 'mcp', 'skills', 'input'] as const
type Drill = (target: DrillTarget, title: string) => void

function UsageTable({ headers, children, label, caption, stackOnMobile }: {
  headers: { label: string; hideOnMobile?: boolean; hideOnDesktop?: boolean }[]
  children: ReactNode; label: string; caption?: string; stackOnMobile?: boolean
}) {
  return <table className="w-full table-fixed text-xs sm:text-sm" aria-label={label}>
    {caption && <caption className="text-left text-xs text-muted-foreground">{caption}</caption>}
    <thead className={stackOnMobile ? 'sr-only sm:not-sr-only' : undefined}><tr className="border-b border-border-faint text-xs text-muted-foreground">
      {headers.map(({ label, hideOnMobile, hideOnDesktop }, index) => <th key={label} scope="col" className={`py-2 font-normal ${index === 0 ? 'w-[38%] text-left sm:w-[28%]' : 'break-words pl-1 text-right sm:px-1'} ${hideOnMobile ? 'hidden sm:table-cell' : hideOnDesktop ? 'sm:hidden' : ''}`}>{label}</th>)}
    </tr></thead>
    <tbody className={`divide-y divide-border-faint ${stackOnMobile ? 'block sm:table-row-group' : ''}`}>{children}</tbody>
  </table>
}

function Cell({ children, hideOnMobile, hideOnDesktop }: { children: ReactNode; hideOnMobile?: boolean; hideOnDesktop?: boolean }) {
  return <td className={`break-words py-2 pl-1 text-right tabular-nums sm:px-1 ${hideOnMobile ? 'hidden sm:table-cell' : hideOnDesktop ? 'sm:hidden' : ''}`}>{children}</td>
}

function NameCell({ label, subtitle, onClick }: { label: string; subtitle?: string | null; onClick?: () => void }) {
  return <th scope="row" className="py-2 pr-1.5 text-left font-normal">
    {onClick ? <button type="button" onClick={onClick} className={`${usageLink} min-h-7 max-w-full break-words text-left`}>{label}</button> : <span className="break-words">{label}</span>}
    {subtitle && <span className="block break-words text-[11px] text-muted-foreground">{subtitle}</span>}
  </th>
}

function LoadMore({ nextCursor, busy, failed, onClick }: { nextCursor?: string | null; busy: boolean; failed: boolean; onClick: () => void }) {
  const { t } = useTranslation()
  return nextCursor ? <button type="button" disabled={busy} onClick={onClick} className={`${usageButton} mt-2`}>{failed ? t('Retry') : t('Load more')}</button> : null
}

function NothingMatches() {
  const { t } = useTranslation()
  return <p className="py-4 text-sm text-muted-foreground">{t('Nothing matches in this period')}</p>
}

function BreakdownTable({ query, revision, by: selected, onChange, onPerson, onDrill, position }: { query: UsageQuery; revision: number; by: UsageBreakdown; onChange: ChangeQuery; onPerson: (id: string) => void; onDrill: Drill; position: UsagePosition }) {
  const { t } = useTranslation()
  const result = useUsagePage('Read usage breakdown', JSON.stringify([selected, query]), cursor => api.usageGetBreakdown({ ...query, by: selected, cursor }), { revision, context: { by: selected, query }, bookmark: position.breakdown })
  const by = result.context?.by ?? selected
  const isModel = by === 'model'
  const total = result.page?.total ?? 0
  const formatShare = tokenShareFormatter(total)
  const showLines = by === 'source' || by === 'workspace'
  const showWork = by !== 'workspace' && !isModel
  const label = by === 'source' ? t('Source') : by === 'app' ? t('Digital human') : by === 'team' ? t('Team') : by === 'workspace' ? t('Workspace') : t('Model')
  const headers = [
    { label }, { label: t('Tokens') }, { label: t('Share of recorded tokens'), hideOnMobile: true },
    { label: isModel ? t('Calls') : t('Started in period') },
    ...(isModel ? [{ label: t('Retries'), hideOnMobile: true }, { label: t('Failed'), hideOnMobile: true }] : by === 'app' ? [{ label: t('Failed') }] : []),
    ...(showWork ? [{ label: t('Work time'), hideOnMobile: true }] : []),
    ...(showLines ? [{ label: t('Lines changed'), hideOnMobile: true }] : []),
  ]
  const rowAction = (row: BreakdownRow, name: string) => {
    if (by === 'source') onChange({ source: sourceChipFor(row.key) })
    if (by === 'app') onPerson(row.key)
    if (by === 'team') onChange({ teamIds: [row.key] }, row)
    if (by === 'workspace') onChange({ workspaceIds: [row.key] }, row)
    if (by === 'model') onDrill({ by: 'model', key: row.key }, name)
  }
  return <div aria-busy={result.loading}>
    {result.failed && <UsageReadError retry={result.reload} />}
    {result.stale && result.context && <PreviousUsage query={result.context.query} label={label} />}
    {!result.page ? <UsageSkeleton /> : <div className={result.stale ? 'opacity-60' : undefined}>
      {result.page.rows.length ? <UsageTable headers={headers} label={label}>
        {result.page.rows.map(row => {
          const name = dimensionLabel(by, row.key, row.name, row.deleted, t)
          const share = row.coverage === 'none' || !total ? null : formatShare(row.tokens)
          return <tr key={row.key} className="hover:bg-secondary/40">
            <NameCell label={name} subtitle={usageQualityLabel(row, t)} onClick={result.stale || row.deleted ? undefined : () => rowAction(row, name)} />
            <Cell><UsageTokenValue value={row.coverage === 'none' ? null : row.tokens} />{share && <span className="block text-[11px] text-muted-foreground sm:hidden">{share}</span>}</Cell>
            <Cell hideOnMobile>{share ? <span className="flex items-center justify-end gap-2"><span className="hidden h-1.5 flex-1 overflow-hidden rounded-full bg-border-faint lg:block" aria-hidden="true"><span className="block h-full rounded-full bg-primary/75" style={{ width: `${row.tokens / total * 100}%` }} /></span>{share}</span> : UNKNOWN_USAGE}</Cell>
            <Cell>{isModel ? row.attempts == null ? UNKNOWN_USAGE : formatInteger(row.attempts) : formatInteger(row.activities)}</Cell>
            {isModel && <Cell hideOnMobile>{row.retries == null ? UNKNOWN_USAGE : formatInteger(row.retries)}</Cell>}
            {isModel && <Cell hideOnMobile>{row.failedAttempts == null ? UNKNOWN_USAGE : formatInteger(row.failedAttempts)}</Cell>}
            {by === 'app' && <Cell>{formatInteger(row.failed)}</Cell>}
            {showWork && <Cell hideOnMobile>{formatWorkTime(row.workMs)}</Cell>}
            {showLines && <Cell hideOnMobile><LineChanges lines={row.lines} /></Cell>}
          </tr>
        })}
      </UsageTable> : !result.loading && !result.failed && <NothingMatches />}
    </div>}
    <LoadMore nextCursor={result.page?.nextCursor} busy={result.loading || result.moreLoading || result.failed} failed={result.moreFailed} onClick={() => void result.morePage()} />
  </div>
}

export function UsageTools({ query, revision, onDrill, position }: { query: UsageQuery; revision: number; onDrill: Drill; position?: UsagePosition }) {
  const { t } = useTranslation()
  const [view, setView] = useState<UsageToolView | 'input'>(position?.toolView ?? 'tools')
  const [server, setServer] = useState(position?.server ?? '')
  useLayoutEffect(() => {
    if (position) { position.toolView = view; position.server = server }
  }, [position, view, server])
  const labels = { tools: t('Tools'), mcp: t('MCP'), skills: t('Skills'), input: t('Input sources') }
  const tabs = <div role="group" aria-label={t('Tools & skills')} className="inline-flex max-w-full flex-wrap rounded-lg bg-secondary p-0.5">
    {toolViews.map(key => <button key={key} type="button" onClick={() => { setView(key); setServer('') }} aria-pressed={view === key} className={`${usageButton} py-1 text-xs ${view === key ? 'bg-background shadow-sm' : 'text-muted-foreground'}`}>{labels[key]}</button>)}
  </div>
  const result = useUsagePage('Read tool and skill usage', JSON.stringify([query, view, server]), cursor => api.usageGetTools({ ...query, view: view === 'input' ? 'tools' : view, mcpServer: view === 'mcp' && server ? server : undefined, cursor }), { enabled: view !== 'input', revision, context: { query, view, server }, bookmark: position?.tools })
  const displayed = result.context?.view ?? view
  const mcpOptions = useUsagePage('Read MCP server choices', JSON.stringify(query), cursor => api.usageGetTools({ ...query, view: 'mcp', cursor }), { revision, enabled: view === 'mcp' && !!server })
  const options = server ? mcpOptions : result
  const optionRows = options.stale ? undefined : options.page?.rows
  const servers = [...new Set((optionRows ?? []).flatMap(row => 'serverName' in row && row.serverName ? [row.serverName] : []))]
  if (server && !servers.includes(server)) servers.unshift(server)
  if (view === 'input') return <div className="space-y-2"><div>{tabs}</div><UsageInputSources query={query} revision={revision} onDrill={onDrill} /></div>
  const skillHeaders = [{ label: t('Skill') }, { label: t('Requests') }, { label: t('Loaded') }, { label: t('Failed or denied') }, { label: t('User command'), hideOnMobile: true }, { label: t('AI call'), hideOnMobile: true }]
  const toolHeaders = [{ label: t('Tool') }, { label: t('Calls') }, { label: t('Succeeded') }, { label: t('Failed') }, { label: t('Rejected'), hideOnMobile: true }, { label: t('Cancelled'), hideOnMobile: true }, { label: t('Unfinished'), hideOnMobile: true }, { label: t('Other'), hideOnDesktop: true }, { label: t('Median time') }]
  return <div className="space-y-2" aria-busy={result.loading}>
    <div className="flex flex-wrap items-center gap-2">
      {tabs}
      {view === 'mcp' && <><select className={`${usageSelect} max-w-[14rem]`} aria-label={t('MCP server')} value={server} onChange={event => setServer(event.target.value)}><option value="">{t('All servers')}</option>{servers.map(name => <option key={name} value={name}>{name}</option>)}</select>
        {server && mcpOptions.page?.nextCursor && <button type="button" disabled={mcpOptions.moreLoading || mcpOptions.loading} onClick={() => void mcpOptions.morePage()} className={`${usageLink} text-xs`}>{t('More servers')}</button>}</>}
    </div>
    {result.failed && <UsageReadError retry={result.reload} />}
    {result.stale && result.context && <PreviousUsage query={result.context.query} label={[labels[displayed], result.context.server].filter(Boolean).join(' · ')} />}
    {!result.page ? <UsageSkeleton /> : <div className={result.stale ? 'opacity-60' : undefined}>
      {result.page.rows.length ? <UsageTable label={labels[displayed]} headers={displayed === 'skills' ? skillHeaders : toolHeaders}>
        {result.page.rows.map(row => {
          if ('requests' in row) return <tr key={row.key} className="hover:bg-secondary/40">
            <NameCell label={row.name} subtitle={skillScopeLabel(row.scope, t)} onClick={result.stale ? undefined : () => onDrill({ by: 'skill', key: row.key }, `${row.name} · ${skillScopeLabel(row.scope, t)}`)} />
            <Cell>{formatInteger(row.requests)}</Cell><Cell>{formatUsageRatio(row.loaded, row.requests)}</Cell><Cell>{formatInteger(row.failedOrDenied)}</Cell>
            <Cell hideOnMobile>{formatInteger(row.userCommand)}</Cell><Cell hideOnMobile>{formatInteger(row.agentTool)}</Cell>
          </tr>
          const name = toolLabel(row.name, row.serverName, t)
          const target: DrillTarget = row.kind === 'mcp' ? { by: 'mcp', key: row.key, server: row.serverName ?? undefined } : { by: 'tool', key: row.key }
          return <tr key={JSON.stringify([row.kind, row.serverName, row.key])} className="hover:bg-secondary/40">
            <NameCell label={name} subtitle={row.serverName} onClick={result.stale || result.loading || (row.kind === 'mcp' && !row.serverName) ? undefined : () => onDrill(target, [name, row.serverName].filter(Boolean).join(' · '))} />
            <Cell>{formatInteger(row.calls)}</Cell><Cell>{formatUsageRatio(row.succeeded, row.calls)}</Cell><Cell>{formatInteger(row.failed)}</Cell>
            <Cell hideOnMobile>{formatInteger(row.rejected)}</Cell><Cell hideOnMobile>{formatInteger(row.cancelled)}</Cell><Cell hideOnMobile>{formatInteger(row.unfinished)}</Cell>
            <Cell hideOnDesktop>{formatInteger(row.rejected + row.cancelled + row.unfinished)}</Cell>
            <Cell>{row.medianMs == null ? UNKNOWN_USAGE : <span title={t('Estimated from duration buckets')}>≈ {formatWorkTime(row.medianMs)}</span>}</Cell>
          </tr>
        })}
      </UsageTable> : !result.loading && !result.failed && <NothingMatches />}
    </div>}
    <LoadMore nextCursor={result.page?.nextCursor} busy={result.loading || result.moreLoading || result.failed} failed={result.moreFailed} onClick={() => void result.morePage()} />
    {displayed === 'skills' && <p className="text-xs text-muted-foreground">{t("Skills are counted per skill; the tool call that loaded a skill isn't listed again under tools.")}</p>}
  </div>
}

function InputSourceCell({ label, value, primary }: { label: string; value: number | null; primary?: boolean }) {
  return <td className={`flex flex-col text-right tabular-nums sm:table-cell sm:px-1 sm:py-2 ${primary ? 'text-sm font-semibold' : 'self-end text-muted-foreground'}`}>
    <span className="whitespace-nowrap">{value == null ? UNKNOWN_USAGE : formatInteger(value)}</span>
    <span aria-hidden="true" className="order-first text-[11px] font-normal text-muted-foreground sm:hidden">{label}</span>
  </td>
}

function InputSourceTable({ rows, onDrill }: { rows: UsageSourceRow[]; onDrill?: Drill }) {
  const { t } = useTranslation()
  const estimator = ({ basis, estimatorVersion }: UsageSourceRow) => [inputBasisLabel(basis, t), t('Estimator v{{n}}', { n: estimatorVersion })].join(' · ')
  const shared = rows[0]?.basis && rows.every(row => row.basis === rows[0].basis && row.estimatorVersion === rows[0].estimatorVersion)
  const carried = t('Cumulative input')
  const first = t('First input')
  const repeated = t('Repeated input')
  const unknown = t('Repeat status unknown')
  const headers = [t('Input source'), carried, first, repeated, unknown].map(label => ({ label }))
  return <UsageTable headers={headers} label={t('Input sources')} caption={shared ? estimator(rows[0]) : undefined} stackOnMobile>
    {rows.map(row => {
      const { key, name, category, basis, estimatorVersion } = row
      const source = inputSourceLabel(name, t)
      const target: DrillTarget = { by: 'input', key, category, basis, estimatorVersion }
      const output = category === 'tool_result' || category === 'mcp_result' || category === 'skill_body'
      const original = (output || row.produced != null) && t('Original size: {{n}}', { n: row.produced == null ? UNKNOWN_USAGE : formatInteger(row.produced) })
      const subtitle = [inputCategoryLabel(category, t), original, !shared && basis && estimator(row)].filter(Boolean).join(' · ')
      return <tr key={JSON.stringify(target)} className="grid grid-cols-3 items-center gap-x-1 py-2 hover:bg-secondary/40 sm:table-row max-sm:[&>th]:col-span-2 max-sm:[&>th]:pt-0">
        <NameCell label={source} subtitle={subtitle} onClick={onDrill && row.carried ? () => onDrill(target, source) : undefined} />
        <InputSourceCell label={carried} value={row.carried} primary />
        <InputSourceCell label={first} value={row.first} />
        <InputSourceCell label={repeated} value={row.repeated} />
        <InputSourceCell label={unknown} value={row.unknown} />
      </tr>
    })}
  </UsageTable>
}

function UsageInputSources({ query, revision, onDrill }: { query: UsageQuery; revision: number; onDrill: Drill }) {
  const { t } = useTranslation()
  const result = useUsagePage('Read input sources', JSON.stringify(query), cursor => api.usageGetInputSources({ ...query, cursor }), { revision, context: query })
  const { page } = result
  return <div className="space-y-2" aria-busy={result.loading}>
    {result.failed && <UsageReadError retry={result.reload} />}
    {result.stale && result.context && <PreviousUsage query={result.context} />}
    {!page ? <UsageSkeleton /> : <div className={`space-y-2 ${result.stale ? 'opacity-60' : ''}`}>
      <p className="text-xs text-muted-foreground">{page.covered === 1 ? t('Estimated tokens · 1 model call') : t('Estimated tokens · {{n}} model calls', { n: formatInteger(page.covered) })}
        {page.missing > 0 && <> · {t('{{n}} without estimates', { n: formatInteger(page.missing) })}</>}
        {page.unclassified > 0 && <> · {t('{{n}} tokens without individual source details', { n: formatInteger(page.unclassified) })}</>}
      </p>
      {page.rows.length ? <>
        <InputSourceTable rows={page.rows} onDrill={result.stale ? undefined : onDrill} />
        <p className="text-xs text-muted-foreground">{t('Each time the model receives the same content, it counts toward cumulative input. Repeated input does not imply a cache hit or tell you the cost.')}</p>
      </> : !result.loading && !result.failed && <p className="py-3 text-sm text-muted-foreground">{t('No input sources recorded for this selection.')}</p>}
    </div>}
    <LoadMore nextCursor={page?.nextCursor} busy={result.loading || result.moreLoading || result.failed} failed={result.moreFailed} onClick={() => void result.morePage()} />
  </div>
}

function UsageTrend({ query, revision, position, onActivity }: { query: UsageQuery; revision: number; position: UsagePosition; onActivity: OpenActivity }) {
  const { t } = useTranslation()
  const [metric, setMetric] = useState<'tokens' | 'workMs'>(position.metric ?? 'tokens')
  useLayoutEffect(() => { position.metric = metric }, [metric, position])
  const [active, setActive] = useState<string | null>(null)
  const result = useUsageQuery('Read usage trend', JSON.stringify([query, metric]), () => api.usageGetTrend({ ...query, metric }), { revision, context: { query, metric } })
  const maximum = result.data?.buckets.reduce<number | null>((max, { value }) => value == null ? max : Math.max(value, max ?? 0), null)
  const tokens = (result.context?.metric ?? metric) === 'tokens'
  const format = tokens ? formatTokens : formatWorkTime
  const chosen = !result.stale && result.data?.buckets.find(bucket => bucket.start === active)
  return <div className="space-y-2" aria-busy={result.loading}>
    <div role="group" aria-label={t('Trend metric')} className="inline-flex rounded-lg bg-secondary p-0.5">
      <button type="button" aria-pressed={metric === 'tokens'} onClick={() => { setMetric('tokens'); setActive(null) }} className={`${usageButton} py-1 text-xs ${metric === 'tokens' ? 'bg-background shadow-sm' : 'text-muted-foreground'}`}>{t('Tokens')}</button>
      <button type="button" aria-pressed={metric === 'workMs'} onClick={() => { setMetric('workMs'); setActive(null) }} className={`${usageButton} py-1 text-xs ${metric === 'workMs' ? 'bg-background shadow-sm' : 'text-muted-foreground'}`}>{t('Work time')}</button>
    </div>
    {result.failed && <UsageReadError retry={result.reload} />}
    {result.stale && result.context && <PreviousUsage query={result.context.query} label={tokens ? t('Tokens') : t('Work time')} />}
    {!result.data ? <UsageSkeleton /> : <div className={result.stale ? 'opacity-60' : undefined}>
      <span className="text-xs tabular-nums text-muted-foreground">{format(maximum)}</span>
      <div className="flex h-40 min-w-0 items-end gap-px border-b border-border-faint sm:gap-1" aria-label={t('Usage trend')}>
        {result.data.buckets.map((bucket, index, buckets) => {
          const selected = active === bucket.start
          const estimated = tokens && bucket.estimated > 0
          const label = `${formatUsageDay(bucket.start, result.context?.query.period ?? query.period)} · ${format(bucket.value)}${estimated ? ` · ${t('Including {{n}} estimated', { n: formatTokens(bucket.estimated) })}` : ''}`
          return <button type="button" key={bucket.start} disabled={result.stale} aria-label={label} aria-pressed={selected} onClick={() => setActive(selected ? null : bucket.start)}
            className={`group relative flex h-full min-w-0 flex-1 items-end rounded-sm px-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${selected ? 'bg-primary/10 ring-1 ring-inset ring-primary' : ''}`}>
            {bucket.value == null ? <span aria-hidden="true" className="w-full text-xs text-muted-foreground">{UNKNOWN_USAGE}</span> : <span aria-hidden="true" className="block w-full min-h-px overflow-hidden rounded-t-sm bg-primary/75 group-hover:bg-primary" style={{ height: `${maximum ? bucket.value / maximum * 100 : 0}%` }}>{estimated && bucket.value > 0 && <span className="block bg-background/50" style={{ height: `${Math.min(1, bucket.estimated / bucket.value) * 100}%` }} />}</span>}
            {!selected && <span aria-hidden="true" className={`pointer-events-none absolute bottom-1/2 z-10 hidden w-max max-w-44 rounded-md border border-border-soft bg-popover px-2 py-1 text-xs shadow-pop group-hover:block group-focus-visible:block ${index < buckets.length / 2 ? 'left-0' : 'right-0'}`}>{label}</span>}
          </button>
        })}
      </div>
      <div className="relative mt-1 h-5 text-[11px] tabular-nums text-muted-foreground" aria-hidden="true">
        {result.data.buckets.map((item, index, items) => {
          const last = items.length - 1
          const step = Math.ceil(last / 4)
          if (index !== last && (index % step || last - index < step * 0.7)) return null
          const position = index === 0 ? 'left-0' : index === last ? 'right-0' : '-translate-x-1/2'
          return <span key={item.start} className={`absolute whitespace-nowrap ${position}`} style={index && index < last ? { left: `${100 * (index + 0.5) / items.length}%` } : undefined}>{formatUsageDay(item.start, result.context?.query.period ?? query.period)}</span>
        })}
      </div>
      {chosen && <div className="mt-4">
        <h3 className="text-sm font-medium">{formatUsageDay(chosen.start, query.period)} · {tokens ? t('{{n}} tokens', { n: format(chosen.value) }) : format(chosen.value)}
          {tokens && chosen.estimated > 0 && <span className="text-xs font-normal text-muted-foreground"> · {t('Including {{n}} estimated', { n: formatTokens(chosen.estimated) })}</span>}
        </h3>
        <UsageWork key={JSON.stringify([query, chosen.start, metric])} query={{ ...query, bucket: chosen.start, metric }}
          onActivity={(id, count) => onActivity(id, count, query.period === 'year' ? chosen.start.slice(0, 7) : chosen.start)} />
      </div>}
    </div>}
  </div>
}

export function UsageBreakdowns({ tab, setTab, query, revision, onChange, onPerson, onDrill, onActivity, position }: { tab: UsageTab; setTab: (tab: UsageTab) => void; query: UsageQuery; revision: number; onChange: ChangeQuery; onPerson: (id: string) => void; onDrill: Drill; onActivity: OpenActivity; position: UsagePosition }) {
  const { t } = useTranslation()
  const group = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const tabs = usageTabsFor(query)
  useLayoutEffect(() => {
    const node = group.current
    if (!node) return
    const update = () => setOverflow(node.scrollWidth - node.clientWidth - node.scrollLeft > 1)
    const size = new ResizeObserver(update)
    size.observe(node)
    node.addEventListener('scroll', update)
    update()
    return () => { node.removeEventListener('scroll', update); size.disconnect() }
  }, [tabs, t])
  const labels: Record<UsageTab, string> = { source: t('Sources'), work: t('Work'), app: t('Digital humans'), team: t('Teams'), workspace: t('Workspaces'), model: t('Models'), tools: t('Tools & skills'), trend: t('Trend') }
  return <section aria-label={t('Usage breakdown')}>
    <div className="relative mb-2">
      <div ref={group} role="group" aria-label={t('Group by')} className="flex max-w-full flex-wrap gap-1 p-1 sm:flex-nowrap sm:scroll-px-8 sm:overflow-x-auto">
        {tabs.map(key => <button key={key} type="button" onClick={() => setTab(key)} aria-pressed={tab === key} className={`${usageButton} shrink-0 whitespace-nowrap ${tab === key ? 'bg-secondary text-foreground' : 'text-muted-foreground'}`}>{labels[key]}</button>)}
      </div>
      {overflow && <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 hidden w-10 items-center justify-end bg-gradient-to-l from-background via-background/90 to-transparent text-muted-foreground sm:flex"><ChevronRight size={14} /></span>}
    </div>
    {tab === 'tools' ? <UsageTools query={query} position={position} revision={revision} onDrill={onDrill} />
      : tab === 'trend' ? <UsageTrend key={JSON.stringify(query)} query={query} position={position} revision={revision} onActivity={onActivity} />
      : tab === 'work' ? <UsageWork key={JSON.stringify(query)} query={query} onActivity={onActivity} />
        : <BreakdownTable by={tab} position={position} query={query} revision={revision} onChange={onChange} onPerson={onPerson} onDrill={onDrill} />}
  </section>
}
