/**
 * How far an AI review has got, derived from its conversation: the live turn,
 * the stored transcript and — for a team review — the collaboration it ran.
 * Pure; `hooks/useReviewProgress` feeds it from the stores.
 *
 * A review is the conversation's task message and what follows it up to the
 * next message the user typed there: a user who keeps talking in the review
 * conversation afterwards does not replace its report.
 */

import { hasReviewReport } from '../../shared/code-review-report'
import type { CollabSummary } from '../../shared/apps/team-types'
import type { GitReviewRecord } from '../../shared/types/git'
import type { ReviewUsage } from '../../shared/types/usage'
import type { Message } from '../types'
import type { ThoughtActivity, TodoItem } from './thought-activity'

export type ReviewProgressStatus = 'loading' | 'running' | 'done' | 'error' | 'stopped' | 'incomplete' | 'missing'

export interface ReviewMember {
  name: string
  role?: string
  state: 'working' | 'idle' | 'waiting' | 'done' | 'failed'
}

export interface ReviewProgress {
  status: ReviewProgressStatus
  startedAt: number | null
  usage: ReviewUsage | null
  retryUsage?: () => void
  /** The reviewer's latest todo list. */
  todos: TodoItem[] | null
  /** What the reviewer is doing right now, as an i18n key; only while a turn runs. */
  activity: ThoughtActivity | null
  /** The review's last reply, once it is done. */
  report: { messageId: string; content: string } | null
  conversationTitle: string | null
  /** Team reviews only, from the collaboration's own data; null when not known. */
  members: ReviewMember[] | null
  error: string | null
}

export const EMPTY_REVIEW_PROGRESS: ReviewProgress = Object.freeze({
  status: 'loading',
  startedAt: null,
  usage: null,
  todos: null,
  activity: null,
  report: null,
  conversationTitle: null,
  members: null,
  error: null,
}) as ReviewProgress

/** Messages a review's task message can be preceded by; a review is its conversation's first message. */
const TASK_SEARCH_LIMIT = 5

/**
 * Where the review's own messages are: [start, end) from its task message to
 * the next ordinary user message. Null when no task message is found.
 */
export function reviewSpan(messages: readonly Message[]): { start: number; end: number } | null {
  const limit = Math.min(messages.length, TASK_SEARCH_LIMIT)
  let start = -1
  for (let i = 0; i < limit; i++) {
    if (messages[i].role === 'user' && messages[i].metadata?.task) { start = i; break }
  }
  if (start < 0) return null
  let end = start + 1
  while (end < messages.length && !(messages[end].role === 'user' && !messages[end].source)) end++
  return { start, end }
}

export interface ReviewConversationView {
  title: string
  messages: readonly Message[]
}

export interface ReviewProgressInput {
  record: GitReviewRecord
  /** Why the conversation could not be read, when it could not. */
  loadError: string | null
  conversation: ReviewConversationView | null
  isGenerating: boolean
  sessionError: string | null
  sessionErrorType: string | null
  /** Latest todo list among the running (or just finished) turn's steps. */
  liveTodos: TodoItem[] | null
  liveActivity: ThoughtActivity | null
  /** Todo list of an earlier turn, when its steps were read. */
  earlierTodos: TodoItem[] | null
  /** Team reviews: the collaboration; null when there is none, undefined until read. */
  collab: CollabSummary | null | undefined
}

function memberState(status: CollabSummary['members'][number]['status']): ReviewMember['state'] {
  switch (status) {
    case 'working': return 'working'
    case 'waiting_user': return 'waiting'
    case 'error': return 'failed'
    case 'idle': return 'idle'
  }
}

export function deriveReviewProgress(input: ReviewProgressInput): ReviewProgress {
  const { record, conversation } = input
  if (input.loadError) {
    return { ...EMPTY_REVIEW_PROGRESS, status: 'missing', startedAt: record.startedAt, error: input.loadError }
  }
  if (!conversation) return { ...EMPTY_REVIEW_PROGRESS, startedAt: record.startedAt }

  const span = reviewSpan(conversation.messages) ?? { start: 0, end: conversation.messages.length }
  let lastReply: Message | undefined
  for (let i = span.end - 1; i >= span.start; i--) {
    if (conversation.messages[i].role === 'assistant') { lastReply = conversation.messages[i]; break }
  }

  const team = record.variant === 'team'
  const collab = team ? input.collab : null
  const members = collab
    ? collab.members.map((m): ReviewMember => ({ name: m.memberName, role: m.role || undefined, state: memberState(m.status) }))
    : null

  const base: ReviewProgress = {
    ...EMPTY_REVIEW_PROGRESS,
    startedAt: record.startedAt,
    todos: input.liveTodos ?? input.earlierTodos,
    conversationTitle: conversation.title,
    members,
  }
  const ended = (status: ReviewProgressStatus, extra: Partial<ReviewProgress> = {}): ReviewProgress => {
    return { ...base, status, ...extra }
  }

  const historical = span.end < conversation.messages.length
  if (!historical && input.isGenerating) {
    return { ...base, status: 'running', activity: input.liveActivity }
  }
  if (!historical && input.sessionErrorType === 'interrupted') return ended('stopped')
  if (!historical && input.sessionError) return ended('error', { error: input.sessionError })
  if (!historical && collab?.stopped) return ended('stopped')
  if (lastReply?.error) {
    return lastReply.error === 'Stopped by user.' ? ended('stopped') : ended('error', { error: lastReply.error })
  }
  if (team && collab === undefined) return { ...base, status: 'loading' }
  const membersWorking = members?.some(member => member.state === 'working' || member.state === 'waiting')
  if (!historical && membersWorking) return { ...base, status: 'running' }
  // The task is recorded before its first turn starts.
  if (!lastReply) return { ...base, status: historical ? 'incomplete' : 'running' }
  if (!lastReply.content.trim()) return ended('stopped')
  const task = conversation.messages[span.start]?.metadata?.task
  const language = task?.type === 'code-review' ? task.language : 'en'
  if (!historical && members?.some(member => member.state === 'failed')) return ended('incomplete')
  if (!hasReviewReport(lastReply.content, language)) return ended('incomplete')
  return ended('done', {
    report: { messageId: lastReply.id, content: lastReply.content },
    members: members?.map(member => member.state === 'idle' ? { ...member, state: 'done' } : member) ?? null,
  })
}
