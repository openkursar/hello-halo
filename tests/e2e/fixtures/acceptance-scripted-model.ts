/**
 * Model ids for the scripted model account. Halo SDK loads tools on demand only
 * for models on its on-demand list (`onDemandToolLoading` in
 * src/shared/data/model-capabilities.json); any other model has every tool
 * declared directly.
 */

/** Off the on-demand list. */
export const SCRIPTED_MODEL = 'gpt-4o'

/**
 * On the on-demand list, with the router wire of `gpt-4o`: not a reasoning
 * model (`max_tokens`), no reasoning-effort profile, vision on, thinking off.
 * Only its preset limits (200K/128K) and missing list price differ.
 */
export const ON_DEMAND_SCRIPTED_MODEL = 'gpt-5.3'
