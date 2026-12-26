/**
 * Config Service Unit Tests
 *
 * Tests for the configuration management service.
 * Covers config loading, saving, validation, and defaults.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import type { AISourcesConfig } from '../../../src/shared/types/ai-sources'

vi.mock('../../../src/main/foundation/credential-safety', () => ({
  isCredentialAtRestSafe: vi.fn(() => false),
}))

vi.mock('../../../src/main/foundation/product-config', async original => ({
  ...await original<typeof import('../../../src/main/foundation/product-config')>(),
  getProductFederationGatewayUrl: vi.fn(),
}))

// Import after mocks are set up
import {
  getConfig,
  saveConfig,
  getHaloDir,
  getConfigPath,
  initializeApp,
  getCredentialsGeneration,
  onApiConfigChange,
  onAiSourcesConfigChange,
  migrateCredentialEncryption,
  getCredentialDecodeFailures,
  getFederationGatewayUrl
} from '../../../src/main/foundation/config.service'
import { getProductFederationGatewayUrl } from '../../../src/main/foundation/product-config'
import { isCredentialAtRestSafe } from '../../../src/main/foundation/credential-safety'
import {
  decodeFromStorage,
  needsKeyMigration,
  __encryptLegacyV1ForTests,
  __resetKeyCacheForTests,
} from '../../../src/main/foundation/crypto-envelope'

type MockFn = ReturnType<typeof vi.fn>
function setCredentialAtRestSafe(on: boolean): void {
  ;(isCredentialAtRestSafe as unknown as MockFn).mockReturnValue(on)
}

describe('Config Service', () => {
  describe('getHaloDir', () => {
    it('should return path to .halo directory in home', () => {
      const haloDir = getHaloDir()
      expect(haloDir).toContain('.halo')
    })
  })

  describe('getConfigPath', () => {
    it('should return path to config.json', () => {
      const configPath = getConfigPath()
      expect(configPath).toContain('config.json')
      expect(configPath).toContain('.halo')
    })
  })

  describe('initializeApp', () => {
    it('should create necessary directories', async () => {
      await initializeApp()

      const haloDir = getHaloDir()
      expect(fs.existsSync(haloDir)).toBe(true)
      expect(fs.existsSync(path.join(haloDir, 'temp'))).toBe(true)
      expect(fs.existsSync(path.join(haloDir, 'spaces'))).toBe(true)
    })

    it('should create default config if not exists', async () => {
      await initializeApp()

      const configPath = getConfigPath()
      expect(fs.existsSync(configPath)).toBe(true)

      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
      expect(config.api).toBeDefined()
      expect(config.permissions).toBeDefined()
    })
  })

  describe('getConfig', () => {
    it('should return default config when no config file exists', () => {
      const config = getConfig()

      expect(config.api.provider).toBe('anthropic')
      expect(config.api.apiKey).toBe('')
      expect(config.api.apiUrl).toBe('https://api.anthropic.com')
      expect(config.permissions.commandExecution).toBe('ask')
      expect(config.appearance.theme).toBe('system')
      expect(config.isFirstLaunch).toBe(true)
    })

    it('should merge saved config with defaults', async () => {
      await initializeApp()

      // Save partial config
      const configPath = getConfigPath()
      fs.writeFileSync(configPath, JSON.stringify({
        api: { apiKey: 'test-key' },
        isFirstLaunch: false
      }))

      const config = getConfig()

      // Saved values
      expect(config.api.apiKey).toBe('test-key')
      expect(config.isFirstLaunch).toBe(false)

      // Default values for missing fields
      expect(config.api.provider).toBe('anthropic')
      expect(config.api.apiUrl).toBe('https://api.anthropic.com')
      expect(config.permissions.fileAccess).toBe('allow')
    })
  })

  describe('saveConfig', () => {
    beforeEach(async () => {
      await initializeApp()
    })

    it('publishes saved AI source snapshots synchronously without rereading for subscribers', () => {
      const savedSnapshots = vi.fn()
      const stop = onAiSourcesConfigChange(savedSnapshots)
      try {
        const aiSources: AISourcesConfig = { version: 2, currentId: null, sources: [], groups: [] }
        saveConfig({ aiSources })
        expect(savedSnapshots).toHaveBeenLastCalledWith(aiSources)
        saveConfig({ appearance: { theme: 'light' } })
        expect(savedSnapshots).toHaveBeenCalledTimes(1)
        stop()
        saveConfig({ aiSources })
        expect(savedSnapshots).toHaveBeenCalledTimes(1)
      } finally {
        stop()
      }
    })

    it('does not publish AI sources when the settings cannot be saved', () => {
      fs.writeFileSync(getConfigPath(), '{broken')
      const savedSnapshots = vi.fn()
      const stop = onAiSourcesConfigChange(savedSnapshots)
      try {
        saveConfig({ aiSources: { version: 2, currentId: null, sources: [] } })
        expect(savedSnapshots).not.toHaveBeenCalled()
      } finally {
        stop()
      }
    })

    it('does not publish AI sources if the atomic replacement cannot be written', () => {
      const savedSnapshots = vi.fn()
      const stop = onAiSourcesConfigChange(savedSnapshots)
      fs.mkdirSync(`${getConfigPath()}.tmp`)
      try {
        expect(() => saveConfig({ aiSources: { version: 2, currentId: null, sources: [] } })).toThrow()
        expect(savedSnapshots).not.toHaveBeenCalled()
      } finally {
        stop()
      }
    })

    it('should save config to file', () => {
      saveConfig({ api: { apiKey: 'new-key' } } as any)

      const configPath = getConfigPath()
      const saved = JSON.parse(fs.readFileSync(configPath, 'utf-8'))

      expect(saved.api.apiKey).toBe('new-key')
    })

    it('should merge with existing config', () => {
      // Save initial config
      saveConfig({ api: { apiKey: 'key1' } } as any)

      // Save another field
      saveConfig({ isFirstLaunch: false })

      const config = getConfig()
      expect(config.api.apiKey).toBe('key1')
      expect(config.isFirstLaunch).toBe(false)
    })

    it('should deep merge nested objects', () => {
      saveConfig({
        api: { apiKey: 'test-key' }
      } as any)

      saveConfig({
        api: { model: 'claude-3-opus' }
      } as any)

      const config = getConfig()
      expect(config.api.apiKey).toBe('test-key')
      expect(config.api.model).toBe('claude-3-opus')
    })

    it('should replace mcpServers entirely', () => {
      saveConfig({
        mcpServers: { server1: { command: 'cmd1' } }
      } as any)

      saveConfig({
        mcpServers: { server2: { command: 'cmd2' } }
      } as any)

      const config = getConfig()
      expect(config.mcpServers).toEqual({ server2: { command: 'cmd2' } })
    })
  })

  describe('federation gateway defaults', () => {
    const productUrl = 'https://relay.example.test/'

    beforeEach(() => {
      vi.mocked(getProductFederationGatewayUrl).mockReturnValue(productUrl)
    })

    afterEach(() => {
      vi.mocked(getProductFederationGatewayUrl).mockReset()
    })

    it('uses the build gateway on first launch without creating user settings', () => {
      expect(getFederationGatewayUrl()).toBe(productUrl)
      expect(getConfig().federation).toBeUndefined()
      expect(fs.existsSync(getConfigPath())).toBe(false)
    })

    it.each([undefined, '', '   '])('inherits the build default for an existing override of %s without rewriting it', gatewayUrl => {
      const saved = JSON.stringify({ federation: { gatewayUrl }, appearance: { theme: 'light' } })
      fs.writeFileSync(getConfigPath(), saved)

      expect(getFederationGatewayUrl()).toBe(productUrl)
      expect(fs.readFileSync(getConfigPath(), 'utf8')).toBe(saved)
      expect(getConfig().federation?.gatewayUrl).toBe(gatewayUrl)
    })

    it('preserves and prioritizes a custom gateway', () => {
      const saved = JSON.stringify({ federation: { gatewayUrl: ' https://custom.example.test/ ' } })
      fs.writeFileSync(getConfigPath(), saved)

      expect(getFederationGatewayUrl()).toBe('https://custom.example.test/')
      expect(fs.readFileSync(getConfigPath(), 'utf8')).toBe(saved)
    })

    it.each([undefined, '', '   '])('keeps LAN-only behavior without a non-empty build default of %s', gatewayUrl => {
      vi.mocked(getProductFederationGatewayUrl).mockReturnValue(gatewayUrl)
      expect(getFederationGatewayUrl()).toBeNull()
    })

    it('trims the build default without persisting it on an unrelated save', () => {
      vi.mocked(getProductFederationGatewayUrl).mockReturnValue(` ${productUrl} `)
      saveConfig({ appearance: { theme: 'light' } })

      expect(getFederationGatewayUrl()).toBe(productUrl)
      expect(JSON.parse(fs.readFileSync(getConfigPath(), 'utf8')).federation).toBeUndefined()
    })

    it('restores the build default when an override is cleared through a JSON patch', () => {
      saveConfig({ federation: { gatewayUrl: 'https://custom.example.test/' } })
      saveConfig(JSON.parse(JSON.stringify({ federation: { gatewayUrl: '' } })))

      expect(getFederationGatewayUrl()).toBe(productUrl)
      expect(getConfig().federation?.gatewayUrl).toBe('')
    })
  })

  // Guards the session-rebuild signal: anything baked into the CC subprocess at
  // startup (API key, model, modelOverrides) must influence the signature so
  // ModelConfigPanel edits take effect without an app restart.
  describe('credentials generation invalidation', () => {
    const sourceId = '11111111-1111-1111-1111-111111111111'

    function makeApiKeySource(extra: Record<string, unknown> = {}): AISourcesConfig {
      return {
        version: 2 as const,
        currentId: sourceId,
        sources: [
          {
            id: sourceId,
            name: 'Test',
            provider: 'custom' as const,
            authType: 'api-key' as const,
            apiUrl: 'https://example.com',
            apiKey: 'sk-test',
            model: 'deepseek-v4-flash',
            availableModels: [{ id: 'deepseek-v4-flash', name: 'DeepSeek v4 Flash' }],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            ...extra
          }
        ]
      }
    }

    beforeEach(async () => {
      await initializeApp()
      // Establish baseline source so subsequent saves are diffs, not first-set.
      saveConfig({ aiSources: makeApiKeySource() } as any)
    })

    it('changes only the source generation when the default model changes', () => {
      const global = getCredentialsGeneration()
      const before = getCredentialsGeneration(sourceId)
      saveConfig({ aiSources: makeApiKeySource({ model: 'deepseek-chat' }) } as any)
      expect(getCredentialsGeneration(sourceId)).not.toBe(before)
      expect(getCredentialsGeneration()).toBe(global)
    })

    it('increments generation when modelOverrides is first added', () => {
      const before = getCredentialsGeneration(sourceId)
      saveConfig({
        aiSources: makeApiKeySource({
          modelOverrides: { 'deepseek-v4-flash': { contextWindow: 500_000 } }
        })
      } as any)
      expect(getCredentialsGeneration(sourceId)).not.toBe(before)
    })

    it('increments generation when modelOverrides value changes', () => {
      saveConfig({
        aiSources: makeApiKeySource({
          modelOverrides: { 'deepseek-v4-flash': { contextWindow: 200_000 } }
        })
      } as any)
      const before = getCredentialsGeneration(sourceId)
      saveConfig({
        aiSources: makeApiKeySource({
          modelOverrides: { 'deepseek-v4-flash': { contextWindow: 500_000 } }
        })
      } as any)
      // 500K crosses the [1m] unlock threshold (200K) — sessions MUST rebuild
      // so the next CC subprocess is spawned with the suffixed sdkModel.
      expect(getCredentialsGeneration(sourceId)).not.toBe(before)
    })

    it('increments generation when maxOutputTokens override changes', () => {
      saveConfig({
        aiSources: makeApiKeySource({
          modelOverrides: { 'deepseek-v4-flash': { maxOutputTokens: 32_000 } }
        })
      } as any)
      const before = getCredentialsGeneration(sourceId)
      saveConfig({
        aiSources: makeApiKeySource({
          modelOverrides: { 'deepseek-v4-flash': { maxOutputTokens: 64_000 } }
        })
      } as any)
      // CLAUDE_CODE_MAX_OUTPUT_TOKENS is injected at subprocess startup; the
      // session-rebuild signal is the only way the new cap reaches CC.
      expect(getCredentialsGeneration(sourceId)).not.toBe(before)
    })

    it('does NOT increment when modelOverrides is saved unchanged', () => {
      // Idempotency check: a no-op save (e.g. user opens panel, closes without
      // editing) must not churn sessions. Stable serialization (sorted keys)
      // guards this.
      saveConfig({
        aiSources: makeApiKeySource({
          modelOverrides: {
            'model-a': { contextWindow: 100_000 },
            'model-b': { contextWindow: 300_000 }
          }
        })
      } as any)
      const before = getCredentialsGeneration(sourceId)
      saveConfig({
        aiSources: makeApiKeySource({
          modelOverrides: {
            // Different key insertion order — serializer must normalize.
            'model-b': { contextWindow: 300_000 },
            'model-a': { contextWindow: 100_000 }
          }
        })
      } as any)
      expect(getCredentialsGeneration(sourceId)).toBe(before)
    })

    it('does NOT increment when an unrelated field changes', () => {
      const before = getCredentialsGeneration(sourceId)
      saveConfig({ isFirstLaunch: false })
      expect(getCredentialsGeneration(sourceId)).toBe(before)
    })

    it('increments generation when the active model\'s catalog capability changes', () => {
      // Simulates a "Fetch Models" refresh that updates the provider-declared
      // capability for the currently selected model without touching model id
      // or modelOverrides — modelCapabilitiesService.resolve() picks this up
      // via its catalogCapability parameter, so the running CC subprocess env
      // must be rebuilt too, or it keeps the stale contextWindow/maxOutputTokens.
      saveConfig({
        aiSources: makeApiKeySource({
          availableModels: [{
            id: 'deepseek-v4-flash',
            name: 'DeepSeek v4 Flash',
            capabilities: { contextWindow: 200_000, maxOutputTokens: 64_000 }
          }]
        })
      } as any)
      const before = getCredentialsGeneration(sourceId)
      saveConfig({
        aiSources: makeApiKeySource({
          availableModels: [{
            id: 'deepseek-v4-flash',
            name: 'DeepSeek v4 Flash',
            capabilities: { contextWindow: 1_310_720, maxOutputTokens: 131_072 }
          }]
        })
      } as any)
      expect(getCredentialsGeneration(sourceId)).not.toBe(before)
    })

    it('changes the source generation for a non-default model capability because conversations can pin it', () => {
      saveConfig({
        aiSources: makeApiKeySource({
          availableModels: [
            { id: 'deepseek-v4-flash', name: 'DeepSeek v4 Flash' },
            { id: 'other-model', name: 'Other', capabilities: { contextWindow: 100_000 } }
          ]
        })
      } as any)
      const before = getCredentialsGeneration(sourceId)
      saveConfig({
        aiSources: makeApiKeySource({
          availableModels: [
            { id: 'deepseek-v4-flash', name: 'DeepSeek v4 Flash' },
            { id: 'other-model', name: 'Other', capabilities: { contextWindow: 999_000 } }
          ]
        })
      } as any)
      expect(getCredentialsGeneration(sourceId)).not.toBe(before)
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('keeps every epoch and emits nothing when only an OAuth token rotates', () => {
      vi.useFakeTimers()
      const config = makeApiKeySource()
      const other = { ...config.sources[0], id: 'rotating-account', authType: 'oauth' as const, provider: 'chatgpt', accessToken: 'test-token' }
      saveConfig({ aiSources: { ...config, sources: [...config.sources, other] } })
      vi.runOnlyPendingTimers()
      const handler = vi.fn()
      const unsubscribe = onApiConfigChange(handler)
      try {
        const before = getCredentialsGeneration(other.id)
        saveConfig({ aiSources: { ...config, sources: [...config.sources, {
          ...other, accessToken: 'test-rotated-token', refreshToken: 'test-rotated-refresh', tokenExpires: 42
        }] } })
        vi.runOnlyPendingTimers()
        expect(getCredentialsGeneration(other.id)).toBe(before)
        expect(handler).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
      }
    })

    it('emits only affected account ids and leaves other source and global epochs unchanged', () => {
      vi.useFakeTimers()
      const config = makeApiKeySource()
      const other = { ...config.sources[0], id: 'other-account', authType: 'oauth' as const, provider: 'chatgpt', accessToken: 'test-token' }
      saveConfig({ aiSources: { ...config, sources: [...config.sources, other] } })
      vi.runOnlyPendingTimers()
      const handler = vi.fn()
      const unsubscribe = onApiConfigChange(handler)
      try {
        const global = getCredentialsGeneration()
        const first = getCredentialsGeneration(sourceId)
        const second = getCredentialsGeneration(other.id)
        saveConfig({ aiSources: { ...config, sources: [...config.sources, { ...other, accountId: 'test-other-workspace' }] } })
        expect(getCredentialsGeneration()).toBe(global)
        expect(getCredentialsGeneration(sourceId)).toBe(first)
        expect(getCredentialsGeneration(other.id)).not.toBe(second)
        expect(handler).not.toHaveBeenCalled()
        vi.runOnlyPendingTimers()
        expect(handler).toHaveBeenCalledTimes(1)
        expect(handler).toHaveBeenCalledWith({ sourceIds: [other.id], selectionChanged: false })
      } finally {
        unsubscribe()
      }
    })

    it('selection-only changes report the new seed without changing any epochs', () => {
      vi.useFakeTimers()
      const config = makeApiKeySource()
      const sources = [...config.sources, { ...config.sources[0], id: 'other-account' }]
      saveConfig({ aiSources: { ...config, sources } })
      vi.runOnlyPendingTimers()
      const before = [getCredentialsGeneration(), ...sources.map(source => getCredentialsGeneration(source.id))]
      const handler = vi.fn()
      const unsubscribe = onApiConfigChange(handler)
      try {
        saveConfig({ aiSources: { ...config, sources, currentId: 'other-account' } })
        expect([getCredentialsGeneration(), ...sources.map(source => getCredentialsGeneration(source.id))]).toEqual(before)
        vi.runOnlyPendingTimers()
        expect(handler).toHaveBeenCalledTimes(1)
        expect(handler).toHaveBeenCalledWith({ sourceIds: [], selectionChanged: true })
      } finally {
        unsubscribe()
      }
    })

    it('legacy partial API no-ops do not invalidate; real legacy changes increment only the global epoch', () => {
      vi.useFakeTimers()
      const handler = vi.fn()
      const unsubscribe = onApiConfigChange(handler)
      try {
        const before = getCredentialsGeneration()
        saveConfig({ api: { apiKey: getConfig().api.apiKey } })
        vi.runOnlyPendingTimers()
        expect(getCredentialsGeneration()).toBe(before)
        expect(handler).not.toHaveBeenCalled()
        saveConfig({ api: { model: 'legacy-model' } })
        expect(getCredentialsGeneration()).toBe(before + 1)
        vi.runOnlyPendingTimers()
        expect(handler).toHaveBeenCalledTimes(1)
        expect(handler).toHaveBeenCalledWith(undefined)
      } finally {
        unsubscribe()
      }
    })

    it('prunes deleted epochs and re-adding the same id cannot reuse its old version', () => {
      const before = getCredentialsGeneration(sourceId)
      saveConfig({ aiSources: { version: 2, currentId: null, sources: [] } })
      const deleted = getCredentialsGeneration(sourceId)
      expect(deleted).not.toBe(before)
      saveConfig({ aiSources: makeApiKeySource() })
      const recreated = getCredentialsGeneration(sourceId)
      expect(recreated).not.toBe(before)
      expect(recreated).not.toBe(deleted)
    })

    it('includes the source id even when both sources have no stored epoch', () => {
      expect(getCredentialsGeneration('missing-a')).not.toBe(getCredentialsGeneration('missing-b'))
    })

    it('ignores display metadata, source ordering and catalog timestamps', () => {
      const config = makeApiKeySource({
        modelCatalogCache: {
          provider: 'chatgpt', version: 1, fetchedAt: '2026-01-01T00:00:00Z',
          entries: [{ slug: 'model', supports_reasoning_summary_parameter: true, use_responses_lite: false }]
        }
      })
      saveConfig({ aiSources: config })
      const before = getCredentialsGeneration(sourceId)
      const source = config.sources[0]
      saveConfig({ aiSources: { ...config, sources: [{ ...source, name: 'Renamed', updatedAt: '2026-02-01', modelCatalogCache: {
        ...source.modelCatalogCache, fetchedAt: '2026-02-01T00:00:00Z'
      } }] } } as any)
      expect(getCredentialsGeneration(sourceId)).toBe(before)
    })

    it.each([
      { user: { uid: 'another-account', name: 'Account' } },
      { accountId: 'test-workspace' },
      { profileArn: 'test-profile' },
      { apiType: 'responses' },
      { modelOverrides: { 'deepseek-v4-flash': { vision: false } } },
      { availableModels: [{ id: 'deepseek-v4-flash', name: 'DeepSeek', supportsVision: false }] },
      { availableModels: [{ id: 'deepseek-v4-flash', name: 'DeepSeek', audioInput: false }] },
      { modelCatalogCache: { provider: 'chatgpt', version: 1, fetchedAt: '2026-01-01', entries: [{ slug: 'model', use_responses_lite: true }] } },
    ])('tracks source account-routing and capability changes: %j', (updates) => {
      const before = getCredentialsGeneration(sourceId)
      const global = getCredentialsGeneration()
      saveConfig({ aiSources: makeApiKeySource(updates) } as any)
      expect(getCredentialsGeneration(sourceId)).not.toBe(before)
      expect(getCredentialsGeneration()).toBe(global)
    })
  })

  // A session on a group bakes in only what every member can do, so only changes
  // to that reach it; the router reads members, order and keys on each request.
  describe('load-balancing groups', () => {
    const accountA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const accountB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    const groupId = 'gggggggg-gggg-gggg-gggg-gggggggggggg'

    const account = (id: string, extra: Record<string, unknown> = {}) => ({
      id, name: id, provider: 'custom' as const, authType: 'api-key' as const, apiUrl: 'https://example.com',
      apiKey: `sk-${id}`, model: 'm1', availableModels: [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...extra
    })
    const group = (extra: Record<string, unknown> = {}) => ({
      id: groupId, name: 'Daily', strategy: 'priority' as const,
      members: [{ sourceId: accountA, modelId: 'm1' }, { sourceId: accountB, modelId: 'm1' }],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...extra
    })
    const config = (groups: unknown[], sources = [account(accountA), account(accountB)], extra: Record<string, unknown> = {}) =>
      ({ version: 2 as const, currentId: accountA, sources, groups, ...extra }) as AISourcesConfig

    const changeAfter = (next: AISourcesConfig) => {
      const handler = vi.fn()
      const unsubscribe = onApiConfigChange(handler)
      try {
        saveConfig({ aiSources: next })
        vi.runOnlyPendingTimers()
      } finally {
        unsubscribe()
      }
      return handler
    }

    beforeEach(async () => {
      vi.useFakeTimers()
      await initializeApp()
      saveConfig({ aiSources: config([group()]) })
      vi.runOnlyPendingTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('tells sessions on a group when a model joins or leaves it', () => {
      const joined = changeAfter(config([group({ members: [...group().members, { sourceId: accountA, modelId: 'm2' }] })]))
      expect(joined).toHaveBeenCalledWith({ sourceIds: [groupId], selectionChanged: false })
      const left = changeAfter(config([group({ members: [{ sourceId: accountB, modelId: 'm1' }] })]))
      expect(left).toHaveBeenCalledWith({ sourceIds: [groupId], selectionChanged: false })
    })

    it('tells sessions on a group when a member\'s limits or vision change', () => {
      const changed = changeAfter(config(
        [group()],
        [account(accountA, { modelOverrides: { m1: { contextWindow: 64_000 } } }), account(accountB)]
      ))
      expect(changed).toHaveBeenCalledTimes(1)
      const [change] = changed.mock.calls[0]
      expect(change.sourceIds).toContain(groupId)
      expect(change.sourceIds).toContain(accountA)
    })

    it('rebuilds the affected account and pool when an input declaration is withdrawn', () => {
      const audio = (id: string, audioInput: boolean) => account(id, {
        apiType: 'responses', availableModels: [{ id: 'm1', name: 'M1', audioInput }]
      })
      changeAfter(config([group()], [audio(accountA, true), audio(accountB, true)]))
      const changed = changeAfter(config([group()], [audio(accountA, false), audio(accountB, true)]))
      expect(changed).toHaveBeenCalledWith({ sourceIds: [accountA, groupId], selectionChanged: false })
    })

    it('tells sessions on a group when it is created or deleted', () => {
      const other = group({ id: 'other-group', name: 'Other' })
      expect(changeAfter(config([group(), other]))).toHaveBeenCalledWith({ sourceIds: ['other-group'], selectionChanged: false })
      expect(changeAfter(config([group()]))).toHaveBeenCalledWith({ sourceIds: ['other-group'], selectionChanged: false })
    })

    it('does not disturb sessions when only the order, strategy or name changes', () => {
      expect(changeAfter(config([group({ members: [...group().members].reverse() })]))).not.toHaveBeenCalled()
      expect(changeAfter(config([group({ strategy: 'spread' })]))).not.toHaveBeenCalled()
      expect(changeAfter(config([group({ name: 'Renamed', updatedAt: '2026-02-01T00:00:00.000Z' })]))).not.toHaveBeenCalled()
    })

    it('does not disturb sessions when a member\'s key is edited, because the router reads it per request', () => {
      const handler = changeAfter(config([group()], [account(accountA, { apiKey: 'sk-rotated' }), account(accountB)]))
      expect(handler).toHaveBeenCalledWith({ sourceIds: [accountA], selectionChanged: false })
    })

    it('does not count the chosen group as a change of the selected account', () => {
      const handler = changeAfter(config([group()], undefined, { currentGroupId: groupId }))
      expect(handler).not.toHaveBeenCalled()
    })

    it('moves a group\'s credential epoch when what a session took from it changed, and only then', () => {
      const before = getCredentialsGeneration(groupId)
      expect(before).not.toBe(JSON.stringify([getCredentialsGeneration(), groupId, 0]))
      changeAfter(config([group({ strategy: 'spread', name: 'Renamed' })]))
      expect(getCredentialsGeneration(groupId)).toBe(before)
      changeAfter(config([group({ members: [{ sourceId: accountB, modelId: 'm1' }] })]))
      expect(getCredentialsGeneration(groupId)).not.toBe(before)
    })

    it('has no epoch for a group that was deleted', () => {
      changeAfter(config([]))
      expect(getCredentialsGeneration(groupId)).toBe(JSON.stringify([getCredentialsGeneration(), groupId, 0]))
    })

    it('repairs damaged stored groups when the configuration is read', () => {
      const raw = JSON.parse(fs.readFileSync(getConfigPath(), 'utf-8'))
      raw.aiSources.groups = [null, { id: '', name: 'x', members: [] }, { ...group(), strategy: 'weird' }]
      fs.writeFileSync(getConfigPath(), JSON.stringify(raw))
      expect(getConfig().aiSources?.groups).toEqual([{ ...group(), strategy: 'priority' }])
    })
  })
})

describe('migrateCredentialEncryption', () => {
  beforeEach(() => {
    setCredentialAtRestSafe(false)
    __resetKeyCacheForTests()
  })

  it('is a no-op when at-rest encryption is off', () => {
    setCredentialAtRestSafe(false)
    fs.writeFileSync(getConfigPath(), JSON.stringify({ isFirstLaunch: false }))
    const before = fs.readFileSync(getConfigPath(), 'utf-8')
    migrateCredentialEncryption()
    expect(fs.readFileSync(getConfigPath(), 'utf-8')).toBe(before)
  })

  it('re-encrypts a legacy v1 remote PIN to v2, preserving other fields', () => {
    setCredentialAtRestSafe(true)
    __resetKeyCacheForTests()

    // A PIN written by an older build under the gmcred:v1: format.
    const legacyPin = __encryptLegacyV1ForTests('842913')
    expect(legacyPin.startsWith('gmcred:v1:')).toBe(true)

    fs.writeFileSync(
      getConfigPath(),
      JSON.stringify({ remoteAccess: { enabled: true, port: 3847, password: legacyPin } }),
    )

    migrateCredentialEncryption()

    const after = JSON.parse(fs.readFileSync(getConfigPath(), 'utf-8'))
    expect(after.remoteAccess.password).not.toBe(legacyPin) // re-encoded
    expect(after.remoteAccess.password.startsWith('gmcred:v2:')).toBe(true)
    expect(after.remoteAccess.enabled).toBe(true) // preserved
    expect(after.remoteAccess.port).toBe(3847) // preserved
    expect(needsKeyMigration(after.remoteAccess.password)).toBe(false) // now v2
    expect(decodeFromStorage(after.remoteAccess.password)).toBe('842913')
  })

  it('migrates AI source keys and is idempotent on a second run', () => {
    setCredentialAtRestSafe(true)
    __resetKeyCacheForTests()

    // Plaintext key on disk under at-rest mode → needs migration.
    fs.writeFileSync(
      getConfigPath(),
      JSON.stringify({
        aiSources: {
          version: 2,
          currentId: 's1',
          sources: [{ id: 's1', name: 'X', provider: 'openai', authType: 'api-key', apiKey: 'sk-plain' }],
        },
      }),
    )

    migrateCredentialEncryption()
    const first = JSON.parse(fs.readFileSync(getConfigPath(), 'utf-8'))
    expect(first.aiSources.sources[0].apiKey).toMatch(/^gmcred:v2:/)

    // Second run: nothing left to migrate → no rewrite.
    const snapshot = fs.readFileSync(getConfigPath(), 'utf-8')
    migrateCredentialEncryption()
    expect(fs.readFileSync(getConfigPath(), 'utf-8')).toBe(snapshot)
  })
})

describe('non-destructive credential guard (issue #172 regression)', () => {
  beforeEach(() => {
    setCredentialAtRestSafe(true)
    __resetKeyCacheForTests()
  })

  it('a decode failure yields an empty value to consumers but never wipes the stored ciphertext', () => {
    // An undecodable credential on disk (e.g. legacy safeStorage that can no
    // longer be decrypted). 'enc:' is always treated as an undecodable failure.
    const undecodable = 'enc:cannot-recover'
    fs.writeFileSync(
      getConfigPath(),
      JSON.stringify({
        isFirstLaunch: false,
        api: { provider: 'openai', apiKey: undecodable, apiUrl: '' },
      }),
    )

    // Consumer sees an empty value (not the raw ciphertext)...
    expect(getConfig().api.apiKey).toBe('')
    // ...and the failure is reported for the alert.
    expect(getCredentialDecodeFailures()).toContainEqual({ path: 'api.apiKey', label: 'API key' })

    // An unrelated save must NOT overwrite the preserved ciphertext.
    saveConfig({ system: { autoLaunch: true } })
    const onDisk = JSON.parse(fs.readFileSync(getConfigPath(), 'utf-8'))
    expect(onDisk.api.apiKey).toBe(undecodable)
  })

  it('does not surface auto-recoverable internal secrets (device/tunnel) to the user', () => {
    // Orphaned internal secrets the user cannot possibly re-type. They must not
    // appear in the alert; the consumer re-issues them automatically.
    fs.writeFileSync(
      getConfigPath(),
      JSON.stringify({
        isFirstLaunch: false,
        deviceIdentity: { deviceId: 'dev-1', deviceSecret: 'enc:cannot-recover' },
        remoteAccess: { namedTunnel: { tunnelSecret: 'enc:cannot-recover' } },
      }),
    )

    // Consumers see empty (so re-issue kicks in) and nothing is user-facing.
    expect(getConfig().deviceIdentity?.deviceSecret).toBe('')
    expect(getCredentialDecodeFailures()).toEqual([])
  })

  it('lets the user replace an undecodable credential by re-entering it', () => {
    fs.writeFileSync(
      getConfigPath(),
      JSON.stringify({
        isFirstLaunch: false,
        api: { provider: 'openai', apiKey: 'enc:cannot-recover', apiUrl: '' },
      }),
    )
    getConfig() // populate the failed-decode map

    // User re-enters a real key → it is encrypted to v2 and replaces the orphan.
    saveConfig({ api: { provider: 'openai', apiKey: 'sk-fresh', apiUrl: '' } })

    const onDisk = JSON.parse(fs.readFileSync(getConfigPath(), 'utf-8'))
    expect(onDisk.api.apiKey.startsWith('gmcred:v2:')).toBe(true)
    expect(getConfig().api.apiKey).toBe('sk-fresh')
  })

  it('one-time copilotIdentity migration preserves an undecodable credential (writes ciphertext, not empty/plaintext)', () => {
    setCredentialAtRestSafe(true)
    __resetKeyCacheForTests()

    // Legacy top-level copilotIdentity (triggers the one-time getConfig writeback)
    // alongside an undecodable credential.
    const undecodable = 'enc:cannot-recover'
    fs.writeFileSync(
      getConfigPath(),
      JSON.stringify({
        isFirstLaunch: false,
        api: { provider: 'openai', apiKey: undecodable, apiUrl: '' },
        copilotIdentity: { machineId: 'm-1', deviceId: 'd-1' },
      }),
    )

    // getConfig performs the copilotIdentity migration write.
    getConfig()

    const onDisk = JSON.parse(fs.readFileSync(getConfigPath(), 'utf-8'))
    // Migration happened...
    expect(onDisk.copilot?.identity).toEqual({ machineId: 'm-1', deviceId: 'd-1' })
    expect(onDisk.copilotIdentity).toBeUndefined()
    // ...without wiping (empty) or leaking (plaintext) the credential: the
    // original ciphertext is written through untouched.
    expect(onDisk.api.apiKey).toBe(undecodable)
  })
})

describe('read-failure write guard (issue #216 regression)', () => {
  beforeEach(() => {
    setCredentialAtRestSafe(false)
  })

  // A config.json that cannot be parsed (crash mid-write on a non-atomic FS,
  // disk corruption, manual edit gone wrong) is an error state, not an empty
  // one. The old getConfig() catch returned DEFAULT_CONFIG, and saveConfig()
  // merged onto that poisoned base — one unrelated save wiped imChannels,
  // notificationChannels, spaces and every other key the defaults lack.
  const pristineConfig = {
    isFirstLaunch: false,
    api: { provider: 'openai', apiKey: '', apiUrl: '' },
    imChannels: { instances: [{ id: 'wecom-1', type: 'wecom-bot' }] },
  }

  function writeCorruptedConfig(): void {
    fs.writeFileSync(getConfigPath(), `${JSON.stringify(pristineConfig).slice(0, -3)}{{corrupt`)
  }

  it('returns defaults from a corrupt file but never persists over it', () => {
    writeCorruptedConfig()

    // The process still gets a usable in-memory config (defaults)...
    expect(getConfig().isFirstLaunch).toBe(true)
    // ...but any save against that poisoned base must be blocked: the
    // corrupt file keeps every user-owned key until a human repairs it.
    saveConfig({ system: { autoLaunch: true } })

    // The file is byte-identical to the corrupt original — no DEFAULT_CONFIG
    // write-back, no partial "merge", nothing.
    const raw = fs.readFileSync(getConfigPath(), 'utf-8')
    expect(() => JSON.parse(raw)).toThrow()
    // The user-owned key the defaults lack is still on disk, untouched.
    expect(raw).toContain('wecom-1')
  })

  it('keeps blocking saves until the file parses again', () => {
    writeCorruptedConfig()
    getConfig() // latch the failure
    saveConfig({ isFirstLaunch: false }) // blocked

    // A second save while still corrupt is also blocked.
    saveConfig({ isFirstLaunch: false })
    const raw = fs.readFileSync(getConfigPath(), 'utf-8')
    expect(() => JSON.parse(raw)).toThrow()

    // Once the file is repaired, the guard clears and saves go through again.
    fs.writeFileSync(getConfigPath(), JSON.stringify(pristineConfig))
    saveConfig({ system: { autoLaunch: true } })

    const onDisk = JSON.parse(fs.readFileSync(getConfigPath(), 'utf-8'))
    expect(onDisk.imChannels.instances[0].id).toBe('wecom-1')
    expect(onDisk.system.autoLaunch).toBe(true)
  })

  it('still returns defaults and saves normally when no file exists', () => {
    // First launch: file absent is the one legitimate DEFAULT_CONFIG path and
    // must keep saving normally — the guard only covers existing-broken files.
    expect(fs.existsSync(getConfigPath())).toBe(false)
    expect(getConfig().isFirstLaunch).toBe(true)

    saveConfig({ api: { apiKey: 'new-key' } })
    const onDisk = JSON.parse(fs.readFileSync(getConfigPath(), 'utf-8'))
    expect(onDisk.api.apiKey).toBe('new-key')
  })
})
