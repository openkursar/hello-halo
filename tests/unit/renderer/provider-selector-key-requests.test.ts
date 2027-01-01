/**
 * What the provider editor actually sends, with its real model-list hook:
 * a new account's key goes out on its own only to an address the person has
 * settled, and a key pasted with invisible padding is read, tested and saved
 * as one and the same string. The editor runs against a small state holder;
 * only the transport is replaced.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  fetchModels: null as any,
  validateApi: null as any,
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: any) => env.runner.state(value),
  useReducer: (reducer: (state: any, action: any) => any, initial: any) => {
    const [value, set] = env.runner.state(initial)
    return [value, (action: any) => set((previous: any) => reducer(previous, action))]
  },
  useMemo: (compute: any) => compute(),
  useRef: (value: any) => env.runner.ref(value),
  useEffect: (effect: () => void, deps?: unknown[]) => env.runner.effect(effect, deps),
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string) => text }),
  getCurrentLanguage: () => 'en',
}))
vi.mock('../../../src/renderer/api', () => ({
  api: {
    openExternal: vi.fn(),
    fetchModels: (...args: unknown[]) => env.fetchModels(...args),
    validateApi: (...args: unknown[]) => env.validateApi(...args),
  },
}))
vi.mock('../../../src/renderer/components/settings/ApiKeyField', () => ({ ApiKeyField: function ApiKeyField() { return null } }))
vi.mock('../../../src/renderer/components/settings/ModelDropdown', () => ({ ModelDropdown: function ModelDropdown() { return null } }))
vi.mock('../../../src/renderer/components/settings/ModelConfigPanel', () => ({ ModelConfigPanel: function ModelConfigPanel() { return null } }))
vi.mock('../../../src/renderer/components/ai-config/ProviderCatalogDropdown', () => ({ ProviderCatalogDropdown: function ProviderCatalogDropdown() { return null } }))

import { ProviderSelector } from '../../../src/renderer/components/settings/ProviderSelector'
import { ApiKeyField } from '../../../src/renderer/components/settings/ApiKeyField'
import { ProviderCatalogDropdown } from '../../../src/renderer/components/ai-config/ProviderCatalogDropdown'
import { getBuiltinProvider } from '../../../src/renderer/types'
import type { AISource } from '../../../src/shared/types/ai-sources'

const GATEWAY = 'http://192.0.2.10/gateway/v1'
const KEY = 'sk-local-test-key'
const PADDED_KEY = `\u200B${KEY}\u2060`
const DEFAULT_URL = getBuiltinProvider('openai')!.apiUrl

class ComponentRunner {
  values: any[] = []
  index = 0
  pending: Array<() => void> = []
  state(initial: any) {
    const index = this.index++
    if (!(index in this.values)) this.values[index] = typeof initial === 'function' ? initial() : initial
    return [this.values[index], (update: any) => { this.values[index] = typeof update === 'function' ? update(this.values[index]) : update }]
  }
  ref(initial: any) { const index = this.index++; this.values[index] ??= { current: initial }; return this.values[index] }
  effect(effect: () => void, deps?: unknown[]) {
    const index = this.index++
    const previous = this.values[index] as unknown[] | undefined
    if (deps && previous && deps.every((dep, at) => Object.is(dep, previous[at]))) return
    this.values[index] = deps
    this.pending.push(effect)
  }
  render(component: () => any) {
    this.index = 0
    this.pending = []
    env.runner = this
    component()
    for (const effect of this.pending) effect()
    this.index = 0
    this.pending = []
    return component()
  }
}

function elements(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  if (Array.isArray(tree)) return tree.flatMap(elements)
  return [tree, ...[tree.props?.children].flat(Infinity).flatMap(elements)]
}
function textOf(node: any): string {
  return [node?.props?.children].flat(Infinity).map(child => typeof child === 'string' ? child : child && typeof child === 'object' ? textOf(child) : '').join('')
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

function open(editing?: AISource) {
  const runner = new ComponentRunner()
  const onSave = vi.fn(async (_source: AISource) => {})
  const props = {
    aiSources: { version: 2 as const, currentId: null, sources: editing ? [editing] : [] },
    onSave, onCancel: vi.fn(), editingSourceId: editing?.id ?? null, variant: 'inline' as const,
  }
  const view = () => runner.render(() => ProviderSelector(props))
  const button = (label: string) => elements(view()).find(node => node.type === 'button' && textOf(node).trim() === label)?.props
  const urlInput = () => elements(view()).find(node => node.type === 'input' && node.props.onPaste && node.props.onBlur)!.props
  const form = {
    onSave,
    button,
    urlInput,
    /** Pastes into the key field and leaves it, the way a person enters a key. */
    async enterKey(value: string) {
      const key = elements(view()).find(node => node.type === ApiKeyField)!.props
      key.onChange(value)
      view()
      key.onPaste()
      await settle()
      elements(view()).find(node => node.type === ApiKeyField)!.props.onCommit()
      await settle()
      view()
    },
    async enterUrl(value: string) {
      urlInput().onChange({ target: { value } })
      view()
      urlInput().onBlur()
      await settle()
      view()
    },
    chooseProvider(id: string) {
      elements(view()).find(node => node.type === ProviderCatalogDropdown)!.props.onChange(id)
      view()
    },
    async press(label: string) {
      button(label)!.onClick()
      await settle()
      view()
    },
  }
  view()
  return form
}

beforeEach(() => {
  env.fetchModels = vi.fn(async () => ({ success: true, data: { models: [{ id: 'listed-model', name: 'listed-model' }] } }))
  env.validateApi = vi.fn(async () => ({ success: true, data: { valid: true } }))
})

describe('a new OpenAI-compatible account', () => {
  it('sends a pasted key nowhere while the address is only the prefilled default', async () => {
    const form = open()
    await form.enterKey(KEY)
    expect(env.fetchModels).not.toHaveBeenCalled()
  })

  it('reads the list once the person enters the address, and still on Fetch Models', async () => {
    const form = open()
    await form.enterKey(KEY)
    await form.enterUrl(GATEWAY)
    expect(env.fetchModels).toHaveBeenCalledTimes(1)
    expect(env.fetchModels).toHaveBeenCalledWith(KEY, GATEWAY, undefined)

    const manual = open()
    await manual.enterKey(KEY)
    await manual.press('Fetch Models')
    expect(env.fetchModels).toHaveBeenLastCalledWith(KEY, DEFAULT_URL, undefined)
  })

  it('reads a vendor\'s own endpoint as soon as the key is entered', async () => {
    const form = open()
    form.chooseProvider('deepseek')
    await form.enterKey(KEY)
    expect(env.fetchModels).toHaveBeenCalledWith(KEY, getBuiltinProvider('deepseek')!.apiUrl, undefined)
  })

  it('a saved account on the default address still reads a new key at once', async () => {
    const now = '2026-01-01T00:00:00.000Z'
    const form = open({ id: 'saved', name: 'Saved', provider: 'openai', authType: 'api-key', apiUrl: DEFAULT_URL, apiKey: 'old-key', model: 'm', availableModels: [{ id: 'm', name: 'm' }], createdAt: now, updatedAt: now })
    await form.enterKey(KEY)
    expect(env.fetchModels).toHaveBeenCalledWith(KEY, DEFAULT_URL, undefined)
  })
})

describe('a key pasted with invisible padding', () => {
  it('is read, tested and saved as the same clean key', async () => {
    const form = open()
    await form.enterUrl(GATEWAY)
    await form.enterKey(PADDED_KEY)
    expect(env.fetchModels).toHaveBeenCalledWith(KEY, GATEWAY, undefined)

    await form.press('Test connection')
    expect(env.validateApi).toHaveBeenCalledWith(KEY, GATEWAY, 'openai', 'listed-model')

    await form.press('Save')
    expect(form.onSave).toHaveBeenCalledTimes(1)
    expect(form.onSave.mock.calls[0][0]).toMatchObject({ apiKey: KEY, apiUrl: GATEWAY, model: 'listed-model' })
  })

  it('counts as the key already entered, so its list is kept', async () => {
    const form = open()
    await form.enterUrl(GATEWAY)
    await form.enterKey(KEY)
    await form.enterKey(PADDED_KEY)
    expect(env.fetchModels).toHaveBeenCalledTimes(1)
  })
})

describe('testing a saved Responses account', () => {
  const chat = `${GATEWAY}/chat/completions`
  const saved: AISource = {
    id: 'saved', name: 'Saved', provider: 'openai', authType: 'api-key', apiType: 'responses',
    apiUrl: chat, apiKey: KEY, model: 'listed-model', availableModels: [{ id: 'listed-model', name: 'listed-model' }],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }

  it('honors the saved protocol only while testing the same provider', async () => {
    const form = open(saved)
    env.validateApi.mockResolvedValueOnce({ success: true, data: { valid: true, normalizedUrl: `${GATEWAY}/responses` } })
    await form.press('Test connection')
    expect(env.validateApi).toHaveBeenLastCalledWith(KEY, chat, 'responses', 'listed-model')
    expect(form.urlInput().value).toBe(`${GATEWAY}/responses`)

    form.chooseProvider('deepseek')
    await form.enterUrl(chat)
    await form.enterKey('new-key')
    await form.press('Test connection')
    expect(env.validateApi).toHaveBeenLastCalledWith('new-key', chat, 'openai', 'listed-model')
    expect(form.onSave).not.toHaveBeenCalled()
  })

  it('keeps an address edited while a successful connection test was pending', async () => {
    let finish!: () => void
    env.validateApi.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ success: true, data: { valid: true, normalizedUrl: `${GATEWAY}/responses` } })
    }))
    const form = open(saved)
    await form.press('Test connection')
    expect(env.validateApi).toHaveBeenCalledWith(KEY, chat, 'responses', 'listed-model')
    expect(form.urlInput().disabled).not.toBe(true)
    const newer = `${GATEWAY}/other`
    await form.enterUrl(newer)
    finish()
    await settle()
    expect(form.urlInput().value).toBe(newer)
    expect(form.button('Test connection').disabled).toBe(false)
  })
})
