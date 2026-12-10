/**
 * apps/runtime -- Email in a space conversation
 *
 * A digital human gets email through its own switch (app-chat.ts,
 * execute.ts). A space conversation gets it only in a build whose
 * organization sign-in brings a mailbox (`enterpriseIdentity.mail`); there it
 * is offered automatically and serves every mailbox the person has, built by
 * the same code. Other builds offer no email here. Registered from here so the
 * toolset broker keeps depending downward.
 *
 * Whether email brings the calendar tools is part of what an open
 * conversation's session is compared on at every turn
 * (toolsets/broker.ts automaticToolsetsKey), so a calendar set up meanwhile
 * arrives at that conversation's next turn. The settings behind that answer
 * are read again only after the settings file changed.
 */

import { statSync } from 'fs'
import { getConfig, getConfigPath } from '../../foundation/config.service'
import { getEnterpriseMailConfig } from '../../foundation/product-config'
import { registerToolset } from '../../services/agent/toolsets/registry'
import { createEmailMcpServer } from '../../services/email-mcp'
import { calendarOfferedNow, mailAccountSource, ownMailSettings, type OwnMailSettings } from './mail-accounts'

const SPACE_CHAT_MAIL = { organization: true }

let ownMail: { stamp: string; mail: OwnMailSettings } | undefined

/** The person's own email settings: a stat per call, a read only after the file changed. */
function ownMailFacts(): OwnMailSettings {
  const stat = statSync(getConfigPath(), { throwIfNoEntry: false })
  const stamp = stat ? `${stat.mtimeMs}:${stat.size}` : ''
  if (ownMail?.stamp !== stamp) ownMail = { stamp, mail: ownMailSettings(getConfig().notificationChannels) }
  return ownMail.mail
}

export function registerSpaceChatToolsets(): void {
  registerToolset({
    id: 'halo-email',
    contextManaged: true,
    displayName: 'Email',
    summary: 'Read, search and send email, and manage calendar events, with the user\'s mailboxes.',
    usageGuide: '',
    // The product configuration only: nothing is read per turn in a build without an organization mailbox.
    isAvailable: () => !!getEnterpriseMailConfig(),
    variant: () => (calendarOfferedNow(SPACE_CHAT_MAIL, ownMailFacts()) ? 'calendar' : ''),
    createServer: () => createEmailMcpServer(mailAccountSource(SPACE_CHAT_MAIL), {
      calendar: calendarOfferedNow(SPACE_CHAT_MAIL, ownMailFacts()),
    }),
  })
}
