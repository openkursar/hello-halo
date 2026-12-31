/**
 * PulseList - Shared presentational component for rendering task-panel items
 *
 * Pure list rendering of active tasks, unseen completions, and pinned
 * conversations, aggregated across conversations and automation apps
 * (stores/task.store.ts). Used by TaskPanel.
 *
 * Responsibilities:
 * - Renders grouped items: "Needs you" (waiting / completed-unseen / error —
 *   needs the user) and "Running", each with a header + count, then pinned
 *   idle conversations last
 * - Source-specific identity: the rail's conversation glyph for conversations,
 *   AutomationAvatar for digital humans — never a generic status dot
 * - Pin/unpin toggle and grace-period "seen" Keep/Remove — conversation
 *   items only; automation items never enter the seen/auto-remove flow
 *   (see task.store.ts's docstring for why)
 * - Cross-space navigation on click (conversations) / Apps-page navigation
 *   with optional escalation deep-link (automation)
 * - Empty state
 *
 * Does NOT handle: positioning, open/close, collapse/expand, or responsive logic.
 */

import { useCallback, useEffect, useState } from 'react'
import { Pin, SquareCheckBig, ChevronRight } from 'lucide-react'
import { TeamAvatar } from '../apps/TeamAvatar'
import { api } from '../../api'
import type { TeamIgnoreFailureInput } from '../../../shared/apps/team-types'
import { ChatNavIcon } from '../icons/NavIcons'
import { useChatStore, selectActiveConversationId } from '../../stores/chat.store'
import { useTaskItems, useTaskPins } from '../../stores/task.store'
import { useTeamStore } from '../../stores/team.store'
import { useAppStore } from '../../stores/app.store'
import { useAppsPageStore } from '../../stores/apps-page.store'
import { openWorkNotification } from '../../utils/people-navigation'
import { openTeamTask } from '../../utils/team-conversation-navigation'
import { navigateToAppChat, navigateToConversation } from '../../utils/conversation-navigation'
import { AutomationAvatar } from '../apps/AutomationAvatar'
import { markEntry, trackHome, trackNavigate } from '../../services/home-telemetry'
import { useTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import type { TaskItem, TaskItemStatus } from '../../types'

/** mm:ss for under an hour, h:mm:ss past that — running tasks rarely run long. */
function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

// Fallback for an item with no `detail` — a conversation whose last message
// hasn't been previewed yet (brand new, or an index written before previews).
// Status stays legible regardless: it drives the detail line's color, and the
// section the item is grouped under.
const STATUS_LABEL: Partial<Record<TaskItemStatus, string>> = {
  'running': 'Running',
  'waiting': 'Waiting for your input',
  'completed-unseen': 'Completed',
  'error': 'Error',
  'idle': 'Pinned',
}

const STATUS_TEXT_CLASS: Record<TaskItemStatus, string> = {
  'running': 'text-primary',
  'waiting': 'text-halo-warning',
  'completed-unseen': 'text-halo-success',
  'error': 'text-halo-error',
  'idle': 'text-muted-foreground',
}

const TELEMETRY_STATUS: Record<TaskItemStatus, string> = {
  'running': 'running',
  'waiting': 'waiting',
  'completed-unseen': 'completed',
  'error': 'error',
  'idle': 'idle',
}

/** The panel section each status is grouped under (see the filters in PulseList). */
const TELEMETRY_SECTION: Record<TaskItemStatus, string> = {
  'running': 'running',
  'waiting': 'continue',
  'completed-unseen': 'continue',
  'error': 'continue',
  'idle': 'pinned',
}

/** Same vocabulary as the conversation list's telemetry. */
function telemetryKind(item: TaskItem): string {
  return item.source === 'conversation' && item.appId ? 'digital_human' : item.source
}

/** A conversation click may land on the current view, where no navigation is recorded; the intent is still credited. */
function trackTaskNavigate(to: 'space' | 'apps') {
  trackNavigate(to, 'task_panel', 'home_task')
  markEntry('home_task')
}

/**
 * A team task needing the person: its homepage conversation, at its waiting
 * decision. The team page stays the way in when that cannot be shown.
 */
async function navigateToTeamTask(item: TaskItem) {
  if (!item.teamId) return
  if (item.epochId && await openTeamTask({ teamId: item.teamId, epochId: item.epochId, spaceId: item.spaceId, label: item.title })) return
  useTeamStore.getState().selectTeam(item.teamId)
  useAppsPageStore.getState().setCurrentTab('team')
  useAppStore.getState().navigate('apps')
}

/**
 * Navigate to a digital human's activity thread. Every automation status
 * lands here (including 'running', which already surfaces a live "Working…"
 * card with its own link into session detail) — a `waiting` item instead
 * deep-links to its pending request via the same resolver a notification
 * click uses, which also sends a team-sourced one to the team workbench.
 */
function navigateToAutomation(item: TaskItem) {
  if (!item.appId) return
  if (item.status === 'waiting' && item.escalationId) {
    void openWorkNotification({ appId: item.appId, entryId: item.escalationId })
    return
  }
  useAppsPageStore.getState().setCurrentTab('my-digital-humans')
  useAppsPageStore.getState().openActivityThread(item.appId)
  useAppStore.getState().navigate('apps')
}

interface PulseListProps {
  /** Max height for the scrollable area (CSS value) */
  maxHeight?: string
  /** Callback after an item is clicked (e.g. to close a panel) */
  onItemClick?: () => void
  /** Whether to show compact items (smaller padding) */
  compact?: boolean
}

export function PulseList({ maxHeight, onItemClick, compact = false }: PulseListProps) {
  const { t } = useTranslation()
  const items = useTaskItems()
  const togglePin = useTaskPins(items)
  const [ignoring, setIgnoring] = useState(false)
  const [failedIds, setFailedIds] = useState<Set<string>>(new Set())

  async function ignoreFailure({ teamId, epochId, activityId }: TeamIgnoreFailureInput) {
    setIgnoring(true)
    const failed = new Set(failedIds)
    try {
      const result = await api.teamIgnoreFailure(teamId, epochId, activityId)
      if (result.success) failed.delete(activityId)
      else {
        console.warn('[Tasks] Ignore rejected', teamId, epochId, activityId)
        failed.add(activityId)
      }
    } catch {
      console.warn('[Tasks] Ignore request failed', teamId, epochId, activityId)
      failed.add(activityId)
    }
    setFailedIds(failed)
    setIgnoring(false)
  }

  // "Selected" = the item whose content is currently showing on the right,
  // independent of read/seen state — stays highlighted even once a
  // conversation item has faded into its seen/countdown look (prototype:
  // `.tk.sel`, `.tk.seen.sel{opacity:1}`).
  const currentSpaceId = useChatStore(state => state.currentSpaceId)
  // A digital human on screen takes the place of the regular conversation.
  const currentConversationId = useChatStore(selectActiveConversationId)
  const selectedAppId = useAppsPageStore(state => state.selectedAppId)
  const selectedTeamChat = useChatStore(state => state.spaceStates.get(state.currentSpaceId ?? '')?.selectedTeamChat)
  const appView = useAppStore(state => state.view)

  // Drives the elapsed-time text for running items. Only ticks while at
  // least one item is running, so idle panels don't re-render every second.
  const [, forceTick] = useState(0)
  const hasRunning = items.some(i => i.status === 'running')
  useEffect(() => {
    if (!hasRunning) return
    const id = setInterval(() => forceTick(n => n + 1), 1000)
    return () => clearInterval(id)
  }, [hasRunning])

  const handleItemClick = useCallback((item: TaskItem) => {
    trackHome('home.task.item.click', {
      kind: telemetryKind(item),
      status: TELEMETRY_STATUS[item.status],
      section: TELEMETRY_SECTION[item.status],
    })
    if (item.source === 'conversation' && item.conversationId && item.appId) {
      if (!item.spaceId) return
      trackTaskNavigate('space')
      navigateToAppChat(item.spaceId, item.appId, item.conversationId)
    } else if (item.source === 'conversation' && item.conversationId) {
      trackTaskNavigate('space')
      navigateToConversation(item.spaceId!, item.conversationId)
    } else if (item.source === 'team' && item.teamId) {
      trackTaskNavigate('space')
      void navigateToTeamTask(item)
    } else {
      if (item.appId) trackTaskNavigate('apps')
      navigateToAutomation(item)
    }
    onItemClick?.()
  }, [onItemClick])

  // Pin/Unpin: UI uses "Pin" terminology, backend API uses "Star" (starred field).
  // The mapping is: Pin = starred:true, Unpin = starred:false. Conversation-only.
  const handleTogglePin = useCallback((e: React.MouseEvent, item: TaskItem) => {
    e.stopPropagation()
    if (!item.conversationId) return
    trackHome('home.task.item.action', { action: item.starred ? 'unpin' : 'pin', kind: telemetryKind(item) })
    void togglePin(item)
  }, [togglePin])

  const handleKeep = useCallback((e: React.MouseEvent, item: TaskItem) => {
    e.stopPropagation()
    if (!item.conversationId) return
    trackHome('home.task.item.action', { action: 'keep', kind: telemetryKind(item) })
    useChatStore.getState().keepPulseItem(item.conversationId)
  }, [])

  const handleRemove = useCallback((e: React.MouseEvent, item: TaskItem) => {
    e.stopPropagation()
    if (!item.conversationId) return
    trackHome('home.task.item.action', { action: 'remove', kind: telemetryKind(item) })
    useChatStore.getState().removePulseItem(item.conversationId)
  }, [])

  // "Needs you" = needs the user (waiting for input, done but unseen, or
  // errored) — conversations and digital humans both land here. "Running"
  // covers both actively-generating conversations and running/queued apps.
  const continueItems = items.filter(i => i.status === 'waiting' || i.status === 'completed-unseen' || i.status === 'error')
  const runningItems = items.filter(i => i.status === 'running')
  const pinnedIdleItems = items.filter(i => i.status === 'idle')

  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center px-3 py-8 text-center">
        <SquareCheckBig className="w-[26px] h-[26px] mb-2 text-subtle-foreground" strokeWidth={1.5} />
        <p className="text-xs text-subtle-foreground">{t('No active tasks')}</p>
        <p className="text-xs text-subtle-foreground mt-1">
          {t('Tasks and pinned conversations appear here')}
        </p>
      </div>
    )
  }

  const py = compact ? 'py-1.5' : 'py-[11px]'
  const px = 'px-3'

  const renderSectionHeader = (label: string, count: number, indicator: 'ready' | 'running' | 'idle') => (
    <div className={`${px} first:mt-1 mt-4 mb-2 flex items-center gap-[7px]`}>
      {indicator === 'running' ? (
        <span className="w-[11px] h-[11px] rounded-full border-2 border-primary border-t-transparent animate-spin" />
      ) : indicator === 'idle' ? (
        <Pin className="w-[11px] h-[11px] text-subtle-foreground" strokeWidth={2} />
      ) : (
        <span className="w-[7px] h-[7px] rounded-full bg-primary" />
      )}
      <span className="text-xs font-semibold text-muted-foreground">{label}</span>
      <span className="ml-auto text-xs font-medium text-subtle-foreground/60 tabular-nums">{count}</span>
    </div>
  )

  const renderItem = (item: TaskItem) => {
    const isConversation = item.source === 'conversation'
    // A digital-human conversation: conversation lifecycle, digital-human face.
    const isAppChat = isConversation && !!item.appId
    const isTeam = item.source === 'team'
    const failure = item.dismissibleFailure
    const retry = failure && failedIds.has(failure.activityId)
    // Grace-period item: user already looked at it, counting down to
    // auto-hide (chat.store `pulseReadAt`, 60s) unless kept. Automation
    // items never carry readAt, so this is always false for them.
    const isSeen = isConversation && !!item.readAt && !item.kept
    const isReady = item.status === 'waiting' || item.status === 'completed-unseen' || item.status === 'error'
    const isRunning = item.status === 'running'
    const isQueued = !isConversation && item.status === 'running' && !item.startedAt
    const elapsedMs = item.readAt ? Date.now() - item.readAt : 0
    const runningElapsedMs = isRunning && item.startedAt ? Date.now() - item.startedAt : 0
    // Gated on the current top-level view too — chat.store keeps the last
    // selected conversation around even while the user is on the Apps page
    // (and vice versa for apps-page.store), so without this guard both a
    // conversation and a digital human could show as selected at once.
    const isSelected = isConversation
      ? appView === 'space' && item.spaceId === currentSpaceId && item.conversationId === currentConversationId
      : isTeam
        ? appView === 'space' && selectedTeamChat?.teamId === item.teamId && selectedTeamChat?.epochId === item.epochId
        : appView === 'apps' && item.appId === selectedAppId

    return (
      <div
        key={item.key}
        onClick={() => handleItemClick(item)}
        className={cn(
          // Lighter fill plus a faint edge lifts cards off the panel; the
          // selected one only swaps its edge to a light accent.
          'group/tk flex items-center gap-[11px] rounded-lg border cursor-pointer transition-colors ease-halo mx-2 mb-1.5',
          px, py,
          isSelected
            ? 'border-primary/40 bg-background'
            : cn('border-border-soft bg-background hover:bg-secondary', isSeen && 'opacity-[.62] hover:opacity-100')
        )}
      >
        <div className="flex h-[30px] w-[30px] shrink-0 items-center justify-center">
          {isTeam && item.teamId ? (
            <TeamAvatar mark={{ teamId: item.teamId, members: item.teamMemberCount ?? 0 }} size={16} />
          ) : isConversation && !isAppChat ? (
            <ChatNavIcon className={cn('w-[18px] h-[18px]', isReady && !isSeen ? 'text-primary' : 'text-subtle-foreground')} />
          ) : (
            <AutomationAvatar name={item.appName || item.title} size={16} />
          )}
        </div>

        {/* Content — no source badge next to the title: the identity icon
            above already says conversation vs digital human, and the room it
            frees goes to the title and the status line, which is what the
            user actually scans this panel for. */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-[6px]">
            <p className="text-[13px] font-semibold truncate text-foreground">
              {item.title}
            </p>
            {/* Space name holds the top-right corner at rest and gives way to
                the item's actions on hover — context for where clicking lands
                you, not something to scan for. Native `title` rather than the
                Tooltip component: its bubble is absolutely positioned and
                `whitespace-nowrap`, which overflows this 340px panel's
                scroll box sideways. */}
            <div className="ml-auto flex min-w-0 max-w-[45%] flex-shrink-0 items-center gap-[6px]">
              {/* Teams span workspaces, so they carry no workspace pill. */}
              {!isTeam && (
                <span
                  title={item.spaceId
                    ? t('Workspace: {{name}}', { name: item.spaceName })
                    : t('Global — runs outside any workspace')}
                  className={cn('min-w-0 truncate text-[11px] text-subtle-foreground group-hover/tk:hidden', isSelected && 'hidden')}
                >
                  {item.spaceName}
                </span>
              )}
              {isRunning && (
                <span className="flex-shrink-0 text-[11px] text-subtle-foreground tabular-nums">
                  {isQueued ? t('Queued') : formatElapsed(runningElapsedMs)}
                </span>
              )}
            </div>
          </div>
          <div className="mt-0.5">
            <span className={cn('block text-[11px] truncate', STATUS_TEXT_CLASS[item.status])}>
              {item.detail || t(STATUS_LABEL[item.status] ?? '')}
            </span>
          </div>

          {/* Removal countdown — only while actively counting down (not kept) */}
          {isSeen && (
            <div className="h-[3px] rounded-[2px] bg-secondary mt-[9px] overflow-hidden">
              <div
                className="h-full bg-subtle-foreground animate-countdown"
                style={{ animationDelay: `-${elapsedMs}ms` }}
              />
            </div>
          )}
        </div>

        {failure ? (
          <button type="button" disabled={ignoring}
            title={t('Hide this alert for the whole team. The error stays in the record.')}
            aria-label={t('Ignore team error: {{title}}', { title: item.title })}
            onClick={event => { event.stopPropagation(); void ignoreFailure(failure) }}
            className={cn('min-h-9 sm:min-h-6 shrink-0 rounded-sm px-1 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground disabled:opacity-50',
              !retry && 'sm:[@media(hover:hover)]:opacity-0 group-hover/tk:opacity-100 focus-visible:opacity-100')}>
            {retry ? t('Retry') : t('Ignore')}
          </button>
        ) : isConversation && isSeen ? (
          <div className="hidden group-hover/tk:flex items-center gap-[5px] flex-shrink-0">
            <span className="animate-fadehint mr-1 text-[11px] text-subtle-foreground">
              {t('Removing soon')}
            </span>
            <button
              onClick={(e) => handleKeep(e, item)}
              className="h-[22px] px-[9px] rounded-sm border border-primary/[0.18] text-[11px] text-accent-on-dark transition-colors ease-halo hover:bg-primary/[0.12] hover:border-primary"
            >
              {t('Keep')}
            </button>
            <button
              onClick={(e) => handleRemove(e, item)}
              className="h-[22px] px-[9px] rounded-sm border border-border bg-card text-[11px] text-muted-foreground transition-colors ease-halo hover:bg-surface-hover hover:text-foreground"
            >
              {t('Remove')}
            </button>
          </div>
        ) : isConversation ? (
          <>
            {/* Pinning is a regular-conversation index flag; digital-human
                sessions pin from the conversation list instead. */}
            {!isAppChat && (
            <button
              onClick={(e) => handleTogglePin(e, item)}
              className={cn(
                'w-[22px] h-[22px] flex-shrink-0 rounded-[6px] flex items-center justify-center transition-colors',
                'hidden group-hover/tk:flex hover:bg-surface-hover',
                // Pinned items already sit under Pinned; the pin shows only on hover.
                item.starred ? 'text-primary' : 'text-subtle-foreground hover:text-foreground'
              )}
              title={item.starred ? t('Unpin') : t('Pin')}
              aria-pressed={item.starred}
            >
              <Pin className="w-[13px] h-[13px]" strokeWidth={1.8} />
            </button>
            )}
            {/* A kept item has no countdown left to end it, so Remove stays reachable. */}
            {item.kept && !!item.readAt && (
              <button
                onClick={(e) => handleRemove(e, item)}
                className="hidden group-hover/tk:block h-[22px] px-[9px] flex-shrink-0 rounded-sm border border-border bg-card text-[11px] text-muted-foreground transition-colors ease-halo hover:bg-surface-hover hover:text-foreground"
              >
                {t('Remove')}
              </button>
            )}
          </>
        ) : null}

        {/* Hover-only except on the open item, which keeps it (in place of its
            space name) to mark where you are. */}
        {!failure && <ChevronRight
          className={cn(
            'w-4 h-4 flex-shrink-0 transition-[transform,color] ease-halo',
            'text-faint-foreground group-hover/tk:block group-hover/tk:translate-x-0.5 group-hover/tk:text-foreground',
            isSelected ? 'block' : 'hidden'
          )}
        />}

      </div>
    )
  }

  return (
    <div className="overflow-auto scrollbar-thin pt-2" style={maxHeight ? { maxHeight } : undefined}>
      {/* Needs you: waiting for input, done but unseen, or errored */}
      {continueItems.length > 0 && (
        <div className="pb-1">
          {renderSectionHeader(t('Needs you'), continueItems.length, 'ready')}
          {continueItems.map(renderItem)}
        </div>
      )}

      {continueItems.length > 0 && (runningItems.length > 0 || pinnedIdleItems.length > 0) && (
        <div className="mx-4 my-3 border-t border-border/30" />
      )}

      {/* Running: actively generating (conversations) or running/queued (apps) */}
      {runningItems.length > 0 && (
        <div className="pb-1">
          {renderSectionHeader(t('Running'), runningItems.length, 'running')}
          {runningItems.map(renderItem)}
        </div>
      )}

      {runningItems.length > 0 && pinnedIdleItems.length > 0 && (
        <div className="mx-4 my-3 border-t border-border/30" />
      )}

      {/* Pinned idle items */}
      {pinnedIdleItems.length > 0 && (
        <div className="pb-1">
          {renderSectionHeader(t('Pinned'), pinnedIdleItems.length, 'idle')}
          {pinnedIdleItems.map(renderItem)}
        </div>
      )}
    </div>
  )
}
