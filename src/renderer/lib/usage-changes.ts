import { api } from '../api'
import type { UsageChange } from '../../shared/types/usage'

let generation = 0
let revision = 0
let unsubscribe: (() => void) | undefined
let readers = 0
const listeners = new Set<(change: UsageChange) => void>()

export function usageRevision() {
  return revision
}

export function usageGeneration() {
  return generation
}

// Prefetched replies only need the generation, not a callback per message on every write.
export function retainUsageChanges(listener?: (change: UsageChange) => void) {
  unsubscribe ??= api.onUsageChanged(change => {
    revision++
    if (change?.reset) generation++
    for (const notify of listeners) notify(change)
  })
  readers++
  if (listener) listeners.add(listener)
  return () => {
    if (listener) listeners.delete(listener)
    if (--readers === 0) {
      unsubscribe?.()
      unsubscribe = undefined
    }
  }
}

export function observeVisibleUsage(refresh: () => void) {
  let dirty = false
  const changed = () => {
    dirty = document.hidden
    if (!dirty) refresh()
  }
  const resume = () => { if (dirty && !document.hidden) changed() }
  const release = retainUsageChanges(changed)
  document.addEventListener('visibilitychange', resume)
  return () => {
    document.removeEventListener('visibilitychange', resume)
    release()
  }
}
