import { beforeEach, describe, expect, it } from 'vitest'
import { forgetModelListReads, modelListReadFrom, noteModelListRead } from '../../../../src/main/services/ai-sources/model-list-reads'

const URL = 'http://gateway.example/v1'

describe('model list reads', () => {
  beforeEach(forgetModelListReads)

  it('remembers the ids a read returned for that address and key only', () => {
    noteModelListRead('sk-a', URL, [{ id: 'm1' }, { id: 'm2' }])
    expect([...modelListReadFrom('sk-a', URL)!.keys()]).toEqual(['m1', 'm2'])
    expect(modelListReadFrom('sk-b', URL)).toBeUndefined()
    expect(modelListReadFrom('sk-a', 'http://other.example/v1')).toBeUndefined()
  })

  it('takes the base address and the chat endpoint for one address, and a padded key for the key', () => {
    noteModelListRead('\u200Bsk-a ', `${URL}/chat/completions`, [{ id: 'm1' }])
    expect([...modelListReadFrom('sk-a', `${URL}/`)!.keys()]).toEqual(['m1'])
  })

  it('replaces what an earlier read said, so a model the endpoint dropped is no longer vouched for', () => {
    noteModelListRead('sk-a', URL, [{ id: 'm1' }, { id: 'm2' }])
    noteModelListRead('sk-a', URL, [{ id: 'm1' }])
    expect([...modelListReadFrom('sk-a', URL)!.keys()]).toEqual(['m1'])
  })

  it('remembers nothing for an empty read, a missing key or address, or an implausibly long list', () => {
    noteModelListRead('sk-a', URL, [])
    noteModelListRead('', URL, [{ id: 'm1' }])
    noteModelListRead('sk-a', '', [{ id: 'm1' }])
    noteModelListRead('sk-a', URL, Array.from({ length: 5001 }, (_, i) => ({ id: `m${i}` })))
    expect(modelListReadFrom('sk-a', URL)).toBeUndefined()
  })

  it('does not treat an id alone as evidence for audio or override a conflicting denial', () => {
    noteModelListRead('sk-a', URL, [{ id: 'm1', audioInput: false }, { id: 'm1', audioInput: true }, { id: 'm2' }])
    const read = modelListReadFrom('sk-a', URL)
    expect(read?.get('m1')).toBe(false)
    expect(read?.get('m2')).toBeUndefined()
  })

  it('holds a bounded number of endpoints, forgetting the oldest first', () => {
    for (let i = 0; i < 40; i++) noteModelListRead(`sk-${i}`, URL, [{ id: 'm1' }])
    expect(modelListReadFrom('sk-0', URL)).toBeUndefined()
    expect(modelListReadFrom('sk-7', URL)).toBeUndefined()
    expect(modelListReadFrom('sk-39', URL)).toBeDefined()
  })
})
