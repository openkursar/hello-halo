vi.mock('../../../src/main/services/agent', () => ({ getDefaultEngine: () => 'halo' }))
vi.mock('../../../src/main/apps/skills', () => ({ clearClaudePluginSkills: vi.fn() }))
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  controllerFetchModelsMock,
  fetchModelListMock,
  registerRawRpcHandlersMock,
  registerConfigSave,
  getMainWindowMock,
} = vi.hoisted(() => ({
  controllerFetchModelsMock: vi.fn(),
  fetchModelListMock: vi.fn(),
  registerRawRpcHandlersMock: vi.fn(),
  registerConfigSave: vi.fn(),
  getMainWindowMock: vi.fn(),
}))

vi.mock('electron', () => ({ ipcMain: { handle: registerConfigSave } }))
vi.mock('../../../src/main/foundation/window.service', () => ({ getMainWindow: getMainWindowMock }))

vi.mock('../../../src/main/controllers/config.controller', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/main/controllers/config.controller')>(),
  fetchModels: controllerFetchModelsMock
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

vi.mock('../../../src/main/services/ai-sources', () => ({
  getAISourceManager: vi.fn(),
  fetchModelList: fetchModelListMock
}))

vi.mock('../../../src/main/foundation/secure-storage.service', () => ({
  decryptString: vi.fn(value => value)
}))

vi.mock('../../../src/main/services/api-validator.service', () => ({
  validateApiConnection: vi.fn()
}))

vi.mock('../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn(), trackErrorSurface: vi.fn() },
}))

vi.mock('../../../src/main/services/health', () => ({
  runConfigProbe: vi.fn().mockResolvedValue({ healthy: true }),
  emitConfigChange: vi.fn()
}))

vi.mock('../../../src/shared/rpc/contracts/config.contract', () => ({
  configRpc: { setConfig: { channel: 'config:set' } },
  CONFIG_UNREADABLE_CODE: 'CONFIG_UNREADABLE',
  CONFIG_RELOAD_REQUIRED_CODE: 'CONFIG_RELOAD_REQUIRED'
}))

vi.mock('../../../src/main/ipc/rpc', () => ({
  registerRawRpcHandlers: (contract: unknown, handlers: Record<string, unknown>) => {
    const [, save] = registerConfigSave.mock.calls.at(-1)!
    registerRawRpcHandlersMock(contract, { ...handlers, setConfig: (...args: unknown[]) => save({}, ...args) })
  }
}))

import { registerConfigHandlers } from '../../../src/main/ipc/config'
import { MASK_SENTINEL } from '../../../src/main/foundation/config-encryption'
import {
  getConfig,
  getConfigReadFailureCount,
  isConfigUnreadable,
  recordAgentEngineChoice,
  saveConfig
} from '../../../src/main/foundation/config.service'
import { getAISourceManager } from '../../../src/main/services/ai-sources'
import { validateApiConnection as validateApiConnectionMock } from '../../../src/main/services/api-validator.service'
import { getProductFederationGatewayUrl } from '../../../src/main/foundation/product-config'

describe('config IPC model fetching', () => {
  beforeEach(() => {
    controllerFetchModelsMock.mockReset()
    fetchModelListMock.mockReset()
    registerRawRpcHandlersMock.mockReset()
  })

  it('allows only the main frame of the desktop window to change project MCP', async () => {
    const mainFrame = {}, subFrame = {}
    const sender = { mainFrame }
    getMainWindowMock.mockReturnValueOnce({ webContents: sender, isDestroyed: () => false })
      .mockReturnValueOnce({ webContents: sender, isDestroyed: () => false })
    vi.mocked(getConfig).mockReturnValue({ agent: {} } as ReturnType<typeof getConfig>)
    vi.mocked(saveConfig).mockClear()
    registerConfigHandlers()
    const [, save] = registerConfigSave.mock.calls.at(-1)!
    const updates = { agent: { includeProjectMcp: true } }

    expect(await save({ sender, senderFrame: subFrame }, updates)).toMatchObject({ success: false })
    expect(saveConfig).not.toHaveBeenCalled()
    expect(await save({ sender, senderFrame: mainFrame }, updates)).toMatchObject({ success: true })
    expect(saveConfig).toHaveBeenCalledWith(updates)
  })

  it('returns cached and failed refresh outcomes alongside the updated configuration', async () => {
    const config = {
      api: { provider: 'anthropic', apiKey: '', apiUrl: 'https://api.anthropic.com', model: 'default' },
      aiSources: { version: 2, currentId: null, sources: [] },
      permissions: { fileAccess: 'allow', commandExecution: 'ask', networkAccess: 'allow', trustMode: false },
      appearance: { theme: 'system' },
      system: { autoLaunch: false },
      remoteAccess: { enabled: false, port: 0 },
      onboarding: { completed: false },
      mcpServers: {},
      isFirstLaunch: false
    } satisfies ReturnType<typeof getConfig>
    const modelRefresh = { degradedSourceIds: ['cached'], failedSourceIds: ['failed'] }
    vi.mocked(getConfig).mockReturnValue(config)
    vi.mocked(getAISourceManager).mockReturnValue({
      refreshAllConfigs: vi.fn().mockResolvedValue(modelRefresh)
    } as unknown as ReturnType<typeof getAISourceManager>)
    registerConfigHandlers()
    const handlers = registerRawRpcHandlersMock.mock.calls[0][1]
    await expect(handlers.refreshAISourcesConfig()).resolves.toEqual({ success: true, data: config, modelRefresh })
  })

  it('masks the SMTP password on desktop config reads, saves, and model refreshes', async () => {
    const config = {
      api: { apiKey: 'fixture-legacy-api-key' },
      aiSources: { version: 2, currentId: 'a', sources: [{ id: 'a', apiKey: 'fixture-source-api-key' }] },
      notificationChannels: { email: { smtp: { host: 'smtp.example.test', password: 'fixture-smtp-password' } } },
    }
    vi.mocked(getConfig).mockReturnValue(config as unknown as ReturnType<typeof getConfig>)
    vi.mocked(saveConfig).mockReturnValueOnce(config as unknown as ReturnType<typeof getConfig>)
    vi.mocked(getAISourceManager).mockReturnValue({ refreshAllConfigs: vi.fn().mockResolvedValue({}) } as unknown as ReturnType<typeof getAISourceManager>)
    registerConfigHandlers()
    const handlers = registerRawRpcHandlersMock.mock.calls[0][1]

    const read = await handlers.getConfig()
    const save = await handlers.setConfig({ notificationChannels: structuredClone(read.data.notificationChannels) })
    const refresh = await handlers.refreshAISourcesConfig()
    const masked = structuredClone(config)
    masked.notificationChannels.email.smtp.password = MASK_SENTINEL
    for (const result of [read, save, refresh]) {
      expect(result).toMatchObject({ success: true, data: masked })
    }
    expect(saveConfig).toHaveBeenLastCalledWith({ notificationChannels: config.notificationChannels })
    expect(config.notificationChannels.email.smtp.password).toBe('fixture-smtp-password')
  })

  it('never returns managed tokens on config reads or atomic source updates', async () => {
    const config = { aiSources: { version: 2, currentId: 'a', sources: [{
      id: 'a', accessToken: 'private-access', refreshToken: 'private-refresh', name: 'Account A'
    }] } }
    vi.mocked(getConfig).mockReturnValue(config as any)
    const updateSource = vi.fn(() => config.aiSources)
    vi.mocked(getAISourceManager).mockReturnValue({ updateSource } as any)
    registerConfigHandlers()
    const handlers = registerRawRpcHandlersMock.mock.calls[0][1]
    const read = await handlers.getConfig()
    const update = await handlers.aiSourcesUpdateSource('a', { name: 'Renamed' })
    expect(updateSource).toHaveBeenCalledWith('a', { name: 'Renamed' })
    const masked = { sources: [{ id: 'a', accessToken: MASK_SENTINEL, refreshToken: MASK_SENTINEL }] }
    expect(read).toMatchObject({ success: true, data: { aiSources: masked } })
    expect(update).toMatchObject({ success: true, data: masked })
    expect(JSON.stringify([read, update])).not.toContain('private-')
    expect(config.aiSources.sources[0]).toMatchObject({ accessToken: 'private-access', refreshToken: 'private-refresh' })
  })

  it('preserves managed account state when Electron submits a stale settings snapshot', async () => {
    const live = { id: 'a', authType: 'oauth', provider: 'chatgpt', accessToken: 'live', model: 'm' }
    vi.mocked(getConfig).mockReturnValue({ aiSources: { version: 2, currentId: 'a', sources: [live] } } as any)
    registerConfigHandlers()
    const handlers = registerRawRpcHandlersMock.mock.calls[0][1]
    await handlers.setConfig({ aiSources: { version: 2, currentId: 'a', sources: [{ ...live, accessToken: 'stale' }] } })
    expect(saveConfig).toHaveBeenLastCalledWith({ aiSources: { version: 2, currentId: 'a', sources: [live] } })
  })

  describe('choosing what new conversations start on', () => {
    const accounts = [{ id: 'a', name: 'Account A' }, { id: 'b', name: 'Account B' }]
    const groups = [{ id: 'g1', name: 'Daily', strategy: 'priority', members: [], createdAt: '', updatedAt: '' }]

    async function choose(selected: Record<string, unknown>, id: string) {
      const switchCurrentSource = vi.fn(() => ({ version: 2, sources: accounts, groups, ...selected }))
      vi.mocked(getAISourceManager).mockReturnValue({ switchCurrentSource } as any)
      registerConfigHandlers()
      const result = await registerRawRpcHandlersMock.mock.calls.at(-1)![1].aiSourcesSwitchSource(id)
      expect(switchCurrentSource.mock.calls).toEqual([[id]])
      return result
    }

    it('accepts a group: the account in use stays, and the group is what is chosen', async () => {
      const answer = await choose({ currentId: 'a', currentGroupId: 'g1' }, 'g1')
      expect(answer).toMatchObject({ success: true, data: { currentId: 'a', currentGroupId: 'g1' } })
    })

    it('accepts an account, which leaves any chosen group', async () => {
      expect(await choose({ currentId: 'b' }, 'b')).toMatchObject({ success: true, data: { currentId: 'b' } })
    })

    it('refuses what is neither an account nor a group', async () => {
      expect(await choose({ currentId: 'a' }, 'nope')).toEqual({ success: false, error: 'Source not found: nope' })
    })

    it('does not take the account that was kept for a choice of the group', async () => {
      expect(await choose({ currentId: 'a', currentGroupId: 'g1' }, 'a')).toMatchObject({ success: false })
    })
  })

  it('answers "not saved" while the config file cannot be read, for settings and model sources alike', async () => {
    vi.mocked(getConfig).mockReturnValue({} as any)
    const connectOrganizationAccount = vi.fn(async () => ({ success: true }))
    vi.mocked(getAISourceManager).mockReturnValue({
      updateSource: vi.fn(() => ({ version: 2, currentId: null, sources: [] })),
      connectOrganizationAccount,
    } as any)
    vi.mocked(isConfigUnreadable).mockReturnValue(true)
    try {
      registerConfigHandlers()
      const handlers = registerRawRpcHandlersMock.mock.calls[0][1]

      // The renderer shows whatever it sent as saved unless told otherwise.
      await expect(handlers.setConfig({ appearance: { theme: 'dark' } }))
        .resolves.toMatchObject({ success: false, code: 'CONFIG_UNREADABLE' })
      await expect(handlers.aiSourcesUpdateSource('a', { name: 'Renamed' }))
        .resolves.toMatchObject({ success: false, code: 'CONFIG_UNREADABLE' })
      // No account token is issued that could not be kept.
      await expect(handlers.aiSourcesConnectOrganizationAccount('cloud'))
        .resolves.toMatchObject({ success: false, code: 'CONFIG_UNREADABLE' })
      expect(connectOrganizationAccount).not.toHaveBeenCalled()

      vi.mocked(isConfigUnreadable).mockReturnValue(false)
      connectOrganizationAccount.mockImplementationOnce(async () => {
        vi.mocked(isConfigUnreadable).mockReturnValue(true)
        return { success: true }
      })
      await expect(handlers.aiSourcesConnectOrganizationAccount('cloud'))
        .resolves.toMatchObject({ success: false, code: 'CONFIG_UNREADABLE' })
    } finally {
      vi.mocked(isConfigUnreadable).mockReturnValue(false)
    }
  })

  it('stamps the settings it hands out, and refuses a save built on settings from before the latest failed read', async () => {
    vi.mocked(getConfig).mockReturnValue({} as any)
    vi.mocked(getConfigReadFailureCount).mockReturnValue(2)
    vi.mocked(saveConfig).mockClear()
    try {
      registerConfigHandlers()
      const handlers = registerRawRpcHandlersMock.mock.calls[0][1]

      await expect(handlers.getConfig()).resolves.toMatchObject({ success: true, configEpoch: 2 })

      // Loaded when one read had failed; a second failure came after.
      await expect(handlers.setConfig({ imChannels: { instances: [] } }, 1))
        .resolves.toMatchObject({ success: false, code: 'CONFIG_RELOAD_REQUIRED' })
      expect(saveConfig).not.toHaveBeenCalled()

      await handlers.setConfig({ imChannels: { instances: [] } }, 2)
      expect(saveConfig).toHaveBeenCalledTimes(1)
    } finally {
      vi.mocked(getConfigReadFailureCount).mockReturnValue(0)
    }
  })

  it('returns the same read-only build defaults as HTTP without changing user settings', async () => {
    const user = { federation: { gatewayUrl: 'https://custom.example.test/' } }
    vi.mocked(getConfig).mockReturnValue(user as any)
    vi.mocked(getProductFederationGatewayUrl).mockReturnValueOnce(' https://relay.example.test/ ')
    vi.mocked(saveConfig).mockClear()
    registerConfigHandlers()
    const handlers = registerRawRpcHandlersMock.mock.calls[0][1]

    await expect(handlers.getConfig()).resolves.toMatchObject({
      success: true,
      data: user,
      productDefaults: { federation: { gatewayUrl: 'https://relay.example.test/' } },
    })
    expect(user.federation.gatewayUrl).toBe('https://custom.example.test/')
    expect(saveConfig).not.toHaveBeenCalled()
  })

  it('delegates to the config controller so structured errors reach Electron', async () => {
    const result = {
      success: false,
      code: 'MODEL_FETCH_UNAUTHORIZED',
      error: 'Invalid Authentication'
    }
    controllerFetchModelsMock.mockResolvedValue(result)
    fetchModelListMock.mockRejectedValue(new Error('service called directly'))

    registerConfigHandlers()
    const handlers = registerRawRpcHandlersMock.mock.calls[0][1] as {
      fetchModels: (apiKey: string, apiUrl: string, modelsPath?: string) => Promise<unknown>
    }

    await expect(handlers.fetchModels(
      'sk-test-placeholder',
      'https://example.com/v1'
    )).resolves.toEqual(result)
    expect(controllerFetchModelsMock).toHaveBeenCalledWith(
      'sk-test-placeholder',
      'https://example.com/v1',
      undefined
    )

    await handlers.fetchModels('sk-test-placeholder', 'https://example.com', '/models')
    expect(controllerFetchModelsMock).toHaveBeenLastCalledWith('sk-test-placeholder', 'https://example.com', '/models')
  })

  it('logs the host of an address it is asked about, never the address itself', async () => {
    const logged: unknown[][] = []
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args) })
    }
    controllerFetchModelsMock.mockResolvedValue({ success: true, data: { models: [] } })
    vi.mocked(validateApiConnectionMock).mockResolvedValue({ valid: true, normalizedUrl: '' })
    registerConfigHandlers()
    const handlers = registerRawRpcHandlersMock.mock.calls[0][1] as {
      fetchModels: (apiKey: string, apiUrl: string) => Promise<unknown>
      validateApi: (apiKey: string, apiUrl: string, provider: string, model?: string) => Promise<unknown>
    }

    await handlers.fetchModels('sk-test-placeholder', 'https://user:pw@gateway.example:8443/private/v1?key=abc')
    await handlers.validateApi('sk-test-placeholder', 'https://user:pw@gateway.example:8443/private/v1?key=abc', 'openai', 'm1')

    const lines = JSON.stringify(logged)
    expect(lines).toContain('gateway.example:8443')
    expect(lines).not.toMatch(/user:pw|private|key=abc/)
    vi.restoreAllMocks()
  })

  it('logs only the gateway host on the first whole-config save', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      vi.mocked(getConfig).mockReturnValue({ aiSources: { version: 2, sources: [] } } as any)
      registerConfigHandlers()
      const handlers = registerRawRpcHandlersMock.mock.calls[0][1]
      const source = { id: 'a', name: 'Example', authType: 'api-key', provider: 'openai', apiUrl: 'https://user:pw@gateway.example:8443/private/path?signature=signed-fixture' }
      await handlers.setConfig({ aiSources: { version: 2, currentId: 'a', sources: [source] } })
      const lines = JSON.stringify(log.mock.calls)
      expect(lines).toContain('gateway.example:8443')
      expect(lines).not.toMatch(/user:pw|private\/path|signature|signed-fixture/)
    } finally {
      log.mockRestore()
    }
  })

  it('records an explicit engine choice even when the saved value stays Halo', async () => {
    const live = { agent: { maxTurns: 50, sdkEngine: 'halo' } }
    vi.mocked(getConfig).mockReturnValue(live as any)
    vi.mocked(saveConfig).mockReturnValueOnce(live as any)
    vi.mocked(recordAgentEngineChoice).mockClear()
    registerConfigHandlers()
    const handlers = registerRawRpcHandlersMock.mock.calls[0][1]
    await expect(handlers.setConfig({ agent: { sdkEngine: 'halo' } })).resolves.toMatchObject({ success: true })
    expect(saveConfig).toHaveBeenLastCalledWith({ agent: { sdkEngine: 'halo' } })
    expect(recordAgentEngineChoice).toHaveBeenCalledTimes(1)
  })

  it('does not overwrite the runtime manager selection with a stale desktop snapshot', async () => {
    const runtime = { selectedPath: '/checked/claude', sourceId: 'custom', installVersion: '2.1.310' }
    const live = { agent: { maxTurns: 50, sdkEngine: 'halo', ccRuntime: runtime } }
    vi.mocked(getConfig).mockReturnValue(live as any)
    vi.mocked(saveConfig).mockImplementationOnce(patch => ({ ...live, agent: { ...live.agent, ...patch.agent } } as any))
    registerConfigHandlers()
    const handlers = registerRawRpcHandlersMock.mock.calls[0][1]
    const result = await handlers.setConfig({ agent: { maxTurns: 80, ccRuntime: { selectedPath: '/stale/claude' } } })
    expect(saveConfig).toHaveBeenLastCalledWith({ agent: { maxTurns: 80 } })
    expect(result).toMatchObject({ success: true, data: { agent: { maxTurns: 80, ccRuntime: runtime } } })
  })

  it.each(['throws', 'unreadable'])('does not record an engine intent when saving %s', async failure => {
    const live = { agent: { maxTurns: 50, sdkEngine: 'halo' } }
    vi.mocked(getConfig).mockReturnValue(live as any)
    vi.mocked(recordAgentEngineChoice).mockClear()
    if (failure === 'throws') vi.mocked(saveConfig).mockImplementationOnce(() => { throw new Error('disk full') })
    else {
      vi.mocked(saveConfig).mockReturnValueOnce(live as any)
      vi.mocked(isConfigUnreadable).mockReturnValue(true)
    }
    try {
      registerConfigHandlers()
      const handlers = registerRawRpcHandlersMock.mock.calls[0][1]
      await expect(handlers.setConfig({ agent: { sdkEngine: 'halo' } })).resolves.toMatchObject({ success: false })
      expect(recordAgentEngineChoice).not.toHaveBeenCalled()
    } finally { vi.mocked(isConfigUnreadable).mockReturnValue(false) }
  })
})
