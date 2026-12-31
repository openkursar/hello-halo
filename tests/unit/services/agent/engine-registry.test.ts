import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const state = vi.hoisted(() => ({
  configured: 'halo',
  selectedPath: '',
  selectionOrigin: 'user' as 'user' | undefined,
  unavailable: new Set<string>(),
  modules: new Map<string, any[]>(),
  factories: new Map<string, () => any>(),
  probed: [] as string[],
}))

vi.mock('../../../../src/main/foundation/config.service', () => ({
  getConfig: () => ({ agent: { sdkEngine: state.configured, ccRuntime: { selectedPath: state.selectedPath, selectionOrigin: state.selectionOrigin } } }),
  onNetworkConfigChange: vi.fn(),
}))
vi.mock('../../../../src/main/foundation/logging', () => ({ installSdkLogger: vi.fn() }))
vi.mock('../../../../src/main/openai-compat-router', () => ({ getRouterInfo: () => ({ baseUrl: 'http://127.0.0.1:39001' }) }))
vi.mock('../../../../src/main/services/agent/engine-availability', () => ({
  getEngineAvailability: async (ids: string[]) => {
    state.probed.push(...ids)
    return ids.map(engineId => ({ engineId, available: !state.unavailable.has(engineId) }))
  },
}))
vi.mock('@hello-halo/agent-sdk/worker', () => ({}))
vi.mock('../../../../src/main/services/agent/halo', () => ({ createHaloSdkModule: () => state.factories.get('halo')!() }))
vi.mock('../../../../src/main/services/agent/cc', () => ({ createCcSdkModule: () => state.factories.get('anthropic')!() }))
vi.mock('../../../../src/main/services/agent/codex', () => ({ createCodexSdkModule: () => state.factories.get('codex')!() }))
vi.mock('../../../../src/main/services/agent/dsh', () => ({ createDshSdkModule: () => state.factories.get('dsh')!() }))

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
const settle = () => new Promise<void>(done => setImmediate(done))

class Session {
  #model: string
  close = vi.fn()
  flush = vi.fn(async () => {})
  setInputProfile = vi.fn(async (_enabled: boolean) => {})
  constructor(readonly options: Record<string, any>) { this.#model = options.model }
  getModel() { return this.#model }
}

function makeModule(id: string) {
  const module = {
    readSessionToolContextMode: vi.fn(async (_id: string, _options: unknown, _controls: { signal: AbortSignal; group?: string }) => 'deferred' as const),
    initialize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    createSession: vi.fn(async (options: Record<string, any>) => new Session(options)),
    query: vi.fn(async function* (params: any) { yield { engine: id, model: params.options.model } }),
  }
  state.modules.set(id, [...state.modules.get(id) ?? [], module])
  return module
}

type Registry = typeof import('../../../../src/main/services/agent/resolved-sdk')
let sdk: Registry
beforeEach(async () => {
  vi.resetModules()
  state.configured = 'halo'
  state.selectedPath = ''
  state.selectionOrigin = 'user'
  state.modules.clear()
  state.unavailable.clear()
  state.probed = []
  for (const id of ['halo', 'anthropic', 'codex', 'dsh']) state.factories.set(id, () => makeModule(id))
  sdk = await import('../../../../src/main/services/agent/resolved-sdk')
})
afterEach(async () => { await sdk.closeSdkRuntime() })

describe('session-owned engine registry', () => {
  it('switches observation without rebuilding a session or changing another engine', async () => {
    const { setSdkFrameObserver } = await import('../../../../src/main/services/agent/sdk-frame-observer')
    const { refreshUsageConfig } = await import('../../../../src/main/foundation/usage-config')
    setSdkFrameObserver({ opened: vi.fn(), frame: vi.fn(), ended: vi.fn() })
    await sdk.initSdk()
    const options = { model: 'test', systemPrompt: 'original', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:39001' } }
    const session = await sdk.createSession(options)
    const other = await sdk.createSession({ ...options, engineId: 'codex' })
    expect(session.options).toMatchObject({ usageEvents: true, usageCorrelation: { includeSource: true } })
    expect(session.options.inputProfile).toBeUndefined()
    refreshUsageConfig({ inputProfile: true })
    refreshUsageConfig({ inputProfile: true })
    const second = await sdk.createSession(options)
    expect(second.options).toMatchObject({ inputProfile: true, systemPrompt: 'original' })
    session.close()
    refreshUsageConfig({ inputProfile: false })
    const [firstNative, secondNative] = await Promise.all(state.modules.get('halo')![0].createSession.mock.results.map((item: any) => item.value))
    const otherNative = await state.modules.get('codex')![0].createSession.mock.results[0].value
    expect(firstNative.setInputProfile.mock.calls).toEqual([[true]])
    expect(secondNative.setInputProfile.mock.calls).toEqual([[false]])
    expect(otherNative.setInputProfile).not.toHaveBeenCalled()
    expect(state.modules.get('halo')![0].createSession).toHaveBeenCalledTimes(2)
    other.close(); second.close()
    await Promise.all([session.flush(), second.flush(), other.flush()])
    setSdkFrameObserver()
  })

  it.each(['', '/old-automatic-selection'])('starts and continues ordinary upgrades without probing CC (%s)', async selectedPath => {
    state.configured = 'anthropic'
    state.selectedPath = selectedPath
    state.selectionOrigin = undefined
    await sdk.initSdk()
    expect(await sdk.resolveDefaultEngine()).toBe('halo')
    const session = await sdk.createSession({ model: 'test', resume: 'old-session' })
    expect(session.engineId).toBe('halo')
    expect(state.probed.every(engine => engine === 'halo')).toBe(true)
    session.close(); await session.flush()
  })

  it('preserves an unavailable Codex default and recovers without silently loading Halo', async () => {
    state.configured = 'codex'
    state.unavailable.add('codex')
    await sdk.initSdk()
    expect(sdk.getDefaultEngine()).toBe('codex')
    await expect(sdk.resolveDefaultEngine()).rejects.toMatchObject({ name: 'EngineUnavailableError', engineId: 'codex' })
    expect(state.modules.has('halo')).toBe(false)
    state.unavailable.delete('codex')
    expect(await sdk.resolveDefaultEngine()).toBe('codex')
    state.unavailable.add('codex')
    await expect(sdk.resolveDefaultEngine()).rejects.toMatchObject({ engineId: 'codex' })
  })

  it('clears the old active default when the selected external engine is unavailable without closing borrowed sessions', async () => {
    await sdk.initSdk()
    const session = await sdk.createSession({ model: 'test' })
    const halo = state.modules.get('halo')![0]
    state.configured = 'codex'
    state.unavailable.add('codex')
    await expect(sdk.resolveDefaultEngine()).rejects.toMatchObject({ engineId: 'codex' })
    expect(sdk.getDefaultEngine()).toBe('codex')
    expect(sdk.getActiveEngine()).toBeNull()
    expect(halo.close).not.toHaveBeenCalled()
    expect(session.engineId).toBe('halo')
    session.close()
    await session.flush()
  })

  it('never tries external Codex as an automatic fallback', async () => {
    state.unavailable.add('halo')
    await sdk.initSdk()
    await expect(sdk.resolveDefaultEngine()).rejects.toMatchObject({ engineId: 'halo' })
    expect(state.probed).not.toContain('codex')
  })

  it('loads only the startup default and prewarms only when requested', async () => {
    await sdk.initSdk()
    expect(state.probed).toEqual(['halo'])
    expect([...state.modules.keys()]).toEqual(['halo'])
    expect(state.modules.get('halo')![0].initialize).not.toHaveBeenCalled()
    await sdk.initializeSdkRuntime()
    expect(state.modules.get('halo')![0].initialize).toHaveBeenCalledOnce()
  })

  it('wakes only the accepting session, including input that beats the wait, and keeps cancellation local', async () => {
    await sdk.initSdk()
    const module = state.modules.get('halo')![0]
    const servers = ['left', 'right'].map(name => sdk.createSdkMcpServer({ name }))
    const [left, right] = await Promise.all(servers.map(server => sdk.createSession({ mcpServers: { 'ai-terminal': server } })))
    const source = await module.createSession.mock.results[0].value
    const send = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    const pending = vi.fn(() => false)
    Object.assign(source, { sendIntoLiveTurn: send, hasPendingInput: pending })
    const local = new AbortController()
    const first = sdk.toolWaitSignal(servers[0], { signal: local.signal })!
    const second = sdk.toolWaitSignal(servers[0], {})!
    const unrelated = sdk.toolWaitSignal(servers[1], {})!
    local.abort()
    expect(first.aborted).toBe(true)
    expect(second.aborted).toBe(false)
    expect(left.sendIntoLiveTurn('not admitted')).toBe(false)
    expect(second.aborted).toBe(false)
    expect(left.sendIntoLiveTurn('report progress')).toBe(true)
    expect(second.reason).toBe('live-input')
    expect(unrelated.aborted).toBe(false)
    pending.mockReturnValueOnce(true)
    expect(sdk.toolWaitSignal(servers[0], {})?.reason).toBe('live-input')
    const resumed = sdk.toolWaitSignal(servers[0], {})!
    expect(resumed.aborted).toBe(false)
    left.close()
    expect(resumed.aborted).toBe(true)
    expect(unrelated.aborted).toBe(false)
    right.close()
    await Promise.all([left.flush(), right.flush()])
  })

  it('routes concurrent sessions and queries by captured engine and model', async () => {
    await sdk.initSdk()
    const [halo, cc] = await Promise.all([
      sdk.createSession({ engineId: 'halo', model: 'halo-model', engineHandoffContent: ['history'] }),
      sdk.createSession({ engineId: 'anthropic', model: 'cc-model' }),
    ])
    expect(halo.getModel()).toBe('halo-model')
    expect(cc.getModel()).toBe('cc-model')
    expect(halo.engineId).toBe('halo')
    expect(cc.engineId).toBe('anthropic')
    expect(halo.options).not.toHaveProperty('engineId')
    expect(halo.options).not.toHaveProperty('engineHandoffContent')
    const results = []
    for await (const result of sdk.query({ prompt: 'test', options: { engineId: 'codex', model: 'codex-model', engineHandoffContent: ['history'] } })) results.push(result)
    expect(results).toEqual([{ engine: 'codex', model: 'codex-model' }])
    expect(state.modules.get('codex')![0].query.mock.calls[0][0].options).not.toHaveProperty('engineHandoffContent')
    halo.close(); cc.close()
    await Promise.all([halo.flush(), cc.flush()])
    await settle()
    expect(state.modules.get('halo')![0].close).not.toHaveBeenCalled()
    expect(state.modules.get('anthropic')![0].close).toHaveBeenCalledOnce()
    expect(state.modules.get('codex')![0].close).toHaveBeenCalledOnce()
  })

  it('changes defaults without changing or closing a borrowed session', async () => {
    await sdk.initSdk()
    const first = await sdk.createSession({ model: 'first' })
    state.configured = 'anthropic'
    expect(await sdk.resolveDefaultEngine()).toBe('anthropic')
    expect(sdk.getStartupEngine()).toBe('halo')
    expect(sdk.getDefaultEngine()).toBe('anthropic')
    expect(first.engineId).toBe('halo')
    expect(state.modules.get('halo')![0].close).not.toHaveBeenCalled()
    const second = await sdk.createSession({ model: 'second' })
    expect(second.engineId).toBe('anthropic')
    first.close()
    await first.flush()
    await settle()
    expect(state.modules.get('halo')![0].close).toHaveBeenCalledOnce()
    expect(state.modules.get('anthropic')![0].close).not.toHaveBeenCalled()
    second.close(); await second.flush()
  })

  it('keeps the shared runtime until the final session has flushed', async () => {
    await sdk.initSdk()
    const [first, second] = await Promise.all([
      sdk.createSession({ engineId: 'anthropic' }), sdk.createSession({ engineId: 'anthropic' }),
    ])
    const module = state.modules.get('anthropic')![0]
    expect(module.initialize).toHaveBeenCalledOnce()
    const flush = deferred()
    const underlying = await module.createSession.mock.results[1].value as Session
    underlying.flush.mockImplementation(() => flush.promise)
    first.close(); await first.flush()
    expect(module.close).not.toHaveBeenCalled()
    second.close(); await settle()
    expect(module.close).not.toHaveBeenCalled()
    flush.resolve(); await second.flush(); await settle()
    expect(module.close).toHaveBeenCalledOnce()
    expect(state.modules.get('anthropic')).toHaveLength(1)
  })

  it('waits for a closing runtime and builds a fresh one for the new borrower', async () => {
    await sdk.initSdk()
    const first = await sdk.createSession({ engineId: 'anthropic' })
    const closing = deferred()
    const module = state.modules.get('anthropic')![0]
    module.close.mockImplementation(() => closing.promise)
    first.close(); await first.flush(); await settle()
    expect(module.close).toHaveBeenCalledOnce()
    let ready = false
    const pending = sdk.createSession({ engineId: 'anthropic' }).then(value => { ready = true; return value })
    await settle()
    expect(ready).toBe(false)
    closing.resolve()
    const second = await pending
    expect(state.modules.get('anthropic')).toHaveLength(2)
    second.close(); await second.flush()
  })

  it('refuses an unavailable explicit CC default and recovers its installation without restart', async () => {
    state.configured = 'anthropic'
    state.unavailable.add('anthropic')
    await sdk.initSdk()
    expect(sdk.getActiveEngine()).toBeNull()
    await expect(sdk.resolveDefaultEngine()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' })
    expect(state.probed.every(engine => engine === 'anthropic')).toBe(true)
    await expect(sdk.createSession({ engineId: 'anthropic' })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', engineId: 'anthropic' })
    state.unavailable.delete('anthropic')
    expect(await sdk.resolveDefaultEngine()).toBe('anthropic')
    expect(sdk.getStartupEngine()).toBe('anthropic')
  })

  it('releases failed creation without closing another engine', async () => {
    await sdk.initSdk()
    await sdk.ensureEngineAvailable('anthropic')
    const module = state.modules.get('anthropic')![0]
    module.createSession.mockRejectedValueOnce(new Error('spawn failed'))
    await expect(sdk.createSession({ engineId: 'anthropic' })).rejects.toThrow('spawn failed')
    await settle()
    expect(module.close).toHaveBeenCalledOnce()
    expect(state.modules.get('halo')![0].close).not.toHaveBeenCalled()
    expect(sdk.getSdkDiagnostics().engines.every(entry => entry.borrowers === 0)).toBe(true)
  })

  it('aborts every borrowed engine on shutdown and rejects new sessions', async () => {
    await sdk.initSdk()
    const [first, second] = await Promise.all([
      sdk.createSession({ engineId: 'halo' }), sdk.createSession({ engineId: 'anthropic' }),
    ])
    await sdk.closeSdkRuntime()
    expect(first.options.abortController.signal.aborted).toBe(true)
    expect(second.options.abortController.signal.aborted).toBe(true)
    expect(state.modules.get('halo')![0].close).toHaveBeenCalledOnce()
    expect(state.modules.get('anthropic')![0].close).toHaveBeenCalledOnce()
    await expect(sdk.createSession({ engineId: 'halo' })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' })
    first.close(); second.close()
    await Promise.all([first.flush(), second.flush()])
  })

  it('cancels a pending creation on shutdown and closes the runtime after initialization settles', async () => {
    await sdk.initSdk()
    const ready = deferred()
    state.factories.set('anthropic', () => {
      const module = makeModule('anthropic')
      module.initialize.mockImplementation(() => ready.promise)
      return module
    })
    const pending = sdk.createSession({ engineId: 'anthropic' })
    const rejected = expect(pending).rejects.toThrow()
    await settle()
    const closing = sdk.closeSdkRuntime()
    ready.resolve()
    await Promise.all([rejected, closing])
    const module = state.modules.get('anthropic')![0]
    expect(module.createSession).not.toHaveBeenCalled()
    expect(module.close).toHaveBeenCalledOnce()
    expect(sdk.getSdkDiagnostics().engines.every(entry => entry.borrowers === 0)).toBe(true)
  })

  it('retains executable MCP tools before initialization and across engines', async () => {
    const handler = vi.fn(async ({ text }) => ({ content: [{ type: 'text', text }] }))
    const definition = sdk.tool('echo', 'Echo', { text: z.string() }, handler, { annotations: { readOnlyHint: true }, searchHint: 'echo', alwaysLoad: true })
    const server = sdk.createSdkMcpServer({ name: 'common', tools: [definition] })
    await sdk.initSdk()
    state.configured = 'anthropic'
    await sdk.resolveDefaultEngine()
    const controller = new AbortController()
    expect(server.instance.listTools()[0]).toMatchObject({ annotations: { readOnlyHint: true }, _meta: { searchHint: 'echo', alwaysLoad: true } })
    expect(await server.instance.callTool('echo', { text: 'hello' }, { signal: controller.signal })).toEqual({ content: [{ type: 'text', text: 'hello' }] })
    expect(handler).toHaveBeenCalledWith({ text: 'hello' }, { signal: controller.signal })
  })
})


describe('captured session preparation', () => {
  it('keeps a non-default Halo runtime borrowed from inspection through creation', async () => {
    state.configured = 'anthropic'
    await sdk.initSdk()
    const ready = deferred()
    const release = deferred()
    let scope: import('../../../../src/main/services/agent/resolved-sdk').SessionPreparation | undefined
    const pending = sdk.createSession({ engineId: 'halo', model: 'test', workerGroup: 'space' }, async preparation => {
      scope = preparation
      expect(await preparation.readSessionToolContextMode!('stored', { cwd: '/work' })).toBe('deferred')
      ready.resolve()
      await release.promise
      return { engineId: 'halo', model: 'prepared', workerGroup: 'space' }
    })
    await ready.promise
    const module = state.modules.get('halo')![0]
    await sdk.closeSdkRuntime('halo')
    expect(module.close).not.toHaveBeenCalled()
    release.resolve()
    const session = await pending
    expect(state.modules.get('halo')).toHaveLength(1)
    expect(module.initialize).toHaveBeenCalledOnce()
    expect(module.createSession).toHaveBeenCalledOnce()
    expect(session.getModel()).toBe('prepared')
    await expect(scope!.readSessionToolContextMode!('escaped', { cwd: '/work' })).rejects.toThrow('only available during preparation')
    session.close(); await session.flush(); await settle()
    expect(module.close).toHaveBeenCalledOnce()
  })

  it.each(['cancel', 'shutdown'])('releases preparation without creating a session on %s', async action => {
    state.configured = 'anthropic'
    await sdk.initSdk()
    const ready = deferred()
    const controller = new AbortController()
    const pending = sdk.createSession({ engineId: 'halo', abortController: controller }, async preparation => {
      ready.resolve()
      await new Promise<void>((_resolve, reject) => preparation.signal.addEventListener('abort', () => reject(preparation.signal.reason), { once: true }))
      return { engineId: 'halo' }
    })
    const rejected = expect(pending).rejects.toBeDefined()
    await ready.promise
    const module = state.modules.get('halo')![0]
    if (action === 'shutdown') await sdk.closeSdkRuntime()
    else controller.abort(new Error('cancel preparation'))
    await rejected
    await settle()
    expect(module.createSession).not.toHaveBeenCalled()
    expect(module.close).toHaveBeenCalledOnce()
  })
})
