/**
 * The two entry points that build an agent session's SDK options.
 *
 * A user session reads the user's global AI settings itself; an internal task
 * does not, so the user's tool restrictions, turn cap and prompt style never
 * leak into work they did not ask for. Which entry each call site uses is
 * pinned per site by entry-capability-matrix.test.ts; this file pins what the
 * two entries do with the settings.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const state = vi.hoisted(() => ({
  config: {} as Record<string, any>,
  haloConfigDir: '',
  ccConfigDir: '',
  engine: 'anthropic',
}))

vi.mock('../../../../src/main/foundation/config.service', () => ({
  getConfig: () => state.config,
  onApiConfigChange: vi.fn(),
  onAgentConfigChange: vi.fn(),
  onNetworkConfigChange: vi.fn(),
  onAiSourcesConfigChange: vi.fn(),
  resolveClaudeConfigDir: () => (state.config.agent?.configDirMode === 'cc' ? state.ccConfigDir : state.haloConfigDir),
}))
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn(), trackErrorSurface: vi.fn() },
}))
vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({
  getDefaultEngine: () => state.engine, resolveDefaultEngine: async () => state.engine,
  getEngineCapabilities: () => ({ features: { hooks: true } }),
}))
vi.mock('../../../../src/main/foundation/device-identity', () => ({
  getDeviceIdentity: () => ({ deviceId: 'test-device' }),
}))

import {
  buildUserSessionSdkOptions,
  buildInternalTaskSdkOptions,
  type ResolvedSdkCredentials,
} from '../../../../src/main/services/agent/sdk-config'
import { generatePromptInstructions, resolveMemoryLayout } from '../../../../src/main/platform/memory'
import { modelCapabilitiesService } from '../../../../src/main/services/model-capabilities.service'
import { DEFAULT_MAX_TURNS } from '../../../../src/shared/constants/agent-limits'
import { isCollaborationEnabled, readUserAgentSettings } from '../../../../src/main/services/agent/user-agent-settings'
import { hostSystemPromptText } from '../../../../src/main/services/agent/system-prompt'
import { usesOnDemandToolLoading } from '../../../../src/main/services/agent/tool-discovery'
import { DEFAULT_DISABLED_TOOLS, TEAM_TOOLS } from '../../../../src/shared/constants/disabled-tools'

const credentials: ResolvedSdkCredentials = {
  anthropicBaseUrl: 'https://example.invalid',
  anthropicApiKey: 'key',
  sdkModel: 'test-model',
  displayModel: 'Test Model',
}

let workDir = ''

const params = () => ({
  credentials,
  workDir,
  electronPath: '/electron',
  spaceId: 'space-1',
  conversationId: 'conv-1',
  organizationAccess: false,
})

const DIGITAL_HUMANS_LINE = 'Halo Digital Humans: Create and manage'

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), 'halo-entries-work-'))
  state.haloConfigDir = mkdtempSync(join(tmpdir(), 'halo-entries-cfg-'))
  state.ccConfigDir = mkdtempSync(join(tmpdir(), 'halo-entries-cc-'))
})

afterAll(() => {
  for (const dir of [workDir, state.haloConfigDir, state.ccConfigDir]) rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  state.config = { agent: {} }
  state.engine = 'anthropic'
})

describe('buildUserSessionSdkOptions', () => {
  it('captures an explicit engine for prompts, hooks and identity despite a different default', async () => {
    state.engine = 'halo'
    const cc = await buildUserSessionSdkOptions({ ...params(), engineId: 'anthropic' })
    state.engine = 'anthropic'
    const halo = await buildUserSessionSdkOptions({ ...params(), engineId: 'halo' })
    expect(cc.engineId).toBe('anthropic')
    expect(cc.systemPrompt).toMatchObject({ type: 'preset', preset: 'default' })
    expect(hostSystemPromptText(cc.systemPrompt)).toBe(hostSystemPromptText(halo.systemPrompt))
    expect(cc.workerGroup).toBe('space-1')
    expect(cc).not.toHaveProperty('haloRequestIdentity')
    expect(cc).not.toHaveProperty('anthropicMaxRequestBytes')
    expect(halo.anthropicMaxRequestBytes).toBe(50 * 1024 * 1024)
    expect(halo.engineId).toBe('halo')
    expect(halo.systemPrompt).toMatchObject({ type: 'preset', preset: 'default' })
    expect(halo.workerGroup).toBe('space-1')
    expect(halo.haloRequestIdentity).toMatchObject({ sessionId: 'conv-1' })
  })

  it('retains the credential engine after defaults change and rejects an explicit mismatch', async () => {
    state.engine = 'anthropic'
    const captured = { ...credentials, engineId: 'halo' as const }
    expect((await buildInternalTaskSdkOptions({ ...params(), credentials: captured })).engineId).toBe('halo')
    await expect(buildUserSessionSdkOptions({ ...params(), credentials: captured, engineId: 'anthropic' }))
      .rejects.toThrow('different engine')
  })
  it('reads the user AI settings from config once per build', async () => {
    const reads = { promptProfile: 0, enableDigitalHumans: 0 }
    state.config.agent = {
      get promptProfile() {
        reads.promptProfile++
        return undefined
      },
      get enableDigitalHumans() {
        reads.enableDigitalHumans++
        return true
      },
    }
    await buildUserSessionSdkOptions(params())

    expect(reads).toEqual({ promptProfile: 0, enableDigitalHumans: 1 })
  })

  it('carries the source and credential snapshot version through both entries', async () => {
    const apiCredentials = {
      sourceId: 'account-a', credentialsGeneration: 'captured-before-async', provider: 'oauth' as const,
      baseUrl: 'https://example.invalid', apiKey: 'test-a', model: 'test-model',
      capabilities: { contextWindow: 100_000, maxOutputTokens: 64_000 },
      customHeaders: { 'ChatGPT-Account-Id': 'workspace-a' },
    }
    const snapshot = { ...credentials, sourceId: 'account-a', credentialsGeneration: 'captured-before-async', apiCredentials }
    for (const build of [buildUserSessionSdkOptions, buildInternalTaskSdkOptions]) {
      const options = await build({ ...params(), credentials: snapshot })
      expect(options.env.HALO_AI_SOURCE_ID).toBe('account-a')
      expect(options.credentialsGeneration).toBe('captured-before-async')
      expect(options.apiCredentials).toBe(apiCredentials)
    }
  })

  it('reads the user AI settings itself', async () => {
    state.config.agent = { maxTurns: 12, disabledTools: ['Foo'], promptProfile: 'official', enableDigitalHumans: false }
    const options = await buildUserSessionSdkOptions(params())

    expect(options.maxTurns).toBe(12)
    expect(options.disallowedTools).toContain('Foo')
    expect(options.disallowedTools).not.toContain(DEFAULT_DISABLED_TOOLS[0])
    expect(hostSystemPromptText(options.systemPrompt)).not.toContain(DIGITAL_HUMANS_LINE)
  })

  it('uses the defaults for a user who never configured anything', async () => {
    const options = await buildUserSessionSdkOptions(params())

    expect(options.maxTurns).toBe(DEFAULT_MAX_TURNS)
    for (const tool of DEFAULT_DISABLED_TOOLS) expect(options.disallowedTools).toContain(tool)
    expect(hostSystemPromptText(options.systemPrompt)).not.toContain(DIGITAL_HUMANS_LINE)
  })

  it('carries the memory instructions and native write guards without a memory MCP server', async () => {
    const layout = resolveMemoryLayout({ type: 'user', spaceId: 's', spacePath: workDir }, 'space')
    const memoryInstructions = generatePromptInstructions('session', { owner: 'space', layout, authorTag: 'chat#ab12' })
    const options = await buildUserSessionSdkOptions({
      ...params(), memoryInstructions, memoryGuard: { writable: [layout], label: 'test' },
    })
    const prompt = typeof options.systemPrompt === 'string' ? options.systemPrompt : options.systemPrompt.append
    expect(prompt).toContain(memoryInstructions)
    expect(options.mcpServers ?? {}).not.toHaveProperty('halo-memory')
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
      expect(options.hooks.PreToolUse.some((hook: { matcher: string }) => hook.matcher === tool)).toBe(true)
      expect(options.hooks.PostToolUse.some((hook: { matcher: string }) => hook.matcher === tool)).toBe(true)
    }
  })

  it('always withholds the native team tools, whatever the user disabled', async () => {
    state.config.agent = { disabledTools: [] }
    const options = await buildUserSessionSdkOptions(params())

    for (const tool of TEAM_TOOLS) expect(options.disallowedTools).toContain(tool)
  })
})

describe('buildInternalTaskSdkOptions', () => {
  beforeEach(() => {
    state.config.agent = { maxTurns: 12, disabledTools: ['Foo'], promptProfile: 'official', enableDigitalHumans: true }
  })

  it('ignores user restrictions and keeps internal capability defaults despite legacy profile config', async () => {
    const options = await buildInternalTaskSdkOptions(params())
    const asUser = await buildUserSessionSdkOptions(params())

    expect(options.maxTurns).toBe(DEFAULT_MAX_TURNS)
    expect(options.disallowedTools).not.toContain('Foo')
    for (const tool of DEFAULT_DISABLED_TOOLS) expect(options.disallowedTools).toContain(tool)
    expect(hostSystemPromptText(options.systemPrompt)).not.toContain(DIGITAL_HUMANS_LINE)
    expect(hostSystemPromptText(asUser.systemPrompt)).not.toContain(DIGITAL_HUMANS_LINE)
    expect(hostSystemPromptText(options.systemPrompt)).toBe(hostSystemPromptText(asUser.systemPrompt))
    expect(options.systemPrompt).toMatchObject({ type: 'preset', preset: 'default' })
  })

  it('does not tell the model it can manage digital humans', async () => {
    const options = await buildInternalTaskSdkOptions(params())
    expect(hostSystemPromptText(options.systemPrompt)).not.toContain(DIGITAL_HUMANS_LINE)
  })

  it('still withholds the native team tools', async () => {
    const options = await buildInternalTaskSdkOptions(params())
    for (const tool of TEAM_TOOLS) expect(options.disallowedTools).toContain(tool)
  })
})

describe('resolved fallback limits', () => {
  it.each(['halo', 'anthropic'] as const)('passes unknown-model defaults to %s through both entries', async engineId => {
    const capabilities = modelCapabilitiesService.resolve('unknown-future-model')
    for (const build of [buildUserSessionSdkOptions, buildInternalTaskSdkOptions]) {
      const options = await build({ ...params(), engineId, credentials: { ...credentials, capabilities } })
      if (engineId === 'halo') {
        expect(options.contextWindow).toBe(200_000)
        expect(options.maxOutputTokens).toBe(64_000)
      } else {
        expect(options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000')
        expect(options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('64000')
      }
    }
  })
})

describe('the halo engine', () => {
  it('passes serializable host identity to the worker through both entries', async () => {
    state.engine = 'halo'
    for (const build of [buildUserSessionSdkOptions, buildInternalTaskSdkOptions]) {
      const options = await build(params())
      expect(options.haloRequestIdentity).toEqual({ deviceId: expect.any(String), sessionId: 'conv-1' })
      expect(options).not.toHaveProperty('requestIdentity')
    }
  })

  // The engine knows no model's size: without the window it compacts every
  // model at its 200K default, so a 1M model is compacted early.
  it('is given the model\'s context window and output cap through both entries', async () => {
    state.engine = 'halo'
    const capabilities = { contextWindow: 1_000_000, maxOutputTokens: 64_000 }
    for (const build of [buildUserSessionSdkOptions, buildInternalTaskSdkOptions]) {
      const options = await build({ ...params(), credentials: { ...credentials, capabilities } })
      expect(options.contextWindow).toBe(1_000_000)
      expect(options.maxOutputTokens).toBe(64_000)
    }
  })

  it('leaves the window to the engine when the model declares none', async () => {
    state.engine = 'halo'
    expect(await buildUserSessionSdkOptions(params())).not.toHaveProperty('contextWindow')
  })

  // Tool loading follows the selected model; `sdkModel` can carry a `[1m]` decoration.
  it('decides tool loading by the plain captured model through both entries', async () => {
    const apiCredentials = { baseUrl: 'https://example.invalid', apiKey: 'key', model: 'Pro/deepseek-ai/DeepSeek-V4.1', provider: 'openai' as const }
    const selected = { ...credentials, sdkModel: 'Pro/deepseek-ai/DeepSeek-V4.1[1m]', displayModel: 'DeepSeek V4.1', apiCredentials }
    const glm = { ...credentials, sdkModel: 'glm-5.3-flash', apiCredentials: { ...apiCredentials, model: 'glm-5.3-flash' } }
    for (const build of [buildUserSessionSdkOptions, buildInternalTaskSdkOptions]) {
      const halo = await build({ ...params(), engineId: 'halo', credentials: selected })
      expect(halo.apiCredentials).toBe(apiCredentials)
      expect(usesOnDemandToolLoading(halo.engineId, halo)).toBe(true)
      expect(usesOnDemandToolLoading('halo', await build({ ...params(), engineId: 'halo', credentials: glm }))).toBe(false)
      const external = await build({ ...params(), engineId: 'anthropic', credentials: selected })
      expect(usesOnDemandToolLoading(external.engineId, external)).toBe(false)
      expect(usesOnDemandToolLoading('halo', await build({ ...params(), engineId: 'halo' }))).toBe(false)
    }
  })
})

describe('the engine config directory', () => {
  it('follows configDirMode for both entries: it holds the CLI credential slot as well as skills', async () => {
    state.config.agent = { configDirMode: 'cc' }
    expect((await buildUserSessionSdkOptions(params())).env.CLAUDE_CONFIG_DIR).toBe(state.ccConfigDir)
    expect((await buildInternalTaskSdkOptions(params())).env.CLAUDE_CONFIG_DIR).toBe(state.ccConfigDir)

    state.config.agent = { configDirMode: 'halo' }
    expect((await buildUserSessionSdkOptions(params())).env.CLAUDE_CONFIG_DIR).toBe(state.haloConfigDir)
    expect((await buildInternalTaskSdkOptions(params())).env.CLAUDE_CONFIG_DIR).toBe(state.haloConfigDir)
  })
})


describe('explicit collaboration settings', () => {
  it('does not mistake mandatory native-tool denial for a user choice', async () => {
    state.config = { agent: { disabledTools: [] } }
    const options = await buildUserSessionSdkOptions(params())
    expect(options.disallowedTools).toContain('Agent')
    expect(isCollaborationEnabled()).toBe(true)
    expect(readUserAgentSettings().collaborationEnabled).toBe(true)
  })

  it.each(['Agent', 'Task', 'spawn_agent', 'mcp__halo-team__spawn_agent'])('preserves an explicit %s denial', name => {
    state.config = { agent: { disabledTools: [name] } }
    expect(isCollaborationEnabled()).toBe(false)
  })

  it.each(['Agent', 'Task', 'spawn_agent', 'mcp__halo-team__spawn_agent'])('also preserves a digital human’s raw %s denial', name => {
    state.config = { agent: { disabledTools: [] } }
    expect(isCollaborationEnabled([name])).toBe(false)
    state.config = { agent: { disabledTools: [name] } }
    expect(isCollaborationEnabled([])).toBe(false)
  })

  it('keeps background command output and stopping independent of collaboration', () => {
    state.config = { agent: { disabledTools: ['Read'] } }
    expect(isCollaborationEnabled(['TaskOutput', 'TaskStop'])).toBe(true)
  })
})
