import { api } from '../../api'
import { usageGeneration } from '../../lib/usage-changes'
import { USAGE_MESSAGE_BATCH, type MessageUsage } from '../../../shared/types/usage'

export type MessageUsageResult = MessageUsage | null | 'unavailable'
type Request = { messageId: string; resolve: (value: MessageUsageResult) => void }

const queued = new Map<string, Request[]>()
const inFlight = new Map<string, Promise<MessageUsageResult>>()
let timer: ReturnType<typeof setTimeout> | undefined

function flush() {
  timer = undefined
  if (document.hidden) {
    document.addEventListener('visibilitychange', flush, { once: true })
    return
  }
  const groups = Array.from(queued)
  queued.clear()
  for (const [conversationId, waiting] of groups) {
    for (let offset = 0; offset < waiting.length; offset += USAGE_MESSAGE_BATCH) {
      const batch = waiting.slice(offset, offset + USAGE_MESSAGE_BATCH)
      void api.usageGetMessageUsage({ conversationId, messageIds: batch.map(item => item.messageId) }).then(result => {
        if (!result.success || !result.data) throw new Error('Read rejected')
        for (const item of batch) item.resolve(result.data[item.messageId] ?? null)
      }).catch(() => {
        console.warn('[Usage] Could not read usage for visible replies')
        for (const item of batch) item.resolve('unavailable')
      })
    }
  }
}

const visibility = new Map<Element, () => void>()
let observer: IntersectionObserver | undefined

export function onReplyUsageVisible(node: HTMLElement, callback: () => void): () => void {
  if (!('IntersectionObserver' in window)) return () => {}
  observer ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      const callback = visibility.get(entry.target)
      visibility.delete(entry.target)
      observer?.unobserve(entry.target)
      callback?.()
    }
    if (!visibility.size) {
      observer?.disconnect()
      observer = undefined
    }
  })
  visibility.set(node, callback)
  observer.observe(node)
  return () => {
    if (!visibility.delete(node)) return
    observer?.unobserve(node)
    if (!visibility.size) {
      observer?.disconnect()
      observer = undefined
    }
  }
}

export function readMessageUsage(conversationId: string, messageId: string): Promise<MessageUsageResult> {
  const key = JSON.stringify([conversationId, messageId, usageGeneration()])
  const pending = inFlight.get(key)
  if (pending) return pending
  const request = new Promise<MessageUsageResult>(resolve => {
    const group = queued.get(conversationId)
    if (group) group.push({ messageId, resolve })
    else queued.set(conversationId, [{ messageId, resolve }])
    timer ??= setTimeout(flush, 32)
  }).finally(() => inFlight.delete(key))
  inFlight.set(key, request)
  return request
}
