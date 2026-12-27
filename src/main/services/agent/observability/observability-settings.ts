/**
 * Observability — settings resolution.
 *
 * Follows DESIGN.md §11 (user settings are read at the bottom): the observer
 * and exporters read config here at use time; nothing is threaded down from
 * entry points. The digital-human override is read through services/app-bridge
 * — the dependency-inversion seam services already use to reach app data —
 * so the agent layer never imports apps/manager (the bridge is registered by
 * the Apps layer at startup).
 */

import { getConfig, onObservabilityConfigChange } from '../../../foundation/config.service'
import { getAppManager } from '../../app-bridge'
import { destinationProblems } from '../../../../shared/observability'
import type { LangfuseObservabilityConfig, ObservabilityFormat } from '../../../../shared/types/observability'

export interface ResolvedObservability {
  enabled: boolean
  config: LangfuseObservabilityConfig | null
  format: ObservabilityFormat
}

/**
 * In-memory snapshot of the global observability config. Refreshed
 * synchronously by saveConfig notifications — resolving settings per turn
 * performs NO filesystem stat/read/decrypt at all.
 */
let snapshot: { loaded: boolean; value: LangfuseObservabilityConfig | null } = { loaded: false, value: null }
let subscriptionInstalled = false

function ensureSubscription(): void {
  if (subscriptionInstalled) return
  try {
    onObservabilityConfigChange((committed) => {
      // Consume the committed value handed to us by saveConfig — never
      // re-read from disk (which could lag or fail).
      snapshot = { loaded: true, value: committed?.langfuse ?? null }
    })
    subscriptionInstalled = true
  } catch {
    // Unit tests that mock config.service without onObservabilityConfigChange.
  }
}

/** Apply a committed observability config to the in-memory snapshot (idempotent). */
export function applyCommittedObservability(committed: import('../../../../shared/types/observability').ObservabilityConfig | undefined): void {
  ensureSubscription()
  snapshot = { loaded: true, value: committed?.langfuse ?? null }
}

/** Current global observability config (in-memory snapshot). */
function readGlobalConfig(): LangfuseObservabilityConfig | null {
  ensureSubscription()
  if (!snapshot.loaded) {
    snapshot = { loaded: true, value: getConfig().observability?.langfuse ?? null }
  }
  return snapshot.value
}

/** Test hook: reset the cached snapshot (and mark subscription re-checkable). */
export function __resetConfigSnapshotForTests(): void {
  snapshot = { loaded: false, value: null }
  subscriptionInstalled = false
  lastKnownOverrides.clear()
}

/** Last-known overrides per app — teardown (null bridge / closed store) is NOT a preference change. */
const lastKnownOverrides = new Map<string, boolean | undefined>()

/** Read a digital human's observability override: true/false, undefined = inherit global. */
function readOverride(appId: string): boolean | undefined {
  // getApp is the general accessor — getSkillRecord only returns skill-type
  // records, which would silently ignore every digital-human (automation)
  // override.
  try {
    const manager = getAppManager()
    if (manager) {
      const app = manager.getApp(appId)
      const value = app?.userOverrides?.observabilityEnabled
      lastKnownOverrides.set(appId, value)
      return value
    }
  } catch {
    // Store closed mid-teardown — fall through to last-known override.
  }
  // App manager shut down mid-flush: preserve last-known override rather than
  // treating teardown as "override removed" (which would drop explicit-On scopes).
  return lastKnownOverrides.get(appId)
}

/**
 * Resolve the effective observability settings for one turn.
 *
 * Scope priority: digital-human override > global switch > off. When the
 * digital-human override is On and global is Off, destination validation
 * still runs on the effective fields.
 *
 * Destination validation is the shared `destinationProblems` contract —
 * identical to what the settings UI enforces, so HTTP patches and hand-edited
 * configs cannot enable a destination the UI would refuse.
 */
export function resolveObservability(appId?: string): ResolvedObservability {
  const config = readGlobalConfig()
  let enabled = config?.enabled === true
  // The app lookup hits the app store (SQLite): skip it entirely when no
  // observability config exists — nothing can be enabled anyway.
  if (appId && config) {
    const override = readOverride(appId)
    if (override !== undefined) enabled = override
  }
  const rawFormat = config?.format
  // 'ingestion' was the pre-v4 wire format; it now means the Langfuse target.
  const format: ObservabilityFormat = rawFormat === 'otlp' || rawFormat === 'langsmith' ? rawFormat : 'langfuse'
  if (!enabled) return { enabled: false, config, format }
  const baseUrl = config?.baseUrl?.trim().replace(/\/+$/, '') ?? ''
  const problems = destinationProblems({
    baseUrl,
    publicKey: config?.publicKey ?? '',
    secretKey: config?.secretKey ?? '',
  }, format)
  if (problems.length > 0) {
    console.warn(`[Observability] Enabled but destination invalid (${problems.join(', ')}) — turn reporting skipped`)
    return { enabled: false, config, format }
  }
  return { enabled: true, config, format }
}

/** Shown in diagnostics: at most the public key's first 8 chars. Never the secret. */
export function redactedPublicKey(config: LangfuseObservabilityConfig | null): string {
  const pk = config?.publicKey ?? ''
  return pk ? `${pk.slice(0, 8)}…` : '(none)'
}

// Eager install: snapshot tracks saveConfig even before the first turn.
ensureSubscription()
