import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createSource, type AISourcesConfig } from '../../../../src/shared/types/ai-sources'
import { maskConfigFields, maskDesktopConfigFields, maskOAuthFields } from '../../../../src/main/foundation/config-encryption'
import { changeImageSettings, getImageSource, resolveImageSource } from '../../../../src/main/services/ai-sources/image-sources'
import { imageBaseUrl, imageChoices } from '../../../../src/shared/image-sources'
import { runImageRequest } from '../../../../src/main/services/image-generation/request'

const send = vi.fn(async () => Buffer.alloc(0))
vi.mock('../../../../src/main/services/ai-sources', () => import('../../../../src/main/services/ai-sources/image-sources'))
vi.mock('../../../../src/main/services/image-generation/files', () => ({
  ImageFileError: class extends Error {}, readReferences: async () => [], outputDirectory: async () => 'images', saveImage: async () => 'result.png',
}))
vi.mock('../../../../src/main/services/image-generation/providers', () => ({
  ImageProviderError: class extends Error {}, generateImage: () => send(),
}))

let config: AISourcesConfig
const read = vi.fn(() => ({ aiSources: config }))
const refresh = vi.fn(async () => ({ success: true }))
const backend = vi.fn((id: string) => ({ url: 'https://chatgpt.com/backend-api/codex/responses', headers: { Authorization: 'refreshed', 'ChatGPT-Account-ID': id } }))
vi.mock('../../../../src/main/services/ai-sources/manager', () => ({ peekSavedSources: () => config, getAISourceManager: () => ({
  getSavedSources: () => config, ensureInitialized: async () => {}, ensureValidToken: refresh, getBackendConfigForSource: backend,
}) }))
vi.mock('../../../../src/main/foundation/config.service', () => ({
  getConfig: () => read(), saveConfig: (patch: { aiSources: AISourcesConfig }) => { config = patch.aiSources }, isConfigUnreadable: () => false,
}))
vi.mock('../../../../src/main/foundation/secure-storage.service', () => ({ decryptString: (value: string) => value }))

function account(id: string) {
  return { ...createSource({ name: 'ChatGPT', provider: 'chatgpt', authType: 'oauth', accessToken: id, apiUrl: '', model: 'chat', availableModels: [] }), id }
}

beforeEach(() => {
  vi.clearAllMocks()
  config = { version: 2, sources: [account('first')], currentId: 'first' }
})

describe('image account isolation', () => {
  it('offers only an unambiguous source without resolving credentials or reading disk', async () => {
    expect(getImageSource()).toEqual({ id: 'first', kind: 'chatgpt', model: 'gpt-image-2' })
    expect(read).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    config = { ...config, sources: [...config.sources, account('second')] }
    expect(getImageSource()).toBeUndefined()
    changeImageSettings({ action: 'select', id: 'second', revision: 0 })
    expect(config.currentId).toBe('first')
    expect((await resolveImageSource('second')).headers['ChatGPT-Account-ID']).toBe('second')
    expect(refresh).toHaveBeenCalledWith('second', expect.any(String))
    config = { ...config, sources: [account('first')] }
    expect(getImageSource()).toBeUndefined()
    await expect(resolveImageSource('first')).rejects.toThrow('Image source unavailable')
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('keeps explicitly selecting the same account a masked no-op', () => {
    changeImageSettings({ action: 'save', revision: 0, name: 'Art', model: 'draw', apiUrl: 'https://art.example', apiKey: 'fixture' })
    const saved = changeImageSettings({ action: 'select', id: 'first', revision: 1 })
    const before = config
    expect(changeImageSettings({ action: 'select', id: 'first', revision: 2 })).toEqual(saved)
    expect(config).toBe(before)
    expect(JSON.stringify(saved)).not.toContain('fixture')
  })

  it.each([null, false, { revision: 0, endpoints: { apiKey: 'fixture' } }, { revision: 1, endpoints: [null] },
    { revision: 1, endpoints: [{ id: 'x', model: {}, sourceId: 'other' }] }, { revision: 1, endpoints: [], defaultId: 1 }])(
    'never auto-bills ChatGPT when image settings are corrupt: %j', images => {
      config = { ...config, images: images as AISourcesConfig['images'] }
      expect(getImageSource()).toBeUndefined()
      expect(() => changeImageSettings({ action: 'select', revision: 0, id: 'first' })).toThrow('Invalid image settings')
      expect(config.images).toBe(images)
      for (const mask of [maskConfigFields, maskDesktopConfigFields, maskOAuthFields]) {
        const result = mask({ aiSources: config }).aiSources as AISourcesConfig
        expect(imageChoices(result)).toEqual([])
        expect(result.sources[0].id).toBe('first')
        expect(JSON.stringify(result)).not.toContain('fixture')
      }
    })

  it('accepts gateway URLs in browsers without URL.canParse', () => {
    const original = URL.canParse
    try {
      Object.defineProperty(URL, 'canParse', { value: undefined, configurable: true })
      expect(imageBaseUrl('https://art.example/images/edits')).toBe('https://art.example/v1')
      expect(imageBaseUrl('https://[')).toBeUndefined()
    } finally {
      Object.defineProperty(URL, 'canParse', { value: original, configurable: true, writable: true })
    }
  })

  it.each(['url', 'key', 'shared account', 'dedicated account'])('rejects a same-model %s change during preparation', async field => {
    const source = createSource({ name: 'Gateway', authType: 'api-key', provider: 'openai', apiUrl: 'https://api.example', apiKey: 'original', model: 'chat', availableModels: [] })
    config = { ...config, sources: [source, { ...source, id: 'other' }] }
    const input = { action: 'save' as const, revision: 0, model: 'draw', sourceId: source.id }
    const { endpoints: [endpoint] } = changeImageSettings(input)
    const selected = getImageSource()
    expect(selected).toBeDefined()
    const request = runImageRequest({ workDir: '.' }, { prompt: 'test' }, new AbortController().signal, selected)
    if (field === 'url' || field === 'key') {
      const edit = field === 'url' ? { apiUrl: 'https://other.example' } : { apiKey: 'changed' }
      config = { ...config, sources: [{ ...source, ...edit }] }
    } else if (field === 'shared account') {
      changeImageSettings({ ...input, sourceId: 'other', revision: 1, id: endpoint.id })
    } else {
      changeImageSettings({ action: 'save', id: endpoint.id, revision: 1, name: 'Art', model: 'draw', apiUrl: source.apiUrl, apiKey: source.apiKey })
    }
    expect(await request).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('Image source unavailable or changed') }] })
    expect(send).not.toHaveBeenCalled()
    const current = getImageSource()
    expect(current).toEqual(selected)
    expect(current).not.toBe(selected)
    const retry = await runImageRequest({ workDir: '.' }, { prompt: 'retry' }, new AbortController().signal, current)
    expect(retry).toMatchObject({ content: [{ text: expect.stringContaining('result.png') }] })
    expect(send).toHaveBeenCalledOnce()
  })

  it('does not start credential renewal when a pending read is cancelled', async () => {
    const controller = new AbortController()
    const request = runImageRequest({ workDir: '.' }, { prompt: 'test' }, controller.signal, getImageSource())
    controller.abort()
    expect(await request).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('cancelled or timed out') }] })
    expect(refresh).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('accepts renewal but rejects a different ChatGPT workspace under the same id', async () => {
    const original = { ...account('first'), accountId: 'first' }
    config = { ...config, sources: [original] }
    for (const accountId of ['first', 'replacement']) {
      refresh.mockImplementationOnce(async () => {
        config = { ...config, sources: [{ ...original, accountId, accessToken: 'renewed' }] }
        return { success: true }
      })
      const result = await runImageRequest({ workDir: '.' }, { prompt: 'test' }, new AbortController().signal, getImageSource())
      expect('isError' in result).toBe(accountId !== 'first')
    }
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not proceed after removal or a failed token refresh', async () => {
    refresh.mockResolvedValueOnce({ success: false })
    await expect(resolveImageSource('first')).rejects.toThrow('Sign in to the selected ChatGPT account again')
    refresh.mockImplementationOnce(async () => {
      config = { ...config, sources: [account('replacement')] }
      return { success: true }
    })
    await expect(resolveImageSource('first')).rejects.toThrow('Image source unavailable')
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(backend).not.toHaveBeenCalled()
  })

  it('keeps image-only keys out of chat, responses and stale writes; never forwards an old key to a new URL', async () => {
    const input = { action: 'save' as const, revision: 0, name: 'Art', apiUrl: 'https://images.example/v1/images/generations', apiKey: 'fixture', model: 'illustration' }
    const result = changeImageSettings(input)
    const id = result.endpoints[0].id
    expect(config.sources).toHaveLength(1)
    expect(JSON.stringify(result)).not.toContain('fixture')
    for (const mask of [maskConfigFields, maskDesktopConfigFields, maskOAuthFields]) {
      expect(JSON.stringify(mask({ aiSources: config }))).not.toContain('fixture')
    }
    const before = structuredClone(config)
    expect(() => changeImageSettings(input)).toThrow('Image settings have changed')
    expect(() => changeImageSettings({ ...input, revision: 1, id, apiUrl: 'https://other.example', apiKey: '' })).toThrow('Invalid image endpoint')
    expect(config).toEqual(before)
    changeImageSettings({ action: 'select', id, revision: 1 })
    expect(await resolveImageSource(id)).toMatchObject({ baseUrl: 'https://images.example/v1', headers: { Authorization: 'Bearer fixture' } })
    changeImageSettings({ action: 'remove', id, revision: 2 })
    expect(getImageSource()).toBeUndefined()
  })

  it('shares a live key by reference and never borrows an OAuth token for a custom endpoint', async () => {
    const input = { action: 'save' as const, revision: 0, sourceId: 'first', model: 'draw' }
    expect(() => changeImageSettings(input)).toThrow('Unknown API account')
    expect(config.images).toBeUndefined()
    const source = createSource({ name: 'Gateway', authType: 'api-key', provider: 'openai', apiUrl: 'https://api.example/v1/chat/completions', apiKey: 'old', model: 'chat', availableModels: [] })
    config = { ...config, sources: [source] }
    const { endpoints: [endpoint] } = changeImageSettings({ ...input, sourceId: source.id })
    expect(endpoint).not.toHaveProperty('apiKey')
    config = { ...config, sources: [{ ...source, apiKey: 'new' }] }
    expect(await resolveImageSource(endpoint.id)).toMatchObject({ baseUrl: 'https://api.example/v1', headers: { Authorization: 'Bearer new' } })
    config = { ...config, sources: [] }
    expect(getImageSource()).toBeUndefined()
  })
})
