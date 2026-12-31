/**
 * The context gauge counts the latest model prompt (input + cache creation +
 * cache read), never generated output or the result frame's cumulative usage.
 * A per-call reading may arrive on the assistant frame or only at stream end.
 */
import { modelCapabilitiesService } from '../model-capabilities.service'
import { hasPromptAccounting } from '../../../shared/assistant-usage'
import type { SingleCallUsage, TokenUsage } from './types'
import { defaultCapabilitiesFor, type EngineId } from './capabilities'

export { isSyntheticAssistantMessage, extractRealAssistantUsage, extractStreamDeltaUsage, hasPromptAccounting } from '../../../shared/assistant-usage'

export function computeContextUsed(usage: SingleCallUsage): number {
  return usage.inputTokens + usage.cacheCreationTokens + usage.cacheReadTokens
}

/** Counts are cumulative within a call; output-only updates retain its prompt accounting. */
export function mergeCallUsage(
  previous: SingleCallUsage | null,
  latest: SingleCallUsage | null
): SingleCallUsage | null {
  if (!latest) return previous
  if (!previous || hasPromptAccounting(latest)) return latest
  return { ...previous, outputTokens: latest.outputTokens }
}

/** Claude Code's fallback for a live turn whose credentials did not resolve a window. */
export function resolveContextWindow(model: string): number {
  if (/\[1m\]$/i.test(model)) return 1_000_000
  const preset = modelCapabilitiesService.getPreset(model)
  if (preset && preset.contextWindow > 0) return preset.contextWindow
  return 200_000
}

export function buildTokenUsage(
  resultMsg: { total_cost_usd?: number },
  lastPerCallUsage: SingleCallUsage | null,
  model: string,
  contextWindow?: number,
  engineId?: EngineId
): TokenUsage | null {
  if (!lastPerCallUsage) return null
  const costScope = engineId && defaultCapabilitiesFor(engineId).costScope
  const cost = resultMsg.total_cost_usd
  return {
    ...lastPerCallUsage,
    totalCostUsd: cost != null && Number.isFinite(cost) && cost > 0 ? cost : 0,
    ...(costScope ? { costScope } : {}),
    contextWindow: contextWindow ?? resolveContextWindow(model)
  }
}
