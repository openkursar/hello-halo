import type { AppChatInputKey, AppChatInputReceipt, AppChatSendReceipt, AppChatWithdrawResult } from '../../../shared/apps/app-types'
import type { ContentReference } from '../../../shared/types/content-reference'
import type { ImageAttachment } from '../../types'

export type TurnServesOther = 'colleague' | 'guest'

export interface WaitingMessage {
  key: string
  content: string
  correlationId?: string
  optimisticId?: string
  images?: ImageAttachment[]
  references?: ContentReference[]
  at: number
  servesOther?: TurnServesOther
  failed?: boolean
  unconfirmed?: boolean
}

const EMPTY: WaitingMessage[] = []
const MAX_BYTES = 96 * 1024 * 1024

type WaitingInput = Pick<WaitingMessage, 'content' | 'images' | 'references'>

function estimate(item: WaitingInput): number {
  return 256 + 2 * (item.content.length + (item.images?.reduce((n, image) => n + image.data.length, 0) ?? 0)
    + (item.references?.reduce((n, ref) => n + (ref.quote?.length ?? 0) + (ref.note?.length ?? 0) + 512, 0) ?? 0))
}

export function exceedsWaitingBudget(item: WaitingInput): boolean {
  return estimate(item) > MAX_BYTES
}

interface RemoteRecovery {
  server: () => string | null
  onServerChange: (callback: () => void) => () => void
  onAuthenticated: (callback: (isCurrent: () => boolean) => void) => () => void
  lookup: (keys: AppChatInputKey[]) => Promise<AppChatInputReceipt[]>
}

/** Keep recoverable inputs through a member switch. Refuse before sending rather than evict an unsent draft. */
export function createWaitingMessages(listen: (receive: (receipt: AppChatInputReceipt) => void) => () => void, remote?: RemoteRecovery) {
  const servers = new Map<string | null, Map<string, WaitingMessage[]>>()
  const server = () => remote?.server() ?? null
  let connection: (() => boolean) | undefined
  const readers = new Map<string, Set<() => void>>()
  const early = new Map<string, AppChatInputReceipt>()
  let stop: (() => void) | undefined
  let pending = 0
  let bytes = 0
  let count = 0
  const get = (id: string, host = server()) => servers.get(host)?.get(id) ?? EMPTY
  function release() {
    if (!pending) early.clear()
    if (!pending && !count) {
      stop?.()
      stop = undefined
      connection = undefined
    }
  }
  function update(id: string, next: WaitingMessage[], host = server()) {
    const prev = get(id, host)
    if (prev === next) return
    count += next.length - prev.length
    for (const item of prev) bytes -= estimate(item)
    for (const item of next) bytes += estimate(item)
    const kept = servers.get(host) ?? new Map<string, WaitingMessage[]>()
    if (next.length) kept.set(id, next)
    else kept.delete(id)
    if (kept.size) servers.set(host, kept)
    else servers.delete(host)
    if (host === server()) readers.get(id)?.forEach(notify => notify())
    release()
  }
  function receive(receipt: AppChatInputReceipt) {
    const { conversationId: id, correlationId, status } = receipt
    if (!correlationId || (status !== 'failed' && status !== 'withdrawn' && status !== 'recorded')) return
    const current = get(id)
    const match = current.find(item => item.correlationId === correlationId)
    if (match) {
      if (match.failed && !match.unconfirmed) return
      update(id, status === 'failed' ? current.map(item => item === match ? { ...item, failed: true, unconfirmed: false } : item)
        : current.filter(item => item !== match))
    } else if (pending && early.size < 256) {
      // IPC events and WebSocket frames can both beat the send response.
      early.set(correlationId, receipt)
    }
  }
  async function recover(isCurrent: () => boolean, keys: AppChatInputKey[]) {
    if (!remote || !keys.length || !isCurrent()) return
    try {
      const receipts = await remote.lookup(keys)
      if (isCurrent() && connection === isCurrent) {
        for (const receipt of receipts) {
          if (keys.some(key => key.conversationId === receipt.conversationId && key.correlationId === receipt.correlationId)
            && get(receipt.conversationId).some(item => item.correlationId === receipt.correlationId)) receive(receipt)
        }
      }
    } catch {
      console.warn('[TeamChat] Could not reconcile waiting inputs after reconnect', { count: keys.length })
    }
  }
  function start() {
    const unsubscribe = listen(receive)
    const stopServer = remote?.onServerChange(() => {
      early.clear()
      connection = undefined
      readers.forEach(listeners => listeners.forEach(notify => notify()))
    })
    const stopAuth = remote?.onAuthenticated(isCurrent => {
      connection = isCurrent
      const keys: AppChatInputKey[] = []
      servers.get(server())?.forEach((items, conversationId) => {
        for (const item of items) {
          if (item.correlationId && (!item.failed || item.unconfirmed)) keys.push({ conversationId, correlationId: item.correlationId })
        }
      })
      void recover(isCurrent, keys)
    })
    return () => { unsubscribe(); stopServer?.(); stopAuth?.() }
  }
  return {
    get, update,
    applyWithdrawal(id: string, item: WaitingMessage, result: AppChatWithdrawResult): boolean {
      // Another server can have an identical ID. A receipt may also have replaced this item while withdrawing.
      const current = get(id)
      if (!current.includes(item)) return true
      const { correlationId } = item
      if (result.withdrawn) update(id, current.filter(row => row !== item))
      else if (!correlationId || !result.status || result.status === 'pending') return false
      else if (result.status === 'unconfirmed') {
        console.warn('[TeamChat] Queued input no longer has a delivery receipt', { conversationId: id, correlationId })
        update(id, current.map(row => row === item ? { ...row, failed: true, unconfirmed: true } : row))
      } else receive({ conversationId: id, correlationId, status: result.status })
      return true
    },
    subscribe(id: string, notify: () => void) {
      const listeners = readers.get(id) ?? new Set()
      readers.set(id, listeners)
      listeners.add(notify)
      return () => {
        listeners.delete(notify)
        if (!listeners.size) readers.delete(id)
      }
    },
    // Reserve before injection: only its asynchronous result tells us whether this input will wait.
    send(
      id: string,
      item: Omit<WaitingMessage, 'key'>,
      submit: (isCurrent: () => boolean) => Promise<boolean | (Partial<AppChatSendReceipt> & { servesOther?: TurnServesOther; unconfirmed?: boolean }) | undefined>,
      restore?: () => boolean,
    ): false | Promise<boolean> {
      const size = estimate(item)
      if (count + pending >= 128 || bytes + size > MAX_BYTES) {
        console.warn('[TeamChat] Refused queue addition: pending input budget reached', { conversationId: id })
        return false
      }
      stop ??= start()
      const host = server()
      const isCurrent = () => host === server()
      const startedOn = connection
      pending++
      bytes += size
      async function deliver() {
        const receipt = await submit(isCurrent)
        if (receipt === true) return true
        if (receipt === false && isCurrent() && restore?.()) return true
        const queued = receipt || undefined
        const correlationId = queued?.correlationId
        const outcome = correlationId && isCurrent() ? early.get(correlationId) : undefined
        const status = receipt === false ? 'failed' : outcome?.conversationId === id ? outcome.status : undefined
        if (!status || status === 'failed') {
          const key = correlationId ?? `waiting-${item.at}-${Math.random().toString(36).slice(2, 8)}`
          const saved = { ...item, key, correlationId, servesOther: queued?.servesOther,
            failed: status === 'failed' || !!queued?.unconfirmed, unconfirmed: queued?.unconfirmed }
          update(id, [...get(id, host), saved], host)
          // Reauthentication can precede the HTTP response carrying the host-assigned ID.
          if (!status && correlationId && isCurrent() && connection && connection !== startedOn) {
            void recover(connection, [{ conversationId: id, correlationId }])
          }
        }
        return true
      }
      return deliver().finally(() => {
        bytes -= size
        pending--
        release()
      })
    },
  }
}
