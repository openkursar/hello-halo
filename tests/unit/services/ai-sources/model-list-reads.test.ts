import { beforeEach, describe, expect, it } from 'vitest'
import { forgetModelListReads, modelIdsReadFrom, noteModelListRead } from '../../../../src/main/services/ai-sources/model-list-reads'

const URL = 'http://gateway.example/v1'

describe('model list reads', () => {
  beforeEach(forgetModelListReads)

  it('remembers the ids a read returned for that address and key only', () => {
    noteModelListRead('sk-a', URL, [{ id: 'm1' }, { id: 'm2' }])
    expect([...modelIdsReadFrom('sk-a', URL)!]).toEqual(['m1', 'm2'])
    expect(modelIdsReadFrom('sk-b', URL)).toBeUndefined()
    expect(modelIdsReadFrom('sk-a', 'http://other.example/v1')).toBeUndefined()
  })

  it('takes the base address and the chat endpoint for one address, and a padded key for the key', () => {
    noteModelListRead('\u200Bsk-a ', `${URL}/chat/completions`, [{ id: 'm1' }])
    expect([...modelIdsReadFrom('sk-a', `${URL}/`)!]).toEqual(['m1'])
  })

  it('replaces what an earlier read said, so a model the endpoint dropped is no longer vouched for', () => {
    noteModelListRead('sk-a', URL, [{ id: 'm1' }, { id: 'm2' }])
    noteModelListRead('sk-a', URL, [{ id: 'm1' }])
    expect([...modelIdsReadFrom('sk-a', URL)!]).toEqual(['m1'])
  })

  it('remembers nothing for an empty read, a missing key or address, or an implausibly long list', () => {
    noteModelListRead('sk-a', URL, [])
    expect(modelIdsReadFrom('sk-a', URL)).toBeUndefined()
    noteModelListRead('', URL, [{ id: 'm1' }])
    expect(modelIdsReadFrom('', URL)).toBeUndefined()
    noteModelListRead('sk-a', '', [{ id: 'm1' }])
    expect(modelIdsReadFrom('sk-a', '')).toBeUndefined()
    const models = Array.from({ length: 5000 }, (_, i) => ({ id: `m${i}` }))
    noteModelListRead('sk-a', URL, models)
    expect(modelIdsReadFrom('sk-a', URL)?.size).toBe(5000)
    noteModelListRead('sk-b', URL, [...models, { id: 'extra' }])
    expect(modelIdsReadFrom('sk-b', URL)).toBeUndefined()
  })

  it('holds a bounded number of endpoints, forgetting the oldest first', () => {
    for (let i = 0; i < 40; i++) noteModelListRead(`sk-${i}`, URL, [{ id: 'm1' }])
    expect(modelIdsReadFrom('sk-0', URL)).toBeUndefined()
    expect(modelIdsReadFrom('sk-7', URL)).toBeUndefined()
    expect(modelIdsReadFrom('sk-8', URL)).toEqual(new Set(['m1']))
    expect(modelIdsReadFrom('sk-39', URL)).toEqual(new Set(['m1']))
  })
})
