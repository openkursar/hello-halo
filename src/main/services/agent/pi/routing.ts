/**
 * Choose the model id pi is pinned to at launch.
 *
 * Pure and dependency-free so it can be tested without Electron: `options.ts`
 * owns the ambient reads, this owns the rule. The active source's model is the
 * wire id, sent verbatim: which dialect the endpoint speaks is decided by the
 * compat router from the source's URL, not guessed here from the id's spelling.
 */

/** Provider name pi is launched with; the loopback router speaks this dialect. */
export const PI_PROVIDER = 'halo-loopback'

// Pi resolves endpoints from its model registry, even for the Anthropic API.
// Register the selected Halo model without changing the user's models.json.
export function routerExtension(model: string, baseUrl: string, limits: { contextWindow?: number; maxOutputTokens?: number }) {
  const definition = {
    name: 'Halo',
    baseUrl,
    api: 'anthropic-messages',
    apiKey: '$HALO_PI_ROUTER_KEY',
    models: [{
      // Reasoning-capable with `--thinking off`: Pi sends an explicit disabled
      // thinking block rather than omitting it, so the router can reshape it.
      id: model, name: model, reasoning: true, input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: limits.contextWindow ?? 128000,
      maxTokens: limits.maxOutputTokens ?? 8192,
    }],
  }
  return `export default function (pi) { pi.registerProvider("${PI_PROVIDER}", ${JSON.stringify(definition)}) }`
}

/** Used when no source names a model at all. */
export const PI_FALLBACK_MODEL = 'claude-sonnet-4-20250514'

export function resolvePiModel(
  optionModel: string | undefined,
  credentialModel: string | undefined
): { model: string; fellBack: boolean } {
  const candidate = credentialModel || optionModel
  if (candidate) return { model: candidate, fellBack: false }
  return {
    model: process.env.HALO_PI_DEFAULT_MODEL || PI_FALLBACK_MODEL,
    fellBack: true,
  }
}
