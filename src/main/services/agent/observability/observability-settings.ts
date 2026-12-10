/**
 * Observability — settings resolution.
 *
 * Follows DESIGN.md §11 (user settings are read at the bottom): the observer
 * and exporters read config here at use time; nothing is threaded down from
 * entry points. The digital-human override is provided through a registered
 * provider instead of a direct import — apps/manager already imports the
 * agent layer, so importing it back would close an import cycle.
 */

import { getConfig } from '../../../foundation/config.service'
import type { LangfuseObservabilityConfig, ObservabilityFormat } from '../../../../shared/types/observability'

/** Returns a digital human's observability override: true/false, undefined = inherit global. */
export type ObservabilityOverrideProvider = (appId: string) => boolean | undefined

let overrideProvider: ObservabilityOverrideProvider | null = null

/** Registered by apps/manager at startup. Last registration wins. */
export function registerObservabilityOverrideProvider(provider: ObservabilityOverrideProvider): void {
  overrideProvider = provider
}

/** Test hook: reset the registered provider. */
export function __resetObservabilityOverrideProviderForTests(): void {
  overrideProvider = null
}

export interface ResolvedObservability {
  enabled: boolean
  config: LangfuseObservabilityConfig | null
  format: ObservabilityFormat
}

/**
 * Resolve the effective observability settings for one turn.
 *
 * Scope priority: digital-human override > global switch > off.
 * Connection fields are global only. A missing baseUrl/secret degrades to
 * disabled rather than erroring the turn — observability must never break
 * agent work.
 */
export function resolveObservability(appId?: string): ResolvedObservability {
  const config = getConfig().observability?.langfuse ?? null
  let enabled = config?.enabled === true
  if (appId && overrideProvider) {
    const override = overrideProvider(appId)
    if (override !== undefined) enabled = override
  }
  const format: ObservabilityFormat = config?.format === 'otlp' ? 'otlp' : 'ingestion'
  if (!enabled) return { enabled: false, config, format }
  const baseUrl = config?.baseUrl?.trim().replace(/\/+$/, '')
  const secretKey = config?.secretKey
  if (!baseUrl || !secretKey) {
    // Enabled without a place to send is a degraded "off". Warn once per
    // resolution is too noisy; the settings UI guards the toggle too.
    console.warn('[Observability] Enabled but baseUrl/secretKey missing — turn reporting skipped')
    return { enabled: false, config, format }
  }
  return { enabled: true, config, format }
}

/** Shown in diagnostics: at most the public key's first 8 chars. Never the secret. */
export function redactedPublicKey(config: LangfuseObservabilityConfig | null): string {
  const pk = config?.publicKey ?? ''
  return pk ? `${pk.slice(0, 8)}…` : '(none)'
}
