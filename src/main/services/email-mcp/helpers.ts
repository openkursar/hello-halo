/**
 * Email MCP — Shared helpers for tool handlers.
 */

import { z } from 'zod'
import { MailboxChoiceError } from './mailboxes'

/**
 * Build a standard MCP tool text result.
 * Same pattern as report-tool.ts and notify-tool.ts.
 */
export function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  }
}

/** A failed call: a mailbox refusal reads as it is, anything else after what was being done. */
export function failureResult(action: string, err: unknown) {
  if (err instanceof MailboxChoiceError) return textResult(err.message, true)
  return textResult(`${action}: ${err instanceof Error ? err.message : String(err)}`, true)
}

/** The same parameter on every call that is not about one message. */
export const accountParam = () => z.string().optional().describe(
  'Address of the mailbox to use. Needed only when more than one mailbox is set up; a call without it then lists them.'
)

export const messageIdParam = (what: string) => z.string().describe(
  `ID of the ${what}, exactly as email_list or email_search returned it. It already names the mailbox and folder.`
)
