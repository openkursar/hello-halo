/**
 * email_forward — Forward an existing email to new recipients.
 */

import { z } from 'zod'
import { tool } from '../../agent/resolved-sdk'
import type { Mailboxes } from '../mailboxes'
import { failureResult, messageIdParam, textResult } from '../helpers'

export function createEmailForwardTool(mail: Mailboxes) {
  return tool(
    'email_forward',
    'Forward an existing email to new recipients. The original email content and attachments are included.\n\n' +
    'IMPORTANT: This is a destructive action — the forwarded email will be sent immediately.\n' +
    'It is sent from the mailbox the original email is in.\n' +
    'Optionally prepend your own message before the forwarded content.\n\n' +
    'Example: { "email_id": "<id from email_list>", "to": "colleague@example.com", "body": "FYI — see below." }',
    {
      email_id: messageIdParam('email to forward'),
      to: z.string().describe(
        'Recipient(s) to forward to. Multiple addresses separated by commas.'
      ),
      body: z.string().default('').describe(
        'Optional message to prepend before the forwarded content.'
      ),
      cc: z.string().optional().describe(
        'CC recipients.'
      ),
    },
    async (input) => {
      try {
        const { mailbox, ref } = await mail.locate(input.email_id)
        const raw = await mailbox.imap.getRawMessage(ref)
        const { simpleParser } = await import('mailparser')
        const parsed = await simpleParser(raw.source)

        const originalSubject = raw.envelope?.subject || ''
        const subject = originalSubject.startsWith('Fwd:')
          ? originalSubject
          : `Fwd: ${originalSubject}`

        // Build forwarded body with original headers
        const originalFrom = raw.envelope?.from?.[0]
        const fromStr = originalFrom
          ? (originalFrom.name ? `${originalFrom.name} <${originalFrom.address}>` : originalFrom.address)
          : 'Unknown'
        const originalTo = raw.envelope?.to?.map((a: any) =>
          a.name ? `${a.name} <${a.address}>` : a.address
        ).join(', ') || ''
        const originalDate = raw.envelope?.date ? new Date(raw.envelope.date).toLocaleString() : ''

        let forwardHtml = ''
        if (parsed.html) {
          forwardHtml =
            `<p><strong>---------- Forwarded message ----------</strong></p>` +
            `<p><strong>From:</strong> ${escapeHtml(fromStr)}<br>` +
            `<strong>Date:</strong> ${escapeHtml(originalDate)}<br>` +
            `<strong>Subject:</strong> ${escapeHtml(originalSubject)}<br>` +
            `<strong>To:</strong> ${escapeHtml(originalTo)}</p>` +
            parsed.html
        }

        // Include original attachments
        const originalAttachments = (parsed.attachments || []).map((att: any) => ({
          filename: att.filename || 'unnamed',
          content: att.content,
          contentType: att.contentType || 'application/octet-stream',
        }))

        const result = await mailbox.smtp.forward({
          to: input.to,
          subject,
          body: input.body || '',
          cc: input.cc,
          originalHtml: forwardHtml || undefined,
          originalAttachments: originalAttachments.length > 0 ? originalAttachments : undefined,
        })

        return textResult(JSON.stringify({
          success: true,
          sent_from: mailbox.account.address,
          forwarded_to: result.sentTo,
          original_subject: subject,
          message_id: result.messageId,
        }, null, 2))
      } catch (err) {
        return failureResult('Failed to forward email', err)
      }
    }
  )
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}
