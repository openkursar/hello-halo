/**
 * The first-run Custom API form saves a model ID the person typed as their own,
 * even when the endpoint lists it, but not one a connection test filled in; and
 * a key pasted with invisible padding is read, tested and saved as one string.
 * The form runs against a small state holder; only the transport is replaced.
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
  useRef: (value: any) => env.runner.ref(value),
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
vi.mock('../../../src/renderer/components/ai-config/ProviderCatalogDropdown', () => ({ ProviderCatalogDropdown: function ProviderCatalogDropdown() { return null } }))

import { CustomApiSetupForm } from '../../../src/renderer/components/setup/CustomApiSetupForm'
import { ProviderCatalogDropdown } from '../../../src/renderer/components/ai-config/ProviderCatalogDropdown'
import type { AISource } from '../../../src/shared/types/ai-sources'

const GATEWAY = 'http://192.0.2.10/gateway/v1'
const KEY = 'sk-local-test-key'
const LISTED = [{ id: 'first', name: 'First' }, { id: 'second', name: 'Second Model', supportsVision: true }]

class ComponentRunner {
  values: any[] = []
  index = 0
  state(initial: any) {
    const index = this.index++
    if (!(index in this.values)) this.values[index] = typeof initial === 'function' ? initial() : initial
    return [this.values[index], (update: any) => { this.values[index] = typeof update === 'function' ? update(this.values[index]) : update }]
  }
  ref(initial: any) { const index = this.index++; this.values[index] ??= { current: initial }; return this.values[index] }
  render(component: () => any) { this.index = 0; env.runner = this; return component() }
}

function elements(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  if (Array.isArray(tree)) return tree.flatMap(elements)
  return [tree, ...[tree.props?.children].flat(Infinity).flatMap(elements)]
}
function textOf(node: any): string {
  return [node?.props?.children].flat(Infinity).map(child => typeof child === 'string' ? child : child && typeof child === 'object' ? textOf(child) : '').join('')
}

function open() {
  const runner = new ComponentRunner()
  const onSave = vi.fn(async (_source: AISource) => {})
  const view = () => runner.render(() => CustomApiSetupForm({ onSave }))
  const input = (placeholder: string) => elements(view()).find(node => node.type === 'input' && node.props.placeholder === placeholder)!.props
  const form = {
    onSave,
    saved: () => onSave.mock.calls[0][0] as AISource,
    message: () => textOf(view()),
    fill(placeholder: string, value: string) { input(placeholder).onChange({ target: { value } }); view() },
    chooseProvider(id: string) { elements(view()).find(node => node.type === ProviderCatalogDropdown)!.props.onChange(id); view() },
    async press(label: string) {
      const button = elements(view()).find(node => node.type === 'button' && textOf(node).trim() === label)
      expect(button, label).toBeDefined()
      expect(button.props.disabled, label).toBe(false)
      await button.props.onClick()
      view()
    },
  }
  form.fill('Enter your API Key', KEY)
  form.chooseProvider('openai')
  form.fill('https://xxx.xxx.xxx', GATEWAY)
  return form
}

beforeEach(() => {
  env.fetchModels = vi.fn(async () => ({ success: true, data: { models: LISTED } }))
  env.validateApi = vi.fn(async () => ({ success: true, data: { valid: true } }))
})

describe('first-run Custom API: whose model it is', () => {
  it('saves a typed model ID the endpoint lists as the person\'s own, keeping the listed entry', async () => {
    const form = open()
    form.fill('Optional — fetched from the endpoint', 'second')
    await form.press('Save and enter')
    expect(form.saved().model).toBe('second')
    expect(form.saved().availableModels).toEqual([LISTED[0], { ...LISTED[1], userAdded: true }])
  })

  it('does not mark a model a connection test filled in', async () => {
    const form = open()
    await form.press('Test connection')
    expect(env.validateApi).toHaveBeenCalledWith(KEY, GATEWAY, 'openai', 'first')
    await form.press('Save and enter')
    expect(form.saved().model).toBe('first')
    expect(form.saved().availableModels).toEqual(LISTED)
  })
})

describe('first-run Custom API: failed requests', () => {
  it.each(['Test connection', 'Save and enter'])('keeps a refused key out of %s even with a typed model, then permits correction', async action => {
    const form = open()
    form.fill('Optional — fetched from the endpoint', 'second')
    env.fetchModels.mockResolvedValueOnce({ success: false, code: 'MODEL_FETCH_UNAUTHORIZED', error: 'not served here' })
    await form.press(action)
    expect(env.fetchModels.mock.calls).toEqual([[KEY, GATEWAY]])
    expect(form.message()).toContain('Invalid API Key or no permission: not served here')
    expect(env.validateApi).not.toHaveBeenCalled()
    expect(form.onSave).not.toHaveBeenCalled()

    form.fill('Enter your API Key', 'corrected-key')
    expect(form.message()).not.toContain('not served here')
    await form.press('Save and enter')
    expect(form.onSave).toHaveBeenCalledOnce()
    expect(form.saved()).toMatchObject({ apiKey: 'corrected-key', model: 'second' })
  })

  it('shows a failed connection with its category and the gateway detail, and clears both on retry', async () => {
    const form = open()
    env.validateApi.mockResolvedValueOnce({ success: true, data: { valid: false, message: 'Access denied - check API key permissions', detail: 'not served here' } })
    await form.press('Test connection')
    expect(form.message()).toContain('Access denied - check API key permissions')
    expect(form.message()).toContain('not served here')
    expect(form.message()).not.toContain('Connection successful')
    await form.press('Test connection')
    expect(form.message()).toContain('Connection successful')
    expect(form.message()).not.toMatch(/Access denied|not served here/)
    expect(form.onSave).not.toHaveBeenCalled()
  })
})

describe('first-run Custom API: a preset with its own default model', () => {
  const PRESET_DEFAULT = 'deepseek/deepseek-v4.1-flash'
  const SORTS_FIRST = { id: 'aaa/sorts-first', name: 'Sorts First' }

  it('tests and saves the preset default when the endpoint lists it, even if another ID sorts first', async () => {
    env.fetchModels = vi.fn(async () => ({ success: true, data: { models: [SORTS_FIRST, { id: PRESET_DEFAULT, name: 'DeepSeek V4.1 Flash' }] } }))
    const form = open()
    form.chooseProvider('martllm')
    await form.press('Test connection')
    expect(env.validateApi).toHaveBeenCalledWith(KEY, 'https://api.martllm.com/v1', 'openai', PRESET_DEFAULT)
    await form.press('Save and enter')
    expect(form.saved().model).toBe(PRESET_DEFAULT)
  })

  it('leaves a preset without defaultModel on the first listed ID', async () => {
    env.fetchModels = vi.fn(async () => ({ success: true, data: { models: [SORTS_FIRST, { id: 'deepseek-flash', name: 'DeepSeek Flash' }] } }))
    const form = open()
    form.chooseProvider('deepseek')
    await form.press('Save and enter')
    expect(form.saved().model).toBe(SORTS_FIRST.id)
  })

  it('falls back to the first listed ID when the endpoint does not list the preset default', async () => {
    env.fetchModels = vi.fn(async () => ({ success: true, data: { models: [SORTS_FIRST] } }))
    const form = open()
    form.chooseProvider('martllm')
    await form.press('Save and enter')
    expect(form.saved().model).toBe(SORTS_FIRST.id)
  })
})

describe('first-run Custom API: a key pasted with invisible padding', () => {
  it('is read, tested and saved as the same clean key', async () => {
    const form = open()
    form.fill('Enter your API Key', `\u200B${KEY}\u2060`)
    await form.press('Test connection')
    expect(env.fetchModels).toHaveBeenCalledWith(KEY, GATEWAY)
    expect(env.validateApi).toHaveBeenCalledWith(KEY, GATEWAY, 'openai', 'first')
    await form.press('Save and enter')
    expect(form.saved().apiKey).toBe(KEY)
  })
})
