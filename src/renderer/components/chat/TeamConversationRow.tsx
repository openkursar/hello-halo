import { memo, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Pin, Pencil, EllipsisVertical, EyeOff, ExternalLink, Plus, Timer, ArrowUpRight } from 'lucide-react'
import { ConversationGroupHeader } from './ConversationGroupHeader'
import { openPersonTeam } from '../../utils/people-navigation'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { useChatStore } from '../../stores/chat.store'
import type { OrganizationAction } from '../../../shared/types/conversation-categories'
import { teamTaskElsewhere, teamTaskHoverCard, type RowHoverCard } from './conversation-row-format'
import { useSpaceStore } from '../../stores/space.store'
import { openTeamConversation } from '../../utils/team-conversation-navigation'
import { teamTaskTitle } from '../../utils/team-task-title'
import type { TeamListRow } from '../../hooks/useTeamConversationRows'
import { TaskStatusDot } from '../pulse/TaskStatusDot'
import { TeamAvatar } from '../apps/TeamAvatar'
import type { TaskStatus } from '../../types'
import { sameRowProps } from './row-memo'

import { useRowMenu } from './useRowMenu'

/** A local space's name, for saying where a task from another space is handled. */
function localSpaceName(spaceId: string): string | undefined {
  const spaces = useSpaceStore.getState()
  const space = spaces.haloSpace?.id === spaceId ? spaces.haloSpace : spaces.spaces.find(item => item.id === spaceId)
  return space?.name
}

/**
 * A team's heading or one of its tasks in a conversation list. Memoized by
 * content: the list rebuilds its row models on any status change and re-reads
 * team task pages on work events, handing this the same values in new objects.
 */
export const TeamConversationRow = memo(function TeamConversationRow({ row, spaceId, onToggle, onRefresh, onSelected, onPick, onHover, onHoverEnd, compact = false, standaloneAvatarSize = 18, onHidden, categoryMenu, onUnpin, onAnchor, source, onOrganize }: {
  onOrganize: (action: OrganizationAction) => Promise<boolean>
  source?: { key: string; note: string; time?: string; open: (key: string) => void }
  standaloneAvatarSize?: number
  categoryMenu?: (key: string, close: () => void) => React.ReactNode
  onHidden?: (teamId: string) => void
  onUnpin?: (key: string) => void
  onAnchor?: (key?: string) => void
  row: TeamListRow
  spaceId: string
  onToggle: (teamId: string, open: boolean) => void
  onRefresh: () => void
  onSelected?: () => void
  /** Told the row's key before it opens, so a list does not scroll to a row picked in it. */
  onPick?: (key: string) => void
  onHover?: (element: HTMLElement, card: RowHoverCard) => void
  onHoverEnd?: () => void
  compact?: boolean
}) {
  const { t } = useTranslation()
  const selected = useChatStore(s => s.spaceStates.get(spaceId)?.selectedTeamChat)
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [menuPosition, setMenuPosition] = useState<HTMLElement | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  useRowMenu(menuPosition, menuRef, () => setMenuPosition(null))
  useEffect(() => {
    if ((!menuPosition && !editing) || !onAnchor) return
    onAnchor(source?.key ?? row.key)
    return () => onAnchor()
  }, [row.key, source?.key, onAnchor, menuPosition, editing])
  const run = async (action: () => Promise<{ success: boolean; error?: string }>) => {
    setBusy(true)
    setFailed(false)
    try {
      const result = await action()
      if (!result.success) throw new Error(result.error || 'Team action failed')
      setEditing(false)
      onRefresh()
    } catch (error) {
      console.error('[TeamConversationList] Action failed', { spaceId, rowKey: row.key }, error)
      setFailed(true)
    } finally { setBusy(false) }
  }
  if (row.type === 'team-retry') return <button type="button" onClick={onRefresh} className="w-full px-3 py-2 text-xs text-muted-foreground hover:bg-secondary">{t('Retry')}</button>
  if (row.type === 'team-hidden') return <button type="button" onClick={() => onHidden ? onHidden(row.teamId) : void onOrganize({ type: 'restoreAll', teamId: row.teamId })} className="ml-[30px] flex w-fit max-w-[calc(100%-30px)] items-center gap-1.5 rounded-sm px-2 py-1 text-left text-xs text-faint-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
    {onHidden ? <><span className="truncate text-foreground">{t('Hidden')}</span><span className="shrink-0 text-muted-foreground">{row.count}</span></> : t('Show {{count}} removed', { count: row.count })}
  </button>
  if (row.type === 'team-empty') return <button type="button" onClick={() => { onPick?.(`team:${row.teamId}`); if (openTeamConversation(spaceId, { teamId: row.teamId, epochId: null, teamName: row.name })) onSelected?.() }} className="flex w-full items-center gap-1 rounded-sm py-1 pl-[38px] pr-1.5 text-left text-xs text-faint-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
    <Plus className="h-3 w-3" />{row.firstTask ? t('Start the first task') : t('Start task')}
  </button>
  if (row.type === 'team-header') {
    const toggle = () => onToggle(row.teamId, !row.collapsed)
    return <ConversationGroupHeader
      name={row.name}
      collapsed={row.collapsed}
      onToggle={toggle}
      onNew={() => { onPick?.(row.key); if (openTeamConversation(spaceId, { teamId: row.teamId, epochId: null, teamName: row.name })) onSelected?.() }}
      newLabel={t('Start task')}
      status={row.collapsed && row.attention && <TaskStatusDot status={row.attention} size="sm" className="ml-1.5" />}
      avatar={<button type="button" title={t('View {{name}}', { name: row.name })} aria-label={t('View {{name}}', { name: row.name })} onClick={() => { openPersonTeam({ teamId: row.teamId }); onSelected?.() }} className="flex shrink-0 rounded-[6px] transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"><TeamAvatar mark={row.avatar} /></button>}
    />
  }
  const { task } = row
  const displayTitle = teamTaskTitle(task, task.teamName, t)
  const active = selected?.teamId === task.teamId && selected.epochId === task.epochId
  const status: TaskStatus = row.status ?? (task.waitingForMe ? 'waiting' : task.active ? 'generating' : 'idle')
  // Listed here through the person's digital humans in another space: shown as
  // theirs, with its usual state, and opened where it is handled.
  const away = task.elsewhere?.[0]
  const hoverCard = () => {
    const card = teamTaskHoverCard(task, t, status, teamTaskElsewhere(task, t, localSpaceName))
    return source ? { ...card, note: source.note } : card
  }
  const select = source ? () => { onHoverEnd?.(); source.open(row.key) } : () => { onPick?.(row.key); if (openTeamConversation(away?.spaceId ?? spaceId, { teamId: task.teamId, epochId: task.epochId, label: task.label, teamName: task.teamName })) onSelected?.() }
  if (compact) {
    return <button type="button" data-row-key={row.key} onClick={select} onMouseEnter={event => onHover?.(event.currentTarget, hoverCard())} onMouseLeave={onHoverEnd} aria-label={displayTitle} aria-current={active} className={cn('flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full transition-colors ease-halo hover:bg-secondary', active && 'bg-secondary')}>
      {status !== 'idle' ? <TaskStatusDot status={status} size="md" /> : <span className={cn('h-[7px] w-[7px] rounded-full', active ? 'bg-foreground' : 'bg-subtle-foreground opacity-50')} />}
    </button>
  }
  const ref = { kind: 'team' as const, teamId: task.teamId, epochId: task.epochId }
  const togglePin = async () => {
    const saved = await onOrganize({ type: 'pin', ref, pinned: !row.starred })
    if (saved && row.starred && onUnpin && useChatStore.getState().currentSpaceId === spaceId) onUnpin(row.key)
  }
  const remove = () => {
    if (task.waitingForMe) return
    void onOrganize({ type: 'hide', ref })
    setMenuPosition(null)
  }
  const save = () => {
    const name = title.trim()
    if (!name || name === displayTitle.trim()) { setEditing(false); return }
    if (!busy) void run(() => api.teamRenameConversation(task.teamId, task.epochId, name))
  }
  return <div>
    <div data-menu-open={menuPosition ? '' : undefined} className={cn('group relative flex w-full items-center gap-1.5 rounded-sm pr-1.5 py-1.5 text-[13px] transition-colors ease-halo', 'data-[menu-open]:bg-secondary data-[menu-open]:text-foreground theme-dark:data-[menu-open]:text-foreground has-[:focus-visible]:bg-secondary', row.standalone ? 'pl-2.5' : 'pl-[38px]', active ? 'bg-secondary text-foreground font-medium' : 'text-foreground/80 hover:bg-secondary hover:text-foreground theme-dark:text-muted-foreground theme-dark:hover:text-foreground')} onMouseEnter={event => { if (!editing) onHover?.(event.currentTarget, hoverCard()) }} onMouseLeave={onHoverEnd}>
      {row.standalone && <button type="button" title={t('View {{name}}', { name: task.teamName })} aria-label={t('View {{name}}', { name: task.teamName })} onClick={() => { openPersonTeam({ teamId: task.teamId }); onSelected?.() }} className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[6px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"><TeamAvatar mark={row.avatar} size={standaloneAvatarSize} /></button>}
      {status !== 'idle' && <TaskStatusDot status={status} size="sm" className={row.standalone ? undefined : 'absolute left-[26px] top-1/2 -translate-y-1/2'} />}
      {editing ? <form className="flex min-w-0 flex-1" onSubmit={event => { event.preventDefault(); save() }}>
        <input autoFocus aria-label={t('Conversation title...')} value={title} onChange={event => setTitle(event.target.value)} onFocus={event => event.currentTarget.select()} onBlur={save} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setEditing(false) } }} className="flex-1 text-sm bg-input border border-border rounded px-2 py-1 focus:outline-none focus:border-primary min-w-0" />
      </form> : <button type="button" onClick={select} aria-current={active} className={cn('flex-1 min-w-0 overflow-hidden whitespace-nowrap text-left [mask-image:linear-gradient(to_right,black_calc(100%_-_20px),transparent)]', away && !active && 'text-muted-foreground group-hover:text-foreground')}>{displayTitle}</button>}
      {!editing && source?.time && <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground [@media(hover:hover)]:group-hover:opacity-0 [@media(hover:hover)]:group-data-[menu-open]:opacity-0">{source.time}</span>}
      {/* Handled in another workspace: a quiet mark, explained by the hover card. */}
      {!editing && away && <span role="img" aria-label={t('In another workspace')} className="shrink-0 text-faint-foreground transition-opacity group-hover:opacity-0 group-data-[menu-open]:opacity-0 group-has-[:focus-visible]:opacity-0"><ArrowUpRight className="h-3 w-3" strokeWidth={1.8} aria-hidden="true" /></span>}
      {/* A static mark, like the status dot: this task has periodic checks standing in it. */}
      {!editing && !!task.checkCount && <span role="img" aria-label={t('Periodic checks: {{n}}', { n: task.checkCount })} className="shrink-0 text-faint-foreground transition-opacity group-hover:opacity-0 group-data-[menu-open]:opacity-0 group-has-[:focus-visible]:opacity-0"><Timer className="h-3 w-3" strokeWidth={1.8} aria-hidden="true" /></span>}
      {!editing && <div className="absolute inset-y-0 right-1.5 flex items-center gap-0.5 pl-5 bg-[linear-gradient(to_right,transparent,hsl(var(--secondary))_20px)] opacity-0 pointer-events-none transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto group-data-[menu-open]:opacity-100 group-data-[menu-open]:pointer-events-auto has-[:focus-visible]:opacity-100 has-[:focus-visible]:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:static [@media(hover:none)]:pl-0 [@media(hover:none)]:bg-none">
        <button type="button" className={cn('w-[22px] h-[22px] flex-shrink-0 rounded-[6px] flex items-center justify-center transition-colors', row.starred ? 'text-accent-on-dark' : 'text-faint-foreground hover:bg-surface-hover hover:text-foreground')} title={row.starred ? t('Unpin') : t('Pin')} aria-label={row.starred ? t('Unpin') : t('Pin')} aria-pressed={row.starred} onClick={togglePin}><Pin className="w-[13px] h-[13px]" strokeWidth={1.8} /></button>
        <button type="button" className="w-[22px] h-[22px] flex-shrink-0 rounded-[6px] flex items-center justify-center text-faint-foreground transition-colors hover:bg-surface-hover hover:text-foreground" title={t('More')} aria-label={t('More')} aria-expanded={!!menuPosition} aria-haspopup="menu" onClick={event => { if (menuPosition) { setMenuPosition(null); return } onHoverEnd?.(); setMenuPosition(event.currentTarget) }}><EllipsisVertical className="w-[13px] h-[13px]" strokeWidth={1.8} /></button>
      </div>}
    </div>
    {menuPosition && createPortal(<div ref={menuRef} role="menu" onMouseDown={event => event.stopPropagation()} data-category-layer="" className="no-drag fixed z-[9999] min-w-[160px] max-w-[240px] max-h-[calc(100dvh-16px)] overflow-y-auto bg-popover border border-border rounded-lg shadow-lg py-1">
      <>
        <button type="button" role="menuitem" disabled={busy} onClick={() => { setTitle(displayTitle); setMenuPosition(null); setEditing(true) }} className="w-full flex items-center gap-2 px-3 py-1.5 text-sm hover:bg-secondary transition-colors"><Pencil className="w-3.5 h-3.5" /><span>{t('Rename')}</span></button>
        <button type="button" role="menuitem" onClick={() => { setMenuPosition(null); openPersonTeam({ teamId: task.teamId, epochId: task.epochId }); onSelected?.() }} className="w-full flex items-center gap-2 px-3 py-1.5 text-sm hover:bg-secondary transition-colors"><ExternalLink className="w-3.5 h-3.5" /><span>{t('View in team')}</span></button>
        {categoryMenu?.(row.key, () => setMenuPosition(null))}
        <button type="button" role="menuitem" onClick={remove} disabled={task.waitingForMe} title={task.waitingForMe ? t('A question here is waiting for you. Answer it before removing this task from the list.') : t('The task stays in the team')} className="w-full flex items-center gap-2 px-3 py-1.5 text-sm hover:bg-secondary transition-colors disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"><EyeOff className="w-3.5 h-3.5" /><span>{t('Hide from sidebar')}</span></button>
      </>
    </div>, document.body)}
    {failed && <p role="alert" className="px-2 py-1 text-xs text-destructive">{t('Could not update conversation. Please try again.')}</p>}
  </div>
}, sameRowProps)
