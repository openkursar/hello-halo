/**
 * When each source's model catalog is next worth fetching.
 *
 * Refreshes are driven by events (startup, window focus, wake from sleep, a
 * model picker opening), not a timer; this decides which of those events
 * actually reach the network. A catalog read successfully stays fresh for
 * CATALOG_FRESH_MS. A failed or fallback read is retried after
 * CATALOG_RETRY_MS, so a source that was offline at startup recovers at the
 * next event instead of at the next launch, without every focus change
 * hammering an unreachable server.
 *
 * An API-key account is scheduled by the endpoint it was read with (its
 * `version`): its failures back off up to the fresh window, since a gateway
 * the machine cannot reach rarely becomes reachable between two focus events,
 * and everything learned about an endpoint is forgotten when the account's
 * URL or key changes.
 */

import { KeyedRefreshSchedule, RefreshSchedule } from '../../platform/refresh'

export const CATALOG_FRESH_MS = 15 * 60_000
export const CATALOG_RETRY_MS = 2 * 60_000
/** Catalog reads in flight at once, so many accounts or unreachable servers never pile up. */
export const CATALOG_CONCURRENCY = 4

/**
 * The reads allowed in flight at once. Every batch of reads shares one, so
 * triggers that arrive while earlier ones run queue behind them instead of
 * adding their own capacity.
 */
export class CatalogReadSlots {
  private running = 0
  private readonly waiting: Array<() => void> = []

  constructor(private readonly limit: number = CATALOG_CONCURRENCY) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.running >= this.limit) await new Promise<void>(resolve => this.waiting.push(resolve))
    else this.running += 1
    try {
      return await task()
    } finally {
      // A waiting read takes over this slot.
      const next = this.waiting.shift()
      if (next) next()
      else this.running -= 1
    }
  }
}

/** What is known about one endpoint of an API-key account. */
interface EndpointReads {
  version: string
  schedule: RefreshSchedule
  /** The endpoint has no catalog to read. */
  parked: boolean
}

export class CatalogSchedule {
  private readonly sources: KeyedRefreshSchedule
  private readonly endpoints = new Map<string, EndpointReads>()

  constructor(private readonly now: () => number = Date.now) {
    this.sources = new KeyedRefreshSchedule({ freshMs: CATALOG_FRESH_MS, retryMs: CATALOG_RETRY_MS }, now)
  }

  private endpoint(sourceId: string, version: string): EndpointReads {
    let reads = this.endpoints.get(sourceId)
    if (!reads || reads.version !== version) {
      const timing = { freshMs: CATALOG_FRESH_MS, retryMs: CATALOG_RETRY_MS, maxRetryMs: CATALOG_FRESH_MS }
      reads = { version, schedule: new RefreshSchedule(timing, this.now), parked: false }
      this.endpoints.set(sourceId, reads)
    }
    return reads
  }

  /**
   * A source never read in this process is due. With the `version` of an
   * API-key account's endpoint: due unless that endpoint is parked or its
   * schedule says to wait; a different version starts over.
   */
  isDue(sourceId: string, version?: string): boolean {
    if (version === undefined) return this.sources.isDue(sourceId)
    const reads = this.endpoints.get(sourceId)
    if (!reads || reads.version !== version) return true
    return !reads.parked && reads.schedule.isDue()
  }

  /** `current`: the read is as good as it gets for the fresh window, even when it only learned the server said no. */
  record(sourceId: string, current: boolean, version?: string): void {
    if (version === undefined) {
      if (current) this.sources.succeeded(sourceId)
      else this.sources.failed(sourceId)
      return
    }
    const reads = this.endpoint(sourceId, version)
    if (current) {
      reads.schedule.succeeded()
      reads.parked = false
    } else {
      reads.schedule.failed()
    }
  }

  /** The endpoint has no catalog to read: ask again only when its `version` (URL and key) changes. */
  park(sourceId: string, version: string): void {
    this.endpoint(sourceId, version).parked = true
  }

  /** Forget the old endpoint's result, even if a later save restores the same address and key. */
  resetEndpoint(sourceId: string): void {
    this.endpoints.delete(sourceId)
  }

  /** Forget sources that no longer exist. */
  retain(sourceIds: readonly string[]): void {
    this.sources.retain(sourceIds)
    const keep = new Set(sourceIds)
    for (const id of this.endpoints.keys()) if (!keep.has(id)) this.endpoints.delete(id)
  }
}
