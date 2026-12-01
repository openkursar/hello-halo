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
 */

import { KeyedRefreshSchedule } from '../../platform/refresh'

export const CATALOG_FRESH_MS = 15 * 60_000
export const CATALOG_RETRY_MS = 2 * 60_000

export class CatalogSchedule {
  private readonly sources: KeyedRefreshSchedule

  constructor(now: () => number = Date.now) {
    this.sources = new KeyedRefreshSchedule({ freshMs: CATALOG_FRESH_MS, retryMs: CATALOG_RETRY_MS }, now)
  }

  /** A source never read in this process is due. */
  isDue(sourceId: string): boolean {
    return this.sources.isDue(sourceId)
  }

  record(sourceId: string, current: boolean): void {
    if (current) this.sources.succeeded(sourceId)
    else this.sources.failed(sourceId)
  }

  /** Forget sources that no longer exist. */
  retain(sourceIds: readonly string[]): void {
    this.sources.retain(sourceIds)
  }
}
