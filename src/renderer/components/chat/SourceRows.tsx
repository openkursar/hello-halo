import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { EllipsisVertical, Eye } from 'lucide-react'
import { useTranslation } from '../../i18n'
import type { SidebarCandidate } from '../../stores/sidebar-candidates.store'
import type { SourceConversations } from './conversation-category-model'
import { MORE_STEP } from './conversation-list-model'
import { formatRowTime, type RowHoverCard } from './conversation-row-format'
import { useRowMenu } from './useRowMenu'
import { TaskStatusDot } from '../pulse/TaskStatusDot'
import type { TeamTaskSourceSummary } from '../../../shared/apps/team-types'

export type SourceLine = { key: string; group: string; first?: boolean; last?: boolean } & (
  | { type: 'source-location'; hidden?: SidebarCandidate[]; count: number; expanded: boolean; summary?: TeamTaskSourceSummary }
  | { type: 'source-item'; item: SidebarCandidate }
  | { type: 'source-actions'; more: boolean; loading?: boolean }
)

export function useSourcePages(space: string, scope: string, counts?: Record<string, number>) {
  const [pages, setPages] = useState<Map<string, number>>(() => new Map())
  useLayoutEffect(() => setPages(current => current.size ? new Map() : current), [space, scope])
  const change = (group: string, action: 'toggle' | 'more' | 'close') => {
    setPages(current => {
      const next = new Map(current)
      if (action === 'close' || (action === 'toggle' && current.has(group))) next.delete(group)
      else next.set(group, (current.get(group) ?? 0) + MORE_STEP.rows)
      return next
    })
  }
  const append = useCallback((out: { push: (row: SourceLine) => void }, source: string, data: SourceConversations | SidebarCandidate[]) => {
    const hidden = Array.isArray(data)
    const group = `${hidden ? 'hidden' : 'location'}:${source}`
    const limit = pages.get(group)
    const loaded = hidden ? data.length : data.pinned.length + data.filed.length
    const count = counts?.[group] ?? loaded
    out.push({ type: 'source-location', key: group, group, count, hidden: hidden ? data : undefined, expanded: !!limit })
    if (!limit) return
    for (let i = 0; i < Math.min(loaded, limit); i++) {
      const item = hidden ? data[i] : data.pinned[i] ?? data.filed[i - data.pinned.length]
      out.push({ type: 'source-item', key: `source:${group}:${item.key}`, group, item })
    }
    out.push({ type: 'source-actions', key: `actions:${group}`, group, more: count > limit })
  }, [pages, counts])
  return { append, change, pages, expanded: pages.size > 0 }
}

function RestoreMenu({ label, restore, disabled }: { label: string; restore: () => void; disabled?: boolean }) {
  const { t } = useTranslation()
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const menu = useRef<HTMLDivElement>(null)
  const close = () => setAnchor(null)
  useRowMenu(anchor, menu, close)
  return <>
    <button type="button" aria-haspopup="menu" aria-expanded={!!anchor} title={t('More')} aria-label={t('More')}
      onClick={event => setAnchor(anchor ? null : event.currentTarget)}
      className="ml-auto grid h-[22px] w-[22px] shrink-0 place-items-center rounded-[6px] text-faint-foreground opacity-0 hover:bg-surface-hover hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100">
      <EllipsisVertical className="h-[13px] w-[13px]" strokeWidth={1.8} />
    </button>
    {anchor && createPortal(<div ref={menu} role="menu" data-category-layer="" className="no-drag fixed z-[9999] min-w-[160px] rounded-lg border border-border bg-popover py-1 shadow-lg">
      <button type="button" role="menuitem" disabled={disabled} onClick={() => { close(); restore() }} className="flex w-full items-center gap-2 px-3 py-1.5 text-sm hover:bg-secondary disabled:opacity-50">
        <Eye className="h-3.5 w-3.5" />{label}
      </button>
    </div>, document.body)}
  </>
}

const actionStyle = 'min-w-0 truncate rounded-sm px-2 py-1 text-left text-[11px] leading-4 text-faint-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'

export function SourceRow({ row, change, onOpen, onRestore, loading, onHover, onHoverEnd }: {
  row: SourceLine
  onHover: (element: HTMLElement, card: RowHoverCard) => void
  onHoverEnd: () => void
  change: ReturnType<typeof useSourcePages>['change']
  onOpen: (key: string) => void
  onRestore: (keys: string[]) => void
  loading: boolean
}) {
  const { t } = useTranslation()
  const { group } = row
  if (row.type === 'source-location') {
    const { hidden, count, summary } = row
    const label = summary?.source === 'schedule' ? t('Scheduled tasks')
      : summary?.source === 'im' ? t('IM tasks')
      : hidden ? t('Hidden') : t('Categorized')
    return <div className="group flex items-center pl-[30px] pr-1.5">
      <button type="button" className={`${actionStyle} flex items-center gap-1.5`} aria-expanded={row.expanded} onClick={() => change(group, 'toggle')}>
        <span className={`truncate text-xs ${row.expanded ? 'font-medium text-foreground/80' : 'text-muted-foreground'}`}>{label}</span>
        <span className="shrink-0">{count}</span>
        {!row.expanded && summary && summary.state !== 'idle' && <TaskStatusDot status={summary.state} size="sm" />}
      </button>
      {hidden && count > 1 && <RestoreMenu label={t('Restore all ({{count}})', { count })} disabled={loading}
        restore={() => { change(group, 'close'); onRestore(hidden.map(item => item.key)) }} />}
    </div>
  }
  if (row.type === 'source-actions') return <div className="ml-[30px] flex items-center">
    {row.loading ? <span role="status" className="px-2 text-xs text-faint-foreground">{t('Loading...')}</span> : row.more && <button type="button" className={actionStyle} onClick={() => change(group, 'more')}>{t('Show more')}</button>}
    <button type="button" className={actionStyle} onClick={() => change(group, 'close')}>{t('Show less')}</button>
  </div>
  const { item } = row
  const time = item.lastActivityAt ? formatRowTime(item.lastActivityAt, t) : undefined
  return <div className="group flex w-full items-center gap-1.5 rounded-sm pl-[38px] pr-1.5 text-[13px] text-foreground/80 hover:bg-secondary hover:text-foreground focus-within:bg-secondary theme-dark:text-muted-foreground theme-dark:hover:text-foreground">
    <button type="button" data-source-item={item.key} className="min-w-0 flex-1 truncate py-1.5 text-left"
      onMouseEnter={event => onHover(event.currentTarget.parentElement ?? event.currentTarget, { label: item.title, note: [t('Hidden'), item.categoryName].filter(Boolean).join(' · '), time })}
      onMouseLeave={onHoverEnd} onClick={() => { onHoverEnd(); onOpen(item.key) }}>{item.title}</button>
    <RestoreMenu label={t('Restore')} restore={() => onRestore([item.key])} />
  </div>
}
