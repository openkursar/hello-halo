/**
 * How a fetched model list is presented in the provider editor and which model
 * it leaves selected, and what the saved list carries.
 */
import { describe, expect, it } from 'vitest'
import type { ModelOption } from '../../../src/shared/types'
import { modelsToSave, orderModels, pickModel, refusesSaving, seedModels } from '../../../src/renderer/components/settings/model-list'

const list = (...ids: string[]): ModelOption[] => ids.map(id => ({ id, name: id }))
const ids = (models: ModelOption[]) => models.map(model => model.id)

describe('orderModels', () => {
  it('puts preferred models first, in preference order, and keeps the rest as listed', () => {
    const ordered = orderModels(list('a', 'deepseek-v4.1-flash-acme', 'b', 'GLM5.4-hs', 'c'), ['GLM5.4-hs', 'deepseek-v4.1-flash-acme'])
    expect(ids(ordered)).toEqual(['GLM5.4-hs', 'deepseek-v4.1-flash-acme', 'a', 'b', 'c'])
  })

  it('ignores a preferred id the list lacks', () => {
    expect(ids(orderModels(list('a', 'b'), ['missing', 'b']))).toEqual(['b', 'a'])
  })

  it('leaves the order alone without preferences, and lists a model once', () => {
    expect(ids(orderModels(list('b', 'a', 'b')))).toEqual(['b', 'a'])
  })

  it('keeps a model the user typed that the endpoint does not list, after the preferred ones', () => {
    const previous: ModelOption[] = [{ id: 'mine', name: 'mine', userAdded: true }, ...list('old')]
    const ordered = orderModels(list('a', 'p'), ['p'], previous)
    expect(ids(ordered)).toEqual(['p', 'mine', 'a'])
    expect(ordered[1].userAdded).toBe(true)
  })

  it('keeps the typed mark when the endpoint lists the model later', () => {
    const previous: ModelOption[] = [{ id: 'mine', name: 'mine', userAdded: true }]
    const ordered = orderModels(list('mine', 'a'), [], previous)
    expect(ordered.find(model => model.id === 'mine')?.userAdded).toBe(true)
  })

  it('does not keep a model that was only listed before', () => {
    expect(ids(orderModels(list('a'), [], list('gone')))).toEqual(['a'])
  })
})

describe('pickModel', () => {
  const models = list('a', 'glm-5.3', 'deepseek')

  it('starts a new account on the first preferred model that is listed', () => {
    expect(pickModel({ models, preferred: ['missing', 'deepseek', 'glm-5.3'], current: '', currentChosen: false })).toBe('deepseek')
  })

  it('keeps a model the user chose while it is still listed, over a preferred one', () => {
    expect(pickModel({ models, preferred: ['glm-5.3'], current: 'a', currentChosen: true })).toBe('a')
  })

  it('moves off a chosen model the new list no longer has', () => {
    expect(pickModel({ models, preferred: ['glm-5.3'], current: 'gone', currentChosen: true })).toBe('glm-5.3')
    expect(pickModel({ models, current: 'gone', currentChosen: true })).toBe('a')
  })

  it('prefers a preferred model to a default that was not chosen', () => {
    expect(pickModel({ models, preferred: ['glm-5.3'], current: 'a', currentChosen: false })).toBe('glm-5.3')
  })

  it('keeps a valid default when nothing is preferred, else the first', () => {
    expect(pickModel({ models, current: 'glm-5.3', currentChosen: false })).toBe('glm-5.3')
    expect(pickModel({ models, current: '', currentChosen: false })).toBe('a')
  })

  it('selects nothing from an empty list', () => {
    expect(pickModel({ models: [], preferred: ['x'], current: 'a', currentChosen: true })).toBe('')
  })
})

describe('modelsToSave', () => {
  it('saves the list the form shows, unchanged, when it holds the chosen model', () => {
    const shown = list('a', 'b')
    expect(modelsToSave({ shown, builtin: [], modelId: 'b', typed: false })).toEqual(shown)
  })

  it('marks a model the user applied by hand', () => {
    const saved = modelsToSave({ shown: list('a'), builtin: [], modelId: 'my-model', typed: true })
    expect(saved).toEqual([{ id: 'my-model', name: 'my-model', userAdded: true }, ...list('a')])
  })

  it('marks it when nothing was listed at all', () => {
    expect(modelsToSave({ shown: [], builtin: [], modelId: 'my-model', typed: true }))
      .toEqual([{ id: 'my-model', name: 'my-model', userAdded: true }])
  })

  it('marks a typed id the list already has, keeping the listed entry\'s name and capabilities', () => {
    const listed: ModelOption = { id: 'a', name: 'Model A', supportsVision: true, capabilities: { contextWindow: 64000 } }
    const shown = [listed, ...list('b')]
    expect(modelsToSave({ shown, builtin: [], modelId: 'a', typed: true })).toEqual([{ ...listed, userAdded: true }, ...list('b')])
    expect(shown[0]).not.toHaveProperty('userAdded')
  })

  it('never marks a model picked from the list', () => {
    const shown = list('a', 'b')
    expect(modelsToSave({ shown, builtin: [], modelId: 'a', typed: false })).toEqual(shown)
  })

  it('keeps a typed and listed model through a later read that no longer lists it', () => {
    const saved = modelsToSave({ shown: list('one', 'two'), builtin: [], modelId: 'one', typed: true })
    const listedAgain = orderModels(list('one', 'two'), [], saved)
    expect(listedAgain.find(model => model.id === 'one')).toMatchObject({ userAdded: true })
    const withdrawn = orderModels(list('two'), [], listedAgain)
    expect(ids(withdrawn)).toEqual(['one', 'two'])
    expect(pickModel({ models: withdrawn, current: 'one', currentChosen: true })).toBe('one')
    expect(modelsToSave({ shown: withdrawn, builtin: [], modelId: 'one', typed: false })[0]).toEqual({ id: 'one', name: 'one', userAdded: true })
  })

  it('does not mark a model the form added for another reason', () => {
    expect(modelsToSave({ shown: list('a'), builtin: [], modelId: 'stale', typed: false }))
      .toEqual([{ id: 'stale', name: 'stale' }, ...list('a')])
  })

  it('keeps a mark the shown list already carries', () => {
    const shown: ModelOption[] = [{ id: 'mine', name: 'mine', userAdded: true }, ...list('a')]
    expect(modelsToSave({ shown, builtin: [], modelId: 'mine', typed: false })).toEqual(shown)
  })

  it('falls back to the provider\'s own list only when the form shows none', () => {
    expect(ids(modelsToSave({ shown: [], builtin: list('v1', 'v2'), modelId: 'v1', typed: false }))).toEqual(['v1', 'v2'])
    expect(ids(modelsToSave({ shown: list('x'), builtin: list('v1'), modelId: 'x', typed: false }))).toEqual(['x'])
  })
})

describe('seedModels', () => {
  it('offers the preferred ids of a preset that ships no list, in their order', () => {
    expect(seedModels(undefined, ['model-b', 'model-a'])).toEqual([{ id: 'model-b', name: 'model-b' }, { id: 'model-a', name: 'model-a' }])
  })

  it('offers a shipped list as it is, ahead of the preferred ids', () => {
    expect(ids(seedModels(list('shipped'), ['model-b']))).toEqual(['shipped'])
  })

  it('offers nothing when the preset names nothing', () => {
    expect(seedModels(undefined, undefined)).toEqual([])
    expect(seedModels([], [])).toEqual([])
  })

  it('never marks an offered model as typed by the user', () => {
    expect(seedModels(undefined, ['model-b']).some(model => model.userAdded)).toBe(false)
  })
})

describe('refusesSaving', () => {
  const refused = 'MODEL_FETCH_UNAUTHORIZED'

  it('does not create an account with a key the gateway refused', () => {
    expect(refusesSaving({ failureCode: refused, addingAccount: true, customModelGiven: false })).toBe(true)
  })

  it('lets a model ID the user gives go through', () => {
    expect(refusesSaving({ failureCode: refused, addingAccount: true, customModelGiven: true })).toBe(false)
  })

  it('lets an unreachable or failing gateway through: it says nothing about the key', () => {
    for (const failureCode of ['MODEL_FETCH_NETWORK', 'MODEL_FETCH_TIMEOUT', 'MODEL_FETCH_NOT_FOUND', 'MODEL_FETCH_FAILED', 'MODEL_FETCH_RATE_LIMITED', 'MODEL_FETCH_EMPTY', undefined]) {
      expect(refusesSaving({ failureCode, addingAccount: true, customModelGiven: false })).toBe(false)
    }
  })

  it('never holds back a saved account, whatever key it is given', () => {
    expect(refusesSaving({ failureCode: refused, addingAccount: false, customModelGiven: false })).toBe(false)
  })
})
