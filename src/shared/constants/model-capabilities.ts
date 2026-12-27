/**
 * Model Capabilities — Capability Detection From Model IDs
 *
 * Provides unified query functions for capability inference from a model id
 * string. Currently covers:
 *   - Vision support: whether images reach a model as they are or as text
 *     read with on-device OCR, and whether the OpenAI-compat router strips
 *     image blocks.
 *   - Reasoning model detection: used by the OpenAI-compat router to pick the
 *     correct output-length parameter (`max_completion_tokens` for reasoning
 *     models, `max_tokens` otherwise). OpenAI rejects `max_tokens` on the
 *     o1/o3/o4-mini and gpt-5-thinking families with HTTP 400.
 *
 * Vision resolution order, from a model id alone (data lives in
 * src/shared/data/model-capabilities.json):
 *   1. `vision.exact` names only an input capability, without inferring limits.
 *      Otherwise use a full `models` entry, or a known entry followed
 *      by a `-` channel suffix (e.g. `deepseek-v4.1-flash-acme`) — a deliberate
 *      per-model statement (e.g. glm-5.3-flash is multimodal while the rest of
 *      the glm-5 family is not). A suffix that itself names a vision variant
 *      (`-vl`, `-vision`) is step 2's call. Proxy-prefixed ids fall through.
 *   2. `vision.allowlist` substring hit anywhere in the full id, proxy
 *      prefixes included (e.g. "-vl", "vision", "omni")
 *   3. `vision.blocklist` substring hit anywhere in the full id
 *      (e.g. "deepseek", "glm-4")
 *   4. Normalised-id preset entry — exact match, known name at a dash
 *      boundary, then longest-prefix `patterns` family default; consulted
 *      only when no substring signal fired
 *   5. Default: true (unknown models pass through, no false blocking)
 *
 * Callers holding an AI source use {@link resolveModelVision} instead: it adds
 * the per-model override layer on top and is the one answer every consumer
 * (renderer hint, backend config, image fallback) must share.
 */

import presetData from '../data/model-capabilities.json'
import type { AISource, ModelOption } from '../types/ai-sources'
import { CHATGPT_PROVIDER_ID, isAnthropicProvider } from './providers'
import { acceptsOfficialAudio, mediaProtocol } from './media-protocol'
import type {
  ModelCapability,
  ModelCapabilitiesPreset
} from '../types/model-capabilities'

// ─────────────────────────────────────────────────────────────────────────────
// Preset lookup — shared with ModelCapabilitiesService
// ─────────────────────────────────────────────────────────────────────────────

const preset = presetData as ModelCapabilitiesPreset

/**
 * Normalise a model ID so proxy-prefixed and case-variant IDs can match.
 *
 * Examples:
 *   "Pro/zai-org/GLM-4.7"  → "glm-4.7"
 *   "Claude-Opus-4-6"      → "claude-opus-4-6"
 *   "deepseek-chat"        → "deepseek-chat"
 */
function normalizeModelId(raw: string): string {
  // Strip everything before the last slash (proxy routing prefixes)
  const lastSlash = raw.lastIndexOf('/')
  return (lastSlash >= 0 ? raw.slice(lastSlash + 1) : raw).toLowerCase()
}

/** Normalised key → exact `models` entry */
const normalisedModels = new Map<string, ModelCapability>(
  Object.entries(preset.models).map(([key, cap]) => [key.toLowerCase(), cap])
)

interface StatedModel {
  /** Normalised table key the id matched, the whole id for an exact hit */
  name: string
  capability: ModelCapability
}

/**
 * The entry for a normalised id: the complete id, else the longest known model
 * name it extends at a dash boundary. A gateway channel suffix (`-acme`,
 * `-aliyun`) names the same model, so it carries the same per-model statement.
 */
function findStatedModel(normalized: string): StatedModel | null {
  const exact = normalisedModels.get(normalized)
  if (exact) return { name: normalized, capability: exact }
  // Right to left, so the longest known name wins
  for (let i = normalized.lastIndexOf('-'); i > 0; i = normalized.lastIndexOf('-', i - 1)) {
    const name = normalized.slice(0, i)
    const capability = normalisedModels.get(name)
    if (capability) return { name, capability }
  }
  return null
}

/** Pattern prefixes sorted longest-first so the most specific family wins */
const sortedPatterns: ReadonlyArray<{ prefix: string; cap: ModelCapability }> =
  Object.entries(preset.patterns ?? {})
    .map(([prefix, cap]) => ({ prefix: prefix.toLowerCase(), cap }))
    .sort((a, b) => b.prefix.length - a.prefix.length)

/**
 * Preset lookup for a wire model id: normalised exact match, known name at a
 * dash boundary, then longest-prefix pattern match, else null.
 *
 * Shared with ModelCapabilitiesService so the vision heuristic below and the
 * capability service always walk the same preset data.
 */
export function findModelPresetCapability(modelId: string): ModelCapability | null {
  return findModelPresetMatch(modelId)?.capability ?? null
}

/**
 * How the preset was reached, for callers that tell a deliberate per-model
 * statement from a family guess.
 *
 * An `exact` entry names one model deliberately, including a known name with
 * a gateway's `-` channel suffix. A `pattern` entry is only a family default —
 * Codex slugs like `gpt-5.6-sol` have no entry of their own and land on
 * `gpt-5`, whose window is not theirs.
 */
export interface ModelPresetMatch {
  kind: 'exact' | 'pattern'
  capability: ModelCapability
}

export function findModelPresetMatch(modelId: string): ModelPresetMatch | null {
  const normalized = normalizeModelId(modelId)
  const stated = findStatedModel(normalized)
  if (stated) return { kind: 'exact', capability: stated.capability }
  const pattern = sortedPatterns.find(p => normalized.startsWith(p.prefix))
  return pattern ? { kind: 'pattern', capability: pattern.cap } : null
}

/**
 * What the preset data says about a model id's vision support (file header
 * steps 1–4); undefined when nothing in it names the id.
 */
function statedVisionById(modelId: string): boolean | undefined {
  const lower = modelId.toLowerCase()

  // Exact variants override their family's blocklist, including same-family
  // routing prefixes (deepseek-ai/deepseek-flash) and a gateway channel
  // suffix (deepseek-v4.1-flash-acme). An unrelated family signal in the
  // prefix (deepseek-proxy/gpt-4o) still takes precedence, and so does a
  // suffix that names a vision variant (deepseek-v4-pro-vision-exp).
  const normalized = normalizeModelId(modelId)
  const visionId = normalized.endsWith('[1m]') ? normalized.slice(0, -4) : normalized
  const exact: Readonly<Record<string, boolean>> = presetData.vision.exact
  const vision = Object.hasOwn(exact, visionId) ? exact[visionId] : undefined
  const stated = findStatedModel(visionId)
  if (vision !== undefined || stated) {
    const prefix = lower.slice(0, lower.length - normalized.length)
    const suffix = stated ? normalized.slice(stated.name.length) : ''
    const prefixCarriesBlocklistSignal = preset.vision?.blocklist.some(
      p => prefix.includes(p) && !normalized.includes(p)
    )
    const suffixNamesVisionVariant = preset.vision?.allowlist.some(kw => suffix.includes(kw))
    if (!prefixCarriesBlocklistSignal && !suffixNamesVisionVariant) return vision ?? stated?.capability.vision
  }

  const lists = preset.vision
  if (lists?.allowlist.some(kw => lower.includes(kw))) return true
  if (lists?.blocklist.some(p => lower.includes(p))) return false

  return findModelPresetCapability(modelId)?.vision
}

function inferVisionSupport(modelId: string): boolean {
  return statedVisionById(modelId) ?? true
}

/**
 * Check if a model supports vision (image) input.
 *
 * Resolution order:
 *   1. Explicit ModelOption.supportsVision (provider or user set) — highest priority
 *   2. Id heuristic (see file header)
 *   3. Default true (unknown models pass through)
 */
export function supportsVision(model: ModelOption): boolean {
  if (model.supportsVision !== undefined) return model.supportsVision
  return inferVisionSupport(model.id)
}

/**
 * Check vision support by model ID alone.
 *
 * Used by the openai-compat router where only the request body's `model`
 * string is available (no `ModelOption` reference). Skips the explicit
 * `ModelOption.supportsVision` override — for full UI-facing checks use
 * {@link supportsVision} with the resolved ModelOption.
 *
 * Behavior matches {@link supportsVision} step 2-3 (id heuristic, default
 * true for unknown IDs).
 */
export function supportsVisionById(modelId: string | undefined | null): boolean {
  if (!modelId) return true
  return inferVisionSupport(modelId)
}

/**
 * Minimal shape {@link resolveModelVision} reads from an AI source. Declared
 * structurally so the renderer, the source manager and tests can all pass what
 * they hold without importing the full AISource type.
 */
export interface VisionCapabilitySource {
  modelOverrides?: Record<string, { vision?: boolean } | undefined>
  availableModels?: ModelOption[]
}

/**
 * Effective vision capability for `modelId` within `source` — the single
 * answer to "can this model accept image blocks".
 *
 * Renderer (input hint), source manager (backend config) and the image
 * fallback must agree: a split decision shows the user "images go through OCR"
 * while the request still carries image parts, which strict providers reject
 * outright. Every caller resolves through here.
 *
 * Resolution order:
 *   1. `modelOverrides[modelId].vision` — the user's Model Config setting, or
 *      a capability the provider's catalog declared. Keyed by the wire model
 *      id, the same key Model Config writes.
 *   2. Provider-declared `ModelOption.supportsVision`
 *   3. Id heuristic (see file header for the resolution order)
 */
export function resolveModelVision(
  source: VisionCapabilitySource | null | undefined,
  modelId: string | undefined | null
): boolean {
  return describeModelVision(source, modelId) ?? true
}

/**
 * The same chain as {@link resolveModelVision}, stopping before its final
 * default: undefined when neither the user, the provider nor the preset data
 * says whether the model accepts images. For display, where an unknown model
 * must read as unconfirmed rather than supported.
 */
export function describeModelVision(
  source: VisionCapabilitySource | null | undefined,
  modelId: string | undefined | null
): boolean | undefined {
  if (!modelId) return undefined

  const override = source?.modelOverrides?.[modelId]?.vision
  if (typeof override === 'boolean') return override

  const declared = source?.availableModels?.find(m => m.id === modelId)?.supportsVision
  if (typeof declared === 'boolean') return declared

  return statedVisionById(modelId)
}

/** A group has only the saved account; a single request also knows the provider's resolved wire. */
export function resolveModelAudioInput(
  source: AISource,
  modelId: string | undefined,
  apiType = source.apiType,
  backendDeclaration?: boolean
): boolean {
  if (!modelId || source.authType === 'delegated' || isAnthropicProvider(source.provider)) return false
  const protocol = source.authType === 'api-key' ? mediaProtocol(source.apiUrl) : undefined
  if (apiType === undefined) {
    if (source.authType === 'oauth' && source.provider === CHATGPT_PROVIDER_ID) apiType = 'responses'
    if (source.authType === 'api-key') {
      const endpoint = source.apiUrl?.trim().replace(/\/+$/, '')
      if (endpoint?.endsWith('/responses')) apiType = 'responses'
      else if (protocol || endpoint?.endsWith('/chat/completions') ||
        (endpoint && /^(?:https?:\/\/)?[^/?#\s]+(?:\/v1)?$/i.test(endpoint))) {
        // API-key roots and /v1 are normalized to Chat Completions by the host.
        apiType = 'chat_completions'
      }
    }
  }
  if (apiType !== 'responses' && apiType !== 'chat_completions') return false
  const id = modelId.replace(/\[1m\]$/, '')
  const models = source.availableModels
  const declared = models?.find(item => item.id === modelId)?.audioInput
    ?? (id !== modelId ? models?.find(item => item.id === id)?.audioInput : undefined)
  if (declared === false || backendDeclaration === false) return false
  if (protocol === 'gemini' && apiType !== 'chat_completions') return false
  if (protocol === 'dashscope' && (id.startsWith('qwen3-omni-flash') || (apiType === 'responses' && id.startsWith('qwen3.5-omni-')))) return false
  if (declared === true || backendDeclaration === true) return true
  if (protocol) return acceptsOfficialAudio(protocol, id, apiType)
  // Older ChatGPT accounts already saved input lists but did not project audio into the picker catalog.
  if (source.authType === 'oauth' && source.provider === CHATGPT_PROVIDER_ID) {
    const inputs = source.modelCatalogCache?.entries.find(entry => entry.slug === id)?.input_modalities
    if (Array.isArray(inputs)) return inputs.includes('audio')
  }
  return apiType === 'responses' && id === 'gpt-6.3-astra'
}

/**
 * Known reasoning model prefixes.
 *
 * OpenAI's reasoning family (o1/o3/o4 and GPT-5.x/GPT-6.x)
 * deprecates `max_tokens` and only accepts `max_completion_tokens`. Matching
 * these ids lets the OpenAI-compat router emit the right field and avoid an
 * upstream 400. Prefixes are matched with a token-boundary guard (see
 * {@link isReasoningModelById}) so substrings like "gpt-4o-1" are not trapped
 * and version suffixes (e.g. `-2024-12-17`, `-mini`) are still covered.
 */
const REASONING_MODEL_PREFIXES: string[] = [
  // OpenAI reasoning family — rejects max_tokens, accepts max_completion_tokens
  'o1', 'o3', 'o4',
  // GPT-5.x / GPT-6.x and the `chat-latest` alias — same restriction. These
  // normally reach OpenAI through /v1/responses, but a third-party gateway
  // that follows OpenAI's model naming still needs the right token field.
  'gpt-5', 'gpt-6', 'chat-latest'
]

/**
 * Check whether a model id belongs to a reasoning model that requires
 * `max_completion_tokens` instead of `max_tokens` on OpenAI-compatible
 * Chat Completions endpoints. Used by the openai-compat router where only
 * the request body's `model` string is available.
 */
export function isReasoningModelById(modelId: string | undefined | null): boolean {
  if (!modelId) return false
  const lower = modelId.toLowerCase()
  return REASONING_MODEL_PREFIXES.some((prefix) => {
    if (!lower.startsWith(prefix)) return false
    // Token-boundary guard: require end-of-string, '-', or '.' after the
    // prefix so substrings like "o1" in "gpt-4o-1" are not trapped.
    const next = lower[prefix.length]
    return next === undefined || next === '-' || next === '.'
  })
}

/**
 * Model families OpenAI serves only (or primarily) through the Responses API.
 *
 * GPT-5.x and GPT-6.x are Responses-first: their native host rejects several
 * Chat Completions parameters (notably `reasoning_effort` combined with
 * function tools), so when the configured endpoint belongs to api.openai.com
 * we must address `/v1/responses` even if the user only supplied the common
 * base URL (or the default `/v1/chat/completions`).
 *
 * Deliberately excludes GPT-4.x and older: those are Chat Completions models
 * and are out of scope for this compatibility switch.
 *
 * Accepts a wire id or a proxy-prefixed id such as `openai/gpt-6.2-astra`.
 */
export function isResponsesApiModelById(modelId: string | undefined | null): boolean {
  if (!modelId) return false
  const lower = modelId.toLowerCase()
  // Proxy prefixes (`openai/...`, `azure/...`) are not part of the model name.
  const bare = lower.slice(lower.lastIndexOf('/') + 1)

  const isFamily = (family: string): boolean => {
    if (!bare.startsWith(family)) return false
    const next = bare[family.length]
    return next === undefined || next === '-' || next === '.'
  }
  if (isFamily('gpt-5') || isFamily('gpt-6')) return true

  // Alias currently pointing at the GPT-5 generation on the native host.
  if (bare.startsWith('chat-latest')) {
    const next = bare['chat-latest'.length]
    return next === undefined || next === '-' || next === '.'
  }
  return false
}
