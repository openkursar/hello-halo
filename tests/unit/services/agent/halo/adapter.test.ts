import { beforeEach, describe, it, expect, vi } from 'vitest'
import { getEffectiveSkillCatalogForSession, waitForSkillCatalogProvider } from '../../../../../src/main/services/app-bridge'
vi.mock('../../../../../src/main/services/app-bridge', () => ({ getEffectiveSkillCatalogForSession: vi.fn(), waitForSkillCatalogProvider: vi.fn() }))
beforeEach(() => {
  vi.mocked(getEffectiveSkillCatalogForSession).mockReset().mockReturnValue([])
  vi.mocked(waitForSkillCatalogProvider).mockReset().mockResolvedValue(false)
})
import { createHaloSdkModule } from '../../../../../src/main/services/agent/halo'
import { isNativeSessionResumeError } from '../../../../../src/shared/types/engine-session'
import { readSkillNotice } from '../../../../../src/shared/skill-notice'
import { app } from 'electron'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { markInstalledMcpContext } from '../../../../../src/main/services/agent/tool-discovery'
import { markCompactionContextReader } from '../../../../../src/main/services/agent/compaction-context'
import type { InstalledApp } from '../../../../../src/shared/apps/app-types'

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/application' } }))

function fixture() {
  const runtime = { readSessionToolContextMode: vi.fn(async () => 'deferred' as const), initialize: vi.fn(async () => {}), close: vi.fn(async () => {}), diagnostics: vi.fn(() => ({ workers: [] })),
    createSession: vi.fn(async (_options: Record<string, unknown>, _placement?: unknown) => ({ sessionId: 'real' })), query: vi.fn(() => (async function* () {})()) }
  const sdk = { createNativeRuntime: vi.fn(() => runtime),
    tool: vi.fn(), createSdkMcpServer: vi.fn(), setLogger: vi.fn(),
    isResumeHistoryError: (error: unknown) => error instanceof Error && (error as { code?: unknown }).code === 'RESUME_HISTORY_UNAVAILABLE' }
  return { runtime, sdk, module: createHaloSdkModule(sdk as never) }
}

describe('Halo host native adapter', () => {
  it('updates a one-shot query in flight and stops observing when its reader returns', async () => {
    const { refreshUsageConfig } = await import('../../../../../src/main/foundation/usage-config')
    const { module, runtime } = fixture()
    const setInputProfile = vi.fn(async (_enabled: boolean) => {})
    runtime.query.mockReturnValueOnce(Object.assign((async function* () { yield undefined })(), { setInputProfile }) as never)
    const query = module.query({ prompt: 'fixture', options: { usageEvents: true } })
    try {
      await query.next()
      refreshUsageConfig({ inputProfile: true })
      await query.return(undefined)
    } finally { refreshUsageConfig() }
    expect(setInputProfile.mock.calls).toEqual([[true]])
  })

  it('registers the trusted team text as a PreCompact hook without reading it or changing prompts, tools and other hooks', async () => {
    const { module, runtime } = fixture()
    const reader = vi.fn((_signal: AbortSignal): string | null => 'Members (1): reviewer (idle).')
    const server = markCompactionContextReader({ type: 'sdk', instance: {} }, reader)
    const existing = { hooks: [vi.fn()] }
    const options = { mcpServers: { 'halo-team': server }, systemPrompt: 'Stable prompt', tools: ['Read'], hooks: { PreCompact: [existing] } }
    await module.createSession(options)
    for await (const _frame of module.query({ prompt: 'task', options })) { /* drain */ }
    expect(reader).not.toHaveBeenCalled()
    const prepared = runtime.createSession.mock.calls[0][0] as any
    expect(prepared).toMatchObject({ systemPrompt: 'Stable prompt', tools: ['Read'] })
    expect(prepared.collaboration).toEqual({ mode: 'hosted' })
    expect(prepared.hooks.PreCompact).toHaveLength(2)
    expect(prepared.hooks.PreCompact[0]).toBe(existing)
    expect(prepared.hooks.PreCompact[1].timeout).toBe(5)
    expect(options.hooks.PreCompact).toEqual([existing])
    const signal = new AbortController().signal
    await expect(prepared.hooks.PreCompact[1].hooks[0]({}, undefined, { signal })).resolves.toEqual({ additionalContext: 'Members (1): reviewer (idle).' })
    expect(reader).toHaveBeenCalledWith(signal)
    reader.mockReturnValueOnce(null)
    await expect(prepared.hooks.PreCompact[1].hooks[0]({}, undefined, { signal })).resolves.toEqual({})
    expect((runtime.query.mock.calls[0] as any[])[0].options.hooks.PreCompact).toHaveLength(2)
    await module.createSession({ mcpServers: { unrelated: server, 'halo-team': { type: 'sdk', instance: {} } } })
    expect((runtime.createSession.mock.calls[1][0] as any).collaboration).toEqual({ mode: 'hosted' })
    expect((runtime.createSession.mock.calls[1][0] as any).hooks).toBeUndefined()
  })

  it('inspects context on the same owned native runtime and maps strict history errors', async () => {
    const { module, runtime } = fixture()
    const signal = new AbortController().signal
    const options = { cwd: '/work', env: { CLAUDE_CONFIG_DIR: '/isolated' } }
    expect(await module.readSessionToolContextMode('stored', options, { signal, group: 'space' })).toBe('deferred')
    expect(runtime.readSessionToolContextMode).toHaveBeenCalledWith('stored', options, { signal, group: 'space' })
    runtime.readSessionToolContextMode.mockRejectedValueOnce(Object.assign(new Error('damaged'), { code: 'RESUME_HISTORY_UNAVAILABLE' }))
    await expect(module.readSessionToolContextMode('stored', options, { signal })).rejects.toMatchObject({ engineId: 'halo', sessionId: 'stored', code: 'NATIVE_SESSION_RESUME_FAILED' })
  })

  it('prepares the final mounted catalog identically for sessions and one-shot queries', async () => {
    const { runtime, module } = fixture()
    const customer = markInstalledMcpContext({ type: 'http', url: 'https://example.test/mcp' }, {
      id: 'customer', spec: { type: 'mcp', description: 'Customer orders' }, userOverrides: {},
    } as InstalledApp)
    const mcpServers = { customer, 'halo-email': { type: 'sdk', instance: {} } }
    const options = { mcpServers, apiCredentials: { model: 'claude-sonnet-4-6' } }
    await module.createSession(options)
    for await (const _frame of module.query({ prompt: 'task', options })) { /* drain */ }
    const discovery = runtime.createSession.mock.calls[0][0].toolDiscovery
    expect(discovery).toEqual({ services: {
      customer: { identity: 'app:customer', loading: 'eager', summary: 'Customer orders' },
      'halo-email': { identity: 'builtin:halo-email', loading: 'deferred', summary: expect.any(String) },
    } })
    expect(runtime.query).toHaveBeenCalledWith({ prompt: 'task', options: { ...options, skillCatalog: [], collaboration: { mode: 'hosted' }, toolDiscovery: discovery } }, expect.anything())
    expect(options).not.toHaveProperty('toolDiscovery')
  })

  it.each(['glm-5.3-flash', 'deepseek-v4-flash', undefined])('declares every tool for a model off the on-demand list (%s)', async model => {
    const { runtime, module } = fixture()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const customer = markInstalledMcpContext({ type: 'http', url: 'https://example.test/mcp' }, {
        id: 'customer', spec: { type: 'mcp', description: 'Customer orders' }, userOverrides: { mcpContext: { loading: 'deferred' } },
      } as InstalledApp)
      const options = { mcpServers: { customer, 'ai-browser': { type: 'sdk', instance: {} } }, apiCredentials: { model },
        haloRequestIdentity: { sessionId: 'conversation' }, toolDiscovery: { services: {} } }
      await module.createSession(options)
      for await (const _frame of module.query({ prompt: 'task', options })) { /* drain */ }
      for (const prepared of [runtime.createSession.mock.calls[0][0], (runtime.query.mock.calls[0] as any[])[0].options]) {
        expect(prepared).not.toHaveProperty('toolDiscovery')
        expect(prepared.mcpServers).toBe(options.mcpServers)
      }
      expect(log).toHaveBeenCalledWith(`[Agent][Halo] Tool loading requested: all (model ${model ?? '(unknown)'} is not on the on-demand list) conv=conversation`)
    } finally { log.mockRestore() }
  })

  it.each(['xml', 'json'])('keeps explicit %s calling free of discovery configuration', async toolCallingMode => {
    const { runtime, module } = fixture()
    await module.createSession({ toolCallingMode, apiCredentials: { model: 'claude-sonnet-4-6' }, mcpServers: { 'halo-email': { type: 'sdk' } }, toolDiscovery: { services: {} } })
    expect(runtime.createSession.mock.calls[0][0]).not.toHaveProperty('toolDiscovery')
  })

  it('finds setup beside a built unpackaged main entry', async () => {
    const root = fs.mkdtempSync(join(tmpdir(), 'halo-adapter-'))
    const main = join(root, 'out/main')
    const setup = join(main, 'worker/halo-setup.cjs')
    fs.mkdirSync(join(main, 'worker'), { recursive: true })
    fs.writeFileSync(setup, '')
    const appPath = vi.spyOn(app, 'getAppPath').mockReturnValue(main)
    try {
      const { module, runtime } = fixture()
      await module.createSession({ haloRequestIdentity: { sessionId: 'conversation' } })
      expect(runtime.createSession.mock.calls[0][1]).toMatchObject({ setup: { module: pathToFileURL(setup).href } })
    } finally { appPath.mockRestore(); fs.rmSync(root, { recursive: true, force: true }) }
  })

  it('loads without starting native execution and exposes explicit startup and shutdown', async () => {
    const { runtime, module } = fixture()
    expect(runtime.initialize).not.toHaveBeenCalled()
    await module.initialize()
    await module.close()
    expect(runtime.initialize).toHaveBeenCalledOnce()
    expect(runtime.close).toHaveBeenCalledOnce()
  })

  it('keeps application grouping and identity out of SDK options while preserving session callbacks', async () => {
    const { runtime, module } = fixture()
    const canUseTool = vi.fn()
    const hooks = { SessionStart: [{ hooks: [vi.fn()] }] }
    const mcpServers = { host: { type: 'sdk', instance: {} } }
    const apiCredentials = { model: 'gpt-5.4' }
    await module.createSession({ workerGroup: 'space', haloRequestIdentity: { sessionId: 'conversation' }, apiCredentials,
      requestIdentity: { systemPrefix: vi.fn() }, canUseTool, hooks, mcpServers, model: 'model' })
    expect(runtime.createSession).toHaveBeenCalledWith({ canUseTool, hooks, mcpServers, model: 'model', apiCredentials, skillCatalog: [], collaboration: { mode: 'hosted' }, toolDiscovery: { services: {} } }, {
      group: 'space', setup: { module: 'file:///application/out/main/worker/halo-setup.cjs', data: { sessionId: 'conversation' } },
    })
  })

  it('routes one-shot helper queries through the same independent runtime', async () => {
    const { runtime, module } = fixture()
    for await (const _frame of module.query({ prompt: 'task', options: { model: 'model' } })) { /* drain */ }
    expect(runtime.query).toHaveBeenCalledWith({ prompt: 'task', options: { model: 'model', skillCatalog: [], collaboration: { mode: 'hosted' } } }, { group: undefined, setup: undefined })
  })

  it('resolves one effective catalog at session creation and query creation with the actual workspace', async () => {
    const catalog = [{ name: 'weekly', description: 'Weekly', source: { kind: 'file' as const, path: '/skills/weekly.md' } }]
    vi.mocked(getEffectiveSkillCatalogForSession).mockReturnValue(catalog)
    const { runtime, module } = fixture()
    await module.createSession({ workerGroup: 'space', cwd: '/work' })
    expect(getEffectiveSkillCatalogForSession).toHaveBeenCalledTimes(1)
    expect(getEffectiveSkillCatalogForSession).toHaveBeenCalledWith('space', '/work')
    expect(runtime.createSession.mock.calls[0][0].skillCatalog).toEqual(catalog)
    for await (const _frame of module.query({ prompt: 'task', options: { workerGroup: 'space', cwd: '/other' } })) { /* drain */ }
    expect(getEffectiveSkillCatalogForSession).toHaveBeenLastCalledWith('space', '/other')
    expect(runtime.query).toHaveBeenCalledWith({ prompt: 'task', options: { cwd: '/other', skillCatalog: catalog, collaboration: { mode: 'hosted' } } }, expect.anything())
  })

  it('takes only the effective catalog, never caller-supplied or disabled copies', async () => {
    const catalog = [{ name: 'weekly', description: 'Weekly', source: { kind: 'file' as const, path: '/skills/weekly.md' } }]
    vi.mocked(getEffectiveSkillCatalogForSession).mockReturnValue(catalog)
    const { runtime, module } = fixture()
    await module.createSession({ workerGroup: 'space', skillCatalog: [{ name: 'disabled', source: { kind: 'file', path: '/disabled/SKILL.md' } }] })
    expect(runtime.createSession.mock.calls[0][0].skillCatalog).toEqual(catalog)
    expect(waitForSkillCatalogProvider).not.toHaveBeenCalled()
  })

  it('continues known-space work with an explicit empty catalog when the provider stays unavailable', async () => {
    vi.mocked(getEffectiveSkillCatalogForSession).mockReturnValue(undefined)
    const { runtime, module } = fixture()
    await module.createSession({ workerGroup: 'space' })
    for await (const _frame of module.query({ prompt: 'task', options: { workerGroup: 'space' } })) { /* drain */ }
    expect(runtime.createSession.mock.calls[0][0].skillCatalog).toEqual([])
    expect(runtime.query).toHaveBeenCalledWith({ prompt: 'task', options: { skillCatalog: [], collaboration: { mode: 'hosted' } } }, expect.anything())
    expect(waitForSkillCatalogProvider).toHaveBeenCalledTimes(2)
  })

  it('keeps normal replies running and emits the unavailable notice only once when a catalog read throws', async () => {
    vi.mocked(getEffectiveSkillCatalogForSession).mockImplementation(() => { throw new Error('read failed') })
    const { runtime, module } = fixture()
    const native = {
      sessionId: 'real', send: vi.fn(), close: vi.fn(),
      async *stream() {
        yield { type: 'system', subtype: 'init' }
        yield { type: 'assistant', message: { content: 'normal answer' } }
        yield { type: 'result' }
      },
    }
    runtime.createSession.mockResolvedValue(native)
    const session = await module.createSession({ workerGroup: 'space' })
    const output = []
    for await (const frame of session.stream()) output.push(frame)
    expect(output[1]).toEqual({ type: 'system', subtype: 'skill_notice', skillNotice: 'catalog-unavailable' })
    expect(output[2]).toMatchObject({ type: 'assistant', message: { content: 'normal answer' } })
    const next = []
    for await (const frame of session.stream()) next.push(frame)
    expect(next.some(frame => readSkillNotice(frame))).toBe(false)
    expect(runtime.createSession.mock.calls[0][0].skillCatalog).toEqual([])
    expect(getEffectiveSkillCatalogForSession).toHaveBeenCalledOnce()
  })

  it('keeps unscoped helpers explicitly empty even before Apps bootstrap', async () => {
    vi.mocked(getEffectiveSkillCatalogForSession).mockReturnValue(undefined)
    const { runtime, module } = fixture()
    await module.createSession({ skillCatalog: [{ name: 'commit', source: { kind: 'builtin', name: 'commit' } }] })
    expect(runtime.createSession.mock.calls[0][0].skillCatalog).toEqual([])
    for await (const _frame of module.query({ prompt: 'task' })) { /* drain */ }
    expect(runtime.query).toHaveBeenCalledWith({ prompt: 'task', options: { skillCatalog: [], collaboration: { mode: 'hosted' } } }, expect.anything())
    expect(getEffectiveSkillCatalogForSession).not.toHaveBeenCalled()
  })

  it('maps the host-resolved shell into the SDK environment without overwriting an explicit SDK choice', async () => {
    const { runtime, module } = fixture()
    await module.createSession({ env: { CLAUDE_CODE_GIT_BASH_PATH: 'C:\\portable\\bash.exe' } })
    expect(runtime.createSession.mock.calls[0][0]).toMatchObject({ env: { AGENT_GIT_BASH_PATH: 'C:\\portable\\bash.exe' } })
    await module.createSession({ env: { CLAUDE_CODE_GIT_BASH_PATH: 'C:\\portable\\bash.exe', AGENT_GIT_BASH_PATH: 'C:\\chosen\\bash.exe' } })
    expect(runtime.createSession.mock.calls[1][0]).toMatchObject({ env: { AGENT_GIT_BASH_PATH: 'C:\\chosen\\bash.exe' } })
  })

  it('reports a strict resume the SDK refused as a native resume failure the host recovers from', async () => {
    const { runtime, module } = fixture()
    runtime.createSession.mockRejectedValueOnce(Object.assign(new Error('history incomplete'), { code: 'RESUME_HISTORY_UNAVAILABLE', reason: 'incomplete' }))
    const failure = await module.createSession({ resume: 'stored', strictResume: true }).catch(error => error)
    expect(isNativeSessionResumeError(failure)).toBe(true)
    expect(failure).toMatchObject({ engineId: 'halo', sessionId: 'stored' })
    runtime.createSession.mockRejectedValueOnce(new Error('native execution failed'))
    await expect(module.createSession({ resume: 'stored' })).rejects.toThrow('native execution failed')
  })
})
