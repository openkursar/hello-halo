import type { RouteModuleMeta } from './_meta-types'

export const MODULE: RouteModuleMeta = {
  file: 'ai-sources',
  routes: {
    'POST /api/ai-sources/switch-source': {
      expose: 'ai',
      group: 'settings',
      summary: 'Switch to a different configured model source',
      body: '{"sourceId":"<sourceId — a uuid from GET /api/config>"}',
      returns: '{"success":true,"data":{"currentId":"<uuid>","currentModel":"..."}}',
      impact: 'reversible',
      notes: [
        'Picks among sources the user already configured. It cannot create one or change a key.',
        'Applies to what Halo runs next, including this assistant. Switch back the same way.',
        '"Source not found" = wrong sourceId; read the configured list from GET /api/config first.',
      ].join('\n'),
    },

    'POST /api/ai-sources/set-model': {
      expose: 'ai',
      group: 'settings',
      summary: 'Switch the model within the current source',
      body: '{"modelId":"deepseek-flash"}',
      returns: '{"success":true,"data":{"currentId":"<uuid>","currentModel":"deepseek-flash"}}',
      impact: 'reversible',
      notes: 'Applies to what Halo runs next, including this assistant. Switch back the same way.',
    },

    // Creating a source cannot avoid a plaintext apiKey in the body, which
    // would mean asking the user to paste a key into the conversation.
    'POST /api/ai-sources/image-settings': { expose: 'internal' },
    'POST /api/ai-sources/sources': { expose: 'internal' },

    'PUT /api/ai-sources/sources/:sourceId': {
      expose: 'ai',
      group: 'settings',
      summary: 'Edit a configured model source',
      body: '{"name":"Work account"}',
      returns: '{"success":true,"data":{...the full sources config, secret fields redacted}}',
      impact: 'reversible',
      notes: [
        'Merges field by field, so send only what changes. Leave apiKey out and the stored one is untouched — renaming a source or pointing it at a different model never needs the key.',
        'A source with managedBy "organization" always carries the organization sign-in\'s name; a name sent for it is ignored.',
        'Do not send apiKey through here. The route would take it, but a key typed into a conversation is a key the user cannot take back; changing one is Settings > AI Model.',
      ].join('\n'),
    },

    'DELETE /api/ai-sources/sources/:sourceId': {
      expose: 'ai',
      group: 'settings',
      summary: 'Delete a configured model source',
      returns: '{"success":true,"data":{...the remaining sources config, secret fields redacted}}',
      impact: 'irreversible',
      narrowerAlternative: 'POST /api/ai-sources/switch-source',
      notes: 'The stored API key goes with it, and no endpoint here can put one back — only the user can, in Settings > AI Model. Confirm before deleting.',
    },

    // The person's retry from the organization sign-in card.
    'POST /api/ai-sources/connect-organization-account': { expose: 'internal' },

    // A model picker opening; the result arrives as an event, never in the reply.
    'POST /api/ai-sources/refresh-stale-catalogs': { expose: 'internal' },

    'POST /api/model-capabilities/resolve': {
      expose: 'ai',
      group: 'settings',
      summary: 'Resolve a model id to its effective capabilities',
      body: '{"modelId":"deepseek-flash","overrides":{"deepseek-flash":{"contextWindow":128000}},"catalogCapability":{"contextWindow":128000,"maxOutputTokens":8192},"catalogSupportsVision":true}',
      returns: '{"success":true,"data":{"displayName":"...","provider":"...","contextWindow":128000,"maxOutputTokens":8192,"vision":true,"thinking":true}}',
      notes: [
        'All optional inputs are validated. Catalog data accepts only positive integer contextWindow and maxOutputTokens values within Halo runtime limits; catalogSupportsVision must be a boolean.',
        'Priority, highest first: user override, then a [1m] model-id suffix (contextWindow only), then catalog data reported by the account server, then a preset entry (exact or model-family), then built-in defaults.',
        'A context window above 200K is what opts the SDK into extended context — there is no separate switch. A model id ending in [1m] does the same.',
        'Returns 400 for a missing modelId or malformed capability data.',
      ].join('\n'),
    },

    'GET /api/model-capabilities/preset/:modelId': {
      expose: 'ai',
      group: 'settings',
      summary: 'Read the shipped capability preset for one model',
      returns: '{"success":true,"data":{"displayName":"...","provider":"...","contextWindow":128000,"maxOutputTokens":8192,"vision":false,"thinking":false}}',
      notes: [
        'An unknown model returns data:null with success:true — not a 404.',
        'Percent-encode a modelId that contains slashes.',
      ].join('\n'),
    },

    'GET /api/model-capabilities/all': {
      expose: 'ai',
      group: 'settings',
      summary: 'List what every known model supports (vision, tools, context)',
      returns: '{"success":true,"data":{"<modelId>":{...capability flags}}}',
      notes: 'Read-only presets. It does not say which model is currently in use.',
    },
  },
}
