/**
 * email_folders — List all available mailbox folders.
 */

import { tool } from '../../agent/resolved-sdk'
import type { Mailboxes } from '../mailboxes'
import { accountParam, failureResult, textResult } from '../helpers'

export function createEmailFoldersTool(mail: Mailboxes) {
  return tool(
    'email_folders',
    'List all available mailbox folders. Returns both system folders (Inbox, Sent, Drafts, Trash) and user-created folders.\n\n' +
    'Use this to discover what folders exist before moving emails or searching in specific folders.\n' +
    'Each folder shows its display name, type (system/custom), and message/unread counts.',
    {
      account: accountParam(),
    },
    async (input) => {
      try {
        const { account, imap } = await mail.select(input.account)
        const folders = await imap.listFolders()
        return textResult(JSON.stringify({ account: account.address, folders }, null, 2))
      } catch (err) {
        return failureResult('Failed to list folders', err)
      }
    }
  )
}
