/**
 * email_move — Move an email from one folder to another.
 */

import { z } from 'zod'
import { tool } from '../../agent/resolved-sdk'
import type { Mailboxes } from '../mailboxes'
import { failureResult, messageIdParam, textResult } from '../helpers'

export function createEmailMoveTool(mail: Mailboxes) {
  return tool(
    'email_move',
    'Move an email to another folder of the same mailbox. Use this to organize emails — for example, moving to a project folder or to trash.\n\n' +
    'Use friendly folder names: "Trash", "Junk", "Drafts", "Sent", or any custom folder name.\n' +
    'Use email_folders to discover available folders.\n\n' +
    'Example: { "email_id": "<id from email_list>", "to_folder": "Trash" }',
    {
      email_id: messageIdParam('email to move'),
      to_folder: z.string().describe(
        'Destination folder. Use friendly names: "Trash", "Junk", "Drafts", "Sent", or any custom folder name.'
      ),
    },
    async (input) => {
      try {
        const { mailbox, ref } = await mail.locate(input.email_id)
        await mailbox.imap.moveEmail(ref, input.to_folder)
        return textResult(JSON.stringify({
          success: true,
          account: mailbox.account.address,
          moved_from: ref.folder,
          moved_to: input.to_folder,
        }, null, 2))
      } catch (err) {
        return failureResult('Failed to move email', err)
      }
    }
  )
}
