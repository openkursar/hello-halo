/**
 * Where other conversations' deliveries came from, resolved against the live
 * conversation list: a rename shows the current name, and a source that is
 * gone (deleted, or its digital human uninstalled) can no longer be opened.
 */

import { useMemo } from 'react'
import type { ConversationMeta, Message } from '../../../types'
import { useChatStore } from '../../../stores/chat.store'
import { useAppsStore } from '../../../stores/apps.store'
import { nativeChatAppId, parseRunSenderKey } from '../../../../shared/apps/im-keys'
import { navigateToAppChat, navigateToConversation } from '../../../utils/conversation-navigation'
import { readProvenance } from './message-source'

export interface CrossConversationSource {
  /** The source's current title, or the snapshot taken at delivery once it is gone. */
  title: string
  /** One line the sending AI wrote about the message. */
  summary: string
  /** A scheduled run's one-way notice: nothing to open, nothing to reply to. */
  fromRun: boolean
  /** Opens the source; absent for a run or a source that is gone. */
  open?: () => void
}

const NO_SOURCES: ReadonlyMap<string, CrossConversationSource> = new Map()
const titleIndexes = new WeakMap<readonly ConversationMeta[], ReadonlyMap<string, string>>()

function titlesFor(conversations: readonly ConversationMeta[]) {
  let titles = titleIndexes.get(conversations)
  if (!titles) {
    titles = new Map(conversations.map(row => [row.id, row.title]))
    titleIndexes.set(conversations, titles)
  }
  return titles
}

/** The deliveries among `messages` from other conversations, by message id. */
export function useCrossConversationSources(messages: readonly Message[]): ReadonlyMap<string, CrossConversationSource> {
  const currentSpaceId = useChatStore(s => s.currentSpaceId)
  const apps = useAppsStore(s => s.apps)
  const hasSpaceSource = useMemo(() => messages.some(message => {
    const id = message.metadata?.fromConversationId
    return id && !nativeChatAppId(id) && parseRunSenderKey(id) === null
  }), [messages])
  const conversations = useChatStore(s => hasSpaceSource && currentSpaceId ? s.spaceStates.get(currentSpaceId)?.conversations : undefined)

  return useMemo(() => {
    const live = conversations && titlesFor(conversations)
    const sources = new Map<string, CrossConversationSource>()
    for (const message of messages) {
      const provenance = readProvenance(message)
      if (!provenance) continue
      const id = provenance.fromConversationId
      const fromRun = parseRunSenderKey(id) !== null
      const appId = nativeChatAppId(id)
      let title = provenance.fromConversationTitle
      let open: (() => void) | undefined
      if (appId) {
        const app = apps.find(a => a.id === appId)
        const spaceId = app && app.status !== 'uninstalled' ? app.spaceId : undefined
        if (spaceId) open = () => navigateToAppChat(spaceId, appId, id)
      } else if (!fromRun && live?.has(id)) {
        title = live.get(id)!
        if (currentSpaceId) open = () => navigateToConversation(currentSpaceId, id)
      }
      sources.set(message.id, { title, summary: provenance.summary, fromRun, ...(open ? { open } : {}) })
    }
    return sources.size ? sources : NO_SOURCES
  }, [messages, conversations, apps, currentSpaceId])
}
