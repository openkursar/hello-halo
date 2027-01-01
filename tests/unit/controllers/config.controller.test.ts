vi.mock('../../../src/main/services/agent', () => ({ getDefaultEngine: () => 'halo' }))
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelFetchError } from '../../../src/shared/model-fetch-error'

const { fetchModelListMock, noteModelListReadMock } = vi.hoisted(() => ({
  fetchModelListMock: vi.fn(),
  noteModelListReadMock: vi.fn()
}))

vi.mock('../../../src/main/foundation/config.service', () => ({
  getConfig: vi.fn(),
  saveConfig: vi.fn(patch => patch),
  recordAgentEngineChoice: vi.fn(),
  isConfigUnreadable: vi.fn(() => false),
  getConfigReadFailureCount: vi.fn(() => 0),
  getConfigPath: vi.fn(() => '/home/user/.halo/config.json')
}))

vi.mock('../../../src/main/foundation/product-config', () => ({
  getProductFederationGatewayUrl: vi.fn(),
}))

vi.mock('../../../src/main/services/api-validator.service', () => ({
  validateApiConnection: vi.fn()
}))

vi.mock('../../../src/main/services/ai-sources', async () => ({
  fetchModelList: fetchModelListMock,
  noteModelListRead: noteModelListReadMock,
  withBackendMarks: (await import('../../../src/main/services/ai-sources/api-key-catalog')).withBackendMarks
}))

import {
  configSnapshotEpoch,
  getConfig as readConfig,
  fetchModels,
  validateApi,
  preserveManagedSources,
  reloadRequiredBeforeSave,
  setConfig
} from '../../../src/main/controllers/config.controller'
import {
  getConfig,
  getConfigReadFailureCount,
  isConfigUnreadable,
  saveConfig
} from '../../../src/main/foundation/config.service'

import { getProductFederationGatewayUrl } from '../../../src/main/foundation/product-config'
import { validateApiConnection } from '../../../src/main/services/api-validator.service'
import { MASK_SENTINEL } from '../../../src/main/foundation/config-encryption'

describe('read-only build defaults', () => {
  it.each([
    [undefined, null],
    ['', null],
    ['  ', null],
    [' https://relay.example.test/ ', 'https://relay.example.test/'],
  ])('returns normalized build metadata for %s without merging it into user settings', (productUrl, expected) => {
    const user = { federation: { gatewayUrl: 'https://custom.example.test/' } }
    vi.mocked(getConfig).mockReturnValue(user as any)
    vi.mocked(getProductFederationGatewayUrl).mockReturnValueOnce(productUrl ?? undefined)
    vi.mocked(saveConfig).mockClear()

    expect(readConfig()).toMatchObject({
      success: true,
      data: user,
      productDefaults: { federation: { gatewayUrl: expected } },
    })
    expect(user).toEqual({ federation: { gatewayUrl: 'https://custom.example.test/' } })
    expect(saveConfig).not.toHaveBeenCalled()
  })
})

describe('SMTP password in HTTP config responses', () => {
  it('masks reads and save acknowledgements for both unchanged and replaced passwords', () => {
    const configWithPassword = (password: string) => ({
      notificationChannels: { email: { smtp: { host: 'smtp.example.test', password } } },
    })
    const stored = configWithPassword('fixture-smtp-password')
    vi.mocked(getConfig).mockReturnValue(stored as unknown as ReturnType<typeof getConfig>)

    const masked = configWithPassword(MASK_SENTINEL)
    expect(readConfig()).toMatchObject({ success: true, data: masked })
    expect(setConfig(configWithPassword(MASK_SENTINEL))).toEqual({ success: true, data: masked })
    expect(saveConfig).toHaveBeenLastCalledWith(stored)

    const replacement = 'fixture-replacement-password'
    expect(setConfig(configWithPassword(replacement))).toEqual({ success: true, data: masked })
    expect(saveConfig).toHaveBeenLastCalledWith(configWithPassword(replacement))
    expect(stored.notificationChannels.email.smtp.password).toBe('fixture-smtp-password')
  })
})

describe('explicit external engine choice', () => {
  it('refuses a new Pi default without trapping existing settings or preventing a switch away', () => {
    vi.mocked(isConfigUnreadable).mockReturnValue(false)
    vi.mocked(saveConfig).mockClear()
    vi.mocked(getConfig).mockReturnValue({ agent: { sdkEngine: 'halo' } } as any)
    expect(setConfig({ agent: { sdkEngine: 'pi' } })).toMatchObject({ success: false })
    expect(saveConfig).not.toHaveBeenCalled()
    vi.mocked(getConfig).mockReturnValue({ agent: { sdkEngine: 'pi' } } as any)
    setConfig({ agent: { sdkEngine: 'pi', maxTurns: 20 } })
    setConfig({ agent: { sdkEngine: 'halo' } })
    expect(vi.mocked(saveConfig).mock.calls.map(([update]) => update.agent?.sdkEngine)).toEqual(['pi', 'halo'])
  })

  it.each(['anthropic', 'codex'] as const)('changes the %s default without manufacturing executable trust', sdkEngine => {
    vi.mocked(getConfig).mockReturnValue({ agent: { sdkEngine: 'halo', ccRuntime: { selectedPath: '/old', discoveryCompleted: true } } } as any)
    vi.mocked(saveConfig).mockClear()
    vi.mocked(isConfigUnreadable).mockReturnValue(false)
    setConfig({ agent: { sdkEngine } })
    const saved = vi.mocked(saveConfig).mock.calls[0][0]
    expect(saved.agent).toMatchObject({ sdkEngine })
    expect(saved.agent?.ccRuntime).toBeUndefined()
    expect(saved.agent?.codexRuntime).toBeUndefined()
  })

  it.each(['ccRuntime', 'codexRuntime', 'piRuntime'] as const)('does not accept %s paths, integrity or selection origin from a client snapshot', key => {
    vi.mocked(getConfig).mockReturnValue({ agent: { sdkEngine: 'halo', [key]: { selectedPath: '/checked', selectionOrigin: 'user' } } } as any)
    vi.mocked(saveConfig).mockClear()
    setConfig({ agent: { maxTurns: 200, [key]: { selectedPath: '/untrusted', selectionOrigin: 'user', managedIntegrity: 'untrusted' } } })
    expect(vi.mocked(saveConfig).mock.calls[0][0].agent).toEqual({ maxTurns: 200 })
  })
})

describe('managed account configuration writes', () => {
  const live = {
    id: 'a', name: 'Account A', authType: 'oauth', provider: 'chatgpt',
    accessToken: 'live-access', refreshToken: 'live-refresh', tokenExpires: 1000,
    user: { uid: 'account-a', name: 'Account' }, model: 'chosen', apiUrl: '',
    modelCatalogCache: { entries: ['live'] }, availableModels: ['live']
  }

  it('does not turn damaged image settings into an implicit single-account selection on a general save', () => {
    const incoming = { aiSources: { version: 2, currentId: 'a', sources: [live] } }
    preserveManagedSources(incoming, { aiSources: { ...incoming.aiSources, images: null } })
    expect(incoming.aiSources).toHaveProperty('images', null)
  })

  it('preserves live managed metadata, auth, routing and catalog data', () => {
    const incoming = { aiSources: { version: 2, currentId: 'a', sources: [{
      ...live, name: 'Renamed', model: 'new-model', accessToken: 'stale', refreshToken: 'stale',
      tokenExpires: 1, user: { uid: 'other' }, provider: 'claude', apiUrl: 'https://wrong.example',
      modelCatalogCache: { entries: ['stale'] }, availableModels: ['stale']
    }] } }
    preserveManagedSources(incoming, { aiSources: { version: 2, currentId: 'a', sources: [live] } })
    expect(incoming.aiSources.sources).toEqual([live])
  })

  it('keeps the deployment account authoritative and ignores client claims to that role', () => {
    const deployment = { id: 'deployment', authType: 'api-key', managedBy: 'server-env', apiKey: 'deployed' }
    const incoming = { aiSources: { version: 2, currentId: 'other', sources: [{ id: 'other', authType: 'api-key', managedBy: 'server-env' }] } }
    preserveManagedSources(incoming, { aiSources: { version: 2, currentId: deployment.id, sources: [deployment] } })
    expect(incoming.aiSources.sources).toEqual([{ id: 'other', authType: 'api-key' }, deployment])
  })

  it('retains newly added accounts and cannot resurrect removed accounts from stale snapshots', () => {
    const incoming = { aiSources: { version: 2, currentId: 'removed', sources: [{ ...live, id: 'removed' }] } }
    preserveManagedSources(incoming, { aiSources: { version: 2, currentId: 'a', sources: [live] } })
    expect(incoming.aiSources).toEqual({ version: 2, currentId: 'a', sources: [live] })
  })

  it('allows custom API additions without removing managed accounts omitted by a client', () => {
    const custom = { id: 'custom', authType: 'api-key', apiKey: 'new-key' }
    const incoming = { aiSources: { version: 2, currentId: 'custom', sources: [custom] } }
    preserveManagedSources(incoming, { aiSources: { version: 2, currentId: 'a', sources: [live] } })
    expect(incoming.aiSources.sources).toEqual([custom, live])
  })

  it('takes the marks only refreshes write from the saved account, never from the client\'s copy', () => {
    const saved = {
      id: 'k', authType: 'api-key', provider: 'custom', apiKey: 'sk-a', apiUrl: 'http://gateway.example/v1', model: 'm1',
      availableModels: [{ id: 'm1', name: 'm1' }, { id: 'm2', name: 'm2' }], liveCatalog: true, keyRejected: { detail: 'denied', at: 't' }
    }
    const incoming = { aiSources: { version: 2, currentId: 'k', sources: [{ ...saved, keyRejected: { detail: 'forged', at: 'now' }, availableModels: [{ id: 'm1', name: 'm1' }] }] } }
    preserveManagedSources(incoming, { aiSources: { version: 2, currentId: 'k', sources: [saved] } })
    expect(incoming.aiSources.sources[0]).toMatchObject({ liveCatalog: true, keyRejected: { detail: 'denied' } })
  })

  it('does not let a client claim the marks for an account that has none, or keep them for another key or a list it typed', () => {
    const saved = { id: 'k', authType: 'api-key', provider: 'custom', apiKey: 'sk-a', apiUrl: 'http://gateway.example/v1', availableModels: [{ id: 'm1', name: 'm1' }] }
    const claim = { aiSources: { version: 2, currentId: 'k', sources: [{ ...saved, liveCatalog: true, keyRejected: { at: 'now' } }] } }
    preserveManagedSources(claim, { aiSources: { version: 2, currentId: 'k', sources: [saved] } })
    expect(claim.aiSources.sources[0]).not.toHaveProperty('liveCatalog')
    expect(claim.aiSources.sources[0]).not.toHaveProperty('keyRejected')

    const marked = { ...saved, liveCatalog: true, keyRejected: { detail: 'denied', at: 't' } }
    const moved = { aiSources: { version: 2, currentId: 'k', sources: [{ ...marked, apiKey: 'sk-b' }] } }
    preserveManagedSources(moved, { aiSources: { version: 2, currentId: 'k', sources: [marked] } })
    expect(moved.aiSources.sources[0]).not.toHaveProperty('keyRejected')
    expect(moved.aiSources.sources[0]).not.toHaveProperty('liveCatalog')

    const typed = { aiSources: { version: 2, currentId: 'k', sources: [{ ...marked, availableModels: [{ id: 'm1', name: 'm1' }, { id: 'typed', name: 'typed' }] }] } }
    preserveManagedSources(typed, { aiSources: { version: 2, currentId: 'k', sources: [marked] } })
    expect(typed.aiSources.sources[0]).not.toHaveProperty('liveCatalog')
    expect(typed.aiSources.sources[0]).toHaveProperty('keyRejected')
  })

  it('cannot roll back live account selection or model overrides from an unrelated settings save', () => {
    const accountB = { ...live, id: 'b', name: 'Renamed B', model: 'new-b', modelOverrides: { 'new-b': { contextWindow: 400000 } } }
    const incoming = { aiSources: { version: 2, currentId: 'a', sources: [live, {
      ...accountB, name: 'Old B', model: 'old-b', modelOverrides: {}
    }] }, appearance: { theme: 'light' } }
    preserveManagedSources(incoming, { aiSources: { version: 2, currentId: 'b', sources: [live, accountB] } })
    expect(incoming.aiSources).toEqual({ version: 2, currentId: 'b', sources: [live, accountB] })
    expect(incoming.appearance).toEqual({ theme: 'light' })
  })

  it('keeps the live load-balancing groups and chosen group, whatever a stale snapshot carries', () => {
    const group = { id: 'g', name: 'Daily', strategy: 'priority', members: [{ sourceId: 'a', modelId: 'm' }], createdAt: 'c', updatedAt: 'u' }
    const staleGroup = { ...group, name: 'Old name', members: [] }
    const incoming = { aiSources: { version: 2, currentId: 'a', sources: [live], groups: [staleGroup], currentGroupId: 'gone' } }
    preserveManagedSources(incoming, { aiSources: { version: 2, currentId: 'a', sources: [live], groups: [group], currentGroupId: 'g' } })
    expect(incoming.aiSources).toEqual({ version: 2, currentId: 'a', sources: [live], groups: [group], currentGroupId: 'g' })
  })

  it('cannot create groups from a snapshot of a configuration that has none', () => {
    const incoming = { aiSources: { version: 2, currentId: 'a', sources: [live], groups: [{ id: 'g' }], currentGroupId: 'g' } }
    preserveManagedSources(incoming, { aiSources: { version: 2, currentId: 'a', sources: [live] } })
    expect(incoming.aiSources).toEqual({ version: 2, currentId: 'a', sources: [live] })
  })

  it('takes an account\'s models out of the groups when a save drops the account', () => {
    const custom = { id: 'custom', authType: 'api-key', apiKey: 'key' }
    const group = {
      id: 'g', name: 'Daily', strategy: 'priority', createdAt: 'c', updatedAt: 'u',
      members: [{ sourceId: 'custom', modelId: 'm' }, { sourceId: 'a', modelId: 'm' }],
    }
    const incoming = { aiSources: { version: 2, currentId: 'a', sources: [] as unknown[] } }
    preserveManagedSources(incoming, { aiSources: { version: 2, currentId: 'a', sources: [live, custom], groups: [group] } })
    expect((incoming.aiSources as any).groups[0].members).toEqual([{ sourceId: 'a', modelId: 'm' }])
  })

  it('rejects malformed or duplicate-id snapshots instead of erasing account state', () => {
    expect(() => preserveManagedSources({ aiSources: null }, {})).toThrow('Invalid AI sources')
    expect(() => preserveManagedSources({ aiSources: { version: 2, sources: [live, live] } }, {})).toThrow('Duplicate AI source ids')
  })

  it('applies the protection on the HTTP configuration save path', () => {
    vi.mocked(getConfig).mockReturnValue({ aiSources: { version: 2, currentId: 'a', sources: [live] } } as any)
    setConfig({ aiSources: { version: 2, currentId: 'a', sources: [{ ...live, accessToken: 'stale' }] } })
    expect(saveConfig).toHaveBeenLastCalledWith({ aiSources: { version: 2, currentId: 'a', sources: [live] } })
  })

  it('reports a save that an unreadable config file kept off disk as not saved', () => {
    vi.mocked(getConfig).mockReturnValue({} as any)
    vi.mocked(isConfigUnreadable).mockReturnValueOnce(true)

    const result = setConfig({ appearance: { theme: 'dark' } })

    expect(result).toMatchObject({ success: false, code: 'CONFIG_UNREADABLE' })
    expect(result.error).toContain('/home/user/.halo/config.json')
  })
})

describe('settings snapshot stamps', () => {
  it('stamp a good read with the failures so far, and a read that fell back to defaults with -1', () => {
    vi.mocked(getConfigReadFailureCount).mockReturnValueOnce(3)
    expect(configSnapshotEpoch()).toBe(3)

    vi.mocked(isConfigUnreadable).mockReturnValueOnce(true)
    expect(configSnapshotEpoch()).toBe(-1)
  })

  it('let a save through only when no read has failed since its settings were loaded', () => {
    vi.mocked(getConfigReadFailureCount).mockReturnValue(3)
    try {
      expect(reloadRequiredBeforeSave(3)).toBeNull()
      expect(reloadRequiredBeforeSave(2)).toMatchObject({ success: false, code: 'CONFIG_RELOAD_REQUIRED' })
      expect(reloadRequiredBeforeSave(-1)).toMatchObject({ success: false, code: 'CONFIG_RELOAD_REQUIRED' })
      // No stamp: not judged here.
      expect(reloadRequiredBeforeSave(undefined)).toBeNull()
    } finally {
      vi.mocked(getConfigReadFailureCount).mockReturnValue(0)
    }
  })

  it('leave a save made while the file is still unreadable to the not-saved answer', () => {
    vi.mocked(isConfigUnreadable).mockReturnValueOnce(true)
    expect(reloadRequiredBeforeSave(-1)).toBeNull()
  })

  it('refuse a stale save on the HTTP path before anything is written', () => {
    vi.mocked(getConfig).mockReturnValue({} as any)
    vi.mocked(saveConfig).mockClear()
    vi.mocked(getConfigReadFailureCount).mockReturnValue(1)
    try {
      expect(setConfig({ imChannels: { instances: [] } }, 0)).toMatchObject({ code: 'CONFIG_RELOAD_REQUIRED' })
      expect(saveConfig).not.toHaveBeenCalled()
    } finally {
      vi.mocked(getConfigReadFailureCount).mockReturnValue(0)
    }
  })
})

describe('managed subagent model settings', () => {
  it('preserves live assignments and mode against stale full-config saves', () => {
    const live = { version: 1, revision: 7, policyRevision: 3, selectionMode: 'task', profiles: [] }
    const updates = { aiSources: { version: 2, sources: [], currentId: null, subagentModels: { revision: 1 } } }
    preserveManagedSources(updates, { aiSources: { version: 2, sources: [], currentId: null, subagentModels: live } })
    expect(updates.aiSources.subagentModels).toBe(live)
  })
  it('cannot inject assignments through a generic save before activation', () => {
    const updates = { aiSources: { version: 2, sources: [], currentId: null, subagentModels: { revision: 1 } } }
    preserveManagedSources(updates, { aiSources: { version: 2, sources: [], currentId: null } })
    expect(updates.aiSources).not.toHaveProperty('subagentModels')
  })
})

describe('config controller model fetching', () => {
  beforeEach(() => {
    fetchModelListMock.mockReset()
  })

  it('remembers which models an endpoint listed, for the list a person then saves', async () => {
    fetchModelListMock.mockResolvedValue([{ id: 'model-a', name: 'model-a' }])
    await fetchModels('sk-test-placeholder', 'http://gateway.example/public')
    expect(noteModelListReadMock).toHaveBeenCalledWith('sk-test-placeholder', 'http://gateway.example/public', [{ id: 'model-a', name: 'model-a' }])
    noteModelListReadMock.mockClear()
    fetchModelListMock.mockRejectedValue(new ModelFetchError({ code: 'MODEL_FETCH_UNAUTHORIZED' }))
    await fetchModels('sk-test-placeholder', 'http://gateway.example/public')
    expect(noteModelListReadMock).not.toHaveBeenCalled()
  })

  it('reads the list the account\'s endpoint serves, with a preset\'s own models path', async () => {
    fetchModelListMock.mockResolvedValue([{ id: 'model-a', name: 'model-a' }])

    await expect(fetchModels('sk-test-placeholder', 'http://gateway.example/public', '/v1/models')).resolves.toEqual({
      success: true,
      data: { models: [{ id: 'model-a', name: 'model-a' }] }
    })
    expect(fetchModelListMock).toHaveBeenCalledWith({
      apiKey: 'sk-test-placeholder',
      apiUrl: 'http://gateway.example/public',
      modelsPath: '/v1/models'
    })
  })

  it('preserves a stable model-fetch error code and safe detail', async () => {
    fetchModelListMock.mockRejectedValue(new ModelFetchError({
      code: 'MODEL_FETCH_UNAUTHORIZED',
      detail: 'Invalid Authentication'
    }))

    await expect(fetchModels('sk-test-placeholder', 'https://example.com/v1')).resolves.toEqual({
      success: false,
      code: 'MODEL_FETCH_UNAUTHORIZED',
      error: 'Invalid Authentication'
    })
  })

  it('omits a generic duplicate detail when the provider did not send one', async () => {
    fetchModelListMock.mockRejectedValue(new ModelFetchError({
      code: 'MODEL_FETCH_NOT_FOUND'
    }))

    await expect(fetchModels('sk-test-placeholder', 'https://example.com/v1')).resolves.toEqual({
      success: false,
      code: 'MODEL_FETCH_NOT_FOUND'
    })
  })

  it('omits unexpected exception messages from the response', async () => {
    fetchModelListMock.mockRejectedValue(new Error(
      'proxy credentials at /Users/private/config'
    ))

    await expect(fetchModels('sk-test-placeholder', 'https://example.com/v1')).resolves.toEqual({
      success: false,
      code: 'MODEL_FETCH_FAILED'
    })
  })
})

describe('validateApi', () => {
  it('hands a remote client the failure category as the error and the gateway text beside the result', async () => {
    vi.mocked(validateApiConnection).mockResolvedValue({
      valid: false,
      message: 'Access denied - check API key permissions',
      detail: 'ip blacklist denied',
      normalizedUrl: 'https://gateway.example/v1/responses'
    })

    await expect(validateApi('sk-test-placeholder', 'https://gateway.example/v1', 'responses', 'm1')).resolves.toEqual({
      success: false,
      data: { model: undefined, normalizedUrl: 'https://gateway.example/v1/responses', detail: 'ip blacklist denied' },
      error: 'Access denied - check API key permissions'
    })
    expect(validateApiConnection).toHaveBeenCalledWith({
      apiKey: 'sk-test-placeholder',
      apiUrl: 'https://gateway.example/v1',
      provider: 'responses',
      model: 'm1'
    })
  })
})
