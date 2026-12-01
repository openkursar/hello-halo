/**
 * email_delete — Delete an email (move to Trash or permanently delete).
 */

import { z } from 'zod'
import { tool } from '../../agent/resolved-sdk'
import type { Mailboxes } from '../mailboxes'
import { failureResult, textResult } from '../helpers'

export function createEmailDeleteTool(mail: Mailboxes) {
  return tool(
    'email_delete',
    'Delete emails. By default moves them to Trash (recoverable). Set permanent=true to permanently delete (cannot be recovered).\n\n' +
    'Example: { "email_ids": ["<id from email_list>"], "permanent": false }',
    {
      email_ids: z.array(z.string()).min(1).max(100).describe(
        'IDs of the emails to delete, exactly as email_list or email_search returned them.'
      ),
      permanent: z.boolean().default(false).describe(
        'If true, permanently delete (EXPUNGE — cannot be recovered). If false (default), move to Trash.'
      ),
    },
    async (input) => {
      try {
        let count = 0
        for (const { mailbox, folder, uids } of await mail.locateMany(input.email_ids)) {
          count += await mailbox.imap.deleteEmail(folder, uids, input.permanent)
        }
        return textResult(JSON.stringify({
          success: true,
          deleted_count: count,
          permanent: input.permanent,
        }, null, 2))
      } catch (err) {
        return failureResult('Failed to delete email', err)
      }
    }
  )
}
