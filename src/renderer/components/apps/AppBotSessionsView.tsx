/**
 * AppBotSessionsView
 *
 * Session browser for one bound bot instance: a conversation list on the left,
 * the selected conversation's read-only transcript on the right — the same
 * list-left/content-right convention as the main conversation board
 * (ConversationList + ChatView), scoped to one bot instead of one space.
 *
 * This is the only place a bot's sessions render as a list; the Overview
 * card and Settings' Bot Access section both link here rather than expanding
 * the list inline, because a bot can accumulate far more contacts than either
 * surface has room for.
 */

import { memo, useState, useCallback, useLayoutEffect, useRef } from 'react'
import { ChevronLeft, MessageSquare } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { AppContactsList } from './AppContactsList'
import { ImSessionDetailView } from './ImSessionDetailView'
import { ImNameResolutionBanner } from './ImNameResolutionBanner'
import type { ImSessionRecord } from '../../../shared/types/im-channel'

const ContactsList = memo(AppContactsList)
const SessionDetail = memo(ImSessionDetailView)
const NameResolutionBanner = memo(ImNameResolutionBanner)

interface AppBotSessionsViewProps {
  appId: string
  spaceId: string
  /** Scopes the left pane to this bot's contacts only. */
  instanceId: string
}

function sessionKey(session: ImSessionRecord): string {
  return `${session.appId}:${session.channel}:${session.chatId}`
}

export function AppBotSessionsView({ appId, spaceId, instanceId }: AppBotSessionsViewProps) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState<ImSessionRecord | null>(null)
  // The desktop default selection must not open a transcript on narrow screens.
  const [reading, setReading] = useState(false)
  const didAutoSelect = useRef(false)
  const handleSessionsChange = useCallback((sessions: ImSessionRecord[]) => {
    if (didAutoSelect.current || sessions.length === 0) return
    didAutoSelect.current = true
    setSelected(sessions[0])
  }, [])

  const returnRow = useRef<HTMLElement | null>(null)
  const handleSelect = useCallback((session: ImSessionRecord, row: HTMLElement) => {
    returnRow.current = row
    setSelected(session)
    setReading(true)
  }, [])

  useLayoutEffect(() => {
    if (reading) return
    returnRow.current?.focus({ preventScroll: true })
    returnRow.current = null
  }, [reading])

  return (
    <div className="flex flex-col h-full min-h-0">
      <NameResolutionBanner appId={appId} instanceId={instanceId} />
      <div className="flex flex-1 min-h-0">
        <div className={`${reading ? 'hidden' : 'block'} w-full overflow-y-auto px-3 py-3 sm:block sm:w-72 sm:flex-shrink-0 sm:border-r sm:border-border-faint`}>
          <ContactsList
            appId={appId}
            instanceId={instanceId}
            selectedKey={selected ? sessionKey(selected) : null}
            onSelect={handleSelect}
            onSessionsChange={handleSessionsChange}
          />
        </div>
        <div className={`${reading ? 'flex' : 'hidden'} min-w-0 flex-1 flex-col sm:flex`}>
          <button
            type="button"
            onClick={event => {
              if (event.detail !== 0) returnRow.current = null
              setReading(false)
            }}
            className="flex min-h-9 flex-shrink-0 items-center gap-1 border-b border-border-faint px-3 text-xs text-muted-foreground hover:text-foreground sm:hidden"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            {t('Back')}
          </button>
          <div className="min-h-0 flex-1">
            {selected ? (
              // Remount on contact changes so messages never carry over.
              <SessionDetail key={sessionKey(selected)} appId={appId} spaceId={spaceId} session={selected} />
            ) : (
              <div className="h-full flex flex-col items-center justify-center gap-2 text-muted-foreground">
                <MessageSquare className="w-6 h-6 opacity-30" />
                <p className="text-sm">{t('Select a conversation')}</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
