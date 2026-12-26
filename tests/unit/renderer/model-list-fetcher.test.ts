/**
 * When an API-key form asks its endpoint for a model list: only for a finished
 * entry, never twice for the same inputs, newest request wins, and an answer
 * lands only on the inputs it was asked for.
 */
import { describe, expect, it, vi } from 'vitest'
import type { ModelOption } from '../../../src/shared/types'
import {
  createModelListFetcher,
  type ModelListInputs,
  type ModelListResponse
} from '../../../src/renderer/utils/model-list-fetcher'

const KEY = 'sk-test-key'
const URL = 'http://gateway.example/v1'

interface Pending {
  key: string
  url: string
  path?: string
  resolve: (response: ModelListResponse) => void
  reject: (error: unknown) => void
}

function models(...ids: string[]): ModelOption[] {
  return ids.map(id => ({ id, name: id }))
}

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0))

function setup() {
  const pending: Pending[] = []
  const fetchModels = vi.fn((key: string, url: string, path?: string) =>
    new Promise<ModelListResponse>((resolve, reject) => { pending.push({ key, url, path, resolve, reject }) }))
  const onModels = vi.fn((_list: ModelOption[]) => {})
  const onChange = vi.fn()
  const onFailure = vi.fn()
  const fetcher = createModelListFetcher({ fetchModels, onModels, onChange, onFailure })
  const enter = (inputs: Partial<ModelListInputs> = {}) =>
    fetcher.setInputs({ apiKey: KEY, apiUrl: URL, ...inputs })
  const answer = async (index: number, response: ModelListResponse) => {
    pending[index].resolve(response)
    await settle()
  }
  return { fetcher, fetchModels, onModels, onChange, onFailure, pending, enter, answer }
}

const ok = (...ids: string[]): ModelListResponse => ({ success: true, data: { models: models(...ids) } })

describe('model list fetcher: what starts a request', () => {
  it('asks nothing while the inputs only change', () => {
    const { enter, fetchModels } = setup()
    for (const key of ['s', 'sk', 'sk-', 'sk-t', 'sk-te']) enter({ apiKey: key })
    expect(fetchModels).not.toHaveBeenCalled()
  })

  it('asks once the entry is committed, with the trimmed key', () => {
    const { enter, fetcher, fetchModels } = setup()
    enter({ apiKey: `  ${KEY}\n`, modelsPath: '/models' })
    fetcher.commit()
    expect(fetchModels).toHaveBeenCalledTimes(1)
    expect(fetchModels).toHaveBeenCalledWith(KEY, URL, '/models')
  })

  it('asks nothing without both a key and an endpoint', () => {
    const { enter, fetcher, fetchModels } = setup()
    enter({ apiKey: '   ' })
    fetcher.commit()
    enter({ apiUrl: ' ' })
    fetcher.commit()
    fetcher.setInputs(null)
    fetcher.commit()
    expect(fetchModels).not.toHaveBeenCalled()
  })

  it('does not ask again for inputs already answered', async () => {
    const { enter, fetcher, fetchModels, answer } = setup()
    enter()
    fetcher.commit()
    await answer(0, ok('a'))
    fetcher.commit()
    fetcher.commit()
    expect(fetchModels).toHaveBeenCalledTimes(1)
  })

  it('does not ask again for inputs whose answer was a failure; only a refresh does', async () => {
    const { enter, fetcher, fetchModels, answer } = setup()
    enter()
    fetcher.commit()
    await answer(0, { success: false, code: 'MODEL_FETCH_UNAUTHORIZED', error: 'ip blacklist denied' })
    fetcher.commit()
    expect(fetchModels).toHaveBeenCalledTimes(1)
    fetcher.refresh()
    expect(fetchModels).toHaveBeenCalledTimes(2)
  })

  it('does not start a second request while one for the same inputs is on its way', () => {
    const { enter, fetcher, fetchModels } = setup()
    enter()
    fetcher.commit()
    fetcher.commit()
    expect(fetchModels).toHaveBeenCalledTimes(1)
  })

  it('treats a saved account\'s inputs as known, and a changed key as new', () => {
    const { fetcher, fetchModels, enter } = setup()
    fetcher.markKnown({ apiKey: KEY, apiUrl: URL })
    enter()
    fetcher.commit()
    expect(fetchModels).not.toHaveBeenCalled()
    enter({ apiKey: 'another-key' })
    fetcher.commit()
    expect(fetchModels).toHaveBeenCalledTimes(1)
  })

  it('asks again when the endpoint or models path changes', async () => {
    const { enter, fetcher, fetchModels, answer } = setup()
    enter()
    fetcher.commit()
    await answer(0, ok('a'))
    enter({ apiUrl: 'http://gateway.example/v2' })
    fetcher.commit()
    await answer(1, ok('a'))
    enter({ apiUrl: 'http://gateway.example/v2', modelsPath: '/models' })
    fetcher.commit()
    expect(fetchModels).toHaveBeenCalledTimes(3)
  })
})

describe('model list fetcher: which answer lands', () => {
  it('hands the list over while the inputs are still entered', async () => {
    const { enter, fetcher, onModels, answer } = setup()
    enter()
    fetcher.commit()
    expect(fetcher.view()).toEqual({ fetching: true, failure: null })
    await answer(0, ok('a', 'b'))
    expect(onModels).toHaveBeenCalledWith(models('a', 'b'))
    expect(fetcher.view()).toEqual({ fetching: false, failure: null })
  })

  it.each(['old', 'new'])('lets the newer key win when the %s request answers first', async first => {
    const { enter, fetcher, fetchModels, onModels, answer } = setup()
    enter({ apiKey: 'old-key' })
    fetcher.commit()
    enter({ apiKey: 'new-key' })
    fetcher.commit()
    expect(fetchModels.mock.calls.map(([key]) => key)).toEqual(['old-key', 'new-key'])
    if (first === 'old') {
      await answer(0, ok('old-model'))
      expect(fetcher.view()).toEqual({ fetching: true, failure: null })
      expect(onModels).not.toHaveBeenCalled()
      await answer(1, ok('new-model'))
    } else {
      await answer(1, ok('new-model'))
      await answer(0, ok('old-model'))
    }
    expect(onModels.mock.calls).toEqual([[models('new-model')]])
    expect(fetcher.view()).toEqual({ fetching: false, failure: null })
  })

  it('drops an answer once the form holds other inputs, and asks again when they return', async () => {
    const { enter, fetcher, fetchModels, onModels, answer } = setup()
    enter()
    fetcher.commit()
    enter({ apiKey: `${KEY}x` })
    await answer(0, ok('a'))
    expect(onModels).not.toHaveBeenCalled()
    expect(fetcher.view()).toEqual({ fetching: false, failure: null })
    enter()
    fetcher.commit()
    expect(fetchModels).toHaveBeenCalledTimes(2)
  })

  it('forgets a list once other inputs are entered, so a key entered again is read again', async () => {
    const { enter, fetcher, fetchModels, onModels, answer } = setup()
    enter({ apiKey: 'key-a' })
    fetcher.commit()
    await answer(0, ok('a-model'))
    enter({ apiKey: 'key-a!' })
    enter({ apiKey: 'key-a' })
    fetcher.commit()
    expect(fetchModels).toHaveBeenCalledTimes(2)
    await answer(1, ok('a-model'))
    expect(onModels).toHaveBeenCalledTimes(2)
    fetcher.commit()
    expect(fetchModels).toHaveBeenCalledTimes(2)
  })

  it('reads the first key again after a second key was read in between', async () => {
    const { enter, fetcher, fetchModels, onModels, answer } = setup()
    enter({ apiKey: 'key-a' })
    fetcher.commit()
    await answer(0, ok('a-model'))
    enter({ apiKey: 'key-b' })
    fetcher.commit()
    await answer(1, ok('b-model'))
    enter({ apiKey: 'key-a' })
    fetcher.commit()
    await answer(2, ok('a-model'))
    expect(fetchModels.mock.calls.map(call => call[0])).toEqual(['key-a', 'key-b', 'key-a'])
    expect(onModels).toHaveBeenLastCalledWith(models('a-model'))
  })

  it('shows no spinner for a request that belongs to other inputs', () => {
    const { enter, fetcher } = setup()
    enter()
    fetcher.commit()
    expect(fetcher.view().fetching).toBe(true)
    enter({ apiKey: 'typing-another-key' })
    expect(fetcher.view().fetching).toBe(false)
  })

  it('drops an answer after dispose', async () => {
    const { enter, fetcher, onModels, answer } = setup()
    enter()
    fetcher.commit()
    fetcher.dispose()
    await answer(0, ok('a'))
    expect(onModels).not.toHaveBeenCalled()
  })
})

describe('model list fetcher: failures', () => {
  it('keeps the endpoint\'s own words for the inputs it refused, and no list change', async () => {
    const { enter, fetcher, onModels, onFailure, answer } = setup()
    enter()
    fetcher.commit()
    await answer(0, { success: false, code: 'MODEL_FETCH_UNAUTHORIZED', error: 'ip blacklist denied: test gateway' })
    expect(fetcher.view().failure).toEqual({ code: 'MODEL_FETCH_UNAUTHORIZED', detail: 'ip blacklist denied: test gateway' })
    expect(onModels).not.toHaveBeenCalled()
    expect(onFailure).toHaveBeenCalledTimes(1)
  })

  it('shows the failure only for the inputs it belongs to', async () => {
    const { enter, fetcher, answer } = setup()
    enter()
    fetcher.commit()
    await answer(0, { success: false, code: 'MODEL_FETCH_FAILED' })
    enter({ apiKey: `${KEY}x` })
    expect(fetcher.view().failure).toBeNull()
    enter()
    expect(fetcher.view().failure).toEqual({ code: 'MODEL_FETCH_FAILED', detail: undefined })
  })

  it('takes the failure away while a retry is on its way', async () => {
    const { enter, fetcher, answer } = setup()
    enter()
    fetcher.commit()
    await answer(0, { success: false, code: 'MODEL_FETCH_NETWORK' })
    fetcher.refresh()
    expect(fetcher.view()).toEqual({ fetching: true, failure: null })
    await answer(1, ok('a'))
    expect(fetcher.view()).toEqual({ fetching: false, failure: null })
  })

  it('reports an unreachable gateway when the request itself fails', async () => {
    const { enter, fetcher, pending } = setup()
    enter()
    fetcher.commit()
    pending[0].reject(new Error('ipc closed'))
    await settle()
    expect(fetcher.view().failure).toEqual({ code: 'MODEL_FETCH_NETWORK' })
  })

  it('treats an empty list as a failure, not as a list', async () => {
    const { enter, fetcher, onModels, answer } = setup()
    enter()
    fetcher.commit()
    await answer(0, { success: true, data: { models: [] } })
    expect(onModels).not.toHaveBeenCalled()
    expect(fetcher.view().failure).toEqual({ code: 'MODEL_FETCH_EMPTY' })
  })
})
