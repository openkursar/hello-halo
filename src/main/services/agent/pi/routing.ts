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
export function routerExtension(model: string, baseUrl: string, limits: { contextWindow?: number; maxOutputTokens?: number },
  challenge: string, tools: readonly import('../mcp/types').SdkMcpToolDescriptor[],
  { maxTurns, excluded, required = [] }: { maxTurns?: number; excluded: string[]; required?: string[] }) {
  const definition = {
    name: 'Halo',
    baseUrl,
    api: 'anthropic-messages',
    apiKey: 'halo-session',
    models: [{
      // Reasoning-capable with `--thinking off`: Pi sends an explicit disabled
      // thinking block rather than omitting it, so the router can reshape it.
      id: model, name: model, reasoning: true, input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: limits.contextWindow ?? 128000,
      maxTokens: limits.maxOutputTokens ?? 8192,
    }],
  }
  return `export default function (pi) {
    const limit = ${JSON.stringify(maxTurns ?? null)}
    let rounds = 0
    pi.on('agent_settled', () => { rounds = 0 })
    pi.on('turn_end', (event, ctx) => {
      if (limit && event.toolResults.length && ++rounds >= limit) {
        ctx.ui.notify('halo:turn-limit:' + limit)
        ctx.abort()
      }
    })
    pi.on('tool_call', () => {
      if (limit && rounds >= limit) return { block: true, reason: 'Tool turn limit reached', terminate: true }
    })
    for (const tool of ${JSON.stringify(tools)}) {
      pi.registerTool({
        name: tool.name, label: tool.name, description: tool.description || tool.name,
        parameters: tool.inputSchema ?? { type: 'object', properties: {} },
        async execute(id, input, signal, update, ctx) {
          const reply = await ctx.ui.input(${JSON.stringify(`tools:${challenge}`)}, JSON.stringify({ name: tool.name, input, id }), { signal })
          if (!reply) throw new Error('Halo tool cancelled')
          const result = JSON.parse(reply)
          if (result.isError) throw new Error(result.content.map(block => block.text).join('\\n'))
          return result
        }
      })
    }
    const provider = ${JSON.stringify(definition)}
    let credential
    pi.on('session_start', (_, ctx) => {
      const excluded = ${JSON.stringify(excluded)}
      const required = ${JSON.stringify(required)}
      if (excluded.length || required.length) {
        const active = pi.getActiveTools()
        if (excluded.some(name => active.includes(name)) || required.some(name => !active.includes(name))) return
      }
      credential = ctx.ui.input(${JSON.stringify(challenge)})
    })
    pi.on('before_provider_headers', async (event, ctx) => {
      const key = await credential
      if (!key || ctx.model?.provider !== '${PI_PROVIDER}' || ctx.model.baseUrl !== provider.baseUrl) {
        ctx.abort()
        throw new Error('Pi session routing unavailable')
      }
      event.headers['x-api-key'] = key
    })
    pi.registerProvider("${PI_PROVIDER}", provider)
  }`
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
