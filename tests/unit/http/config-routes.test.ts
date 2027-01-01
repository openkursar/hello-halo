/**
 * A settings save over HTTP carries the stamp of the settings it was built on
 * as `?snapshotEpoch=`, so a remote client gets the same protection as the
 * desktop app after a failed read of the config file.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const { getConfig, setConfig, validateApi } = vi.hoisted(() => ({
  getConfig: vi.fn(),
  setConfig: vi.fn((_updates: unknown, _snapshotEpoch?: number) => ({ success: true })),
  validateApi: vi.fn(),
}))
vi.mock('../../../src/main/http/routes/_shared', () => ({
  configController: { getConfig, setConfig, validateApi },
  configTouchesMcp: () => false,
  getAISourceManager: vi.fn(),
  getPublicSecurityPolicy: vi.fn(),
  rejectIfRemoteMcpForbidden: () => false,
  rejectIfRemoteBrowserAllowlistForbidden: () => false,
}))

import { registerConfigRoutes } from '../../../src/main/http/routes/config.routes'

async function postConfig(query: Record<string, unknown>) {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const app = Object.fromEntries(['get', 'post'].map(verb => [verb, (url: string, handler: never) => routes.set(`${verb} ${url}`, handler)]))
  registerConfigRoutes(app as never)
  const res = { json: vi.fn() }
  await routes.get('post /api/config')!({ body: { imChannels: { instances: [] } }, query }, res)
  return res.json.mock.calls[0][0]
}

describe('GET /api/config', () => {
  it('forwards product defaults alongside, not inside, the user configuration', async () => {
    const response = {
      success: true,
      data: { federation: { gatewayUrl: '' } },
      configEpoch: 0,
      productDefaults: { federation: { gatewayUrl: 'https://relay.example.test/' } },
    }
    getConfig.mockReturnValue(response)
    const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
    const app = Object.fromEntries(['get', 'post'].map(verb => [verb, (url: string, handler: never) => routes.set(`${verb} ${url}`, handler)]))
    registerConfigRoutes(app as never)
    const res = { json: vi.fn() }

    await routes.get('get /api/config')!({}, res)

    expect(res.json).toHaveBeenCalledWith({ ...response, orgSignIn: false })
    expect(setConfig).not.toHaveBeenCalled()
  })
})

describe('POST /api/config', () => {
  beforeEach(() => {
    setConfig.mockClear()
  })

  it('hands the stamp to the save', async () => {
    await postConfig({ snapshotEpoch: '3' })
    expect(setConfig).toHaveBeenCalledWith({ imChannels: { instances: [] } }, 3)

    await postConfig({ snapshotEpoch: '-1' })
    expect(setConfig).toHaveBeenLastCalledWith({ imChannels: { instances: [] } }, -1)
  })

  it('treats a missing or malformed stamp as none', async () => {
    await postConfig({})
    await postConfig({ snapshotEpoch: 'latest' })
    await postConfig({ snapshotEpoch: ['1', '2'] })

    for (const call of setConfig.mock.calls) expect(call[1]).toBeUndefined()
  })
})

describe('POST /api/config/validate', () => {
  it('preserves the selected Responses protocol on the remote path', async () => {
    const answer = { success: true, data: { normalizedUrl: 'https://gateway.example/v1/responses' } }
    validateApi.mockResolvedValue(answer)
    const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
    const app = Object.fromEntries(['get', 'post'].map(verb => [verb, (url: string, handler: never) => routes.set(`${verb} ${url}`, handler)]))
    registerConfigRoutes(app as never)
    const res = { json: vi.fn() }

    await routes.get('post /api/config/validate')!({
      body: {
        apiKey: 'sk-test-placeholder',
        apiUrl: 'https://gateway.example/v1',
        provider: 'responses',
        model: 'm1',
      }
    }, res)

    expect(validateApi).toHaveBeenCalledWith(
      'sk-test-placeholder',
      'https://gateway.example/v1',
      'responses',
      'm1'
    )
    expect(res.json).toHaveBeenCalledWith(answer)
  })
})
