/**
 * Session-scoped cache of the latest VERIFIED observability snapshots and
 * confirmed per-app saved choices. Populated ONLY by verified `api.getConfig()`
 * reads (`isVerifiedConfigRead`) and confirmed writes — never by unrelated
 * store refreshes that merely copy stale cached settings. Preserves truth
 * across panel remounts (reopening Settings -> Advanced) and prop copies.
 */

import type { LangfuseObservabilityConfig } from '../../../shared/types/observability'

let latestVerifiedGlobal: LangfuseObservabilityConfig | null = null
const lastSavedChoiceByApp = new Map<string, boolean | undefined>()

export function getCachedVerifiedGlobal(): LangfuseObservabilityConfig | null {
  return latestVerifiedGlobal
}

export function recordVerifiedGlobal(lf: LangfuseObservabilityConfig): void {
  latestVerifiedGlobal = lf
}

export function getCachedAppChoice(appId: string): { found: boolean; value: boolean | undefined } {
  return lastSavedChoiceByApp.has(appId) ? { found: true, value: lastSavedChoiceByApp.get(appId) } : { found: false, value: undefined }
}

export function recordAppChoice(appId: string, value: boolean | undefined): void {
  lastSavedChoiceByApp.set(appId, value)
}

export function __resetObservabilityVerifiedCacheForTests(): void {
  latestVerifiedGlobal = null
  lastSavedChoiceByApp.clear()
}
