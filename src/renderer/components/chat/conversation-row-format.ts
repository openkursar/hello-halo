/**
 * How a conversation row reads, shared by every list of conversations (the
 * sidebar and the mobile history sheet) so the same conversation never shows
 * two different labels or times.
 */

import type { AppChatConversationRow } from '../../hooks/useAppChatConversationRows'
import type { NativeTeamTask } from '../../hooks/useTeamConversationRows'
import type { TaskStatus } from '../../types'
import { teamTaskStateKey, type TeamTaskStateKey } from '../../../shared/apps/team-task-state'

export interface RowHoverCard {
  label: string; note?: string; checks?: string; time?: string; status?: TaskStatus
  /** A team task that is over: done, or ended by a person. Told whether or not it has been seen, as its team's list tells it. */
  outcome?: { ended: boolean; label: string }
  /** A task of the person's handled in another space: where, and what opening it does. */
  elsewhere?: { where: string; hint: string }
}

/** Words for a row's status dot, for places where the colour alone is not enough. */
export function taskStatusLabel(status: TaskStatus, t: (s: string) => string): string | undefined {
  switch (status) {
    case 'generating': return t('Working')
    case 'waiting': return t('Needs you')
    case 'completed-unseen': return t('Done')
    case 'error': return t('Failed')
    case 'stalled': return t('Stopped partway')
    case 'waiting-others': return t('Waiting for someone')
    default: return undefined
  }
}

/**
 * Conversation timestamp: clock time for today, weekday-less date beyond it.
 * Kept narrower than `formatTimeAgo` because it has to fit beside a title in a
 * 140–360px sidebar without truncating it. The hover card reuses it so the same
 * conversation never shows two different times.
 */
export function formatRowTime(timestamp: string | number, t: (s: string) => string): string {
  const d = new Date(timestamp)
  const ms = d.getTime()
  if (!ms) return ''
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  }
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (d.toDateString() === yesterday.toDateString()) return t('Yesterday')
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' })
  }
  return d.toLocaleDateString(undefined, { year: '2-digit', month: 'numeric', day: 'numeric' })
}


/** Provenance (`note`) appears only for tasks someone else started. */
/**
 * Where a task listed here through the person's digital humans in another
 * space is handled, in words: the space it opens in and who took part there.
 * Undefined for a task of this space. `spaceName` resolves a local space's name.
 */
export function teamTaskElsewhere(task: NativeTeamTask, t: (s: string, opts?: Record<string, unknown>) => string, spaceName: (spaceId: string) => string | undefined): RowHoverCard['elsewhere'] {
  const first = task.elsewhere?.[0]
  if (!first) return undefined
  const names = [...new Set(task.elsewhere!.filter(entry => entry.spaceId === first.spaceId).map(entry => entry.appName))].join(', ')
  const space = spaceName(first.spaceId)
  return {
    where: space ? t('{{names}} took part · in the {{space}} workspace', { names, space }) : t('{{names}} took part · in another workspace', { names }),
    hint: t('Opening it switches to that workspace'),
  }
}

/** The dot each unsettled team task state is drawn with, the same one its homepage row shows. */
const TEAM_STATE_DOT: Partial<Record<TeamTaskStateKey, TaskStatus>> = {
  error: 'error', waiting_user: 'waiting', stalled: 'stalled', waiting_member: 'waiting-others', running: 'generating',
}

/**
 * A team task's card always names where it stands, in its team list's words: the
 * row's dot goes out once finished work has been seen, the card does not.
 */
export function teamTaskHoverCard(task: NativeTeamTask, t: (s: string, opts?: Record<string, unknown>) => string, status?: TaskStatus, elsewhere?: RowHoverCard['elsewhere']): RowHoverCard {
  const key = teamTaskStateKey(task)
  const ended = !!task.endedManually
  const outcome = key === 'done'
    ? { ended, label: !ended ? t('Completed') : task.endedByMe ? t('Ended by me') : task.endedBy ? t('Ended by {{name}}', { name: task.endedBy }) : t('Ended manually') }
    : undefined
  return {
    ...(elsewhere ? { elsewhere } : {}),
    label: task.label || t('New task'),
    note: task.startedBy ? t('Started by {{name}}', { name: task.startedBy }) : undefined,
    ...(task.checkCount ? { checks: t('Periodic checks: {{n}}', { n: task.checkCount }) } : {}),
    time: formatRowTime(task.lastActivityAt, t),
    ...(outcome ? { outcome } : {}),
    // The row's own reading where it has one (it may know more than this task's fields); else the task's.
    status: outcome || (key === 'stalled' && task.recoveredFailureIds?.length) ? undefined : status && status !== 'idle' && status !== 'completed-unseen' ? status : TEAM_STATE_DOT[key],
  }
}

/**
 * Same shape as conversation.service.ts's generateTitle() ("Chat M-D H:MM"),
 * so a fresh digital-human session reads like a fresh regular conversation
 * instead of the more generic, slightly misleading "New chat". Computed here
 * rather than persisted server-side: local-session displayName is left empty
 * on purpose so the renderer can localize this fallback (see
 * im-session-registry.ts's createLocalSession doc comment).
 */
function formatDefaultChatTitle(timestamp: number, t: (s: string, opts?: Record<string, unknown>) => string): string {
  const d = new Date(timestamp)
  const minute = d.getMinutes().toString().padStart(2, '0')
  return t('Chat {{date}}', { date: `${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${minute}` })
}

/**
 * What distinguishes one session of the same digital human from another.
 * Inside its own section the digital human's name/avatar is already on the
 * sub-header, so a row shows only this; the collapsed rail has no header at
 * all and pairs it with the owner's name instead.
 */
export function appChatSessionLabel(row: AppChatConversationRow, t: (s: string, opts?: Record<string, unknown>) => string): string {
  // A default row's displayName is the digital human's own name, already on its header.
  const name = row.customName || row.title || (row.isDefault ? '' : row.displayName.trim())
  // Untitled until a message names it (or kept from before titles were kept):
  // the latest message stands in, then the date.
  return name || row.lastMessage || formatDefaultChatTitle(row.updatedAt, t)
}

