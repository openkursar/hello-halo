import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ApiCredentials } from '../../../../../src/main/services/agent/types'

const state = vi.hoisted(() => ({
  haloDir: '', getApiCredentials: vi.fn(), ensureRouter: vi.fn(), prepareMcp: vi.fn(),
  network: {} as { proxy?: string; noProxy?: string; proxyOnly?: string[] },
}))
vi.mock('../../../../../src/main/foundation/config.service', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../../src/main/foundation/config.service')>()
  return {
    ...actual,
    getHaloDir: () => state.haloDir,
    getConfig: () => ({ ...actual.getConfig(), network: state.network }),
  }
})
vi.mock('../../../../../src/main/services/agent/helpers', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../../src/main/services/agent/helpers')>()
  return { ...actual, getApiCredentials: state.getApiCredentials }
})
vi.mock('../../../../../src/main/openai-compat-router', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../../src/main/openai-compat-router')>()
  return { ...actual, ensureOpenAICompatRouter: state.ensureRouter }
})
vi.mock('../../../../../src/main/services/agent/codex/mcp-config', () => ({
  prepareCodexMcpServers: state.prepareMcp,
}))

import { resolveCodexOptions } from '../../../../../src/main/services/agent/codex/options'
import { buildMediaTools, mediaAccess } from '../../../../../src/main/services/agent/media-tools'
import { encodeBackendConfig, decodeBackendConfig, convertAnthropicToOpenAIChat, convertAnthropicToOpenAIResponses } from '../../../../../src/main/openai-compat-router'
import { applyEffectiveReasoning, applyReasoningEffort, captureEffectiveReasoning } from '../../../../../src/main/services/agent/reasoning-effort'

function credentials(): ApiCredentials {
  return {
    sourceId: 'account-a', credentialsGeneration: 'captured-a', provider: 'oauth',
    baseUrl: 'https://example.invalid/v1/responses', apiKey: 'test-key-a', model: 'gpt-test',
    displayModel: 'Model A', apiType: 'responses', adapterId: 'chatgpt-codex', profileArn: 'profile-a',
    customHeaders: { 'ChatGPT-Account-Id': 'workspace-a' },
    codexModelCapabilities: { reasoningSummary: true, responsesLite: false, reasoningLevels: ['low', 'high'] },
    capabilities: { contextWindow: 272_000, maxOutputTokens: 64_000 },
  }
}

beforeAll(() => { state.haloDir = mkdtempSync(join(tmpdir(), 'halo-codex-options-')) })
afterAll(() => { rmSync(state.haloDir, { recursive: true, force: true }) })
afterEach(() => { vi.unstubAllEnvs() })
beforeEach(() => {
  state.getApiCredentials.mockReset().mockResolvedValue({ ...credentials(), sourceId: 'account-b', apiKey: 'test-key-b' })
  state.ensureRouter.mockReset().mockResolvedValue({ baseUrl: 'http://127.0.0.1:51234' })
  state.prepareMcp.mockReset().mockResolvedValue({ mcpServers: {}, injectedServerNames: [] })
})

describe('Codex media delivery', () => {
  const selected = { ...credentials(), model: 'gpt-6.3-astra', audioInput: true, visionOverride: true }

  it.each(['0.132.0', '0.177.0', '0.178.0-beta.1', '0.180.0', undefined])(
    'refuses sound before reading a file for unverified runtime %s', async version => {
      const mcpServers = buildMediaTools('/work', {}, mediaAccess(selected, 'codex'))
      await resolveCodexOptions({ apiCredentials: selected, mcpServers }, version)
      const { media } = state.prepareMcp.mock.calls[0][0]
      expect(media.description).toContain('frames only')
      expect(await media.instance.callTool('read_media', { path: 'unopened.wav', mode: 'audio' })).toEqual({
        isError: true, content: [{ type: 'text', text: expect.stringMatching(/cannot hear.*not speech or music.*ask before trying alternative methods.*unless they have already requested one/) }],
      })
    }
  )

  it.each(['0.178.0', '0.179.0'])('binds sound for the verified model on %s and revokes it on downgrade', async version => {
    const controller = new AbortController()
    const mcpServers = buildMediaTools('/work', {}, mediaAccess(selected, 'codex'), controller.signal)
    const options = { apiCredentials: selected, mcpServers }
    await resolveCodexOptions(options, version)
    const { media } = state.prepareMcp.mock.calls[0][0]
    expect(media.description).toContain('frames and sound')
    controller.abort()
    expect(await media.instance.callTool('read_media', { path: 'unopened.wav', mode: 'audio' })).toMatchObject({
      content: [{ type: 'text', text: 'Media read cancelled.' }],
    })
    await resolveCodexOptions(options, '0.132.0')
    expect(state.prepareMcp.mock.calls[1][0].media.description).toContain('frames only')
  })

  it('does not grant sound by version alone or replace an installed service', async () => {
    expect(mediaAccess(selected, 'halo').sound).toBe(true)
    for (const apiCredentials of [{ ...selected, audioInput: false }, { ...selected, model: 'other' }]) {
      const mcpServers = buildMediaTools('/work', {}, mediaAccess(apiCredentials, 'codex'))
      await resolveCodexOptions({ apiCredentials, mcpServers }, '0.179.0')
      expect(state.prepareMcp.mock.calls.at(-1)?.[0].media.description).toContain('frames only')
    }
    const media = { command: 'installed' }
    await resolveCodexOptions({ apiCredentials: selected, mcpServers: { media } }, '0.179.0')
    expect(state.prepareMcp.mock.calls.at(-1)?.[0].media).toBe(media)
  })
})

describe('Codex system instructions', () => {
  it('appends host context without replacing native instructions', async () => {
    const resolved = await resolveCodexOptions({ apiCredentials: credentials(), systemPrompt: { type: 'preset', preset: 'default', append: 'Host context' } })
    expect(resolved.threadParams.developerInstructions).toBe('Host context')
    expect(resolved.threadParams).not.toHaveProperty('baseInstructions')
  })

  it.each(['Internal task instructions', ''])('preserves explicit replacement %j', async systemPrompt => {
    const resolved = await resolveCodexOptions({ apiCredentials: credentials(), systemPrompt })
    expect(resolved.threadParams.baseInstructions).toBe(systemPrompt)
    expect(resolved.threadParams).not.toHaveProperty('developerInstructions')
  })

  it('leaves native instructions alone when no host prompt is supplied', async () => {
    const resolved = await resolveCodexOptions({ apiCredentials: credentials() })
    expect(resolved.threadParams).not.toHaveProperty('baseInstructions')
    expect(resolved.threadParams).not.toHaveProperty('developerInstructions')
  })
})

describe('Codex captured-account egress', () => {
  it('retains the automatic Responses route when rebuilding the Codex router key', async () => {
    const backend = { url: 'https://api.openai.com/v1/responses', key: 'fixture', model: 'gpt-5', apiType: 'responses', autoResponses: true } as const
    const resolved = await resolveCodexOptions({ env: { ANTHROPIC_API_KEY: encodeBackendConfig(backend) } })
    expect(decodeBackendConfig(resolved.env.HALO_ROUTER_KEY!)).toMatchObject(backend)
  })

  it('always disables native collaboration while retaining the host MCP bridge', async () => {
    const resolved = await resolveCodexOptions({ cwd: '/work', apiCredentials: credentials() })
    expect(resolved.threadParams.config).toMatchObject({ features: { multi_agent: false, multi_agent_v2: false } })
  })
  it('carries the selected account descriptor instead of the global account', async () => {
    const resolved = await resolveCodexOptions({ cwd: '/work', env: { HALO_AI_SOURCE_ID: 'account-a' }, apiCredentials: credentials(), pickedReasoningEffort: 'high' })
    expect(state.getApiCredentials).not.toHaveBeenCalled()
    expect(resolved.env.HALO_AI_SOURCE_ID).toBe('account-a')
    expect(resolved.model).toBe('gpt-test')
    expect(resolved.displayModel).toBe('Model A')
    expect(decodeBackendConfig(String(resolved.env.HALO_ROUTER_KEY))).toMatchObject({
      sourceId: 'account-a', key: 'test-key-a', model: 'gpt-test', profileArn: 'profile-a',
      headers: { 'ChatGPT-Account-Id': 'workspace-a' }, adapterId: 'chatgpt-codex', apiType: 'responses',
      codexModelCapabilities: { reasoningSummary: true, responsesLite: false, reasoningLevels: ['low', 'high'] },
      pickedReasoningEffort: 'high',
    })
  })

  it('keeps the snapshot while async MCP preparation spans a global selection change', async () => {
    let release!: (value: { mcpServers: {}; injectedServerNames: string[] }) => void
    state.prepareMcp.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const pending = resolveCodexOptions({ cwd: '/work', apiCredentials: credentials() })
    await vi.waitFor(() => expect(state.prepareMcp).toHaveBeenCalledTimes(1))
    state.getApiCredentials.mockResolvedValue({ ...credentials(), sourceId: 'account-c', apiKey: 'test-key-c' })
    release({ mcpServers: {}, injectedServerNames: [] })
    expect(decodeBackendConfig(String((await pending).env.HALO_ROUTER_KEY))).toMatchObject({ sourceId: 'account-a', key: 'test-key-a' })
    expect(state.getApiCredentials).not.toHaveBeenCalled()
  })

  it('uses an explicit custom API descriptor supplied by standalone validation', async () => {
    const resolved = await resolveCodexOptions({ model: 'validation-model', env: {
      ANTHROPIC_API_KEY: encodeBackendConfig({ url: 'https://example.invalid/v1/chat/completions', key: 'test-validation' }),
    } })
    expect(resolved.model).toBe('validation-model')
    expect(decodeBackendConfig(String(resolved.env.HALO_ROUTER_KEY))).toMatchObject({
      key: 'test-validation', model: 'validation-model', apiType: 'chat_completions',
    })
    expect(state.getApiCredentials).not.toHaveBeenCalled()
  })

  it('refuses direct Anthropic credentials before preparing any MCP or router resources', async () => {
    await expect(resolveCodexOptions({ model: 'gpt-validation', env: {
      ANTHROPIC_API_KEY: 'test-direct', ANTHROPIC_BASE_URL: 'https://example.invalid',
    } })).rejects.toMatchObject({ code: 'ENGINE_SOURCE_INCOMPATIBLE', issue: 'codex-unsupported-protocol' })
    expect(state.prepareMcp).not.toHaveBeenCalled()
    expect(state.ensureRouter).not.toHaveBeenCalled()
    expect(state.getApiCredentials).not.toHaveBeenCalled()
  })

  it.each(['anthropic_passthrough', 'kiro'] as const)('refuses the unsupported %s protocol', async apiType => {
    await expect(resolveCodexOptions({ apiCredentials: { ...credentials(), apiType } }))
      .rejects.toMatchObject({ code: 'ENGINE_SOURCE_INCOMPATIBLE' })
    expect(state.prepareMcp).not.toHaveBeenCalled()
    expect(state.ensureRouter).not.toHaveBeenCalled()
  })

  it.each(['chat_completions', 'responses'] as const)('preserves a Claude-named model on an OpenAI-compatible %s source', async apiType => {
    const suffix = apiType === 'responses' ? 'responses' : 'chat/completions'
    const selected = { ...credentials(), provider: 'openai' as const, model: 'claude-private-gateway-model', apiType, baseUrl: `https://selected.example/v1/${suffix}` }
    vi.stubEnv('HALO_CODEX_DEFAULT_MODEL', 'must-not-replace-the-model')
    const result = await resolveCodexOptions({ apiCredentials: selected, model: 'stale-model', env: {} })
    expect(result.model).toBe(selected.model)
    expect(result.threadParams.model).toBe(selected.model)
    expect(result.threadParams.config).toMatchObject({ model_provider: 'halo-router', model_providers: { 'halo-router': {
      base_url: 'http://127.0.0.1:51234/v1', wire_api: 'responses', requires_openai_auth: false, env_key: 'HALO_ROUTER_KEY',
    } } })
    expect(decodeBackendConfig(result.env.HALO_ROUTER_KEY!)).toMatchObject({ url: selected.baseUrl, key: selected.apiKey, model: selected.model, apiType })
  })

  it('uses only the selected router key instead of inherited vendor credentials or destinations', async () => {
    const inherited = {
      OPENAI_API_KEY: 'ambient-openai', OPENAI_BASE_URL: 'https://wrong.example', OPENAI_ORGANIZATION: 'ambient-org',
      CODEX_API_KEY: 'ambient-codex', CODEX_AUTH_TOKEN: 'ambient-token', CODEX_ACCESS_TOKEN: 'ambient-access',
      CODEX_BASE_URL: 'https://wrong-codex.example', ANTHROPIC_AUTH_TOKEN: 'ambient-anthropic',
      ANTHROPIC_CUSTOM_HEADERS: 'Authorization: secret', HALO_ROUTER_KEY: 'ambient-router', PATH: '/bin',
    }
    const result = await resolveCodexOptions({ apiCredentials: credentials(), env: inherited })
    for (const key of Object.keys(inherited).filter(key => !['PATH', 'HALO_ROUTER_KEY'].includes(key))) expect(result.env).not.toHaveProperty(key)
    expect(result.env.PATH).toBe('/bin')
    expect(decodeBackendConfig(result.env.HALO_ROUTER_KEY!)).toMatchObject({ sourceId: 'account-a', key: 'test-key-a' })
  })

  it('requires an explicit model instead of picking a process default', async () => {
    vi.stubEnv('HALO_CODEX_DEFAULT_MODEL', 'must-not-be-used')
    await expect(resolveCodexOptions({ apiCredentials: { ...credentials(), model: '' } })).rejects.toThrow('Choose a model')
    expect(state.prepareMcp).not.toHaveBeenCalled()
  })

  it.each(['missing', 'unusable', 'delegated'] as const)('refuses %s credentials rather than resolving the global account', async kind => {
    const apiCredentials = kind === 'missing' ? undefined
      : { ...credentials(), apiKey: kind === 'unusable' ? '' : 'test-key-a', delegatedAuth: kind === 'delegated' }
    await expect(resolveCodexOptions({ apiCredentials })).rejects.toThrow('captured API credentials')
    expect(state.getApiCredentials).not.toHaveBeenCalled()
    expect(state.prepareMcp).not.toHaveBeenCalled()
  })
})

describe('Codex delegated upstream reasoning', () => {
  it.each(['chat_completions', 'responses'] as const)('preserves actual %s reasoning across direct-parent snapshots', async apiType => {
    const { codexResponsesToAnthropicRequest } = await import('../../../../../src/main/openai-compat-router/server/codex-responses-handler')
    const cases = [
      { model: 'gpt-6-1-sol', picked: 'max', expected: 'max' },
      { model: 'gpt-5-pro', picked: 'off', expected: 'high' },
      { model: 'gpt-5-5-pro', picked: 'off', expected: 'medium' },
      { model: 'gpt-6-luna', picked: 'off', expected: 'none' },
      { model: 'deepseek-flash', picked: 'off', expected: undefined },
      { model: 'gpt-4o', picked: 'off', expected: undefined },
      { model: 'o3', picked: undefined, expected: 'low' },
      { model: 'gpt-6-1-sol', picked: undefined, configured: 'max', expected: 'max' },
      { model: 'unknown-model', picked: undefined, configured: 'vendor-depth', expected: 'vendor-depth' },
    ] as const
    for (const fixture of cases) {
      const configured = 'configured' in fixture ? fixture.configured : undefined
      const selected = { ...credentials(), provider: 'openai' as const, apiType, model: fixture.model,
        capabilities: { ...credentials().capabilities!, reasoningEffort: configured } }
      const parent: Record<string, any> = { model: fixture.model, apiCredentials: selected }
      applyReasoningEffort(parent, true, selected.capabilities, fixture.picked)
      const upstream = async (options: Record<string, any>) => {
        const resolved = await resolveCodexOptions(options)
        const descriptor = decodeBackendConfig(resolved.env.HALO_ROUTER_KEY!)!
        const request = codexResponsesToAnthropicRequest({ model: fixture.model, input: 'Independent reasoning check.', reasoning: { effort: resolved.reasoningEffort } })
        const conversion = { reasoningEffort: descriptor.reasoningEffort, pickedReasoningEffort: descriptor.pickedReasoningEffort }
        const body = apiType === 'responses' ? convertAnthropicToOpenAIResponses(request, conversion).request : convertAnthropicToOpenAIChat(request, conversion).request
        return { effort: 'reasoning' in body ? body.reasoning?.effort : 'reasoning_effort' in body ? body.reasoning_effort : undefined, thinking: 'thinking' in body ? body.thinking : undefined }
      }
      const before = await upstream(parent)
      expect(before.effort, JSON.stringify(fixture)).toBe(fixture.expected)
      const snapshot = captureEffectiveReasoning(parent, 'codex', selected.capabilities)
      const child: Record<string, any> = { model: fixture.model, apiCredentials: selected }
      applyEffectiveReasoning(child, snapshot, selected.capabilities, 'codex')
      expect(await upstream(child), JSON.stringify(fixture)).toEqual(before)
      expect(captureEffectiveReasoning(child, 'codex', selected.capabilities)).toEqual(snapshot)
    }
  })
})

describe('Codex proxy environment', () => {
  it('keeps the inherited NO_PROXY and adds the local addresses and the hosts listed in Settings', async () => {
    state.network = { proxy: 'http://127.0.0.1:7890', noProxy: '.weixin.qq.com' }

    const resolved = await resolveCodexOptions({ cwd: '/work', env: { NO_PROXY: 'corp.example.com,10.0.0.0/8' }, apiCredentials: credentials() })

    expect(resolved.env.NO_PROXY).toBe('localhost,127.0.0.1,[::1],corp.example.com,10.0.0.0/8,.weixin.qq.com')
    expect(resolved.env.no_proxy).toBe(resolved.env.NO_PROXY)
    state.network = {}
  })

  it('adds the private ranges when the Settings proxy is on the internet', async () => {
    state.network = { proxy: 'http://203.0.113.9:3128' }

    const resolved = await resolveCodexOptions({ cwd: '/work', env: {}, apiCredentials: credentials() })

    expect(resolved.env.NO_PROXY).toBe('localhost,127.0.0.1,[::1],10.0.0.0/8,172.16.0.0/12,192.168.0.0/16')
    state.network = {}
  })

  it('sends the remote MCP servers a server\'s proxyOnly leaves out direct', async () => {
    vi.stubEnv('HALO_SERVER_MODE', '1')
    state.network = { proxy: 'http://127.0.0.1:7890', proxyOnly: ['*.weixin.qq.com'] }
    const mcpServers = {
      docs: { type: 'http', url: 'https://mcp.corp.example/mcp' },
      wecom: { type: 'http', url: 'https://mcp.weixin.qq.com/mcp' },
      local: { command: 'node' },
    }

    const resolved = await resolveCodexOptions({ cwd: '/work', env: {}, apiCredentials: credentials(), mcpServers })

    expect(resolved.env.NO_PROXY).toBe('localhost,127.0.0.1,[::1],mcp.corp.example:443')
    state.network = {}
  })
})

describe('Codex MCP tools turned off', () => {
  it('hands the server cards\' turned-off tools to the MCP renderer', async () => {
    const mcpServers = { gateway: { command: 'gateway' } }
    await resolveCodexOptions({ cwd: '/work', apiCredentials: credentials(), mcpServers, disabledMcpTools: { gateway: ['drop_table'] } })

    expect(state.prepareMcp).toHaveBeenCalledWith(mcpServers, { gateway: ['drop_table'] })
  })
})
