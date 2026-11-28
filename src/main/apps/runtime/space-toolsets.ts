/**
 * apps/runtime -- Email and notifications in a space conversation
 *
 * A digital human gets these through its own switches (app-chat.ts,
 * execute.ts). A space conversation is always its owner's own, so they come
 * with it as capabilities the engine loads on demand, built by the same code.
 * Registered from here so the toolset broker keeps depending downward.
 */

import { getConfig } from '../../foundation/config.service'
import { markMcpServerSettings } from '../../services/agent'
import { registerToolset } from '../../services/agent/toolsets/registry'
import { createEmailMcpServer } from '../../services/email-mcp'
import { getEnabledChannels } from '../../services/notify-channels'
import { calendarOfferedNow, mailAccountSource, offersMailbox } from './mail-accounts'
import { createChannelNotifyServer } from './notify-tool'

export function registerSpaceChatToolsets(): void {
  // Offered once the person has a mailbox, or the build brings one with its
  // sign-in, so nobody else carries the tool definitions. A mailbox set up
  // while a conversation is open changes the offered set, and the next turn
  // picks it up. The mailboxes themselves are read on each call.
  registerToolset({
    id: 'halo-email',
    contextManaged: true,
    displayName: 'Email',
    summary: 'Read, search and send email, and manage calendar events, with the user\'s mailboxes.',
    usageGuide: '',
    isAvailable: () => {
      try {
        return offersMailbox()
      } catch {
        return false
      }
    },
    createServer: () => {
      const scope = { organization: true }
      const calendar = calendarOfferedNow(scope)
      // A calendar that appears or goes later rebuilds the session at the next turn.
      return markMcpServerSettings(createEmailMcpServer(mailAccountSource(scope), { calendar }), { calendar })
    },
  })

  registerToolset({
    id: 'halo-notify',
    contextManaged: true,
    displayName: 'Notifications',
    summary: 'Send the user a notification through a configured channel such as email, WeCom or a webhook.',
    usageGuide: '',
    isAvailable: () => {
      try {
        return getEnabledChannels(getConfig().notificationChannels).length > 0
      } catch {
        return false
      }
    },
    createServer: (scope) => createChannelNotifyServer(scope.conversationId),
  })
}
