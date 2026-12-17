import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import type { BreakdownRow, DrillTarget, UsageBreakdown, UsageQuery, UsageToolView } from '../../../shared/types/usage'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { formatInteger, formatTokens, formatUsageDay, formatUsageRatio, formatWorkTime, UNKNOWN_USAGE } from '../../lib/usage-format'
import { type UsagePosition, type UsageTab, usageTabsFor } from '../../stores/usage.store'
import { LineChanges, PreviousUsage, UsageReadError, UsageSkeleton, UsageTokenValue, usageButton, usageLink, usageSelect } from './UsageParts'
import type { ChangeQuery } from './UsageFilters'
import { dimensionLabel, skillScopeLabel, sourceChipFor, toolLabel } from './usage-labels'
import { useUsagePage, useUsageQuery } from './useUsageQuery'

const toolViews: UsageToolView[] = ['tools', 'mcp', 'skills']
type Drill = (target: DrillTarget, title: string) => void

function UsageTable({ headers, children, label }: { headers: { label: string; hideOnMobile?: boolean; hideOnDesktop?: boolean }[]; children: ReactNode; label: string }) {
  return <table className="w-full table-fixed text-xs sm:text-sm" aria-label={label}>
    <thead><tr className="border-b border-border-faint text-xs text-muted-foreground">
      {headers.map(({ label, hideOnMobile, hideOnDesktop }, index) => <th key={label} scope="col" className={`py-2 font-normal ${index === 0 ? 'w-[38%] text-left sm:w-[28%]' : 'break-words pl-1 text-right sm:px-1'} ${hideOnMobile ? 'hidden sm:table-cell' : hideOnDesktop ? 'sm:hidden' : ''}`}>{label}</th>)}
    </tr></thead>
    <tbody className="divide-y divide-border-faint">{children}</tbody>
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
  const showLines = by === 'source' || by === 'workspace'
  const showWork = by !== 'workspace' && !isModel
  const label = by === 'source' ? t('Source') : by === 'app' ? t('Digital human') : by === 'team' ? t('Team') : by === 'workspace' ? t('Workspace') : t('Model')
  const headers = [
    { label }, { label: t('Tokens') }, { label: t('Token usage share'), hideOnMobile: true },
    { label: isModel ? t('Calls') : t('Activities') },
    ...(isModel ? [{ label: t('Retries'), hideOnMobile: true }, { label: t('Failed'), hideOnMobile: true }] : by === 'app' ? [{ label: t('Failed') }] : []),
    ...(showWork ? [{ label: t('Work time'), hideOnMobile: true }] : []),
    ...(showLines ? [{ label: t('Lines changed'), hideOnMobile: true }] : []),
  ]
  const rowAction = (row: BreakdownRow, name: string) => {
    if (by === 'source') onChange({ source: sourceChipFor(row.key) })
    if (by === 'app') onPerson(row.key)
    if (by === 'team') onChange({ teamIds: [row.key] }, row)
    if (by === 'workspace') onChange({ workspaceIds: [row.key] })
    if (by === 'model') onDrill({ by: 'model', key: row.key }, name)
  }
  return <div aria-busy={result.loading}>
    {result.failed && <UsageReadError retry={result.reload} />}
    {result.stale && result.context && <PreviousUsage query={result.context.query} label={label} />}
    {!result.page ? <UsageSkeleton /> : <div className={result.stale ? 'opacity-60' : undefined}>
      {result.page.rows.length ? <UsageTable headers={headers} label={label}>
        {result.page.rows.map(row => {
          const name = dimensionLabel(by, row.key, row.name, row.deleted, t)
          return <tr key={row.key} className="hover:bg-secondary/40">
            <NameCell label={name} onClick={result.stale || row.deleted ? undefined : () => rowAction(row, name)} />
            <Cell><UsageTokenValue value={row.coverage === 'none' ? null : row.tokens} /></Cell>
            <Cell hideOnMobile>{row.coverage === 'none' ? UNKNOWN_USAGE : formatUsageRatio(row.tokens, result.page?.total ?? 0, formatTokens)}</Cell>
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
  const [view, setView] = useState<UsageToolView>(position?.toolView ?? 'tools')
  const [server, setServer] = useState(position?.server ?? '')
  useLayoutEffect(() => {
    if (position) { position.toolView = view; position.server = server }
  }, [position, view, server])
  const result = useUsagePage('Read tool and skill usage', JSON.stringify([query, view, server]), cursor => api.usageGetTools({ ...query, view, mcpServer: view === 'mcp' && server ? server : undefined, cursor }), { revision, context: { query, view, server }, bookmark: position?.tools })
  const displayed = result.context?.view ?? view
  const mcpOptions = useUsagePage('Read MCP server choices', JSON.stringify(query), cursor => api.usageGetTools({ ...query, view: 'mcp', cursor }), { revision, enabled: view === 'mcp' && !!server })
  const options = server ? mcpOptions : result
  const optionRows = options.stale ? undefined : options.page?.rows
  const servers = [...new Set((optionRows ?? []).flatMap(row => 'serverName' in row && row.serverName ? [row.serverName] : []))]
  if (server && !servers.includes(server)) servers.unshift(server)
  const labels = { tools: t('Tools'), mcp: t('MCP'), skills: t('Skills') }
  const skillHeaders = [{ label: t('Skill') }, { label: t('Requests') }, { label: t('Loaded') }, { label: t('Failed or denied') }, { label: t('User command'), hideOnMobile: true }, { label: t('AI call'), hideOnMobile: true }]
  const toolHeaders = [{ label: t('Tool') }, { label: t('Calls') }, { label: t('Succeeded') }, { label: t('Failed') }, { label: t('Rejected'), hideOnMobile: true }, { label: t('Cancelled'), hideOnMobile: true }, { label: t('Unfinished'), hideOnMobile: true }, { label: t('Other'), hideOnDesktop: true }, { label: t('Median time') }]
  return <div className="space-y-2" aria-busy={result.loading}>
    <div className="flex flex-wrap items-center gap-2">
      <div role="group" aria-label={t('Tools & skills')} className="inline-flex rounded-lg bg-secondary p-0.5">
        {toolViews.map(key => <button key={key} type="button" onClick={() => { setView(key); setServer('') }} aria-pressed={view === key} className={`${usageButton} py-1 text-xs ${view === key ? 'bg-background shadow-sm' : 'text-muted-foreground'}`}>{labels[key]}</button>)}
      </div>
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
          return <tr key={row.key} className="hover:bg-secondary/40">
            <NameCell label={name} subtitle={row.serverName} onClick={result.stale || result.loading ? undefined : () => onDrill({ by: row.kind === 'mcp' ? 'mcp' : 'tool', key: row.key }, [name, row.serverName].filter(Boolean).join(' · '))} />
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

function UsageTrend({ query, revision, position }: { query: UsageQuery; revision: number; position: UsagePosition }) {
  const { t } = useTranslation()
  const [metric, setMetric] = useState<'tokens' | 'workMs'>(position.metric ?? 'tokens')
  useLayoutEffect(() => { position.metric = metric }, [metric, position])
  const [active, setActive] = useState<string | null>(null)
  const result = useUsageQuery('Read usage trend', JSON.stringify([query, metric]), () => api.usageGetTrend({ ...query, metric }), { revision, context: { query, metric } })
  const maximum = result.data?.buckets.reduce<number | null>((max, { value }) => value == null ? max : Math.max(value, max ?? 0), null)
  const tokens = (result.context?.metric ?? metric) === 'tokens'
  const format = tokens ? formatTokens : formatWorkTime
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
          const estimated = tokens && bucket.estimated > 0
          const label = `${formatUsageDay(bucket.start, result.context?.query.period ?? query.period)} · ${format(bucket.value)}${estimated ? ` · ${t('Including {{n}} estimated', { n: formatTokens(bucket.estimated) })}` : ''}`
          return <button type="button" key={bucket.start} disabled={result.stale} title={label} aria-label={label} aria-pressed={active === bucket.start} onClick={() => setActive(value => value === bucket.start ? null : bucket.start)} className="group relative flex h-full min-w-0 flex-1 items-end rounded-sm px-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
            {bucket.value == null ? <span aria-hidden="true" className="w-full text-xs text-muted-foreground">{UNKNOWN_USAGE}</span> : <span aria-hidden="true" className="block w-full min-h-px overflow-hidden rounded-t-sm bg-primary/75 group-hover:bg-primary" style={{ height: `${maximum ? bucket.value / maximum * 100 : 0}%` }}>{estimated && bucket.value > 0 && <span className="block bg-background/50" style={{ height: `${Math.min(1, bucket.estimated / bucket.value) * 100}%` }} />}</span>}
            <span aria-hidden="true" className={`pointer-events-none absolute bottom-1/2 z-10 w-max max-w-44 rounded-md border border-border-soft bg-popover px-2 py-1 text-xs shadow-pop ${index < buckets.length / 2 ? 'left-0' : 'right-0'} ${active === bucket.start ? '' : 'hidden group-hover:block group-focus-visible:block'}`}>{label}</span>
          </button>
        })}
      </div>
    </div>}
  </div>
}

export function UsageBreakdowns({ tab, setTab, query, revision, onChange, onPerson, onDrill, position }: { tab: UsageTab; setTab: (tab: UsageTab) => void; query: UsageQuery; revision: number; onChange: ChangeQuery; onPerson: (id: string) => void; onDrill: Drill; position: UsagePosition }) {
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
  const labels: Record<UsageTab, string> = { source: t('Sources'), app: t('Digital humans'), team: t('Teams'), workspace: t('Workspaces'), model: t('Models'), tools: t('Tools & skills'), trend: t('Trend') }
  return <section aria-label={t('Usage breakdown')}>
    <div className="relative mb-2">
      <div ref={group} role="group" aria-label={t('Group by')} className="flex max-w-full scroll-px-8 gap-1 overflow-x-auto p-1">
        {tabs.map(key => <button key={key} type="button" onClick={() => setTab(key)} aria-pressed={tab === key} className={`${usageButton} shrink-0 whitespace-nowrap ${tab === key ? 'bg-secondary text-foreground' : 'text-muted-foreground'}`}>{labels[key]}</button>)}
      </div>
      {overflow && <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 flex w-10 items-center justify-end bg-gradient-to-l from-background via-background/90 to-transparent text-muted-foreground"><ChevronRight size={14} /></span>}
    </div>
    {tab === 'tools' ? <UsageTools query={query} position={position} revision={revision} onDrill={onDrill} />
      : tab === 'trend' ? <UsageTrend query={query} position={position} revision={revision} />
        : <BreakdownTable by={tab} position={position} query={query} revision={revision} onChange={onChange} onPerson={onPerson} onDrill={onDrill} />}
  </section>
}
