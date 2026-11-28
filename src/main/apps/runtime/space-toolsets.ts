/**
 * apps/runtime -- Email and notifications in a space conversation
 *
 * A digital human gets these through its own switches (app-chat.ts,
 * execute.ts). A space conversation is always its owner's own, so they come
 * with it as capabilities the engine loads on demand, built by the same code.
 * Registered from here so the toolset broker keeps depending downward.
 *
 * Whether each is offered, and whether email brings the calendar tools, is
 * part of what an open conversation's session is compared on at every turn
 * (toolsets/registry.ts automaticToolsetsKey), so a mailbox, calendar or
 * notification channel set up meanwhile arrives at that conversation's next
 * turn. Each turn therefore asks; the settings behind the answer are read
 * again only after the settings file changed.
 */

import { statSync } from 'fs'
import { getConfig, getConfigPath } from '../../foundation/config.service'
import { registerToolset } from '../../services/agent/toolsets/registry'
import { createEmailMcpServer } from '../../services/email-mcp'
import { getEnabledChannels } from '../../services/notify-channels'
import { calendarOfferedNow, mailAccountSource, offersMailbox, ownMailSettings, type OwnMailSettings } from './mail-accounts'
import { createChannelNotifyServer } from './notify-tool'

const SPACE_CHAT_MAIL = { organization: true }

interface SettingsFacts {
  stamp: string
  mail: OwnMailSettings
  notify: boolean
}

let facts: SettingsFacts | undefined

/** The settings facts these toolsets are offered by: a stat per call, a read only after the file changed. */
function settingsFacts(): SettingsFacts {
  const stat = statSync(getConfigPath(), { throwIfNoEntry: false })
  const stamp = stat ? `${stat.mtimeMs}:${stat.size}` : ''
  if (facts?.stamp !== stamp) {
    const channels = getConfig().notificationChannels
    facts = { stamp, mail: ownMailSettings(channels), notify: getEnabledChannels(channels).length > 0 }
  }
  return facts
}

export function registerSpaceChatToolsets(): void {
  // Offered once the person has a mailbox, or the build brings one with its
  // sign-in, so nobody else carries the tool definitions. The mailboxes
  // themselves are read on each call.
  registerToolset({
    id: 'halo-email',
    contextManaged: true,
    displayName: 'Email',
    summary: 'Read, search and send email, and manage calendar events, with the user\'s mailboxes.',
    usageGuide: '',
    isAvailable: () => {
      try {
        return offersMailbox(settingsFacts().mail)
      } catch {
        return false
      }
    },
    variant: () => (calendarOfferedNow(SPACE_CHAT_MAIL, settingsFacts().mail) ? 'calendar' : ''),
    createServer: () => createEmailMcpServer(mailAccountSource(SPACE_CHAT_MAIL), {
      calendar: calendarOfferedNow(SPACE_CHAT_MAIL, settingsFacts().mail),
    }),
  })

  registerToolset({
    id: 'halo-notify',
    contextManaged: true,
    displayName: 'Notifications',
    summary: 'Send the user a notification through a configured channel such as email, WeCom or a webhook.',
    usageGuide: '',
    isAvailable: () => {
      try {
        return settingsFacts().notify
      } catch {
        return false
      }
    },
    createServer: (scope) => createChannelNotifyServer(scope.conversationId),
  })
}
