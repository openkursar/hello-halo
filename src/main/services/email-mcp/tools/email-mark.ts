/**
 * email_mark — Mark emails as read, unread, flagged, or unflagged.
 */

import { z } from 'zod'
import { tool } from '../../agent/resolved-sdk'
import type { Mailboxes } from '../mailboxes'
import { failureResult, textResult } from '../helpers'

export function createEmailMarkTool(mail: Mailboxes) {
  return tool(
    'email_mark',
    'Mark emails as read, unread, flagged (starred), or unflagged. Supports batch operations on multiple emails.\n\n' +
    'Use this to manage email status — for example, marking processed emails as read, or flagging important ones.\n\n' +
    'Example: { "email_ids": ["<id from email_list>", "<another id>"], "action": "read" }',
    {
      email_ids: z.array(z.string()).min(1).max(100).describe(
        'IDs of the emails to update, exactly as email_list or email_search returned them.'
      ),
      action: z.enum(['read', 'unread', 'flag', 'unflag']).describe(
        'Action to perform: "read" marks as read, "unread" marks as unread, "flag" stars the email, "unflag" removes the star.'
      ),
    },
    async (input) => {
      try {
        let count = 0
        for (const { mailbox, folder, uids } of await mail.locateMany(input.email_ids)) {
          count += await mailbox.imap.markEmail(folder, uids, input.action)
        }
        return textResult(JSON.stringify({
          success: true,
          updated_count: count,
          action: input.action,
        }, null, 2))
      } catch (err) {
        return failureResult('Failed to mark email', err)
      }
    }
  )
}
