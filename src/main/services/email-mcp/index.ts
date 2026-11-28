/**
 * Email MCP Server — Entry Point
 *
 * Creates an SDK MCP server providing email and calendar tools.
 * Uses the same pattern as report-tool.ts, notify-tool.ts, and web-search/mcp-server.ts.
 *
 * Architecture:
 * - IMAP (imapflow): receive, search, manage emails — one lazy connection per mailbox
 * - SMTP (nodemailer): send emails — stateless per-send, same as notify-channels/email.ts
 * - CalDAV (fetch): calendar operations — stateless HTTP per-request
 *
 * The mailboxes come from the caller on every tool call (see accounts.ts and
 * mailboxes.ts): the person's own settings, and any mailbox a sign-in brings.
 * A message id names its mailbox, so replies and forwards go out from the
 * mailbox the original is in.
 *
 * Lifecycle:
 * - Created when a session is built; the IMAP connections live as long as it
 */

import { createSdkMcpServer } from '../agent/resolved-sdk'
import type { EmailAccountSource } from './accounts'
import { Mailboxes } from './mailboxes'

// Tool factories
import { createEmailListTool } from './tools/email-list'
import { createEmailReadTool } from './tools/email-read'
import { createEmailSearchTool } from './tools/email-search'
import { createEmailSendTool } from './tools/email-send'
import { createEmailReplyTool } from './tools/email-reply'
import { createEmailForwardTool } from './tools/email-forward'
import { createEmailMoveTool } from './tools/email-move'
import { createEmailMarkTool } from './tools/email-mark'
import { createEmailDeleteTool } from './tools/email-delete'
import { createEmailFoldersTool } from './tools/email-folders'
import { createEmailAttachmentTool } from './tools/email-attachment'
import { createCalendarListTool } from './tools/calendar-list'
import { createCalendarCreateTool } from './tools/calendar-create'
import { createCalendarDeleteTool } from './tools/calendar-delete'

export {
  accountFromChannel,
  connectionRevision,
  sameAddress,
  type EmailAccount,
  type EmailAccountSource,
  type MailConnection,
} from './accounts'
export { verifyMailSignIn } from './imap-client'

type SdkMcpServer = ReturnType<typeof createSdkMcpServer>

/**
 * Create the Email MCP server.
 *
 * @param accounts - Lists the usable mailboxes each time a tool runs
 * @param opts.calendar - Some usable mailbox has a calendar; without one the calendar tools are left out
 * @param opts.refuseAttachment - Why a local file may not be attached, or null
 * @returns An SDK MCP server instance
 */
export function createEmailMcpServer(
  accounts: EmailAccountSource,
  opts: { calendar: boolean; refuseAttachment?: (filePath: string) => string | null }
): SdkMcpServer {
  const mail = new Mailboxes(accounts)
  return createSdkMcpServer({
    name: 'halo-email',
    version: '2.0.0',
    tools: [
      createEmailListTool(mail),
      createEmailReadTool(mail),
      createEmailSearchTool(mail),
      createEmailSendTool(mail, opts.refuseAttachment),
      createEmailReplyTool(mail),
      createEmailForwardTool(mail),
      createEmailMoveTool(mail),
      createEmailMarkTool(mail),
      createEmailDeleteTool(mail),
      createEmailFoldersTool(mail),
      createEmailAttachmentTool(mail),
      // A mailbox without a CalDAV URL beside one with it answers these with what to set up.
      ...(opts.calendar
        ? [createCalendarListTool(mail), createCalendarCreateTool(mail), createCalendarDeleteTool(mail)]
        : []),
    ],
  })
}
