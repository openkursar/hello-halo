import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Clock } from 'lucide-react'
import { api } from '../../api'
import { getServerUrl, isElectron, onServerUrlChange, onWsAuthenticated } from '../../api/transport'
import { useTranslation } from '../../i18n'
import type { Message } from '../../types'
import { createWaitingMessages, type TurnServesOther, type WaitingMessage } from './waiting-messages'
export type { TurnServesOther, WaitingMessage } from './waiting-messages'

const queue = createWaitingMessages(receive => api.onAppChatReceipt(receive), isElectron() ? undefined : {
  server: getServerUrl,
  onServerChange: onServerUrlChange,
  onAuthenticated: onWsAuthenticated,
  async lookup(keys) {
    const result = await api.remoteChatReceipts(keys)
    if (!result.success || !Array.isArray(result.data)) throw new Error('Chat receipts unavailable')
    return result.data
  },
})
const RECORD_SLACK_MS = 2000

/** Only older hosts without receipts need text matching with a clock-skew allowance. */
export function stillWaiting(waiting: readonly WaitingMessage[], messages: readonly Message[]): WaitingMessage[] {
  const left = messages.filter(message => message.role === 'user')
  return waiting.filter(item => {
    if (item.failed && !(item.unconfirmed && item.correlationId)) return true
    const index = left.findIndex(message => item.correlationId
      ? message.metadata?.correlationId === item.correlationId
      : (message.content ?? '').trim() === item.content.trim() && Date.parse(message.timestamp) >= item.at - RECORD_SLACK_MS)
    if (index < 0) return true
    left.splice(index, 1)
    return false
  })
}

/** An ordinary send can meet another caller's turn before the renderer hears it start. */
export function waitingPanelItems(waiting: WaitingMessage[], messages: readonly Message[], servesOther?: TurnServesOther) {
  if (servesOther || !waiting.length) return waiting
  return waiting.filter(item => !item.optimisticId || item.failed || !messages.some(message => message.id === item.optimisticId))
}

export function useWaitingAfterTurn({ appId, conversationId, messages, isGenerating, turnStartedAt, enabled }: {
  turnStartedAt?: number
  appId: string
  conversationId: string
  messages: readonly Message[]
  isGenerating: boolean
  enabled: boolean
}) {
  const subscribe = useCallback((notify: () => void) => queue.subscribe(conversationId, notify), [conversationId])
  const snapshot = () => queue.get(conversationId)
  const waiting = useSyncExternalStore(subscribe, snapshot, snapshot)
  const [turn, setTurn] = useState<{ conversationId: string; startedAt?: number; caller: TurnServesOther }>()
  const servesOther = enabled && isGenerating && turn?.conversationId === conversationId && turn.startedAt === turnStartedAt ? turn.caller : undefined
  const pending = useMemo(() => waiting.length ? stillWaiting(waiting, messages) : waiting, [waiting, messages])

  useEffect(() => {
    if (pending.length !== waiting.length && queue.get(conversationId) === waiting) queue.update(conversationId, pending)
  }, [conversationId, pending, waiting])

  useEffect(() => {
    setTurn(undefined)
    if (!enabled || !isGenerating) return
    let cancelled = false
    void api.appChatStatus(appId, conversationId).then(response => {
      if (!response.success) throw new Error(response.error || 'No turn status')
      if (!cancelled && response.data?.isGenerating && response.data.servesOther) {
        setTurn({ conversationId, startedAt: turnStartedAt, caller: response.data.servesOther })
      }
    }).catch(() => console.warn('[TeamChat] Could not determine whose turn is running', { appId, conversationId }))
    return () => { cancelled = true }
  }, [appId, conversationId, enabled, isGenerating, turnStartedAt])

  const remove = useCallback((key: string) => {
    queue.update(conversationId, queue.get(conversationId).filter(item => item.key !== key))
  }, [conversationId])

  const withdraw = useCallback(async (item: WaitingMessage): Promise<boolean> => {
    const response = await api.appChatWithdraw({ appId, conversationId, message: item.content, correlationId: item.correlationId })
    if (!response.success || typeof response.data?.withdrawn !== 'boolean') throw new Error('Withdrawal not confirmed')
    return queue.applyWithdrawal(conversationId, item, response.data)
  }, [appId, conversationId])

  const visible = useMemo(() => waitingPanelItems(pending, messages, servesOther), [pending, messages, servesOther])
  return { waiting: visible, servesOther: servesOther ?? pending.find(item => !item.failed)?.servesOther, send: queue.send, remove, withdraw }
}

export function WaitingAfterTurnPanel({ waiting, servesOther, onWithdraw, onRestore }: {
  waiting: readonly WaitingMessage[]
  servesOther?: TurnServesOther
  onWithdraw: (item: WaitingMessage) => Promise<boolean>
  onRestore: (item: WaitingMessage) => boolean
}) {
  const { t } = useTranslation()
  const [late, setLate] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [occupied, setOccupied] = useState<string | null>(null)
  const withdraw = async (item: WaitingMessage) => {
    setPending(item.key)
    setFailed(null)
    try {
      if (!await onWithdraw(item)) setLate(item.key)
    } catch {
      console.warn('[TeamChat] Withdrawal not confirmed', { correlationId: item.correlationId })
      setFailed(item.key)
    } finally {
      setPending(null)
    }
  }
  if (waiting.length === 0) return null
  const queued = waiting.filter(item => !item.failed)
  return (
    <div className="mt-2 rounded-lg border border-border-soft bg-card px-3.5 py-2">
      {queued.length > 0 && <div className="mb-1 flex select-none items-center gap-1.5 text-xs text-subtle-foreground">
        <Clock className="h-3 w-3" />
        <span>{servesOther || queued.some(item => !item.optimisticId) ? t('After this turn') : t('Waiting')}</span>
      </div>}
      <div className="space-y-0.5">
        {waiting.map(item => (
          <div key={item.key} className="flex items-start gap-1.5 text-xs text-subtle-foreground">
            <span className="mt-px shrink-0 select-none">↳</span>
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
              {item.failed && <span className="text-halo-warning">{item.unconfirmed ? t('Delivery unconfirmed. Check the conversation before sending again.') : t('Not sent')} · </span>}
              {item.content || (item.images?.length ? t('Image') : t('References'))}
              {item.failed && occupied === item.key && <span className="block">{t('Finish your current draft before restoring this message.')}</span>}
            </span>
            {(item.failed || late !== item.key) && <button
              type="button"
              disabled={pending !== null}
              onClick={() => item.failed ? setOccupied(onRestore(item) ? null : item.key) : void withdraw(item)}
              className="shrink-0 rounded px-1 text-subtle-foreground transition-colors ease-halo hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              {item.failed ? t('Restore') : t('Withdraw')}
            </button>}
          </div>
        ))}
      </div>
      {queued.length > 0 && <p className="mt-1 text-[11px] leading-4 text-subtle-foreground">
        {failed && queued.some(item => item.key === failed)
          ? t('Could not confirm whether your message was unsent. Try again.')
          : late && queued.some(item => item.key === late)
          ? t('Already being handled — it can no longer be withdrawn')
          : servesOther === 'guest'
            ? t('It is working on a guest’s request; this won’t be added to it')
            : servesOther === 'colleague' ? t('It is working on a colleague’s request; this won’t be added to it') : null}
      </p>}
    </div>
  )
}
