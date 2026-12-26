/**
 * The provider editor's model list belongs to the key it was read with: a new
 * account drops it when the key changes, a refused key is not saved with
 * another key's list, and an unreachable gateway still lets the account be
 * added with the model a preset offers. The editor is driven the way the
 * repo's other interactive screens are tested: its hooks run against a small
 * state holder, and its element tree is read for the controls a person uses.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  params: null as any,
  list: null as any,
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: any) => env.runner.state(value),
  useMemo: (compute: any) => compute(),
  useRef: (value: any) => env.runner.ref(value),
  useEffect: (effect: () => void, deps?: unknown[]) => env.runner.effect(effect, deps),
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string) => text }),
  getCurrentLanguage: () => 'en',
}))
vi.mock('../../../src/renderer/api', () => ({ api: { openExternal: vi.fn(), validateApi: vi.fn() } }))
vi.mock('../../../src/renderer/hooks/useModelListFetch', () => ({
  useModelListFetch: (params: unknown) => { env.params = params; return env.list },
}))
vi.mock('../../../src/renderer/components/settings/ApiKeyField', () => ({ ApiKeyField: function ApiKeyField() { return null } }))
vi.mock('../../../src/renderer/components/settings/ModelDropdown', () => ({ ModelDropdown: function ModelDropdown() { return null } }))
vi.mock('../../../src/renderer/components/settings/ModelConfigPanel', () => ({ ModelConfigPanel: function ModelConfigPanel() { return null } }))
vi.mock('../../../src/renderer/components/ai-config/ProviderCatalogDropdown', () => ({ ProviderCatalogDropdown: function ProviderCatalogDropdown() { return null } }))

import { ProviderSelector } from '../../../src/renderer/components/settings/ProviderSelector'
import { ApiKeyField } from '../../../src/renderer/components/settings/ApiKeyField'
import { ModelDropdown } from '../../../src/renderer/components/settings/ModelDropdown'
import { ResultNotice } from '../../../src/renderer/components/settings/ResultNotice'
import { ProviderCatalogDropdown } from '../../../src/renderer/components/ai-config/ProviderCatalogDropdown'
import type { AISource, AuthProviderConfig, ModelOption } from '../../../src/shared/types/ai-sources'
import { getBuiltinProvider } from '../../../src/renderer/types'

const REFUSED = { code: 'MODEL_FETCH_UNAUTHORIZED', detail: 'ip blacklist denied' }
const UNREACHABLE = { code: 'MODEL_FETCH_NETWORK' }
const WAIT_NOTE = 'Saving waits until the gateway accepts this key, unless you use a custom model ID.'
const GATEWAY = 'http://gateway.example/v1'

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
  /** Renders without running its effects: what a person can act on before they run. */
  paint(component: () => any) {
    this.index = 0
    this.pending = []
    env.runner = this
    return component()
  }
  /** Runs the effects the last paint scheduled and renders what they changed. */
  flush(component: () => any) {
    for (const effect of this.pending) effect()
    this.index = 0
    this.pending = []
    return component()
  }
  /** Renders, runs the effects that render scheduled, and renders what they changed. */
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
const models = (...ids: string[]): ModelOption[] => ids.map(id => ({ id, name: id }))

const preset: AuthProviderConfig = {
  type: 'gateway-key', displayName: 'I have a gateway key', description: 'A key for the company gateway',
  icon: 'landmark', iconBgColor: '#0d9488', recommended: false, enabled: true,
  preset: { baseUrl: GATEWAY, apiType: 'chat_completions', preferredModels: ['pref-b', 'pref-a'], accountName: { en: 'Gateway' } },
} as AuthProviderConfig

function savedAccount(extra: Partial<AISource> = {}): AISource {
  return {
    id: 'saved', name: 'Saved gateway', provider: 'custom', authType: 'api-key', apiUrl: GATEWAY, apiKey: 'saved-key',
    model: 'saved-model', availableModels: models('saved-model', 'other-model'), isPreset: true,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...extra,
  }
}

function open(options: { presetProvider?: AuthProviderConfig; editing?: AISource } = {}) {
  const runner = new ComponentRunner()
  const onSave = vi.fn(async (_source: AISource) => {})
  const props = {
    aiSources: { version: 2 as const, currentId: null, sources: options.editing ? [options.editing] : [] },
    onSave,
    onCancel: vi.fn(),
    editingSourceId: options.editing?.id ?? null,
    presetProvider: options.presetProvider,
    variant: 'inline' as const,
  }
  const view = () => runner.render(() => ProviderSelector(props))
  const find = (type: unknown) => elements(view()).find(node => node.type === type)?.props
  const form = {
    onSave,
    key: () => find(ApiKeyField),
    picker: () => find(ModelDropdown),
    listed: () => (form.picker()?.models as ModelOption[] | undefined)?.map(model => model.id),
    notices: () => elements(view()).filter(node => node.type === ResultNotice).map(node => node.props.message),
    paragraphs: () => elements(view()).filter(node => node.type === 'p').map(textOf),
    save: () => elements(view()).find(node => node.type === 'button' && ['Add', 'Save', 'Update'].includes(textOf(node)))?.props,
    typeKey: (value: string) => { form.key().onChange(value); view() },
    chooseProvider: (id: string) => { find(ProviderCatalogDropdown).onChange(id); view() },
    typeUrl: (value: string) => {
      elements(view()).find(node => node.type === 'input' && node.props.onPaste && node.props.onBlur)!.props.onChange({ target: { value } })
      view()
    },
    answer: (ids: string[]) => { env.params.onModels(models(...ids)); view() },
    useCustomModel: (id: string) => {
      elements(view()).find(node => node.type === 'input' && node.props.type === 'checkbox')!.props.onChange({ target: { checked: true } })
      elements(view()).find(node => node.type === 'input' && node.props.placeholder === 'Enter model ID')!.props.onChange({ target: { value: id } })
      view()
    },
  }
  view()
  return form
}

beforeEach(() => {
  env.list = { fetching: false, failure: null, failureMessage: null, commit: vi.fn(), commitAfterPaste: vi.fn(), refresh: vi.fn() }
})

function gatewayAnswers(failure: { code: string; detail?: string } | null) {
  env.list.failure = failure
  env.list.failureMessage = failure ? `failed: ${failure.code}` : null
}

describe('a new generic account', () => {
  it('shows its provider\'s name from the first render, and keeps a name typed before effects run', () => {
    const runner = new ComponentRunner()
    const props = {
      aiSources: { version: 2 as const, currentId: null, sources: [] },
      onSave: vi.fn(), onCancel: vi.fn(), editingSourceId: null, variant: 'inline' as const,
    }
    const providerName = getBuiltinProvider('openai')!.name
    const nameField = (tree: any) => elements(tree).find(node => node.type === 'input' && node.props.placeholder === providerName)?.props
    const first = runner.paint(() => ProviderSelector(props))
    expect(nameField(first)?.value).toBe(providerName)
    nameField(first)!.onChange({ target: { value: 'My gateway' } })
    expect(nameField(runner.flush(() => ProviderSelector(props)))?.value).toBe('My gateway')
  })
})

describe('when a new account\'s key is read on its own', () => {
  it('not while the address is only the OpenAI-compatible entry\'s prefilled default', () => {
    const form = open()
    form.typeKey('pasted-key')
    expect(env.params.auto).toBe(false)
  })

  it('once the person enters the address, until they pick another such entry', () => {
    const form = open()
    form.typeUrl(GATEWAY)
    expect(env.params.auto).toBe(true)
    form.chooseProvider('openai')
    expect(env.params.auto).toBe(false)
  })

  it('at once for a vendor\'s own endpoint, a preset, and a saved account', () => {
    const vendor = open()
    vendor.chooseProvider('deepseek')
    expect(env.params.auto).toBe(true)
    open({ presetProvider: preset })
    expect(env.params.auto).toBe(true)
    open({ editing: savedAccount({ provider: 'openai', isPreset: undefined, apiUrl: getBuiltinProvider('openai')!.apiUrl }) })
    expect(env.params.auto).toBe(true)
  })
})

describe('a model ID the person types', () => {
  const named: ModelOption[] = [{ id: 'x-model', name: 'X Model', supportsVision: true }, { id: 'pref-b', name: 'pref-b' }]

  it('is saved as their own even when the gateway lists it, keeping the listed name', async () => {
    const form = open({ presetProvider: preset })
    form.typeKey('key-a')
    env.params.onModels(named)
    form.useCustomModel('x-model')
    form.save().onClick()
    await settle()
    const saved = form.onSave.mock.calls[0][0]
    expect(saved.model).toBe('x-model')
    expect(saved.availableModels.find(model => model.id === 'x-model')).toEqual({ id: 'x-model', name: 'X Model', supportsVision: true, userAdded: true })
  })

  it('but a model picked from the list is never marked', async () => {
    const form = open({ presetProvider: preset })
    form.typeKey('key-a')
    env.params.onModels(named)
    form.picker().onChange('x-model')
    form.save().onClick()
    await settle()
    const saved = form.onSave.mock.calls[0][0]
    expect(saved.model).toBe('x-model')
    expect(saved.availableModels.some(model => model.userAdded)).toBe(false)
  })

  it('stays the account\'s model when a later read no longer lists it', async () => {
    const typed = { id: 'x-model', name: 'X Model', userAdded: true as const }
    const form = open({ presetProvider: preset, editing: savedAccount({ model: 'x-model', availableModels: [typed, ...models('pref-b')] }) })
    form.answer(['pref-b', 'other'])
    expect(form.listed()).toEqual(['pref-b', 'x-model', 'other'])
    expect(form.picker().value).toBe('x-model')
    form.save().onClick()
    await settle()
    expect(form.onSave.mock.calls[0][0]).toMatchObject({ model: 'x-model' })
    expect(form.onSave.mock.calls[0][0].availableModels).toContainEqual(typed)
  })
})

describe('a new account\'s list follows its key', () => {
  it('offers the preferred models before any list is read, and the read list with them first', () => {
    const form = open({ presetProvider: preset })
    expect(form.listed()).toEqual(['pref-b', 'pref-a'])
    form.typeKey('key-a')
    form.answer(['x-model', 'pref-a', 'pref-b', 'y-model'])
    expect(form.listed()).toEqual(['pref-b', 'pref-a', 'x-model', 'y-model'])
    expect(form.picker().value).toBe('pref-b')
  })

  it('drops the previous key\'s list and choice as soon as another key is entered', () => {
    const form = open({ presetProvider: preset })
    form.typeKey('key-a')
    form.answer(['x-model', 'pref-a', 'pref-b'])
    form.picker().onChange('x-model')
    form.typeKey('key-b')
    expect(form.listed()).toEqual(['pref-b', 'pref-a'])
    expect(form.picker().value).toBe('pref-b')
  })

  it('in the generic form, goes back to the provider\'s own list', () => {
    const form = open()
    form.chooseProvider('deepseek')
    const builtin = form.listed()
    expect(builtin?.length).toBeGreaterThan(0)
    form.typeKey('key-a')
    form.answer(['only-this-key'])
    expect(form.listed()).toEqual(['only-this-key'])
    form.typeKey('key-b')
    expect(form.listed()).toEqual(builtin)
  })

  it('keeps the list for the same gateway written another way, and drops it for another gateway', () => {
    const form = open()
    form.typeUrl(GATEWAY)
    form.typeKey('key-a')
    form.answer(['m-1', 'm-2'])
    form.picker().onChange('m-2')
    // A connection test writes the chat endpoint; pasting the address back is still the same gateway.
    form.typeUrl(`${GATEWAY}/chat/completions`)
    form.typeUrl(`\u200B ${GATEWAY}/\u00A0`)
    expect(form.listed()).toEqual(['m-1', 'm-2'])
    expect(form.picker().value).toBe('m-2')
    form.typeUrl('http://gateway.example/elsewhere/v1')
    expect(form.listed()).toBeUndefined()
  })

  it('counts the models the gateway listed, not one the person typed', () => {
    const form = open({ presetProvider: preset, editing: savedAccount({ model: 'mine', availableModels: [{ id: 'mine', name: 'mine', userAdded: true }, ...models('a')] }) })
    form.answer(['a', 'b'])
    expect(form.listed()).toEqual(['mine', 'a', 'b'])
    expect(form.paragraphs()).toContain('Found 2 models')
  })

  it('keeps a saved account\'s list and model while a new key is read', () => {
    const form = open({ presetProvider: preset, editing: savedAccount() })
    form.typeKey('new-key')
    expect(form.listed()).toEqual(['saved-model', 'other-model'])
    expect(form.picker().value).toBe('saved-model')
  })
})

describe('saving after the gateway answered', () => {
  it('refuses to add a key the gateway refused and says why under the refusal', async () => {
    const form = open({ presetProvider: preset })
    form.typeKey('refused-key')
    gatewayAnswers(REFUSED)
    expect(form.save().disabled).toBe(true)
    expect(form.key().failureNote).toBe(WAIT_NOTE)
    expect(form.key().value).toBe('refused-key')
    await form.save().onClick()
    expect(form.onSave).not.toHaveBeenCalled()
  })

  it('adds a refused key when the person gives the model ID themselves', async () => {
    const form = open({ presetProvider: preset })
    form.typeKey('refused-key')
    gatewayAnswers(REFUSED)
    form.useCustomModel('my-model')
    expect(form.save().disabled).toBe(false)
    expect(form.key().failureNote).toBeNull()
    form.save().onClick()
    await settle()
    expect(form.onSave).toHaveBeenCalledTimes(1)
    expect(form.onSave.mock.calls[0][0]).toMatchObject({ apiKey: 'refused-key', model: 'my-model' })
    expect(form.onSave.mock.calls[0][0].availableModels[0]).toEqual({ id: 'my-model', name: 'my-model', userAdded: true })
  })

  it('adds the account with the offered model, named as the preset names it, when the gateway is out of reach', async () => {
    const form = open({ presetProvider: preset })
    form.typeKey('  some-key  ')
    gatewayAnswers(UNREACHABLE)
    expect(form.save().disabled).toBe(false)
    expect(form.key().failureNote).toBeNull()
    form.save().onClick()
    await settle()
    expect(form.onSave).toHaveBeenCalledTimes(1)
    expect(form.onSave.mock.calls[0][0]).toMatchObject({
      name: 'Gateway', apiKey: 'some-key', apiUrl: GATEWAY, model: 'pref-b', isPreset: true, availableModels: models('pref-b'),
    })
  })

  it('lets a saved account take a key the gateway refuses without losing its saved models', async () => {
    const form = open({ presetProvider: preset, editing: savedAccount() })
    form.typeKey('new-key')
    gatewayAnswers(REFUSED)
    expect(form.save().disabled).toBe(false)
    expect(form.key().failureNote).toBeFalsy()
    form.save().onClick()
    await settle()
    expect(form.onSave).toHaveBeenCalledOnce()
    expect(form.onSave.mock.calls[0][0]).toMatchObject({
      id: 'saved', apiKey: 'new-key', model: 'saved-model', availableModels: models('saved-model', 'other-model'),
    })
  })
})

describe('Add pressed while the list is loading', () => {
  it('waits for the list and saves with the model it chose', async () => {
    const form = open({ presetProvider: preset })
    form.typeKey('key-a')
    env.list.fetching = true
    form.save().onClick()
    expect(form.onSave).not.toHaveBeenCalled()
    expect(form.save().disabled).toBe(true)
    env.list.fetching = false
    form.answer(['x-model', 'pref-a'])
    await settle()
    expect(form.onSave).toHaveBeenCalledTimes(1)
    expect(form.onSave.mock.calls[0][0]).toMatchObject({ model: 'pref-a', availableModels: models('pref-a', 'x-model') })
  })

  it('does not save when the key is then refused, and gives the reason by the button once', async () => {
    const form = open({ presetProvider: preset })
    form.typeKey('refused-key')
    env.list.fetching = true
    form.save().onClick()
    env.list.fetching = false
    gatewayAnswers(REFUSED)
    expect(form.notices()).toEqual([WAIT_NOTE])
    await settle()
    expect(form.onSave).not.toHaveBeenCalled()
    expect(form.key().failureNote).toBeNull()

    // Retrying is an action at the key: the reason goes back there.
    form.key().onRetry()
    expect(env.list.refresh).toHaveBeenCalledTimes(1)
    expect(form.notices()).toEqual([])
    expect(form.key().failureNote).toBe(WAIT_NOTE)

    gatewayAnswers(null)
    form.typeKey('another-key')
    expect(form.notices()).toEqual([])
  })
})
