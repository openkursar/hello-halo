/**
 * Availability report on desktop IPC and remote HTTP after a selected local
 * Pi installation moves and Halo restarts, before the user reconnects.
 *
 * Execution keeps refusing fallback (an explicit local default is never
 * substituted), while both pickers must still get the configured default
 * distinct from the (null) active engine and the runnable alternatives.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  configuredEngine: 'pi' as string,
  piAvailable: false,
  getConfigCalls: 0,
  connectLocalEngine: null as ((path: string) => Promise<any>) | null,
  ipcHandlers: new Map<string, (...args: any[]) => Promise<any>>(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => Promise<any>) => state.ipcHandlers.set(channel, handler),
    on: () => {},
  },
  app: { getAppPath: () => '/nonexistent-app' },
}))

vi.mock('../../../../src/main/foundation/config.service', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  getConfig: () => { state.getConfigCalls++; return { agent: { sdkEngine: state.configuredEngine } } },
}))

vi.mock('../../../../src/main/services/agent/engine-availability', () => ({
  getEngineAvailability: async () => [
    {
      engineId: 'pi',
      available: state.piAvailable,
      version: state.piAvailable ? '1.11.0' : '',
      fingerprint: '',
      ...(state.piAvailable ? {} : { reason: 'The selected Pi installation changed or moved. Reconnect it in Settings.' }),
    },
    { engineId: 'halo', available: true, version: '3.2.0', fingerprint: 'abc' },
  ],
  PiConnectionPersistError: class PiConnectionPersistError extends Error {},
  connectLocalEngine: async (path: string) => {
    if (!state.connectLocalEngine) throw new Error('unconfigured')
    return state.connectLocalEngine(path)
  },
  scanLocalEngine: vi.fn(),
}))

vi.mock('../../../../src/main/services/agent', async () => ({
  ...await import('../../../../src/main/services/agent/engine-availability'),
  ...await import('../../../../src/main/services/agent/resolved-sdk'),
  waitForSdkInitialization: async () => {},
  onAgentEvent: () => ({ dispose() {} }),
  onAgentBroadcast: () => ({ dispose() {} }),
}))
vi.mock('../../../../src/main/controllers/agent.controller', () => ({}))
vi.mock('../../../../src/main/services/agent/codex', () => ({ resolveCodexPendingQuestion: () => false }))
vi.mock('../../../../src/main/foundation/window.service', () => ({ getMainWindow: () => null }))
vi.mock('../../../../src/main/http/websocket', () => ({ broadcastToWebSocket: () => {}, broadcastToAll: () => {} }))
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({ analytics: { trackErrorSurface: () => {} } }))
vi.mock('../../../../src/main/ipc/desktop-owner', () => ({ isDesktopOwner: () => true }))
vi.mock('../../../../src/main/http/routes/_shared', () => ({ agentController: {} }))

async function invokeBoth() {
  const { registerAgentHandlers } = await import('../../../../src/main/ipc/agent')
  registerAgentHandlers()
  const ipc = await state.ipcHandlers.get('agent:get-engine-availability')!({})

  const { registerAgentRoutes } = await import('../../../../src/main/http/routes/agent.routes')
  const routes = new Map<string, (req: unknown, res: { json: (body: unknown) => void }) => Promise<void>>()
  const app = { get: (url: string, handler: never) => routes.set(url, handler), post: () => {} }
  registerAgentRoutes(app as never)
  let http: any
  await routes.get('/api/agent/engine-availability')!({}, { json: body => { http = body } })
  return { ipc, http }
}

describe('engine availability report with a moved Pi default', () => {
  beforeEach(() => {
    vi.resetModules()
    state.ipcHandlers.clear()
    state.configuredEngine = 'pi'
    state.piAvailable = false
    state.getConfigCalls = 0
    state.connectLocalEngine = null
  })

  afterEach(() => {
    vi.resetModules()
  })

  it('keeps Pi as the configured default and offers alternatives on IPC and HTTP', async () => {
    const sdk = await import('../../../../src/main/services/agent/resolved-sdk')
    await sdk.initSdk()

    expect(sdk.getActiveEngine()).toBeNull()
    expect(sdk.getDefaultEngine()).toBe('pi')
    await expect(sdk.resolveDefaultEngine()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' })

    const { ipc, http } = await invokeBoth()
    for (const response of [ipc, http]) {
      expect(response.success).toBe(true)
      expect(response.data.defaultEngine).toBe('pi')
      expect(response.data.activeEngine).toBeNull()
      expect(response.data.degradedFrom).toBeNull()
      expect(response.data.engines.find((item: any) => item.engineId === 'pi')).toMatchObject({ available: false })
      expect(response.data.engines.find((item: any) => item.engineId === 'halo')).toMatchObject({ available: true })
    }
    expect(ipc.data).toEqual(http.data)
  })

  it('maps persistence and verification errors distinctly on connect IPC without raw errors', async () => {
    class MockPersistError extends Error {}
    // The mocked module's exported class is what `instanceof` checks.
    const engineAvailability = await import('../../../../src/main/services/agent/engine-availability')
    const PersistError = (engineAvailability as any).PiConnectionPersistError as typeof MockPersistError

    const { registerAgentHandlers } = await import('../../../../src/main/ipc/agent')
    registerAgentHandlers()
    const handler = state.ipcHandlers.get('agent:connect-local-engine')!

    state.connectLocalEngine = async () => { throw new PersistError() }
    expect(await handler({}, '/typed/pi')).toEqual({ success: false, code: 'persist' })

    state.connectLocalEngine = async () => { throw new Error('Installation could not be verified') }
    const verifyResult = await handler({}, '/typed/pi')
    expect(verifyResult).toEqual({ success: false })
    expect(JSON.stringify(verifyResult)).not.toContain('Installation could not be verified')
  })

  it('uses a request-local config snapshot for defaultEngine without extra getConfig reads', async () => {
    const sdk = await import('../../../../src/main/services/agent/resolved-sdk')
    await sdk.initSdk()

    state.getConfigCalls = 0
    expect(sdk.getDefaultEngine({ agent: { sdkEngine: 'pi' } } as never)).toBe('pi')
    expect(state.getConfigCalls).toBe(0)
  })
})
