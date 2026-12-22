/**
 * Reminders a digital human sets for itself inside one of its conversations:
 * at the time given, the reminder comes back to that same conversation as a
 * new turn. Shared by the runtime that keeps them and the page that lists them.
 */

export const REMINDER_COUNT_BATCH = 200

/** Nonzero conversation counts for one digital human. */
export type ReminderCounts = Record<string, number>

export type ReminderSchedule =
  | { kind: 'once'; at: number }
  | { kind: 'every'; every: string }
  | { kind: 'cron'; cron: string }

/** Which of the digital human's conversations a reminder returns to. */
export interface ReminderConversation {
  kind: 'default' | 'local' | 'im' | 'http'
  /** The session's name where it has one; the default chat has none. */
  name?: string
}

export interface ConversationReminderView {
  id: string
  appId: string
  conversationId: string
  conversation: ReminderConversation
  /** What the digital human is to do when it comes due, in its own words. */
  message: string
  schedule: ReminderSchedule
  /** Next time it comes due; null when a one-off has already come due. */
  nextAt: number | null
  createdAt: number
  /** The IM sender who asked for it; absent in the owner's own chats. */
  setBy?: string
}

/**
 * How a reminder's coming-due opens its turn. The runtime writes it and the chat reads it
 * back, so a due reminder is drawn as the reminder it is rather than as something the
 * person said — including turns recorded before the chat could tell them apart.
 */
export const REMINDER_TURN_PREFIX = '[Reminder you set in this conversation'

const localMinute = String.raw`\d{4}-\d{2}-\d{2} \d{2}:\d{2}`
const legacyHeader = new RegExp(`^(?: at the request of .+)? on ${localMinute} · due ${localMinute}(?:, delivered late at ${localMinute})?(?:; it came due [0-9]+ more times? while this conversation was busy)?$`)

/** The reminder's own words when `content` is a reminder's turn; null for anything else. */
export function readReminderTurn(content: string): { message: string } | null {
  // An IM group turn carries its sender tag first.
  const text = content.replace(/^<msg-sender [^>]*\/>\n/, '')
  if (!text.startsWith(REMINDER_TURN_PREFIX)) return null
  const end = text.indexOf(']\n\n')
  if (end < 0 || !legacyHeader.test(text.slice(REMINDER_TURN_PREFIX.length, end))) return null
  const message = text.slice(end + 3).trim()
  return message ? { message } : null
}
