/**
 * Where a transcript says when: a time above the message that starts a new
 * stretch of conversation, not under every message.
 *
 * Decided from a message and the row drawn before it, never from which rows
 * happen to be mounted, so paging in older history or retiring far rows never
 * moves a label.
 */

import type { Message } from '../../../types'

/** A pause this long between two rows starts a new stretch. */
export const TIME_LABEL_GAP_MS = 30 * 60_000

type Stamped = Pick<Message, 'role' | 'timestamp' | 'source'>

/** A legacy connection notice is stored but never drawn. */
function isDrawn(message: Stamped): boolean {
  return message.source !== 'environment-notice'
}

/** The nearest row before `index` that is drawn: what the reader sees right above it. */
export function previousDrawn<T extends Stamped>(rows: readonly T[], index: number): T | undefined {
  for (let at = index - 1; at >= 0; at--) if (isDrawn(rows[at])) return rows[at]
  return undefined
}

/**
 * Whether a time is drawn above `message`: it is the first row, a new calendar
 * day begins, or the conversation paused for `TIME_LABEL_GAP_MS`. A reply right
 * after the message it answers never gets one, however long the turn ran: the
 * question already says when it was asked. A message sent on its own (a push)
 * answers nothing, so it is judged like any other.
 */
export function showsTimeLabel(message: Stamped, previous: Stamped | undefined): boolean {
  const at = Date.parse(message.timestamp)
  // A time above a row that is not drawn would stand alone.
  if (Number.isNaN(at) || !isDrawn(message)) return false
  if (!previous) return true
  if (message.role === 'assistant' && message.source !== 'push' && previous.role === 'user') return false
  const before = Date.parse(previous.timestamp)
  if (Number.isNaN(before)) return true
  return new Date(at).toDateString() !== new Date(before).toDateString() || at - before >= TIME_LABEL_GAP_MS
}
