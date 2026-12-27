/**
 * Shared options for the Anthropic -> OpenAI request converters (Chat + Responses).
 */

import type { ReasoningEffortLevel, ReasoningEffortSetting } from '../../../../shared/constants/reasoning-effort'

export interface ConvertRequestOptions {
  /**
   * Explicit per-model vision capability set by the user in Model Config.
   * When defined, it overrides the name-based `supportsVisionById` heuristic
   * for the keep-or-strip-images decision. `undefined` = use the heuristic.
   */
  visionOverride?: boolean
  /** Only an explicit declaration for the selected wire protocol enables input_audio. */
  audioInput?: boolean
  /** Codex replays structured outputs from the Responses protocol. */
  nativeToolOutput?: boolean
  /**
   * Level the user set in Model Config. Carried alongside the request rather
   * than inside it: the Anthropic body can only express a token budget, so a
   * level put there would have to be guessed back out. `undefined` = infer
   * from the request.
   */
  reasoningEffort?: ReasoningEffortSetting
  /**
   * Level picked for this session (see `BackendRequestConfig`). Wins over
   * `reasoningEffort` and is clamped to what the upstream accepts.
   */
  pickedReasoningEffort?: ReasoningEffortLevel
  /**
   * Drop `stream_options` from a Responses request. OpenAI's first-party
   * `/v1/responses` endpoint rejects it (`Unknown parameter:
   * 'stream_options.include_usage'`); usage already arrives in
   * `response.completed`. Translation-style gateways (litellm and friends)
   * still need it, so the caller omits it only for the native host.
   */
  omitStreamOptions?: boolean
  autoResponses?: true
}
