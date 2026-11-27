/**
 * Platform - Refresh
 *
 * The one mechanism for keeping remote data fresh in the background: when a
 * refresh is due (freshness and backoff), running it once at a time, the app
 * moments worth asking at (window focus, wake), and a jittered backstop timer.
 *
 * Does NOT know what is refreshed or from where: callers own the request and
 * decide whether to watch anything at all. See DESIGN.md.
 */

export { KeyedRefreshSchedule, RefreshSchedule, startRefreshBackstop } from './schedule'
export type { RefreshTiming } from './schedule'
export { watchAppSignals } from './app-signals'
export type { AppSignal } from './app-signals'
