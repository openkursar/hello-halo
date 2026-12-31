import { api } from '../api'
import type { ActivityRow, UsageChange } from '../../shared/types/usage'

let generation = 0
let revision = 0
let unsubscribe: (() => void) | undefined
let readers = 0
const listeners = new Set<(change: UsageChange) => void>()
const resets = new Set<() => void>()
const deliveries = new Set<() => void>()
const chatListeners = new Set<() => void>()
const removals = new Map<string, { revision: number; deleted: boolean }>()
let chatRevision = 0

export function usageChatRevision() { return chatRevision }

export function subscribeUsageChats(listener: () => void) {
  return subscribe(chatListeners, listener)
}

export function currentUsageLabel(label: ActivityRow['label'], readAt: number) {
  const removal = label.chatKey && removals.get(label.chatKey)
  if (!removal || (!removal.deleted && removal.revision <= readAt)) return label
  return { ...label, title: undefined, turnPreview: undefined, chatDeleted: removal.deleted }
}

export function usageRevision() {
  return revision
}

export function usageGeneration() {
  return generation
}

function publish(change: UsageChange) {
  if (change.chat && !change.reset) {
    removals.set(change.chat.key, { revision: ++chatRevision, deleted: change.chat.deleted })
    for (const notify of chatListeners) notify()
    return
  }
  // The settings cache includes delivery status even when no work changed.
  revision++
  if (change.delivery && !change.reset) {
    for (const notify of deliveries) notify()
    return
  }
  if (change.reset) { generation++; removals.clear() }
  for (const notify of listeners) notify(change)
  if (change.reset) for (const notify of resets) notify()
}

function subscribe<T extends (change: UsageChange) => void>(group: Set<T>, listener?: T) {
  if (!unsubscribe) {
    const stopChanges = api.onUsageChanged(publish)
    // The remote connection has no replay cursor. A reset may have happened while offline.
    const stopRecovery = api.onWsStateChange(state => {
      if (state === 'connected') publish({ at: Date.now(), reset: true })
    })
    unsubscribe = () => { stopChanges(); stopRecovery() }
  }
  readers++
  if (listener) group.add(listener)
  let released = false
  return () => {
    if (released) return
    released = true
    if (listener) group.delete(listener)
    if (--readers === 0) {
      removals.clear()
      chatRevision = 0
      unsubscribe?.()
      unsubscribe = undefined
    }
  }
}

export function retainUsageChanges(listener?: (change: UsageChange) => void) {
  return subscribe(listeners, listener)
}

export function subscribeUsageReset(listener: () => void) {
  return subscribe(resets, listener)
}

export function subscribeUsageDelivery(listener: () => void) {
  return subscribe(deliveries, listener)
}

export function observeVisibleUsage(refresh: () => void, relevant?: (change: UsageChange) => boolean) {
  let dirty = false
  const changed = (change: UsageChange) => {
    if (!change.reset && relevant && !relevant(change)) return
    dirty = document.hidden
    if (!dirty) refresh()
  }
  const resume = () => {
    if (dirty && !document.hidden) {
      dirty = false
      refresh()
    }
  }
  const release = retainUsageChanges(changed)
  document.addEventListener('visibilitychange', resume)
  return () => {
    document.removeEventListener('visibilitychange', resume)
    release()
  }
}
