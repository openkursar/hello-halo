import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { trackHome } from '../../services/home-telemetry'
import { useChatStore } from '../../stores/chat.store'
import { useSpaceStore } from '../../stores/space.store'

export function DeleteConversationAction({ conversationId, onDeleted }: { conversationId: string; onDeleted: () => void }) {
  const { t } = useTranslation()
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string>()

  function explain(reason?: string) {
    if (reason === 'CONVERSATION_RUNNING') setFailure(t('Stop the current task or wait for it to finish, then delete this conversation.'))
    else if (reason === 'CONVERSATION_BUSY') setFailure(t('This conversation is busy. Wait a moment, then try again.'))
    else setFailure(t('Could not delete this conversation. Please try again.'))
  }

  return <>
    <button
      disabled={pending}
      onClick={async event => {
        event.stopPropagation()
        const spaceId = useSpaceStore.getState().currentSpace?.id
        if (!spaceId) return explain()
        trackHome('home.conversation.action', { action: 'delete', kind: 'normal' })
        setPending(true)
        const deleted = await useChatStore.getState().deleteConversation(spaceId, conversationId, explain)
        setPending(false)
        if (deleted) onDeleted()
      }}
      className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10 disabled:opacity-50 transition-colors"
    >
      <Trash2 className="size-4 sm:size-3.5" />
      <span>{t('Delete')}</span>
    </button>
    {failure && <p role="alert" className="w-48 px-3 py-1.5 text-xs leading-relaxed text-foreground whitespace-normal break-words">{failure}</p>}
  </>
}
