/**
 * When a background refresh is next worth making, and running it once at a
 * time. A successful refresh stays fresh for `freshMs`; a failed one is
 * retried after `retryMs`, doubling per further failure up to `maxRetryMs`
 * when one is given (otherwise every retry waits `retryMs`).
 */

export interface RefreshTiming {
  freshMs: number
  retryMs: number
  /** Cap of the doubling backoff; without it the retry wait never grows. */
  maxRetryMs?: number
}

export class RefreshSchedule {
  private dueAt = 0
  private failures = 0
  private inFlight: Promise<unknown> | null = null

  constructor(private readonly timing: RefreshTiming, private readonly now: () => number = () => Date.now()) {}

  /** Never refreshed in this process counts as due. */
  isDue(): boolean {
    return this.now() >= this.dueAt
  }

  succeeded(): void {
    this.failures = 0
    this.dueAt = this.now() + this.timing.freshMs
  }

  failed(): void {
    const { retryMs, maxRetryMs } = this.timing
    this.dueAt = this.now() + (maxRetryMs === undefined ? retryMs : Math.min(retryMs * 2 ** this.failures, maxRetryMs))
    this.failures += 1
  }

  /** The refresh running now, if any. */
  get running(): Promise<unknown> | null {
    return this.inFlight
  }

  /**
   * Run `task` unless one is already running, in which case its promise is
   * returned. The outcome settles the schedule: fulfilled is fresh, rejected
   * backs off and rethrows.
   */
  run<T>(task: () => Promise<T>): Promise<T> {
    if (this.inFlight) return this.inFlight as Promise<T>
    const run = task().then(result => {
      this.succeeded()
      return result
    }, (error: unknown) => {
      this.failed()
      throw error
    }).finally(() => {
      this.inFlight = null
    })
    this.inFlight = run
    return run
  }
}

/** One RefreshSchedule per key, for a set of sources refreshed independently. */
export class KeyedRefreshSchedule {
  private readonly schedules = new Map<string, RefreshSchedule>()

  constructor(private readonly timing: RefreshTiming, private readonly now: () => number = () => Date.now()) {}

  private of(key: string): RefreshSchedule {
    let schedule = this.schedules.get(key)
    if (!schedule) {
      schedule = new RefreshSchedule(this.timing, this.now)
      this.schedules.set(key, schedule)
    }
    return schedule
  }

  isDue(key: string): boolean {
    return this.schedules.get(key)?.isDue() ?? true
  }

  succeeded(key: string): void {
    this.of(key).succeeded()
  }

  failed(key: string): void {
    this.of(key).failed()
  }

  /** Forget keys that no longer exist. */
  retain(keys: readonly string[]): void {
    const keep = new Set(keys)
    for (const key of this.schedules.keys()) if (!keep.has(key)) this.schedules.delete(key)
  }
}

/**
 * A jittered timer for refreshes on machines whose window rarely gains focus
 * (one that only runs scheduled work). It never keeps the process alive.
 * Returns the stop function.
 */
export function startRefreshBackstop(intervalMs: number, jitterMs: number, onDue: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null
  const arm = (): void => {
    const delay = intervalMs + Math.round((Math.random() * 2 - 1) * jitterMs)
    timer = setTimeout(() => {
      onDue()
      arm()
    }, delay)
    timer.unref?.()
  }
  arm()
  return () => {
    if (timer) clearTimeout(timer)
    timer = null
  }
}
