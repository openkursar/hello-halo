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

import { getConfig } from '../../../foundation/config.service'
import { getAppManager } from '../../app-bridge'
import type { LangfuseObservabilityConfig, ObservabilityFormat } from '../../../../shared/types/observability'

export interface ResolvedObservability {
  enabled: boolean
  config: LangfuseObservabilityConfig | null
  format: ObservabilityFormat
}

/** Read a digital human's observability override: true/false, undefined = inherit global. */
function readOverride(appId: string): boolean | undefined {
  // getApp is the general accessor — getSkillRecord only returns skill-type
  // records, which would silently ignore every digital-human (automation)
  // override.
  const app = getAppManager()?.getApp(appId)
  return app?.userOverrides?.observabilityEnabled
}

/**
 * Resolve the effective observability settings for one turn.
 *
 * Scope priority: digital-human override > global switch > off.
 * Connection fields are global only. A missing baseUrl/secret degrades to
 * disabled rather than erroring the turn — observability must never break
 * agent work. The settings UI guards the enable toggle against missing
 * credentials; this path is the backstop for every other writer (HTTP API,
 * hand-edited config files).
 */
export function resolveObservability(appId?: string): ResolvedObservability {
  const config = getConfig().observability?.langfuse ?? null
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
  const baseUrl = config?.baseUrl?.trim().replace(/\/+$/, '')
  const secretKey = config?.secretKey
  if (!baseUrl || !secretKey) {
    console.warn('[Observability] Enabled but baseUrl/secretKey missing — turn reporting skipped')
    return { enabled: false, config, format }
  }
  if (format === 'langfuse' && !config?.publicKey) {
    // Basic (pk:sk) auth derives the project from the key pair; without a
    // public key we fall back to Bearer and the server may not resolve it.
    console.warn('[Observability] Langfuse target without a public key — falling back to Bearer auth')
  }
  return { enabled: true, config, format }
}

/** Shown in diagnostics: at most the public key's first 8 chars. Never the secret. */
export function redactedPublicKey(config: LangfuseObservabilityConfig | null): string {
  const pk = config?.publicKey ?? ''
  return pk ? `${pk.slice(0, 8)}…` : '(none)'
}
