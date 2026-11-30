/**
 * AISourceManager wiring tests. The manager is the seam between stored v2
 * sources and the router's BackendRequestConfig, so these pin the load-bearing
 * transforms callers depend on:
 *   - the API-key config gate (null when the secret is missing) and the
 *     openai-vs-anthropic URL normalization split;
 *   - buildLegacyOAuthConfig substituting an override model wholesale (the
 *     production 429 fix — derived fields must see the override, not source.model);
 *   - OAuth multi-account `_accounts` upsert keyed by user.uid;
 *   - single-source create/update, deleteSource current-id reassignment, and
 *     syncBuiltinModels skipping user-fetched lists.
 *
 * config.service is mocked with a mutable in-memory store; decryptString is the
 * identity so fixtures carry plaintext secrets; normalizeApiUrl / provider
 * constants stay REAL so URL/anthropic-detection behavior is exercised for real.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

const store = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
const saveConfig = vi.hoisted(() => vi.fn())
const proxyFetch = vi.hoisted(() => vi.fn())
const resetGroupSource = vi.hoisted(() => vi.fn())
vi.mock('../../../../src/main/services/proxy-fetch', () => ({ proxyFetch }))
vi.mock('../../../../src/main/openai-compat-router', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/openai-compat-router')>(),
  resetGroupSource,
}))
let uuidCounter = vi.hoisted(() => ({ n: 0 }))

vi.mock('../../../../src/main/foundation/config.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/foundation/config.service')>()
  return {
    ...actual,
    getConfig: vi.fn(() => store.value),
    saveConfig: (patch: Record<string, unknown>) => {
      store.value = { ...store.value, ...patch }
      saveConfig(patch)
    }
  }
})

// Identity decryption so plaintext fixture secrets survive getDecryptedAiSources.
vi.mock('../../../../src/main/foundation/secure-storage.service', () => ({
  decryptString: (s: string) => s
}))

vi.mock('../../../../src/main/services/ai-sources/auth-loader', () => ({
  loadAuthProvidersAsync: vi.fn(async () => [])
}))

const organizationTypes = vi.hoisted(() => ({ value: [] as string[] }))
vi.mock('../../../../src/main/foundation/product-config', () => ({
  loadProductConfig: vi.fn(() => ({ name: 'test', version: '0.0.0', authProviders: [] })),
  getOrganizationModelProviderTypes: vi.fn(() => organizationTypes.value)
}))

vi.mock('uuid', () => ({ v4: () => `uuid-${++uuidCounter.n}` }))

const { track } = vi.hoisted(() => ({ track: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track }
}))

import { AISourceManager } from '../../../../src/main/services/ai-sources/manager'
import { getConfig } from '../../../../src/main/foundation/config.service'
import type { AISource, AISourcesConfig, OAuthSourceConfig, OAuthStartResult } from '../../../../src/shared/types'
import type { ProviderResult } from '../../../../src/shared/interfaces'

function seed(config: Partial<AISourcesConfig>): void {
  store.value = {
    aiSources: { version: 2, currentId: null, sources: [], ...config }
  }
}

function apiKeySource(over: Partial<AISource>): AISource {
  return {
    id: 's1',
    name: 'src',
    provider: 'openai',
    authType: 'api-key',
    apiUrl: 'https://api.example.com',
    apiKey: 'sk-test',
    model: 'gpt-4o',
    availableModels: [],
    createdAt: 't',
    updatedAt: 't',
    ...over
  } as AISource
}

function oauthSource(over: Partial<AISource>): AISource {
  return {
    id: 'o1',
    name: 'oauth-src',
    provider: 'zhipu-coding-oauth',
    authType: 'oauth',
    apiUrl: '',
    accessToken: 'tok',
    refreshToken: 'ref',
    model: 'glm-4.6',
    availableModels: [{ id: 'glm-4.6', name: 'GLM 4.6' }],
    createdAt: 't',
    updatedAt: 't',
    ...over
  } as AISource
}

beforeEach(() => {
  store.value = {}
  uuidCounter.n = 0
  saveConfig.mockClear()
  proxyFetch.mockReset()
  track.mockClear()
})

describe('getBackendConfig — API key path', () => {
  it('returns null when the current api-key source has no apiKey', () => {
    seed({ currentId: 's1', sources: [apiKeySource({ apiKey: undefined })] })
    expect(new AISourceManager().getBackendConfig()).toBeNull()
  })

  it('normalizes an openai host-only URL to /v1/chat/completions', () => {
    seed({ currentId: 's1', sources: [apiKeySource({ apiUrl: 'api.openai.com', model: 'gpt-4o' })] })
    const bc = new AISourceManager().getBackendConfig()
    expect(bc).not.toBeNull()
    expect(bc!.url).toBe('http://api.openai.com/v1/chat/completions')
    expect(bc!.key).toBe('sk-test')
    expect(bc!.model).toBe('gpt-4o')
  })

  it.each([
    { provider: 'openai', apiType: undefined, url: 'https://api.example.com/v4/chat/completions' },
    { provider: 'anthropic', apiType: undefined, url: 'https://api.example.com/v4/' },
    { provider: 'custom', apiType: 'anthropic_passthrough', url: 'https://api.example.com/v4/v1/messages' },
  ] as const)('trims $provider endpoints before composing both backend descriptors', ({ provider, apiType, url }) => {
    const source = apiKeySource({ provider, apiType, apiUrl: '\u200B https://api.example.com/v4/\u00A0\uFEFF' })
    seed({ currentId: source.id, sources: [source] })
    const manager = new AISourceManager()

    expect(manager.getBackendConfig()).toMatchObject({ url, key: source.apiKey, model: source.model })
    expect(manager.getBackendConfigForSource(source.id, 'pinned-model')).toMatchObject({ url, key: source.apiKey, model: 'pinned-model' })
  })

  it('skips wire-format URL normalization for native anthropic (SDK appends /v1/messages)', () => {
    seed({
      currentId: 's1',
      sources: [apiKeySource({ provider: 'anthropic', apiUrl: 'https://api.anthropic.com/', model: 'claude-opus-4-6' })]
    })
    const bc = new AISourceManager().getBackendConfig()
    // Anthropic skips normalizeApiUrl entirely (only a protocol prefix is added
    // when missing), so the URL is passed through verbatim — trailing slash and all.
    expect(bc!.url).toBe('https://api.anthropic.com/')
  })
})

describe('getBackendConfigForSource — override model', () => {
  it('returns null when the OAuth source has no accessToken', () => {
    seed({ currentId: 'o1', sources: [oauthSource({ accessToken: undefined })] })
    expect(new AISourceManager().getBackendConfigForSource('o1', 'glm-5.2')).toBeNull()
  })

  it('fully substitutes the override model so the provider derives fields against it', () => {
    seed({
      currentId: 'o1',
      sources: [oauthSource({ model: 'glm-4.6', availableModels: [{ id: 'glm-5.2', name: 'x' }] })]
    })
    // zhipu-coding-oauth provider is registered by the manager; it echoes the
    // effective model into BackendRequestConfig.model.
    const bc = new AISourceManager().getBackendConfigForSource('o1', 'glm-5.2')
    expect(bc).not.toBeNull()
    expect(bc!.model).toBe('glm-5.2')
  })

  it('prepares real Copilot sessions for alternate pinned models without mixing accounts or defaults', async () => {
    const sources = ['copilot-model-a', 'copilot-model-b'].map(id => oauthSource({
      id, provider: 'github-copilot', model: 'gpt-4o',
      accessToken: `github-${id}`, refreshToken: `github-${id}`, tokenExpires: Date.now() + 3_600_000,
      availableModels: [{ id: 'gpt-4o', name: 'GPT' }, { id: 'claude-sonnet-4.6', name: 'Claude' }]
    }))
    seed({ currentId: sources[1].id, sources })
    proxyFetch.mockImplementation(async (url: string, options: RequestInit) => {
      const token = new Headers(options.headers).get('Authorization')!.split(' ')[1]
      const expiresAt = Math.floor(Date.now() / 1000) + 3600
      if (url.endsWith('/copilot_internal/v2/token')) {
        return Response.json({ token: `copilot-${token}`, expires_at: expiresAt, endpoints: { api: `https://${token}.example.invalid` } })
      }
      if (url.endsWith('/models/session')) {
        const model = JSON.parse(options.body as string).auto_mode.model_hints[0]
        return Response.json({ session_token: `session-${token}-${model}`, selected_model: model,
          available_models: ['gpt-4o', 'claude-sonnet-4.6'], expires_at: expiresAt })
      }
      throw new Error(`Unexpected Copilot request: ${url}`)
    })
    const mgr = new AISourceManager()
    const prepared = await Promise.all([
      mgr.ensureValidToken(sources[0].id, 'gpt-4o'),
      mgr.ensureValidToken(sources[0].id, 'claude-sonnet-4.6'),
      mgr.ensureValidToken(sources[1].id, 'claude-sonnet-4.6')
    ])
    expect(prepared.every(result => result.success)).toBe(true)
    expect(mgr.getBackendConfigForSource(sources[0].id, 'gpt-4o')).toMatchObject({
      sourceId: sources[0].id, model: 'gpt-4o', key: `copilot-github-${sources[0].id}`,
      headers: { 'copilot-session-token': `session-copilot-github-${sources[0].id}-gpt-4o` }
    })
    expect(mgr.getBackendConfigForSource(sources[0].id, 'claude-sonnet-4.6')).toMatchObject({
      sourceId: sources[0].id, model: 'claude-sonnet-4.6', apiType: 'anthropic_passthrough',
      headers: { 'copilot-session-token': `session-copilot-github-${sources[0].id}-claude-sonnet-4.6` }
    })
    expect(mgr.getBackendConfigForSource(sources[1].id, 'claude-sonnet-4.6')).toMatchObject({
      sourceId: sources[1].id, key: `copilot-github-${sources[1].id}`,
      headers: { 'copilot-session-token': `session-copilot-github-${sources[1].id}-claude-sonnet-4.6` }
    })
    expect(mgr.getSourceConfig(sources[0].id)?.model).toBe('gpt-4o')
    expect((store.value.aiSources as AISourcesConfig).currentId).toBe(sources[1].id)
    expect(proxyFetch.mock.calls.filter(([url]) => url.endsWith('/copilot_internal/v2/token'))).toHaveLength(2)
    expect(proxyFetch.mock.calls.filter(([url]) => url.endsWith('/models/session'))).toHaveLength(3)
    expect((await mgr.ensureValidToken(sources[0].id, 'claude-sonnet-4.6')).success).toBe(true)
    expect(proxyFetch).toHaveBeenCalledTimes(5)
  })
})

describe('account-scoped persisted routing', () => {
  it('reconstructs each account catalog and identity without a shared startup cache', () => {
    vi.stubGlobal('process', { ...process, getSystemVersion: () => '15.1' })
    const make = (id: string, summary: boolean, lite: boolean) => oauthSource({
      id, provider: 'chatgpt', user: { name: id, uid: id }, model: 'same-model', accessToken: `token-${id}`,
      modelCatalogCache: { provider: 'chatgpt', version: 1, fetchedAt: '2026-01-01', entries: [{
        slug: 'same-model', supports_reasoning_summary_parameter: summary, use_responses_lite: lite
      }] }
    })
    seed({ currentId: 'b', sources: [make('a', false, true), make('b', true, false)] })
    for (const mgr of [new AISourceManager(), new AISourceManager()]) {
      const a = mgr.getBackendConfigForSource('a')!
      const b = mgr.getBackendConfigForSource('b')!
      expect(a).toMatchObject({ sourceId: 'a', key: 'token-a', codexModelCapabilities: { reasoningSummary: false, responsesLite: true } })
      expect(b).toMatchObject({ sourceId: 'b', key: 'token-b', codexModelCapabilities: { reasoningSummary: true, responsesLite: false } })
      expect(a.headers?.['ChatGPT-Account-ID']).toBe('a')
      expect(b.headers?.['ChatGPT-Account-ID']).toBe('b')
      expect(mgr.getBackendConfigForSource('a')!.codexModelCapabilities).toEqual(a.codexModelCapabilities)
    }
    vi.unstubAllGlobals()
  })
})

describe('vision capability on the backend config', () => {
  // OAuth branches delegate config building to the provider, which knows
  // nothing about per-model capability. When they returned that config
  // untouched, every OAuth source silently lost its vision setting: the input
  // area announced OCR while the request still carried image blocks, and a
  // text-only upstream rejected the whole turn with HTTP 400.
  it('stamps the per-model override onto an OAuth source config', () => {
    seed({
      currentId: 'o1',
      sources: [oauthSource({
        model: 'glm-4.6',
        modelOverrides: { 'glm-4.6': { vision: true } }
      })]
    })
    expect(new AISourceManager().getBackendConfig()!.visionOverride).toBe(true)
  })

  it('stamps the override for the effective model on the per-source path', () => {
    seed({
      currentId: 'o1',
      sources: [oauthSource({
        model: 'glm-4.6',
        availableModels: [{ id: 'glm-4.6', name: 'GLM 4.6' }, { id: 'glm-5.2', name: 'GLM 5.2' }],
        modelOverrides: { 'glm-4.6': { vision: true }, 'glm-5.2': { vision: false } }
      })]
    })
    const bc = new AISourceManager().getBackendConfigForSource('o1', 'glm-5.2')
    expect(bc!.visionOverride).toBe(false)
  })

  it('falls back to the id heuristic when the source declares nothing', () => {
    seed({ currentId: 'o1', sources: [oauthSource({ model: 'glm-4.6' })] })
    expect(new AISourceManager().getBackendConfig()!.visionOverride).toBe(false)
  })

  it('honors the provider-declared model flag on an api-key source', () => {
    seed({
      currentId: 's1',
      sources: [apiKeySource({
        model: 'minimax-m2',
        availableModels: [{ id: 'minimax-m2', name: 'MiniMax M2', supportsVision: true }]
      })]
    })
    expect(new AISourceManager().getBackendConfig()!.visionOverride).toBe(true)
  })
})

describe('OAuth multi-account _accounts upsert', () => {
  async function loginWithAccounts(mgr: AISourceManager, accounts: Array<{ key: string; label: string; id: string }>) {
    // Register a stub provider whose completeLogin returns the _accounts payload,
    // so completeOAuthLogin drives handleOAuthLoginSuccess without real OAuth.
    ;(mgr as unknown as { providers: Map<string, unknown> }).providers.set('acct-prov', {
      type: 'acct-prov',
      startLogin: vi.fn(async () => ({ success: true, data: { loginUrl: 'https://example.com/login', state: 'state' } })),
      completeLogin: vi.fn(async () => ({
        success: true,
        data: {
          _accounts: accounts,
          _availableModels: ['m1'],
          _defaultModel: 'm1',
          _tokenData: { expiresAt: 999 }
        }
      })),
      getBackendConfig: vi.fn()
    })
    const start = await mgr.startOAuthLogin('acct-prov')
    await mgr.completeOAuthLogin('acct-prov', 'state', start.data!.loginId)
  }

  it('creates one source per account, keyed by uid, and selects the first', async () => {
    seed({ currentId: null, sources: [] })
    const mgr = new AISourceManager()
    await loginWithAccounts(mgr, [
      { key: 'k-a', label: 'Org A', id: 'acc-a' },
      { key: 'k-b', label: 'Org B', id: 'acc-b' }
    ])
    const saved = store.value.aiSources as AISourcesConfig
    expect(saved.sources).toHaveLength(2)
    expect(saved.sources.map(s => s.user?.uid).sort()).toEqual(['acc-a', 'acc-b'])
    expect(saved.currentId).toBe(saved.sources[0].id)
  })

  it('updates the matching source (by uid) on re-login instead of duplicating', async () => {
    seed({
      currentId: 'existing',
      sources: [
        oauthSource({
          id: 'existing',
          provider: 'acct-prov' as never,
          user: { name: '', uid: 'acc-a' },
          name: 'Old Label',
          model: 'm1',
          availableModels: [{ id: 'm1', name: 'm1' }]
        })
      ]
    })
    const mgr = new AISourceManager()
    await loginWithAccounts(mgr, [{ key: 'k-a2', label: 'New Label', id: 'acc-a' }])
    const saved = store.value.aiSources as AISourcesConfig
    expect(saved.sources).toHaveLength(1)
    expect(saved.sources[0].id).toBe('existing')
    expect(saved.sources[0].name).toBe('Old Label')
    expect(saved.sources[0].accessToken).toBe('k-a2')
    // keepModel: current model still in the new list → preserved.
    expect(saved.sources[0].model).toBe('m1')
  })

  it('selects the newly added account, and signing in again to a listed one keeps the selection', async () => {
    const listed = oauthSource({ id: 'listed', provider: 'acct-prov' as never, user: { name: '', uid: 'acc-a' } })
    seed({ currentId: 'deepseek', sources: [apiKeySource({ id: 'deepseek' }), listed] })
    const mgr = new AISourceManager()
    await loginWithAccounts(mgr, [{ key: 'k-a2', label: 'Org A', id: 'acc-a' }])
    expect((store.value.aiSources as AISourcesConfig).currentId).toBe('deepseek')

    await loginWithAccounts(mgr, [{ key: 'k-a3', label: 'Org A', id: 'acc-a' }, { key: 'k-b', label: 'Org B', id: 'acc-b' }])
    const saved = store.value.aiSources as AISourcesConfig
    expect(saved.currentId).toBe(saved.sources.find(source => source.user?.uid === 'acc-b')!.id)
  })

  it('forgets what a group learned about an account that signs in again, and nothing about one just added', async () => {
    const listed = oauthSource({ id: 'listed', provider: 'acct-prov' as never, user: { name: '', uid: 'acc-a' } })
    seed({ currentId: 'listed', sources: [listed] })
    resetGroupSource.mockClear()
    await loginWithAccounts(new AISourceManager(), [{ key: 'k-a2', label: 'Org A', id: 'acc-a' }, { key: 'k-b', label: 'Org B', id: 'acc-b' }])
    expect(resetGroupSource.mock.calls).toEqual([['listed']])
  })
})

describe('OAuth login catalog reported in the overrides shape', () => {
  it('stores the server values on the models, not as the user\'s settings', async () => {
    seed({ currentId: null, sources: [] })
    const mgr = new AISourceManager()
    ;(mgr as unknown as { providers: Map<string, unknown> }).providers.set('acct-prov', {
      type: 'acct-prov',
      startLogin: vi.fn(async () => ({ success: true, data: { loginUrl: 'https://example.com/login', state: 'state' } })),
      completeLogin: vi.fn(async () => ({
        success: true,
        data: {
          _accounts: [{ key: 'k', label: 'Org', id: 'acc' }],
          _availableModels: ['m1'],
          _defaultModel: 'm1',
          _modelOverrides: { m1: { displayName: 'Model One', contextWindow: 128000, vision: true } },
          _tokenData: { expiresAt: 999 }
        }
      })),
      getBackendConfig: vi.fn()
    })
    const start = await mgr.startOAuthLogin('acct-prov')
    await mgr.completeOAuthLogin('acct-prov', 'state', start.data!.loginId)

    const saved = (store.value.aiSources as AISourcesConfig).sources[0]
    expect(saved.availableModels).toEqual([
      { id: 'm1', name: 'Model One', capabilities: { contextWindow: 128000 }, supportsVision: true }
    ])
    expect(saved.modelOverrides).toBeUndefined()
  })
})

describe('single-source create / update / delete', () => {
  async function login(mgr: AISourceManager, uid: string) {
    ;(mgr as unknown as { providers: Map<string, unknown> }).providers.set('single-prov', {
      type: 'single-prov',
      startLogin: vi.fn(async () => ({ success: true, data: { loginUrl: 'https://example.com/login', state: 'state' } })),
      completeLogin: vi.fn(async () => ({
        success: true,
        user: { name: 'U' },
        data: { _availableModels: ['m1'], _defaultModel: 'm1', _tokenData: { accessToken: 'at', refreshToken: 'rt', expiresAt: 1, uid } }
      })),
      getBackendConfig: vi.fn()
    })
    const start = await mgr.startOAuthLogin('single-prov')
    await mgr.completeOAuthLogin('single-prov', 'state', start.data!.loginId)
  }

  it('creates a new OAuth source when none exists for the provider', async () => {
    seed({ currentId: null, sources: [] })
    const mgr = new AISourceManager()
    await login(mgr, 'u1')
    const saved = store.value.aiSources as AISourcesConfig
    expect(saved.sources).toHaveLength(1)
    expect(saved.sources[0].provider).toBe('single-prov')
    expect(saved.currentId).toBe(saved.sources[0].id)
  })

  it('keeps a ChatGPT account overlay and selected model on offline re-login', async () => {
    const cache = { provider: 'chatgpt' as const, version: 1 as const, fetchedAt: '2026-01-01', entries: [
      { slug: 'gpt-6-sol', visibility: 'hide' }, { slug: 'account-only', display_name: 'Account model', visibility: 'list' }
    ] }
    seed({ currentId: 'ex', sources: [oauthSource({
      id: 'ex', provider: 'chatgpt', model: 'account-only', user: { name: 'U', uid: 'u' },
      availableModels: [{ id: 'account-only', name: 'Account model' }], modelCatalogCache: cache
    })] })
    const mgr = new AISourceManager()
    await (mgr as unknown as { ensureInitialized(): Promise<void> }).ensureInitialized()
    ;(mgr as unknown as { providers: Map<string, unknown> }).providers.set('chatgpt', {
      type: 'chatgpt',
      startLogin: vi.fn(async () => ({ success: true, data: { loginUrl: 'https://example.com/login', state: 'state' } })),
      completeLogin: vi.fn(async () => ({ success: true, data: { user: { name: 'U' },
        _availableModels: ['gpt-6-sol'], _catalogDegraded: true, _defaultModel: 'gpt-6-sol',
        _tokenData: { accessToken: 'new-token', refreshToken: 'rt', expiresAt: 1, uid: 'u' }
      } })),
      getOfflineConfig: vi.fn().mockReturnValue({ chatgpt: {
        availableModels: ['account-only', 'gpt-6-luna'], modelNames: { 'account-only': 'Account model' },
        degraded: true, catalogReconciled: true
      } }),
      getBackendConfig: vi.fn()
    })
    const start = await mgr.startOAuthLogin('chatgpt')
    await mgr.completeOAuthLogin('chatgpt', 'state', start.data!.loginId)
    const saved = (store.value.aiSources as AISourcesConfig).sources[0]
    expect(saved.model).toBe('account-only')
    expect(saved.availableModels.map(item => item.id)).toEqual(['account-only', 'gpt-6-luna'])
    expect(saved.modelCatalogCache).toEqual(cache)
    expect(saved.accessToken).toBe('new-token')
  })

  it('adds another account without replacing an unidentified existing account, and selects it', async () => {
    seed({ currentId: 'ex', sources: [oauthSource({ id: 'ex', provider: 'single-prov' as never })] })
    const mgr = new AISourceManager()
    await login(mgr, 'u2')
    const saved = store.value.aiSources as AISourcesConfig
    expect(saved.sources).toHaveLength(2)
    expect(saved.sources[0].id).toBe('ex')
    expect(saved.sources[0].accessToken).toBe('tok')
    expect(saved.sources[1].accessToken).toBe('at')
    expect(saved.currentId).toBe(saved.sources[1].id)
  })

  it('reassigns currentId to the first remaining source when the current one is deleted', () => {
    seed({
      currentId: 's1',
      sources: [apiKeySource({ id: 's1' }), apiKeySource({ id: 's2' })]
    })
    const mgr = new AISourceManager()
    const cfg = mgr.deleteSource('s1')
    expect(cfg.sources.map(s => s.id)).toEqual(['s2'])
    expect(cfg.currentId).toBe('s2')
  })

  it('sets currentId to null when the last source is deleted', () => {
    seed({ currentId: 's1', sources: [apiKeySource({ id: 's1' })] })
    const cfg = new AISourceManager().deleteSource('s1')
    expect(cfg.sources).toEqual([])
    expect(cfg.currentId).toBeNull()
  })
})

describe('independent OAuth account lifecycle', () => {
  function provider(mgr: AISourceManager, uid = 'a') {
    const stub = {
      type: 'test-oauth', displayName: 'Test OAuth',
      startLogin: vi.fn(async () => ({ success: true, data: { loginUrl: 'https://example.com/login', state: 'state' } })),
      completeLogin: vi.fn(async () => ({ success: true, data: {
        success: true, user: { name: `${uid}@example.com`, uid },
        _tokenData: { accessToken: `token-${uid}`, refreshToken: `refresh-${uid}`, expiresAt: 100, uid },
        _availableModels: ['m1'], _defaultModel: 'm1'
      } })),
      cancelLogin: vi.fn(async () => ({ success: true })),
      logout: vi.fn(async () => ({ success: true })),
      getBackendConfig: vi.fn(),
      checkTokenWithConfig: vi.fn((_config: unknown) => ({ valid: true, needsRefresh: true })),
      refreshTokenWithConfig: vi.fn(async (_config: unknown): Promise<ProviderResult<{
        accessToken: string; refreshToken: string; expiresAt: number
      }>> => ({ success: true, data: {
        accessToken: 'rotated', refreshToken: 'rotated-refresh', expiresAt: 500
      } }))
    }
    mgr.registerProvider(stub as never)
    return stub
  }
  function account(uid: string, id = uid) {
    return oauthSource({ id, provider: 'test-oauth', user: { uid, name: `${uid}@example.com` },
      accessToken: `token-${uid}`, refreshToken: `refresh-${uid}`, tokenExpires: 100 })
  }
  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(done => { resolve = done })
    return { promise, resolve }
  }

  it('a newer start supersedes a pending login and starts only after the old provider work drains', async () => {
    seed({ sources: [account('a')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const started = deferred<Awaited<ReturnType<typeof stub.startLogin>>>()
    stub.startLogin.mockReturnValueOnce(started.promise)
    const first = mgr.startOAuthLogin('test-oauth', 'a')
    await vi.waitFor(() => expect(stub.startLogin).toHaveBeenCalledTimes(1))
    const second = mgr.startOAuthLogin('test-oauth')
    await vi.waitFor(() => expect(stub.cancelLogin).toHaveBeenCalledTimes(1))
    expect(stub.startLogin).toHaveBeenCalledTimes(1)
    started.resolve({ success: true, data: { loginUrl: 'https://example.com/login', state: 'state' } })
    expect((await first).success).toBe(false)
    const current = await second
    expect(current.success).toBe(true)
    expect(stub.startLogin).toHaveBeenCalledTimes(2)
    // The superseded start cleaned its own late slot before the new one opened.
    expect(stub.cancelLogin).toHaveBeenCalledTimes(2)
    expect(stub.cancelLogin.mock.invocationCallOrder.at(-1)).toBeLessThan(stub.startLogin.mock.invocationCallOrder[1])
    expect(mgr.getOAuthLoginContext('test-oauth', current.data!.loginId)).not.toBeNull()
    await mgr.cancelOAuthLogin('test-oauth', current.data!.loginId)
  })

  it('a start that fails after the drain gave up on it leaves the login that superseded it intact', async () => {
    vi.useFakeTimers()
    try {
      seed({ sources: [] })
      const mgr = new AISourceManager()
      const stub = provider(mgr)
      const stuck = deferred<ProviderResult<OAuthStartResult>>()
      stub.startLogin.mockReturnValueOnce(stuck.promise as never)
      const first = mgr.startOAuthLogin('test-oauth')
      await vi.advanceTimersByTimeAsync(0)
      expect(stub.startLogin).toHaveBeenCalledTimes(1)
      const second = mgr.startOAuthLogin('test-oauth')
      // The drain waits 15 s for the stuck start, then lets the new login go ahead.
      await vi.advanceTimersByTimeAsync(16_000)
      const current = await second
      expect(current.success).toBe(true)
      expect(stub.startLogin).toHaveBeenCalledTimes(2)
      expect(stub.cancelLogin).toHaveBeenCalledTimes(1)

      stuck.resolve({ success: false, error: 'request timed out' })
      expect((await first).success).toBe(false)
      // Nothing of the failed start exists in the provider, so its late return must not clear the slot the new login holds.
      expect(stub.cancelLogin).toHaveBeenCalledTimes(1)
      expect(mgr.getOAuthLoginContext('test-oauth', current.data!.loginId)).not.toBeNull()
      expect((await mgr.completeOAuthLogin('test-oauth', 'state', current.data!.loginId)).success).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('joins a repeated completion of the same login and returns only public fields', async () => {
    seed({ sources: [account('a')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const finished = deferred<Awaited<ReturnType<typeof stub.completeLogin>>>()
    const payload = await stub.completeLogin()
    stub.completeLogin.mockClear().mockReturnValueOnce(finished.promise)
    const start = await mgr.startOAuthLogin('test-oauth', 'a')
    const first = mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)
    await vi.waitFor(() => expect(stub.completeLogin).toHaveBeenCalledTimes(1))
    const repeated = mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', 'foreign-login')).success).toBe(false)
    finished.resolve(payload)
    const complete = await first
    expect(await repeated).toEqual(complete)
    expect(JSON.stringify(complete)).not.toContain('token-a')
    expect(stub.completeLogin).toHaveBeenCalledTimes(1)
    expect(saveConfig).toHaveBeenCalledTimes(1)
    expect(mgr.getOAuthLoginContext('test-oauth', start.data!.loginId)).toBeNull()
  })

  it('a new start waits for a cancelled login to finish its provider cleanup', async () => {
    seed({ sources: [] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const start = await mgr.startOAuthLogin('test-oauth')
    const cleanup = deferred<{ success: boolean }>()
    stub.cancelLogin.mockReturnValueOnce(cleanup.promise)
    const cancelling = mgr.cancelOAuthLogin('test-oauth', start.data!.loginId)
    const next = mgr.startOAuthLogin('test-oauth')
    await Promise.resolve()
    expect(stub.startLogin).toHaveBeenCalledTimes(1)
    cleanup.resolve({ success: true })
    await cancelling
    const started = await next
    expect(started.success).toBe(true)
    expect(started.data!.loginId).not.toBe(start.data!.loginId)
    expect(stub.startLogin).toHaveBeenCalledTimes(2)
    await mgr.cancelOAuthLogin('test-oauth', started.data!.loginId)
  })

  it('refuses an expired login and lets a fresh one complete', async () => {
    seed({ sources: [account('a')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const start = await mgr.startOAuthLogin('test-oauth', 'a')
      now.mockReturnValue(1000 + 10 * 60_000)
      expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).success).toBe(false)
      expect(stub.completeLogin).not.toHaveBeenCalled()
      const next = await mgr.startOAuthLogin('test-oauth', 'a')
      expect(next.data!.loginId).not.toBe(start.data!.loginId)
      expect((await mgr.completeOAuthLogin('test-oauth', 'state', next.data!.loginId)).success).toBe(true)
    } finally { now.mockRestore() }
  })

  it('uses the selected store identity account without substituting a sibling when it cannot authenticate', async () => {
    seed({ currentId: 'b', sources: [account('a'), { ...account('b'), accessToken: '' }] })
    const mgr = new AISourceManager()
    provider(mgr)
    expect(mgr.getOAuthSource('test-oauth')?.id).toBe('b')
    expect(await mgr.getOAuthAccessToken('test-oauth')).toBeNull()
    expect(mgr.getOAuthIdentity('test-oauth')?.uid).toBe('b')
  })

  it.each([
    { stage: 'start', success: false, reason: 'provider rejected authorization' },
    { stage: 'start', success: true, reason: 'missing authorization context' },
    { stage: 'completion', success: false, reason: 'provider rejected authorization' },
    { stage: 'completion', success: true, reason: 'missing account credentials' }
  ])('logs a $stage provider result with success=$success without exposing its error payload', async ({ stage, success, reason }) => {
    seed({ sources: [account('a')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const failure = vi.fn(async () => ({ success, error: 'fixture-provider-secret' }))
      Object.assign(stub, stage === 'start' ? { startLogin: failure } : { completeLogin: failure })
      const start = await mgr.startOAuthLogin('test-oauth', 'a')
      const result = stage === 'start' ? start : await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)
      expect(result.success).toBe(false)
      expect(warning.mock.calls).toEqual([
        [`[AISourceManager] OAuth ${stage} failed: provider=test-oauth source=a ${reason}`]
      ])
      expect(JSON.stringify(warning.mock.calls)).not.toContain('fixture-provider-secret')
      expect(mgr.getOAuthLoginContext('test-oauth')).toBeNull()
      expect(mgr.getSourceConfig('a')?.accessToken).toBe('token-a')
    } finally {
      warning.mockRestore()
    }
  })

  it('logs unavailable OAuth providers at the owning start and completion decisions', async () => {
    seed({ sources: [] })
    const mgr = new AISourceManager()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect((await mgr.startOAuthLogin('unavailable')).success).toBe(false)
      expect((await mgr.completeOAuthLogin('unavailable', 'state')).success).toBe(false)
      expect(warning.mock.calls).toEqual([
        ['[AISourceManager] OAuth start refused: provider=unavailable source=new provider unavailable or unsupported'],
        ['[AISourceManager] OAuth completion refused: provider=unavailable provider unavailable or unsupported']
      ])
    } finally {
      warning.mockRestore()
    }
  })

  it('logs and discards a provider start that settles after cancellation', async () => {
    seed({ sources: [] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const pending = deferred<Awaited<ReturnType<typeof stub.startLogin>>>()
    stub.startLogin.mockReturnValueOnce(pending.promise)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const start = mgr.startOAuthLogin('test-oauth')
      await vi.waitFor(() => expect(stub.startLogin).toHaveBeenCalledTimes(1))
      await mgr.cancelOAuthLogin('test-oauth', 'uuid-1')
      pending.resolve({ success: true, data: { loginUrl: 'https://example.com/login', state: 'state' } })
      expect((await start).success).toBe(false)
      expect(warning.mock.calls).toEqual([
        ['[AISourceManager] Discarded OAuth start: provider=test-oauth source=new authorization cancelled']
      ])
      expect(mgr.getOAuthLoginContext('test-oauth')).toBeNull()
      expect((store.value.aiSources as AISourcesConfig).sources).toEqual([])
    } finally {
      warning.mockRestore()
    }
  })

  it.each([
    { state: 'missing source', source: null, reason: 'source not found' },
    { state: 'signed out', source: { ...account('a'), accessToken: '' }, reason: 'account is not signed in' },
    { state: 'missing provider', source: { ...account('a'), provider: 'unavailable' }, reason: 'provider=unavailable provider unavailable' }
  ])('logs token preparation refused for $state without credentials', async ({ source, reason }) => {
    seed({ sources: source ? [source] : [] })
    const mgr = new AISourceManager()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect((await mgr.ensureValidToken('a')).success).toBe(false)
      expect(warning.mock.calls).toEqual([
        [`[AISourceManager] Token preparation refused: source=a ${reason}`]
      ])
      expect(JSON.stringify(warning.mock.calls)).not.toMatch(/token-a|refresh-a/)
    } finally {
      warning.mockRestore()
    }
  })

  it('updates the matching verified account and returns no private token payload', async () => {
    seed({ currentId: 'b', sources: [account('a'), account('b')] })
    const mgr = new AISourceManager()
    provider(mgr)
    const start = await mgr.startOAuthLogin('test-oauth')
    const result = await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)
    expect(result).toMatchObject({ success: true, data: { sourceId: 'a', sourceIds: ['a'] } })
    expect(JSON.stringify(result)).not.toContain('token-a')
    expect((store.value.aiSources as AISourcesConfig).currentId).toBe('b')
    expect((store.value.aiSources as AISourcesConfig).sources).toHaveLength(2)
  })

  it('keeps two users in a shared ChatGPT workspace independent and preserves account routing', async () => {
    seed({ sources: [] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    for (const userId of ['user-a', 'user-b']) {
      const uid = JSON.stringify([userId, 'shared-workspace'])
      stub.completeLogin.mockResolvedValueOnce({ success: true, data: {
        success: true, user: { name: 'same@example.com', uid },
        _accountId: 'shared-workspace',
        _tokenData: { accessToken: userId, refreshToken: `refresh-${userId}`, expiresAt: 100, uid },
        _availableModels: ['same-model'], _defaultModel: 'same-model'
      } } as any)
      const start = await mgr.startOAuthLogin('test-oauth')
      expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).success).toBe(true)
    }
    const sources = (store.value.aiSources as AISourcesConfig).sources
    expect(sources).toHaveLength(2)
    expect(sources.map(source => source.user?.uid)).toEqual([
      JSON.stringify(['user-a', 'shared-workspace']), JSON.stringify(['user-b', 'shared-workspace'])
    ])
    expect(sources.every(source => source.accountId === 'shared-workspace')).toBe(true)
    stub.getBackendConfig.mockImplementation((config: any) => ({
      url: 'https://example.com', key: config['test-oauth'].accessToken, model: 'same-model',
      headers: { 'ChatGPT-Account-ID': config['test-oauth'].accountId }
    }))
    expect(mgr.getBackendConfigForSource(sources[0].id)?.headers?.['ChatGPT-Account-ID']).toBe('shared-workspace')
    expect(mgr.getBackendConfigForSource(sources[1].id)?.key).toBe('user-b')
  })

  it('rejects a different verified account during targeted reauthentication', async () => {
    seed({ currentId: 'a', sources: [account('a'), account('b')] })
    const mgr = new AISourceManager()
    provider(mgr, 'b')
    const start = await mgr.startOAuthLogin('test-oauth', 'a')
    const before = structuredClone(store.value)
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).success).toBe(false)
    expect(store.value).toEqual(before)
  })

  it('refuses an unverified identity when reauthenticating a known account', async () => {
    seed({ sources: [account('a')] })
    const mgr = new AISourceManager()
    provider(mgr, '')
    const start = await mgr.startOAuthLogin('test-oauth', 'a')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).success).toBe(false)
    expect(mgr.getSourceConfig('a')?.accessToken).toBe('token-a')
  })

  it('cannot bypass verified identity with an unchanged access token', async () => {
    seed({ sources: [account('a')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr, '')
    stub.completeLogin.mockResolvedValueOnce({ success: true, data: {
      success: true, user: { name: 'Unknown', uid: '' },
      _tokenData: { accessToken: 'token-a', refreshToken: 'refresh-a', expiresAt: 100, uid: '' },
      _availableModels: ['m1'], _defaultModel: 'm1'
    } })
    const start = await mgr.startOAuthLogin('test-oauth', 'a')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).success).toBe(false)
    expect(mgr.getSourceConfig('a')?.user?.uid).toBe('a')
  })

  it('preserves source id, custom name, selected model and overrides on targeted reauthentication', async () => {
    const a = { ...account('a'), name: 'My account', model: 'chosen', modelOverrides: { chosen: { contextWindow: 200000 } } }
    seed({ currentId: 'b', sources: [a, account('b')] })
    const mgr = new AISourceManager()
    provider(mgr)
    const start = await mgr.startOAuthLogin('test-oauth', 'a')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).success).toBe(true)
    expect((store.value.aiSources as AISourcesConfig).sources[0]).toMatchObject({
      id: 'a', name: 'My account', model: 'chosen', modelOverrides: a.modelOverrides
    })
  })

  it('supersedes a pending login for the same provider and a cancelled login never saves', async () => {
    seed({ sources: [] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const start = await mgr.startOAuthLogin('test-oauth')
    const newer = await mgr.startOAuthLogin('test-oauth')
    expect(newer.success).toBe(true)
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).success).toBe(false)
    await mgr.cancelOAuthLogin('test-oauth', newer.data!.loginId)
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', newer.data!.loginId)).success).toBe(false)
    expect(stub.cancelLogin).toHaveBeenCalledTimes(2)
    expect(stub.completeLogin).not.toHaveBeenCalled()
    expect((store.value.aiSources as AISourcesConfig).sources).toEqual([])
  })

  it('discards a cancelled in-flight completion and starts the next login only after it drains', async () => {
    seed({ sources: [] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const pending = deferred<Awaited<ReturnType<typeof stub.completeLogin>>>()
    stub.completeLogin.mockReturnValueOnce(pending.promise)
    const start = await mgr.startOAuthLogin('test-oauth')
    const completion = mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)
    await vi.waitFor(() => expect(stub.completeLogin).toHaveBeenCalledTimes(1))
    await mgr.cancelOAuthLogin('test-oauth', start.data!.loginId)
    const next = mgr.startOAuthLogin('test-oauth')
    await Promise.resolve()
    expect(stub.startLogin).toHaveBeenCalledTimes(1)
    pending.resolve({ success: true, data: { success: true, user: { name: 'a', uid: 'a' },
      _tokenData: { accessToken: 'token-a', refreshToken: 'r', expiresAt: 1, uid: 'a' },
      _availableModels: ['m1'], _defaultModel: 'm1' } })
    expect((await completion).success).toBe(false)
    expect((store.value.aiSources as AISourcesConfig).sources).toEqual([])
    const started = await next
    expect(started.success).toBe(true)
    await mgr.cancelOAuthLogin('test-oauth', started.data!.loginId)
  })

  it('single-flights refresh only for the same account and rejects stale writes after reauthentication', async () => {
    seed({ currentId: 'b', sources: [account('a'), account('b')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const pending = deferred<Awaited<ReturnType<typeof stub.refreshTokenWithConfig>>>()
    stub.refreshTokenWithConfig.mockReturnValueOnce(pending.promise)
    const first = mgr.ensureValidToken('a')
    const second = mgr.ensureValidToken('a')
    expect(stub.refreshTokenWithConfig).toHaveBeenCalledTimes(1)
    await mgr.ensureValidToken('b')
    expect(stub.refreshTokenWithConfig).toHaveBeenCalledTimes(2)
    const start = await mgr.startOAuthLogin('test-oauth', 'a')
    stub.completeLogin.mockResolvedValueOnce({ success: true, data: {
      success: true, user: { name: 'a@example.com', uid: 'a' },
      _tokenData: { accessToken: 'reauthenticated', refreshToken: 'new-refresh', expiresAt: 1000, uid: 'a' },
      _availableModels: ['m1'], _defaultModel: 'm1'
    } })
    await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)
    pending.resolve({ success: true, data: { accessToken: 'obsolete', refreshToken: 'old', expiresAt: 500 } })
    await Promise.all([first, second])
    expect(mgr.getSourceConfig('a')?.accessToken).toBe('reauthenticated')
    expect(mgr.getSourceConfig('b')?.accessToken).toBe('rotated')
  })

  it('prepares different models serially per account using the rotated credential', async () => {
    seed({ sources: [account('a'), account('b')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const firstRefresh = deferred<Awaited<ReturnType<typeof stub.refreshTokenWithConfig>>>()
    stub.refreshTokenWithConfig.mockReturnValueOnce(firstRefresh.promise)
    const first = mgr.ensureValidToken('a', 'model-one')
    const sameModel = mgr.ensureValidToken('a', 'model-one')
    const alternate = mgr.ensureValidToken('a', 'model-two')
    const sameAlternate = mgr.ensureValidToken('a', 'model-two')
    expect(stub.refreshTokenWithConfig).toHaveBeenCalledTimes(1)
    await mgr.ensureValidToken('b', 'model-two')
    expect(stub.refreshTokenWithConfig).toHaveBeenCalledTimes(2)
    firstRefresh.resolve({ success: true, data: { accessToken: 'rotated-a', refreshToken: 'rotated-refresh-a', expiresAt: 500 } })
    expect((await Promise.all([first, sameModel, alternate, sameAlternate])).every(result => result.success)).toBe(true)
    expect(stub.refreshTokenWithConfig).toHaveBeenCalledTimes(3)
    expect(stub.refreshTokenWithConfig.mock.calls.map(([config]) => {
      const source = (config as Record<string, OAuthSourceConfig>)['test-oauth']
      return [source.sourceId, source.model, source.accessToken]
    })).toEqual([
      ['a', 'model-one', 'token-a'], ['b', 'model-two', 'token-b'], ['a', 'model-two', 'rotated-a']
    ])
    expect(mgr.getSourceConfig('a')?.model).toBe('glm-4.6')
  })

  it('does not propagate a model-specific preparation failure to another model', async () => {
    seed({ sources: [account('a')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const firstRefresh = deferred<Awaited<ReturnType<typeof stub.refreshTokenWithConfig>>>()
    stub.refreshTokenWithConfig.mockReturnValueOnce(firstRefresh.promise)
    const first = mgr.ensureValidToken('a', 'unavailable-model')
    const alternate = mgr.ensureValidToken('a', 'available-model')
    firstRefresh.resolve({ success: false, error: 'Model unavailable' })
    expect((await first).success).toBe(false)
    expect((await alternate).success).toBe(true)
    expect(stub.refreshTokenWithConfig).toHaveBeenCalledTimes(2)
    expect(stub.refreshTokenWithConfig.mock.calls[1][0]).toMatchObject({
      'test-oauth': { sourceId: 'a', model: 'available-model', accessToken: 'token-a' }
    })
  })

  it('rechecks the effective model after waiting instead of rotating a valid OAuth token again', async () => {
    seed({ sources: [account('a')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    stub.checkTokenWithConfig.mockImplementation(config => ({
      valid: true,
      needsRefresh: (config as Record<string, OAuthSourceConfig>)['test-oauth'].accessToken === 'token-a'
    }))
    const firstRefresh = deferred<Awaited<ReturnType<typeof stub.refreshTokenWithConfig>>>()
    stub.refreshTokenWithConfig.mockReturnValueOnce(firstRefresh.promise)
    const first = mgr.ensureValidToken('a', 'model-one')
    const alternate = mgr.ensureValidToken('a', 'model-two')
    firstRefresh.resolve({ success: true, data: { accessToken: 'rotated-a', refreshToken: 'rotated-refresh-a', expiresAt: 500 } })
    expect((await Promise.all([first, alternate])).every(result => result.success)).toBe(true)
    expect(stub.refreshTokenWithConfig).toHaveBeenCalledTimes(1)
    expect(stub.checkTokenWithConfig.mock.calls[1][0]).toMatchObject({
      'test-oauth': { sourceId: 'a', model: 'model-two', accessToken: 'rotated-a' }
    })
  })

  it('does not prepare a queued alternate model after the account is deleted', async () => {
    seed({ sources: [account('a'), account('b')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const firstRefresh = deferred<Awaited<ReturnType<typeof stub.refreshTokenWithConfig>>>()
    stub.refreshTokenWithConfig.mockReturnValueOnce(firstRefresh.promise)
    const first = mgr.ensureValidToken('a', 'model-one')
    const alternate = mgr.ensureValidToken('a', 'model-two')
    mgr.deleteSource('a')
    firstRefresh.resolve({ success: true, data: { accessToken: 'obsolete', refreshToken: 'obsolete', expiresAt: 500 } })
    expect((await Promise.all([first, alternate])).every(result => !result.success)).toBe(true)
    expect(stub.refreshTokenWithConfig).toHaveBeenCalledTimes(1)
    expect(mgr.getSourceConfig('a')).toBeNull()
    expect(mgr.getSourceConfig('b')?.accessToken).toBe('token-b')
  })

  it('removes locally before async logout and a late refresh cannot restore the account', async () => {
    seed({ currentId: 'a', sources: [account('a'), account('b')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const pending = deferred<Awaited<ReturnType<typeof stub.refreshTokenWithConfig>>>()
    stub.refreshTokenWithConfig.mockReturnValueOnce(pending.promise)
    const refreshing = mgr.ensureValidToken('a')
    await mgr.logout('a')
    pending.resolve({ success: true, data: { accessToken: 'obsolete', refreshToken: 'r', expiresAt: 500 } })
    expect((await refreshing).success).toBe(false)
    expect(mgr.getSourceConfig('a')).toBeNull()
    expect(mgr.getSourceConfig('b')?.accessToken).toBe('token-b')
    expect(stub.cancelLogin).not.toHaveBeenCalled()
  })

  it('reuses the provider\'s only unverified account instead of adding another', async () => {
    seed({ sources: [] })
    const mgr = new AISourceManager()
    provider(mgr, '')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      for (let index = 0; index < 2; index++) {
        const start = await mgr.startOAuthLogin('test-oauth')
        expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).success).toBe(true)
      }
      const sources = (store.value.aiSources as AISourcesConfig).sources
      expect(sources).toHaveLength(1)
      expect(sources[0].name).toBe('test-oauth')
      expect(warning.mock.calls.at(-1)).toEqual([
        `[AISourceManager] OAuth login without verified account identity: provider=test-oauth reusing source=${sources[0].id}`
      ])
    } finally {
      warning.mockRestore()
    }
  })

  it('never overwrites a verified account with an unverified login', async () => {
    seed({ sources: [account('a')] })
    const mgr = new AISourceManager()
    provider(mgr, '')
    const start = await mgr.startOAuthLogin('test-oauth')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).success).toBe(true)
    const sources = (store.value.aiSources as AISourcesConfig).sources
    expect(sources).toHaveLength(2)
    expect(mgr.getSourceConfig('a')?.accessToken).toBe('token-a')
  })

  it('matches a stored account with a legacy identity on a fresh login instead of duplicating it', async () => {
    seed({ currentId: 'old', sources: [account('legacy-login', 'old'), account('other')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr, 'stable-id')
    stub.checkTokenWithConfig.mockReturnValue({ valid: true, needsRefresh: false })
    const verify = vi.fn(async (config: unknown) => {
      const token = (config as Record<string, OAuthSourceConfig>)['test-oauth'].accessToken
      return token === 'token-legacy-login' ? 'stable-id' : 'someone-else'
    })
    Object.assign(stub, { getAccountId: verify })
    const start = await mgr.startOAuthLogin('test-oauth')
    const result = await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)
    expect(result.data?.sourceIds).toEqual(['old'])
    expect(verify).toHaveBeenCalledTimes(2)
    const sources = (store.value.aiSources as AISourcesConfig).sources
    expect(sources).toHaveLength(2)
    expect(mgr.getSourceConfig('old')).toMatchObject({ user: { uid: 'stable-id' }, accessToken: 'token-stable-id' })
    expect(mgr.getSourceConfig('other')?.accessToken).toBe('token-other')
  })

  it('makes no identity request when the login matches a stored account exactly', async () => {
    seed({ sources: [account('a'), account('legacy', 'b')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const verify = vi.fn(async () => 'a')
    Object.assign(stub, { getAccountId: verify })
    const start = await mgr.startOAuthLogin('test-oauth')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).data?.sourceIds).toEqual(['a'])
    expect(verify).not.toHaveBeenCalled()
  })

  it('a stale login id cannot complete or cancel a newer authorization', async () => {
    seed({ sources: [] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    const old = await mgr.startOAuthLogin('test-oauth')
    await mgr.cancelOAuthLogin('test-oauth', old.data!.loginId)
    const current = await mgr.startOAuthLogin('test-oauth')
    await mgr.cancelOAuthLogin('test-oauth', old.data!.loginId)
    expect(mgr.getOAuthLoginContext('test-oauth', current.data!.loginId)).not.toBeNull()
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', old.data!.loginId)).success).toBe(false)
    expect(stub.completeLogin).not.toHaveBeenCalled()
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', current.data!.loginId)).success).toBe(true)
  })

  it('cannot restore a target account deleted during authorization', async () => {
    seed({ currentId: 'a', sources: [account('a'), account('b')] })
    const mgr = new AISourceManager()
    provider(mgr)
    const start = await mgr.startOAuthLogin('test-oauth', 'a')
    mgr.deleteSource('a')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).success).toBe(false)
    expect(mgr.getSourceConfig('a')).toBeNull()
    expect(mgr.getSourceConfig('b')?.accessToken).toBe('token-b')
  })

  it('migrates a legacy identity only after the provider verifies the old credential', async () => {
    seed({ sources: [account('legacy-name', 'a')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr, 'stable-id')
    const verify = vi.fn(async () => 'stable-id')
    Object.assign(stub, { getAccountId: verify })
    const start = await mgr.startOAuthLogin('test-oauth', 'a')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)).success).toBe(true)
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({
      'test-oauth': expect.objectContaining({ accessToken: 'token-legacy-name' })
    }))
    expect(mgr.getSourceConfig('a')).toMatchObject({ id: 'a', user: { uid: 'stable-id' } })
    expect((store.value.aiSources as AISourcesConfig).sources).toHaveLength(1)
  })

  it('rechecks target removal after awaiting legacy identity verification', async () => {
    seed({ sources: [account('legacy', 'a')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr, 'stable')
    const pending = deferred<string>()
    const verify = vi.fn(() => pending.promise)
    Object.assign(stub, { getAccountId: verify })
    const start = await mgr.startOAuthLogin('test-oauth', 'a')
    const completion = mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1))
    mgr.deleteSource('a')
    pending.resolve('stable')
    expect((await completion).success).toBe(false)
    expect(mgr.getSourceConfig('a')).toBeNull()
  })

  it('reauthenticates only the targeted organization from a multi-account provider result', async () => {
    seed({ currentId: 'b', sources: [account('a'), account('b')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    stub.completeLogin.mockResolvedValueOnce({ success: true, data: {
      success: true, _accounts: [
        { id: 'b', label: 'Org B', key: 'new-b' }, { id: 'a', label: 'Org A', key: 'new-a' }
      ], _availableModels: ['m1'], _defaultModel: 'm1', _tokenData: { expiresAt: 500 }
    } } as any)
    const start = await mgr.startOAuthLogin('test-oauth', 'a')
    const result = await mgr.completeOAuthLogin('test-oauth', 'state', start.data!.loginId)
    expect(result.data?.sourceIds).toEqual(['a'])
    expect(mgr.getSourceConfig('a')?.accessToken).toBe('new-a')
    expect(mgr.getSourceConfig('b')?.accessToken).toBe('token-b')
  })

  it('does not retain failed synchronous refreshes in the single-flight map', async () => {
    seed({ sources: [account('a')] })
    const mgr = new AISourceManager()
    const stub = provider(mgr)
    stub.refreshTokenWithConfig.mockImplementationOnce(() => { throw new Error('Unavailable') })
    expect((await mgr.ensureValidToken('a')).success).toBe(false)
    expect((await mgr.ensureValidToken('a')).success).toBe(true)
    expect(stub.refreshTokenWithConfig).toHaveBeenCalledTimes(2)
  })

  it('preserves API-key sentinels and refuses duplicate ids or client-created managed accounts', () => {
    seed({ sources: [apiKeySource({})] })
    const mgr = new AISourceManager()
    mgr.updateSource('s1', { apiKey: '***', name: 'Renamed' })
    expect(mgr.getSourceConfig('s1')?.apiKey).toBe('sk-test')
    expect(() => mgr.addSource(apiKeySource({}))).toThrow('Source already exists')
    expect(() => mgr.addSource(account('a'))).toThrow('Managed accounts must be added')
  })

  it('does not let API-key account edits claim or remove deployment ownership', () => {
    seed({ sources: [apiKeySource({ managedBy: 'server-env' })] })
    const mgr = new AISourceManager()
    mgr.addSource(apiKeySource({ id: 'new', managedBy: 'server-env' }))
    mgr.updateSource('new', { managedBy: 'server-env' })
    mgr.updateSource('s1', { managedBy: undefined, provider: 'other' })
    expect(mgr.getSourceConfig('new')?.managedBy).toBeUndefined()
    expect(mgr.getSourceConfig('s1')?.managedBy).toBe('server-env')
    expect(mgr.getSourceConfig('s1')?.provider).not.toBe('other')
  })

  it('metadata updates cannot replace managed credentials with stale values', () => {
    seed({ currentId: 'a', sources: [account('a')] })
    const mgr = new AISourceManager()
    mgr.updateSource('a', { name: 'Renamed', accessToken: 'stale', refreshToken: 'stale', user: { name: 'b', uid: 'b' } })
    expect(mgr.getSourceConfig('a')).toMatchObject({ name: 'Renamed', accessToken: 'token-a', user: { uid: 'a' } })
  })
})

describe('resolveRequestCredentials — the router\'s per-request credential', () => {
  function oauthProvider(mgr: AISourceManager) {
    const stub = {
      type: 'test-oauth', displayName: 'Test OAuth',
      startLogin: vi.fn(), completeLogin: vi.fn(), logout: vi.fn(),
      getBackendConfig: vi.fn((config: Record<string, OAuthSourceConfig>) => ({
        url: 'https://example.invalid/v1', key: config['test-oauth'].accessToken!, model: config['test-oauth'].model,
        headers: { Authorization: `Bearer ${config['test-oauth'].accessToken}` }
      })),
      checkTokenWithConfig: vi.fn((_config: unknown) => ({ valid: true, needsRefresh: false })),
      refreshTokenWithConfig: vi.fn(async (): Promise<ProviderResult<{ accessToken: string; refreshToken: string; expiresAt: number }>> => ({
        success: true, data: { accessToken: 'token-rotated', refreshToken: 'refresh-rotated', expiresAt: 900 }
      }))
    }
    mgr.registerProvider(stub as never)
    return stub
  }
  const source = (over: Partial<AISource> = {}) => oauthSource({ id: 'a', provider: 'test-oauth', accessToken: 'token-a', ...over })

  it('answers from memory within a minute and re-checks the account after it', async () => {
    seed({ sources: [source()] })
    const mgr = new AISourceManager()
    const stub = oauthProvider(mgr)
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      const first = await mgr.resolveRequestCredentials('a', 'm1')
      expect(first).toEqual({ key: 'token-a', headers: { Authorization: 'Bearer token-a' }, profileArn: undefined })
      expect(await mgr.resolveRequestCredentials('a', 'm1')).toBe(first)
      expect(stub.checkTokenWithConfig).toHaveBeenCalledTimes(1)
      now.mockReturnValue(61_000)
      stub.checkTokenWithConfig.mockReturnValueOnce({ valid: true, needsRefresh: true })
      expect((await mgr.resolveRequestCredentials('a', 'm1'))?.key).toBe('token-rotated')
      expect(mgr.getSourceConfig('a')?.accessToken).toBe('token-rotated')
    } finally { now.mockRestore() }
  })

  it('drops cached answers as soon as the account is written', async () => {
    seed({ sources: [source()] })
    const mgr = new AISourceManager()
    oauthProvider(mgr)
    expect((await mgr.resolveRequestCredentials('a'))?.key).toBe('token-a')
    store.value = { aiSources: { ...(store.value.aiSources as AISourcesConfig), sources: [source({ accessToken: 'token-relogin' })] } }
    expect((await mgr.resolveRequestCredentials('a'))?.key).toBe('token-a')
    mgr.updateSource('a', { name: 'Renamed' })
    expect((await mgr.resolveRequestCredentials('a'))?.key).toBe('token-relogin')
  })

  it('refuses a removed or signed-out account instead of reusing an encoded token', async () => {
    seed({ sources: [source(), source({ id: 'signed-out', accessToken: '' })] })
    const mgr = new AISourceManager()
    oauthProvider(mgr)
    await expect(mgr.resolveRequestCredentials('missing')).rejects.toThrow('This account was removed')
    await expect(mgr.resolveRequestCredentials('signed-out')).rejects.toThrow('signed out')
    await mgr.resolveRequestCredentials('a')
    mgr.deleteSource('a')
    await expect(mgr.resolveRequestCredentials('a')).rejects.toThrow('This account was removed')
  })

  it('keeps the session credential for API-key accounts and after a failed renewal, logging once per check', async () => {
    seed({ sources: [apiKeySource({ id: 'key' }), source()] })
    const mgr = new AISourceManager()
    const stub = oauthProvider(mgr)
    expect(await mgr.resolveRequestCredentials('key')).toBeNull()
    stub.checkTokenWithConfig.mockReturnValue({ valid: false, needsRefresh: true })
    stub.refreshTokenWithConfig.mockResolvedValue({ success: false, error: 'Network unavailable' } as never)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await mgr.resolveRequestCredentials('a')).toBeNull()
      expect(await mgr.resolveRequestCredentials('a')).toBeNull()
      expect(stub.refreshTokenWithConfig).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls.filter(([line]) => String(line).startsWith('[AISourceManager] Request credential not renewed'))).toHaveLength(1)
      expect(JSON.stringify(warn.mock.calls)).not.toContain('token-a')
    } finally { warn.mockRestore() }
  })
})

describe('refreshSourceConfig — token freshness and degraded catalogs', () => {
  interface CatalogProviderStub {
    refreshConfig: ReturnType<typeof vi.fn>
    checkTokenWithConfig: ReturnType<typeof vi.fn>
    refreshTokenWithConfig: ReturnType<typeof vi.fn>
    getOfflineConfig?: ReturnType<typeof vi.fn>
  }

  function registerProvider(
    mgr: AISourceManager,
    stub: Partial<CatalogProviderStub>
  ): CatalogProviderStub {
    const provider: CatalogProviderStub = {
      checkTokenWithConfig: vi.fn().mockReturnValue({ valid: true, needsRefresh: false }),
      refreshTokenWithConfig: vi.fn().mockResolvedValue({
        success: true,
        data: { accessToken: 'fresh-tok', refreshToken: 'fresh-ref', expiresAt: 999 }
      }),
      refreshConfig: vi.fn().mockResolvedValue({
        success: true,
        data: { 'catalog-prov': { availableModels: ['m1'], modelNames: { m1: 'M1' } } }
      }),
      ...stub
    }
    ;(mgr as unknown as { providers: Map<string, unknown> }).providers.set('catalog-prov', provider)
    return provider
  }

  function seedCatalogSource(over: Partial<AISource> = {}): void {
    seed({
      currentId: 'o1',
      sources: [
        oauthSource({
          provider: 'catalog-prov' as never,
          availableModels: [{ id: 'stored', name: 'Stored' }],
          modelOverrides: { stored: { contextWindow: 200000 } },
          ...over
        })
      ]
    })
  }

  it('renews an expired token before the provider calls its catalog endpoint', async () => {
    seedCatalogSource()
    const mgr = new AISourceManager()
    const provider = registerProvider(mgr, {
      checkTokenWithConfig: vi.fn().mockReturnValue({ valid: false, expiresIn: 0, needsRefresh: true })
    })

    await mgr.refreshSourceConfig('o1')

    expect(provider.refreshTokenWithConfig).toHaveBeenCalled()
    // The catalog call must see the rotated token, not the expired one on disk.
    expect(provider.refreshConfig).toHaveBeenCalled()
    const passedConfig = provider.refreshConfig.mock.calls[0][0] as Record<string, any>
    expect(passedConfig['catalog-prov'].accessToken).toBe('fresh-tok')
  })

  it('aborts without calling the provider when the token cannot be renewed', async () => {
    seedCatalogSource()
    const mgr = new AISourceManager()
    const provider = registerProvider(mgr, {
      checkTokenWithConfig: vi.fn().mockReturnValue({ valid: false, expiresIn: 0, needsRefresh: true }),
      refreshTokenWithConfig: vi.fn().mockResolvedValue({ success: false, error: 'refresh token revoked' })
    })

    const result = await mgr.refreshSourceConfig('o1')

    expect(result.success).toBe(false)
    expect(provider.refreshConfig).not.toHaveBeenCalled()
  })

  it('keeps stored models and capabilities when the provider served a fallback catalog', async () => {
    seedCatalogSource()
    const mgr = new AISourceManager()
    registerProvider(mgr, {
      refreshConfig: vi.fn().mockResolvedValue({
        success: true,
        data: {
          'catalog-prov': {
            availableModels: ['hardcoded'],
            modelNames: { hardcoded: 'Hardcoded' },
            modelOverrides: {},
            degraded: true
          }
        }
      })
    })

    const result = await mgr.refreshSourceConfig('o1')

    expect(result.success).toBe(true)
    const saved = store.value.aiSources as AISourcesConfig
    expect(saved.sources[0].availableModels.map(m => m.id)).toEqual(['stored'])
    expect(saved.sources[0].modelOverrides).toEqual({ stored: { contextWindow: 200000 } })
  })

  it('applies a reconciled offline catalog while preserving capabilities, selection and cache', async () => {
    const cache = { provider: 'chatgpt' as const, version: 1 as const, fetchedAt: '2026-01-01', entries: [{ slug: 'hidden', visibility: 'hide' }] }
    seedCatalogSource({
      model: 'stored',
      availableModels: [{ id: 'stored', name: 'Stored', supportsVision: false, capabilities: { contextWindow: 345678 } }],
      modelCatalogCache: cache
    })
    const mgr = new AISourceManager()
    const provider = registerProvider(mgr, {
      refreshConfig: vi.fn().mockResolvedValue({ success: true, data: { 'catalog-prov': {
        degraded: true, catalogReconciled: true, availableModels: ['stored', 'new-builtin'], model: 'new-builtin'
      } } })
    })
    const result = await mgr.refreshSourceConfig('o1')
    expect(result.data?.degraded).toBe(true)
    const saved = (store.value.aiSources as AISourcesConfig).sources[0]
    expect(saved.model).toBe('stored')
    expect(saved.availableModels[0]).toMatchObject({ supportsVision: false, capabilities: { contextWindow: 345678 } })
    expect(saved.availableModels.map(m => m.id)).toEqual(['stored', 'new-builtin'])
    expect(saved.modelCatalogCache).toEqual(cache)
    expect(saved.modelOverrides).toEqual({ stored: { contextWindow: 200000 } })
    const legacy = provider.refreshConfig.mock.calls[0][0]['catalog-prov']
    expect(legacy.modelCatalogCache).toEqual(cache)
    expect(legacy.modelVision).toEqual({ stored: false })
    expect(legacy.modelCapabilities).toEqual({ stored: { contextWindow: 345678 } })
  })

  it('reconstructs locally on token failure without calling the remote catalog', async () => {
    seedCatalogSource()
    const mgr = new AISourceManager()
    const provider = registerProvider(mgr, {
      checkTokenWithConfig: vi.fn().mockReturnValue({ valid: false, needsRefresh: true }),
      refreshTokenWithConfig: vi.fn().mockResolvedValue({ success: false, error: 'offline' }),
      getOfflineConfig: vi.fn().mockReturnValue({ 'catalog-prov': {
        degraded: true, catalogReconciled: true, availableModels: ['stored', 'new-builtin']
      } })
    })
    expect(await mgr.refreshSourceConfig('o1')).toEqual({ success: true, data: { degraded: true } })
    expect(provider.refreshConfig).not.toHaveBeenCalled()
    expect(provider.getOfflineConfig).toHaveBeenCalled()
    expect((store.value.aiSources as AISourcesConfig).sources[0].availableModels.map(m => m.id)).toContain('new-builtin')
  })

  it('persists a successful overlay and model metadata without turning capabilities into user overrides', async () => {
    seedCatalogSource()
    const cache = { provider: 'chatgpt' as const, version: 1 as const, fetchedAt: '2026-01-01', entries: [{ slug: 'hidden', visibility: 'hide' }] }
    const mgr = new AISourceManager()
    registerProvider(mgr, { refreshConfig: vi.fn().mockResolvedValue({ success: true, data: { 'catalog-prov': {
      availableModels: ['fetched'], modelNames: { fetched: 'Fetched' },
      modelCapabilities: { fetched: { contextWindow: 456789 } }, modelVision: { fetched: false }, modelCatalogCache: cache
    } } }) })
    expect((await mgr.refreshSourceConfig('o1')).data?.degraded).toBe(false)
    const saved = (store.value.aiSources as AISourcesConfig).sources[0]
    expect(saved.modelCatalogCache).toEqual(cache)
    expect(saved.availableModels).toEqual([{ id: 'fetched', name: 'Fetched', supportsVision: false, capabilities: { contextWindow: 456789 } }])
    expect(saved.modelOverrides).toEqual({ stored: { contextWindow: 200000 } })
  })

  it('reports degraded and failed sources independently in an aggregate refresh', async () => {
    seed({ sources: ['ok', 'cached', 'failed', 'threw'].map(id => oauthSource({ id })) })
    const mgr = new AISourceManager()
    vi.spyOn(mgr, 'refreshSourceConfig')
      .mockResolvedValueOnce({ success: true, data: { degraded: false } })
      .mockResolvedValueOnce({ success: true, data: { degraded: true } })
      .mockResolvedValueOnce({ success: false, error: 'offline' })
      .mockRejectedValueOnce(new Error('failed'))
    expect(await mgr.refreshAllConfigs()).toEqual({ degradedSourceIds: ['cached'], failedSourceIds: ['failed', 'threw'] })
  })

  it('discards a late catalog after credentials change without affecting another account', async () => {
    seedCatalogSource()
    const config = store.value.aiSources as AISourcesConfig
    config.sources.push(oauthSource({ id: 'other', provider: 'catalog-prov', accessToken: 'other-token' }))
    const mgr = new AISourceManager()
    let resolve!: (value: any) => void
    const pending = new Promise(done => { resolve = done })
    const provider = registerProvider(mgr, { refreshConfig: vi.fn().mockReturnValueOnce(pending) })
    const refresh = mgr.refreshSourceConfig('o1')
    await vi.waitFor(() => expect(provider.refreshConfig).toHaveBeenCalledTimes(1))
    ;(store.value.aiSources as AISourcesConfig).sources[0].accessToken = 'reauthenticated'
    resolve({ success: true, data: { 'catalog-prov': { availableModels: ['obsolete'], model: 'obsolete' } } })
    expect((await refresh).success).toBe(false)
    expect(mgr.getSourceConfig('o1')?.availableModels.map(model => model.id)).toEqual(['stored'])
    expect(mgr.getSourceConfig('other')?.accessToken).toBe('other-token')
  })

  it('single-flights concurrent catalog reads per source without blocking another account', async () => {
    seedCatalogSource()
    ;(store.value.aiSources as AISourcesConfig).sources.push(oauthSource({ id: 'other', provider: 'catalog-prov' }))
    const mgr = new AISourceManager()
    let resolve!: (value: any) => void
    const pending = new Promise(done => { resolve = done })
    const provider = registerProvider(mgr, { refreshConfig: vi.fn().mockReturnValueOnce(pending)
      .mockResolvedValue({ success: true, data: { 'catalog-prov': { availableModels: ['other-model'] } } }) })
    const first = mgr.refreshSourceConfig('o1')
    await vi.waitFor(() => expect(provider.refreshConfig).toHaveBeenCalledTimes(1))
    const second = mgr.refreshSourceConfig('o1')
    await mgr.refreshSourceConfig('other')
    expect(provider.refreshConfig).toHaveBeenCalledTimes(2)
    resolve({ success: true, data: { 'catalog-prov': { availableModels: ['latest'] } } })
    expect((await first).success).toBe(true)
    expect((await second).success).toBe(true)
    expect(mgr.getSourceConfig('o1')?.availableModels.map(model => model.id)).toEqual(['latest'])
    expect(mgr.getSourceConfig('other')?.availableModels.map(model => model.id)).toEqual(['other-model'])
    await mgr.refreshSourceConfig('o1')
    expect(provider.refreshConfig).toHaveBeenCalledTimes(3)
  })

  it('cannot save a catalog from an earlier authorization even when credentials are unchanged', async () => {
    seedCatalogSource({ user: { uid: 'account', name: 'Account' } })
    const mgr = new AISourceManager()
    let resolve!: (value: any) => void
    const pending = new Promise(done => { resolve = done })
    const provider = registerProvider(mgr, { refreshConfig: vi.fn().mockReturnValueOnce(pending) })
    Object.assign(provider, {
      startLogin: vi.fn(async () => ({ success: true, data: { state: 'state' } })),
      completeLogin: vi.fn(async () => ({ success: true, data: { success: true,
        user: { uid: 'account', name: 'Account' },
        _tokenData: { accessToken: 'tok', refreshToken: 'ref', expiresAt: 1, uid: 'account' },
        _availableModels: ['reauthenticated'], _defaultModel: 'reauthenticated'
      } }))
    })
    const refresh = mgr.refreshSourceConfig('o1')
    await vi.waitFor(() => expect(provider.refreshConfig).toHaveBeenCalledTimes(1))
    const start = await mgr.startOAuthLogin('catalog-prov', 'o1')
    expect((await mgr.completeOAuthLogin('catalog-prov', 'state', start.data!.loginId)).success).toBe(true)
    resolve({ success: true, data: { 'catalog-prov': {
      degraded: true, catalogReconciled: true, availableModels: ['obsolete']
    } } })
    expect((await refresh).success).toBe(false)
    expect(mgr.getSourceConfig('o1')?.availableModels.map(model => model.id)).toEqual(['reauthenticated'])
  })

  it('keeps user model and override edits made while a catalog request is in flight', async () => {
    seedCatalogSource({ model: 'stored' })
    const mgr = new AISourceManager()
    let resolve!: (value: any) => void
    const pending = new Promise(done => { resolve = done })
    const provider = registerProvider(mgr, { refreshConfig: vi.fn().mockReturnValueOnce(pending) })
    const refresh = mgr.refreshSourceConfig('o1')
    await vi.waitFor(() => expect(provider.refreshConfig).toHaveBeenCalledTimes(1))
    mgr.updateSource('o1', { model: 'chosen', modelOverrides: { chosen: { vision: true } } })
    resolve({ success: true, data: { 'catalog-prov': {
      availableModels: ['fetched'], model: 'fetched', modelOverrides: { fetched: { vision: false } }
    } } })
    expect((await refresh).success).toBe(true)
    expect(mgr.getSourceConfig('o1')).toMatchObject({ model: 'chosen', modelOverrides: { chosen: { vision: true } } })
  })

  it('writes the catalog when the provider reached its endpoint', async () => {
    seedCatalogSource()
    const mgr = new AISourceManager()
    registerProvider(mgr, {
      refreshConfig: vi.fn().mockResolvedValue({
        success: true,
        data: {
          'catalog-prov': {
            availableModels: ['fetched'],
            modelNames: { fetched: 'Fetched' },
            modelOverrides: { fetched: { contextWindow: 128000 } }
          }
        }
      })
    })

    await mgr.refreshSourceConfig('o1')

    const saved = store.value.aiSources as AISourcesConfig
    expect(saved.sources[0].availableModels).toEqual([
      { id: 'fetched', name: 'Fetched', capabilities: { contextWindow: 128000 } }
    ])
    expect(saved.sources[0].modelOverrides).toEqual({ stored: { contextWindow: 200000 } })
  })

  it('keeps the user\'s model settings when the server reports its own values', async () => {
    seedCatalogSource({
      availableModels: [{ id: 'fetched', name: 'Fetched' }],
      modelOverrides: { fetched: { contextWindow: 64000, maxOutputTokens: 4096 } }
    })
    const mgr = new AISourceManager()
    registerProvider(mgr, {
      refreshConfig: vi.fn().mockResolvedValue({
        success: true,
        data: {
          'catalog-prov': {
            availableModels: ['fetched'],
            modelNames: { fetched: 'Fetched' },
            modelOverrides: { fetched: { contextWindow: 128000, maxOutputTokens: 8192, vision: false } }
          }
        }
      })
    })

    await mgr.refreshSourceConfig('o1')

    const saved = (store.value.aiSources as AISourcesConfig).sources[0]
    expect(saved.modelOverrides).toEqual({ fetched: { contextWindow: 64000, maxOutputTokens: 4096 } })
    expect(saved.availableModels[0]).toMatchObject({
      capabilities: { contextWindow: 128000, maxOutputTokens: 8192 }, supportsVision: false
    })
  })

  it('drops server values an earlier refresh copied into the user\'s settings', async () => {
    seedCatalogSource({
      availableModels: [{ id: 'fetched', name: 'Fetched' }],
      modelOverrides: {
        fetched: { displayName: 'Fetched', contextWindow: 128000, vision: false },
        edited: { contextWindow: 32000, maxOutputTokens: 2048 }
      }
    })
    const mgr = new AISourceManager()
    registerProvider(mgr, {
      refreshConfig: vi.fn().mockResolvedValue({
        success: true,
        data: {
          'catalog-prov': {
            availableModels: ['fetched', 'edited'],
            modelNames: { fetched: 'Fetched', edited: 'Edited' },
            modelCapabilities: { fetched: { contextWindow: 128000 }, edited: { contextWindow: 32000 } },
            modelVision: { fetched: false }
          }
        }
      })
    })

    await mgr.refreshSourceConfig('o1')

    const saved = (store.value.aiSources as AISourcesConfig).sources[0]
    expect(saved.modelOverrides).toEqual({ edited: { maxOutputTokens: 2048 } })
  })

  it('saves a changed catalog and skips the write when nothing changed', async () => {
    seedCatalogSource()
    const mgr = new AISourceManager()
    registerProvider(mgr, { refreshConfig: vi.fn().mockResolvedValue({
      success: true, data: { 'catalog-prov': { availableModels: ['fetched'], modelNames: { fetched: 'Fetched' } } }
    }) })

    await mgr.refreshSourceConfig('o1')
    expect(saveConfig).toHaveBeenCalledTimes(1)

    await mgr.refreshSourceConfig('o1')
    expect(saveConfig).toHaveBeenCalledTimes(1)
  })

  it('does not save a fallback catalog that kept the stored list', async () => {
    seedCatalogSource()
    const mgr = new AISourceManager()
    registerProvider(mgr, { refreshConfig: vi.fn().mockResolvedValue({
      success: true, data: { 'catalog-prov': { availableModels: ['hardcoded'], degraded: true } }
    }) })
    await mgr.refreshSourceConfig('o1')
    expect(saveConfig).not.toHaveBeenCalled()
  })

  describe('refreshStaleCatalogs', () => {
    it('fetches each source once until it goes stale, whatever asks', async () => {
      seedCatalogSource()
      const mgr = new AISourceManager()
      const provider = registerProvider(mgr, {})
      await mgr.refreshStaleCatalogs('startup')
      await mgr.refreshStaleCatalogs('focus')
      await mgr.refreshStaleCatalogs('picker')
      expect(provider.refreshConfig).toHaveBeenCalledTimes(1)
    })

    it('retries a failed or fallback read at the next signal after the retry delay, not at once', async () => {
      vi.useFakeTimers()
      try {
        seedCatalogSource()
        const mgr = new AISourceManager()
        const provider = registerProvider(mgr, { refreshConfig: vi.fn().mockResolvedValue({
          success: true, data: { 'catalog-prov': { availableModels: ['hardcoded'], degraded: true } }
        }) })
        await mgr.refreshStaleCatalogs('startup')
        await mgr.refreshStaleCatalogs('focus')
        expect(provider.refreshConfig).toHaveBeenCalledTimes(1)
        vi.advanceTimersByTime(2 * 60_000)
        await mgr.refreshStaleCatalogs('focus')
        expect(provider.refreshConfig).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it('a forced refresh also counts, so the next signal does not repeat it', async () => {
      seedCatalogSource()
      const mgr = new AISourceManager()
      const provider = registerProvider(mgr, {})
      await mgr.refreshAllConfigs()
      await mgr.refreshStaleCatalogs('focus')
      expect(provider.refreshConfig).toHaveBeenCalledTimes(1)
    })

    it('refreshes sources in parallel and never rejects when one throws', async () => {
      seedCatalogSource()
      ;(store.value.aiSources as AISourcesConfig).sources.push(oauthSource({ id: 'other', provider: 'catalog-prov' as never }))
      const mgr = new AISourceManager()
      const provider = registerProvider(mgr, { refreshConfig: vi.fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValue({ success: true, data: { 'catalog-prov': { availableModels: ['m1'] } } }) })
      await expect(mgr.refreshStaleCatalogs('startup')).resolves.toBeUndefined()
      expect(provider.refreshConfig).toHaveBeenCalledTimes(2)
    })
  })
})

describe('user-initiated switch telemetry', () => {
  it('reports settings.source_switch only on the tracked wrapper, not the raw setter', () => {
    seed({
      currentId: 's1',
      sources: [apiKeySource({ id: 's1' }), apiKeySource({ id: 's2', name: 'other' })]
    })
    const mgr = new AISourceManager()

    mgr.setCurrentSource('s2')
    expect(track).not.toHaveBeenCalled()

    mgr.switchCurrentSource('s1')
    expect(track).toHaveBeenCalledWith('settings.source_switch', expect.objectContaining({
      sourceId: 's1',
      sourceName: 'src',
      provider: 'openai',
    }))
  })

  it('does not report a switch when the source id is unknown', () => {
    seed({ currentId: 's1', sources: [apiKeySource({ id: 's1' })] })
    const mgr = new AISourceManager()

    const result = mgr.switchCurrentSource('does-not-exist')

    expect(result.currentId).toBe('s1')
    expect(track).not.toHaveBeenCalled()
  })

  it('reports settings.model_switch with the switching source attribution', () => {
    seed({ currentId: 's1', sources: [apiKeySource({ id: 's1' })] })
    const mgr = new AISourceManager()

    mgr.switchCurrentModel('gpt-5')

    expect(track).toHaveBeenCalledWith('settings.model_switch', expect.objectContaining({
      sourceId: 's1',
      sourceName: 'src',
      provider: 'openai',
      modelName: 'gpt-5',
    }))
  })

  it('does not auto-select-report the delegated source created during login', async () => {
    seed({ currentId: null, sources: [] })
    const mgr = new AISourceManager()

    await mgr.upsertDelegatedSource('user@example.com')

    // upsertDelegatedSource auto-selects the source it just created/refreshed
    // via the raw setCurrentSource — that's bookkeeping, not a user choosing
    // among alternatives, so it must not appear as a switch event.
    expect(track).not.toHaveBeenCalled()
  })
})

describe('syncBuiltinModels (constructor)', () => {
  it('injects newly-added builtin models into a purely-builtin saved list', () => {
    // Only part of a vendor preset's builtin list saved → sync fills the rest.
    seed({
      currentId: 's1',
      sources: [apiKeySource({ provider: 'deepseek', availableModels: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] })]
    })
    new AISourceManager()
    const saved = store.value.aiSources as AISourcesConfig
    const ids = saved.sources[0].availableModels.map(m => m.id)
    expect(ids).toContain('deepseek-flash')
    expect(ids).toContain('deepseek-v4-pro')
    expect(saveConfig).toHaveBeenCalled()
  })

  it('preserves a saved list whose model is no longer in the current preset', () => {
    seed({
      currentId: 's1',
      sources: [apiKeySource({ provider: 'deepseek', availableModels: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }] })]
    })
    new AISourceManager()
    const saved = store.value.aiSources as AISourcesConfig
    expect(saved.sources[0].availableModels.map(m => m.id)).toEqual(['deepseek-v4-flash'])
    expect(saveConfig).not.toHaveBeenCalled()
  })

  it('leaves a user-fetched list untouched (contains a non-builtin model id)', () => {
    seed({
      currentId: 's1',
      sources: [apiKeySource({ provider: 'deepseek', availableModels: [{ id: 'deepseek-v4-flash', name: 'x' }, { id: 'my-custom-model', name: 'custom' }] })]
    })
    new AISourceManager()
    const saved = store.value.aiSources as AISourcesConfig
    expect(saved.sources[0].availableModels.map(m => m.id)).toEqual(['deepseek-v4-flash', 'my-custom-model'])
    // No dirty write from sync (constructor may still not save at all).
    expect(saveConfig).not.toHaveBeenCalled()
  })

  it('leaves a protocol entry list untouched when it has no builtin catalog', () => {
    seed({
      currentId: 's1',
      sources: [apiKeySource({ provider: 'openai', availableModels: [{ id: 'gpt-4o', name: 'GPT-4o' }] })]
    })
    new AISourceManager()
    const saved = store.value.aiSources as AISourcesConfig
    expect(saved.sources[0].availableModels.map(m => m.id)).toEqual(['gpt-4o'])
    expect(saveConfig).not.toHaveBeenCalled()
  })
})

describe('vendor presentation and withdrawn models', () => {
  function registerCatalogProvider(mgr: AISourceManager, refreshData: Record<string, unknown>, loginData?: Record<string, unknown>) {
    const provider = {
      type: 'catalog-prov',
      checkTokenWithConfig: vi.fn().mockReturnValue({ valid: true, needsRefresh: false }),
      refreshTokenWithConfig: vi.fn(),
      refreshConfig: vi.fn().mockResolvedValue({ success: true, data: { 'catalog-prov': refreshData } }),
      startLogin: vi.fn(async () => ({ success: true, data: { loginUrl: 'https://example.com/login', state: 'state' } })),
      completeLogin: vi.fn(async () => ({
        success: true,
        data: { _tokenData: { accessToken: 'tok-2', refreshToken: 'ref-2', expiresAt: 1, uid: 'u1' }, user: { name: 'U' }, ...loginData }
      })),
      getBackendConfig: vi.fn()
    }
    ;(mgr as unknown as { providers: Map<string, unknown> }).providers.set('catalog-prov', provider)
    return provider
  }

  const stored = () => (store.value.aiSources as AISourcesConfig).sources[0]

  function seedAccount(over: Partial<AISource> = {}) {
    seed({
      currentId: 'o1',
      sources: [oauthSource({
        provider: 'catalog-prov' as never,
        user: { name: 'U', uid: 'u1' },
        model: 'old',
        availableModels: [{ id: 'old', name: 'Old model' }, { id: 'kept', name: 'Kept', costMultiplier: 1 }],
        ...over
      })]
    })
  }

  it('stores the vendor presentation, records what the vendor withdrew and why the account model moved', async () => {
    seedAccount()
    const mgr = new AISourceManager()
    const provider = registerCatalogProvider(mgr, {
      availableModels: ['kept', 'auto', 'custom:a'],
      modelNames: { kept: 'Kept', auto: 'Auto', 'custom:a': 'Org model' },
      modelPresentation: {
        kept: { badge: { label: 'Night offer' }, costMultiplier: 0.5, regularCostMultiplier: 0.79 },
        'custom:a': { group: 'enterprise', costMultiplier: 'cheap' }
      },
      model: 'auto'
    })

    await mgr.refreshSourceConfig('o1')

    expect(provider.refreshConfig.mock.calls[0][0]['catalog-prov'].modelPresentation).toEqual({ kept: { costMultiplier: 1 } })
    expect(stored().availableModels).toEqual([
      { id: 'kept', name: 'Kept', badge: { label: 'Night offer' }, costMultiplier: 0.5, regularCostMultiplier: 0.79 },
      { id: 'auto', name: 'Auto' },
      { id: 'custom:a', name: 'Org model', group: 'enterprise' }
    ])
    expect(stored().model).toBe('auto')
    expect(stored().withdrawnModels).toEqual([{ id: 'old', name: 'Old model', at: expect.any(String) }])
    expect(stored().modelReplacement).toMatchObject({ from: 'old', fromName: 'Old model', to: 'auto' })
  })

  it('records nothing from a fallback list served while the vendor was unreachable', async () => {
    seedAccount()
    const mgr = new AISourceManager()
    registerCatalogProvider(mgr, { degraded: true, catalogReconciled: true, availableModels: ['kept'], model: 'kept' })

    await mgr.refreshSourceConfig('o1')

    expect(stored().availableModels.map(model => model.id)).toEqual(['kept'])
    expect(stored().withdrawnModels).toBeUndefined()
    expect(stored().modelReplacement).toBeUndefined()
  })

  it('stores presentation from a login and records withdrawals when an existing account signs in again', async () => {
    seedAccount()
    const mgr = new AISourceManager()
    registerCatalogProvider(mgr, {}, {
      _availableModels: ['kept', 'new'],
      _modelNames: { kept: 'Kept', new: 'New' },
      _modelPresentation: { new: { badge: { label: 'Free' }, costMultiplier: 0 } },
      _defaultModel: 'new'
    })
    const start = await mgr.startOAuthLogin('catalog-prov')
    await mgr.completeOAuthLogin('catalog-prov', 'state', start.data!.loginId)

    expect(stored().availableModels).toEqual([{ id: 'kept', name: 'Kept' }, { id: 'new', name: 'New', badge: { label: 'Free' }, costMultiplier: 0 }])
    expect(stored().model).toBe('old')
    expect(stored().withdrawnModels).toEqual([{ id: 'old', name: 'Old model', at: expect.any(String) }])
  })

  it('records no withdrawals when a sign-in sends no list and Halo fills in only the default model', async () => {
    seedAccount()
    const mgr = new AISourceManager()
    registerCatalogProvider(mgr, {}, { _availableModels: [], _defaultModel: 'new' })
    const start = await mgr.startOAuthLogin('catalog-prov')
    await mgr.completeOAuthLogin('catalog-prov', 'state', start.data!.loginId)

    expect(stored().availableModels.map(model => model.id)).toEqual(['new'])
    expect(stored().withdrawnModels).toBeUndefined()
  })

  it('clears the replacement note once the user picks a model, and ignores history sent by a client', () => {
    const history = [{ id: 'gone', name: 'Gone', at: '2026-10-21T10:00:00.000Z' }]
    seedAccount({ model: 'kept', withdrawnModels: history, modelReplacement: { from: 'old', fromName: 'Old model', to: 'kept', at: '2026-10-21T10:00:00.000Z' } })
    const mgr = new AISourceManager()

    mgr.updateSource('o1', { name: 'Renamed', withdrawnModels: [], modelReplacement: undefined })
    expect(stored().withdrawnModels).toEqual(history)
    expect(stored().modelReplacement).toBeDefined()

    mgr.setCurrentModel('kept')
    expect(stored().modelReplacement).toBeUndefined()
    expect(stored().withdrawnModels).toEqual(history)
  })
})

describe('load-balancing groups', () => {
  const group = (extra: Record<string, unknown> = {}) => ({
    id: 'g', name: 'Daily', strategy: 'priority', createdAt: 't', updatedAt: 't',
    members: [{ sourceId: 's1', modelId: 'm1' }, { sourceId: 's2', modelId: 'm1' }], ...extra,
  })
  const stored = () => store.value.aiSources as AISourcesConfig

  it('keeps groups and the chosen group when an account is added', () => {
    seed({ currentId: 's1', sources: [apiKeySource({ id: 's1' })], groups: [group()] as never, currentGroupId: 'g' })
    new AISourceManager().addSource(apiKeySource({ id: 's3' }))
    expect(stored().groups).toEqual([group()])
    expect(stored().currentGroupId).toBe('g')
  })

  it('takes a deleted account\'s models out of its groups and keeps the groups, even an empty one', () => {
    seed({
      currentId: 's1',
      sources: [apiKeySource({ id: 's1' }), apiKeySource({ id: 's2' })],
      groups: [group(), group({ id: 'only', name: 'Only', members: [{ sourceId: 's1', modelId: 'm1' }] })] as never,
      currentGroupId: 'g',
    })
    const cfg = new AISourceManager().deleteSource('s1')
    expect(cfg.groups?.map(item => [item.id, item.members.map(member => member.sourceId)])).toEqual([['g', ['s2']], ['only', []]])
    expect(cfg.currentGroupId).toBe('g')
    expect(stored()).toEqual(cfg)
  })

  it('saves account deletions and their group changes in the same snapshot', () => {
    seed({ currentId: 's1', sources: [apiKeySource({ id: 's1' }), apiKeySource({ id: 's2' }), apiKeySource({ id: 's3' })], groups: [group()] as never })
    const mgr = new AISourceManager()
    saveConfig.mockClear()
    mgr.deleteSource('s3')
    expect(saveConfig).toHaveBeenLastCalledWith({ aiSources: stored() })
    expect(stored().groups).toEqual([group()])
    mgr.deleteSource('s2')
    expect(saveConfig).toHaveBeenLastCalledWith({ aiSources: stored() })
    expect(stored().groups?.[0].members).toEqual([{ sourceId: 's1', modelId: 'm1' }])
    expect(saveConfig).toHaveBeenCalledTimes(2)
  })

  it('chooses a group for new conversations without moving the selected account, and reports no account switch', () => {
    seed({ currentId: 's1', sources: [apiKeySource({ id: 's1' })], groups: [group({ members: [{ sourceId: 's1', modelId: 'm1' }] })] as never })
    const result = new AISourceManager().switchCurrentSource('g')
    expect(result).toMatchObject({ currentId: 's1', currentGroupId: 'g' })
    expect(track).not.toHaveBeenCalled()
  })

  it('returns to an account when the user picks one, forgetting the chosen group', () => {
    seed({
      currentId: 's1', sources: [apiKeySource({ id: 's1' }), apiKeySource({ id: 's2' })],
      groups: [group()] as never, currentGroupId: 'g',
    })
    const result = new AISourceManager().switchCurrentSource('s2')
    expect(result.currentId).toBe('s2')
    expect(result).not.toHaveProperty('currentGroupId')
    expect(result.groups).toEqual([group()])
  })

  it('keeps the chosen group when a sign-in selects an account on its own', () => {
    seed({ currentId: 's1', sources: [apiKeySource({ id: 's1' }), apiKeySource({ id: 's2' })], groups: [group()] as never, currentGroupId: 'g' })
    const result = new AISourceManager().setCurrentSource('s2')
    expect(result).toMatchObject({ currentId: 's2', currentGroupId: 'g' })
  })

  it('does not take an unknown id for a group', () => {
    seed({ currentId: 's1', sources: [apiKeySource({ id: 's1' })], groups: [group()] as never })
    const result = new AISourceManager().switchCurrentSource('nope')
    expect(result).toMatchObject({ currentId: 's1' })
    expect(result).not.toHaveProperty('currentGroupId')
  })

  describe('what a group has learned about an account', () => {
    beforeEach(() => resetGroupSource.mockClear())

    it('is forgotten when its key or endpoint is edited, which makes an earlier rest meaningless', () => {
      seed({ currentId: 's1', sources: [apiKeySource({ id: 's1', apiKey: 'sk-old', apiUrl: 'api.example.com' })] })
      const mgr = new AISourceManager()
      mgr.updateSource('s1', { apiKey: 'sk-new' })
      mgr.updateSource('s1', { apiUrl: 'other.example.com' })
      expect(resetGroupSource.mock.calls).toEqual([['s1'], ['s1']])
    })

    it('is kept when only its name, its model or the same key is saved again', () => {
      seed({ currentId: 's1', sources: [apiKeySource({ id: 's1', apiKey: 'sk-same' })] })
      const mgr = new AISourceManager()
      mgr.updateSource('s1', { name: 'Renamed' })
      mgr.updateSource('s1', { model: 'other-model' })
      mgr.updateSource('s1', { apiKey: 'sk-same' })
      expect(resetGroupSource).not.toHaveBeenCalled()
    })

    it('is forgotten when the account is deleted', () => {
      seed({ currentId: 's1', sources: [apiKeySource({ id: 's1' }), apiKeySource({ id: 's2' })] })
      new AISourceManager().deleteSource('s2')
      expect(resetGroupSource.mock.calls).toEqual([['s2']])
    })
  })

  describe('a member\'s config', () => {
    it('is the account\'s config for that model, with its credential', async () => {
      seed({ currentId: 's1', sources: [apiKeySource({ id: 's1', apiUrl: 'api.example.com' })] })
      const backend = await new AISourceManager().resolveMemberBackend('s1', 'gpt-5')
      expect(backend).toMatchObject({ sourceId: 's1', model: 'gpt-5', key: 'sk-test', url: 'http://api.example.com/v1/chat/completions' })
    })

    it.each([
      ['an account that was removed', () => seed({ sources: [] }), 'removed'],
      ['the Claude Code CLI account', () => seed({ sources: [apiKeySource({ id: 's1', authType: 'delegated' })] }), 'cannot be used in a group'],
      ['an account without a key', () => seed({ sources: [apiKeySource({ id: 's1', apiKey: undefined })] }), 'no API key'],
      ['a signed-out account', () => seed({ sources: [oauthSource({ id: 's1', accessToken: undefined })] }), 'signed out'],
    ])('is refused for %s', async (_label, arrange, message) => {
      arrange()
      await expect(new AISourceManager().resolveMemberBackend('s1', 'm')).rejects.toThrow(message)
    })

    it('renews a managed account\'s token for the model first', async () => {
      seed({ sources: [oauthSource({ id: 'o1' })] })
      const mgr = new AISourceManager()
      const renew = vi.spyOn(mgr, 'ensureValidToken').mockResolvedValue({ success: true })
      const backend = await mgr.resolveMemberBackend('o1', 'glm-4.6')
      expect(renew).toHaveBeenCalledWith('o1', 'glm-4.6')
      expect(backend.sourceId).toBe('o1')
    })

    it('keeps the stored token when a renewal fails, as a single account does, so one network blip does not rest the account', async () => {
      seed({ sources: [oauthSource({ id: 'o1' })] })
      const mgr = new AISourceManager()
      vi.spyOn(mgr, 'ensureValidToken').mockResolvedValue({ success: false, error: 'network down' })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const backend = await mgr.resolveMemberBackend('o1', 'glm-4.6')
      expect(backend.sourceId).toBe('o1')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('using the stored token'))
      warn.mockRestore()
    })

    it('is refused when the account vanished while its token was being renewed', async () => {
      seed({ sources: [oauthSource({ id: 'o1' })] })
      const mgr = new AISourceManager()
      vi.spyOn(mgr, 'ensureValidToken').mockImplementation(async () => {
        seed({ sources: [] })
        return { success: false, error: 'gone' }
      })
      await expect(mgr.resolveMemberBackend('o1', 'glm-4.6')).rejects.toThrow('removed')
    })

    describe('remembering a member\'s config', () => {
      it('answers from memory for a minute, so a long turn does not read the settings on every request', async () => {
        seed({ sources: [apiKeySource({ id: 's1', apiUrl: 'api.example.com' })] })
        const mgr = new AISourceManager()
        const now = vi.spyOn(Date, 'now')
        now.mockReturnValue(1_000)
        const first = await mgr.resolveMemberBackend('s1', 'gpt-5')
        const reads = vi.mocked(getConfig).mock.calls.length
        now.mockReturnValue(30_000)
        expect(await mgr.resolveMemberBackend('s1', 'gpt-5')).toBe(first)
        expect(vi.mocked(getConfig).mock.calls.length).toBe(reads)
        now.mockReturnValue(62_000)
        expect(await mgr.resolveMemberBackend('s1', 'gpt-5')).not.toBe(first)
        now.mockRestore()
      })

      it('keeps one answer per model, and drops them all when the account is edited', async () => {
        seed({ sources: [apiKeySource({ id: 's1', apiKey: 'sk-old', apiUrl: 'api.example.com' })] })
        const mgr = new AISourceManager()
        const one = await mgr.resolveMemberBackend('s1', 'm1')
        const two = await mgr.resolveMemberBackend('s1', 'm2')
        expect(one.model).toBe('m1')
        expect(two.model).toBe('m2')
        mgr.updateSource('s1', { apiKey: 'sk-new' })
        expect((await mgr.resolveMemberBackend('s1', 'm1')).key).toBe('sk-new')
        expect((await mgr.resolveMemberBackend('s1', 'm2')).key).toBe('sk-new')
      })

      it('does not outlive the account', async () => {
        seed({ currentId: 's1', sources: [apiKeySource({ id: 's1' }), apiKeySource({ id: 's2' })] })
        const mgr = new AISourceManager()
        await mgr.resolveMemberBackend('s2', 'm1')
        mgr.deleteSource('s2')
        await expect(mgr.resolveMemberBackend('s2', 'm1')).rejects.toThrow('removed')
      })

      it('does not keep a refusal', async () => {
        seed({ sources: [apiKeySource({ id: 's1', apiKey: undefined })] })
        const mgr = new AISourceManager()
        await expect(mgr.resolveMemberBackend('s1', 'm1')).rejects.toThrow('no API key')
        seed({ sources: [apiKeySource({ id: 's1', apiKey: 'sk-fixed' })] })
        await expect(mgr.resolveMemberBackend('s1', 'm1')).resolves.toMatchObject({ key: 'sk-fixed' })
      })
    })
  })
})

describe('an account that comes with the organization sign-in', () => {
  const proof = { token: 'proof', expiresAt: 5_000 }
  function provider(mgr: AISourceManager, uid: string) {
    const stub = {
      type: 'test-oauth', displayName: 'Test OAuth',
      startLogin: vi.fn(async () => ({ success: true, data: { state: 'state' } })),
      completeLogin: vi.fn(async () => ({ success: true, data: {
        success: true, user: { name: uid, uid },
        _tokenData: { accessToken: `personal-${uid}`, refreshToken: 'browser-refresh', expiresAt: 100, uid },
        _availableModels: ['m1'], _defaultModel: 'm1'
      } })),
      signInWithOrganization: vi.fn(async (_proof: unknown, _previous?: string) => ({ success: true, data: {
        success: true, user: { name: uid, uid },
        _tokenData: { accessToken: `token-${uid}`, refreshToken: '', expiresAt: 9_000, uid },
        _availableModels: ['m1'], _defaultModel: 'm1'
      } })),
      cancelLogin: vi.fn(async () => ({ success: true })),
      logout: vi.fn(async (_config?: unknown) => ({ success: true })),
      getBackendConfig: vi.fn()
    }
    mgr.registerProvider(stub as never)
    return stub
  }
  function manager(issue: () => Promise<typeof proof | undefined> = async () => proof) {
    const mgr = new AISourceManager()
    mgr.setOrganizationSignIn(vi.fn(issue))
    return mgr
  }
  function stored(): AISource[] {
    return (store.value.aiSources as AISourcesConfig).sources
  }
  function current(): string | null {
    return (store.value.aiSources as AISourcesConfig).currentId
  }
  function revokedTokens(stub: ReturnType<typeof provider>): unknown[] {
    return stub.logout.mock.calls.map(([config]) => (config as any)['test-oauth'].accessToken)
  }

  beforeEach(() => { organizationTypes.value = ['test-oauth'] })

  it('signs in as its own account, capped at the sign-in, and is current when nothing else is', async () => {
    seed({ sources: [] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    await mgr.signInOrganizationAccounts()
    expect(stub.signInWithOrganization).toHaveBeenCalledWith(proof, undefined)
    expect(stored()).toHaveLength(1)
    expect(stored()[0]).toMatchObject({
      managedBy: 'organization', accessToken: 'token-alice', refreshToken: '', tokenExpires: 5_000, user: { uid: 'alice' }
    })
    expect(current()).toBe(stored()[0].id)
  })

  it('connects one account at the person\'s request and says why it could not', async () => {
    seed({ sources: [] })
    const signedIn = manager()
    provider(signedIn, 'alice')
    expect(await signedIn.connectOrganizationAccount('test-oauth')).toEqual({ success: true })
    expect(stored()[0]).toMatchObject({ managedBy: 'organization', accessToken: 'token-alice' })

    seed({ sources: [] })
    const noProof = manager(async () => undefined)
    const stub = provider(noProof, 'alice')
    expect(await noProof.connectOrganizationAccount('test-oauth')).toMatchObject({ success: false, error: expect.any(String) })
    expect(await noProof.connectOrganizationAccount('other-type')).toMatchObject({ success: false })
    expect(stub.signInWithOrganization).not.toHaveBeenCalled()
    expect(stored()).toHaveLength(0)
  })

  it('is named after the sign-in, and takes that name again whenever it signs in', async () => {
    seed({ sources: [] })
    const mgr = new AISourceManager()
    mgr.setOrganizationSignIn(vi.fn(async () => proof), () => 'Example Org')
    provider(mgr, 'alice')
    await mgr.signInOrganizationAccounts()
    expect(stored()[0]).toMatchObject({ managedBy: 'organization', name: 'Example Org' })
    seed({ sources: [{ ...stored()[0], name: 'Work models' }] })
    await mgr.signInOrganizationAccounts(true)
    expect(stored()[0].name).toBe('Example Org')
  })

  it('takes the sign-in\'s name when it is already signed in, without signing in again', async () => {
    seed({ sources: [oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization', name: 'Test OAuth', accessToken: 'tok' })] })
    const mgr = new AISourceManager()
    mgr.setOrganizationSignIn(vi.fn(async () => proof), () => 'Example Org')
    const stub = provider(mgr, 'alice')
    saveConfig.mockClear()
    await mgr.signInOrganizationAccounts()
    expect(stub.signInWithOrganization).not.toHaveBeenCalled()
    expect(stored()[0]).toMatchObject({ id: 'org', name: 'Example Org', accessToken: 'tok' })
    // Nothing is written when the name already matches.
    saveConfig.mockClear()
    await mgr.signInOrganizationAccounts()
    expect(saveConfig).not.toHaveBeenCalled()
  })

  it('keeps the account the person already selected', async () => {
    seed({ currentId: 'other', sources: [apiKeySource({ id: 'other' })] })
    const mgr = manager()
    provider(mgr, 'alice')
    await mgr.signInOrganizationAccounts()
    expect(stored()).toHaveLength(2)
    expect(current()).toBe('other')
  })

  it('takes over a carried-over personal account in place, keeping its id and model', async () => {
    seed({ currentId: 'old', sources: [
      oauthSource({
        id: 'old', provider: 'test-oauth', name: 'Personal', user: { uid: 'alice', name: 'alice' },
        refreshToken: 'browser-refresh', model: 'm1', availableModels: [{ id: 'm1', name: 'M1' }], createdAt: 'then'
      })
    ] })
    const mgr = manager()
    provider(mgr, 'alice')
    await mgr.signInOrganizationAccounts()
    expect(stored()).toHaveLength(1)
    expect(stored()[0]).toMatchObject({
      id: 'old', managedBy: 'organization', accessToken: 'token-alice', refreshToken: '', tokenExpires: 5_000,
      model: 'm1', createdAt: 'then', user: { uid: 'alice' }
    })
    expect(stored()[0].signedInWith).toBeUndefined()
    expect(current()).toBe('old')

    // It is the organization's account now: signing out logs it out like any account.
    await mgr.signOutOrganizationAccounts()
    expect(stored()).toHaveLength(0)
  })

  it('keeps one candidate, the selected personal one first, then the same person\'s, and logs the rest out', async () => {
    const members = [{ sourceId: 'carol', modelId: 'm1' }, { sourceId: 'alice', modelId: 'm1' }]
    seed({
      currentId: 'org',
      groups: [{ id: 'g', name: 'G', strategy: 'round-robin', members, createdAt: 't', updatedAt: 't' }] as never,
      sources: [
        oauthSource({ id: 'carol', provider: 'test-oauth', user: { uid: 'carol', name: 'carol' } }),
        oauthSource({ id: 'alice', provider: 'test-oauth', user: { uid: 'alice', name: 'alice' }, model: 'm1' }),
        oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: 'token-old', refreshToken: '', user: { uid: 'alice', name: 'alice' } }),
        apiKeySource({ id: 'key' })
      ]
    })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    // A signed-in organization account is exchanged again, afresh, while something is left to take over.
    await mgr.signInOrganizationAccounts()
    expect(stub.signInWithOrganization).toHaveBeenCalledWith(proof, undefined)
    expect(stored().map(source => source.id)).toEqual(['alice', 'key'])
    expect(stored()[0]).toMatchObject({ managedBy: 'organization', accessToken: 'token-alice', model: 'm1' })
    // The selected account retired into it, so it is selected now.
    expect(current()).toBe('alice')
    expect((store.value.aiSources as AISourcesConfig).groups?.[0].members).toEqual([{ sourceId: 'alice', modelId: 'm1' }])

    await mgr.signInOrganizationAccounts()
    expect(stub.signInWithOrganization).toHaveBeenCalledTimes(1)

    seed({ currentId: 'key', sources: [
      oauthSource({ id: 'carol', provider: 'test-oauth', user: { uid: 'carol', name: 'carol' } }),
      oauthSource({ id: 'bob', provider: 'test-oauth', user: { uid: 'bob', name: 'bob' } }),
      apiKeySource({ id: 'key' })
    ] })
    await mgr.signInOrganizationAccounts()
    expect(stored().map(source => source.id)).toEqual(['carol', 'key'])
    expect(stored()[0]).toMatchObject({ managedBy: 'organization', user: { uid: 'alice' } })
    expect(current()).toBe('key')
  })

  it('a login of its own takes over a carried-over account in place and keeps renewing on its own', async () => {
    seed({ currentId: 'old', sources: [oauthSource({ id: 'old', provider: 'test-oauth', user: { uid: 'alice', name: 'alice' }, model: 'm1' })] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    const started = await mgr.startOAuthLogin('test-oauth')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', started.data!.loginId)).success).toBe(true)
    expect(stored()).toHaveLength(1)
    expect(stored()[0]).toMatchObject({
      id: 'old', managedBy: 'organization', signedInWith: 'direct', accessToken: 'personal-alice', refreshToken: 'browser-refresh', model: 'm1'
    })
    expect(current()).toBe('old')
    await vi.waitFor(() => expect(revokedTokens(stub)).toEqual(['tok']))
  })

  it('logs the type\'s other accounts out with their tokens revoked, as their own logins, and moves only a retired selection', async () => {
    seed({ currentId: 'key', sources: [
      oauthSource({ id: 'carol', provider: 'test-oauth', accessToken: 'tok-carol', user: { uid: 'carol', name: 'carol' } }),
      oauthSource({ id: 'bob', provider: 'test-oauth', accessToken: 'tok-bob', user: { uid: 'bob', name: 'bob' } }),
      apiKeySource({ id: 'key' })
    ] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    await mgr.signInOrganizationAccounts()
    expect(stored().map(source => source.id)).toEqual(['carol', 'key'])
    expect(current()).toBe('key')
    await vi.waitFor(() => expect(revokedTokens(stub).sort()).toEqual(['tok-bob', 'tok-carol']))
    const configs = stub.logout.mock.calls.map(([config]) => (config as any)['test-oauth'])
    expect(configs.every(config => config.managedBy === undefined)).toBe(true)
  })

  it('takes a personal account\'s place with a fresh exchange and revokes the older organization credential as the organization\'s', async () => {
    seed({ currentId: 'mine', sources: [
      oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: 'token-old', refreshToken: '', user: { uid: 'alice', name: 'alice' } }),
      oauthSource({ id: 'mine', provider: 'test-oauth', accessToken: 'personal-old', user: { uid: 'alice', name: 'alice' } })
    ] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    await mgr.signInOrganizationAccounts()
    expect(stub.signInWithOrganization).toHaveBeenCalledWith(proof, undefined)
    expect(stored().map(source => source.id)).toEqual(['mine'])
    expect(stored()[0]).toMatchObject({ managedBy: 'organization', accessToken: 'token-alice' })
    await vi.waitFor(() => expect(stub.logout).toHaveBeenCalledTimes(2))
    const revoked = stub.logout.mock.calls.map(([config]) => (config as any)['test-oauth'])
    expect(revoked.find(config => config.accessToken === 'token-old')).toMatchObject({ managedBy: 'organization' })
    expect(revoked.find(config => config.accessToken === 'personal-old')?.managedBy).toBeUndefined()
  })

  it('selects the account a login of its own adds, as any login does', async () => {
    seed({ currentId: 'key', sources: [apiKeySource({ id: 'key' })] })
    const mgr = manager()
    provider(mgr, 'alice')
    const started = await mgr.startOAuthLogin('test-oauth')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', started.data!.loginId)).success).toBe(true)
    const added = stored().find(source => source.managedBy === 'organization')!
    expect(added).toMatchObject({ signedInWith: 'direct' })
    expect(current()).toBe(added.id)
  })

  it('lands on the same account whichever way it signs in again, keeping the selection', async () => {
    seed({ currentId: 'key', sources: [apiKeySource({ id: 'key' }), oauthSource({
      id: 'org', provider: 'test-oauth', managedBy: 'organization', signedInWith: 'direct',
      accessToken: 'personal-alice', refreshToken: 'browser-refresh', user: { uid: 'alice', name: 'alice' }
    })] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    const started = await mgr.startOAuthLogin('test-oauth', 'org')
    expect(started.success).toBe(true)
    stub.completeLogin.mockResolvedValueOnce({ success: true, data: {
      success: true, user: { name: 'alice', uid: 'alice' },
      _tokenData: { accessToken: 'personal-again', refreshToken: 'browser-refresh-2', expiresAt: 100, uid: 'alice' },
      _availableModels: ['m1'], _defaultModel: 'm1'
    } } as never)
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', started.data!.loginId)).success).toBe(true)
    expect(stored().map(source => source.id)).toEqual(['key', 'org'])
    expect(stored()[1]).toMatchObject({ signedInWith: 'direct', accessToken: 'personal-again' })
    expect(current()).toBe('key')
    await vi.waitFor(() => expect(revokedTokens(stub)).toEqual(['personal-alice']))
    expect((stub.logout.mock.calls[0][0] as any)['test-oauth'].managedBy).toBeUndefined()

    await mgr.signInOrganizationAccounts()
    expect(stored().map(source => source.id)).toEqual(['key', 'org'])
    expect(stored()[1]).toMatchObject({ accessToken: 'token-alice' })
    expect(stored()[1].signedInWith).toBeUndefined()
    expect(current()).toBe('key')
    await vi.waitFor(() => expect(revokedTokens(stub)).toEqual(['personal-alice', 'personal-again']))
  })

  it('keeps one account when a login of its own returns several', async () => {
    seed({ sources: [] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    stub.completeLogin.mockResolvedValueOnce({ success: true, data: {
      success: true, user: { name: 'alice', uid: 'alice' },
      _accounts: [{ key: 'key-a', id: 'a', label: 'A' }, { key: 'key-b', id: 'b', label: 'B' }],
      _availableModels: ['m1'], _defaultModel: 'm1'
    } } as never)
    const started = await mgr.startOAuthLogin('test-oauth')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', started.data!.loginId)).success).toBe(true)
    expect(stored()).toHaveLength(1)
    expect(stored()[0]).toMatchObject({ managedBy: 'organization', signedInWith: 'direct', accessToken: 'key-a', user: { uid: 'a' } })
  })

  it('leaves a signed-in account alone unless asked to renew, and renews with its token', async () => {
    seed({ sources: [oauthSource({
      id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: 'token-old', refreshToken: '', user: { uid: 'alice', name: 'alice' }
    })] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    await mgr.signInOrganizationAccounts()
    expect(stub.signInWithOrganization).not.toHaveBeenCalled()
    await mgr.signInOrganizationAccounts(true)
    expect(stub.signInWithOrganization).toHaveBeenCalledWith(proof, 'token-old')
    expect(stored()).toHaveLength(1)
    expect(stored()[0]).toMatchObject({ id: 'org', accessToken: 'token-alice' })
    expect(stub.logout).not.toHaveBeenCalled()
  })

  it('follows a different person and revokes the previous person\'s token', async () => {
    seed({ sources: [
      oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: 'token-alice', user: { uid: 'alice', name: 'alice' } })
    ] })
    const mgr = manager()
    const stub = provider(mgr, 'bob')
    await mgr.signInOrganizationAccounts(true)
    expect(stored().map(source => source.id)).toEqual(['org'])
    expect(stored()[0]).toMatchObject({ managedBy: 'organization', accessToken: 'token-bob', user: { uid: 'bob' } })
    expect(revokedTokens(stub)).toEqual(['token-alice'])
  })

  it('logs the account out at sign-out like any account: removed, the selection moved on, the token revoked', async () => {
    seed({ currentId: 'org', sources: [
      oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: 'token-alice', refreshToken: '', tokenExpires: 5_000 }),
      apiKeySource({ id: 'own' }),
    ] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    await mgr.signOutOrganizationAccounts()
    expect(stored().map(source => source.id)).toEqual(['own'])
    expect(current()).toBe('own')
    expect(revokedTokens(stub)).toEqual(['token-alice'])
  })

  it('removes the account before the provider confirms the sign-out', async () => {
    seed({ currentId: 'org', sources: [oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: 'token-alice' })] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    stub.logout.mockImplementation(() => new Promise(() => {}))
    void mgr.signOutOrganizationAccounts()
    expect(stored()).toHaveLength(0)
    expect(current()).toBeNull()
  })

  it('adds the account again when signed in again after a sign-out', async () => {
    seed({ currentId: 'own', sources: [apiKeySource({ id: 'own' })] })
    const mgr = manager()
    provider(mgr, 'alice')
    await mgr.signInOrganizationAccounts()
    const first = stored().find(source => source.managedBy === 'organization')!
    await mgr.signOutOrganizationAccounts()
    expect(stored().map(source => source.id)).toEqual(['own'])
    await mgr.signInOrganizationAccounts(true)
    const again = stored().find(source => source.managedBy === 'organization')
    expect(again).toMatchObject({ accessToken: 'token-alice' })
    expect(again!.id).not.toBe(first.id)
    expect(current()).toBe('own')
  })

  it('replaces the previous person\'s account with the next person\'s', async () => {
    seed({ sources: [oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: 'token-alice', user: { uid: 'alice', name: 'alice' } })] })
    const mgr = manager()
    const stub = provider(mgr, 'bob')
    await mgr.signOutOrganizationAccounts()
    await mgr.signInOrganizationAccounts(true)
    expect(stored()).toHaveLength(1)
    expect(stored()[0]).toMatchObject({ managedBy: 'organization', accessToken: 'token-bob', user: { uid: 'bob' } })
    expect(revokedTokens(stub)).toEqual(['token-alice'])
  })

  it('drops an exchange that a sign-out overtook', async () => {
    seed({ sources: [] })
    let release!: () => void
    const mgr = manager(() => new Promise(resolve => { release = () => resolve(proof) }))
    const stub = provider(mgr, 'alice')
    const signingIn = mgr.signInOrganizationAccounts()
    await vi.waitFor(() => expect(release).toBeDefined())
    await mgr.signOutOrganizationAccounts()
    release()
    await signingIn
    expect(stored()).toHaveLength(0)
    expect(revokedTokens(stub)).toEqual(['token-alice'])
  })

  it('starts afresh when signed in again while an overtaken exchange is still running', async () => {
    seed({ sources: [] })
    let release!: () => void
    const issue = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(proof) }))
      .mockImplementation(async () => proof)
    const mgr = manager(issue)
    const stub = provider(mgr, 'alice')
    const overtaken = mgr.signInOrganizationAccounts()
    await vi.waitFor(() => expect(release).toBeDefined())
    await mgr.signOutOrganizationAccounts()
    await mgr.signInOrganizationAccounts(true)
    release()
    await overtaken
    expect(stub.signInWithOrganization).toHaveBeenCalledTimes(2)
    expect(stored()).toHaveLength(1)
    expect(stored()[0]).toMatchObject({ managedBy: 'organization', accessToken: 'token-alice' })
  })

  it('uses a token until shortly before it expires, then exchanges again', async () => {
    seed({ sources: [oauthSource({
      id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: 'token-old', refreshToken: '', tokenExpires: Date.now() + 3_600_000
    })] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    expect((await mgr.ensureValidToken('org')).success).toBe(true)
    expect(stub.signInWithOrganization).not.toHaveBeenCalled()
    seed({ sources: [oauthSource({
      id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: 'token-old', refreshToken: '', tokenExpires: Date.now() + 60_000
    })] })
    expect((await mgr.ensureValidToken('org')).success).toBe(true)
    expect(stub.signInWithOrganization).toHaveBeenCalledWith(proof, 'token-old')
  })

  it('is the store identity when selected or when no personal account is signed in', async () => {
    const org = oauthSource({
      id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: 'token-alice', refreshToken: '',
      tokenExpires: Date.now() + 3_600_000, user: { uid: 'alice', name: 'alice' }
    })
    seed({ currentId: 'org', sources: [org] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    expect(mgr.getOAuthSource('test-oauth')?.id).toBe('org')
    expect(await mgr.getOAuthAccessToken('test-oauth')).toBe('token-alice')
    expect(stub.signInWithOrganization).not.toHaveBeenCalled()

    seed({ currentId: 'key', sources: [apiKeySource({ id: 'key' }), org, oauthSource({ id: 'mine', provider: 'test-oauth' })] })
    expect(mgr.getOAuthSource('test-oauth')?.id).toBe('mine')
    seed({ currentId: 'key', sources: [apiKeySource({ id: 'key' }), org, oauthSource({ id: 'mine', provider: 'test-oauth', accessToken: '' })] })
    expect(mgr.getOAuthSource('test-oauth')?.id).toBe('org')
  })

  it('exchanges for an account that has no token when it is used, and refuses without the organization', async () => {
    seed({ sources: [oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: '', refreshToken: '' })] })
    let signedIn = false
    const mgr = manager(async () => signedIn ? proof : undefined)
    provider(mgr, 'alice')
    const refused = await mgr.ensureValidToken('org')
    expect(refused).toMatchObject({ success: false, error: 'Sign in with your organization to use this account.' })
    signedIn = true
    expect((await mgr.ensureValidToken('org')).success).toBe(true)
    expect(stored()[0]).toMatchObject({ id: 'org', accessToken: 'token-alice' })
  })

  it('a login of its own signs in the organization\'s account, adds no other, and revokes the token it replaces', async () => {
    seed({ sources: [oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization', refreshToken: '', user: { uid: 'alice', name: 'alice' } })] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    const refused = await mgr.startOAuthLogin('test-oauth', 'org')
    expect(refused.success).toBe(false)
    expect(stub.startLogin).not.toHaveBeenCalled()
    const started = await mgr.startOAuthLogin('test-oauth')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', started.data!.loginId)).success).toBe(true)
    expect(stored()).toHaveLength(1)
    expect(stored()[0]).toMatchObject({
      id: 'org', managedBy: 'organization', signedInWith: 'direct', accessToken: 'personal-alice', refreshToken: 'browser-refresh'
    })
    await vi.waitFor(() => expect(revokedTokens(stub)).toEqual(['tok']))
  })

  it('the organization\'s token replaces one from the account\'s own login, which stays when the exchange fails', async () => {
    const direct = () => oauthSource({
      id: 'org', provider: 'test-oauth', managedBy: 'organization', signedInWith: 'direct',
      accessToken: 'personal-alice', refreshToken: 'browser-refresh', user: { uid: 'alice', name: 'alice' }
    })
    seed({ sources: [direct()] })
    const refused = manager()
    const failing = provider(refused, 'alice')
    failing.signInWithOrganization.mockResolvedValueOnce({ success: false, error: 'denied' } as never)
    await refused.signInOrganizationAccounts()
    expect(stored()[0]).toMatchObject({ signedInWith: 'direct', accessToken: 'personal-alice' })
    expect(failing.logout).not.toHaveBeenCalled()

    seed({ sources: [direct()] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    await mgr.signInOrganizationAccounts()
    expect(stub.signInWithOrganization).toHaveBeenCalledWith(proof, undefined)
    expect(stored()).toHaveLength(1)
    expect(stored()[0]).toMatchObject({ id: 'org', accessToken: 'token-alice', refreshToken: '' })
    expect(stored()[0].signedInWith).toBeUndefined()
    await vi.waitFor(() => expect(revokedTokens(stub)).toEqual(['personal-alice']))
  })

  it('an account signed in with its own login outlasts the organization sign-in and renews without it', async () => {
    seed({ sources: [oauthSource({
      id: 'org', provider: 'test-oauth', managedBy: 'organization', signedInWith: 'direct',
      accessToken: 'personal-alice', refreshToken: 'browser-refresh', tokenExpires: Date.now() + 3_600_000
    })] })
    const issue = vi.fn(async () => undefined)
    const mgr = manager(issue)
    const stub = provider(mgr, 'alice')
    await mgr.signOutOrganizationAccounts()
    expect(stored()[0]).toMatchObject({ accessToken: 'personal-alice', signedInWith: 'direct' })
    expect(stub.logout).not.toHaveBeenCalled()
    expect((await mgr.ensureValidToken('org')).success).toBe(true)
    expect(issue).not.toHaveBeenCalled()
  })

  it('signing out of an account signed in with its own login logs it out like any account, revoked as that login\'s', async () => {
    seed({ currentId: 'org', sources: [oauthSource({
      id: 'org', provider: 'test-oauth', managedBy: 'organization', signedInWith: 'direct',
      accessToken: 'personal-alice', refreshToken: 'browser-refresh', tokenExpires: 100
    }), apiKeySource({ id: 'own' })] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    expect((await mgr.logout('org')).success).toBe(true)
    expect(stored().map(source => source.id)).toEqual(['own'])
    expect(current()).toBe('own')
    expect(revokedTokens(stub)).toEqual(['personal-alice'])
    expect((stub.logout.mock.calls[0][0] as any)['test-oauth'].managedBy).toBeUndefined()
  })

  it('tells the provider an organization-issued credential by its marker when revoking it', async () => {
    seed({ sources: [oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization', accessToken: 'token-alice' })] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    await mgr.logout('org')
    expect((stub.logout.mock.calls[0][0] as any)['test-oauth'].managedBy).toBe('organization')
  })

  it('leaves personal accounts alone in a build that declares no organization account', async () => {
    organizationTypes.value = []
    seed({ sources: [oauthSource({ id: 'carol', provider: 'test-oauth', accessToken: 'tok-carol', user: { uid: 'carol', name: 'carol' } })] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    const started = await mgr.startOAuthLogin('test-oauth')
    expect((await mgr.completeOAuthLogin('test-oauth', 'state', started.data!.loginId)).success).toBe(true)
    expect(stored().map(source => source.id)).toContain('carol')
    expect(stored()).toHaveLength(2)
    expect(stored().every(source => !source.managedBy && !source.signedInWith)).toBe(true)
    expect(stub.logout).not.toHaveBeenCalled()
  })

  it('keeps how an account was signed in when its settings are saved', () => {
    seed({ sources: [
      oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization' }),
      oauthSource({ id: 'direct', provider: 'test-oauth', managedBy: 'organization', signedInWith: 'direct' })
    ] })
    const mgr = new AISourceManager()
    mgr.updateSource('org', { signedInWith: 'direct' })
    mgr.updateSource('direct', { signedInWith: undefined })
    expect(stored()[0].signedInWith).toBeUndefined()
    expect(stored()[1].signedInWith).toBe('direct')
  })

  it('keeps the sign-in\'s name when its settings are saved', () => {
    seed({ sources: [oauthSource({ id: 'org', provider: 'test-oauth', managedBy: 'organization', name: 'Example Org' })] })
    const mgr = new AISourceManager()
    mgr.updateSource('org', { name: 'Work models', modelOverrides: { m1: { vision: true } } })
    expect(stored()[0]).toMatchObject({ name: 'Example Org', managedBy: 'organization', modelOverrides: { m1: { vision: true } } })
  })

  it('does nothing for a type the build does not declare', async () => {
    organizationTypes.value = []
    seed({ sources: [] })
    const mgr = manager()
    const stub = provider(mgr, 'alice')
    await mgr.signInOrganizationAccounts()
    expect(stub.signInWithOrganization).not.toHaveBeenCalled()
    expect(stored()).toHaveLength(0)
  })
})
