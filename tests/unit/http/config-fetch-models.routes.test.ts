/**
 * The remote path of the model-list lookup carries the same three inputs as the
 * desktop channel, including a preset's own models path.
 */

import { describe, expect, it, vi } from 'vitest'

const fetchModels = vi.hoisted(() => vi.fn())

vi.mock('../../../src/main/http/routes/_shared', () => ({
  configController: { fetchModels },
  configTouchesMcp: vi.fn(),
  getAISourceManager: vi.fn(),
  getPublicSecurityPolicy: vi.fn(),
  rejectIfRemoteMcpForbidden: vi.fn(),
  rejectIfRemoteBrowserAllowlistForbidden: vi.fn(),
}))
vi.mock('../../../src/main/foundation/product-config', () => ({ offersOrgSignIn: vi.fn(() => false) }))

import { registerConfigRoutes } from '../../../src/main/http/routes/config.routes'

describe('POST /api/config/fetch-models', () => {
  async function post(body: object): Promise<unknown> {
    const handlers = new Map<string, (req: unknown, res: { json: (value: unknown) => void }) => Promise<void>>()
    const app = Object.fromEntries(['get', 'post', 'put', 'delete'].map(verb => [verb, (url: string, handler: never) => handlers.set(`${verb} ${url}`, handler)]))
    registerConfigRoutes(app as never)
    const res = { json: vi.fn() }
    await handlers.get('post /api/config/fetch-models')!({ body }, res)
    return res.json.mock.calls[0][0]
  }

  it('passes the key, the address and the models path to the one fetcher and returns its answer unchanged', async () => {
    const answer = { success: true, data: { models: [{ id: 'm1', name: 'm1' }] } }
    fetchModels.mockResolvedValue(answer)
    expect(await post({ apiKey: 'sk-test-placeholder', apiUrl: 'http://gateway.example/public', modelsPath: '/v1/models' })).toEqual(answer)
    expect(fetchModels).toHaveBeenCalledWith('sk-test-placeholder', 'http://gateway.example/public', '/v1/models')
  })

  it('leaves the models path out when the client sends none', async () => {
    fetchModels.mockResolvedValue({ success: true, data: { models: [] } })
    await post({ apiKey: 'sk-test-placeholder', apiUrl: 'https://example.com/v1' })
    expect(fetchModels).toHaveBeenLastCalledWith('sk-test-placeholder', 'https://example.com/v1', undefined)
  })
})
