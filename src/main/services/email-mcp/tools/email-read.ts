/**
 * email_read — Read the full content of a specific email.
 */

import { z } from 'zod'
import { tool } from '../../agent/resolved-sdk'
import type { Mailboxes } from '../mailboxes'
import { failureResult, messageIdParam, textResult } from '../helpers'

export function createEmailReadTool(mail: Mailboxes) {
  return tool(
    'email_read',
    'Read the full content of a specific email by its ID. Returns the complete email body, headers, and attachment list.\n\n' +
    'Use this after email_list or email_search to read a specific message.\n' +
    'The email_id comes from the "id" field in email_list/email_search results.\n\n' +
    'Tip: Use format="text" for plain text (default), "html" for rich content, "full" for both.',
    {
      email_id: messageIdParam('email'),
      format: z.enum(['text', 'html', 'full']).default('text').describe(
        'Response format: "text" = plain text body, "html" = HTML body, "full" = both.'
      ),
      max_body_length: z.number().int().min(0).default(5000).describe(
        'Maximum characters of body text to return. Set to 0 for unlimited. Default: 5000.'
      ),
    },
    async (input) => {
      try {
        const { mailbox, ref } = await mail.locate(input.email_id)
        const detail = await mailbox.imap.readEmail(ref, input.format, input.max_body_length)
        return textResult(JSON.stringify({ account: mailbox.account.address, ...detail }, null, 2))
      } catch (err) {
        return failureResult('Failed to read email', err)
      }
    }
  )
}
