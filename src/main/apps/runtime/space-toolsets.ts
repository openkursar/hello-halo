/**
 * apps/runtime -- Email and notifications in a space conversation
 *
 * A digital human gets these through its own switches (app-chat.ts,
 * execute.ts). A space conversation is always its owner's own, so they come
 * with it as capabilities the engine loads on demand, built by the same code.
 * Registered from here so the toolset broker keeps depending downward.
 */

import { getConfig } from '../../foundation/config.service'
import { registerToolset } from '../../services/agent/toolsets/registry'
import { createEmailMcpServer } from '../../services/email-mcp'
import { getEnabledChannels } from '../../services/notify-channels'
import { mailAccountSource } from './mail-accounts'
import { createChannelNotifyServer } from './notify-tool'

export function registerSpaceChatToolsets(): void {
  // Always offered: the mailboxes are read on each call, so one set up or
  // signed in to later works in a conversation already open, and a call made
  // with none says how to add one.
  registerToolset({
    id: 'halo-email',
    contextManaged: true,
    displayName: 'Email',
    summary: 'Read, search and send email, and manage calendar events, with the user\'s mailboxes.',
    usageGuide: '',
    isAvailable: () => true,
    createServer: () => createEmailMcpServer(mailAccountSource({ organization: true })),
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
