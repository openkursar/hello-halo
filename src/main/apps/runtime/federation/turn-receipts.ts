import type { TurnCompletion } from '../team/message-bus'

type Terminal = (outcome: TurnCompletion) => void

export interface ReceiptSubscription {
  (): void
  onWait?(notify: (ms: number) => void): void
  detach?(late: Terminal, discard?: () => void): void
}

interface Route {
  officeId: string
  peerId: string
  ownerId: string
  epochId: string
  appId: string
}

interface Waiter {
  terminal: Terminal
  route?: Route
  waiting?: (ms: number) => void
  discard?: () => void
  expires?: number
}

export const RELAY_WAKE_TIMEOUT_MS = 10 * 60_000
const RETENTION_MS = 24 * 60 * 60_000
const LIMIT = 1024

/** A terminal receipt belongs to its original authenticated hop even after the caller stops waiting. */
export function createTurnReceipts(clearBusy: (id: string) => void) {
  const active = new Map<string, Waiter>()
  const late = new Map<string, Waiter>()
  const get = (id: string) => active.get(id) ?? late.get(id)

  function forget(id: string, entry: Waiter) {
    if (get(id) !== entry) return
    active.delete(id)
    late.delete(id)
    clearBusy(id)
    entry.discard?.()
  }

  function sweep() {
    if (!late.size) return
    const now = Date.now()
    let expired = 0
    for (const [id, entry] of late) {
      if (entry.expires! > now) break
      forget(id, entry)
      expired++
    }
    if (expired) console.warn(`[FedReceipts] Late receipt observation expired count=${expired}`)
  }

  function register(id: string, cb: Terminal) {
    if (get(id)) throw new Error('This wake correlation is already registered')
    const entry: Waiter = { terminal: cb }
    active.set(id, entry)
    return Object.assign(() => forget(id, entry), {
      onWait: (notify: (ms: number) => void) => { entry.waiting = notify },
      detach: (terminal: Terminal, discard?: () => void) => {
        if (active.get(id) !== entry) return
        active.delete(id)
        clearBusy(id)
        sweep()
        if (late.size >= LIMIT) {
          const [old, value] = late.entries().next().value!
          forget(old, value)
          console.warn(`[FedReceipts] Late receipt observation evicted corr=${old} reason=capacity`)
        }
        // Replace callbacks: a late observation must not retain the original message or its caller.
        entry.terminal = terminal
        entry.waiting = undefined
        entry.discard = discard
        entry.expires = Date.now() + RETENTION_MS
        late.set(id, entry)
      },
    })
  }

  function verified(id: string, office: string | undefined, from: string) {
    const entry = get(id)
    if (!entry || entry.route?.peerId !== from || entry.route.officeId !== office) {
      console.warn(`[FedReceipts] Receipt refused office=${office} corr=${id} reason=${entry ? 'route mismatch' : 'no registration'}`)
      return
    }
    if (entry.expires !== undefined && entry.expires <= Date.now()) {
      forget(id, entry)
      console.warn(`[FedReceipts] Late receipt expired office=${office} corr=${id}`)
      return
    }
    return entry
  }

  function wait(id: string, office: string, from: string, ms: number) {
    const entry = verified(id, office, from)
    if (!entry) return
    if (!Number.isSafeInteger(ms) || ms <= 0 || entry.route?.ownerId === from) {
      console.warn(`[FedReceipts] Invalid relay wait office=${office} peer=${from} corr=${id}`)
      return
    }
    entry.waiting?.(ms)
  }

  function complete(id: string, outcome: TurnCompletion, from?: string, office?: string) {
    const entry = from === undefined ? get(id) : verified(id, office, from)
    if (!entry) return
    // Older authorities closed their observer at ten minutes. Only that authenticated relay's marker is a wait.
    if (from !== undefined && outcome.kind === 'undelivered' && outcome.reason === 'relay-wake-timeout' && entry.route?.ownerId !== from) {
      entry.waiting?.(RELAY_WAKE_TIMEOUT_MS)
      return
    }
    const notify = entry.terminal
    entry.discard = undefined
    forget(id, entry)
    try { notify(outcome) } catch (error) {
      console.error(`[FedReceipts] Receipt observer failed corr=${id}`, error)
    }
  }

  function close(office: string | undefined, reason: string) {
    for (const [id, entry] of late) if (office === undefined || entry.route?.officeId === office) forget(id, entry)
    for (const [id, entry] of active) if (office === undefined || entry.route?.officeId === office) complete(id, { kind: 'undelivered', reason })
  }

  return {
    register, complete, wait, close, sweep,
    get size() { return active.size },
    get detached() { return late.size },
    peer: (id: string) => get(id)?.route?.peerId,
    bind(id: string, route: Route) {
      const entry = active.get(id)
      if (entry && !entry.route) entry.route = route
    },
    forgetWork(office: string, epoch: string, app: string) {
      for (const [id, entry] of late) {
        if (entry.route?.officeId === office && entry.route.epochId === epoch && entry.route.appId === app) forget(id, entry)
      }
    },
  }
}
