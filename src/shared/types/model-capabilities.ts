/**
 * Model Capabilities - Type Definitions
 *
 * Describes what each model can do (context window, vision, thinking, etc.).
 * Separates model capability metadata from AI source/channel configuration.
 *
 * Design:
 *   - Preset data lives in src/shared/data/model-capabilities.json
 *   - Numeric presets are Halo's working budgets, not necessarily vendor maxima.
 *     Unknown models and broad brand defaults use 200K context / 64K output;
 *     specific model and generation entries may retain known lower limits.
 *   - Users can override any field per-model inside their AISource config
 *   - Priority, highest first: user override > `[1m]` id suffix (contextWindow
 *     only) > provider catalog data > preset entry (the complete id, a known
 *     name followed by a `-` channel suffix, then a family pattern) > built-in
 *     defaults. The account's server knows its own deployment, so its catalog
 *     data outranks every preset guess. Resolved in
 *     src/main/services/model-capabilities.service.ts.
 *   - Vision has its own resolution chain implemented in
 *     src/shared/constants/model-capabilities.ts — every consumer
 *     (renderer hint, backend config, image fallback) resolves through it.
 *   - `onDemandToolLoading` names, by model family and minimum version, the
 *     models whose Halo SDK sessions load tools on demand; anything else gets
 *     every tool declared. Matched in
 *     src/shared/constants/model-tool-loading.ts.
 *
 * TODO(shared/models): this concern is spread across seven files in four
 * directories — types/model-capabilities.ts, constants/model-capabilities.ts,
 * constants/model-runtime-limits.ts, constants/model-tool-loading.ts,
 * data/model-capabilities.json, model-catalog.ts and
 * model-capability-overrides.ts. Nothing in the paths
 * tells a newcomer where capability resolution lives. Fold them into
 * `src/shared/models/` (preset-lookup / runtime-limits / catalog / overrides /
 * types). Deferred deliberately: it is an import-only move touching many
 * unrelated files and does not belong in a behavioural change.
 */

import type { ReasoningEffortSetting } from '../constants/reasoning-effort'

/** Full capability description for a single model */
export interface ModelCapability {
  /** Human-readable model name */
  displayName: string
  /** Owning provider (e.g. 'deepseek', 'qwen', 'anthropic', 'openai') */
  provider: string
  /** Maximum context window in tokens */
  contextWindow: number
  /** Maximum output tokens per response */
  maxOutputTokens: number
  /** Whether the model accepts image input */
  vision: boolean
  /** Whether the model supports extended thinking / reasoning mode */
  thinking: boolean
  /**
   * Whether the model takes adaptive thinking (no token budget) on the
   * Anthropic Messages API. Absent = budget-based thinking.
   */
  adaptiveThinking?: boolean
}

/**
 * Model settings that exist only as a user choice.
 *
 * Deliberately outside {@link ModelCapability}: a value here is always
 * something the user typed, which is what lets the engine paths forward an
 * unrecognized level to the upstream instead of clamping it. A preset able to
 * declare one would send that unclamped value to users who never opted in.
 */
export interface UserModelSettings {
  /**
   * How hard this model should think while the chat "Deep Thinking" toggle is
   * on. Absent = Halo's default level.
   */
  reasoningEffort?: ReasoningEffortSetting
}

/** Provider-reported numeric limits from a model catalog. */
export interface CatalogModelCapability {
  contextWindow?: number
  maxOutputTokens?: number
}

/**
 * User-supplied partial override for a single model.
 * Only fields the user changes need to be present.
 */
export type ModelCapabilityOverride = Partial<ModelCapability> & UserModelSettings

/** Preset capability merged with catalog data and the user's own settings. */
export type ResolvedModelCapability = ModelCapability & UserModelSettings

/**
 * Substring lists driving the vision id-heuristic
 * (see shared/constants/model-capabilities.ts for the full chain).
 */
export interface VisionKeywordLists {
  /**
   * Substrings that mark a model vision-capable (e.g. "-vl", "vision").
   * Checked before the blocklist so entries like "glm-4v" are rescued from
   * the "glm-4" block entry.
   */
  allowlist: string[]
  /** Substrings that mark a model text-only (e.g. "deepseek", "glm-4") */
  blocklist: string[]
}

/** A model family whose versions from `minVersion` load tools on demand. */
export interface OnDemandToolLoadingFamily {
  /**
   * Regular expression matched from the start of the normalised id. Captures
   * the version as `major` and optional `minor`, and must end at a token
   * boundary so a lookalike id does not match.
   */
  pattern: string
  /** `[major]` or `[major, minor]`; an absent minor counts as 0. */
  minVersion: number[]
}

/**
 * Models that receive Halo SDK tools on demand rather than all declared up
 * front (see shared/constants/model-tool-loading.ts).
 */
export interface OnDemandToolLoadingLists {
  families: OnDemandToolLoadingFamily[]
}

/** Top-level structure of model-capabilities.json */
export interface ModelCapabilitiesPreset {
  /** Schema version for future migration support */
  version: number
  /** ISO date of when this preset was last updated */
  updatedAt: string
  /** Substring lists for the vision id-heuristic */
  vision?: VisionKeywordLists
  /** Not a per-model capability: Model Config neither shows nor overrides it. */
  onDemandToolLoading?: OnDemandToolLoadingLists
  /**
   * Prefix-based fallback patterns.
   * When no exact match exists in `models` — neither the complete id nor a
   * known name followed by a `-` channel suffix — the service tries the
   * longest matching prefix from this map. Useful for model families where
   * all variants share the same capabilities (e.g. all Claude Opus → 200K).
   */
  patterns?: Record<string, ModelCapability>
  /** Map of model ID → capability data */
  models: Record<string, ModelCapability>
}
