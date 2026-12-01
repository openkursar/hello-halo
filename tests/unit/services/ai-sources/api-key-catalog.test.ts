/**
 * What a fresh model list does to an API-key account, and which accounts are
 * asked at all. The rules protect what a person typed and what an account
 * stored before refreshes could tell the two apart.
 */

import { describe, expect, it } from 'vitest'
import {
  applyLiveCatalog,
  catalogStamp,
  curatedBuiltinModels,
  endpointVersion,
  listedByEndpoint,
  presetOf,
  readsLiveCatalog,
  sameEndpoint,
  withBackendMarks,
  withKeyRejected
} from '../../../../src/main/services/ai-sources/api-key-catalog'
import type { AISource, ModelOption } from '../../../../src/shared/types'

const AT = '2026-12-01T10:00:00.000Z'
const listed = (...ids: string[]) => ids.map(id => ({ id, name: id }))

function account(over: Partial<AISource> = {}): AISource {
  return {
    id: 'a1',
    name: 'Gateway',
    provider: 'custom',
    authType: 'api-key',
    apiUrl: 'http://gateway.example/v1',
    apiKey: 'sk-key',
    model: 'm1',
    availableModels: [{ id: 'm1', name: 'm1' }],
    createdAt: 't',
    updatedAt: 't',
    ...over
  }
}

const ids = (source: AISource): string[] => source.availableModels.map(model => model.id)

describe('applyLiveCatalog — an account whose list a refresh has already read', () => {
  const read = (over: Partial<AISource> = {}): AISource => account({
    liveCatalog: true,
    model: 'm1',
    availableModels: listed('m1', 'm2', 'm3'),
    ...over
  })

  it('shows new models and drops none that are still listed', () => {
    const next = applyLiveCatalog(read(), listed('m1', 'm2', 'm3', 'm4'), undefined, AT)
    expect(ids(next)).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(next.withdrawnModels).toBeUndefined()
    expect(next.model).toBe('m1')
  })

  it('records a listed model that disappeared and keeps the account\'s own model when it is still offered', () => {
    const next = applyLiveCatalog(read(), listed('m1', 'm3'), undefined, AT)
    expect(ids(next)).toEqual(['m1', 'm3'])
    expect(next.withdrawnModels).toEqual([{ id: 'm2', name: 'm2', at: AT }])
    expect(next.model).toBe('m1')
    expect(next.modelReplacement).toBeUndefined()
  })

  it('moves the account\'s model to the first preferred model the endpoint lists, with a notice', () => {
    const next = applyLiveCatalog(read(), listed('a-first', 'deepseek-v4.1-flash-acme', 'GLM5.4-hs'), ['not-listed', 'GLM5.4-hs', 'deepseek-v4.1-flash-acme'], AT)
    expect(next.model).toBe('GLM5.4-hs')
    expect(next.modelReplacement).toEqual({ from: 'm1', fromName: 'm1', to: 'GLM5.4-hs', at: AT })
    expect(next.withdrawnModels?.map(model => model.id)).toEqual(['m1', 'm2', 'm3'])
  })

  it('falls back to the first listed model when no preferred one is listed', () => {
    const next = applyLiveCatalog(read(), listed('x-first', 'x-second'), ['gone'], AT)
    expect(next.model).toBe('x-first')
    expect(next.modelReplacement).toMatchObject({ from: 'm1', to: 'x-first' })
  })

  it('never withdraws or replaces a model the person typed, even when the endpoint does not list it', () => {
    const typed = read({ model: 'my-own', availableModels: [{ id: 'my-own', name: 'my-own', userAdded: true }, ...listed('m1', 'm2')] })
    const next = applyLiveCatalog(typed, listed('m1', 'other'), ['other'], AT)
    expect(next.model).toBe('my-own')
    expect(next.modelReplacement).toBeUndefined()
    expect(next.availableModels).toContainEqual({ id: 'my-own', name: 'my-own', userAdded: true })
    expect(next.withdrawnModels?.map(model => model.id)).toEqual(['m2'])
  })

  it('keeps a typed model typed when the endpoint lists it later, so it stays safe if that is withdrawn again', () => {
    const typed = read({ availableModels: [{ id: 'm1', name: 'm1', userAdded: true }, ...listed('m2')] })
    const first = applyLiveCatalog(typed, [{ id: 'm1', name: 'Model One' }, ...listed('m2')], undefined, AT)
    expect(first.availableModels[0]).toEqual({ id: 'm1', name: 'Model One', userAdded: true })
    const second = applyLiveCatalog(first, listed('m2'), undefined, AT)
    expect(ids(second)).toEqual(['m1', 'm2'])
    expect(second.model).toBe('m1')
  })

  it('leaves a model the list does not name alone: nothing says the endpoint ever offered it', () => {
    const next = applyLiveCatalog(read({ model: 'never-listed' }), listed('m1'), undefined, AT)
    expect(next.model).toBe('never-listed')
    expect(next.modelReplacement).toBeUndefined()
  })

  it('takes the endpoint\'s names and capabilities for listed models', () => {
    const next = applyLiveCatalog(read(), [
      { id: 'm1', name: 'Model One', supportsVision: true, capabilities: { contextWindow: 128000 } }
    ], undefined, AT)
    expect(next.availableModels[0]).toEqual({ id: 'm1', name: 'Model One', supportsVision: true, capabilities: { contextWindow: 128000 } })
  })

  it('clears a recorded refusal and marks the list as read from the endpoint', () => {
    const next = applyLiveCatalog(read({ keyRejected: { detail: 'denied', at: 't' } }), listed('m1'), undefined, AT)
    expect(next.keyRejected).toBeUndefined()
    expect(next.liveCatalog).toBe(true)
  })

  it('changes nothing the second time the endpoint says the same', () => {
    const first = applyLiveCatalog(read(), listed('m1', 'm3', 'm9'), ['m9'], AT)
    const again = applyLiveCatalog(first, listed('m1', 'm3', 'm9'), ['m9'], '2026-12-01T10:30:00.000Z')
    expect(catalogStamp(again)).toBe(catalogStamp(first))
  })

  it('does not treat an empty list as the endpoint withdrawing everything', () => {
    const before = read()
    expect(applyLiveCatalog(before, [], undefined, AT)).toBe(before)
  })
})

describe('applyLiveCatalog — an account saved before refreshes could tell typed models apart', () => {
  const codingPlanShipped: ModelOption[] = [
    { id: 'glm-5.2-zp', name: 'GLM-5.2 (智谱)' },
    { id: 'glm-5.1-zp', name: 'GLM-5.1 (智谱)' }
  ]

  it('withdraws a stored model that carries a catalog display name and moves an account stuck on it, with a notice', () => {
    const legacy = account({ model: 'glm-5.2-zp', availableModels: codingPlanShipped })
    const next = applyLiveCatalog(legacy, listed('glm-5.3-zp', 'glm-5.1-zp'), ['glm-5.3-zp'], AT)
    expect(ids(next)).toEqual(['glm-5.3-zp', 'glm-5.1-zp'])
    expect(next.withdrawnModels).toEqual([{ id: 'glm-5.2-zp', name: 'GLM-5.2 (智谱)', at: AT }])
    expect(next.model).toBe('glm-5.3-zp')
    expect(next.modelReplacement).toEqual({ from: 'glm-5.2-zp', fromName: 'GLM-5.2 (智谱)', to: 'glm-5.3-zp', at: AT })
  })

  it('keeps a model whose name is just its id — the only shape a typed id had — and flags it as typed', () => {
    const legacy = account({ model: 'typed-model', availableModels: [{ id: 'typed-model', name: 'typed-model' }, ...listed('m1')] })
    const next = applyLiveCatalog(legacy, listed('m1', 'm2'), ['m2'], AT)
    expect(next.model).toBe('typed-model')
    expect(next.modelReplacement).toBeUndefined()
    expect(next.availableModels[0]).toEqual({ id: 'typed-model', name: 'typed-model', userAdded: true })
    expect(next.withdrawnModels).toBeUndefined()
  })

  it('keeps the typed one but still withdraws the shipped ones in the same list', () => {
    const legacy = account({
      model: 'glm-5.1-zp',
      availableModels: [{ id: 'typed-model', name: 'typed-model' }, ...codingPlanShipped]
    })
    const next = applyLiveCatalog(legacy, listed('glm-5.1-zp'), undefined, AT)
    expect(ids(next)).toEqual(['typed-model', 'glm-5.1-zp'])
    expect(next.withdrawnModels?.map(model => model.id)).toEqual(['glm-5.2-zp'])
    expect(next.model).toBe('glm-5.1-zp')
  })

  it('moves an account saved on a preset\'s preferred model the gateway never listed, with a notice, instead of keeping it as typed', () => {
    const savedOffline = account({ model: 'glm-5.3-zp', availableModels: [{ id: 'glm-5.3-zp', name: 'glm-5.3-zp' }] })
    const next = applyLiveCatalog(savedOffline, listed('glm-5.2-zp', 'glm-5.1-zp'), ['glm-5.3-zp', 'glm-5.2-zp'], AT)
    expect(ids(next)).toEqual(['glm-5.2-zp', 'glm-5.1-zp'])
    expect(next.model).toBe('glm-5.2-zp')
    expect(next.withdrawnModels).toEqual([{ id: 'glm-5.3-zp', name: 'glm-5.3-zp', at: AT }])
    expect(next.modelReplacement).toEqual({ from: 'glm-5.3-zp', fromName: 'glm-5.3-zp', to: 'glm-5.2-zp', at: AT })
  })

  it('still keeps a preferred id the person applied by hand', () => {
    const typedPreferred = account({ model: 'glm-5.3-zp', availableModels: [{ id: 'glm-5.3-zp', name: 'glm-5.3-zp', userAdded: true }] })
    const next = applyLiveCatalog(typedPreferred, listed('glm-5.2-zp'), ['glm-5.3-zp'], AT)
    expect(next.model).toBe('glm-5.3-zp')
    expect(next.modelReplacement).toBeUndefined()
    expect(next.availableModels[0]).toEqual({ id: 'glm-5.3-zp', name: 'glm-5.3-zp', userAdded: true })
  })

  it('stops guessing after the first read: what it kept is flagged, what it listed is the endpoint\'s', () => {
    const legacy = account({ model: 'm1', availableModels: [{ id: 'maybe-typed', name: 'maybe-typed' }, ...listed('m1', 'm2')] })
    const first = applyLiveCatalog(legacy, listed('m1', 'm2'), undefined, AT)
    expect(first.liveCatalog).toBe(true)
    const second = applyLiveCatalog(first, listed('m1'), undefined, AT)
    expect(ids(second)).toEqual(['maybe-typed', 'm1'])
    expect(second.withdrawnModels?.map(model => model.id)).toEqual(['m2'])
  })
})

describe('readsLiveCatalog', () => {
  it.each([
    ['a product preset', { provider: 'custom', isPreset: true }],
    ['the generic OpenAI-compatible entry', { provider: 'openai' }],
    ['a responses-wire gateway', { provider: 'openai', apiType: 'responses' }],
    ['a proxy entry that ships no list', { provider: 'litellm' }],
    ['an unknown provider id', { provider: 'someone-else' }]
  ] as const)('asks the endpoint of %s', (_label, over) => {
    expect(readsLiveCatalog(account(over as Partial<AISource>))).toBe(true)
  })

  it.each([
    ['the Anthropic API', { provider: 'anthropic' }],
    ['an Anthropic-compatible gateway', { provider: 'custom', apiType: 'anthropic_passthrough' }],
    ['a kiro endpoint', { provider: 'custom', apiType: 'kiro' }],
    ['a deployment-managed account', { managedBy: 'server-env' }],
    ['an account without a key', { apiKey: undefined }],
    ['an account without an endpoint', { apiUrl: ' ' }],
    ['a login account', { authType: 'oauth' }]
  ] as const)('does not ask for %s', (_label, over) => {
    expect(readsLiveCatalog(account(over as Partial<AISource>))).toBe(false)
  })

  it('leaves a vendor preset to its curated list while the account stores exactly that list', () => {
    const curated = account({ provider: 'deepseek', availableModels: listed('deepseek-flash') })
    expect(curatedBuiltinModels(curated)?.map(model => model.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    expect(readsLiveCatalog(curated)).toBe(false)
  })

  it('asks a vendor account once its list departs from the curated one, so the two owners never overlap', () => {
    const fetched = account({ provider: 'deepseek', availableModels: listed('deepseek-flash', 'deepseek-v4-flash') })
    expect(curatedBuiltinModels(fetched)).toBeUndefined()
    expect(readsLiveCatalog(fetched)).toBe(true)
  })

  it('keeps a refreshed vendor account out of the curated sync even if its list is a part of the curated one', () => {
    const refreshed = account({ provider: 'deepseek', liveCatalog: true, availableModels: listed('deepseek-flash') })
    expect(curatedBuiltinModels(refreshed)).toBeUndefined()
    expect(readsLiveCatalog(refreshed)).toBe(true)
  })
})

describe('presetOf', () => {
  const presets = [
    { baseUrl: 'http://192.0.2.10/public/', apiType: 'chat_completions' as const, modelsPath: '/v1/models' },
    { baseUrl: 'http://198.51.100.7:8080/llm-gw/v1', apiType: 'chat_completions' as const, preferredModels: ['GLM5.4-hs'] }
  ]

  it('finds the preset an account was made from by its fixed address, ignoring a trailing slash', () => {
    expect(presetOf(account({ apiUrl: 'http://192.0.2.10/public' }), presets)).toBe(presets[0])
    expect(presetOf(account({ apiUrl: ' http://198.51.100.7:8080/llm-gw/v1/ ' }), presets)).toBe(presets[1])
  })

  it.each([
    ['a gateway under a path', 'http://192.0.2.10/public', 'http://192.0.2.10/public/chat/completions'],
    ['an intranet gateway', 'http://198.51.100.7:8080/llm-gw/v1', 'http://198.51.100.7:8080/llm-gw/v1/chat/completions'],
    ['a responses-wire gateway', 'http://192.0.2.10/public', 'http://192.0.2.10/public/responses/']
  ])('finds the preset of an account stored as the chat endpoint a connection test normalised: %s', (_label, baseUrl, stored) => {
    const preset = { baseUrl, apiType: 'chat_completions' as const, preferredModels: ['m-x'] }
    expect(presetOf(account({ apiUrl: stored }), [{ baseUrl: 'http://elsewhere.example/v1', apiType: 'chat_completions' as const }, preset])).toBe(preset)
  })

  it('finds none for another address', () => {
    expect(presetOf(account({ apiUrl: 'http://192.0.2.10/other' }), presets)).toBeUndefined()
    expect(presetOf(account({ apiUrl: '' }), presets)).toBeUndefined()
  })
})

describe('endpoint identity', () => {
  it('differs with the key, the address and the wire, and never carries the key', () => {
    const base = endpointVersion(account())
    expect(endpointVersion(account({ apiKey: 'sk-other' }))).not.toBe(base)
    expect(endpointVersion(account({ apiUrl: 'http://gateway.example/v2' }))).not.toBe(base)
    expect(endpointVersion(account({ apiType: 'responses' }))).not.toBe(base)
    expect(endpointVersion(account({ name: 'renamed', model: 'other' }))).toBe(base)
    expect(endpointVersion(account({ apiUrl: 'http://gateway.example/v1/chat/completions' }))).toBe(base)
    expect(base).not.toContain('sk-key')
  })

  it('tells whether a captured account still reaches the same endpoint', () => {
    expect(sameEndpoint(account(), account())).toBe(true)
    expect(sameEndpoint(account({ apiKey: 'sk-new' }), account())).toBe(false)
    expect(sameEndpoint(account({ apiUrl: 'http://other.example/v1' }), account())).toBe(false)
  })

  it('takes a cosmetic rewrite of the URL for the same endpoint, but not another key or wire', () => {
    expect(sameEndpoint(account({ apiUrl: 'http://gateway.example/v1/' }), account())).toBe(true)
    expect(sameEndpoint(account({ apiUrl: ' http://gateway.example/v1/chat/completions' }), account())).toBe(true)
    expect(sameEndpoint(account({ apiUrl: 'http://gateway.example/v1/', apiKey: 'sk-new' }), account())).toBe(false)
    expect(sameEndpoint(account({ apiUrl: 'http://gateway.example/v1/', apiType: 'responses' }), account())).toBe(false)
  })
})

describe('withKeyRejected', () => {
  it('records the refusal with the gateway\'s text', () => {
    expect(withKeyRejected(account(), 'ip blacklist denied', AT).keyRejected).toEqual({ detail: 'ip blacklist denied', at: AT })
    expect(withKeyRejected(account(), undefined, AT).keyRejected).toEqual({ at: AT })
  })

  it('is the same account when it already says so, so a repeated refusal writes nothing', () => {
    const rejected = withKeyRejected(account(), 'denied', AT)
    expect(withKeyRejected(rejected, 'denied', '2026-12-01T12:00:00.000Z')).toBe(rejected)
    expect(withKeyRejected(rejected, 'another text', AT)).not.toBe(rejected)
  })
})

describe('listedByEndpoint', () => {
  const known = new Set(['m1', 'm2', 'm3'])

  it('holds for a list of models the endpoint was read to list, in part or whole', () => {
    expect(listedByEndpoint(listed('m1', 'm2', 'm3'), known)).toBe(true)
    expect(listedByEndpoint(listed('m2'), known)).toBe(true)
  })

  it('ignores a model the person typed, but not a model nothing vouches for', () => {
    expect(listedByEndpoint([{ id: 'mine', name: 'mine', userAdded: true }, ...listed('m1')], known)).toBe(true)
    expect(listedByEndpoint([...listed('m1'), { id: 'mine', name: 'mine' }], known)).toBe(false)
  })

  it('does not hold for a list with nothing read in it', () => {
    expect(listedByEndpoint([], known)).toBe(false)
    expect(listedByEndpoint([{ id: 'mine', name: 'mine', userAdded: true }], known)).toBe(false)
    expect(listedByEndpoint(listed('m1'), new Set())).toBe(false)
  })
})

describe('withBackendMarks', () => {
  const stored = account({ liveCatalog: true, keyRejected: { detail: 'denied', at: 't' }, availableModels: listed('m1', 'm2') })

  it('never takes the marks a client claims', () => {
    const claimed = withBackendMarks(account({ liveCatalog: true, keyRejected: { detail: 'forged', at: 't' } }), undefined)
    expect(claimed.liveCatalog).toBeUndefined()
    expect(claimed.keyRejected).toBeUndefined()
  })

  it('keeps the saved account\'s marks while it reaches the same endpoint and lists nothing new', () => {
    const marked = withBackendMarks(account({ availableModels: listed('m1') }), stored)
    expect(marked).toMatchObject({ liveCatalog: true, keyRejected: { detail: 'denied' } })
  })

  it('drops the origin when the list holds a model the account was not known to list', () => {
    const marked = withBackendMarks(account({ availableModels: listed('m1', 'typed') }), stored)
    expect(marked.liveCatalog).toBeUndefined()
    expect(marked.keyRejected).toBeDefined()
  })

  it('drops both when the key or the address changed', () => {
    for (const moved of [{ apiKey: 'sk-new' }, { apiUrl: 'http://other.example/v1' }]) {
      const marked = withBackendMarks(account({ ...moved, availableModels: listed('m1') }), stored)
      expect(marked.liveCatalog).toBeUndefined()
      expect(marked.keyRejected).toBeUndefined()
    }
  })
})
