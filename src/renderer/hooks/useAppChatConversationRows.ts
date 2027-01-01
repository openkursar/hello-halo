/**
 * Synthesizes "digital-human conversation" rows for the main conversation
 * board.
 *
 * Digital-human chats (app-chat:*) are never written into the space's
 * ConversationMeta[] index (see im-session-registry.ts's `native`/`local`
 * source docs) — their truth lives in per-app JSONL + the IM session
 * registry. This hook merges the app list with the registry's activity
 * summaries into a single view model so ConversationList can render them
 * alongside regular conversations without either storage system knowing
 * about the other.
 *
 * One row per conversation that actually exists — the app's legacy default
 * session once it has been used, plus every local session (each created
 * explicitly: a new conversation with the digital human, or turning to it by
 * Chat, the input's picker or "@" while it had no conversation).
 * A digital human with no conversations contributes no rows.
 */

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { acquireAppChatSessions, getAppChatSessions, isHaloChatRecord, subscribeAppChatSessions } from '../stores/app-chat-sessions'
import type { ConversationCategories } from '../../shared/types/conversation-categories'
import { useSpaceDigitalHumans } from './useSpaceDigitalHumans'
import { getCurrentLanguage } from '../i18n'
import { resolveSpecI18n } from '../utils/spec-i18n'
import { getAppChatConversationId } from '../api/_shared'
import { buildLocalSessionKey } from '../../shared/apps/im-keys'

export interface AppChatConversationRow {
  /** conversationId — native default ("app-chat:{appId}") or a 5-segment local key. */
  id: string
  appId: string
  /** The app's home space; null for a global digital human. */
  appSpaceId: string | null
  /** Resolved digital-human display name — used as the section header, never per-row. */
  digitalHumanName: string
  /** True for the app's single native default session. */
  isDefault: boolean
  /** Raw registry fields used to derive a per-row label (`conversation-row-format`). */
  customName?: string
  title?: string
  displayName: string
  lastMessage?: string
  /** Epoch ms; falls back to the app's last run / install time when never chatted. */
  updatedAt: number
  /** Absent (not just 0) when the registry has no record yet — safe-default distinction. */
  messageCount: number | undefined
  starred: boolean
  uninstalled: boolean
}

/**
 * Read all app-chat conversation rows in scope for a space. The records come
 * from one registry feed shared by every caller (`stores/app-chat-sessions`);
 * `enabled: false` keeps this caller from asking for fresh data or re-rendering
 * on it, for callers that only need rows some of the time.
 */
const noSubscription = () => () => {}

export function useAppChatConversationRows(spaceId: string | null, { enabled = true, states }: {
  enabled?: boolean
  states?: ConversationCategories['states']
} = {}): AppChatConversationRow[] {
  // Soft-deleted apps stay in: their past conversations remain listed (faded)
  // so reinstalling restores them instead of silently losing the history.
  const digitalHumans = useSpaceDigitalHumans(spaceId, { includeUninstalled: true })
  const sessions = useSyncExternalStore(enabled ? subscribeAppChatSessions : noSubscription, getAppChatSessions)

  useEffect(() => (enabled ? acquireAppChatSessions() : undefined), [enabled])

  return useMemo(() => {
    if (!spaceId) return []
    const locale = getCurrentLanguage()
    const pinned = (appId: string, id: string) => {
      const state = states?.[id]
      return state?.ref.kind === 'app' && state.ref.appId === appId && state.ref.conversationId === id && state.pinned
    }
    const rows: AppChatConversationRow[] = []

    for (const app of digitalHumans) {
      const { name } = resolveSpecI18n(app.spec, locale)
      const digitalHumanName = name || app.id
      const uninstalled = app.status === 'uninstalled'
      const fallbackUpdatedAt = app.lastRunAt ?? app.installedAt

      // Only when it actually holds a conversation: the record is written on
      // first send, so an untouched digital human would otherwise contribute
      // an empty placeholder row to a list that exists to show conversations.
      // Starting one is the input selector's job, not this list's.
      const defaultRecord = sessions.find(s => s.appId === app.id && s.source === 'native')
      const defaultConversationId = getAppChatConversationId(app.id)
      if (defaultRecord && isHaloChatRecord(defaultRecord)) {
        rows.push({
          id: defaultConversationId,
          appId: app.id,
          appSpaceId: app.spaceId ?? null,
          digitalHumanName,
          isDefault: true,
          customName: defaultRecord.customName,
          title: defaultRecord.title,
          displayName: digitalHumanName,
          lastMessage: defaultRecord.lastMessage,
          updatedAt: defaultRecord.lastActiveAt ?? fallbackUpdatedAt,
          messageCount: defaultRecord.messageCount,
          starred: pinned(app.id, defaultConversationId),
          uninstalled,
        })
      }

      const localSessions = sessions.filter(s => s.appId === app.id && s.source === 'local')
      for (const session of localSessions) {
        const conversationId = buildLocalSessionKey(app.id, session.chatId)
        rows.push({
          id: conversationId,
          appId: app.id,
          appSpaceId: app.spaceId ?? null,
          digitalHumanName,
          isDefault: false,
          customName: session.customName,
          title: session.title,
          displayName: session.displayName,
          lastMessage: session.lastMessage,
          updatedAt: session.lastActiveAt,
          messageCount: session.messageCount,
          starred: pinned(app.id, conversationId),
          uninstalled,
        })
      }
    }

    return rows
  }, [digitalHumans, sessions, states, spaceId])
}
