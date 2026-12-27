/**
 * Per-scope reporting epochs — detects that a scope's reporting period was
 * interrupted by a settings transition during a turn or while a trace waited
 * in the retry queue.
 *
 * Why a monotonic epoch rather than comparing current settings to start
 * settings: a rapid On → Off → On (or destination A → B → A) returns to the
 * SAME settings values. A settings snapshot taken at turn end would match
 * turn start and wrongly keep reporting a period whose middle was off the
 * reporting scope. Epochs are bumped synchronously on every settings-change
 * notification whenever a tracked scope's effective settings change, so any
 * intermediate Off/change between start and end bumps the epoch and retires
 * the turn/trace.
 *
 * Scopes are independent: a scope's epoch only advances when THAT scope's own
 * effective settings (`enabled` + destination) change — so a global switch
 * toggle never bumps an explicit-override digital human's epoch, while the
 * underlying conversation stream is never touched by this module.
 */

import { resolveObservability } from './observability-settings'
import { onObservabilityConfigChange } from '../../../foundation/config.service'
import { onObservabilityScopeChange } from '../../app-bridge'

const scopeStates = new Map<string, { epoch: number; sig: string }>()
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

/** Re-check all tracked scopes after a settings event and bump changed epochs. */
function refreshEpochs(): void {
  for (const [scope, cur] of scopeStates) {
    const sig = sigFor(scope)
    if (sig !== cur.sig) {
      cur.sig = sig
      cur.epoch += 1
    }
  }
}

function ensureSubscribed(): void {
  if (subscribed) return
  try {
    onObservabilityConfigChange(() => refreshEpochs())
    onObservabilityScopeChange(() => refreshEpochs())
    subscribed = true
  } catch {
    // Partial test mocks without change notifiers.
  }
}

/** Current reporting epoch for a scope key ('global' or a digital human appId). */
export function getScopeEpoch(scope: string): number {
  ensureSubscribed()
  const sig = sigFor(scope)
  const cur = scopeStates.get(scope)
  if (!cur) {
    scopeStates.set(scope, { epoch: 1, sig })
    return 1
  }
  // Catch up any change observed without a notification (partial mock tests).
  if (sig !== cur.sig) {
    cur.sig = sig
    cur.epoch += 1
  }
  return cur.epoch
}

/** Test hook: clear tracked epochs. */
export function __resetScopeEpochsForTests(): void {
  scopeStates.clear()
}
