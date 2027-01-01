/**
 * Per-scope reporting epochs — detects that a scope's reporting period was
 * interrupted by a settings transition during a turn or while a trace waited
 * in the retry queue.
 *
 * Why a monotonic epoch rather than comparing current settings to start
 * settings: a rapid On → Off → On (or destination A → B → A) returns to the
 * SAME settings values. A settings snapshot at turn end would match turn
 * start and wrongly keep reporting a period whose middle was off the
 * reporting scope. Epochs advance on each settings-change event when that
 * scope's own effective settings changed.
 *
 * Scopes are independent and tracking is bounded to active work (turns in
 * progress) and pending retries via reference counting — finished scopes are
 * dropped from memory instead of accumulating forever. Epoch ids come from
 * one monotonic counter so a scope dropped and later re-acquired never reuses
 * an older epoch id.
 */

import { resolveObservability } from './observability-settings'
import { onObservabilityConfigChange } from '../../../foundation/config.service'
import { onObservabilityScopeChange } from '../../app-bridge'

interface ScopeState {
  epoch: number
  sig: string
  refs: number
}

let nextEpochId = 1
const scopeStates = new Map<string, ScopeState>()
let subscribed = false

function sigFor(scope: string): string {
  const appId = scope === 'global' ? undefined : scope
  const r = resolveObservability(appId)
  const config = r.config
  return JSON.stringify([
    r.enabled,
    r.format,
    (config?.baseUrl ?? '').trim().replace(/\/+$/, ''),
    config?.publicKey ?? '',
    config?.secretKey ?? '',
  ])
}

function refreshScope(scope: string): void {
  const cur = scopeStates.get(scope)
  if (!cur) return
  const sig = sigFor(scope)
  if (sig !== cur.sig) {
    cur.sig = sig
    cur.epoch = nextEpochId++
  }
}

function refreshAllTracked(): void {
  for (const scope of scopeStates.keys()) refreshScope(scope)
}

function ensureSubscribed(): void {
  if (subscribed) return
  try {
    onObservabilityConfigChange(() => refreshAllTracked())
    // Use the notified app ID — a per-app override change only touches that
    // app's tracked entry, never re-scans unrelated scopes.
    onObservabilityScopeChange((appId: string) => {
      if (appId) refreshScope(appId)
      else refreshAllTracked()
    })
    subscribed = true
  } catch {
    // Partial test mocks without change notifiers.
  }
}

function stateFor(scope: string): ScopeState {
  let cur = scopeStates.get(scope)
  if (!cur) {
    cur = { epoch: nextEpochId++, sig: sigFor(scope), refs: 0 }
    scopeStates.set(scope, cur)
  }
  return cur
}

/** Register active work (a turn or a pending retry) and return its current epoch. */
export function acquireScopeEpoch(scope: string): number {
  ensureSubscribed()
  const state = stateFor(scope)
  // Catch up any change observed without a notification (partial mock tests).
  const sig = sigFor(scope)
  if (sig !== state.sig) { state.sig = sig; state.epoch = nextEpochId++ }
  state.refs += 1
  return state.epoch
}

/** Release one unit of active work for a scope; drops the entry at zero refs. */
export function releaseScopeEpoch(scope: string): void {
  const cur = scopeStates.get(scope)
  if (!cur) return
  cur.refs -= 1
  if (cur.refs <= 0) scopeStates.delete(scope)
}

/** Read the current epoch for a scope WITHOUT holding a reference (policy checks). */
export function getScopeEpoch(scope: string): number {
  ensureSubscribed()
  const cur = stateFor(scope)
  const sig = sigFor(scope)
  if (sig !== cur.sig) { cur.sig = sig; cur.epoch = nextEpochId++ }
  return cur.epoch
}

/** Test hook: clear tracked epochs and subscriptions state for tests. */
export function __resetScopeEpochsForTests(): void {
  scopeStates.clear()
  nextEpochId = 1
}
